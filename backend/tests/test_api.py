import importlib
import io
import json
import sqlite3
import zipfile
from datetime import timedelta

from fastapi.testclient import TestClient


def build_client(tmp_path, monkeypatch):
    monkeypatch.setenv("FT_DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("FT_PROVIDER", "mock")

    from app.config import get_settings

    get_settings.cache_clear()
    import app.main as main

    main = importlib.reload(main)
    return TestClient(main.app)


def test_end_to_end_session(tmp_path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)

    manifest_response = client.get("/manifest.webmanifest")
    assert manifest_response.status_code == 200

    sw_response = client.get("/sw.js")
    assert sw_response.status_code == 200

    start_response = client.post(
        "/v1/session/start",
        json={
            "project_name": "street-doc",
            "source_lang_hint": "ja",
            "target_lang": "en",
            "mode": "balanced",
        },
    )
    assert start_response.status_code == 200
    session_id = start_response.json()["session_id"]

    seg_response = client.post(
        "/v1/segment/process",
        data={
            "session_id": session_id,
            "segment_id": "seg-1",
            "started_at_ms": "0",
            "ended_at_ms": "8000",
            "prior_context_json": json.dumps(["hello context"]),
            "source_lang_hint": "ja",
            "target_lang": "en",
        },
        files={"audio_file": ("seg.webm", b"abc123", "audio/webm")},
    )
    assert seg_response.status_code == 200
    payload = seg_response.json()
    assert payload["segment_id"] == "seg-1"
    assert payload["translation_en"]

    realtime_connect_response = client.post(
        "/v1/realtime/connect",
        json={
            "session_id": session_id,
            "offer_sdp": "v=0",
            "source_lang_hint": "ja",
        },
    )
    assert realtime_connect_response.status_code == 400
    assert "requires FT_PROVIDER=openai" in realtime_connect_response.text

    text_translate_response = client.post(
        "/v1/text/translate",
        json={
            "session_id": session_id,
            "segment_id": "seg-2",
            "transcript_src": "konnichiwa",
            "started_at_ms": 8000,
            "ended_at_ms": 12000,
            "prior_context_json": ["hello context"],
            "source_lang_hint": "ja",
            "target_lang": "en",
            "conversation_context": "street interview",
            "is_final": False,
        },
    )
    assert text_translate_response.status_code == 200
    text_payload = text_translate_response.json()
    assert text_payload["segment_id"] == "seg-2"
    assert text_payload["translation_en"]
    assert text_payload["is_final"] is False

    end_response = client.post("/v1/session/end", json={"session_id": session_id})
    assert end_response.status_code == 200
    assert end_response.json()["segments_count"] == 2

    export_response = client.get(f"/v1/session/{session_id}/export?format=json")
    assert export_response.status_code == 200
    exported = export_response.json()
    assert exported["session"]["session_id"] == session_id
    assert len(exported["segments"]) == 2

    text_export_response = client.get(f"/v1/session/{session_id}/export?format=txt")
    assert text_export_response.status_code == 200
    assert text_export_response.headers["content-type"].startswith("text/plain")
    assert text_export_response.text == "\n".join(
        [
            "00:00:00,000 --> 00:00:08,000",
            payload["transcript_src"],
            payload["translation_en"],
            "",
            "00:00:08,000 --> 00:00:12,000",
            "konnichiwa",
            text_payload["translation_en"],
            "",
        ]
    )


def test_audio_archive_and_bundle(tmp_path, monkeypatch):
    monkeypatch.setenv("FT_MEDIA_DIR", str(tmp_path / "media"))
    client = build_client(tmp_path, monkeypatch)

    session_id = client.post(
        "/v1/session/start",
        json={"project_name": "otoineppu", "source_lang_hint": "ja", "target_lang": "en"},
    ).json()["session_id"]

    segment_response = client.post(
        "/v1/segment/process",
        data={
            "session_id": session_id,
            "segment_id": "seg-1",
            "started_at_ms": "0",
            "ended_at_ms": "4000",
            "glossary_terms": "Otoineppu, Team Mirai",
            "source_lang_hint": "ja",
            "target_lang": "en",
        },
        files={"audio_file": ("seg.webm", b"abc123", "audio/webm")},
    )
    assert segment_response.status_code == 200
    segment_payload = segment_response.json()

    audio_response = client.post(
        f"/v1/session/{session_id}/audio",
        files={"audio_file": ("audio.webm", b"full-session-audio-bytes", "audio/webm")},
    )
    assert audio_response.status_code == 200
    assert audio_response.json()["saved"] is True

    bundle_response = client.get(f"/v1/session/{session_id}/bundle")
    assert bundle_response.status_code == 200
    assert bundle_response.headers["content-type"] == "application/zip"

    with zipfile.ZipFile(io.BytesIO(bundle_response.content)) as bundle:
        names = set(bundle.namelist())
        assert {"metadata.json", "japanese.txt", "english.txt", "transcript.srt", "audio.webm"} <= names
        assert bundle.read("japanese.txt").decode() == segment_payload["transcript_src"]
        assert bundle.read("english.txt").decode() == segment_payload["translation_en"]
        assert bundle.read("audio.webm") == b"full-session-audio-bytes"


def test_profile_lifecycle(tmp_path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)

    assert client.get("/v1/profiles").json() == []

    create_response = client.post(
        "/v1/profiles",
        json={
            "name": "Otoineppu",
            "glossary_terms": "Otoineppu, Anno Takahiro, Team Mirai",
            "context": "digital democracy documentary",
            "source_lang": "ja",
            "target_lang": "en",
            "default_mode": "realtime",
        },
    )
    assert create_response.status_code == 200
    profile = create_response.json()
    profile_id = profile["id"]
    assert profile["name"] == "Otoineppu"
    assert profile["default_mode"] == "realtime"

    listed = client.get("/v1/profiles").json()
    assert len(listed) == 1
    assert listed[0]["glossary_terms"].startswith("Otoineppu")

    update_response = client.put(
        f"/v1/profiles/{profile_id}",
        json={
            "name": "Otoineppu Village Hall",
            "glossary_terms": "Otoineppu, Anno Takahiro",
            "context": "",
            "source_lang": "ja",
            "target_lang": "en",
            "default_mode": "balanced",
        },
    )
    assert update_response.status_code == 200
    assert update_response.json()["name"] == "Otoineppu Village Hall"

    delete_response = client.delete(f"/v1/profiles/{profile_id}")
    assert delete_response.status_code == 200
    assert client.get("/v1/profiles").json() == []
    assert client.delete(f"/v1/profiles/{profile_id}").status_code == 404


def test_retention_cleanup(tmp_path, monkeypatch):
    monkeypatch.setenv("FT_MEDIA_DIR", str(tmp_path / "media"))
    monkeypatch.setenv("FT_RETENTION_DAYS", "30")
    client = build_client(tmp_path, monkeypatch)

    import app.main as main
    from app.store import utc_now

    old_session_id = client.post(
        "/v1/session/start",
        json={"project_name": "old-shoot", "source_lang_hint": "ja", "target_lang": "en"},
    ).json()["session_id"]
    client.post(
        "/v1/segment/process",
        data={
            "session_id": old_session_id,
            "segment_id": "seg-1",
            "started_at_ms": "0",
            "ended_at_ms": "4000",
            "source_lang_hint": "ja",
            "target_lang": "en",
        },
        files={"audio_file": ("seg.webm", b"abc123", "audio/webm")},
    )
    client.post("/v1/session/end", json={"session_id": old_session_id})
    client.post(
        f"/v1/session/{old_session_id}/audio",
        files={"audio_file": ("audio.webm", b"old-audio-bytes", "audio/webm")},
    )

    fresh_session_id = client.post(
        "/v1/session/start",
        json={"project_name": "fresh-shoot", "source_lang_hint": "ja", "target_lang": "en"},
    ).json()["session_id"]

    # Push the old session past the retention window.
    stale = (utc_now() - timedelta(days=40)).isoformat()
    with sqlite3.connect(tmp_path / "test.db") as conn:
        conn.execute(
            "UPDATE sessions SET created_at = ?, ended_at = ? WHERE session_id = ?",
            (stale, stale, old_session_id),
        )

    old_media_dir = tmp_path / "media" / old_session_id
    assert old_media_dir.exists()

    main.cleanup_expired_sessions()

    assert main.store.get_session(old_session_id) is None
    assert main.store.get_segments(old_session_id) == []
    assert not old_media_dir.exists()
    assert main.store.get_session(fresh_session_id) is not None


def test_retention_disabled_keeps_everything(tmp_path, monkeypatch):
    monkeypatch.setenv("FT_RETENTION_DAYS", "0")
    client = build_client(tmp_path, monkeypatch)

    import app.main as main
    from app.store import utc_now

    session_id = client.post(
        "/v1/session/start",
        json={"project_name": "keep-forever", "source_lang_hint": "ja", "target_lang": "en"},
    ).json()["session_id"]

    stale = (utc_now() - timedelta(days=400)).isoformat()
    with sqlite3.connect(tmp_path / "test.db") as conn:
        conn.execute(
            "UPDATE sessions SET created_at = ? WHERE session_id = ?",
            (stale, session_id),
        )

    main.cleanup_expired_sessions()
    assert main.store.get_session(session_id) is not None
