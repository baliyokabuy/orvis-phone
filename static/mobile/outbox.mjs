import { cloudBody, makePhoneKeys, makeRelayPairing, signCommand } from "./protocol.mjs";

const DB_NAME = "orvis-phone-v1";
const open = () => new Promise((resolve, reject) => {
  const request = indexedDB.open(DB_NAME, 2);
  request.onupgradeneeded = event => {
    if (event.oldVersion === 0) {
      request.result.createObjectStore("state");
      request.result.createObjectStore("outbox", { keyPath: "id", autoIncrement: true });
    }
    request.transaction.objectStore("outbox").createIndex("device", "deviceId");
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new Error("ほかの O.R.V.I.S. の画面を閉じてください。"));
});

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(names, mode, change) {
  const db = await open();
  try {
    const tx = db.transaction(names, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("端末に保存できませんでした。"));
    });
    try {
      const result = await change(tx);
      await done;
      return result;
    } catch (error) {
      try { tx.abort(); } catch {}
      await done.catch(() => {});
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function readPairingEndpoint() {
  return transaction(["state"], "readonly", async tx => {
    const store = tx.objectStore("state");
    const identity = await requestValue(store.get("identity"));
    const pending = await requestValue(store.get("pairing"));
    return { registered: identity?.endpoint, pending: pending?.endpoint };
  });
}

async function preparePairing(relay, code) {
  const { endpoint } = relay;
  const registered = await getIdentity();
  let prepared = null;
  if (code) {
    const keys = await makePhoneKeys();
    const deviceId = crypto.randomUUID().replaceAll("-", "");
    prepared = { endpoint, claim: await makeRelayPairing(code, deviceId, keys), privateKey: keys.privateKey };
  }
  if (registered) {
    if (!prepared) throw new Error("この端末は登録済みです。");
    if (registered.ticket.expires_at > secondsNow()) {
      if (registered.endpoint !== endpoint) throw new Error("登録済みの中継先が異なります。");
      const session = await sessionFor(relay);
      const status = await relay.deviceStatus(registered.deviceId, session);
      if (status?.state !== "inactive") throw new Error("この端末は登録済みです。");
    }
  }
  return transaction(["state"], "readwrite", async tx => {
    const store = tx.objectStore("state");
    const active = await requestValue(store.get("identity"));
    if (active?.deviceId !== registered?.deviceId) throw new Error("別の画面で端末登録が変わりました。");
    const pending = await requestValue(store.get("pairing"));
    if (pending) {
      if (pending.endpoint !== endpoint || (prepared && prepared.claim.code_hash !== pending.claim.code_hash)) {
        throw new Error("先に送った端末登録の結果を確認してください。");
      }
      return pending;
    }
    if (!prepared) throw new Error("PCの登録番号を入力してください。");
    if (active) {
      await requestValue(store.delete("identity"));
      await requestValue(store.delete("relay-session:" + (active.endpoint ?? endpoint)));
      await requestValue(store.delete("last_receipt"));
      await requestValue(store.delete("last_stop_receipt"));
      await requestValue(store.delete("pc_snapshot"));
      prepared.replacing = true;
    }
    await requestValue(store.put(prepared, "pairing"));
    return prepared;
  });
}

async function sessionFor(relay, allowOpen = false) {
  const key = "relay-session:" + relay.endpoint;
  const obtain = async () => {
    const session = await transaction(["state"], "readonly", tx => requestValue(tx.objectStore("state").get(key)));
    if (session?.expires > secondsNow() + 60) return session;
    if (!session && !allowOpen) throw new Error("中継の入場券を確認できません。");
    const renewed = session ? await relay.refreshSession(session.refresh) : await relay.openSession();
    if (renewed?.state !== "session" || typeof renewed.access_token !== "string" || !renewed.access_token
        || typeof renewed.refresh_token !== "string" || !renewed.refresh_token
        || !Number.isSafeInteger(renewed.expires_in) || renewed.expires_in < 60) {
      throw new Error("中継の入場券を取得できません。");
    }
    return transaction(["state"], "readwrite", async tx => {
      const store = tx.objectStore("state");
      const current = await requestValue(store.get(key));
      if (current?.refresh !== session?.refresh) return current;
      const next = { token: renewed.access_token, refresh: renewed.refresh_token, expires: secondsNow() + renewed.expires_in };
      await requestValue(store.put(next, key));
      return next;
    });
  };
  return globalThis.navigator?.locks ? navigator.locks.request(key, obtain) : obtain();
}

export async function pairPhone(relay, code) {
  const pending = await preparePairing(relay, code);
  const { claim, privateKey } = pending;
  const session = await sessionFor(relay, true);
  let ticket = await relay.pairingReceipt(claim, session);
  if (ticket?.state === "absent") ticket = await relay.pair(claim, session);
  const terminal = ["paired", "rejected"].includes(ticket?.state);
  if (!terminal) return { state: "pending" };
  if (ticket.device_id !== claim.device_id || (ticket.state === "paired" && (!Array.isArray(ticket.scopes)
      || !ticket.scopes.length || !ticket.scopes.every(scope => ["view", "submit", "stop", "approve"].includes(scope))
      || !Number.isSafeInteger(ticket.expires_at) || ticket.expires_at <= secondsNow()
      || ticket.token !== session.token))) {
    throw new Error("中継からの端末登録の返事を確認できません。");
  }
  return transaction(["state"], "readwrite", async tx => {
    const store = tx.objectStore("state");
    const active = await requestValue(store.get("identity"));
    if (active?.deviceId === claim.device_id) return { state: "paired", replaced: Boolean(pending.replacing) };
    const current = await requestValue(store.get("pairing"));
    if (active || current?.claim?.device_id !== claim.device_id) {
      throw new Error("別の画面で端末登録が変わりました。");
    }
    if (ticket.state === "paired") {
      const { scopes, expires_at } = ticket;
      const identity = { deviceId: claim.device_id, privateKey, ticket: { scopes, expires_at }, counter: 0, endpoint: pending.endpoint };
      await requestValue(store.put(identity, "identity"));
    }
    await requestValue(store.delete("pairing"));
    return { state: ticket.state, replaced: Boolean(pending.replacing) };
  });
}

function getIdentity() {
  return transaction(["state"], "readonly", tx => requestValue(tx.objectStore("state").get("identity")));
}

export function saveDraft(text) {
  if (typeof text !== "string") throw new TypeError("下書きは文字で保存します。");
  return transaction(["state"], "readwrite", tx => requestValue(tx.objectStore("state").put(text, "draft")));
}

export function readDraft() {
  return transaction(["state"], "readonly", tx => requestValue(tx.objectStore("state").get("draft")));
}

export function readLastStopReceipt() {
  return transaction(["state"], "readonly", tx => requestValue(tx.objectStore("state").get("last_stop_receipt")));
}

export async function queueDraft(text, permissions) {
  const body = cloudBody(text, permissions);
  if (!body) {
    await saveDraft(text);
    return { state: "local_draft" };
  }
  return queueCommand("submit", body, "", 0);
}

export async function queueTargetAction(action, target, attempt, decision, ai) {
  if (!["stop", "approve"].includes(action) || !/^[A-Za-z0-9._-]{1,120}$/.test(target)
      || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("対象の作業と試行を確認してください。");
  }
  if (action === "stop") return queueCommand(action, {}, target, attempt);
  const kind = /^own-([1-9][0-9]{0,15})$/.exec(target);
  if (!kind || !Number.isSafeInteger(Number(kind[1]))
      || (decision === "allow_once" ? !phoneAis.includes(ai) : decision !== "deny" || ai !== undefined)) {
    throw new Error("この依頼の確認内容が変わりました。最新の状況を確かめてください。");
  }
  return queueCommand(action, decision === "allow_once" ? { decision, ai } : { decision }, target, attempt);
}

async function queueCommand(action, body, target, attempt) {
  return transaction(["state", "outbox"], "readwrite", async tx => {
    const state = tx.objectStore("state");
    const identity = await requestValue(state.get("identity"));
    if (!identity || !identity.ticket.scopes.includes(action)) throw new Error("この端末に操作の権限がありません。");
    const now = Math.floor(Date.now() / 1000);
    if (identity.ticket.expires_at <= now) throw new Error("端末登録の期限が切れています。");
    const outbox = tx.objectStore("outbox");
    if (action === "stop" || action === "approve") {
      const pending = (await requestValue(outbox.index("device").getAll(identity.deviceId))).find(item =>
        (action === "approve" || item.state !== "pc_rejected")
        && item.action === action && item.target === target && item.attempt === attempt);
      if (pending) return { id: pending.id, state: pending.state };
    }
    if (action === "approve") {
      const cached = await requestValue(state.get("pc_snapshot"));
      const offer = cached?.job_statuses?.find(job => job.counter === Number(target.slice(4)))?.approval;
      const checked = Date.parse(cached?.job_checked_at);
      if (!offer || !Number.isFinite(checked) || Math.abs(Date.now() - checked) > 60000 || offer.attempt !== attempt
          || (body.decision === "allow_once" && !offer.ais.includes(body.ai))) {
        throw new Error("この依頼の最新の確認内容をPCから読み直してください。");
      }
    }
    const id = await requestValue(outbox.add({
      deviceId: identity.deviceId, action, body, target, attempt, envelope: null,
      state: "local_queue", confirmedAt: now,
    }));
    return { id, state: "local_queue" };
  });
}

async function firstPending() {
  return transaction(["state", "outbox"], "readonly", async tx => {
    const identity = await requestValue(tx.objectStore("state").get("identity"));
    if (!identity) return { identity };
    const request = tx.objectStore("outbox").index("device").openCursor(identity.deviceId);
    let cursor = await requestValue(request);
    while (cursor?.value.state === "pc_rejected") {
      cursor.continue();
      cursor = await requestValue(request);
    }
    return { identity, item: cursor?.value };
  });
}

const secondsNow = () => Math.floor(Date.now() / 1000);

const snapshotCounts = ["queued", "running", "waiting_owner", "finished"];
const aiCountFields = ["queued", "running", "waiting_owner"];
const phoneAis = ["claude", "codex", "antigravity", "grok", "muse"];
const phoneJobStates = ["queued", "submitting", "accepted", "running", "waiting_owner", "stop_requested",
  "stopped", "done", "failed", "unknown", "held"];

function canView(identity) {
  return identity?.ticket?.expires_at > secondsNow() && identity.ticket.scopes.includes("view");
}

function allowedAis(ais) {
  return Array.isArray(ais) && ais.length >= 1 && ais.length <= 3 && new Set(ais).size === ais.length
    && ais.every(ai => phoneAis.includes(ai));
}

export async function readCachedSnapshot() {
  return transaction(["state"], "readonly", async tx => {
    const store = tx.objectStore("state");
    const identity = await requestValue(store.get("identity"));
    return canView(identity) ? requestValue(store.get("pc_snapshot")) : undefined;
  });
}

export async function syncSnapshot(relay) {
  const identity = await getIdentity();
  if (!canView(identity) || identity.endpoint !== relay.endpoint) return { state: "forbidden" };
  const session = await sessionFor(relay);
  const reply = await relay.readSnapshot(session);
  if (reply?.state === "forbidden") {
    return transaction(["state"], "readwrite", async tx => {
      const store = tx.objectStore("state");
      const current = await requestValue(store.get("identity"));
      if (current?.deviceId !== identity.deviceId) return { state: "changed" };
      await requestValue(store.delete("pc_snapshot"));
      return reply;
    });
  }
  if (reply?.state === "absent") return reply;
  if (reply?.state !== "snapshot" || typeof reply.checked_at !== "string" || !Number.isFinite(Date.parse(reply.checked_at))
      || !snapshotCounts.every(key => Number.isSafeInteger(reply[key]) && reply[key] >= 0)) {
    throw new Error("PCの状況を確認できません。");
  }
  const next = Object.fromEntries(["checked_at", ...snapshotCounts].map(key => [key, reply[key]]));
  if (reply.ai_counts && typeof reply.ai_counts === "object") {
    next.ai_counts = {};
    for (const ai of phoneAis) {
      const counts = reply.ai_counts[ai];
      if (counts && aiCountFields.every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0)) {
        next.ai_counts[ai] = Object.fromEntries(aiCountFields.map(key => [key, counts[key]]));
      }
    }
  }
  if (reply.job_statuses !== undefined) {
    if (typeof reply.job_checked_at !== "string" || !Number.isFinite(Date.parse(reply.job_checked_at))
        || !Array.isArray(reply.job_statuses) || reply.job_statuses.length > 10
        || reply.job_statuses.some(job => !Number.isSafeInteger(job?.counter) || job.counter < 1
          || !phoneJobStates.includes(job.state))) {
      throw new Error("この端末の依頼の状況を確認できません。");
    }
    next.job_checked_at = reply.job_checked_at;
    next.job_statuses = reply.job_statuses.map(({ counter, state, can_stop, ais, approval }) => {
      const job = { counter, state };
      if (can_stop === true && identity.ticket.scopes.includes("stop")) job.can_stop = true;
      if (allowedAis(ais)) job.ais = ais;
      if (state === "waiting_owner" && ais === undefined && can_stop === undefined
          && identity.ticket.scopes.includes("approve") && approval && Object.keys(approval).length === 2
          && allowedAis(approval.ais) && Number.isSafeInteger(approval.attempt) && approval.attempt >= 1) {
        job.approval = { attempt: approval.attempt, ais: approval.ais };
      }
      return job;
    });
  }
  return transaction(["state"], "readwrite", async tx => {
    const store = tx.objectStore("state");
    const current = await requestValue(store.get("identity"));
    if (current?.deviceId !== identity.deviceId) return { state: "changed" };
    const previous = await requestValue(store.get("pc_snapshot"));
    const latest = previous && Date.parse(previous.checked_at) >= Date.parse(next.checked_at) ? { ...previous } : next;
    const jobs = [previous, next].filter(value => value?.job_checked_at)
      .sort((a, b) => Date.parse(b.job_checked_at) - Date.parse(a.job_checked_at))[0];
    if (jobs) {
      latest.job_checked_at = jobs.job_checked_at;
      latest.job_statuses = jobs.job_statuses;
    }
    await requestValue(store.put(latest, "pc_snapshot"));
    return { state: "snapshot", value: latest };
  });
}

