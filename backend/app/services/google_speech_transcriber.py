import base64
import json

import httpx
from google.auth.transport.requests import Request
from google.oauth2 import service_account


class GoogleSpeechTranscriber:
    """Direct Google Speech-to-Text v2 adapter for Chirp 2 and Chirp 3."""

    def __init__(
        self,
        service_account_json: str,
        project_id: str,
        location: str,
        model: str,
        timeout_seconds: int,
    ) -> None:
        self.project_id = project_id.strip()
        self.location = location.strip() or "us-central1"
        self.model = model.strip() or "chirp_2"
        self.timeout_seconds = timeout_seconds
        info = json.loads(service_account_json)
        self.credentials = service_account.Credentials.from_service_account_info(
            info,
            scopes=["https://www.googleapis.com/auth/cloud-platform"],
        )

    async def transcribe(
        self,
        audio_bytes: bytes,
        mime_type: str,
        source_lang: str,
        model: str | None = None,
    ) -> str:
        if not self.credentials.valid:
            self.credentials.refresh(Request())
        selected_model = (model or self.model).strip() or "chirp_2"
        location = _google_location(selected_model, self.location)
        endpoint = (
            f"https://{location}-speech.googleapis.com/v2/projects/"
            f"{self.project_id}/locations/{location}/recognizers/_:recognize"
        )
        payload = {
            "config": {
                "autoDecodingConfig": {},
                "languageCodes": [_google_language(source_lang)],
                "model": selected_model,
                "features": {
                    "enableAutomaticPunctuation": True,
                },
            },
            "content": base64.b64encode(audio_bytes).decode("ascii"),
        }
        headers = {
            "Authorization": f"Bearer {self.credentials.token}",
            "Content-Type": "application/json",
        }
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await client.post(endpoint, headers=headers, json=payload)
        if response.status_code >= 400:
            raise RuntimeError(
                f"Google Speech failed ({response.status_code}): {_extract_error_message(response)}"
            )
        text = _extract_transcript(response.json())
        if not text:
            raise RuntimeError("Empty transcription returned from Google Speech")
        return text


def _google_language(source_lang: str) -> str:
    normalized = (source_lang or "").strip().lower()
    codes = {
        "ja": "ja-JP",
        "ja-jp": "ja-JP",
        "lg": "lg-UG",
        "lg-ug": "lg-UG",
        "ganda": "lg-UG",
        "luganda": "lg-UG",
        "ar-ps": "ar-PS",
        "he": "iw-IL",
        "iw": "iw-IL",
        "iw-il": "iw-IL",
    }
    code = codes.get(normalized)
    if not code:
        raise ValueError(
            "Google Chirp is available here for Japanese, Luganda, Palestinian Arabic, and Hebrew."
        )
    return code


def _google_location(model: str, default_location: str) -> str:
    return "us" if model == "chirp_3" else default_location


def _extract_transcript(payload: dict[str, object]) -> str:
    return " ".join(
        str(alternative.get("transcript", "")).strip()
        for result in payload.get("results", [])
        if isinstance(result, dict)
        for alternative in result.get("alternatives", [])[:1]
        if isinstance(alternative, dict)
        if str(alternative.get("transcript", "")).strip()
    ).strip()


def _extract_error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return response.text.strip()[:300] or response.reason_phrase
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict) and error.get("message"):
            return str(error["message"])
    return str(payload)[:300]
