# Field Translator (Android-first)

Real-time-ish field translation system for documentary/film shoots.

- Input: phone mic or external wireless receiver into phone.
- Pipeline: rolling audio chunks (or realtime WebRTC) -> transcript -> JA/ZH to EN translation.
- Output: large live captions + rolling session log + full-screen Monitor view to mount beside the camera LCD.
- Per-shoot **glossary** (names/places/jargon) fed into the transcription model so proper nouns are spelled correctly.
- Reusable **shoot profiles** so the glossary, context, languages, and pipeline are set once and reloaded each day.
- Export: JSON / CSV / SRT, plus a **Shoot Bundle** zip (audio + japanese.txt + english.txt + metadata.json) for searchable, re-transcribable archives.

## What is implemented

- FastAPI backend with APIs:
  - `POST /v1/session/start`
  - `GET|POST /v1/profiles`, `PUT|DELETE /v1/profiles/{id}` (reusable shoot profiles)
  - `POST /v1/realtime/connect`
  - `POST /v1/segment/process`
  - `POST /v1/text/translate`
  - `POST /v1/session/end`
  - `POST /v1/session/{id}/audio` (archive the full-session recording)
  - `GET /v1/session/{id}/export?format=json|csv|srt`
  - `GET /v1/session/{id}/bundle` (zip of audio + transcripts + metadata)
- SQLite persistence for sessions, segments, and profiles; audio archived under `FT_MEDIA_DIR`.
- Provider abstraction:
  - `mock` (default, no external API needed)
  - `openai` (real transcription + translation via API)
  - `qwen` (Alibaba DashScope: `qwen3-asr-flash` for top Japanese accuracy + `qwen-mt-turbo` translation; chunked pipeline only)
- Android-friendly web UI (`/`) with:
  - one-tap start/stop
  - shoot-profile selector (pre-fills glossary, context, languages, pipeline)
  - glossary box (names/places/jargon) that biases transcription accuracy
  - source language `Auto detect` by default (manual hint optional)
  - optional conversation context box (topic hints for better translation choices)
  - per-shoot pipeline choice:
    - `Realtime`: lowest latency (~1–2s) WebRTC path, auto-reconnects on long shoots
    - `Economical (faster chunked)`: ~4–8s chunks
    - `Economical (most accurate chunked)`: ~6–12s chunks
  - live translated caption + full-screen **Monitor view** (white-on-black, screen wake lock)
  - rolling session log
  - export buttons + Shoot Bundle download

## Quick start

### 1) Install deps

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 2) Configure (optional)

Create `backend/.env` from example:

```powershell
Copy-Item .env.example .env
```

Default is `FT_PROVIDER=mock` so it runs immediately.

### 3) Run server

```powershell
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

### 4) Open on Android

- Phone and laptop on same network.
- Open `http://<your-computer-ip>:8000/` in Chrome on Android.
- Tap **Start Session**.

### 5) Install on Android home screen (app-like)

- Open the app URL in Chrome on Android.
- Wait a few seconds for the install prompt, then tap **Install App** in the UI.
- If Chrome shows its own prompt, accept it.
- Launch from home screen like a normal app.
- If install does not appear immediately, use Chrome menu -> **Add to Home screen**.

Note: Android microphone capture may require a secure (`https`) URL depending on device/browser policy.

## True phone-only version (cloud hosted)

If you want to use the app from phone without running your laptop server each time, host this backend online.

This repo now includes `render.yaml` for easy Render deploy.

### Step-by-step (non-technical)

1. Put this folder on GitHub as a repository.
2. Create a Render account and open the dashboard.
3. Click **New +** -> **Blueprint**.
4. Select your GitHub repo and click **Apply**.
5. Wait for deploy to finish.
6. Open the generated `https://...onrender.com/health` URL and confirm you see `status: ok`.
7. Open the main app URL (`https://...onrender.com/`) on your Android phone in Chrome.
8. Tap **Install App** (or Chrome menu -> **Add to Home screen**).
9. Launch from home screen and use normally, no laptop server needed.

### Turn on real transcription and DeepSeek translation in cloud

In Render service settings -> **Environment** add:

- `FT_PROVIDER=openai`
- `FT_OPENAI_API_KEY=your_key_here`
- `FT_OPENROUTER_API_KEY=your_key_here`

Deploy once more after setting environment variables.

### Important limits to know

- `plan: starter` in `render.yaml` keeps the service always on (no idle sleep cold starts).
- This app currently uses SQLite. On many cloud setups without a persistent disk, old session/export data can be lost after restart/redeploy.
- For production reliability, use a paid always-on plan and persistent storage.

## Deploy to Fly.io (Tokyo region)

The repo includes a `Dockerfile`, `.dockerignore`, and `fly.toml` (Tokyo `nrt`,
persistent volume at `/data` for the SQLite DB + audio archive, `/health` check).

```bash
# 1. Install + sign in (adds a card; a tiny always-on VM is ~$2-4/mo)
curl -L https://fly.io/install.sh | sh
fly auth signup        # or: fly auth login

# 2. From the repo root, create the app with your own unique name,
#    then set the same name in fly.toml `app = "..."`.
fly apps create my-translator-name

# 3. Persistent storage in Tokyo (holds DB + audio so they survive deploys)
fly volumes create ft_data --region nrt --size 1

# 4. Your OpenAI key as a secret (never commit it)
fly secrets set FT_OPENAI_API_KEY="sk-...your key..."

# 5. Deploy, then open
fly deploy
fly open
```