function signItem(item, identity, counter, now) {
  return signCommand({
    deviceId: identity.deviceId, counter, expiresAt: Math.min(now + 300, identity.ticket.expires_at),
    action: item.action, body: item.body, target: item.target, attempt: item.attempt,
  }, identity.privateKey);
}

async function freezeEnvelope(item, identity, now) {
  if (item.envelope) return item.envelope;
  const signedAt = item.action === "submit" ? now : Math.min(now, item.confirmedAt ?? 0);
  const envelope = await signItem(item, identity, identity.counter + 1, signedAt);
  return transaction(["state", "outbox"], "readwrite", async tx => {
    const latest = await requestValue(tx.objectStore("state").get("identity"));
    const table = tx.objectStore("outbox");
    const saved = await requestValue(table.get(item.id));
    if (!saved || !latest || latest.deviceId !== identity.deviceId || latest.counter !== identity.counter) {
      return null;
    }
    if (saved.envelope) return saved.envelope;
    saved.envelope = envelope;
    await requestValue(table.put(saved));
    return envelope;
  });
}

async function freezeReplacement(item, identity, previous, now, replaceCached) {
  if (item.replacement && !replaceCached) return item.replacement;
  const next = await signItem(item, identity, previous.counter, now);
  return transaction(["outbox"], "readwrite", async tx => {
    const table = tx.objectStore("outbox");
    const saved = await requestValue(table.get(item.id));
    if (saved?.envelope?.signature !== previous.signature) return null;
    if (saved.replacement && saved.replacement.signature !== replaceCached) return saved.replacement;
    saved.replacement = next;
    await requestValue(table.put(saved));
    return next;
  });
}

