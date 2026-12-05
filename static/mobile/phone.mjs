import { pairPhone, queueDraft, queueTargetAction, readCachedSnapshot, readDraft, readLastStopReceipt, readPairingEndpoint,
  saveDraft, syncNext, syncSnapshot } from "./outbox.mjs";
import { PHONE_RELAY, phoneRelayEndpoint, readPhonePairingFragment } from "./protocol.mjs";

const get = id => document.getElementById(id);
const status = (id, value) => { get(id).textContent = value; };
const RECEIPT_POLL_MS = 300;
// The PC's pass after the relay's wake takes about 0.5–2 s, so the fast checks must outlast it: with 2 s, the phone
// fell back to the 3 s retry and showed the receipt ~5.6 s after sending (2026-12-04, c30z25).
const FAST_RECEIPT_WINDOW_MS = 10000;
const CONNECTION_RETRY_MS = 3000;
const SNAPSHOT_POLL_MS = 15000;
const PC_STALE_MS = 60000;
const timingOutput = get("receipt-timing");
const measureReceiptTime = new URLSearchParams(location.search).get("measure") === "1";
const timingSamples = [];
const timingStarts = new Map();
const timingSampleCount = 30;
if (measureReceiptTime) {
  timingOutput.hidden = false;
  timingOutput.textContent = "PCの受取時間 0 / 30回";
}
const labels = new Map([
  ["local_draft", "端末に下書きとして保存しました。"],
  ["local_queue", "送信待ちです。"],
  ["cloud_saved", "中継に保存しました。PCの受取を待っています。"],
  ["pc_received", "PCが受け取りました。"],
  ["idle", "送信待ちの依頼はありません。"],
  ["offline", "クラウド切断。送信待ちの内容は端末に保存されています。"],
  ["expired", "送信の期限が切れました。PCで受取を確認してください。"],
  ["rejected", "PCが依頼を受け付けませんでした。PCで内容を確認してください。"],
  ["waiting", "中継からの確認を待っています。"],
]);
const stopLabels = new Map([
  ["local_queue", "停止依頼を端末に保存しました。"],
  ["cloud_saved", "中継に停止依頼を保存しました。PCの受取を待っています。"],
  ["pc_received", "PCが停止依頼を受け取りました。停止の結果は「この端末からの依頼」で確認できます。"],
  ["offline", "通信が切れました。停止依頼は端末に保存されています。"],
  ["expired", "停止依頼の期限が切れました。PCで受取を確認してください。"],
  ["rejected", "停止依頼は受け付けられませんでした。最新の進み具合を確認してください。"],
]);

function relayFor(endpoint) {
  const url = phoneRelayEndpoint(endpoint);
  const send = async (operation, payload, ticket) => {
    const headers = { "Content-Type": "application/json" };
    if (ticket?.token) headers.Authorization = "Bearer " + ticket.token;
    const guard = new AbortController();
    const timeout = setTimeout(() => guard.abort(), 8000);
    try {
      const request = await fetch(url, {
        method: "POST", headers, body: JSON.stringify({ operation, ...payload }),
        credentials: "omit", cache: "no-store", redirect: "error", signal: guard.signal,
      });
      if (operation === "snapshot" && request.status === 403) return { state: "forbidden" };
      if (!request.ok && !(operation === "pair" && request.status === 409)) throw new Error("中継に接続できません。");
      return await request.json();
    } finally {
      clearTimeout(timeout);
    }
  };
  return {
    endpoint,
    openSession: () => send("session_open", {}),
    refreshSession: refresh => send("session_refresh", { refresh_token: refresh }),
    pair: (claim, session) => send("pair", { claim }, session),
    pairingReceipt: (claim, session) => send("pair_receipt", { claim }, session),
    readSnapshot: session => send("snapshot", {}, session),
    deviceStatus: (deviceId, session) => send("device_status", { device_id: deviceId }, session),
    publish: (ticket, envelope) => send("publish", { envelope }, ticket),
    expire: (ticket, envelope) => send("expire", { envelope }, ticket),
    receipt: (ticket, counter) => send("receipt", { counter }, ticket),
    replaceExpired: (ticket, previousSignature, envelope) =>
      send("replace_expired", { previous_signature: previousSignature, envelope }, ticket),
  };
}

