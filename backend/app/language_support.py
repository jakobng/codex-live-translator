TRANSCRIPTION_LANGUAGE_CODES = {
    "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br", "bs", "ca", "cs", "cy",
    "da", "de", "el", "en", "es", "et", "eu", "fa", "fi", "fo", "fr", "gl", "gu", "ha", "haw",
    "he", "hi", "hr", "ht", "hu", "hy", "id", "is", "it", "ja", "jw", "ka", "kk", "km", "kn",
    "ko", "la", "lb", "ln", "lo", "lt", "lv", "mg", "mi", "mk", "ml", "mn", "mr", "ms", "mt",
    "my", "ne", "nl", "nn", "no", "oc", "pa", "pl", "ps", "pt", "ro", "ru", "sa", "sd", "si",
    "sk", "sl", "sn", "so", "sq", "sr", "su", "sv", "sw", "ta", "te", "tg", "th", "tk", "tl",
    "tr", "tt", "uk", "ur", "uz", "vi", "yi", "yo", "zh",
}

LANGUAGE_HINT_NAMES = {
    "lg": "Luganda / Ganda",
    "ar-ps": "Palestinian Arabic",
    "he": "Hebrew",
    "nan": "Taiwanese Hokkien",
    "hak": "Taiwanese Hakka",
    "ami": "Amis",
    "tay": "Atayal",
    "pwn": "Paiwan",
}

TWO_WAY_TARGET_PREFIX = "two-way-auto:"

# The OpenAI transcription `prompt` is only a short biasing hint (~224 tokens),
# so we keep the glossary compact rather than passing full freeform context.
MAX_TRANSCRIPTION_PROMPT_CHARS = 900


TRANSCRIPTION_PROMPT_LANGUAGE_HINTS = {
    "lg": "The audio is Luganda, also called Ganda or Oluganda. Transcribe the Luganda as spoken.",
}


def build_transcription_prompt(
    glossary_terms: str | None,
    source_lang: str | None = None,
) -> str:
    """Distil a glossary string into a compact prompt that biases the
    transcription model toward the shoot's proper nouns and jargon.

    Accepts comma- or newline-separated terms (names, places, topics) and
    returns a single trimmed line, capped so it stays within the model's small
    prompt budget. Returns an empty string when there is nothing useful to add.
    """
    language_hint = TRANSCRIPTION_PROMPT_LANGUAGE_HINTS.get(
        (source_lang or "").strip().lower(), ""
    )
    if not glossary_terms:
        return language_hint
    parts = [
        term.strip()
        for chunk in glossary_terms.replace("\n", ",").split(",")
        for term in [chunk]
        if term.strip()
    ]
    if not parts:
        return language_hint
    joined = ", ".join(parts)
    if language_hint:
        joined = f"{language_hint} Terms: {joined}"
    if len(joined) > MAX_TRANSCRIPTION_PROMPT_CHARS:
        joined = joined[:MAX_TRANSCRIPTION_PROMPT_CHARS].rsplit(",", 1)[0].strip()
    return joined


def normalize_source_language_for_transcription(source_lang: str) -> str | None:
    normalized = (source_lang or "").strip().lower()
    if not normalized or normalized == "auto":
        return None
    if normalized in TRANSCRIPTION_LANGUAGE_CODES:
        return normalized
    return None


def describe_language_hint(language_code: str) -> str:
    normalized = (language_code or "").strip().lower()
    if not normalized:
        return "auto"
    if normalized == "auto":
        return "auto detect"
    name = LANGUAGE_HINT_NAMES.get(normalized)
    if name:
        return f"{name} ({normalized})"
    return normalized


# Qwen-MT expects language *names* (not ISO codes) for source_lang/target_lang.
QWEN_MT_LANGUAGE_NAMES = {
    "en": "English",
    "ja": "Japanese",
    "zh": "Chinese",
    "ko": "Korean",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "ar": "Arabic",
    "ar-ps": "Arabic",
    "he": "Hebrew",
    "hi": "Hindi",
    "th": "Thai",
    "vi": "Vietnamese",
    "id": "Indonesian",
}


def qwen_translation_language(code: str, default: str = "auto") -> str:
    """Map an ISO code to the language name Qwen-MT expects, or 'auto'."""
    normalized = (code or "").strip().lower()
    if not normalized or normalized == "auto":
        return "auto"
    return QWEN_MT_LANGUAGE_NAMES.get(normalized, default)


def parse_two_way_target(target_lang: str) -> str | None:
    normalized = (target_lang or "").strip().lower()
    if not normalized.startswith(TWO_WAY_TARGET_PREFIX):
        return None
    other_lang = normalized.removeprefix(TWO_WAY_TARGET_PREFIX).strip()
    if not other_lang:
        return None
    return other_lang
