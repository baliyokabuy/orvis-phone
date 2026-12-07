const groups = {
  attention: new Set(["waiting_owner", "unknown", "failed", "stop_requested", "stopped"]),
  running: new Set(["queued", "submitting", "accepted", "running"]),
  done: new Set(["done"]),
};
const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), character => character.charCodeAt(0));

export function isPhoneReportKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export async function importPhoneReportKey(value) {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle || !isPhoneReportKey(value)) {
    throw new Error("報告用の登録鍵を読み取れませんでした。");
  }
  const bytes = decode(value);
  try {
    return await crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

export async function openPhoneReport(key, device, packet, now) {
  if (packet?.state !== "snapshot" || !Number.isSafeInteger(packet.version)
      || packet.version < now - 180 || packet.version > now + 60
      || typeof packet.ciphertext !== "string" || packet.ciphertext.length < 39 || packet.ciphertext.length > 4194342
      || !/^[A-Za-z0-9_-]+$/.test(packet.ciphertext) || !/^[a-f0-9]{32}$/.test(device)) return null;
  const sealed = decode(packet.ciphertext);
  const additionalData = new TextEncoder().encode(`ORVIS-REPORT/1:${device}:${packet.version}`);
  const plain = await crypto.subtle.decrypt({ name:"AES-GCM", iv:sealed.subarray(0, 12), additionalData }, key, sealed.subarray(12));
  const report = JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(plain));
  for (const [group, states] of Object.entries(groups)) {
    const rows = report?.[group];
    if (!Array.isArray(rows) || report.counts?.[group] !== rows.length || rows.some(row =>
      !states.has(row?.state) || typeof row.title !== "string" || typeof row.ai !== "string"
      || typeof row.point !== "string")) return null;
  }
  return report;
}
