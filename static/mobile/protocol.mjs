import { isReviewKey } from "./review.mjs";
import { isPhoneReportKey } from "./phone-report.mjs";

const text = new TextEncoder();
const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const signatureAlgorithm = { name: "ECDSA", hash: "SHA-256" };
export const PHONE_PAGE = "https://baliyokabuy.github.io/orvis-phone/static/mobile/index.html";
export const PHONE_RELAY = "https://vnvccxknjkucttzmsfrm.supabase.co/functions/v1/orvis";
const privateShape = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{25,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:https?:\/\/|[a-z]:[\\/])|(?<![A-Za-z0-9_-])pass(?:word)?\s*[:=：]\s*\S|CORE\.md|AGENTS\.md|Vault[/\\]|O\.R\.V\.I\.S\.-[a-z0-9-]+/i;

export function phoneRelayEndpoint(address) {
  if (address !== PHONE_RELAY && address !== PHONE_RELAY + "/") {
    throw new Error("登録用の中継アドレスを確認してください。");
  }
  return PHONE_RELAY;
}

export function readPhonePairingFragment(fragment) {
  if (!fragment || fragment === "#") return null;
  const entries = new URLSearchParams(fragment.startsWith("#") ? fragment.slice(1) : fragment);
  const code = entries.get("pair");
  if (!/^[A-Za-z0-9_-]{32}$/.test(code ?? "") || entries.getAll("pair").length !== 1
      || entries.getAll("relay").length !== 1 || entries.getAll("attachment_key").length > 1
      || entries.getAll("review_key").length > 1 || entries.getAll("report_key").length > 1
      || [...entries.keys()].some(key => !["pair", "relay", "attachment_key", "review_key", "report_key"].includes(key))) {
    throw new Error("登録用QRをWindowsで表示し直してください。");
  }
  phoneRelayEndpoint(entries.get("relay"));
  readPhoneAttachmentKey(fragment);
  readPhoneReviewKey(fragment);
  readPhoneReportKey(fragment);
  return code;
}

export function readPhoneAttachmentKey(fragment) {
  const key = new URLSearchParams(fragment?.replace(/^#/, "") ?? "").get("attachment_key");
  if (key !== null && !/^[A-Za-z0-9_-]{392}$/.test(key)) throw new Error("Windowsで添付用のQRを表示し直してください。");
  return key;
}

export function readPhoneReviewKey(fragment) {
  const key = new URLSearchParams(fragment?.replace(/^#/, "") ?? "").get("review_key");
  if (key !== null && !isReviewKey(key)) {
    throw new Error("Windowsで確認用のQRを表示し直してください。");
  }
  return key;
}

export function readPhoneReportKey(fragment) {
  const key = new URLSearchParams(fragment?.replace(/^#/, "") ?? "").get("report_key");
  if (key !== null && !isPhoneReportKey(key)) throw new Error("Windowsで報告用のQRを表示し直してください。");
  return key;
}

export async function sealAttachment(deviceId, identityKey, payload) {
  if (!/^[a-f0-9]{32}$/.test(deviceId) || !/^[A-Za-z0-9_-]{392}$/.test(identityKey ?? "")) {
    throw new Error("添付用の端末登録を確認してください。");
  }
  const bundle = crypto.randomUUID().replaceAll("-", "");
  const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey("spki", decode(identityKey), {name:"RSA-OAEP",hash:"SHA-256"}, false, ["encrypt"]);
  if (publicKey.algorithm.modulusLength !== 2048) throw new Error("添付用の登録鍵を読み取れませんでした。");
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = text.encode(JSON.stringify(payload));
  const max = 15 * 1024 * 1024;
  if (bytes.byteLength + 285 > max) throw new Error("添付をまとめたサイズが大きすぎます。");
  let symmetric, wrapped;
  try {
    symmetric = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    wrapped = new Uint8Array(await crypto.subtle.encrypt({name:"RSA-OAEP"}, publicKey, rawKey));
  } finally { rawKey.fill(0); }
  const aad = text.encode("ORVIS-ATTACH/1:" + deviceId + ":" + bundle);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad}, symmetric, bytes));
  const sealed = new Uint8Array(269 + encrypted.length);
  sealed[0] = 1;
  sealed.set(wrapped, 1);
  sealed.set(iv, 257);
  sealed.set(encrypted, 269);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", sealed)), b => b.toString(16).padStart(2,"0")).join("");
  return { sealed, reference:{ id:bundle, sha256:digest, bytes:sealed.length } };
}

function base64url(bytes) {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function makePhoneKeys() {
  return crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
}

async function sign(privateKey, parts) {
  return base64url(await crypto.subtle.sign(signatureAlgorithm, privateKey, text.encode(parts.join("\n"))));
}

export async function makePairing(code, deviceId, keys) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(code) || !/^[a-f0-9]{32}$/.test(deviceId)) {
    throw new Error("登録番号を確認してください。");
  }
  const publicKey = base64url(await crypto.subtle.exportKey("raw", keys.publicKey));
  const proof = await sign(keys.privateKey, ["ORVIS-PAIR/1", code, deviceId, publicKey]);
  return { code, device_id: deviceId, public_key: publicKey, proof };
}

export async function makeRelayPairing(code, deviceId, keys) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(code) || !/^[a-f0-9]{32}$/.test(deviceId)) {
    throw new Error("登録番号を確認してください。");
  }
  const lookup = await crypto.subtle.digest("SHA-256", text.encode(code));
  const codeHash = Array.from(new Uint8Array(lookup), byte => byte.toString(16).padStart(2, "0")).join("");
  const secret = await crypto.subtle.digest("SHA-256", text.encode("ORVIS-PAIR-KEY/2\n" + code));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const publicKey = base64url(await crypto.subtle.exportKey("raw", keys.publicKey));
  const parts = ["ORVIS-PAIR/2", codeHash, deviceId, publicKey];
  const codeProof = base64url(await crypto.subtle.sign("HMAC", key, text.encode(parts.join("\n"))));
  const proof = await sign(keys.privateKey, parts);
  return { code_hash: codeHash, code_proof: codeProof, device_id: deviceId, public_key: publicKey, proof };
}