function receipt(value) {
  if (value.action === "stop") {
    const panel = get("stop-panel");
    panel.hidden = false;
    panel.open = true;
    const message = stopLabels.get(value.state) || "停止依頼の受取を確認しています。";
    const owned = /^own-([1-9]\d*)$/.exec(value.target);
    status("stop-receipt", owned ? `依頼 ${owned[1]}。${message}` : message);
    return;
  }
  if (value.action === "approve") {
    const text = value.state === "pc_received" ? "PCが判断を受け取りました。進み具合は依頼の欄で確認できます。"
      : value.state === "rejected" && value.settled === true ? "PCはこの判断を受け付けませんでした。最新の確認内容を読み直します。"
      : value.state === "rejected" ? "判断の受け取りを確認中です。「同期する」で読み直せます。"
      : value.state === "offline" ? "接続が切れました。判断は端末に保存されています。" : "PCが判断を受け取るのを待っています。";
    const match = /^own-([1-9][0-9]{0,15})$/.exec(value.target);
    if (match && Number.isSafeInteger(value.attempt)) {
      const counter = Number(match[1]);
      if (value.state === "rejected" && value.settled === true) {
        approvalChoices.delete(`${counter}:${value.attempt}`);
        shownRequests = "";
      }
      showApprovalReceipt(counter, value.attempt, text);
    }
    return;
  }
  status("receipt", labels.get(value.state) || "通信結果を確認しています。");
  recordReceiptTime(value);
}

function recordReceiptTime(value) {
  if (!measureReceiptTime || timingSamples.length === timingSampleCount) return;
  const start = timingStarts.get(value.outboxId);
  if (start === undefined || !["pc_received", "offline", "expired", "rejected"].includes(value.state)) return;
  timingStarts.delete(value.outboxId);
  if (value.state !== "pc_received" || document.hidden || !navigator.onLine) return;
  const elapsed = Math.round(performance.now() - start);
  timingSamples.push(elapsed);
  const count = timingSamples.length;
  timingOutput.dataset.count = count;
  timingOutput.dataset.samples = JSON.stringify(timingSamples);
  timingOutput.textContent = `PCの受取時間 ${count} / ${timingSampleCount}回。今回 ${elapsed} ms。`;
  if (count === timingSampleCount) {
    const sorted = [...timingSamples].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(count * 0.95) - 1];
    timingOutput.dataset.p95 = p95;
    timingOutput.textContent += ` 95%が ${p95} ms以内。`;
    timingStarts.clear();
  }
}
let relay = null;
const relayAddr = localStorage.getItem("orvis-relay-url");
if (relayAddr) {
  try { relay = relayFor(relayAddr); } catch {}
}
status("connection", relay ? "中継との通信待ち" : "端末を登録すると同期できます");

get("relay").value = PHONE_RELAY;
const pairingFragment = location.hash;
if (pairingFragment) {
  history.replaceState(null, "", location.pathname + location.search);
  try {
    const pairingCode = readPhonePairingFragment(pairingFragment);
    if (pairingCode) {
      get("setup").open = true;
      get("pair-code").value = pairingCode;
    }
  } catch (error) {
    status("connection", error.message);
  }
}

async function showPendingPairing() {
  const { pending } = await readPairingEndpoint();
  get("pair-code").required = !pending;
  if (pending) {
    get("setup").open = true;
    get("relay").value = pending;
    get("pair-code").value = "";
  }
  return pending;
}

