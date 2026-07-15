import asyncio
import io
import json
import logging
import shutil
import time
import uuid
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from .config import get_settings
from .language_support import (
    build_transcription_prompt,
    normalize_source_language_for_transcription,
)
from .models import (
    ContextSummarizeRequest,
    ContextSummarizeResponse,
    ProfileRecord,
    ProfileResponse,
    ProfileUpsertRequest,
    RealtimeConnectRequest,
    SegmentProcessResponse,
    SegmentRecord,
    SessionEndRequest,
    SessionEndResponse,
    SessionStartRequest,
    SessionStartResponse,
    TextTranslateRequest,
)
from .services.factory import build_processor
from .store import Store, utc_now

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO)

settings = get_settings()
store = Store(settings.db_path)
processor = build_processor(settings)


def cleanup_expired_sessions() -> None:
    """Drop sessions past the retention window and their archived audio, so
    the persistent volume never fills up mid-shoot."""
    if settings.retention_days <= 0:
        return
    session_ids = store.delete_sessions_older_than(settings.retention_days)
    if not session_ids:
        return
    freed_bytes = 0
    media_root = Path(settings.media_dir)
    for session_id in session_ids:
        session_dir = media_root / session_id
        if session_dir.exists():
            freed_bytes += sum(
                f.stat().st_size for f in session_dir.rglob("*") if f.is_file()
            )
            shutil.rmtree(session_dir, ignore_errors=True)
    logger.info(
        "Retention cleanup: removed %d session(s) older than %d days (%.1f MB of media)",
        len(session_ids),
        settings.retention_days,
        freed_bytes / 1_000_000,
    )


async def _retention_loop() -> None:
    while True:
        await asyncio.sleep(24 * 60 * 60)
        try:
            cleanup_expired_sessions()
        except Exception:  # noqa: BLE001
            logger.exception("Retention cleanup failed")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        cleanup_expired_sessions()
    except Exception:  # noqa: BLE001
        logger.exception("Retention cleanup failed")
    retention_task = asyncio.create_task(_retention_loop())
    yield
    retention_task.cancel()


app = FastAPI(title=settings.app_name, lifespan=lifespan)

