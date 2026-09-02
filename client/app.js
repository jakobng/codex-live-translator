const MAX_CONTEXT_LINES = 6;
const REALTIME_MODE = "realtime";
const REALTIME_PREVIEW_MIN_INTERVAL_MS = 1500;
const REALTIME_PREVIEW_MIN_CHARS = 18;

const VAD_SILENCE_THRESHOLD = 0.012;
const VAD_SILENCE_DURATION_MS = 650;
const VAD_MIN_CHUNK_MS = 3000;
// ponytail: bounded latency wins here; use Realtime when even 8s is too slow.
const VAD_MAX_CHUNK_BALANCED = 12000;
const VAD_MAX_CHUNK_LATENCY = 8000;
// A chunk whose loudest moment never reaches this is treated as silence and is
// not sent for transcription (prevents glossary/context hallucination on quiet).
const SPEECH_RMS_THRESHOLD = 0.02;

const OFFLINE_DB_NAME = "ft-offline";
const OFFLINE_DB_VERSION = 1;
const OFFLINE_STORE = "pending-segments";
const HEALTH_CHECK_INTERVAL_MS = 15000;
const SAVE_AFTER_RECORDING_KEY = "ft-save-after-recording";
const SAVE_DESTINATION_KEY = "ft-save-destination";
const ARCHIVE_AUDIO_KEY = "ft-archive-audio";

const els = {
  projectName: document.getElementById("projectName"),
  sourceLang: document.getElementById("sourceLang"),
  targetLang: document.getElementById("targetLang"),
  conversationMode: document.getElementById("conversationMode"),
  conversationContext: document.getElementById("conversationContext"),
  glossaryTerms: document.getElementById("glossaryTerms"),
  autoContext: document.getElementById("autoContext"),
  autoContextView: document.getElementById("autoContextView"),
  transcribeModel: document.getElementById("transcribeModel"),
  translateModel: document.getElementById("translateModel"),
  profileSelect: document.getElementById("profileSelect"),
  saveProfileBtn: document.getElementById("saveProfileBtn"),
  deleteProfileBtn: document.getElementById("deleteProfileBtn"),
  mode: document.getElementById("mode"),
  settingsToggle: document.getElementById("settingsToggle"),
  settingsPanel: document.getElementById("settingsPanel"),
  swapDirectionBtn: document.getElementById("swapDirectionBtn"),
  audioDevice: document.getElementById("audioDevice"),
  ttsEnabled: document.getElementById("ttsEnabled"),
  installBtn: document.getElementById("installBtn"),
  startBtn: document.getElementById("startBtn"),
  stopBtn: document.getElementById("stopBtn"),
  status: document.getElementById("status"),
  connDot: document.getElementById("connDot"),
  levelBar: document.getElementById("levelBar"),
  testMicBtn: document.getElementById("testMicBtn"),
  micLabel: document.getElementById("micLabel"),
  fontDown: document.getElementById("fontDown"),
  fontUp: document.getElementById("fontUp"),
  monitorBtn: document.getElementById("monitorBtn"),
  monitorExitBtn: document.getElementById("monitorExitBtn"),
  monitorOverlay: document.getElementById("monitorOverlay"),
  monitorHistory: document.getElementById("monitorHistory"),
  monitorTranscript: document.getElementById("monitorTranscript"),
  monitorConnDot: document.getElementById("monitorConnDot"),
  monitorLevelBar: document.getElementById("monitorLevelBar"),
  monitorMic: document.getElementById("monitorMic"),
  monitorFontDown: document.getElementById("monitorFontDown"),
  monitorFontUp: document.getElementById("monitorFontUp"),
  monitorJumpBtn: document.getElementById("monitorJumpBtn"),
  micHelpOverlay: document.getElementById("micHelpOverlay"),
  micHelpIntro: document.getElementById("micHelpIntro"),
  micHelpSteps: document.getElementById("micHelpSteps"),
  micHelpRetryBtn: document.getElementById("micHelpRetryBtn"),
  micHelpCloseBtn: document.getElementById("micHelpCloseBtn"),
  captionStage: document.getElementById("captionStage"),
  sourceLanguageLabel: document.getElementById("sourceLanguageLabel"),
  targetLanguageLabel: document.getElementById("targetLanguageLabel"),
  liveCaption: document.getElementById("liveCaption"),
  liveTranscript: document.getElementById("liveTranscript"),
  logList: document.getElementById("logList"),
  exportTextBtn: document.getElementById("exportTextBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  exportCsvBtn: document.getElementById("exportCsvBtn"),
  exportSrtBtn: document.getElementById("exportSrtBtn"),
  exportBundleBtn: document.getElementById("exportBundleBtn"),
  savePanel: document.getElementById("savePanel"),
  archiveAudio: document.getElementById("archiveAudio"),
  saveAfterRecording: document.getElementById("saveAfterRecording"),
  saveDestination: document.getElementById("saveDestination"),
  savePrompt: document.getElementById("savePrompt"),
  savePromptDetails: document.getElementById("savePromptDetails"),
  saveTranscriptNowBtn: document.getElementById("saveTranscriptNowBtn"),
  copyTranscriptBtn: document.getElementById("copyTranscriptBtn"),
  dismissSavePromptBtn: document.getElementById("dismissSavePromptBtn"),
};

let mediaRecorder;
let mediaStream;
let recorderOptions = {};
let sessionRecorder = null;
let sessionAudioParts = [];
let lastSessionAudioBlob = null;
let chunkStopTimer;
let captureActive = false;
let sessionId = null;
let sessionStartEpochMs = 0;
let segmentCounter = 0;
let requestQueue = [];
let queueActive = false;
let recentTranslations = [];
let lastChunkEndedAtMs = 0;
let currentChunkMs = 10000;
let activeMode = "balanced";
let activeConversationMode = "single";
let deferredInstallPrompt = null;
let profiles = [];
// Rolling display history for the Monitor view (separate from the 4-line AI
// context in recentTranslations). All lines keep the same type size; only
// brightness changes so finalized text does not shrink.
let captionHistory = [];
let monitorLiveLine = "";
// Deep buffer so the operator can scroll back and catch up between takes;
// only the last few lines get the fade treatment.
const MONITOR_HISTORY_MAX = 200;
const MONITOR_FADE_LINES = 6;
// While the user is scrolled back, new captions must not yank the view down.
let monitorPinned = true;
const TWO_WAY_TARGET_PREFIX = "two-way-auto:";

let rtcPeerConnection = null;
let rtcDataChannel = null;
let rtcPartialTranscript = "";
let rtcLastEndedAtMs = 0;
let rtcCurrentSegmentId = null;
let rtcCurrentSegmentStartMs = 0;
let rtcLastPreviewAtMs = 0;
let rtcLastPreviewTranscript = "";
let realtimeTextQueue = [];
let realtimeTextQueueActive = false;
let realtimeRotateTimer = null;
let realtimeReconnecting = false;
// OpenAI realtime calls are capped (~30 min); rotate before that so multi-hour
// shoots never drop the caption feed.
const REALTIME_ROTATE_MS = 25 * 60 * 1000;

let audioContext = null;
let analyserNode = null;
let levelAnimFrame = null;
const wakeLockState = { sentinel: null, request: null };
let captionFontScale = parseFloat(localStorage.getItem("ft-font-scale") || "1.0");
let connectionHealthy = true;
let healthCheckInterval = null;
let vadCheckInterval = null;
let vadSilenceStartMs = 0;
let chunkStartedAtMs = 0;
let chunkMaxRms = 0;
let lastDisplayedTranscript = "";
let offlineDB = null;

// ── Utility ──────────────────────────────────────────────────────────

function setStatus(msg) {
  els.status.textContent = msg;
}

function setConnHealth(healthy) {
  connectionHealthy = healthy;
  const cls = healthy ? "conn-dot conn-ok" : "conn-dot conn-bad";
  if (els.connDot) {
    els.connDot.className = cls;
  }
  if (els.monitorConnDot) {
    els.monitorConnDot.className = cls;
  }
}

function setRunningState(running) {
  els.startBtn.disabled = running;
  els.stopBtn.disabled = !running;
}

function setExportState(enabled) {
  if (els.exportTextBtn) {
    els.exportTextBtn.disabled = !enabled;
  }
  els.exportJsonBtn.disabled = !enabled;
  els.exportCsvBtn.disabled = !enabled;
  els.exportSrtBtn.disabled = !enabled;
  if (els.exportBundleBtn) {
    els.exportBundleBtn.disabled = !enabled;
  }
}

function isStandaloneMode() {
  if (window.matchMedia("(display-mode: standalone)").matches) {
    return true;
  }
  return window.navigator.standalone === true;
}

function updateInstallButton() {
  if (!els.installBtn) {
    return;
  }
  const canInstall = Boolean(deferredInstallPrompt) && !isStandaloneMode();
  els.installBtn.hidden = !canInstall;
  els.installBtn.disabled = !canInstall;
}

async function installApp() {
  if (!deferredInstallPrompt) {
    return;
  }
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  promptEvent.prompt();
  try {
    await promptEvent.userChoice;
  } finally {
    updateInstallButton();
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  try {
    await navigator.serviceWorker.register("/sw.js");
  } catch (error) {
    console.warn("service worker registration failed", error);
  }
}

function makeSegmentId() {
  segmentCounter += 1;
  return `seg-${segmentCounter.toString().padStart(4, "0")}`;
}

function relMs(nowMs) {
  return Math.max(0, nowMs - sessionStartEpochMs);
}

function guessExtension(mimeType) {
  if (!mimeType) {
    return "webm";
  }
  if (mimeType.includes("ogg")) {
    return "ogg";
  }
  if (mimeType.includes("wav")) {
    return "wav";
  }
  if (mimeType.includes("mp4")) {
    return "m4a";
  }
  return "webm";
}

function chunkMsForMode(mode) {
  return mode === "latency" ? VAD_MAX_CHUNK_LATENCY : VAD_MAX_CHUNK_BALANCED;
}

function isRealtimeMode(mode) {
  return mode === REALTIME_MODE;
}


function getLanguageLabel(code) {
  const normalized = (code || "").trim().toLowerCase();
  const sourceOpt = [...els.sourceLang.options].find((o) => o.value === normalized);
  if (sourceOpt) {
    return sourceOpt.textContent;
  }
  if (!normalized || normalized === "auto") {
    return "Auto detect";
  }
  return normalized;
}

function getDirectionLanguages() {
  const source = els.sourceLang.value.trim() || "auto";
  const target = els.targetLang.value.trim() || "en";
  if (activeConversationMode === "two-way") {
    const otherLang = source.toLowerCase() === "en" ? target : source;
    return {
      sourceLang: "auto",
      targetLang: `${TWO_WAY_TARGET_PREFIX}${(otherLang || "es").trim() || "es"}`,
    };
  }
  return { sourceLang: source, targetLang: target };
}

function getTranscribeModel() {
  return (els.transcribeModel && els.transcribeModel.value) || "";
}

function getTranslateModel() {
  return (els.translateModel && els.translateModel.value) || "";
}

function restoreModelSelections() {
  const t = localStorage.getItem("ft-transcribe-model");
  if (
    t &&
    els.transcribeModel &&
    [...els.transcribeModel.options].some((option) => option.value === t)
  ) {
    els.transcribeModel.value = t;
  }
  const m = localStorage.getItem("ft-translate-model");
  if (m && [...els.translateModel.options].some((option) => option.value === m)) {
    els.translateModel.value = m;
  }
  const s = localStorage.getItem("ft-source-lang");
  if (
    s &&
    els.sourceLang &&
    [...els.sourceLang.options].some((option) => option.value === s)
  ) {
    els.sourceLang.value = s;
  }
}

function getTwoWayOtherLanguage() {
  const source = els.sourceLang.value.trim() || "auto";
  const target = els.targetLang.value.trim() || "en";
  return source.toLowerCase() === "en" ? target : source;
}

function updateLanguageLabels() {
  if (els.sourceLanguageLabel) {
    if (activeConversationMode === "two-way") {
      const otherLang = getTwoWayOtherLanguage();
      els.sourceLanguageLabel.textContent = `Other side | ${getLanguageLabel(otherLang)}`;
    } else {
      const source = getDirectionLanguages().sourceLang;
      els.sourceLanguageLabel.textContent = `Speaker | ${getLanguageLabel(source)}`;
    }
  }
  if (els.targetLanguageLabel) {
    if (activeConversationMode === "two-way") {
      els.targetLanguageLabel.textContent = "English side | English";
    } else {
      const target = getDirectionLanguages().targetLang;
      els.targetLanguageLabel.textContent = `Translation | ${getLanguageLabel(target)}`;
    }
  }
}

function updateDirectionButton() {
  if (!els.swapDirectionBtn) {
    return;
  }
  const source = els.sourceLang.value.trim() || "auto";
  const target = els.targetLang.value.trim() || "en";
  const canToggle = activeConversationMode !== "two-way";
  els.swapDirectionBtn.disabled = true;
  els.swapDirectionBtn.hidden = true;
  if (canToggle) {
    els.swapDirectionBtn.textContent = `Translation (${getLanguageLabel(source)} → ${getLanguageLabel(target)})`;
  } else {
    const otherLang = getTwoWayOtherLanguage();
    els.swapDirectionBtn.textContent = `Auto direction (${getLanguageLabel(otherLang)} ↔ English)`;
  }
  updateLanguageLabels();
}

function toggleSettingsPanel() {
  if (!els.settingsPanel || !els.settingsToggle) {
    return;
  }
  const opening = els.settingsPanel.classList.contains("settings-collapsed");
  els.settingsPanel.classList.toggle("settings-collapsed", !opening);
  els.settingsPanel.classList.toggle("settings-open", opening);
  els.settingsToggle.textContent = opening ? "Hide Settings" : "Show Settings";
  els.settingsToggle.setAttribute("aria-expanded", opening ? "true" : "false");
}


function setLiveCaptionText(text) {
  if (els.liveCaption) {
    els.liveCaption.textContent = text;
  }
  // In the Monitor view this is the in-progress (newest) line at the bottom.
  monitorLiveLine = text;
  renderMonitorHistory();
}

// Move a finalized line into the rolling history and clear the live line.
function commitCaptionLine(text) {
  const line = (text || "").trim();
  if (line) {
    captionHistory.push(line);
    captionHistory = captionHistory.slice(-MONITOR_HISTORY_MAX);
  }
  monitorLiveLine = "";
  renderMonitorHistory();
}

// The history uses flex-direction: column-reverse (newest line is the first
// DOM child), so the browser keeps the view glued to the bottom on its own —
// no scroll forcing that could fight the user's finger. scrollTop is 0 at the
// bottom and goes negative as the user scrolls back.
function monitorIsAtBottom() {
  return Math.abs(els.monitorHistory.scrollTop) <= 40;
}

function updateMonitorJumpButton() {
  if (els.monitorJumpBtn) {
    els.monitorJumpBtn.hidden = monitorPinned;
  }
}

function monitorJumpToLatest() {
  monitorPinned = true;
  if (els.monitorHistory) {
    els.monitorHistory.scrollTop = 0;
  }
  updateMonitorJumpButton();
  renderMonitorHistory();
}

function renderMonitorHistory() {
  if (!monitorActive || !els.monitorHistory) {
    return;
  }
  const lines = monitorLiveLine
    ? [...captionHistory, monitorLiveLine]
    : [...captionHistory];
  if (!lines.length) {
    lines.push("Listening…");
  }
  const previousScrollTop = els.monitorHistory.scrollTop;
  els.monitorHistory.innerHTML = "";
  // column-reverse: append newest first so it renders at the bottom.
  for (let idx = lines.length - 1; idx >= 0; idx--) {
    const div = document.createElement("div");
    div.className = "monitor-line";
    const fromBottom = lines.length - 1 - idx; // 0 = newest
    if (fromBottom === 0) {
      div.classList.add("is-current");
    } else if (monitorPinned && fromBottom < MONITOR_FADE_LINES) {
      div.style.opacity = String(Math.max(0.22, 0.7 - (fromBottom - 1) * 0.16));
    } else {
      // Older lines (and everything while scrolled back) stay readable.
      div.style.opacity = monitorPinned ? "0.22" : "0.9";
    }
    div.textContent = lines[idx];
    els.monitorHistory.appendChild(div);
  }
  if (!monitorPinned) {
    // Keep the reading position while the user is catching up.
    els.monitorHistory.scrollTop = previousScrollTop;
  }
  updateMonitorJumpButton();
}

function setLiveTranscriptText(text) {
  if (els.liveTranscript) {
    els.liveTranscript.textContent = text;
  }
  if (els.monitorTranscript) {
    els.monitorTranscript.textContent = text;
  }
}

function updateConversationLayout() {
  if (!els.captionStage) {
    return;
  }
  if (activeConversationMode === "two-way") {
    els.captionStage.classList.add("caption-stage-two-way");
  } else {
    els.captionStage.classList.remove("caption-stage-two-way");
  }
}

// ── Audio Device Selection ───────────────────────────────────────────

let externalDeviceId = "";
let builtinDeviceId = "";

async function enumerateAudioDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices.filter((d) => d.kind === "audioinput");
    buildAudioDeviceOptions(audioInputs);
  } catch (err) {
    console.warn("Failed to enumerate audio devices", err);
  }
}