get("pair").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  if (button) button.disabled = true;
  try {
    const endpoint = get("relay").value.trim();
    const next = relayFor(endpoint);
    const result = await pairPhone(next, get("pair-code").value.trim());
    if (result.state !== "paired") {
      await showPendingPairing();
      status("connection", result.state === "rejected" ? "登録できませんでした。PCで新しい登録番号を発行してください。"
        : "PCでの登録を待っています。「登録する」で結果を確認できます。");
      return;
    }
    relay = next;
    get("pair-code").value = "";
    get("setup").open = false;
    if (result.replaced) {
      timingStarts.clear();
      approvalChoices.clear();
      approvalReceipts.clear();
      snapshot = null;
      showSnapshot(null);
    }
    status("connection", result.replaced ? "端末を登録しました。以前の送信待ちは再送しません。" : "端末を登録しました");
    requestSnapshot();
    requestSync();
  } catch (error) {
    await showPendingPairing().catch(() => {});
    status("connection", error.message);
  } finally {
    if (button) button.disabled = false;
  }
});

const draft = get("draft");
readDraft().then(text => { if (!draft.value) draft.value = text || ""; }).catch(() => {});
let saveTimer;
let submitting = false;
draft.addEventListener("input", () => {
  get("consent").checked = false;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveDraft(draft.value).catch(() => status("receipt", "下書きを保存できませんでした。")), 250);
});
get("request").addEventListener("submit", async event => {
  event.preventDefault();
  if (submitting) return;
  const startedAt = measureReceiptTime && timingSamples.length < timingSampleCount && navigator.onLine
    ? performance.now() : null;
  submitting = true;
  clearTimeout(saveTimer);
  const button = event.submitter;
  if (button) button.disabled = true;
  try {
    const value = await queueDraft(draft.value, {
      consent: get("consent").checked, privateOnPc: get("private").checked,
    });
    receipt(value);
    if (value.state === "local_queue") {
      if (startedAt !== null && !document.hidden && navigator.onLine) timingStarts.set(value.id, startedAt);
      get("consent").checked = false;
      draft.value = "";
      await saveDraft("");
      requestSync();
    }
  } catch (error) {
    await saveDraft(draft.value).catch(() => {});
    status("receipt", error.message);
  } finally {
    if (button) button.disabled = false;
    submitting = false;
  }
});

const stopPanel = get("stop-panel");
const stopForm = get("stop-request");
const stopConfirm = get("stop-confirm");
let stopCounter = null;
let stopping = false;

function clearStopSelection() {
  stopCounter = null;
  stopConfirm.checked = false;
  stopForm.hidden = true;
}

stopForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (stopping || stopCounter === null || !stopConfirm.checked) return;
  if (!relay) {
    status("stop-receipt", "端末を登録すると停止を頼めます。");
    return;
  }
  const target = `own-${stopCounter}`;
  const button = event.submitter;
  stopping = true;
  if (button) button.disabled = true;
  try {
    // O.R.V.I.S. never resends an AI job under the same ID; the PC validates the target and attempt again.
    const result = await queueTargetAction("stop", target, 1);
    receipt({ ...result, action: "stop", target });
    clearStopSelection();
    requestSync();
  } catch (error) {
    status("stop-receipt", error.message);
  } finally {
    if (button) button.disabled = false;
    stopping = false;
  }
});

let syncTimer;
let syncing = false;
let syncRequested = false;
let fastReceiptUntil = 0;

function requestSync() {
  fastReceiptUntil = Date.now() + FAST_RECEIPT_WINDOW_MS;
  scheduleSync();
}

function scheduleSync(delay = 0) {
  clearTimeout(syncTimer);
  if (relay && !document.hidden) syncTimer = setTimeout(refresh, delay);
}

