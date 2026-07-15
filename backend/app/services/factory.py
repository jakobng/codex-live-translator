import logging

from ..config import Settings
from .mock_processor import MockProcessor
from .model_registry import DEFAULT_TRANSCRIBE, DEFAULT_TRANSLATE
from .google_speech_transcriber import GoogleSpeechTranscriber
from .openai_processor import OpenAIProcessor
from .provider_base import SegmentProcessor
from .qwen_processor import QwenProcessor

logger = logging.getLogger(__name__)


def build_processor(settings: Settings) -> SegmentProcessor:
    provider = settings.provider.strip().lower()

    if provider == "openai":
        if not settings.openai_api_key:
            logger.warning("FT_PROVIDER=openai but FT_OPENAI_API_KEY is missing, falling back to mock provider")
            return MockProcessor()
        default_transcribe = DEFAULT_TRANSCRIBE
        google_transcriber = (
            GoogleSpeechTranscriber(
                service_account_json=settings.google_speech_service_account_json,
                project_id=settings.google_cloud_project,
                location=settings.google_speech_location,
                model=settings.google_speech_model,
                timeout_seconds=settings.segment_timeout_seconds,
            )
            if settings.google_speech_service_account_json
            and settings.google_cloud_project
            else None
        )
        return OpenAIProcessor(
            openai_api_key=settings.openai_api_key,
            openrouter_api_key=settings.openrouter_api_key,
            openrouter_base_url=settings.openrouter_base_url,
            default_transcribe=default_transcribe,
            default_translate=DEFAULT_TRANSLATE,
            timeout_seconds=settings.segment_timeout_seconds,
            google_transcriber=google_transcriber,
        )

    if provider == "qwen":
        if not settings.qwen_api_key:
            logger.warning("FT_PROVIDER=qwen but FT_QWEN_API_KEY is missing, falling back to mock provider")
            return MockProcessor()
        return QwenProcessor(
            api_key=settings.qwen_api_key,
            base_url=settings.qwen_base_url,
            asr_model=settings.qwen_asr_model,
            translate_model=settings.qwen_translate_model,
            timeout_seconds=settings.segment_timeout_seconds,
        )

    if provider != "mock":
        logger.warning("Unknown provider '%s', using mock provider", provider)

    return MockProcessor()