// Collapse the raw device list into two clear choices — "Phone mic" and
// "USB / external mic" — and auto-pick the USB mic whenever one is plugged in.
function buildAudioDeviceOptions(audioInputs) {
  const real = audioInputs.filter(
    (d) =>
      d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications",
  );
  const external = real.find((d) => labelIsExternal(d.label)) || null;
  const builtin = real.find((d) => d !== external) || null;
  externalDeviceId = external ? external.deviceId : "";
  builtinDeviceId = builtin ? builtin.deviceId : "";

  els.audioDevice.innerHTML = "";
  const phoneOpt = document.createElement("option");
  phoneOpt.value = builtinDeviceId;
  phoneOpt.textContent = "Phone mic (built-in)";
  els.audioDevice.appendChild(phoneOpt);
  if (external) {
    const usbOpt = document.createElement("option");
    usbOpt.value = externalDeviceId;
    usbOpt.textContent = "USB / external mic (Rode)";
    els.audioDevice.appendChild(usbOpt);
  }

  // Default preference ("auto") prefers the USB mic when one is present.
  const pref = localStorage.getItem("ft-audio-pref") || "auto";
  els.audioDevice.value =
    pref === "phone" || !external ? builtinDeviceId : externalDeviceId;
  reportDetectedDevices();
}

function reportDetectedDevices() {
  if (captureActive || !els.micLabel) {
    return;
  }
  if (externalDeviceId) {
    const selectedUsb = els.audioDevice.value === externalDeviceId;
    els.micLabel.textContent = selectedUsb
      ? 'USB mic detected ✓ and selected. Tap "Mic test" to confirm signal.'
      : 'USB mic detected — switch Audio Input to "USB / external mic".';
    els.micLabel.className = "mic-label mic-ok";
  } else {
    els.micLabel.textContent =
      'No USB mic detected — using phone mic. Plug in the Rode, then tap "Mic test".';
    els.micLabel.className = "mic-label";
  }
}

function labelIsExternal(label) {
  return /rode|wireless|usb|external|headset|headphone|wired|line.?in|audio.?interface|interface|dac/i.test(
    label || "",
  );
}

function getAudioConstraints() {
  const deviceId = els.audioDevice.value;
  const external = !!deviceId && deviceId === externalDeviceId;
  const constraints = {
    echoCancellation: !external,
    noiseSuppression: !external,
    autoGainControl: !external,
  };
  if (deviceId) {
    constraints.deviceId = { exact: deviceId };
  }
  return constraints;
}

// Single entry point for opening the mic. If the remembered device is gone
// (Rode unplugged, new browser profile), fall back to the default mic instead
// of failing the whole session.
async function acquireMicStream() {
  const constraints = getAudioConstraints();
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: constraints });
  } catch (err) {
    if (err?.name === "OverconstrainedError" && constraints.deviceId) {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    }
    throw err;
  }
}

// ── Microphone Permission Help ───────────────────────────────────────

