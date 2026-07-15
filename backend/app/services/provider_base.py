from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass(slots=True)
class ProcessedSegment:
    transcript_src: str
    translation_en: str
    confidence: float
    is_final: bool = True


class SegmentProcessor(ABC):
    @abstractmethod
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
        raise NotImplementedError

    @abstractmethod
    async def translate_text(
        self,
        transcript: str,
        source_lang: str,
        target_lang: str,
        prior_context: list[str],
        conversation_context: str | None = None,
        translate_model: str | None = None,
    ) -> str:
        raise NotImplementedError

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
        """Return updated (context, glossary). Default: no-op (providers opt in)."""
        return prev_context, prev_glossary
