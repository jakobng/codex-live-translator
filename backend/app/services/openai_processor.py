import asyncio
import base64
import json

import httpx

from ..language_support import (
    build_transcription_prompt,
    describe_language_hint,
    normalize_source_language_for_transcription,
    parse_two_way_target,
)
from .model_registry import resolve_transcribe, resolve_translate
from .openrouter_transcriber import audio_format
from .provider_base import ProcessedSegment, SegmentProcessor
from .google_speech_transcriber import GoogleSpeechTranscriber


class OpenAIProcessor(SegmentProcessor):
    """Routes transcription and translation to OpenAI or OpenRouter per request.

    The friendly model id chosen in the app (e.g. "qwen3-asr", "deepseek")
    is resolved via model_registry to a (provider, model) pair, so the user can
    compare models in the field.
    """

    def __init__(
        self,
        openai_api_key: str,
        openrouter_api_key: str | None,
        openrouter_base_url: str,
        default_transcribe: str,
        default_translate: str,
        timeout_seconds: int,
        google_transcriber: GoogleSpeechTranscriber | None = None,
    ) -> None:
        self.openai_api_key = openai_api_key
        self.openrouter_api_key = openrouter_api_key
        self.openrouter_base_url = (openrouter_base_url or "").rstrip("/")
        self.default_transcribe = default_transcribe
        self.default_translate = default_translate
        self.timeout_seconds = timeout_seconds
        self.google_transcriber = google_transcriber

    async def process(
        self,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        target_lang: str,
        prior_context: list[str],
        conversation_context: str | None = None,
        glossary_terms: str | None = None,
        transcribe_model: str | None = None,
        translate_model: str | None = None,
    ) -> ProcessedSegment:
        transcript = await self._run_transcribe(
            audio_bytes, mime_type, source_lang, glossary_terms, transcribe_model
        )
        translation = await self.translate_text(
            transcript=transcript,
            source_lang=source_lang,
            target_lang=target_lang,
            prior_context=prior_context,
            conversation_context=conversation_context,
            translate_model=translate_model,
        )
        return ProcessedSegment(
            transcript_src=transcript,
            translation_en=translation,
            confidence=0.7,
            is_final=True,
        )

    async def translate_text(
        self,
        transcript: str,
        source_lang: str,
        target_lang: str,
        prior_context: list[str],
        conversation_context: str | None = None,
        translate_model: str | None = None,
    ) -> str:
        provider, model = resolve_translate(translate_model or self.default_translate)
        if provider == "openrouter" and not self.openrouter_api_key:
            raise RuntimeError("Translation requires FT_OPENROUTER_API_KEY")
        system_prompt, user_prompt = self._build_translation_prompt(
            transcript, source_lang, target_lang, prior_context, conversation_context
        )
        if provider == "openrouter":
            return await self._translate_openrouter(model, system_prompt, user_prompt, transcript)
        return await self._translate_openai(model, system_prompt, user_prompt, transcript)

    async def _run_transcribe(
        self,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        glossary_terms: str | None,
        transcribe_model: str | None,
    ) -> str:
        provider, model = resolve_transcribe(transcribe_model or self.default_transcribe)
        if provider == "openrouter" and not self.openrouter_api_key:
            raise RuntimeError("Qwen transcription requires FT_OPENROUTER_API_KEY")
        if provider == "google" and not self.google_transcriber:
            raise RuntimeError("Google Chirp transcription requires Google Cloud credentials")
        if provider == "google":
            return await self.google_transcriber.transcribe(
                audio_bytes=audio_bytes,
                mime_type=mime_type,
                source_lang=source_lang,
                model=model,
            )
        if provider == "openrouter":
            return await self._transcribe_openrouter(model, audio_bytes, mime_type, source_lang)
        return await self._transcribe_openai(
            model, audio_bytes, mime_type, source_lang, glossary_terms
        )

    # ── Transcription ────────────────────────────────────────────────

    async def _transcribe_openai(
        self,
        model: str,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        glossary_terms: str | None,
    ) -> str:
        headers = {"Authorization": f"Bearer {self.openai_api_key}"}
        data = {"model": model}
        transcribe_lang = normalize_source_language_for_transcription(source_lang)
        if transcribe_lang:
            data["language"] = transcribe_lang
        prompt = build_transcription_prompt(glossary_terms, source_lang)
        if prompt:
            data["prompt"] = prompt
        # Filename extension must match the real format or OpenAI rejects it.
        ext = audio_format(mime_type)
        files = {"file": (f"segment.{ext}", audio_bytes, mime_type or "audio/webm")}
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await self._post_with_retry(
                client=client,
                url="https://api.openai.com/v1/audio/transcriptions",
                headers=headers,
                data=data,
                files=files,
            )
        text = response.json().get("text", "").strip()
        if not text:
            raise RuntimeError("Empty transcription returned from OpenAI")
        return text

    async def _transcribe_openrouter(
        self,
        model: str,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
    ) -> str:
        payload: dict[str, object] = {
            "model": model,
            "input_audio": {
                "data": base64.b64encode(audio_bytes).decode("ascii"),
                "format": audio_format(mime_type),
            },
        }
        transcribe_lang = normalize_source_language_for_transcription(source_lang)
        if transcribe_lang:
            payload["language"] = transcribe_lang
        headers = {
            "Authorization": f"Bearer {self.openrouter_api_key}",
            "Content-Type": "application/json",
        }
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await self._post_with_retry(
                client=client,
                url=f"{self.openrouter_base_url}/audio/transcriptions",
                headers=headers,
                content=json.dumps(payload),
            )
        text = str(response.json().get("text", "")).strip()
        if not text:
            raise RuntimeError("Empty transcription returned from OpenRouter")
        return text

    # ── Translation ──────────────────────────────────────────────────

    def _build_translation_prompt(
        self,
        transcript: str,
        source_lang: str,
        target_lang: str,
        prior_context: list[str],
        conversation_context: str | None,
    ) -> tuple[str, str]:
        context_block = "\n".join(prior_context[-6:])
        two_way_target = parse_two_way_target(target_lang)
        if two_way_target:
            target_instruction = (
                f"Two-way mode: detect whether the transcript is English or {two_way_target}. "
                f"If the transcript is English, translate into {two_way_target}. "
                f"If the transcript is {two_way_target} (or any non-English language), translate into English."
            )
        else:
            target_instruction = f"Target language: {target_lang}."
        system_prompt = (
            "You are an expert real-time interpreter for documentary filming. "
            "Translate the speaker's latest line into natural, idiomatic language a viewer would read as a subtitle — "
            "convey tone, register, nuance and intent, not a word-for-word gloss. "
            "Keep names and terminology consistent with the provided context and recent lines. "
            "Output only the translation: no quotation marks, notes, or explanations. "
            "If the line is partial or unclear, translate only what is actually there and never invent content."
        )
        user_prompt = (
            f"Source language hint: {describe_language_hint(source_lang)}.\n"
            f"{target_instruction}\n"
            "Expected conversation context:\n"
            f"{conversation_context.strip() if conversation_context else '(none)'}\n\n"
            "Recent context (oldest to newest):\n"
            f"{context_block if context_block else '(none)'}\n\n"
            "Current transcript:\n"
            f"{transcript}\n\n"
            "Return only the translated line."
        )
        return system_prompt, user_prompt

    async def _translate_openai(
        self, model: str, system_prompt: str, user_prompt: str, transcript: str
    ) -> str:
        headers = {
            "Authorization": f"Bearer {self.openai_api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": model,
            "temperature": 0.2,
            "input": [
                {"role": "system", "content": [{"type": "input_text", "text": system_prompt}]},
                {"role": "user", "content": [{"type": "input_text", "text": user_prompt}]},
            ],
        }
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await self._post_with_retry(
                client=client,
                url="https://api.openai.com/v1/responses",
                headers=headers,
                content=json.dumps(payload),
            )
        body = response.json()
        output_text = body.get("output_text")
        if isinstance(output_text, str) and output_text.strip():
            return output_text.strip()
        fragments: list[str] = []
        for item in body.get("output", []):
            for content in item.get("content", []):
                text = content.get("text")
                if isinstance(text, str) and text.strip():
                    fragments.append(text.strip())
        if fragments:
            return " ".join(fragments)
        return transcript

    async def _translate_openrouter(
        self, model: str, system_prompt: str, user_prompt: str, transcript: str
    ) -> str:
        headers = {
            "Authorization": f"Bearer {self.openrouter_api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": model,
            "temperature": 0.2,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await self._post_with_retry(
                client=client,
                url=f"{self.openrouter_base_url}/chat/completions",
                headers=headers,
                content=json.dumps(payload),
            )
        body = response.json()
        try:
            text = body["choices"][0]["message"]["content"]
            if isinstance(text, str) and text.strip():
                return text.strip()
        except (KeyError, IndexError, TypeError):
            pass
        return transcript

    # ── Rolling context summary ──────────────────────────────────────

    async def summarize_context(
        self,
        new_lines: list[str],
        prev_context: str = "",
        prev_glossary: str = "",
        manual_context: str = "",
        manual_glossary: str = "",
        source_lang: str = "auto",
        translate_model: str | None = None,
    ) -> tuple[str, str]:
        provider, model = resolve_translate(translate_model or self.default_translate)
        if provider == "openrouter" and not self.openrouter_api_key:
            raise RuntimeError("Translation requires FT_OPENROUTER_API_KEY")
        system_prompt = (
            "You maintain running interpreter notes for a live documentary interview. "
            "Given previous notes plus new transcript lines, output UPDATED notes as a JSON object "
            'with exactly two string fields: "context" and "glossary". '
            '"context": a 2-4 sentence English summary of who is speaking, the topic, the situation, '
            "and key facts so far. "
            '"glossary": a comma-separated list of proper nouns and key terms exactly as they appear '
            "(names, places, organizations, jargon), deduplicated. "
            "Merge and refine the previous notes with the new lines; keep it concise and current across the "
            "whole conversation. Treat user-provided notes as authoritative. Output only the JSON object."
        )
        user_prompt = (
            f"Previous context:\n{prev_context or '(none)'}\n\n"
            f"Previous glossary:\n{prev_glossary or '(none)'}\n\n"
            f"User-provided context (authoritative):\n{manual_context or '(none)'}\n\n"
            f"User-provided glossary (authoritative):\n{manual_glossary or '(none)'}\n\n"
            "New transcript lines (source language):\n" + "\n".join(new_lines)
        )
        if provider == "openrouter":
            text = await self._translate_openrouter(model, system_prompt, user_prompt, "")
        else:
            text = await self._translate_openai(model, system_prompt, user_prompt, "")
        return _parse_context_json(text, prev_context, prev_glossary)

    # ── HTTP helpers ─────────────────────────────────────────────────

    async def _post_with_retry(
        self,
        client: httpx.AsyncClient,
        url: str,
        **kwargs: object,
    ) -> httpx.Response:
        max_attempts = 3
        retry_statuses = {429, 500, 502, 503, 504}

        for attempt in range(1, max_attempts + 1):
            response = await client.post(url, **kwargs)
            if response.status_code < 400:
                return response

            message = self._extract_error_message(response)
            if response.status_code in retry_statuses and attempt < max_attempts:
                await asyncio.sleep(attempt * 1.5)
                continue

            raise RuntimeError(
                f"Provider request failed ({response.status_code}): {message}"
            )

        raise RuntimeError("Provider request failed after retries")

    @staticmethod
    def _extract_error_message(response: httpx.Response) -> str:
        try:
            payload = response.json()
        except ValueError:
            return response.text.strip()[:300] or response.reason_phrase

        if isinstance(payload, dict):
            error = payload.get("error")
            if isinstance(error, dict):
                message = error.get("message")
                err_type = error.get("type")
                code = error.get("code")
                details = [part for part in [str(err_type) if err_type else "", str(code) if code else "", str(message) if message else ""] if part]
                if details:
                    return " | ".join(details)

        return str(payload)[:300]


def _parse_context_json(
    text: str, prev_context: str, prev_glossary: str
) -> tuple[str, str]:
    cleaned = (text or "").strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`")
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:]
        cleaned = cleaned.strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            data = json.loads(cleaned[start : end + 1])
            context = str(data.get("context", "")).strip() or prev_context
            glossary = str(data.get("glossary", "")).strip() or prev_glossary
            return context, glossary
        except (ValueError, AttributeError):
            pass
    # Couldn't parse — keep previous notes rather than corrupting them.
    return prev_context, prev_glossary