function isMicPermissionError(err) {
  return (
    err?.name === "NotAllowedError" ||
    err?.name === "PermissionDeniedError" ||
    err?.name === "SecurityError"
  );
}

// Short, human status-line text for the mic errors people actually hit.
function describeMicError(err) {
  if (isMicPermissionError(err)) {
    return "microphone access is blocked for this site";
  }
  if (err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError") {
    return "no microphone found — check the mic is connected";
  }
  if (err?.name === "NotReadableError" || err?.name === "TrackStartError") {
    return "microphone is busy — close other apps using it and retry";
  }
  return err?.message || "unknown microphone error";
}

// Per-platform recovery steps. Browsers never re-ask once the mic is blocked,
// so the user has to flip the site permission by hand — walk them through it.
function micPermissionHelp() {
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);

  if (isIOS) {
    const isSafari = !/CriOS|FxiOS|EdgiOS|Brave/i.test(ua);
    if (isSafari) {
      return {
        intro:
          "Safari has the microphone blocked for this site. The browser won't ask again on its own — allow it manually:",
        steps: [
          "Tap the “aA” (or puzzle-piece) icon at the left of the address bar.",
          "Tap “Website Settings”.",
          "Set Microphone to “Allow”.",
          "If there's no Microphone entry there: open iOS Settings → Apps → Safari → Microphone and turn it on.",
          "Come back here and tap “Try again”.",
        ],
      };
    }
    return {
      intro:
        "This browser has the microphone blocked. On iPhone/iPad the permission lives in iOS Settings:",
      steps: [
        "Open iOS Settings and find this browser app (e.g. Chrome, Brave).",
        "Turn on its Microphone permission.",
        "Reload this page, then tap “Try again”.",
      ],
    };
  }

  if (isAndroid) {
    return {
      intro:
        "The browser has the microphone blocked for this site (it remembers a past “Block” and won't ask again). To unblock:",
      steps: [
        "Tap the icon at the left of the address bar (padlock or sliders).",
        "Tap “Permissions” (or “Site settings”).",
        "Set Microphone to “Allow”.",
        "If Microphone doesn't appear at all: browser Settings → Site settings → Microphone → make sure it's enabled and this site isn't under “Blocked”.",
        "Also check Android Settings → Apps → your browser → Permissions → Microphone is allowed.",
        "Come back here and tap “Try again”.",
      ],
    };
  }

  return {
    intro:
      "The browser has the microphone blocked for this site. To unblock:",
    steps: [
      "Click the padlock / camera icon in the address bar.",
      "Set Microphone to “Allow”.",
      "Reload the page, then click “Try again”.",
    ],
  };
}

function showMicHelp() {
  if (!els.micHelpOverlay) {
    return;
  }
  const help = micPermissionHelp();
  if (els.micHelpIntro) {
    els.micHelpIntro.textContent = help.intro;
  }
  if (els.micHelpSteps) {
    els.micHelpSteps.innerHTML = "";
    help.steps.forEach((step) => {
      const li = document.createElement("li");
      li.textContent = step;
      els.micHelpSteps.appendChild(li);
    });
  }
  els.micHelpOverlay.hidden = false;
}

function hideMicHelp() {
  if (els.micHelpOverlay) {
    els.micHelpOverlay.hidden = true;
  }
}

// Warn before Start is ever pressed if the mic is already blocked.
function showMicBlockedWarning() {
  if (!els.micLabel) {
    return;
  }
  els.micLabel.innerHTML = "";
  els.micLabel.append(
    "Microphone is blocked for this site — sessions can't start. ",
  );
  const fixBtn = document.createElement("button");
  fixBtn.type = "button";
  fixBtn.className = "mic-help-link";
  fixBtn.textContent = "How to fix";
  fixBtn.addEventListener("click", showMicHelp);
  els.micLabel.appendChild(fixBtn);
  els.micLabel.className = "mic-label mic-warn";
}

// Permissions API is not available everywhere (feature-guarded); "unknown"
// means we simply don't pre-check.
async function queryMicPermissionState() {
  if (!navigator.permissions?.query) {
    return "unknown";
  }
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state || "unknown";
  } catch {
    return "unknown";
  }
}

// ── Auto-rolling context ─────────────────────────────────────────────

let autoContextEnabled = false;
let rollingContext = "";
let rollingGlossary = "";
let pendingContextLines = [];
let lastSummaryMs = 0;
let summarizingContext = false;
const AUTO_CONTEXT_INTERVAL_MS = 120000;
const AUTO_CONTEXT_MAX_PENDING = 12;

function manualContext() {
  return (els.conversationContext.value || "").trim();
}

function manualGlossary() {
  return (els.glossaryTerms.value || "").trim();
}

// Manual notes + the auto-built rolling notes (only when the toggle is on).
function getEffectiveContext() {
  if (autoContextEnabled && rollingContext) {
    return [manualContext(), rollingContext].filter(Boolean).join("\n");
  }
  return manualContext();
}

function getEffectiveGlossary() {
  if (autoContextEnabled && rollingGlossary) {
    return [manualGlossary(), rollingGlossary].filter(Boolean).join(", ");
  }
  return manualGlossary();
}

function resetRollingContext() {
  rollingContext = "";
  rollingGlossary = "";
  pendingContextLines = [];
  lastSummaryMs = 0;
  summarizingContext = false;
  updateAutoContextView();
}

function updateAutoContextView() {
  if (!els.autoContextView) {
    return;
  }
  if (!autoContextEnabled || (!rollingContext && !rollingGlossary)) {
    els.autoContextView.hidden = true;
    els.autoContextView.textContent = "";
    return;
  }
  els.autoContextView.hidden = false;
  els.autoContextView.textContent =
    `Context: ${rollingContext || "(building…)"}\n\nGlossary: ${rollingGlossary || "(building…)"}`;
}

function recordTranscriptForContext(sourceText) {
  if (!autoContextEnabled) {
    return;
  }
  const line = (sourceText || "").trim();
  if (line) {
    pendingContextLines.push(line);
  }
  maybeSummarizeContext();
}

function maybeSummarizeContext() {
  if (
    !autoContextEnabled ||
    summarizingContext ||
    !sessionId ||
    !pendingContextLines.length
  ) {
    return;
  }
  const due =
    Date.now() - lastSummaryMs >= AUTO_CONTEXT_INTERVAL_MS ||
    pendingContextLines.length >= AUTO_CONTEXT_MAX_PENDING;
  if (due) {
    summarizeContext();
  }
}

async function summarizeContext() {
  summarizingContext = true;
  const lines = pendingContextLines.slice();
  pendingContextLines = [];
  lastSummaryMs = Date.now();
  try {
    const response = await fetch("/v1/context/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId,
        new_lines: lines,
        prev_context: rollingContext,
        prev_glossary: rollingGlossary,
        manual_context: manualContext(),
        manual_glossary: manualGlossary(),
        source_lang_hint: getDirectionLanguages().sourceLang || "auto",
        translate_model: getTranslateModel(),
      }),
    });
    if (response.ok) {
      const data = await response.json();
      rollingContext = data.context || rollingContext;
      rollingGlossary = data.glossary || rollingGlossary;
      updateAutoContextView();
      setStatus("Auto-context updated.");
    } else {
      pendingContextLines = lines.concat(pendingContextLines);
    }
  } catch (err) {
    console.warn("auto-context failed", err);
    pendingContextLines = lines.concat(pendingContextLines);
  } finally {
    summarizingContext = false;
  }
}

// ── Mic confirmation ─────────────────────────────────────────────────

let activeMicLabel = "";

// Show the *actual* device that getUserMedia opened, so the user can confirm
// audio is coming from the Rode/USB rather than the phone's built-in mic.
function updateMicLabel(stream) {
  const track =
    stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
  const label = (track && track.label) || "Unknown microphone";
  activeMicLabel = label;
  const external = labelIsExternal(label);
  if (els.micLabel) {
    els.micLabel.textContent = external
      ? `Mic ✓ ${label}`
      : `Mic ⚠ ${label} — looks like the built-in phone mic. Plug in the Rode and pick it under Audio Input.`;
    els.micLabel.className = external ? "mic-label mic-ok" : "mic-label mic-warn";
  }
  if (els.monitorMic) {
    els.monitorMic.textContent = external ? label : `${label} ⚠`;
  }
}

async function testMic() {
  if (captureActive) {
    setStatus("Stop the session first to run a mic test.");
    return;
  }
  try {
    const stream = await acquireMicStream();
    await enumerateAudioDevices();
    updateMicLabel(stream);
    startLevelMeter(stream);
    setStatus("Mic test: speak (or tap a Rode transmitter) — watch the level bar. Stops in 8s.");
    setTimeout(() => {
      stopLevelMeter();
      stream.getTracks().forEach((t) => t.stop());
      setStatus(`Mic test done — using ${activeMicLabel}.`);
    }, 8000);
  } catch (err) {
    const reason = describeMicError(err);
    setStatus(`Mic test failed: ${reason}`);
    if (els.micLabel) {
      els.micLabel.textContent = `Mic error: ${reason}`;
      els.micLabel.className = "mic-label mic-warn";
    }
    if (isMicPermissionError(err)) {
      showMicHelp();
    }
  }
}

// ── Audio Level Meter ────────────────────────────────────────────────

function startLevelMeter(stream) {
  try {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioContext.createMediaStreamSource(stream);
    analyserNode = audioContext.createAnalyser();
    analyserNode.fftSize = 256;
    source.connect(analyserNode);

    const dataArray = new Uint8Array(analyserNode.frequencyBinCount);
    function updateLevel() {
      if (!analyserNode) {
        return;
      }
      analyserNode.getByteTimeDomainData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / dataArray.length);
      const pct = Math.min(100, rms * 300);
      const levelClass =
        pct > 60
          ? "level-bar level-hot"
          : pct > 20
            ? "level-bar level-warm"
            : "level-bar";
      if (els.levelBar) {
        els.levelBar.style.width = `${pct}%`;
        els.levelBar.className = levelClass;
      }
      if (els.monitorLevelBar) {
        els.monitorLevelBar.style.width = `${pct}%`;
        els.monitorLevelBar.className = levelClass;
      }
      levelAnimFrame = requestAnimationFrame(updateLevel);
    }
    updateLevel();
  } catch (err) {
    console.warn("Level meter unavailable", err);
  }
}

