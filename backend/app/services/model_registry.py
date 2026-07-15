"""Selectable models for the in-app picker.

Each friendly id maps to (provider, api_model_id) for the small set of models
the app exposes in the field.
"""

# Transcription (speech -> text). Applies to the chunked pipeline; the realtime
# WebRTC path always uses OpenAI.
# One model per intended source-language family.
TRANSCRIBE_MODELS: dict[str, tuple[str, str]] = {
    "qwen3-asr": ("openrouter", "qwen/qwen3-asr-flash-2026-02-10"),
    "google-chirp-2": ("google", "chirp_2"),
    "google-chirp-3": ("google", "chirp_3"),
}

# Translation (text -> target language).
TRANSLATE_MODELS: dict[str, tuple[str, str]] = {
    "deepseek-v4-flash": ("openrouter", "deepseek/deepseek-v4-flash"),
    "gemini-3.1-flash-lite": ("openrouter", "google/gemini-3.1-flash-lite"),
}

DEFAULT_TRANSCRIBE = "qwen3-asr"
DEFAULT_TRANSLATE = "deepseek-v4-flash"


def resolve_transcribe(model_id: str | None) -> tuple[str, str]:
    key = (model_id or "").strip()
    return TRANSCRIBE_MODELS.get(key) or TRANSCRIBE_MODELS[DEFAULT_TRANSCRIBE]


def resolve_translate(model_id: str | None) -> tuple[str, str]:
    key = (model_id or "").strip()
    return TRANSLATE_MODELS.get(key) or TRANSLATE_MODELS[DEFAULT_TRANSLATE]
