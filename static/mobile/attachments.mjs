const MAX_FILES = 100;
const MAX_BYTES = 10 * 1024 * 1024;
const GROK_BYTES = 12000;
const CODEX_TEXT_BYTES = 24000;
const DESTINATIONS = new Set(["claude", "codex", "grok"]);
const CODEX_IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
// Keep this suffix list aligned with app/orvis/attachments.py, which validates the contents again on Windows.
const CODEX_TEXT = new Set((".txt .md .csv .tsv .json .jsonl .xml .yaml .yml .toml .ini .log .rtf "
  + ".html .css .js .mjs .ts .tsx .jsx .py .sql .java .go .rs .c .h .cpp .cs .rb .sh .ps1").split(" "));
const CODEX_HELP = "CodexにはPNG・JPEG・GIF・WebP画像と、合計24 KBまでのUTF-8文書やコードを添付できます。";

function isUtf8Text(bytes) {
  try {
    return !new TextDecoder("utf-8", {fatal: true}).decode(bytes).includes("\0");
  } catch {
    return false;
  }
}

export function addPhoneFiles(current, files, directory = false) {
  const added = Array.from(files, file => {
    if (directory && !file.webkitRelativePath?.includes("/")) {
      throw new Error("フォルダを読み取れません。このフォルダ内のファイルを複数選んでください。");
    }
    const path = directory ? file.webkitRelativePath : file.name;
    if (!path || path.length > 180
        || path.split("/").some(part => !part || part.startsWith(".") || part !== part.trim()
          || /[<>:"\\|?*\x00-\x1f\x7f]/.test(part))) {
      throw new Error("添付できないファイル名があります。ファイルの選択を確認してください。");
    }
    return { path, file };
  });
  const entries = [...current, ...added];
  if (entries.length > MAX_FILES || entries.reduce((bytes, entry) => bytes + entry.file.size, 0) > MAX_BYTES) {
    throw new Error("添付は合わせて10 MB・100件までです。");
  }
  const names = entries.map(entry => entry.path.normalize("NFKC").toLowerCase());
  if (names.some((name, index) => names.slice(0, index).some(other =>
    name === other || name.startsWith(other + "/") || other.startsWith(name + "/")))) {
    throw new Error("添付に同じ名前か、ファイルとフォルダの重なりがあります。");
  }
  return entries;
}

export async function encodePhoneAttachments(entries, destination) {
  if (!entries.length) return [];
  if (destination === "antigravity") throw new Error("iPhoneからのAntigravityへの送信は安全確認中です。");
  if (!DESTINATIONS.has(destination)) throw new Error("添付を渡すAIを選んでください。");
  const publicText = destination === "grok";
  if (publicText && entries.reduce((size, entry) => size + entry.file.size, 0) > GROK_BYTES) {
    throw new Error("Grokに渡せる公開済みテキストは、合わせて12 KBまでです。");
  }
  const result = [];
  let codexTextRemaining = CODEX_TEXT_BYTES;
  for (const {path, file} of entries) {
    const suffix = /\.[^./]+$/.exec(path.toLowerCase())?.[0] ?? "";
    const codexImage = destination === "codex" && CODEX_IMAGES.has(suffix);
    const codexText = destination === "codex" && (!suffix || CODEX_TEXT.has(suffix));
    if (destination === "codex" && !codexImage && !codexText) throw new Error(CODEX_HELP);
    if (codexText) {
      codexTextRemaining -= file.size;
      if (codexTextRemaining < 0) throw new Error(CODEX_HELP);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (codexText && !isUtf8Text(bytes)) throw new Error(CODEX_HELP);
    if (publicText && (file.type.startsWith("image/") || !isUtf8Text(bytes))) {
      throw new Error("Grokに添付できるのは、公開済みのUTF-8テキストです。");
    }
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    result.push({kind: "file", path, content: btoa(binary)});
  }
  return result;
}

export function setupPhoneAttachments(form) {
  const get = id => form.querySelector("#" + id);
  const panel = get("attachments");
  const summary = get("attachments-title");
  const help = get("attachments-help");
  const choices = get("attachment-choices");
  const list = get("attachment-list");
  const target = get("attachment-destination");
  const targetField = get("attachment-destination-field");
  const publicOnly = get("attachment-public-only");
  const publicField = get("attachment-public-field");
  const consent = get("consent");
  const consentCopy = get("consent-copy");
  const privateMode = get("private");
  const folder = get("attachment-folder");
  let available = false;
  let busy = false;
  let entries = [];

  function render() {
    choices.hidden = !available;
    let helpText = "添付には、Windowsで表示した添付対応の登録用QRが必要です。";
    if (available) {
      helpText = "フォルダが選べない場合は、中のファイルを複数選んでください。";
      if (target.value === "codex" && !privateMode.checked) helpText += ` ${CODEX_HELP}`;
    }
    help.textContent = helpText;
    summary.textContent = entries.length ? "添付 " + entries.length + "件" : "添付";
    for (const button of choices.querySelectorAll("button")) button.disabled = busy;
    list.replaceChildren();
    for (const [index, entry] of entries.entries()) {
      const row = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = entry.path;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "外す";
      remove.setAttribute("aria-label", entry.path + " を外す");
      remove.disabled = busy;
      remove.onclick = () => {
        entries = entries.filter((_, i) => i !== index);
        changed();
      };
      row.append(name, remove);
      list.append(row);
    }
    list.hidden = !entries.length;
    targetField.hidden = !entries.length;
    target.required = !!entries.length && !privateMode.checked;
    target.disabled = busy;
    publicField.hidden = !entries.length || target.value !== "grok" || privateMode.checked;
    publicOnly.required = !publicField.hidden && !busy;
    publicOnly.disabled = busy;
    consentCopy.textContent = !entries.length || privateMode.checked ? "この本文を中継に送ることを許可する"
      : target.value ? target.selectedOptions[0].textContent + " に依頼と添付を渡すことを許可する"
      : "宛先を選び、依頼と添付の送信を許可する";
  }

  function changed() {
    consent.checked = false;
    publicOnly.checked = false;
    get("attachment-status").textContent = "";
    render();
  }
  function pick(event, directory = false) {
    const input = event.currentTarget;
    try {
      if (!available || busy || !input.files.length) return;
      entries = addPhoneFiles(entries, input.files, directory);
      panel.open = true;
      changed();
    } catch (error) {
      get("attachment-status").textContent = error.message;
    } finally {
      input.value = "";
    }
  }
  for (const [action, inputId] of [
    ["photos", "attachment-photos"], ["files", "attachment-files"], ["folder", "attachment-folder"],
  ]) {
    const input = get(inputId);
    get("choose-" + action).onclick = () => input.click();
    input.onchange = event => pick(event, input === folder);
  }
  get("choose-folder").hidden = !("webkitdirectory" in folder);
  target.onchange = changed;
  privateMode.addEventListener("change", () => { if (entries.length) changed(); });
  render();
  return {
    setAvailable(value) { available = value === true; render(); },
    setBusy(value) { busy = value; render(); },
    get hasFiles() { return !!entries.length; },
    async requestOptions() {
      if (!entries.length || privateMode.checked) return {};
      if (!available) throw new Error("この端末では添付を送信できません。");
      if (!consent.checked) throw new Error("渡すAIと添付を確認して、送信を許可してください。");
      const attachmentDestination = target.value;
      const attachmentPublicOnly = attachmentDestination === "grok" && publicOnly.checked;
      if (attachmentDestination === "grok" && !attachmentPublicOnly) {
        throw new Error("Grokに渡す添付が公開済みか確認してください。");
      }
      return {
        attachments: await encodePhoneAttachments(entries, attachmentDestination),
        attachmentDestination,
        attachmentPublicOnly,
      };
    },
    clear() { entries = []; target.value = ""; panel.open = false; changed(); },
  };
}