function stopLevelMeter() {
  if (levelAnimFrame) {
    cancelAnimationFrame(levelAnimFrame);
    levelAnimFrame = null;
  }
  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
    analyserNode = null;
  }
  if (els.levelBar) {
    els.levelBar.style.width = "0%";
  }
  if (els.monitorLevelBar) {
    els.monitorLevelBar.style.width = "0%";
  }
}

function getCurrentRMS() {
  if (!analyserNode) {
    return 0;
  }
  const dataArray = new Uint8Array(analyserNode.frequencyBinCount);
  analyserNode.getByteTimeDomainData(dataArray);
  let sum = 0;
  for (let i = 0; i < dataArray.length; i++) {
    const v = (dataArray[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / dataArray.length);
}

// ── Wake Lock ────────────────────────────────────────────────────────

const wakeLockWanted = () => captureActive || monitorActive;

const acquireWakeLock = () =>
  !wakeLockWanted() || document.visibilityState !== "visible"
    ? Promise.resolve(null)
    : wakeLockState.sentinel
      ? Promise.resolve(wakeLockState.sentinel)
      : wakeLockState.request
        ? wakeLockState.request
        : !("wakeLock" in navigator)
          ? (console.warn("Screen wake lock is unavailable in this browser."), Promise.resolve(null))
          : (wakeLockState.request = navigator.wakeLock
              .request("screen")
              .then((sentinel) =>
                !wakeLockWanted() || document.visibilityState !== "visible"
                  ? sentinel.release().then(() => null)
                  : ((wakeLockState.sentinel = sentinel),
                    sentinel.addEventListener("release", () =>
                      wakeLockState.sentinel === sentinel
                        ? ((wakeLockState.sentinel = null), acquireWakeLock())
                        : null,
                    ),
                    sentinel),
              )
              .catch((error) => (console.warn("Wake lock failed", error), null))
              .finally(() => {
                wakeLockState.request = null;
              }));

const releaseWakeLock = () => {
  const sentinel = wakeLockState.sentinel;
  return wakeLockWanted()
    ? acquireWakeLock()
    : ((wakeLockState.sentinel = null),
      sentinel ? sentinel.release().catch(() => null) : Promise.resolve(null));
};

// ── Monitor View ─────────────────────────────────────────────────────

let monitorActive = false;

function enterMonitorMode() {
  if (!els.monitorOverlay || monitorActive) {
    return;
  }
  els.monitorOverlay.hidden = false;
  document.body.classList.add("monitor-active");
  monitorActive = true;
  monitorPinned = true;
  renderMonitorHistory();
  // Keep the screen awake while reading captions on the mounted phone, even
  // if a session is not yet running.
  acquireWakeLock();
  const target = document.documentElement;
  if (target.requestFullscreen) {
    target.requestFullscreen().catch(() => {});
  }
}

function exitMonitorMode() {
  if (!els.monitorOverlay || !monitorActive) {
    return;
  }
  els.monitorOverlay.hidden = true;
  document.body.classList.remove("monitor-active");
  monitorActive = false;
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  if (!captureActive) {
    releaseWakeLock();
  }
}

function toggleMonitorMode() {
  if (monitorActive) {
    exitMonitorMode();
  } else {
    enterMonitorMode();
  }
}

// ── Connection Health ────────────────────────────────────────────────

async function checkHealth() {
  try {
    const response = await fetch("/health", {
      signal: AbortSignal.timeout(5000),
    });
    setConnHealth(response.ok);
  } catch {
    setConnHealth(false);
  }
}

function startHealthCheck() {
  checkHealth();
  healthCheckInterval = setInterval(checkHealth, HEALTH_CHECK_INTERVAL_MS);
}

function stopHealthCheck() {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
}

// ── Offline Buffering (IndexedDB) ───────────────────────────────────

function openOfflineDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
        db.createObjectStore(OFFLINE_STORE, {
          keyPath: "id",
          autoIncrement: true,
        });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeOfflineSegment(segment) {
  try {
    if (!offlineDB) {
      offlineDB = await openOfflineDB();
    }
    const tx = offlineDB.transaction(OFFLINE_STORE, "readwrite");
    const arrayBuffer = await segment.blob.arrayBuffer();
    tx.objectStore(OFFLINE_STORE).add({
      segmentId: segment.segmentId,
      startedAtMs: segment.startedAtMs,
      endedAtMs: segment.endedAtMs,
      audioBuffer: arrayBuffer,
      mimeType: segment.blob.type || "audio/webm",
      sessionId: sessionId,
      sourceLang: getDirectionLanguages().sourceLang,
      targetLang: getDirectionLanguages().targetLang,
      priorContext: recentTranslations.slice(-MAX_CONTEXT_LINES),
      conversationContext: getEffectiveContext(),
      glossaryTerms: getEffectiveGlossary(),
      transcribeModel: getTranscribeModel(),
      translateModel: getTranslateModel(),
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.error("Failed to store offline segment", err);
  }
}

async function drainOfflineSegments() {
  try {
    if (!offlineDB) {
      offlineDB = await openOfflineDB();
    }
    const tx = offlineDB.transaction(OFFLINE_STORE, "readonly");
    const objectStore = tx.objectStore(OFFLINE_STORE);
    const all = await new Promise((resolve, reject) => {
      const req = objectStore.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    if (!all.length) {
      return;
    }
    setStatus(`Uploading ${all.length} buffered segment(s)...`);

    for (const item of all) {
      try {
        const blob = new Blob([item.audioBuffer], { type: item.mimeType });
        const formData = new FormData();
        formData.set("session_id", item.sessionId);
        formData.set("segment_id", item.segmentId);
        formData.set("started_at_ms", String(item.startedAtMs));
        formData.set("ended_at_ms", String(item.endedAtMs));
        formData.set("source_lang_hint", item.sourceLang);
        formData.set("target_lang", item.targetLang);
        formData.set("prior_context_json", JSON.stringify(item.priorContext));
        formData.set("conversation_context", item.conversationContext);
        formData.set("glossary_terms", item.glossaryTerms || "");
        formData.set("transcribe_model", item.transcribeModel || "");
        formData.set("translate_model", item.translateModel || "");
        const ext = guessExtension(item.mimeType);
        formData.set("audio_file", blob, `${item.segmentId}.${ext}`);

        const response = await fetch("/v1/segment/process", {
          method: "POST",
          body: formData,
        });
        if (response.ok) {
          const delTx = offlineDB.transaction(OFFLINE_STORE, "readwrite");
          delTx.objectStore(OFFLINE_STORE).delete(item.id);
        }
      } catch {
        break;
      }
    }
  } catch (err) {
    console.warn("Failed to drain offline segments", err);
  }
}

// ── TTS ──────────────────────────────────────────────────────────────

function speakTranslation(text) {
  if (!els.ttsEnabled.checked || !window.speechSynthesis) {
    return;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.1;
  utterance.lang = getDirectionLanguages().targetLang;
  window.speechSynthesis.speak(utterance);
}

// ── Font Size ────────────────────────────────────────────────────────

function applyFontScale() {
  const size = `clamp(1rem, ${3.6 * captionFontScale}vw, ${2.1 * captionFontScale}rem)`;
  els.liveCaption.style.fontSize = size;
  // Monitor view lines scale off this CSS variable (see .monitor-line).
  if (els.monitorOverlay) {
    els.monitorOverlay.style.setProperty("--monitor-scale", String(captionFontScale));
  }
  localStorage.setItem("ft-font-scale", String(captionFontScale));
}

function adjustFontSize(delta) {
  captionFontScale = Math.max(0.6, Math.min(2.0, captionFontScale + delta));
  applyFontScale();
}

// ── Session Resume ───────────────────────────────────────────────────

function saveSessionState() {
  if (!sessionId) {
    return;
  }
  localStorage.setItem(
    "ft-session",
    JSON.stringify({
      sessionId,
      activeMode,
      sessionStartEpochMs,
      segmentCounter,
      recentTranslations,
    }),
  );
}

function clearSessionState() {
  localStorage.removeItem("ft-session");
}

function checkSessionResume() {
  const saved = localStorage.getItem("ft-session");
  if (!saved) {
    return;
  }
  setTimeout(() => {
    try {
      const state = JSON.parse(saved);
      if (!state.sessionId) {
        return;
      }
      const resume = confirm(
        `A previous session (${state.sessionId.slice(0, 8)}...) was interrupted. Resume it?\n\nPress Cancel to start fresh.`,
      );
      if (resume) {
        sessionId = state.sessionId;
        activeMode = state.activeMode || "balanced";
        sessionStartEpochMs = state.sessionStartEpochMs || Date.now();
        segmentCounter = state.segmentCounter || 0;
        recentTranslations = state.recentTranslations || [];
        currentChunkMs = chunkMsForMode(activeMode);
        setExportState(true);
        setStatus(
          `Resumed session ${sessionId.slice(0, 8)}... Press Start to continue capturing.`,
        );
      } else {
        clearSessionState();
      }
    } catch {
      clearSessionState();
    }
  }, 500);
}

// ── Shoot Profiles ───────────────────────────────────────────────────

function populateProfileSelect(selectedId = "") {
  if (!els.profileSelect) {
    return;
  }
  els.profileSelect.innerHTML = '<option value="">— No profile —</option>';
  profiles.forEach((profile) => {
    const opt = document.createElement("option");
    opt.value = profile.id;
    opt.textContent = profile.name;
    els.profileSelect.appendChild(opt);
  });
  els.profileSelect.value = selectedId;
}

async function loadProfiles() {
  if (!els.profileSelect) {
    return;
  }
  try {
    const response = await fetch("/v1/profiles");
    if (!response.ok) {
      return;
    }
    profiles = await response.json();
    const storedId = localStorage.getItem("ft-profile-id") || "";
    populateProfileSelect(storedId);
    const stored = profiles.find((p) => p.id === storedId);
    if (stored) {
      applyProfile(stored);
    }
  } catch (err) {
    console.warn("Failed to load profiles", err);
  }
}

function applyProfile(profile) {
  if (!profile) {
    return;
  }
  if (els.glossaryTerms) {
    els.glossaryTerms.value = profile.glossary_terms || "";
  }
  if (els.conversationContext) {
    els.conversationContext.value = profile.context || "";
  }
  // Only override the source language with a real language — never downgrade
  // the Japanese default back to "auto" from an older saved profile.
  if (
    els.sourceLang &&
    profile.source_lang &&
    profile.source_lang !== "auto" &&
    [...els.sourceLang.options].some(
      (option) => option.value === profile.source_lang,
    )
  ) {
    els.sourceLang.value = profile.source_lang;
  }
  if (els.targetLang && profile.target_lang) {
    els.targetLang.value = profile.target_lang;
  }
  if (els.mode && profile.default_mode) {
    els.mode.value = profile.default_mode;
  }
  if (els.projectName && profile.name && !els.projectName.value.trim()) {
    els.projectName.value = profile.name;
  }
  updateDirectionButton();
}

function onProfileSelectChange() {
  const id = els.profileSelect.value;
  localStorage.setItem("ft-profile-id", id);
  const profile = profiles.find((p) => p.id === id);
  if (profile) {
    applyProfile(profile);
    setStatus(`Loaded profile "${profile.name}".`);
  }
}

function currentProfilePayload(name) {
  return {
    name: name,
    glossary_terms: (els.glossaryTerms?.value || "").trim(),
    context: (els.conversationContext?.value || "").trim(),
    source_lang: els.sourceLang?.value.trim() || "auto",
    target_lang: els.targetLang?.value.trim() || "en",
    default_mode: els.mode?.value.trim() || "balanced",
  };
}

async function saveCurrentProfile() {
  const selectedId = els.profileSelect.value;
  const existing = profiles.find((p) => p.id === selectedId);
  const defaultName =
    existing?.name || els.projectName.value.trim() || "New shoot profile";
  const name = prompt("Profile name:", defaultName);
  if (name === null) {
    return;
  }
  const trimmed = name.trim() || defaultName;
  // If a saved profile is selected and we keep its name, update it in place;
  // otherwise create a new one.
  const isUpdate = existing && trimmed === existing.name;
  try {
    const response = await fetch(
      isUpdate ? `/v1/profiles/${existing.id}` : "/v1/profiles",
      {
        method: isUpdate ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentProfilePayload(trimmed)),
      },
    );
    if (!response.ok) {
      throw new Error(`save failed (${response.status})`);
    }
    const saved = await response.json();
    localStorage.setItem("ft-profile-id", saved.id);
    await loadProfiles();
    setStatus(`Saved profile "${saved.name}".`);
  } catch (err) {
    setStatus(`Failed to save profile: ${err.message}`);
  }
}

async function deleteSelectedProfile() {
  const id = els.profileSelect.value;
  const profile = profiles.find((p) => p.id === id);
  if (!profile) {
    setStatus("Select a saved profile to delete.");
    return;
  }
  if (!confirm(`Delete profile "${profile.name}"?`)) {
    return;
  }
  try {
    const response = await fetch(`/v1/profiles/${id}`, { method: "DELETE" });
    if (!response.ok) {
      throw new Error(`delete failed (${response.status})`);
    }
    localStorage.removeItem("ft-profile-id");
    await loadProfiles();
    setStatus(`Deleted profile "${profile.name}".`);
  } catch (err) {
    setStatus(`Failed to delete profile: ${err.message}`);
  }
}

// ── Transcript Saving ────────────────────────────────────────────────

const suggestedTranscriptFilename = () => {
  const project = (els.projectName.value.trim() || "session")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  const date = new Date().toISOString().slice(0, 10);
  return `${date}-${project || "session"}-transcript.txt`;
};

const transcriptExportUrl = () =>
  sessionId ? `/v1/session/${sessionId}/export?format=txt` : "";

const clearTranscriptSavePrompt = () => {
  els.savePrompt.hidden = true;
  els.savePrompt.dataset.transcript = "";
  els.savePrompt.dataset.filename = "";
  els.savePromptDetails.textContent = "Your transcript is ready to save.";
  els.saveTranscriptNowBtn.disabled = true;
  els.copyTranscriptBtn.disabled = true;
};

const cacheTranscript = (text) => {
  const filename = suggestedTranscriptFilename();
  els.savePrompt.dataset.transcript = text;
  els.savePrompt.dataset.filename = filename;
  return text;
};

const fetchTranscriptText = () => {
  const cached = els.savePrompt.dataset.transcript;
  return cached
    ? Promise.resolve(cached)
    : transcriptExportUrl()
      ? fetch(transcriptExportUrl())
          .then((response) =>
            response.ok
              ? response.text()
              : Promise.reject(new Error(`export failed (${response.status})`)),
          )
          .then(cacheTranscript)
      : Promise.reject(new Error("No transcript is available yet."));
};

const transcriptFile = (text) =>
  new File(
    [text],
    els.savePrompt.dataset.filename || suggestedTranscriptFilename(),
    { type: "text/plain;charset=utf-8" },
  );

const downloadTranscriptFile = (file) => {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return Promise.resolve();
};

const saveTranscriptWithPicker = (file) =>
  typeof window.showSaveFilePicker !== "function"
    ? downloadTranscriptFile(file)
    : window
        .showSaveFilePicker({
          suggestedName: file.name,
          types: [
            {
              description: "Text transcript",
              accept: { "text/plain": [".txt"] },
            },
          ],
        })
        .then((handle) =>
          handle
            .createWritable()
            .then((writable) => writable.write(file).then(() => writable.close())),
        );

const canShareTranscriptFile = (file) =>
  typeof navigator.share === "function" &&
  (typeof navigator.canShare !== "function" ||
    navigator.canShare({ files: [file] }));

const saveTranscriptFile = (file) =>
  els.saveDestination.value === "downloads"
    ? downloadTranscriptFile(file)
    : canShareTranscriptFile(file)
      ? navigator.share({ files: [file], title: "Field Translator transcript" })
      : saveTranscriptWithPicker(file);

const saveTextTranscript = () =>
  fetchTranscriptText()
    .then(transcriptFile)
    .then(saveTranscriptFile)
    .then(() => {
      els.savePrompt.hidden = true;
      setStatus("Transcript saved.");
    })
    .catch((error) =>
      error?.name === "AbortError"
        ? null
        : (console.warn("Transcript save failed", error),
          setStatus(`Could not save transcript: ${error.message}`)),
    );

const copyTranscriptText = () =>
  fetchTranscriptText()
    .then((text) =>
      navigator.clipboard?.writeText
        ? navigator.clipboard.writeText(text)
        : Promise.reject(new Error("Copy is not supported by this browser.")),
    )
    .then(() => setStatus("Transcript copied."))
    .catch((error) => setStatus(`Could not copy transcript: ${error.message}`));

const showTranscriptSavePrompt = (text) => {
  els.savePanel.open = true;
  els.savePrompt.hidden = false;
  els.savePromptDetails.textContent = `${text.length.toLocaleString()} characters, with original speech and English translation.`;
  els.saveTranscriptNowBtn.disabled = false;
  els.copyTranscriptBtn.disabled = false;
  els.savePanel.scrollIntoView({ behavior: "smooth", block: "start" });
  setStatus("Transcript ready. Choose Save Transcript to pick where it goes.");
  return text;
};

const offerTranscriptSave = () =>
  els.saveAfterRecording.checked
    ? fetchTranscriptText()
        .then(showTranscriptSavePrompt)
        .catch((error) => {
          console.warn("Transcript preparation failed", error);
          setStatus("Recording ended, but the transcript could not be prepared for saving.");
        })
    : Promise.resolve();

const restoreTranscriptSavePreferences = () => {
  els.archiveAudio.checked = localStorage.getItem(ARCHIVE_AUDIO_KEY) === "1";
  els.saveAfterRecording.checked =
    localStorage.getItem(SAVE_AFTER_RECORDING_KEY) === "1";
  els.saveDestination.value =
    localStorage.getItem(SAVE_DESTINATION_KEY) === "downloads"
      ? "downloads"
      : "ask";
};

// ── Log Entries ──────────────────────────────────────────────────────

function addLogEntry({ startedAtMs, translation, transcript }) {
  const entry = document.createElement("div");
  entry.className = "log-item";

  const ts = document.createElement("div");
  ts.className = "log-time";
  ts.textContent = `t=${(startedAtMs / 1000).toFixed(1)}s`;

  const en = document.createElement("div");
  en.className = "log-en";
  en.textContent = translation;

  const src = document.createElement("div");
  src.className = "log-src";
  src.textContent = transcript;

  entry.append(ts, en, src);
  els.logList.prepend(entry);
}

// ── Network Requests ─────────────────────────────────────────────────

async function postSegment(segment) {
  const formData = new FormData();
  formData.set("session_id", sessionId);
  formData.set("segment_id", segment.segmentId);
  formData.set("started_at_ms", String(segment.startedAtMs));
  formData.set("ended_at_ms", String(segment.endedAtMs));
  const direction = getDirectionLanguages();
  formData.set("source_lang_hint", direction.sourceLang);
  formData.set("target_lang", direction.targetLang);
  formData.set(
    "prior_context_json",
    JSON.stringify(recentTranslations.slice(-MAX_CONTEXT_LINES)),
  );
  formData.set("conversation_context", getEffectiveContext());
  formData.set("glossary_terms", getEffectiveGlossary());
  formData.set("transcribe_model", getTranscribeModel());
  formData.set("translate_model", getTranslateModel());

  const ext = guessExtension(segment.blob.type || "audio/webm");
  formData.set("audio_file", segment.blob, `${segment.segmentId}.${ext}`);

  const response = await fetch("/v1/segment/process", {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`segment failed ${response.status}: ${text}`);
  }

  return response.json();
}

async function postTranslatedText({
  segmentId,
  transcript,
  startedAtMs,
  endedAtMs,
  isFinal,
}) {
  const response = await fetch("/v1/text/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: sessionId,
      segment_id: segmentId,
      transcript_src: transcript,
      started_at_ms: startedAtMs,
      ended_at_ms: endedAtMs,
      is_final: isFinal,
      prior_context_json: recentTranslations.slice(-MAX_CONTEXT_LINES),
      source_lang_hint: getDirectionLanguages().sourceLang || "auto",
      target_lang: getDirectionLanguages().targetLang || "en",
      conversation_context: getEffectiveContext(),
      translate_model: getTranslateModel(),
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`translate failed ${response.status}: ${text}`);
  }

  return response.json();
}

// ── Realtime Text Queue ──────────────────────────────────────────────

async function drainRealtimeTextQueue() {
  if (realtimeTextQueueActive) {
    return;
  }

  realtimeTextQueueActive = true;
  while (realtimeTextQueue.length) {
    const next = realtimeTextQueue.shift();
    try {
      const translated = await postTranslatedText(next);
      setLiveCaptionText(translated.translation_en || "...");
      if (next.isFinal) {
        recentTranslations.push(translated.translation_en);
        recentTranslations = recentTranslations.slice(-MAX_CONTEXT_LINES);
        commitCaptionLine(translated.translation_en);
        addLogEntry({
          startedAtMs: next.startedAtMs,
          translation: translated.translation_en,
          transcript: next.transcript,
        });
        speakTranslation(translated.translation_en);
        saveSessionState();
        setStatus(
          `Live realtime | final translation latency ${translated.latency_ms}ms`,
        );
      } else {
        setStatus(
          `Live realtime | rolling translation latency ${translated.latency_ms}ms`,
        );
      }
    } catch (translateError) {
      console.error(translateError);
      setStatus(`Realtime translate error: ${translateError.message}`);
    }
  }
  realtimeTextQueueActive = false;
}

// ── Echo / duplicate filtering ───────────────────────────────────────

function normalizeForCompare(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[\s、。，．,.!?！？・:;]+/g, " ")
    .trim();
}

// Drop transcripts that are empty, an exact repeat of the previous line, or
// just the glossary echoed back (the usual hallucination on quiet audio).
function shouldDropTranscript(transcript) {
  const norm = normalizeForCompare(transcript);
  if (!norm) {
    return true;
  }
  if (norm === normalizeForCompare(lastDisplayedTranscript)) {
    return true;
  }
  const glossary = normalizeForCompare(getEffectiveGlossary());
  if (glossary && norm.length >= 3 && glossary.includes(norm)) {
    return true;
  }
  return false;
}

// ── Chunk Queue ──────────────────────────────────────────────────────

async function drainQueue() {
  if (queueActive) {
    return;
  }

  queueActive = true;
  while (requestQueue.length) {
    const next = requestQueue.shift();
    try {
      const result = await postSegment(next);
      if (shouldDropTranscript(result.transcript_src)) {
        setStatus(`Skipped quiet/repeat segment | queue ${requestQueue.length}`);
        continue;
      }
      lastDisplayedTranscript = result.transcript_src;
      recentTranslations.push(result.translation_en);
      recentTranslations = recentTranslations.slice(-MAX_CONTEXT_LINES);

      setLiveCaptionText(result.translation_en || "...");
      setLiveTranscriptText(result.transcript_src || "");
      commitCaptionLine(result.translation_en);
      recordTranscriptForContext(result.transcript_src);
      addLogEntry({
        startedAtMs: next.startedAtMs,
        translation: result.translation_en,
        transcript: result.transcript_src,
      });
      speakTranslation(result.translation_en);
      saveSessionState();

      setStatus(
        `Live | queue ${requestQueue.length} | segment latency ${result.latency_ms}ms`,
      );
    } catch (error) {
      if (!navigator.onLine) {
        setStatus("Offline - buffering segment locally");
        await storeOfflineSegment(next);
      } else {
        console.error(error);
        setStatus(`Error: ${error.message}`);
      }
    }
  }
  queueActive = false;
}

function enqueueChunk(blob) {
  if (!sessionId || !blob || blob.size === 0) {
    return;
  }

  const endedAtMs = relMs(Date.now());
  const startedAtMs = lastChunkEndedAtMs;
  lastChunkEndedAtMs = endedAtMs;

  requestQueue.push({
    segmentId: makeSegmentId(),
    startedAtMs: Math.max(0, startedAtMs),
    endedAtMs: Math.max(endedAtMs, startedAtMs + 1),
    blob,
  });

  drainQueue();
}

// ── VAD-based Chunking ───────────────────────────────────────────────

function startVadMonitor() {
  chunkStartedAtMs = Date.now();
  vadSilenceStartMs = 0;
  chunkMaxRms = 0;
  const maxMs = chunkMsForMode(activeMode);

  vadCheckInterval = setInterval(() => {
    const elapsed = Date.now() - chunkStartedAtMs;
    const rms = getCurrentRMS();
    if (rms > chunkMaxRms) {
      chunkMaxRms = rms;
    }
    const isSilent = rms < VAD_SILENCE_THRESHOLD;

    if (isSilent) {
      if (!vadSilenceStartMs) {
        vadSilenceStartMs = Date.now();
      }
      const silenceDuration = Date.now() - vadSilenceStartMs;
      if (elapsed >= VAD_MIN_CHUNK_MS && silenceDuration >= VAD_SILENCE_DURATION_MS) {
        stopCurrentChunk();
        return;
      }
    } else {
      vadSilenceStartMs = 0;
    }

    if (elapsed >= maxMs) {
      stopCurrentChunk();
    }
  }, 80);
}

function stopVadMonitor() {
  if (vadCheckInterval) {
    clearInterval(vadCheckInterval);
    vadCheckInterval = null;
  }
}

function stopCurrentChunk() {
  stopVadMonitor();
  if (chunkStopTimer) {
    clearTimeout(chunkStopTimer);
    chunkStopTimer = null;
  }
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
}

function startChunkedRecorderCycle() {
  if (!captureActive || !mediaStream) {
    return;
  }

  mediaRecorder = new MediaRecorder(mediaStream, recorderOptions);
  const parts = [];

  mediaRecorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      parts.push(event.data);
    }
  };

  mediaRecorder.onerror = (event) => {
    setStatus(`Recorder error: ${event.error?.message || "unknown"}`);
  };

  mediaRecorder.onstop = () => {
    stopVadMonitor();
    // Skip near-silent chunks entirely: with no real speech the model tends to
    // hallucinate (often echoing the glossary). If we have no level data
    // (no analyser), fall back to sending so we never drop real audio.
    const hadSpeech = !analyserNode || chunkMaxRms >= SPEECH_RMS_THRESHOLD;
    if (parts.length > 0 && hadSpeech) {
      const mimeType =
        mediaRecorder?.mimeType || parts[0].type || "audio/webm";
      const blob = new Blob(parts, { type: mimeType });
      enqueueChunk(blob);
    } else if (parts.length > 0) {
      // Quiet chunk: advance the timeline so later timestamps stay aligned.
      lastChunkEndedAtMs = relMs(Date.now());
    }

    if (captureActive) {
      startChunkedRecorderCycle();
    }
  };

  mediaRecorder.start();

  if (analyserNode) {
    startVadMonitor();
  } else {
    chunkStopTimer = setTimeout(() => {
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
      }
    }, chunkMsForMode(activeMode));
  }
}

// ── Realtime (WebRTC) ────────────────────────────────────────────────

function configureRtcDataChannel(dataChannel) {
  dataChannel.onmessage = async (event) => {
    try {
      const payload = JSON.parse(event.data);
      const eventType = payload?.type || "";

      if (eventType === "conversation.item.input_audio_transcription.delta") {
        const delta = payload?.delta || "";
        if (delta) {
          rtcPartialTranscript += delta;
          setLiveTranscriptText(rtcPartialTranscript);

          const nowMs = relMs(Date.now());
          const sinceLastPreview = nowMs - rtcLastPreviewAtMs;
          const transcriptChanged =
            rtcPartialTranscript !== rtcLastPreviewTranscript;
          if (
            transcriptChanged &&
            rtcPartialTranscript.trim().length >= REALTIME_PREVIEW_MIN_CHARS &&
            sinceLastPreview >= REALTIME_PREVIEW_MIN_INTERVAL_MS &&
            rtcCurrentSegmentId
          ) {
            rtcLastPreviewAtMs = nowMs;
            rtcLastPreviewTranscript = rtcPartialTranscript;
            realtimeTextQueue.push({
              segmentId: rtcCurrentSegmentId,
              transcript: rtcPartialTranscript,
              startedAtMs: rtcCurrentSegmentStartMs,
              endedAtMs: Math.max(nowMs, rtcCurrentSegmentStartMs + 1),
              isFinal: false,
            });
            drainRealtimeTextQueue();
          }
        }
        return;
      }

      if (
        eventType ===
        "conversation.item.input_audio_transcription.completed"
      ) {
        const finalText = (payload?.transcript || "").trim();
        rtcPartialTranscript = "";
        if (!finalText || shouldDropTranscript(finalText)) {
          return;
        }
        lastDisplayedTranscript = finalText;
        recordTranscriptForContext(finalText);

        const endedAtMs = relMs(Date.now());
        const startedAtMs = rtcCurrentSegmentStartMs;
        rtcLastEndedAtMs = endedAtMs;

        setLiveTranscriptText(finalText);

        if (!rtcCurrentSegmentId) {
          rtcCurrentSegmentId = makeSegmentId();
        }
        realtimeTextQueue.push({
          segmentId: rtcCurrentSegmentId,
          transcript: finalText,
          startedAtMs: Math.max(0, startedAtMs),
          endedAtMs: Math.max(endedAtMs, startedAtMs + 1),
          isFinal: true,
        });
        rtcCurrentSegmentStartMs = endedAtMs;
        rtcCurrentSegmentId = makeSegmentId();
        rtcLastPreviewTranscript = "";
        rtcLastPreviewAtMs = endedAtMs;
        drainRealtimeTextQueue();
        return;
      }

      if (eventType === "error") {
        const message =
          payload?.error?.message || payload?.message || "Realtime error";
        setStatus(`Realtime error: ${message}`);
      }
    } catch (parseError) {
      console.error(parseError);
    }
  };

  dataChannel.onopen = () => {
    setStatus("Realtime connected. Listening...");
  };

  dataChannel.onclose = () => {
    if (captureActive) {
      setStatus("Realtime connection closed.");
    }
  };
}

function waitForIceGatheringComplete(peerConnection, timeoutMs = 1500) {
  if (peerConnection.iceGatheringState === "complete") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      peerConnection.removeEventListener(
        "icegatheringstatechange",
        onStateChange,
      );
      resolve();
    };
    const onStateChange = () => {
      if (peerConnection.iceGatheringState === "complete") {
        finish();
      }
    };
    peerConnection.addEventListener("icegatheringstatechange", onStateChange);
    setTimeout(finish, timeoutMs);
  });
}

