from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_name: str = "Field Translator"
    environment: str = "dev"
    db_path: str = "field_translator.db"
    media_dir: str = "media"

    provider: str = "mock"  # mock | openai | qwen

    openai_api_key: str | None = None
    openai_transcribe_model: str = "gpt-4o-transcribe"

    # Alibaba DashScope (Qwen) — best-in-class Japanese ASR + cheap MT.
    qwen_api_key: str | None = None
    qwen_base_url: str = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
    qwen_asr_model: str = "qwen3-asr-flash"
    qwen_translate_model: str = "qwen-mt-turbo"

    # Optional: route transcription to OpenRouter (e.g. qwen3-asr-flash, the
    # Japanese-accuracy leader) while OpenAI still does translation.
    # transcribe_provider: openai | openrouter
    transcribe_provider: str = "openai"
    openrouter_api_key: str | None = None
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    openrouter_transcribe_model: str = "qwen/qwen3-asr-flash-2026-02-10"

    # Google Cloud Speech-to-Text v2. Used for direct Chirp 2 Luganda/Ganda
    # transcription; this needs a service account, not a browser API key.
    google_cloud_project: str | None = None
    google_speech_service_account_json: str | None = None
    google_speech_location: str = "us-central1"
    google_speech_model: str = "chirp_2"

    max_context_lines: int = 6
    segment_timeout_seconds: int = 45
    cors_allow_origins: str = "*"

    # Sessions (DB rows + archived audio) older than this are deleted so the
    # persistent volume never fills up mid-shoot. 0 keeps everything forever.
    retention_days: int = 30

    model_config = SettingsConfigDict(
        env_prefix="FT_",
        env_file=".env",
        extra="ignore",
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()