origins = [item.strip() for item in settings.cors_allow_origins.split(",") if item.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins or ["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

client_dir = Path(__file__).resolve().parents[2] / "client"
if client_dir.exists():
    app.mount("/client", StaticFiles(directory=client_dir), name="client")


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "provider": settings.provider}


@app.get("/")
async def root() -> FileResponse:
    index_path = client_dir / "index.html"
    if not index_path.exists():
        raise HTTPException(status_code=404, detail="Client not found")
    return FileResponse(index_path)


@app.get("/manifest.webmanifest")
async def manifest() -> FileResponse:
    manifest_path = client_dir / "manifest.webmanifest"
    if not manifest_path.exists():
        raise HTTPException(status_code=404, detail="Manifest not found")
    return FileResponse(manifest_path, media_type="application/manifest+json")


@app.get("/sw.js")
async def service_worker() -> FileResponse:
    sw_path = client_dir / "sw.js"
    if not sw_path.exists():
        raise HTTPException(status_code=404, detail="Service worker not found")
    return FileResponse(
        sw_path,
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.post("/v1/session/start", response_model=SessionStartResponse)
async def start_session(request: SessionStartRequest) -> SessionStartResponse:
    session_id = str(uuid.uuid4())
    record = store.create_session(
        session_id=session_id,
        project_name=request.project_name,
        source_lang_hint=request.source_lang_hint,
        target_lang=request.target_lang,
        mode=request.mode,
    )
    return SessionStartResponse(session_id=record.session_id, started_at=record.created_at)


def _profile_to_response(record: ProfileRecord) -> ProfileResponse:
    return ProfileResponse(
        id=record.id,
        name=record.name,
        glossary_terms=record.glossary_terms,
        context=record.context,
        source_lang=record.source_lang,
        target_lang=record.target_lang,
        default_mode=record.default_mode,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


@app.get("/v1/profiles", response_model=list[ProfileResponse])
async def list_profiles() -> list[ProfileResponse]:
    return [_profile_to_response(profile) for profile in store.list_profiles()]


@app.post("/v1/profiles", response_model=ProfileResponse)
async def create_profile(request: ProfileUpsertRequest) -> ProfileResponse:
    now = utc_now()
    record = ProfileRecord(
        id=str(uuid.uuid4()),
        name=request.name.strip() or "Untitled profile",
        glossary_terms=request.glossary_terms.strip(),
        context=request.context.strip(),
        source_lang=request.source_lang.strip() or "auto",
        target_lang=request.target_lang.strip() or "en",
        default_mode=request.default_mode.strip() or "balanced",
        created_at=now,
        updated_at=now,
    )
    return _profile_to_response(store.upsert_profile(record))


@app.put("/v1/profiles/{profile_id}", response_model=ProfileResponse)
async def update_profile(
    profile_id: str, request: ProfileUpsertRequest
) -> ProfileResponse:
    existing = store.get_profile(profile_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Unknown profile_id")
    record = ProfileRecord(
        id=existing.id,
        name=request.name.strip() or "Untitled profile",
        glossary_terms=request.glossary_terms.strip(),
        context=request.context.strip(),
        source_lang=request.source_lang.strip() or "auto",
        target_lang=request.target_lang.strip() or "en",
        default_mode=request.default_mode.strip() or "balanced",
        created_at=existing.created_at,
        updated_at=utc_now(),
    )
    return _profile_to_response(store.upsert_profile(record))


@app.delete("/v1/profiles/{profile_id}")
async def delete_profile(profile_id: str) -> dict[str, bool]:
    if not store.delete_profile(profile_id):
        raise HTTPException(status_code=404, detail="Unknown profile_id")
    return {"deleted": True}


@app.post("/v1/realtime/connect")
async def connect_realtime(request: RealtimeConnectRequest) -> PlainTextResponse:
    session = store.get_session(request.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    if settings.provider.strip().lower() != "openai" or not settings.openai_api_key:
        raise HTTPException(
            status_code=400,
            detail="Realtime mode requires FT_PROVIDER=openai and FT_OPENAI_API_KEY",
        )

    offer_sdp = request.offer_sdp
    if not offer_sdp or not offer_sdp.strip():
        raise HTTPException(status_code=400, detail="offer_sdp is required")

    source_lang = (request.source_lang_hint or session.source_lang_hint or "auto").strip()
    transcription_config: dict[str, str] = {"model": settings.openai_transcribe_model}
    transcribe_lang = normalize_source_language_for_transcription(source_lang)
    if transcribe_lang:
        transcription_config["language"] = transcribe_lang
    glossary_prompt = build_transcription_prompt(request.glossary_terms, source_lang)
    if glossary_prompt:
        transcription_config["prompt"] = glossary_prompt

    transcription_session = {
        "type": "transcription",
        "audio": {
            "input": {
                "transcription": transcription_config,
                "turn_detection": {
                    "type": "server_vad",
                    "silence_duration_ms": 600,
                },
                "noise_reduction": {"type": "near_field"},
            }
        },
    }

    headers = {"Authorization": f"Bearer {settings.openai_api_key}"}
    files = {
        "sdp": (None, offer_sdp),
        "session": (
            None,
            json.dumps(transcription_session),
        ),
    }

    try:
        async with httpx.AsyncClient(timeout=settings.segment_timeout_seconds) as client:
            response = await client.post(
                "https://api.openai.com/v1/realtime/calls",
                headers=headers,
                files=files,
            )
    except Exception as exc:  # noqa: BLE001
        logger.exception("realtime connection failed")
        raise HTTPException(status_code=502, detail=f"Provider failed: {exc}") from exc

    if response.status_code >= 400:
        detail = _extract_error_message(response)
        raise HTTPException(status_code=502, detail=f"Provider failed: {detail}")

    answer_sdp = _normalize_sdp(response.text)
    if not answer_sdp:
        raise HTTPException(status_code=502, detail="Provider failed: Empty SDP answer")
    if "v=0" not in answer_sdp or "m=audio" not in answer_sdp:
        snippet = answer_sdp[:240].replace("\r", "\\r").replace("\n", "\\n")
        raise HTTPException(status_code=502, detail=f"Provider failed: Invalid SDP answer ({snippet})")

    call_id = response.headers.get("x-openai-call-id")
    headers: dict[str, str] = {}
    if call_id:
        headers["x-openai-call-id"] = call_id
    return PlainTextResponse(answer_sdp, media_type="application/sdp", headers=headers)


@app.post("/v1/segment/process", response_model=SegmentProcessResponse)
async def process_segment(
    session_id: str = Form(...),
    segment_id: str = Form(...),
    started_at_ms: int = Form(...),
    ended_at_ms: int = Form(...),
    prior_context_json: str | None = Form(default=None),
    conversation_context: str | None = Form(default=None),
    glossary_terms: str | None = Form(default=None),
    source_lang_hint: str | None = Form(default=None),
    target_lang: str | None = Form(default=None),
    transcribe_model: str | None = Form(default=None),
    translate_model: str | None = Form(default=None),
    audio_file: UploadFile = File(...),
) -> SegmentProcessResponse:
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    if ended_at_ms < started_at_ms:
        raise HTTPException(status_code=400, detail="ended_at_ms must be >= started_at_ms")

    try:
        prior_context_raw = json.loads(prior_context_json) if prior_context_json else []
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="prior_context_json must be valid JSON") from exc

    if not isinstance(prior_context_raw, list):
        raise HTTPException(status_code=400, detail="prior_context_json must decode to a list")

    prior_context = [str(line) for line in prior_context_raw[-settings.max_context_lines :]]
    conversation_context = (conversation_context or "").strip()
    # Fall back to the freeform context when no distilled glossary is supplied,
    # so existing clients still get some name biasing for transcription.
    glossary_terms = (glossary_terms or "").strip() or conversation_context

    chosen_source_lang = (source_lang_hint or session.source_lang_hint or "auto").strip()
    chosen_target_lang = (target_lang or session.target_lang or "en").strip()

    audio_bytes = await audio_file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="audio_file is empty")

    processing_started = time.perf_counter()
    try:
        processed = await processor.process(
            audio_bytes=audio_bytes,
            mime_type=audio_file.content_type or "audio/webm",
            source_lang=chosen_source_lang,
            target_lang=chosen_target_lang,
            prior_context=prior_context,
            conversation_context=conversation_context,
            glossary_terms=glossary_terms,
            transcribe_model=transcribe_model,
            translate_model=translate_model,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("segment processing failed")
        raise HTTPException(status_code=502, detail=f"Provider failed: {exc}") from exc

    latency_ms = int((time.perf_counter() - processing_started) * 1000)
    store.upsert_segment(
        SegmentRecord(
            session_id=session_id,
            segment_id=segment_id,
            t_start_ms=started_at_ms,
            t_end_ms=ended_at_ms,
            transcript_src=processed.transcript_src,
            translation_en=processed.translation_en,
            confidence=processed.confidence,
            latency_ms=latency_ms,
            finalized=processed.is_final,
            created_at=utc_now(),
        )
    )

    return SegmentProcessResponse(
        segment_id=segment_id,
        transcript_src=processed.transcript_src,
        translation_en=processed.translation_en,
        confidence=processed.confidence,
        latency_ms=latency_ms,
        is_final=processed.is_final,
    )


@app.post("/v1/text/translate", response_model=SegmentProcessResponse)
async def translate_text(request: TextTranslateRequest) -> SegmentProcessResponse:
    session = store.get_session(request.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    if not request.segment_id.strip():
        raise HTTPException(status_code=400, detail="segment_id is required")

    if request.ended_at_ms < request.started_at_ms:
        raise HTTPException(status_code=400, detail="ended_at_ms must be >= started_at_ms")

    transcript = request.transcript_src.strip()
    if not transcript:
        raise HTTPException(status_code=400, detail="transcript_src is empty")

    prior_context = [str(line) for line in request.prior_context_json[-settings.max_context_lines :]]
    conversation_context = (request.conversation_context or "").strip()

    chosen_source_lang = (request.source_lang_hint or session.source_lang_hint or "auto").strip()
    chosen_target_lang = (request.target_lang or session.target_lang or "en").strip()

    processing_started = time.perf_counter()
    try:
        translation = await processor.translate_text(
            transcript=transcript,
            source_lang=chosen_source_lang,
            target_lang=chosen_target_lang,
            prior_context=prior_context,
            conversation_context=conversation_context,
            translate_model=request.translate_model or None,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("text translation failed")
        raise HTTPException(status_code=502, detail=f"Provider failed: {exc}") from exc

    latency_ms = int((time.perf_counter() - processing_started) * 1000)
    store.upsert_segment(
        SegmentRecord(
            session_id=request.session_id,
            segment_id=request.segment_id,
            t_start_ms=request.started_at_ms,
            t_end_ms=request.ended_at_ms,
            transcript_src=transcript,
            translation_en=translation,
            confidence=0.7 if settings.provider.strip().lower() == "openai" else 0.25,
            latency_ms=latency_ms,
            finalized=request.is_final,
            created_at=utc_now(),
        )
    )

    return SegmentProcessResponse(
        segment_id=request.segment_id,
        transcript_src=transcript,
        translation_en=translation,
        confidence=0.7 if settings.provider.strip().lower() == "openai" else 0.25,
        latency_ms=latency_ms,
        is_final=request.is_final,
    )


@app.post("/v1/context/summarize", response_model=ContextSummarizeResponse)
async def summarize_context(request: ContextSummarizeRequest) -> ContextSummarizeResponse:
    session = store.get_session(request.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")
    if not request.new_lines:
        return ContextSummarizeResponse(
            context=request.prev_context, glossary=request.prev_glossary
        )
    try:
        context, glossary = await processor.summarize_context(
            new_lines=[str(line) for line in request.new_lines],
            prev_context=request.prev_context,
            prev_glossary=request.prev_glossary,
            manual_context=request.manual_context,
            manual_glossary=request.manual_glossary,
            source_lang=request.source_lang_hint,
            translate_model=request.translate_model or None,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("context summarize failed")
        raise HTTPException(status_code=502, detail=f"Provider failed: {exc}") from exc
    return ContextSummarizeResponse(context=context, glossary=glossary)


@app.post("/v1/session/end", response_model=SessionEndResponse)
async def end_session(request: SessionEndRequest) -> SessionEndResponse:
    session = store.end_session(request.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    ended_at = session.ended_at or utc_now()
    duration_ms = int((ended_at - session.created_at).total_seconds() * 1000)
    segments_count = store.get_segment_count(request.session_id)

    return SessionEndResponse(
        session_id=request.session_id,
        duration_ms=max(0, duration_ms),
        segments_count=segments_count,
    )


@app.get("/v1/session/{session_id}/export")
async def export_session(
    session_id: str,
    format: str = Query(default="json", pattern="^(json|csv|srt|txt)$"),
):
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    if format == "json":
        payload = store.export_json(session_id)
        return PlainTextResponse(payload, media_type="application/json")

    if format == "csv":
        payload = store.export_csv(session_id)
        return PlainTextResponse(
            payload,
            media_type="text/csv",
            headers={
                "Content-Disposition": f'attachment; filename="{session_id}.csv"',
            },
        )

    if format == "txt":
        payload = store.export_transcript_text(session_id)
        return PlainTextResponse(
            payload,
            media_type="text/plain; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="{session_id}-transcript.txt"',
            },
        )

    payload = store.export_srt(session_id)
    return PlainTextResponse(
        payload,
        media_type="application/x-subrip",
        headers={
            "Content-Disposition": f'attachment; filename="{session_id}.srt"',
        },
    )


def _audio_extension(content_type: str | None) -> str:
    value = (content_type or "").lower()
    if "ogg" in value:
        return "ogg"
    if "wav" in value:
        return "wav"
    if "mp4" in value or "m4a" in value:
        return "m4a"
    return "webm"


def _session_media_dir(session_id: str) -> Path:
    return Path(settings.media_dir) / session_id


@app.post("/v1/session/{session_id}/audio")
async def upload_session_audio(
    session_id: str, audio_file: UploadFile = File(...)
) -> dict[str, object]:
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    audio_bytes = await audio_file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="audio_file is empty")

    session_dir = _session_media_dir(session_id)
    session_dir.mkdir(parents=True, exist_ok=True)
    ext = _audio_extension(audio_file.content_type)
    target = session_dir / f"audio.{ext}"
    target.write_bytes(audio_bytes)
    return {"saved": True, "bytes": len(audio_bytes), "filename": target.name}


@app.get("/v1/session/{session_id}/bundle")
async def export_session_bundle(session_id: str) -> Response:
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Unknown session_id")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr("metadata.json", store.export_json(session_id))
        bundle.writestr("japanese.txt", store.export_source_text(session_id))
        bundle.writestr("english.txt", store.export_translation_text(session_id))
        bundle.writestr("transcript.srt", store.export_srt(session_id))
        session_dir = _session_media_dir(session_id)
        if session_dir.exists():
            for audio_path in sorted(session_dir.glob("audio.*")):
                bundle.write(audio_path, arcname=audio_path.name)

    filename = f"{session.project_name or session_id}-bundle.zip".replace(" ", "_")
    return Response(
        content=buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _extract_error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return response.text.strip()[:300] or response.reason_phrase

    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            err_type = error.get("type")
            code = error.get("code")
            details = [
                part
                for part in [
                    str(err_type) if err_type else "",
                    str(code) if code else "",
                    str(message) if message else "",
                ]
                if part
            ]
            if details:
                return " | ".join(details)

    return str(payload)[:300]


def _normalize_sdp(raw_sdp: str) -> str:
    if not raw_sdp:
        return ""
    cleaned = raw_sdp.replace("\ufeff", "")
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    lines = [line for line in cleaned.split("\n") if line.strip()]
    if not lines:
        return ""
    return "\r\n".join(lines) + "\r\n"