// Builds one WebRTC call to the realtime transcription API, reusing the
// already-open mediaStream. Used for the initial connect and every reconnect.
async function establishRealtimeConnection() {
  const pc = new RTCPeerConnection();
  rtcPeerConnection = pc;
  mediaStream.getTracks().forEach((track) => {
    pc.addTrack(track, mediaStream);
  });

  rtcDataChannel = pc.createDataChannel("oai-events");
  configureRtcDataChannel(rtcDataChannel);
  pc.ondatachannel = (event) => {
    configureRtcDataChannel(event.channel);
  };

  pc.onconnectionstatechange = () => {
    if (pc !== rtcPeerConnection || !captureActive || !isRealtimeMode(activeMode)) {
      return;
    }
    if (
      pc.connectionState === "failed" ||
      pc.connectionState === "disconnected"
    ) {
      reconnectRealtime(`connection ${pc.connectionState}`);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGatheringComplete(pc);

  const localOfferSdp = pc.localDescription?.sdp || "";
  if (!localOfferSdp.trim() || !localOfferSdp.includes("m=audio")) {
    throw new Error("Failed to build a valid realtime audio offer");
  }

  const response = await fetch("/v1/realtime/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: sessionId,
      offer_sdp: localOfferSdp,
      source_lang_hint: getDirectionLanguages().sourceLang || "auto",
      glossary_terms: getEffectiveGlossary(),
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`realtime connect failed ${response.status}: ${text}`);
  }

  const answerSdp = await response.text();
  if (!answerSdp.includes("v=0") || !answerSdp.includes("m=audio")) {
    throw new Error(`realtime answer invalid: ${answerSdp.slice(0, 180)}`);
  }
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
}

function teardownRealtimePeer() {
  if (rtcDataChannel) {
    try {
      rtcDataChannel.close();
    } catch {
      /* already closed */
    }
    rtcDataChannel = null;
  }
  if (rtcPeerConnection) {
    rtcPeerConnection.onconnectionstatechange = null;
    try {
      rtcPeerConnection.close();
    } catch {
      /* already closed */
    }
    rtcPeerConnection = null;
  }
}

function scheduleRealtimeRotation() {
  if (realtimeRotateTimer) {
    clearTimeout(realtimeRotateTimer);
  }
  realtimeRotateTimer = setTimeout(() => {
    reconnectRealtime("scheduled rotation");
  }, REALTIME_ROTATE_MS);
}

function clearRealtimeRotation() {
  if (realtimeRotateTimer) {
    clearTimeout(realtimeRotateTimer);
    realtimeRotateTimer = null;
  }
}

// Re-establishes the realtime call without dropping the session, mic stream, or
// segment numbering. Used both for proactive rotation and on connection loss.
async function reconnectRealtime(reason) {
  if (realtimeReconnecting || !captureActive || !isRealtimeMode(activeMode)) {
    return;
  }
  realtimeReconnecting = true;
  clearRealtimeRotation();
  setStatus(`Realtime reconnecting (${reason})...`);
  rtcPartialTranscript = "";
  teardownRealtimePeer();

  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts && captureActive; attempt++) {
    try {
      await establishRealtimeConnection();
      scheduleRealtimeRotation();
      setStatus("Realtime reconnected. Listening...");
      realtimeReconnecting = false;
      return;
    } catch (err) {
      console.warn("realtime reconnect failed", err);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(attempt * 1500, 6000)),
      );
    }
  }

  realtimeReconnecting = false;
  if (captureActive) {
    setStatus("Realtime reconnect failed — press Stop, then Start to retry.");
  }
}