async function refresh() {
  if (!relay || document.hidden) return;
  if (syncing) {
    syncRequested = true;
    return;
  }
  syncing = true;
  const currentRelay = relay;
  let delay;
  try {
    const result = await syncNext(currentRelay);
    if (relay !== currentRelay || result.state === "idle") return;
    receipt(result);
    status("connection", result.state === "offline" || !navigator.onLine ? "クラウド切断" : "中継と接続済み");
    if (result.state === "pc_received" || (result.state === "rejected" && result.settled === true)) {
      status("last-sync", "最終同期時刻　" + new Date().toLocaleTimeString("ja-JP"));
      if (result.action === "approve" || result.action === "stop") requestSnapshot();
      delay = 0;
    } else if (result.state === "cloud_saved" || result.state === "waiting") {
      delay = Date.now() < fastReceiptUntil ? RECEIPT_POLL_MS : CONNECTION_RETRY_MS;
    } else if (result.action === "approve" && result.state === "rejected" && Date.now() < fastReceiptUntil) {
      delay = CONNECTION_RETRY_MS;
    } else if (result.state === "offline" && navigator.onLine) {
      delay = CONNECTION_RETRY_MS;
    }
  } catch {
    status("receipt", "端末の送信待ちを確認できませんでした。もう一度同期してください。");
  } finally {
    syncing = false;
    if (syncRequested || relay !== currentRelay) {
      syncRequested = false;
      scheduleSync();
    } else if (delay !== undefined) {
      scheduleSync(delay);
    }
  }
}
let snapshot = null;
let snapshotBusy = false;
let snapshotPending = false;
let shownRequests = "";
const workCounts = { queued: "順番待ち", running: "実行中", waiting_owner: "確認待ち", finished: "最近の終了" };
const aiNames = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", grok: "Grok", muse: "Muse" };
const jobStateLabels = {
  queued: "PCが受取・順番待ち", submitting: "AIへ渡しています", accepted: "AIが受取・開始待ち",
  running: "AIが実行中", waiting_owner: "確認待ち", stop_requested: "停止を確認中",
  stopped: "停止済み", done: "終了", failed: "失敗", unknown: "結果不明", held: "PCで保留",
};
const routeStages = ["受付", "割り振り", "AIの受付", "実行", "結果"];
const routePosition = {
  queued: 1, submitting: 2, accepted: 2, running: 3, waiting_owner: 3, stop_requested: 4,
  stopped: 4, done: 4, failed: 4, unknown: 2, held: 1,
};
const reachedBefore = { submitting: 1, accepted: 1, running: 2, waiting_owner: 2, done: 3 };
const approvalChoices = new Set();
const approvalReceipts = new Map();

function showApprovalReceipt(counter, attempt, text) {
  approvalReceipts.set(counter, { attempt, text });
  const message = get("phone-request-jobs").querySelector(`details[data-counter="${counter}"] .approval-receipt`);
  if (message && Number(message.dataset.attempt) === attempt) message.textContent = text;
}

function approvalControls(job) {
  const group = document.createElement("div");
  group.className = "approval-actions";
  const chooser = document.createElement("select");
  chooser.setAttribute("aria-label", "この依頼を送るAI");
  chooser.append(new Option("送るAIを選ぶ", "", true, true));
  for (const ai of job.approval.ais) chooser.append(new Option(aiNames[ai], ai));

  const allow = document.createElement("button");
  allow.type = "button";
  allow.textContent = "枠を確かめて送る";
  allow.disabled = true;
  chooser.addEventListener("change", () => { allow.disabled = !chooser.value; });

  const decline = document.createElement("button");
  decline.type = "button";
  decline.textContent = "依頼を見送る";
  const key = `${job.counter}:${job.approval.attempt}`;
  const send = async (decision, ai) => {
    if (!relay || !navigator.onLine || approvalChoices.has(key)) return;
    approvalChoices.add(key);
    chooser.disabled = allow.disabled = decline.disabled = true;
    const target = `own-${job.counter}`;
    try {
      const result = await queueTargetAction("approve", target, job.approval.attempt, decision, ai);
      receipt({ ...result, action: "approve", target, attempt: job.approval.attempt });
      group.remove();
      requestSync();
    } catch (error) {
      approvalChoices.delete(key);
      chooser.disabled = decline.disabled = false;
      allow.disabled = !chooser.value;
      showApprovalReceipt(job.counter, job.approval.attempt, error.message);
    }
  };
  allow.addEventListener("click", () => send("allow_once", chooser.value));
  decline.addEventListener("click", () => send("deny"));
  group.append(chooser, allow, decline);
  return group;
}

function pendingDecisionCount(value) {
  const phoneApprovals = (value?.job_statuses || []).filter(job => job.approval).length;
  return (value?.waiting_owner || 0) + phoneApprovals;
}

