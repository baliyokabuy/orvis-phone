const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxReviewBytes = 32768;
export const maxAnswerLength = 1200;
const actionPolicy = new Map([
  ["choice", ["answer", "decline"]],
  ["question", ["answer", "decline"]],
  ["command", ["decline"]],
  ["file_change", ["decline"]],
  ["tool", ["decline"]],
]);

function encodeBytes(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBytes(value) {
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
  if (encodeBytes(bytes) !== value) throw new Error("暗号化された内容を確認できません。");
  return bytes;
}

export function isReviewCiphertext(value) {
  return typeof value === "string" && value.length >= 39
    && value.length <= 43728 && /^[A-Za-z0-9_-]+$/.test(value);
}

export function isReviewKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export async function importReviewKey(value) {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle || !isReviewKey(value)) {
    throw new Error("安全な画面でWindowsの登録用QRを読み直してください。");
  }
  const raw = decodeBytes(value);
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}

function reviewContext(deviceId, counter, attempt, direction, iv) {
  if (!/^[a-f0-9]{32}$/.test(deviceId) || !Number.isSafeInteger(counter) || counter < 1
      || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("確認を頼まれた依頼を特定できません。");
  }
  return { name: "AES-GCM", iv, additionalData: encoder.encode(
    `ORVIS-REVIEW/1:${deviceId}:${counter}:${attempt}:${direction}`) };
}

function isText(value, max, allowEmpty = false) {
  return typeof value === "string" && (allowEmpty || value.trim().length > 0)
    && Array.from(value).length <= max;
}

function isQuestion(value) {
  return value && typeof value.prompt === "string" && value.prompt.trim().length > 0
    && (value.allow_custom === undefined || typeof value.allow_custom === "boolean")
    && Array.isArray(value.options) && value.options.length >= 1 && value.options.length <= 5
    && value.options.every(option => option && isText(option.label, 120)
      && (option.description === undefined || isText(option.description, 350, true)));
}

function isOffer(value, now) {
  const allowed = actionPolicy.get(value?.kind);
  return Boolean(allowed && ["claude","codex","antigravity","grok","muse"].includes(value.ai)
    && typeof value.details === "string" && (value.tool_name === undefined || typeof value.tool_name === "string")
    && Number.isSafeInteger(value.expires_at) && value.expires_at > now
    && Array.isArray(value.actions) && value.actions.length > 0
    && new Set(value.actions).size === value.actions.length && value.actions.every(action => allowed.includes(action))
    && (value.kind === "choice" ? Array.isArray(value.questions)
      && value.questions.length >= 1 && value.questions.length <= 3 && value.questions.every(isQuestion)
      : value.questions === undefined));
}

export async function openReviewOffer(key, deviceId, counter, envelope, now) {
  if (!globalThis.isSecureContext || !key || !isReviewCiphertext(envelope?.ciphertext)) return null;
  try {
    const packed = decodeBytes(envelope.ciphertext);
    const parameters = reviewContext(deviceId, counter, envelope.attempt, "offer", packed.slice(0, 12));
    const bytes = await crypto.subtle.decrypt(parameters, key, packed.subarray(12));
    if (bytes.byteLength > maxReviewBytes) return null;
    const value = JSON.parse(decoder.decode(bytes));
    return isOffer(value, now) ? value : null;
  } catch {
    return null;
  }
}

function isAnswer(value) {
  return value && Object.keys(value).length === 1 && isText(value.text, maxAnswerLength);
}

export function reviewDecisionAllowed(offer, decision) {
  if (decision === "decline") return offer.actions.includes("decline");
  if (!offer.actions.includes("answer")) return false;
  if (offer.kind === "question") return isAnswer(decision);
  return offer.kind === "choice" && Array.isArray(decision) && decision.length === offer.questions.length
    && offer.questions.every((question, index) => {
      const answer = decision[index];
      return Number.isSafeInteger(answer) ? answer >= 0 && answer < question.options.length
        : question.allow_custom === true && isAnswer(answer);
    });
}

export async function sealReviewReply(key, deviceId, counter, attempt, decision) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const parameters = reviewContext(deviceId, counter, attempt, "reply", iv);
  const bytes = encoder.encode(JSON.stringify({ decision }));
  if (bytes.byteLength > maxReviewBytes) throw new Error("回答が長すぎます。");
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(parameters, key, bytes));
  const packed = new Uint8Array(iv.length + encrypted.length);
  packed.set(iv);
  packed.set(encrypted, iv.length);
  return encodeBytes(packed);
}