async function startRealtimeCapture() {
  if (!window.RTCPeerConnection) {
    throw new Error("Browser does not support WebRTC realtime mode");
  }

  mediaStream = await acquireMicStream();

  if (!mediaStream.getAudioTracks().length) {
    throw new Error("No audio track available for realtime mode");
  }

  startLevelMeter(mediaStream);
  updateMicLabel(mediaStream);

  await establishRealtimeConnection();

  captureActive = true;
  realtimeReconnecting = false;
  scheduleRealtimeRotation();
  rtcCurrentSegmentStartMs = rtcLastEndedAtMs;
  if (!rtcCurrentSegmentId) {
    rtcCurrentSegmentId = makeSegmentId();
  }
}

// ── Full-Session Recording (archive) ─────────────────────────────────

function pickRecorderMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const mimeType of candidates) {
    if (MediaRecorder.isTypeSupported(mimeType)) {
      return mimeType;
    }
  }
  return "";
}

// Records the whole session in one continuous file (separate from the chunk /
// realtime pipeline) so each shoot can be archived and re-transcribed later.
function beginSessionRecording() {
  lastSessionAudioBlob = null;
  sessionAudioParts = [];
  if (!mediaStream) {
    return;
  }
  try {
    const mimeType = pickRecorderMimeType();
    sessionRecorder = new MediaRecorder(
      mediaStream,
      mimeType ? { mimeType } : {},
    );
    sessionRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        sessionAudioParts.push(event.data);
      }
    };
    // 5s timeslice flushes data periodically so a crash loses at most a few seconds.
    sessionRecorder.start(5000);
  } catch (err) {
    console.warn("Session recorder unavailable", err);
    sessionRecorder = null;
  }
}

