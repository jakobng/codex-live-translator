import asyncio
import base64
import json

import httpx

from ..language_support import (
    build_transcription_prompt,
    normalize_source_language_for_transcription,
    parse_two_way_target,
    qwen_translation_language,
)
from .provider_base import ProcessedSegment, SegmentProcessor


class QwenProcessor(SegmentProcessor):
    """Alibaba (DashScope) provider: qwen3-asr-flash for Japanese-strong
    transcription and qwen-mt-turbo for cheap, high-quality translation.

    Both use the OpenAI-compatible DashScope endpoint, so requests are plain
    JSON over httpx (no extra SDK). qwen3-asr-flash accepts the browser's
    WebM/Opus audio directly, so no server-side transcoding is required.
    """

    def __init__(
        self,
        api_key: str,
        base_url: str,
        asr_model: str,
        translate_model: str,
        timeout_seconds: int,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.asr_model = asr_model
        self.translate_model = translate_model
        self.timeout_seconds = timeout_seconds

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
        transcript = await self._transcribe(
            audio_bytes, mime_type, source_lang, glossary_terms
        )
        translation = await self.translate_text(
            transcript=transcript,
            source_lang=source_lang,
            target_lang=target_lang,
            prior_context=prior_context,
            conversation_context=conversation_context,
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
        return await self._translate(
            transcript=transcript,
            source_lang=source_lang,
            target_lang=target_lang,
            conversation_context=conversation_context,
        )

    async def _transcribe(
        self,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        glossary_terms: str | None = None,
    ) -> str:
        encoded = base64.b64encode(audio_bytes).decode("ascii")
        data_url = f"data:{mime_type or 'audio/webm'};base64,{encoded}"

        # qwen3-asr-flash takes recognition context (names/jargon to bias toward)
        # in a system message — this is our glossary.
        context_text = build_transcription_prompt(glossary_terms, source_lang)
        messages = [
            {
                "role": "system",
                "content": [{"type": "text", "text": context_text}],
            },
            {
                "role": "user",
                "content": [
                    {"type": "input_audio", "input_audio": {"data": data_url}}
                ],
            },
        ]

        asr_options: dict[str, object] = {"enable_lid": True, "enable_itn": True}
        transcribe_lang = normalize_source_language_for_transcription(source_lang)
        if transcribe_lang:
            asr_options["language"] = transcribe_lang

        payload = {
            "model": self.asr_model,
            "messages": messages,
            "asr_options": asr_options,
        }

        body = await self._post_chat(payload)
        text = self._extract_message_text(body).strip()
        if not text:
            raise RuntimeError("Empty transcription returned from Qwen")
        return text

    async def _translate(
        self,
        transcript: str,
        source_lang: str,
        target_lang: str,
        conversation_context: str | None = None,
    ) -> str:
        source_name, target_name = self._resolve_directions(
            source_lang, target_lang, transcript
        )

        translation_options: dict[str, object] = {
            "source_lang": source_name,
            "target_lang": target_name,
        }
        if conversation_context and conversation_context.strip():
            # Qwen-MT "domains" is a natural-language hint that steers tone and
            # terminology — a good home for the shoot's freeform context.
            translation_options["domains"] = conversation_context.strip()

        payload = {
            "model": self.translate_model,
            "messages": [{"role": "user", "content": transcript}],
            "translation_options": translation_options,
        }

        body = await self._post_chat(payload)
        text = self._extract_message_text(body).strip()
        return text or transcript

    def _resolve_directions(
        self, source_lang: str, target_lang: str, transcript: str
    ) -> tuple[str, str]:
        """Return (source_name, target_name) for Qwen-MT.

        Qwen-MT translates a fixed source->target, so for two-way mode we pick
        the direction from the transcript: mostly-Latin text -> translate to the
        other language; otherwise -> English.
        """
        two_way_other = parse_two_way_target(target_lang)
        if two_way_other:
            other_name = qwen_translation_language(two_way_other, default="English")
            if _looks_english(transcript):
                return "English", other_name
            return "auto", "English"

        return (
            qwen_translation_language(source_lang),
            qwen_translation_language(target_lang, default="English"),
        )

    async def _post_chat(self, payload: dict[str, object]) -> dict:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        url = f"{self.base_url}/chat/completions"
        max_attempts = 3
        retry_statuses = {429, 500, 502, 503, 504}

        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            for attempt in range(1, max_attempts + 1):
                response = await client.post(
                    url, headers=headers, content=json.dumps(payload)
                )
                if response.status_code < 400:
                    return response.json()

                message = self._extract_error_message(response)
                if response.status_code in retry_statuses and attempt < max_attempts:
                    await asyncio.sleep(attempt * 1.5)
                    continue
                raise RuntimeError(
                    f"Qwen request failed ({response.status_code}): {message}"
                )

        raise RuntimeError("Qwen request failed after retries")

    @staticmethod
    def _extract_message_text(body: dict) -> str:
        choices = body.get("choices") or []
        if not choices:
            return ""
        content = choices[0].get("message", {}).get("content", "")
        if isinstance(content, str):
            return content
        # Some responses return content as a list of parts.
        if isinstance(content, list):
            parts = [
                part.get("text", "")
                for part in content
                if isinstance(part, dict) and part.get("text")
            ]
            return " ".join(parts)
        return ""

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
                if message:
                    return str(message)
            if payload.get("message"):
                return str(payload["message"])
        return str(payload)[:300]


def _looks_english(text: str) -> bool:
    """Cheap heuristic: is the transcript predominantly Latin/ASCII letters?
    True for English, False for Japanese/Chinese/Korean — good enough to pick a
    two-way translation direction without an extra detection call.
    """
    letters = [ch for ch in text if ch.isalpha()]
    if not letters:
        return False
    ascii_letters = sum(1 for ch in letters if ch.isascii())
    return ascii_letters / len(letters) > 0.6