export async function signCommand(fields, privateKey) {
  const { deviceId, counter, expiresAt, action, target = "", attempt = 0, body } = fields;
  const payload = base64url(text.encode(JSON.stringify(body)));
  const signature = await sign(privateKey, [
    "ORVIS-PHONE/1", deviceId, counter, expiresAt, action, target, attempt, payload,
  ]);
  return { device_id: deviceId, counter, expires_at: expiresAt, action, target, attempt, payload, signature };
}

// Keep these checks before encoding or sending a draft. The PC rechecks it on receipt.
const extraPrivateShapes = [
  /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._-]{10,}|(?<![A-Za-z0-9_])(?:access_token|refresh_token|api_key|token|secret|password)\s*[:=]\s*[^\s&"']{6,}/i,
  /(?<!\d)0[789]0[\s\-−ー]?\d{4}[\s\-−ー]?\d{4}(?!\d)|(?<!\d)0\d{1,4}[\s\-−ー]\d{1,4}[\s\-−ー]\d{3,4}(?!\d)/,
  /(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?:[\s-]?\d{4})?(?!\d)|(?:東京都|北海道|(?:京都|大阪)府|[一-龥]{2,3}県)[^\s、。]{1,12}[市区町村]/,
  /\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|etc|var)\/|(?<![A-Za-z0-9_])(?:Data|Projects|Vault|System|Playground|\.gemini|\.claude|\.codex)[/\\]|(?<!\d)\d{2}_[^\s、。]{2,}/i,
  /02_Second_Brain|03_Core|05_User|ledger_|PLAUD|\.credentials|orvis-\d{8}-\d{6}-[0-9a-f]{4}/i,
  /家計|経費|確定申告|口座残高|口座番号|残高|年収|月収|収入|借金|ローン|カード番号|クレジットカード|マイナンバー/,
  /パスワード|暗証番号|通院|診察|処方|服薬|うつ病|鬱病|病院|クリニック|精神科|心療内科|薬を飲|投薬/,
];

export function cloudBody(draft, { consent, privateOnPc }) {
  if (consent !== true || privateOnPc === true || typeof draft !== "string"
      || !draft.trim() || draft.length > 20000) {
    return null;
  }
  const normalized = draft.normalize("NFKC");
  if (privateShape.test(normalized) || extraPrivateShapes.some(pattern => pattern.test(normalized))) return null;
  return { text: draft, cloud_consent: true };
}