async function stopSessionRecording() {
  if (!sessionRecorder) {
    return;
  }
  const recorder = sessionRecorder;
  sessionRecorder = null;
  const stopped =
    recorder.state === "inactive"
      ? Promise.resolve()
      : new Promise((resolve) => {
          recorder.addEventListener("stop", resolve, { once: true });
        });
  if (recorder.state !== "inactive") {
    recorder.stop();
  }
  await Promise.race([
    stopped,
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (sessionAudioParts.length) {
    const type =
      recorder.mimeType || sessionAudioParts[0].type || "audio/webm";
    lastSessionAudioBlob = new Blob(sessionAudioParts, { type });
  }
  sessionAudioParts = [];
}

async function uploadSessionAudio() {
  if (!lastSessionAudioBlob || !sessionId || lastSessionAudioBlob.size === 0) {
    return;
  }
  try {
    const formData = new FormData();
    const ext = guessExtension(lastSessionAudioBlob.type);
    formData.set("audio_file", lastSessionAudioBlob, `audio.${ext}`);
    setStatus("Saving shoot audio...");
    await fetch(`/v1/session/${sessionId}/audio`, {
      method: "POST",
      body: formData,
    });
  } catch (err) {
    console.warn("Failed to upload session audio", err);
  } finally {
    lastSessionAudioBlob = null;
  }
}

// ── Audio Capture Start/Stop ─────────────────────────────────────────

async function startAudioCapture(mode) {
  if (isRealtimeMode(mode)) {
    await startRealtimeCapture();
    els.archiveAudio.checked && beginSessionRecording();
    return;
  }

  mediaStream = await acquireMicStream();

  startLevelMeter(mediaStream);
  updateMicLabel(mediaStream);

  const mimeType = pickRecorderMimeType();
  recorderOptions = mimeType ? { mimeType } : {};

  els.archiveAudio.checked && beginSessionRecording();
  captureActive = true;
  startChunkedRecorderCycle();
}

async function stopAudioCapture() {
  captureActive = false;
  clearRealtimeRotation();
  realtimeReconnecting = false;
  await stopSessionRecording();
  stopVadMonitor();
  if (chunkStopTimer) {
    clearTimeout(chunkStopTimer);
    chunkStopTimer = null;
  }

  stopLevelMeter();

  if (rtcDataChannel) {
    rtcDataChannel.close();
    rtcDataChannel = null;
  }

  if (rtcPeerConnection) {
    rtcPeerConnection.getSenders().forEach((sender) => {
      if (sender.track) {
        sender.track.stop();
      }
    });
    rtcPeerConnection.close();
    rtcPeerConnection = null;
  }

  if (!mediaRecorder) {
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    return;
  }

  const recorder = mediaRecorder;
  const stopPromise =
    recorder.state === "inactive"
      ? Promise.resolve()
      : new Promise((resolve) => {
          recorder.addEventListener("stop", resolve, { once: true });
        });

  if (recorder.state !== "inactive") {
    recorder.stop();
  }

  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
  }

  await Promise.race([
    stopPromise,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  mediaRecorder = null;
  mediaStream = null;
  recorderOptions = {};
}

// ── Session Lifecycle ────────────────────────────────────────────────

async function startSession() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("This browser does not support microphone capture.");
    return;
  }

  setStatus("Starting session...");
  try {
    const response = await fetch("/v1/session/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_name: els.projectName.value.trim() || "untitled-shoot",
        source_lang_hint: getDirectionLanguages().sourceLang || "auto",
        target_lang: getDirectionLanguages().targetLang || "en",
        mode: els.mode.value.trim() || "balanced",
      }),
    });

    if (!response.ok) {
      throw new Error(`session start failed (${response.status})`);
    }

    const payload = await response.json();
    sessionId = payload.session_id;
    activeMode = els.mode.value.trim() || "balanced";
    activeConversationMode = els.conversationMode.value.trim() || "single";
    updateDirectionButton();
    updateConversationLayout();
    currentChunkMs = chunkMsForMode(activeMode);
    sessionStartEpochMs = Date.now();
    lastChunkEndedAtMs = 0;
    rtcLastEndedAtMs = 0;
    rtcPartialTranscript = "";
    rtcCurrentSegmentId = null;
    rtcCurrentSegmentStartMs = 0;
    rtcLastPreviewAtMs = 0;
    rtcLastPreviewTranscript = "";
    segmentCounter = 0;
    requestQueue = [];
    recentTranslations = [];
    captionHistory = [];
    monitorLiveLine = "";
    lastDisplayedTranscript = "";
    lastSessionAudioBlob = null;
    clearTranscriptSavePrompt();
    resetRollingContext();
    realtimeTextQueue = [];
    realtimeTextQueueActive = false;
    els.logList.innerHTML = "";

    await startAudioCapture(activeMode);
    await acquireWakeLock();
    saveSessionState();
    startHealthCheck();

    setRunningState(true);
    setExportState(true);
    if (isRealtimeMode(activeMode)) {
      setStatus(`Live session ${sessionId.slice(0, 8)}... fast mode`);
    } else {
      setStatus(
        `Live session ${sessionId.slice(0, 8)}... VAD chunking (max ${(currentChunkMs / 1000).toFixed(0)}s)`,
      );
    }
    if (activeConversationMode === "two-way") {
      const otherLang = getTwoWayOtherLanguage();
      setLiveCaptionText(`Listening (auto ${getLanguageLabel(otherLang)} ↔ English)...`);
    } else {
      const direction = getDirectionLanguages();
      setLiveCaptionText(`Listening (${getLanguageLabel(direction.sourceLang)} → ${getLanguageLabel(direction.targetLang)})...`);
    }
    setLiveTranscriptText("");
    // Camera-mounted use: drop straight into the big full-screen view.
    enterMonitorMode();
  } catch (error) {
    console.error(error);
    setStatus(`Failed to start: ${describeMicError(error)}`);
    await stopAudioCapture();
    await releaseWakeLock();
    sessionId = null;
    setRunningState(false);
    if (isMicPermissionError(error)) {
      showMicHelp();
    }
  }
}