Cost control: `min_machines_running = 1` in `fly.toml` keeps it always-on (no
cold start). Set it to `0` to scale to zero when idle (near-free, ~2-3s wake-up
on next open).

## Provider config

### Mock mode (default)

No API keys required. Useful for end-to-end UX testing.

### OpenAI mode

In `backend/.env`:

```env
FT_PROVIDER=openai
FT_OPENAI_API_KEY=your_key_here
FT_OPENROUTER_API_KEY=your_key_here
```

If key is missing while `openai` is selected, app falls back to mock.

Fast mode (Realtime WebRTC) also requires `openai` provider with a valid key.

### Qwen mode (best Japanese accuracy, cheap)

For Japanese shoots, `qwen3-asr-flash` currently has the lowest Japanese error
rate of any major model, and `qwen-mt-turbo` is a strong, very cheap JA→EN
translator. The glossary is passed as ASR recognition context, and the Context
box is passed as the Qwen-MT domain hint. Audio is processed on Alibaba Cloud
(Singapore by default).

In `backend/.env`:

```env
FT_PROVIDER=qwen
FT_QWEN_API_KEY=your_dashscope_key_here
# optional overrides:
FT_QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1
FT_QWEN_ASR_MODEL=qwen3-asr-flash
FT_QWEN_TRANSLATE_MODEL=qwen-mt-turbo
```

Get the key from Alibaba Cloud **Model Studio**. Qwen powers the chunked
("Economical") pipelines; the Realtime pipeline still uses the OpenAI provider,
so set both keys if you want to switch between them per shoot.

## Audio hookup notes (Rode Wireless Pro)

Use either:

1. USB digital path from receiver to Android (preferred).
2. 3.5mm output from receiver into Android TRRS/USB-C audio adapter.
3. Camera headphone output into Android input chain (works for rough live translation; keep headphone volume low to avoid clipping).

Avoid Bluetooth as your primary ingest if you care about stable latency.

## External monitor path (optional)

This v1 ships phone-primary UX.

External monitor option:

1. Use Android phone with USB-C video-out support.
2. Connect USB-C -> HDMI adapter to monitor (e.g., field monitor).
3. Mirror the browser UI full-screen.

No direct camera-overlay compositor is implemented in this repo.

## API request format for `/v1/segment/process`

`multipart/form-data` fields:

- `session_id` (string)
- `segment_id` (string)
- `started_at_ms` (int)
- `ended_at_ms` (int)
- `prior_context_json` (JSON list string, optional)
- `conversation_context` (string, optional)
- `glossary_terms` (string, optional; comma/newline-separated names + jargon for transcription biasing)
- `source_lang_hint` (string, optional)
- `target_lang` (string, optional)
- `audio_file` (file)

## API request format for `/v1/realtime/connect`

`application/json` body:

- `session_id` (string)
- `offer_sdp` (string)
- `source_lang_hint` (string, optional)
- `glossary_terms` (string, optional)

Returns:

- `answer_sdp` (string)
- `call_id` (string, optional)

## API request format for `/v1/text/translate`

`application/json` body:

- `session_id` (string)
- `segment_id` (string)
- `transcript_src` (string)
- `started_at_ms` (int)
- `ended_at_ms` (int)
- `prior_context_json` (string list, optional)
- `source_lang_hint` (string, optional)
- `target_lang` (string, optional)
- `conversation_context` (string, optional)

## Tests

```powershell
cd backend
pytest -q
```

## Cost per shooting day (rough, for hours-every-day filming)

Per 8-hour day, dominated by transcription:

| Pipeline | Model | ~ per hour | ~ per 8-hr day | Latency |
| --- | --- | --- | --- | --- |
| Chunked | `qwen3-asr-flash` (Qwen) | competitive* | ~$2–3* | ~3–6s |
| Chunked | Google Chirp 2 / Chirp 3 | Google Cloud pricing | Google Cloud pricing | ~3–6s |
| Realtime | realtime transcription | ~$1.00 | ~$8 | ~1–2s |

\*Qwen is billed per token ($35/M input, $0 output); per-minute lands in the
same ballpark — confirm against your usage.

Translation is negligible on top (DeepSeek V4 Flash). For long days, the chunked pipeline is the economical, robust
default; switch a specific shoot to Realtime when you need the tightest latency.
For **Japanese accuracy**, the `qwen` provider (`qwen3-asr-flash`) currently
leads — see "Qwen mode" above.

> Future option: **Gemini 3.5 Live Translate** (announced 2026-06-09) does live
> speech→text translation across 70+ languages in a single low-latency stream
> and would slot into the existing provider abstraction
> (`backend/app/services/factory.py`) as an alternative realtime backend. Not
> implemented yet — worth a half-day evaluation.

## Caveats

- Browser MediaRecorder chunk stitching is practical but not sample-accurate.
- JA/ZH accuracy depends heavily on mic quality/noise and API model behavior.
- If you need strict legal/privacy controls, add a strict-mode provider profile.

## 429 troubleshooting

If you see `429 Too Many Requests`:

1. Confirm API billing/credits are enabled for your API project.
2. Keep the default chunk cadence (now slower) or increase it further.
3. Retry after 1-2 minutes if account-level throttling was temporary.
4. Check server error text; backend now returns the provider error details.