function settledRejection(receipt, counter) {
  return receipt?.state === "rejected" && receipt.settled === true && receipt.counter === counter;
}

async function saveReceipt(item, envelope, receipt, replacement = null) {
  return transaction(["state", "outbox"], "readwrite", async tx => {
    const table = tx.objectStore("outbox");
    const saved = await requestValue(table.get(item.id));
    if (!saved || saved.envelope?.signature !== envelope.signature) return;
    const rejected = settledRejection(receipt, envelope.counter);
    if (receipt.state === "pc_received" || rejected) {
      const state = tx.objectStore("state");
      const identity = await requestValue(state.get("identity"));
      if (identity?.deviceId !== envelope.device_id || identity.counter !== envelope.counter - 1) return;
      identity.counter = envelope.counter;
      await requestValue(state.put(identity, "identity"));
      await requestValue(state.put(receipt, "last_receipt"));
      if (item.action === "approve") {
        const cached = await requestValue(state.get("pc_snapshot"));
        const confirmed = cached?.job_statuses?.find(job => job.counter === Number(item.target.slice(4)));
        if (confirmed?.approval?.attempt === item.attempt) {
          delete confirmed.approval;
          await requestValue(state.put(cached, "pc_snapshot"));
        }
      }
      if (item.action === "stop") {
        await requestValue(state.put({ state: receipt.state, action: item.action, target: item.target }, "last_stop_receipt"));
      }
      if (rejected) {
        saved.state = "pc_rejected";
        await requestValue(table.put(saved));
      } else {
        await requestValue(table.delete(item.id));
      }
    } else {
      if (replacement) {
        if (saved.replacement?.signature !== replacement.signature) return;
        saved.envelope = replacement;
        delete saved.replacement;
      }
      saved.state = receipt.state;
      await requestValue(table.put(saved));
    }
  });
}

