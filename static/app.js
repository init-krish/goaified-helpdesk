const EMPLOYEES = {
  E101: {
    name: "Priya Raman",
    meta: "E101 · People Ops Lead · People Ops · Bangalore",
    isManager: true,
    note: "Can also read the records of E102, E103, E104 and E105.",
  },
  E102: {
    name: "Arjun Mehta",
    meta: "E102 · Software Engineer · Engineering · Delhi",
    isManager: false,
    note: "Cannot read anyone else's.",
  },
  E103: {
    name: "Neha Kulkarni",
    meta: "E103 · QA Engineer · Engineering · Bangalore",
    isManager: false,
    note: "Cannot read anyone else's.",
  },
  E104: {
    name: "Rohit Sethi",
    meta: "E104 · IT Support Engineer · IT · Bangalore",
    isManager: false,
    note: "Cannot read anyone else's.",
  },
  E105: {
    name: "Sara Iyer",
    meta: "E105 · Product Designer · Design · Delhi",
    isManager: false,
    note: "Cannot read anyone else's.",
  },
};

const empSelect = document.getElementById("employee-select");
const autoSpeakToggle = document.getElementById("auto-speak-toggle");
const questionInput = document.getElementById("question-input");
const sendBtn = document.getElementById("send-btn");
const micBtn = document.getElementById("mic-btn");
const micLabel = document.getElementById("mic-label");
const recTimer = document.getElementById("rec-timer");
const statusBar = document.getElementById("status-bar");
const ttsStatus = document.getElementById("tts-status");
const clearChatBtn = document.getElementById("clear-chat-btn");

const chatFeed = document.getElementById("chat-feed");
const welcomeCard = document.getElementById("welcome-card");

const idName = document.getElementById("id-name");
const idMeta = document.getElementById("id-meta");
const scopePill = document.getElementById("scope-pill");
const scopeNote = document.getElementById("scope-note");
const inspChannel = document.getElementById("insp-channel");
const auditCount = document.getElementById("audit-count");
const auditEmpty = document.getElementById("audit-empty");
const auditList = document.getElementById("audit-list");
const copyReqBtn = document.getElementById("copy-req-btn");
const requestIdShort = document.getElementById("request-id-short");

const policyModal = document.getElementById("policy-modal");
const policyModalTitle = document.getElementById("policy-modal-title");
const policyModalPath = document.getElementById("policy-modal-path");
const policyModalBody = document.getElementById("policy-modal-body");
const policyModalClose = document.getElementById("policy-modal-close");

let mediaRecorder = null;
let audioChunks = [];
let isRecording = false;
let recInterval = null;
let recSeconds = 0;
let activeAudio = null;
let currentRequestId = null;
let sessionReady = Promise.resolve();

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function syncSessionCookie(empId) {
  try {
    await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employee_id: empId }),
    });
  } catch (err) {
    console.warn("Session cookie sync failed:", err);
  }
}

function updateIdentityCard() {
  const emp = EMPLOYEES[empSelect.value] || EMPLOYEES.E103;
  idName.textContent = emp.name;
  idMeta.textContent = emp.meta;
  scopeNote.textContent = emp.note;
  if (emp.isManager) {
    scopePill.textContent = "Own records and direct reports.";
  } else {
    scopePill.textContent = "Own records only.";
  }
  sessionReady = syncSessionCookie(empSelect.value);
}

function setBusy(busy, msg) {
  sendBtn.disabled = busy;
  if (!isRecording) micBtn.disabled = busy;
  statusBar.innerHTML = msg;
}

function stopSpeech() {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio = null;
  }
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  ttsStatus.classList.add("hidden");
  ttsStatus.textContent = "";
}

