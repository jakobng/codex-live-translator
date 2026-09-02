import importlib


def _settings(**overrides):
    config = importlib.import_module("app.config")
    # _env_file=None keeps a stray local .env from leaking into the test.
    return config.Settings(_env_file=None, **overrides)


def test_factory_selects_qwen_with_key():
    factory = importlib.import_module("app.services.factory")
    qwen = importlib.import_module("app.services.qwen_processor")
    processor = factory.build_processor(
        _settings(provider="qwen", qwen_api_key="test-key")
    )
    assert isinstance(processor, qwen.QwenProcessor)


def test_factory_qwen_falls_back_to_mock_without_key():
    factory = importlib.import_module("app.services.factory")
    mock = importlib.import_module("app.services.mock_processor")
    processor = factory.build_processor(
        _settings(provider="qwen", qwen_api_key=None)
    )
    assert isinstance(processor, mock.MockProcessor)


def test_qwen_language_mapping():
    ls = importlib.import_module("app.language_support")
    assert ls.qwen_translation_language("ja") == "Japanese"
    assert ls.qwen_translation_language("en") == "English"
    assert ls.qwen_translation_language("auto") == "auto"
    assert ls.qwen_translation_language("xx", default="English") == "English"


def test_default_transcribe_is_qwen_when_openrouter_configured():
    factory = importlib.import_module("app.services.factory")
    openai_proc = importlib.import_module("app.services.openai_processor")
    processor = factory.build_processor(
        _settings(
            provider="openai",
            openai_api_key="sk-openai",
            transcribe_provider="openrouter",
            openrouter_api_key="sk-or",
        )
    )
    assert isinstance(processor, openai_proc.OpenAIProcessor)
    assert processor.default_transcribe == "qwen3-asr"
    assert processor.openrouter_api_key == "sk-or"


def test_default_transcribe_stays_qwen_without_openrouter_key():
    factory = importlib.import_module("app.services.factory")
    openai_proc = importlib.import_module("app.services.openai_processor")
    processor = factory.build_processor(
        _settings(
            provider="openai",
            openai_api_key="sk-openai",
            transcribe_provider="openrouter",
            openrouter_api_key=None,
        )
    )
    assert isinstance(processor, openai_proc.OpenAIProcessor)
    assert processor.default_transcribe == "qwen3-asr"


def test_model_registry_resolution():
    registry = importlib.import_module("app.services.model_registry")
    assert registry.resolve_transcribe("qwen3-asr")[0] == "openrouter"
    assert registry.resolve_transcribe("google-chirp-2") == ("google", "chirp_2")
    assert registry.resolve_transcribe("google-chirp-3") == ("google", "chirp_3")
    assert registry.resolve_transcribe("gpt-4o-transcribe") == registry.resolve_transcribe("qwen3-asr")
    assert registry.resolve_translate("deepseek-v4-flash")[0] == "openrouter"
    assert registry.resolve_translate("gemini-3.1-flash-lite")[1] == "google/gemini-3.1-flash-lite"
    assert registry.resolve_translate("") == registry.resolve_translate("deepseek-v4-flash")
    assert registry.resolve_translate("gpt-5.4-mini") == registry.resolve_translate("deepseek-v4-flash")


def test_factory_wires_google_speech_transcriber(monkeypatch):
    factory = importlib.import_module("app.services.factory")
    openai_proc = importlib.import_module("app.services.openai_processor")
    sentinel = object()
    monkeypatch.setattr(factory, "GoogleSpeechTranscriber", lambda **_: sentinel)

    processor = factory.build_processor(
        _settings(
            provider="openai",
            openai_api_key="sk-openai",
            google_cloud_project="tokyo-cinema-showtimes",
            google_speech_service_account_json='{"type":"service_account"}',
        )
    )

    assert isinstance(processor, openai_proc.OpenAIProcessor)
    assert processor.google_transcriber is sentinel


def test_openrouter_audio_format_mapping():
    openrouter = importlib.import_module("app.services.openrouter_transcriber")
    assert openrouter.audio_format("audio/webm;codecs=opus") == "webm"
    assert openrouter.audio_format("audio/mp4") == "m4a"
    assert openrouter.audio_format("audio/wav") == "wav"
    assert openrouter.audio_format(None) == "webm"


def test_openrouter_transcription_uses_multipart_file_upload():
    openrouter = importlib.import_module("app.services.openrouter_transcriber")
    data, files = openrouter.multipart_audio_request(
        "qwen/qwen3-asr-flash-2026-02-10", b"audio", "audio/wav", "ja"
    )

    assert data == {
        "model": "qwen/qwen3-asr-flash-2026-02-10",
        "language": "ja",
    }
    assert files == {"file": ("segment.wav", b"audio", "audio/wav")}


def test_google_chirp_uses_dialect_aware_language_codes():
    google_speech = importlib.import_module("app.services.google_speech_transcriber")

    assert google_speech._google_language("ja") == "ja-JP"
    assert google_speech._google_language("lg") == "lg-UG"
    assert google_speech._google_language("ar-ps") == "ar-PS"
    assert google_speech._google_language("he") == "iw-IL"
    assert google_speech._google_location("chirp_3", "us-central1") == "us"


def test_qwen_two_way_direction_heuristic():
    qwen = importlib.import_module("app.services.qwen_processor")
    processor = qwen.QwenProcessor(
        api_key="k",
        base_url="http://example",
        asr_model="qwen3-asr-flash",
        translate_model="qwen-mt-turbo",
        timeout_seconds=5,
    )

    # English speaker in two-way mode -> translate into the other language.
    assert processor._resolve_directions(
        "auto", "two-way-auto:ja", "Hello, how are you today?"
    ) == ("English", "Japanese")

    # Japanese speaker in two-way mode -> translate into English.
    src, tgt = processor._resolve_directions(
        "auto", "two-way-auto:ja", "こんにちは、お元気ですか。"
    )
    assert tgt == "English"

    # One-way ja -> en.
    assert processor._resolve_directions("ja", "en", "テスト") == (
        "Japanese",
        "English",
    )
