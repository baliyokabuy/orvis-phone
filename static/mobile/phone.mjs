import { pairPhone, queueDraft, queueTargetAction, readCachedSnapshot, readDraft, readLastStopReceipt, readPairingEndpoint,
  saveDraft, syncNext, syncSnapshot } from "./outbox.mjs";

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
  ["pc_received", "PCが停止依頼を受け取りました。停止済みかはPCで確認してください。"],
  ["offline", "通信が切れました。停止依頼は端末に保存されています。"],
  ["expired", "停止依頼の期限が切れました。PCで受取を確認してください。"],
  ["rejected", "停止依頼が拒否されました。PCで作業IDと状態を確認してください。"],
]);

function relayFor(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash
      || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname)
      || !/^\/functions\/v1\/[a-z0-9-]+\/?$/.test(url.pathname)) {
    throw new Error("登録用の中継アドレスを確認してください。");
  }
  const send = async (operation, payload, ticket) => {
    const headers = { "Content-Type": "application/json" };
    if (ticket?.token) headers.Authorization = "Bearer " + ticket.token;
    const request = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({ operation, ...payload }),
      credentials: "omit", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (operation === "snapshot" && request.status === 403) return { state: "forbidden" };
    if (operation === "pair" && request.status === 409) return request.json();
    if (!request.ok) throw new Error("中継に接続できません。");
    return request.json();
  };
  return {
    endpoint: url.href,
    openSession: () => send("session_open", {}),
    refreshSession: refresh => send("session_refresh", { refresh_token: refresh }),
    pair: (claim, session) => send("pair", { claim }, session),
    pairingReceipt: (claim, session) => send("pair_receipt", { claim }, session),
    readSnapshot: session => send("snapshot", {}, session),
    deviceStatus: (deviceId, session) => send("device_status", { device_id: deviceId }, session),
    publish: (ticket, envelope) => send("publish", { envelope }, ticket),
    receipt: (ticket, counter) => send("receipt", { counter }, ticket),
    replaceExpired: (ticket, previousSignature, envelope) =>
      send("replace_expired", { previous_signature: previousSignature, envelope }, ticket),
  };
}

function receipt(value) {
  if (value.action === "stop") {
    get("stop-panel").open = true;
    const message = stopLabels.get(value.state) || "停止依頼の受取を確認しています。";
    status("stop-receipt", `${message}（${value.target}）`);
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

const code = new URLSearchParams(location.hash.slice(1));
if (code.has("pair")) {
  get("setup").open = true;
  get("pair-code").value = code.get("pair");
  if (code.has("relay")) get("relay").value = code.get("relay");
  history.replaceState(null, "", location.pathname + location.search);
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

const stopJob = get("stop-job");
const stopConfirm = get("stop-confirm");
let stopping = false;
stopJob.addEventListener("input", () => { stopConfirm.checked = false; });
get("stop-request").addEventListener("submit", async event => {
  event.preventDefault();
  if (stopping || !stopConfirm.checked) return;
  if (!relay) {
    status("stop-receipt", "端末を登録すると停止を頼めます。");
    return;
  }
  const target = stopJob.value.trim();
  const button = event.submitter;
  stopping = true;
  if (button) button.disabled = true;
  try {
    // O.R.V.I.S. never resends an AI job under the same ID; the PC validates the target and attempt again.
    const result = await queueTargetAction("stop", target, 1);
    receipt({ ...result, action: "stop", target });
    stopJob.value = "";
    stopConfirm.checked = false;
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
    status("connection", result.state === "offline" ? "クラウド切断" : "中継との通信中");
    if (result.state === "pc_received" || (result.state === "rejected" && result.settled === true)) {
      status("last-sync", "最終同期時刻　" + new Date().toLocaleTimeString("ja-JP"));
      delay = 0;
    } else if (result.state === "cloud_saved" || result.state === "waiting") {
      delay = Date.now() < fastReceiptUntil ? RECEIPT_POLL_MS : CONNECTION_RETRY_MS;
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
const workCounts = { queued: "順番待ち", running: "実行中", waiting_owner: "確認待ち", finished: "最近の終了" };
const jobStateLabels = {
  queued: "PCが受取・順番待ち", submitting: "AIへ渡しています", accepted: "AIが受取・開始待ち",
  running: "AIが実行中", waiting_owner: "確認待ち", stop_requested: "停止を確認中",
  stopped: "停止済み", done: "終了", failed: "失敗", unknown: "結果不明", held: "PCで保留",
};

function showSnapshot(value, state) {
  const checked = value ? new Date(value.checked_at) : null;
  const stale = !checked || Math.abs(Date.now() - checked.getTime()) > PC_STALE_MS;
  const label = state === "offline" ? "クラウド切断。" : state === "forbidden" ? "この端末で仕事の状況は見られません。"
    : stale || state === "absent" ? "PC 復帰待ち。" : "PCと接続済み。";
  status("pc-status", checked ? label + " PCの最終確認 " + checked.toLocaleString("ja-JP") : label);
  get("jobs").replaceChildren(...(value ? Object.entries(workCounts).map(([key, title]) => {
    const item = document.createElement("li");
    item.textContent = title + " " + value[key] + "件";
    return item;
  }) : []));
  const requests = value?.job_statuses || [];
  get("phone-requests").hidden = requests.length === 0;
  get("phone-request-jobs").replaceChildren(...requests.map(job => {
    const item = document.createElement("li");
    item.textContent = `依頼 ${job.counter}　${jobStateLabels[job.state]}`;
    return item;
  }));
}

async function requestSnapshot() {
  if (!relay || document.hidden || snapshotBusy) return;
  snapshotBusy = true;
  const currentRelay = relay;
  try {
    const result = await syncSnapshot(currentRelay);
    if (relay !== currentRelay || result.state === "changed") return;
    if (result.state === "snapshot") snapshot = result.value;
    if (result.state === "forbidden") snapshot = null;
    showSnapshot(snapshot, result.state);
  } catch {
    if (relay === currentRelay) showSnapshot(snapshot, "offline");
  } finally {
    snapshotBusy = false;
  }
}

function synchronize() {
  requestSync();
  requestSnapshot();
}

get("sync").addEventListener("click", synchronize);
window.addEventListener("online", synchronize);
window.addEventListener("offline", () => timingStarts.clear());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) timingStarts.clear();
  synchronize();
});
setInterval(requestSnapshot, SNAPSHOT_POLL_MS);
async function restoreConnection() {
  const { registered } = await readPairingEndpoint();
  if (registered) {
    relay = relayFor(registered);
    status("connection", "中継との通信待ち");
    snapshot = await readCachedSnapshot() || null;
    if (snapshot) showSnapshot(snapshot);
  } else if (await showPendingPairing()) {
    status("connection", "「登録する」でPCの登録結果を確認できます。");
  }
  const lastStop = await readLastStopReceipt();
  if (lastStop && relay) receipt(lastStop);
}

restoreConnection().catch(() => {}).finally(synchronize);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