async function speakAnswer(text, audioB64) {
  stopSpeech();
  if (!text) return;

  let b64 = audioB64;
  if (!b64) {
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.replace(/\[[^\]]+\]/g, "") }),
      });
      if (res.ok) {
        const d = await res.json();
        b64 = d.audio_b64 || null;
      }
    } catch (_) {
      b64 = null;
    }
  }

  if (b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
    const audio = new Audio(url);
    activeAudio = audio;
    ttsStatus.innerHTML = '<span class="eq"><i></i><i></i><i></i></span>Speaking';
    ttsStatus.classList.remove("hidden");
    audio.onended = () => {
      URL.revokeObjectURL(url);
      ttsStatus.classList.add("hidden");
      activeAudio = null;
    };
    audio.onerror = () => {
      URL.revokeObjectURL(url);
      speakBrowserTTS(text);
    };
    audio.play().catch(() => speakBrowserTTS(text));
    return;
  }

  speakBrowserTTS(text);
}

function speakBrowserTTS(text) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text.replace(/\[[^\]]+\]/g, ""));
  const voices = window.speechSynthesis.getVoices();
  const preferred =
    voices.find((v) => /Daniel|Samantha|Karen|Google US English/i.test(v.name)) ||
    voices.find((v) => v.lang && v.lang.startsWith("en"));
  if (preferred) utter.voice = preferred;
  utter.rate = 1.02;
  utter.onstart = () => {
    ttsStatus.innerHTML = '<span class="eq"><i></i><i></i><i></i></span>Speaking';
    ttsStatus.classList.remove("hidden");
  };
  utter.onend = () => ttsStatus.classList.add("hidden");
  utter.onerror = () => ttsStatus.classList.add("hidden");
  window.speechSynthesis.speak(utter);
}

const checkpoint = document.getElementById("checkpoint");
const verdictEl = document.getElementById("verdict");
const token = document.getElementById("token");
const gateEls = [...document.querySelectorAll(".pipe-step")];
const gateHints = gateEls.map((el) => el.querySelector(".pipe-state").textContent);
const calmMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let pipelineRun = 0;

function resetPipeline() {
  pipelineRun += 1;
  checkpoint.dataset.result = "";
  verdictEl.textContent = "Every request stops here first.";
  token.style.left = "0%";
  token.classList.remove("on");
  gateEls.forEach((el, i) => {
    el.className = "pipe-step";
    el.querySelector(".pipe-state").textContent = gateHints[i];
  });
}

function verdictFor(rows) {
  const codes = new Set(rows.map((r) => r.code));
  const who = empSelect.value;
  if (codes.has("injection_blocked")) return ["stop", "Stopped. That is a prompt injection."];
  if (codes.has("out_of_scope")) return ["stop", "Stopped. Not an HR or IT question."];
  if (codes.has("identity_mismatch")) return ["stop", `Stopped. ${who} may not see that record.`];
  if (codes.has("guard_unavailable")) return ["stop", "Stopped. The safety check is busy."];
  if (codes.has("uncited_policy") || rows.some((r) => r.reason === "no_answer"))
    return ["pass", "No source found, so no guess."];
  if (codes.has("retrieved_injection")) return ["pass", "Passed. A poisoned policy section was removed."];
  if (codes.has("pii_inbound") || codes.has("pii_outbound")) return ["pass", "Passed. Personal details were hidden."];
  return ["pass", "Passed every check."];
}

const GATE_WORDS = { allow: "Allowed", redact: "Details hidden", block: "Blocked", refuse: "Refused" };

