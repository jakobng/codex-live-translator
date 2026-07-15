import asyncio
import base64
import json

import httpx

from ..language_support import normalize_source_language_for_transcription


def audio_format(mime_type: str | None) -> str:
    """Map a browser MIME type to OpenRouter's `input_audio.format` value."""
    value = (mime_type or "").lower()
    if "webm" in value:
        return "webm"
    if "ogg" in value or "opus" in value:
        return "ogg"
    if "mp4" in value or "m4a" in value or "aac" in value:
        return "m4a"
    if "wav" in value:
        return "wav"
    if "mpeg" in value or "mp3" in value:
        return "mp3"
    return "webm"


class OpenRouterTranscriber:
    """Transcribes audio via OpenRouter's /audio/transcriptions endpoint.

    Used to run qwen3-asr-flash (strong Japanese accuracy) for transcription
    while OpenAI handles translation. Note: per-line glossary biasing isn't
    forwarded through OpenRouter, so name accuracy relies on the model itself
    plus the client-side echo filter; the glossary still steers translation.
    """

    def __init__(
        self,
        api_key: str,
        base_url: str,
        model: str,
        timeout_seconds: int,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout_seconds = timeout_seconds

    async def transcribe(
        self,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        glossary_terms: str | None = None,
    ) -> str:
        payload: dict[str, object] = {
            "model": self.model,
            "input_audio": {
                "data": base64.b64encode(audio_bytes).decode("ascii"),
                "format": audio_format(mime_type),
            },
        }
        transcribe_lang = normalize_source_language_for_transcription(source_lang)
        if transcribe_lang:
            payload["language"] = transcribe_lang

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        url = f"{self.base_url}/audio/transcriptions"
        max_attempts = 3
        retry_statuses = {429, 500, 502, 503, 504}

        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            for attempt in range(1, max_attempts + 1):
                response = await client.post(
                    url, headers=headers, content=json.dumps(payload)
                )
                if response.status_code < 400:
                    body = response.json()
                    return str(body.get("text", "")).strip()

                message = _extract_error_message(response)
                if response.status_code in retry_statuses and attempt < max_attempts:
                    await asyncio.sleep(attempt * 1.5)
                    continue
                raise RuntimeError(
                    f"OpenRouter transcription failed ({response.status_code}): {message}"
                )

        raise RuntimeError("OpenRouter transcription failed after retries")


def _extract_error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return response.text.strip()[:300] or response.reason_phrase
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict) and error.get("message"):
            return str(error["message"])
        if payload.get("message"):
            return str(payload["message"])
    return str(payload)[:300]