async function renewExpired(relay, item, identity, ticket, previous, now, existing, confirmTargetAction) {
  if (!relay.replaceExpired || (item.action !== "submit" && !confirmTargetAction && !item.replacement)) {
    return { state: "expired" };
  }
  if (item.replacement && existing?.counter === previous.counter && existing.state === "cloud_saved"
      && existing.signature === item.replacement.signature) {
    await saveReceipt(item, previous, existing, item.replacement);
    return existing;
  }
  let replaceCached = null;
  if (item.replacement?.expires_at <= now) {
    const previousIsCurrent = existing?.counter === previous.counter &&
      (existing.state === "absent" || (existing.state === "cloud_saved" && existing.signature === previous.signature));
    if (!previousIsCurrent) return { state: "waiting" };
    replaceCached = item.replacement.signature;
  }
  const next = await freezeReplacement(item, identity, previous, now, replaceCached);
  if (!next) return { state: "waiting" };
  if (next.expires_at <= now) return { state: "expired" };
  const result = await relay.replaceExpired(ticket, previous.signature, next);
  if (result?.counter !== previous.counter) return { state: "waiting" };
  if (result.state === "pc_received" || settledRejection(result, previous.counter)) {
    await saveReceipt(item, previous, result);
    return result;
  }
  if (result.state !== "cloud_saved" || result.signature !== next.signature) return { state: "waiting" };
  await saveReceipt(item, previous, result, next);
  return result;
}