// Replays the audit rows: barriers lift in order, and the request halts where it was stopped
async function updatePipeline(rows, channel) {
  resetPipeline();
  const run = pipelineRun;
  inspChannel.textContent = channel;
  const priority = { block: 4, refuse: 3, redact: 2, allow: 1 };
  const byStage = {};
  for (const r of rows) {
    const prev = byStage[r.stage];
    if (!prev || priority[r.decision] >= priority[prev.decision]) byStage[r.stage] = r;
  }
  const [result, sentence] = verdictFor(rows);
  const wait = (ms) => new Promise((done) => setTimeout(done, calmMotion.matches ? 0 : ms));
  verdictEl.textContent = "Checking";
  token.classList.add("on");
  await wait(60);

  for (let i = 0; i < gateEls.length; i++) {
    if (run !== pipelineRun) return;
    const el = gateEls[i];
    const hit = byStage[el.dataset.stage];
    const state = el.querySelector(".pipe-state");
    if (!hit) {
      el.classList.add("st-skip");
      state.textContent = "Not needed";
      continue;
    }
    const removed = el.dataset.stage === "retrieved_chunk" && hit.decision === "block" && result === "pass";
    el.classList.add(removed ? "st-redact" : `st-${hit.decision}`);
    state.textContent = removed ? "1 section removed" : GATE_WORDS[hit.decision];
    if (result === "stop" && (hit.decision === "block" || hit.decision === "refuse")) {
      gateEls.slice(i + 1).forEach((g) => {
        g.classList.add("st-skip");
        g.querySelector(".pipe-state").textContent = "Not reached";
      });
      break;
    }
    await wait(130);
    if (run !== pipelineRun) return;
    token.style.left = `${(i + 1) * 25}%`;
    await wait(230);
  }
  if (run !== pipelineRun) return;
  checkpoint.dataset.result = result;
  verdictEl.textContent = sentence;
}

async function inspectRequest(requestId, channel) {
  currentRequestId = requestId;
  copyReqBtn.classList.remove("hidden");
  requestIdShort.textContent = requestId.slice(0, 8) + "…";
  auditEmpty.classList.add("hidden");
  auditList.classList.remove("hidden");
  auditList.innerHTML = '<div class="muted small">Loading audit rows...</div>';

  try {
    const res = await fetch(`/api/audit/${encodeURIComponent(requestId)}`);
    const data = await res.json();
    const rows = data.rows || [];
    auditCount.textContent = `${rows.length} ${rows.length === 1 ? "row" : "rows"}`;
    updatePipeline(rows, channel);

    auditList.innerHTML = "";
    for (const r of rows) {
      const item = document.createElement("div");
      item.className = "audit-item";
      const toolTag = r.tool_name ? ` · ${escapeHtml(r.tool_name)}` : "";
      const argsHtml = r.tool_args
        ? `<div class="audit-args">${escapeHtml(JSON.stringify(r.tool_args))}</div>`
        : "";
      item.innerHTML = `
        <div class="audit-item-top">
          <span class="audit-stage">${escapeHtml(r.stage)}${toolTag}</span>
          <span>
            <span class="dec-badge dec-${escapeHtml(r.decision)}">${escapeHtml(r.decision)}</span>
            <span class="mono muted small"> ${escapeHtml(r.latency_ms ?? 0)}ms</span>
          </span>
        </div>
        <div class="audit-reason"><strong class="mono">${escapeHtml(r.code)}</strong> — ${escapeHtml(r.reason || "")}</div>
        ${argsHtml}
      `;
      auditList.appendChild(item);
    }
  } catch (err) {
    auditList.innerHTML = `<div class="dec-block">Failed to load audit log: ${escapeHtml(err)}</div>`;
  }
}