function showNotices(value, connected) {
  const needsDecision = pendingDecisionCount(value);
  get("owner-notice").hidden = !connected || !needsDecision;
  get("finish-notice").hidden = !connected || !(value?.finished > 0);
  get("notices").hidden = get("owner-notice").hidden && get("finish-notice").hidden;
  status("owner-count", needsDecision ? `${needsDecision}件の確認待ち` : "");
  status("finish-count", value?.finished > 0 ? `最近 ${value.finished}件` : "");
  const chips = [];
  for (const [key, name] of Object.entries(aiNames)) {
    const counts = value?.ai_counts?.[key];
    if (!counts) continue;
    const item = document.createElement("li");
    const states = [counts.running && `実行中 ${counts.running}件`, counts.waiting_owner && `確認待ち ${counts.waiting_owner}件`,
      counts.queued && `順番待ち ${counts.queued}件`].filter(Boolean);
    item.textContent = `${name} ${states.length ? states.join("・") : "進行中の仕事なし"}`;
    chips.push(item);
  }
  get("ai-status").hidden = chips.length === 0;
  get("ai-status").replaceChildren(...chips);
}

function showRequest(job, canAct) {
  const item = document.createElement("li");
  const details = document.createElement("details");
  const title = document.createElement("summary");
  title.append(`依頼 ${job.counter}`);
  const closedState = document.createElement("span");
  closedState.className = "closed-state";
  closedState.textContent = `　${jobStateLabels[job.state]}`;
  title.append(closedState);
  const route = document.createElement("ol");
  route.setAttribute("aria-label", "作業マップ");
  const position = job.approval ? 1 : routePosition[job.state];
  const reached = job.approval ? 0 : (reachedBefore[job.state] ?? 0);
  for (const [index, label] of routeStages.entries()) {
    const step = document.createElement("li");
    step.textContent = label;
    if (index === 1 && job.ais?.length) step.append(`　${job.ais.map(ai => aiNames[ai]).join("・")}`);
    if (index === position) {
      step.setAttribute("aria-current", "step");
      const observed = document.createElement("span");
      observed.textContent = jobStateLabels[job.state];
      step.append(observed);
    } else if (index <= reached) {
      step.dataset.seen = "true";
    }
    route.append(step);
  }
  details.append(title, route);
  if (canAct && job.approval && !approvalChoices.has(`${job.counter}:${job.approval.attempt}`)) {
    details.append(approvalControls(job));
  }
  if (job.approval) {
    const message = document.createElement("p");
    message.className = "approval-receipt";
    message.setAttribute("role", "status");
    const attempt = job.approval.attempt;
    const last = approvalReceipts.get(job.counter);
    message.dataset.attempt = String(attempt);
    if (last?.attempt === attempt) {
      message.textContent = last.text;
    } else if (attempt > 1) {
      message.textContent = "前回は今の条件では送れず、保留になりました。条件が変わったら、もう一度選べます。";
    }
    details.append(message);
  }
  if (canAct && job.can_stop === true) {
    const stopButton = document.createElement("button");
    stopButton.type = "button";
    stopButton.textContent = "停止を選ぶ";
    stopButton.addEventListener("click", () => {
      stopCounter = job.counter;
      stopConfirm.checked = false;
      stopPanel.hidden = false;
      stopPanel.open = true;
      stopForm.hidden = false;
      status("stop-job", `依頼 ${job.counter}`);
      stopConfirm.focus();
      status("stop-receipt", "停止を確認してください。");
    });
    details.append(stopButton);
  }
  item.append(details);
  return item;
}