async function stopSession() {
  if (!sessionId) {
    return;
  }

  setStatus("Stopping session...");

  await stopAudioCapture();
  await uploadSessionAudio();
  await releaseWakeLock();
  stopHealthCheck();

  while (
    queueActive ||
    requestQueue.length ||
    realtimeTextQueueActive ||
    realtimeTextQueue.length
  ) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  try {
    const response = await fetch("/v1/session/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }),
    });

    if (!response.ok) {
      throw new Error(`session end failed (${response.status})`);
    }

    const payload = await response.json();
    setStatus(
      `Ended | duration ${(payload.duration_ms / 1000).toFixed(1)}s | segments ${payload.segments_count}`,
    );
    exitMonitorMode();
    await offerTranscriptSave();
  } catch (error) {
    console.error(error);
    setStatus(`Failed to end cleanly: ${error.message}`);
  }

  clearSessionState();
  setRunningState(false);
  exitMonitorMode();
}

function openExport(format) {
  if (!sessionId) {
    return;
  }
  window.open(`/v1/session/${sessionId}/export?format=${format}`, "_blank");
}

function downloadBundle() {
  if (!sessionId) {
    return;
  }
  window.open(`/v1/session/${sessionId}/bundle`, "_blank");
}



// ── Event Listeners ──────────────────────────────────────────────────

els.startBtn.addEventListener("click", startSession);
els.stopBtn.addEventListener("click", stopSession);
if (els.exportTextBtn) {
  els.exportTextBtn.addEventListener("click", saveTextTranscript);
}
els.saveTranscriptNowBtn.addEventListener("click", saveTextTranscript);
els.copyTranscriptBtn.addEventListener("click", copyTranscriptText);
els.dismissSavePromptBtn.addEventListener("click", () => {
  els.savePrompt.hidden = true;
  setStatus("Transcript is still available in Save After Recording.");
});
els.saveAfterRecording.addEventListener("change", () => {
  localStorage.setItem(
    SAVE_AFTER_RECORDING_KEY,
    els.saveAfterRecording.checked ? "1" : "0",
  );
});
els.archiveAudio.addEventListener("change", () => {
  localStorage.setItem(ARCHIVE_AUDIO_KEY, els.archiveAudio.checked ? "1" : "0");
});
els.saveDestination.addEventListener("change", () => {
  localStorage.setItem(SAVE_DESTINATION_KEY, els.saveDestination.value);
});
els.exportJsonBtn.addEventListener("click", () => openExport("json"));
els.exportCsvBtn.addEventListener("click", () => openExport("csv"));
els.exportSrtBtn.addEventListener("click", () => openExport("srt"));
if (els.exportBundleBtn) {
  els.exportBundleBtn.addEventListener("click", downloadBundle);
}
if (els.installBtn) {
  els.installBtn.addEventListener("click", installApp);
}
if (els.settingsToggle) {
  els.settingsToggle.addEventListener("click", toggleSettingsPanel);
}
if (els.conversationMode) {
  els.conversationMode.addEventListener("change", () => {
    activeConversationMode = els.conversationMode.value.trim() || "single";
    updateDirectionButton();
    updateConversationLayout();
  });
}
if (els.sourceLang) {
  els.sourceLang.addEventListener("change", () => {
    localStorage.setItem("ft-source-lang", els.sourceLang.value);
    updateDirectionButton();
  });
}
if (els.targetLang) {
  els.targetLang.addEventListener("input", updateDirectionButton);
}
if (els.profileSelect) {
  els.profileSelect.addEventListener("change", onProfileSelectChange);
}
if (els.saveProfileBtn) {
  els.saveProfileBtn.addEventListener("click", saveCurrentProfile);
}
if (els.deleteProfileBtn) {
  els.deleteProfileBtn.addEventListener("click", deleteSelectedProfile);
}
if (els.transcribeModel) {
  els.transcribeModel.addEventListener("change", () => {
    localStorage.setItem("ft-transcribe-model", els.transcribeModel.value);
    setStatus(`Transcription: ${els.transcribeModel.options[els.transcribeModel.selectedIndex].text}`);
  });
}
if (els.translateModel) {
  els.translateModel.addEventListener("change", () => {
    localStorage.setItem("ft-translate-model", els.translateModel.value);
    setStatus(`Translation: ${els.translateModel.options[els.translateModel.selectedIndex].text}`);
  });
}
if (els.fontDown) {
  els.fontDown.addEventListener("click", () => adjustFontSize(-0.15));
}
if (els.fontUp) {
  els.fontUp.addEventListener("click", () => adjustFontSize(0.15));
}
if (els.autoContext) {
  autoContextEnabled = localStorage.getItem("ft-auto-context") === "1";
  els.autoContext.checked = autoContextEnabled;
  els.autoContext.addEventListener("change", () => {
    autoContextEnabled = els.autoContext.checked;
    localStorage.setItem("ft-auto-context", autoContextEnabled ? "1" : "0");
    updateAutoContextView();
    setStatus(
      autoContextEnabled
        ? "Auto-context ON — it will build as the conversation goes."
        : "Auto-context OFF.",
    );
  });
}
if (els.audioDevice) {
  els.audioDevice.addEventListener("change", () => {
    const isUsb =
      !!els.audioDevice.value && els.audioDevice.value === externalDeviceId;
    localStorage.setItem("ft-audio-pref", isUsb ? "usb" : "phone");
    reportDetectedDevices();
  });
}
if (els.testMicBtn) {
  els.testMicBtn.addEventListener("click", testMic);
}
if (els.monitorBtn) {
  els.monitorBtn.addEventListener("click", toggleMonitorMode);
}
if (els.monitorExitBtn) {
  els.monitorExitBtn.addEventListener("click", exitMonitorMode);
}
if (els.monitorFontDown) {
  els.monitorFontDown.addEventListener("click", () => adjustFontSize(-0.15));
}
if (els.monitorFontUp) {
  els.monitorFontUp.addEventListener("click", () => adjustFontSize(0.15));
}
if (els.monitorHistory) {
  els.monitorHistory.addEventListener(
    "scroll",
    () => {
      const wasPinned = monitorPinned;
      monitorPinned = monitorIsAtBottom();
      updateMonitorJumpButton();
      if (wasPinned !== monitorPinned) {
        renderMonitorHistory();
      }
    },
    { passive: true },
  );
}
if (els.monitorJumpBtn) {
  els.monitorJumpBtn.addEventListener("click", monitorJumpToLatest);
}
if (els.micHelpCloseBtn) {
  els.micHelpCloseBtn.addEventListener("click", hideMicHelp);
}
if (els.micHelpRetryBtn) {
  els.micHelpRetryBtn.addEventListener("click", () => {
    hideMicHelp();
    if (!captureActive) {
      startSession();
    }
  });
}

// Keep overlay state in sync when the user leaves fullscreen via Escape / gesture.
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && monitorActive) {
    els.monitorOverlay.hidden = true;
    document.body.classList.remove("monitor-active");
    monitorActive = false;
    if (!captureActive) {
      releaseWakeLock();
    }
  }
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallButton();
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  updateInstallButton();
  setStatus("Installed. You can launch from your Android home screen.");
});

document.addEventListener("visibilitychange", () => acquireWakeLock());

if (navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener("devicechange", enumerateAudioDevices);
}

window.addEventListener("online", () => {
  setConnHealth(true);
  drainOfflineSegments();
});

window.addEventListener("offline", () => {
  setConnHealth(false);
});

// ── Init ─────────────────────────────────────────────────────────────

setRunningState(false);
setExportState(false);
updateInstallButton();
applyFontScale();
registerServiceWorker();
enumerateAudioDevices();
restoreModelSelections();
restoreTranscriptSavePreferences();
loadProfiles();
checkSessionResume();
updateDirectionButton();
updateConversationLayout();
updateLanguageLabels();

// Refresh device labels only when the mic is already allowed, and surface a
// blocked mic before Start is pressed. Never request the mic at page load —
// an unprompted permission dialog is exactly how users end up tapping
// "Block", which browsers then remember forever.
(async () => {
  const state = await queryMicPermissionState();
  if (state === "denied") {
    showMicBlockedWarning();
    return;
  }
  if (state !== "granted") {
    return; // "prompt"/"unknown": ask on Start / Mic test, with a user gesture
  }
  try {
    const tempStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
    });
    tempStream.getTracks().forEach((t) => t.stop());
    await enumerateAudioDevices();
  } catch {
    /* unavailable - device list will show generic labels */
  }
})();