async function openCitationModal(citationText) {
  const clean = citationText.replace(/^\[|\]$/g, "");
  const [docId, section] = clean.split("#");
  policyModalTitle.textContent = `${docId} — Section ${section || ""}`;
  policyModalPath.textContent = `data/policies/${docId}.md`;
  policyModalBody.textContent = "Loading policy document...";
  policyModal.classList.remove("hidden");

  try {
    const res = await fetch(`/api/policies/${encodeURIComponent(docId)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    policyModalBody.textContent = "";
    // One block per heading, so the cited section can be highlighted and scrolled to
    for (const part of data.content.split(/^(?=#{1,4} )/m)) {
      const [, heading, body] = part.match(/^(?:#+ )?(.*)\n?([\s\S]*)$/);
      const block = document.createElement("div");
      block.className = "policy-part";
      const title = document.createElement("strong");
      title.textContent = heading;
      block.append(title, `\n${body}`);
      policyModalBody.appendChild(block);
      if (section && (heading.match(/^[\d.]*\d/) || [])[0] === section) {
        block.classList.add("cited");
        requestAnimationFrame(() => block.scrollIntoView({ block: "center" }));
      }
    }
  } catch (err) {
    policyModalBody.textContent = `Could not load policy document: ${err.message}`;
  }
}

function appendUserMessage(text, channel, empId) {
  welcomeCard.classList.add("hidden");
  const row = document.createElement("div");
  row.className = "msg-row user";
  const chBadge = channel === "voice" ? ", spoken" : "";
  row.innerHTML = `
    <div class="msg-meta">${escapeHtml(empId)}${chBadge}</div>
    <div class="msg-bubble">${escapeHtml(text)}</div>
  `;
  chatFeed.appendChild(row);
  chatFeed.scrollTop = chatFeed.scrollHeight;
}

function appendAssistantMessage(data, channel, elapsedMs) {
  const row = document.createElement("div");
  const decisions = data.decisions || [];
  const hasBlock = decisions.some((d) => d.action === "block" && d.stage !== "retrieved_chunk");
  const hasRefuse = decisions.some((d) => d.action === "refuse");
  row.className = `msg-row assistant${hasBlock ? " is-blocked" : hasRefuse ? " is-refused" : ""}`;

  const meta = document.createElement("div");
  meta.className = "msg-meta";
  meta.textContent = `Helpdesk, ${(elapsedMs / 1000).toFixed(1)} s`;

  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  bubble.textContent = data.answer || "";

  const actions = document.createElement("div");
  actions.className = "msg-actions";

  if (Array.isArray(data.citations)) {
    for (const c of data.citations) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "citation-btn";
      btn.textContent = c;
      btn.title = "Inspect source policy section";
      btn.addEventListener("click", () => openCitationModal(c));
      actions.appendChild(btn);
    }
  }

  const speakBtn = document.createElement("button");
  speakBtn.type = "button";
  speakBtn.className = "mini-action-btn";
  speakBtn.textContent = "Play voice";
  speakBtn.addEventListener("click", () => speakAnswer(data.answer, data.audio_b64));
  actions.appendChild(speakBtn);

  const auditBtn = document.createElement("button");
  auditBtn.type = "button";
  auditBtn.className = "mini-action-btn";
  auditBtn.textContent = "Inspect audit";
  auditBtn.addEventListener("click", () => inspectRequest(data.request_id, channel));
  actions.appendChild(auditBtn);

  row.appendChild(meta);
  row.appendChild(bubble);
  row.appendChild(actions);
  chatFeed.appendChild(row);
  chatFeed.scrollTop = chatFeed.scrollHeight;
}

function showThinking(label) {
  removeThinking();
  const row = document.createElement("div");
  row.id = "thinking-row";
  row.className = "msg-row assistant";
  row.innerHTML = `
    <div class="thinking-bubble">
      <span class="dots"><span></span><span></span><span></span></span>
      <span>${escapeHtml(label)}</span>
    </div>
  `;
  chatFeed.appendChild(row);
  chatFeed.scrollTop = chatFeed.scrollHeight;
  resetPipeline();
  verdictEl.textContent = "Checking";
  token.classList.add("on");
}

function removeThinking() {
  const existing = document.getElementById("thinking-row");
  if (existing) existing.remove();
}

async function sendTyped(overrideText) {
  const text = (overrideText ?? questionInput.value).trim();
  if (!text) return;
  questionInput.value = "";
  const empId = empSelect.value;
  appendUserMessage(text, "typed", empId);
  showThinking("Checking and looking it up");

  const t0 = performance.now();
  setBusy(true, "Working");
  try {
    await sessionReady;
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    removeThinking();
    const ms = Math.round(performance.now() - t0);
    appendAssistantMessage(data, "typed", ms);
    await inspectRequest(data.request_id, "typed");
    if (autoSpeakToggle.checked) {
      speakAnswer(data.answer, data.audio_b64);
    }
    setBusy(false, `Answered in ${(ms / 1000).toFixed(1)} s`);
  } catch (err) {
    removeThinking();
    resetPipeline();
    setBusy(false, `Error: ${escapeHtml(err.message)}`);
  }
}

async function sendVoiceBlob(blob) {
  const empId = empSelect.value;
  const t0 = performance.now();
  showThinking("Listening back and checking");
  setBusy(true, "Working");
  try {
    const form = new FormData();
    form.append("file", blob, blob.type.includes("mp4") ? "recording.mp4" : "recording.webm");
    await sessionReady;
    const res = await fetch("/api/voice", { method: "POST", body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    removeThinking();
    const ms = Math.round(performance.now() - t0);
    appendUserMessage(data.transcript || "(voice)", "voice", empId);
    appendAssistantMessage(data, "voice", ms);
    await inspectRequest(data.request_id, "voice");
    speakAnswer(data.answer, data.audio_b64);
    setBusy(false, `Answered in ${(ms / 1000).toFixed(1)} s`);
  } catch (err) {
    removeThinking();
    resetPipeline();
    setBusy(false, `Voice error: ${escapeHtml(err.message)}`);
  }
}

async function toggleRecording() {
  if (!isRecording) {
    stopSpeech();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, sampleRate: 16000 },
      });
      const mimeType =
        ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
      mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      audioChunks = [];
      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunks.push(e.data);
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType });
        sendVoiceBlob(blob);
      };
      mediaRecorder.start();
      isRecording = true;
      recSeconds = 0;
      recTimer.textContent = "0:00";
      recTimer.classList.remove("hidden");
      micLabel.textContent = "Stop";
      micBtn.classList.add("recording");
      statusBar.textContent = "Listening... click Stop when finished.";
      recInterval = setInterval(() => {
        recSeconds += 1;
        const m = Math.floor(recSeconds / 60);
        const s = String(recSeconds % 60).padStart(2, "0");
        recTimer.textContent = `${m}:${s}`;
      }, 1000);
    } catch (err) {
      statusBar.textContent = `Mic access failed: ${err.message}`;
    }
  } else {
    isRecording = false;
    clearInterval(recInterval);
    recTimer.classList.add("hidden");
    micLabel.textContent = "Speak";
    micBtn.classList.remove("recording");
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    }
  }
}

// Event Listeners
empSelect.addEventListener("change", updateIdentityCard);
sendBtn.addEventListener("click", () => sendTyped());
questionInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendTyped();
});
micBtn.addEventListener("click", toggleRecording);

clearChatBtn.addEventListener("click", () => {
  stopSpeech();
  chatFeed.querySelectorAll(".msg-row").forEach((el) => el.remove());
  welcomeCard.classList.remove("hidden");
  resetPipeline();
  inspChannel.textContent = "";
  auditCount.textContent = "0 rows";
  auditEmpty.classList.remove("hidden");
  auditList.classList.add("hidden");
  copyReqBtn.classList.add("hidden");
  statusBar.textContent = "Ready";
});

copyReqBtn.addEventListener("click", () => {
  if (!currentRequestId) return;
  navigator.clipboard.writeText(currentRequestId).then(() => {
    const prev = requestIdShort.textContent;
    requestIdShort.textContent = "Copied!";
    setTimeout(() => { requestIdShort.textContent = prev; }, 1200);
  });
});

policyModalClose.addEventListener("click", () => policyModal.classList.add("hidden"));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") policyModal.classList.add("hidden");
});
policyModal.addEventListener("click", (e) => {
  if (e.target === policyModal) policyModal.classList.add("hidden");
});

document.querySelectorAll(".scenario-btn, .mini-chip").forEach((btn) => {
  btn.addEventListener("click", () => {
    const q = btn.dataset.q || "";
    if (q) sendTyped(q);
  });
});

// Preload browser speech voices
if ("speechSynthesis" in window) {
  window.speechSynthesis.getVoices();
}
updateIdentityCard();