function showSnapshot(value, state) {
  const checked = value ? new Date(value.checked_at) : null;
  const connected = state === "snapshot" && checked && Math.abs(Date.now() - checked.getTime()) <= PC_STALE_MS;
  const label = state === "offline" ? "クラウド切断。" : state === "forbidden" ? "この端末で仕事の状況は見られません。"
    : connected ? "PCと接続済み。" : state === "cached" ? "最新の状況を確認中。" : "PC 復帰待ち。";
  get("pc-status").dataset.state = state === "offline" ? "offline" : connected ? "connected" : "waiting";
  status("pc-status", checked ? label + " PCの最終確認 " + checked.toLocaleString("ja-JP") : label);
  showNotices(value, connected);
  get("jobs").replaceChildren(...(value ? Object.entries(workCounts).map(([key, title]) => {
    const item = document.createElement("li");
    const count = key === "waiting_owner" ? pendingDecisionCount(value) : value[key];
    item.textContent = title + " " + count + "件";
    return item;
  }) : []));
  const requests = value?.job_statuses || [];
  const visibleCounters = new Set(requests.map(job => job.counter));
  for (const counter of approvalReceipts.keys()) {
    if (!visibleCounters.has(counter)) approvalReceipts.delete(counter);
  }
  get("phone-requests").hidden = requests.length === 0;
  const jobsFresh = value?.job_checked_at && Math.abs(Date.now() - Date.parse(value.job_checked_at)) <= PC_STALE_MS;
  const canAct = Boolean(jobsFresh && connected);
  if (stopCounter !== null && (!canAct || !requests.some(job => job.counter === stopCounter && job.can_stop === true))) {
    clearStopSelection();
    status("stop-receipt", "停止できる状態を確認できません。最新の進み具合を確認してください。");
  }
  const key = JSON.stringify([requests, canAct]);
  if (key === shownRequests) return;
  shownRequests = key;
  const openRequests = new Set(Array.from(get("phone-request-jobs").querySelectorAll("details[open]"), node => node.dataset.counter));
  get("phone-request-jobs").replaceChildren(...requests.map(job => {
    const item = showRequest(job, canAct);
    const details = item.firstChild;
    details.dataset.counter = String(job.counter);
    details.open = openRequests.has(details.dataset.counter);
    return item;
  }));
}

async function requestSnapshot() {
  if (!relay || document.hidden || !navigator.onLine) return;
  if (snapshotBusy) {
    snapshotPending = true;
    return;
  }
  snapshotBusy = true;
  const currentRelay = relay;
  try {
    const result = await syncSnapshot(currentRelay);
    if (relay !== currentRelay || result.state === "changed") return;
    if (result.state === "snapshot") snapshot = result.value;
    if (result.state === "forbidden") {
      approvalChoices.clear();
      approvalReceipts.clear();
      snapshot = null;
    }
    if (navigator.onLine && (result.state === "snapshot" || result.state === "absent")
        && !get("connection").textContent.startsWith("端末を登録しました")) {
      status("connection", "中継と接続済み");
    }
    showSnapshot(snapshot, navigator.onLine ? result.state : "offline");
    if (result.state === "snapshot") get("last-sync").hidden = true;
  } catch {
    if (relay === currentRelay) {
      status("connection", "クラウド切断");
      showSnapshot(snapshot, "offline");
    }
  } finally {
    snapshotBusy = false;
    if (snapshotPending) {
      snapshotPending = false;
      requestSnapshot();
    }
  }
}

function synchronize() {
  requestSync();
  requestSnapshot();
}

get("sync").addEventListener("click", synchronize);
for (const id of ["owner-notice", "finish-notice"]) {
  get(id).addEventListener("click", () => { get("work").open = true; });
}
window.addEventListener("online", synchronize);
window.addEventListener("offline", () => {
  timingStarts.clear();
  if (relay) {
    status("connection", "クラウド切断");
    showSnapshot(snapshot, "offline");
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) timingStarts.clear();
  synchronize();
});
setInterval(requestSnapshot, SNAPSHOT_POLL_MS);
async function restoreConnection() {
  const { registered } = await readPairingEndpoint();
  if (registered) {
    relay = relayFor(registered);
    status("connection", navigator.onLine ? "中継との通信待ち" : "クラウド切断");
    snapshot = await readCachedSnapshot() || null;
    showSnapshot(snapshot, navigator.onLine ? "cached" : "offline");
  } else if (await showPendingPairing()) {
    status("connection", "「登録する」でPCの登録結果を確認できます。");
  }
  const lastStop = await readLastStopReceipt();
  if (lastStop && relay) receipt(lastStop);
}

restoreConnection().catch(() => {}).finally(synchronize);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