export async function syncNext(relay, { now = secondsNow, confirmTargetAction = false } = {}) {
  const { identity, item } = await firstPending();
  if (!identity || !item || item.deviceId !== identity.deviceId) return { state: "idle" };
  const result = await syncPending(relay, identity, item, now, confirmTargetAction);
  return { ...result, action: item.action, target: item.target, outboxId: item.id };
}

async function syncPending(relay, identity, item, now, confirmTargetAction) {
  let checkedAt = now();
  if (identity.ticket.expires_at <= checkedAt) return { state: "expired" };
  const envelope = await freezeEnvelope(item, identity, checkedAt);
  if (!envelope) return { state: "idle" };
  try {
    if (identity.endpoint && relay.endpoint && identity.endpoint !== relay.endpoint) return { state: "offline" };
    const ticket = identity.endpoint && relay.endpoint ? await sessionFor(relay) : identity.ticket;
    // Consult the durable receipt before every retry, including after a lost response.
    const existing = await relay.receipt(ticket, envelope.counter);
    if ((existing?.state === "pc_received" && existing.counter === envelope.counter) || settledRejection(existing, envelope.counter)) {
      await saveReceipt(item, envelope, existing);
      return existing;
    }
    if (existing?.state === "rejected" && existing.counter === envelope.counter) return { state: "rejected" };
    checkedAt = now();
    if (envelope.expires_at <= checkedAt) {
      if (identity.ticket.expires_at <= checkedAt) return { state: "expired" };
      if (item.action !== "submit" && relay.expire) {
        // Preserve the original signature so the PC can settle this counter without running the action.
        if (existing?.state === "absent") {
          const expired = await relay.expire(ticket, envelope);
          if (settledRejection(expired, envelope.counter) || expired?.state === "pc_received") {
            if (expired.counter !== envelope.counter) return { state: "waiting" };
            await saveReceipt(item, envelope, expired);
            return expired;
          }
        }
        return { state: "waiting" };
      }
      return await renewExpired(relay, item, identity, ticket, envelope, checkedAt, existing, confirmTargetAction);
    }
    if (item.state === "cloud_saved" || existing?.state === "cloud_saved") return { state: "cloud_saved" };
    const result = await relay.publish(ticket, envelope);
    if (settledRejection(result, envelope.counter)) {
      await saveReceipt(item, envelope, result);
      return result;
    }
    if (result?.state === "rejected" && result.counter === envelope.counter) return { state: "rejected" };
    if (!["cloud_saved", "pc_received"].includes(result?.state) || result.counter !== envelope.counter) {
      return { state: "waiting" };
    }
    await saveReceipt(item, envelope, result);
    return result;
  } catch {
    return { state: "offline" };
  }
}
