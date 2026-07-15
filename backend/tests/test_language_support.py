import importlib


def test_indigenous_language_hint_falls_back_to_auto_for_transcription():
    language_support = importlib.import_module("app.language_support")
    assert language_support.normalize_source_language_for_transcription("tay") is None


def test_supported_language_hint_is_kept_for_transcription():
    language_support = importlib.import_module("app.language_support")
    assert language_support.normalize_source_language_for_transcription("ja") == "ja"


def test_luganda_hint_uses_prompt_not_language_parameter():
    language_support = importlib.import_module("app.language_support")
    assert language_support.normalize_source_language_for_transcription("lg") is None
    assert "Luganda" in language_support.build_transcription_prompt(None, "lg")


def test_language_hint_description_uses_friendly_name():
    language_support = importlib.import_module("app.language_support")
    assert language_support.describe_language_hint("tay") == "Atayal (tay)"
    assert language_support.describe_language_hint("lg") == "Luganda / Ganda (lg)"


def test_build_transcription_prompt_normalizes_terms():
    language_support = importlib.import_module("app.language_support")
    prompt = language_support.build_transcription_prompt(
        "Otoineppu,  Anno Takahiro\nTeam Mirai"
    )
    assert prompt == "Otoineppu, Anno Takahiro, Team Mirai"


def test_build_transcription_prompt_handles_empty():
    language_support = importlib.import_module("app.language_support")
    assert language_support.build_transcription_prompt(None) == ""
    assert language_support.build_transcription_prompt("  ,  \n ") == ""
