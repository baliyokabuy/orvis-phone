const sections = [
  { key: "attention", title: "判断待ち・停止", reading: "確認や停止の記録" },
  { key: "running", title: "進行中", reading: "進行中の仕事" },
  { key: "done", title: "完了", reading: "完了した仕事" },
];
const attentionOrder = ["waiting_owner", "unknown", "failed", "stop_requested", "stopped"];

function element(tag, value, style) {
  const node = document.createElement(tag);
  if (style) node.className = style;
  if (value) node.textContent = value;
  return node;
}

export function createGuidedReport(dialog, { speak, prepare, quiet, statusFor, relatedJob, openJob }) {
  const rail = dialog.querySelector("[data-report-rail]");
  const panel = dialog.querySelector("[data-report-panel]");
  const title = dialog.querySelector("[data-report-title]");
  const previous = dialog.querySelector("[data-report-previous]");
  const next = dialog.querySelector("[data-report-next]");
  const toggle = dialog.querySelector("[data-report-toggle]");
  const message = dialog.querySelector("[data-report-message]");
  let stages = [];
  let rows = [];
  let active = 0;
  let playing = false;
  let completed = false;
  let timer;
  let sequence = 0;
  let upcoming;
  let preparedVoice;

  function interrupt() {
    sequence++;
    clearTimeout(timer);
    upcoming?.controller.abort();
    upcoming = null;
    preparedVoice?.controller.abort();
    preparedVoice = null;
    quiet();
  }

  function updateButtons() {
    previous.disabled = active === 0;
    next.disabled = active >= rows.length - 1;
    toggle.hidden = stages.length === 0;
    toggle.textContent = playing ? "一時停止" : completed ? "もう一度" : "報告を続ける";
  }

  function writeJob(row, list, section) {
    const job = relatedJob(row.job_id);
    const card = element("li", null, "guided-report-card");
    const header = element("div", null, "guided-report-meta");
    header.append(element("span", statusFor(row.state)), element("span", row.ai));
    card.append(header, element("h4", row.title || "無題の仕事"));
    if (row.point) card.append(element("p", row.point));
    if (section.key === "running" && job && job.activity_active !== false) {
      const details = [
        ["作業", job.activity], ["対象", job.activity_target],
        ["ツール", job.activity_tool], ["Skill", job.skill],
      ].filter(([, value]) => typeof value === "string" && value.trim());
      if (details.length) {
        const facts = element("dl", null, "guided-report-facts");
        for (const [key, value] of details) facts.append(element("dt", key), element("dd", value));
        card.append(facts);
      }
    }
    if (row.folder) card.append(element("div", row.folder, "guided-report-folder"));
    if (row.job_id && job) {
      const link = element("button", "仕事を開く", "btn");
      link.type = "button";
      link.onclick = () => { clear(); dialog.close(); openJob(row.job_id); };
      card.append(link);
    }
    list.append(card);
  }

  function reading({ section, row, position }) {
    const title = row.title || "無題の仕事";
    const detail = row.point ? `${row.point.trim().replace(/[。！？]+$/, "")}。` : "";
    const count = position === 0 ? `${section.reading}が${section.rows.length}件あります。` : "";
    return `${count}${position + 1}件目。 ${row.ai}の「${title}」は${statusFor(row.state)}です。${detail}`;
  }

  function play(entry) {
    const run = ++sequence;
    const spoken = reading(entry);
    const expectedMs = Math.max(4800, Math.min(24000, spoken.length * 160));
    const advance = () => {
      if (sequence !== run || !playing || !dialog.open) return;
      clearTimeout(timer);
      if (active + 1 < rows.length) focus(active + 1, true);
      else {
        playing = false;
        completed = true;
        updateButtons();
      }
    };
    const voiceFailed = () => {
      if (sequence !== run || !playing || !dialog.open) return;
      playing = false;
      interrupt();
      if (message) {
        message.textContent = "読み上げを確認できません。この仕事から報告を続けられます。";
        message.hidden = false;
      }
      updateButtons();
    };
    const waitForVoice = () => {
      clearTimeout(timer);
      timer = setTimeout(voiceFailed, Math.max(33000, expectedMs * 2));
    };
    waitForVoice();
    const voiced = speak(spoken, finished => {
      if (sequence !== run || !playing || !dialog.open) return;
      clearTimeout(timer);
      if (finished) timer = setTimeout(advance, 0);
      else voiceFailed();
    }, finalPart => {
      if (sequence !== run || !playing || !dialog.open) return;
      waitForVoice();
      const next = rows[active + 1];
      if (prepare && finalPart && next && !upcoming) {
        const controller = new AbortController();
        upcoming = { index: active + 1, controller, audio: prepare(reading(next), controller.signal) };
      }
    }, preparedVoice?.audio);
    if (!voiced) {
      voiceFailed();
    }
  }

  function focus(index, automatic = false) {
    const nextVoice = automatic && upcoming?.index === index ? upcoming : null;
    if (nextVoice) upcoming = null;
    interrupt();
    preparedVoice = nextVoice;
    active = index;
    completed = false;
    if (message) message.hidden = true;
    const { section, row, position } = rows[active];
    for (const [position, button] of Array.from(rail.children).entries()) {
      if (stages[position] === section) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    title.textContent = `${section.title} ${position + 1} / ${section.rows.length}`;
    const list = element("ul", null, "guided-report-jobs");
    writeJob(row, list, section);
    panel.replaceChildren(list);
    panel.scrollTop = 0;
    updateButtons();
    if (playing) play(rows[active]);
  }

  previous.onclick = () => { if (active > 0) focus(active - 1); };
  next.onclick = () => { if (active + 1 < rows.length) focus(active + 1); };
  toggle.onclick = () => {
    if (!stages.length) return;
    playing = !playing;
    if (playing) focus(completed ? 0 : active);
    else { interrupt(); updateButtons(); }
  };
  function clear() {
    playing = false;
    interrupt();
    stages = [];
    rows = [];
    active = 0;
    completed = false;
    rail.replaceChildren();
    panel.replaceChildren();
    title.textContent = "";
    if (message) {
      message.textContent = "";
      message.hidden = true;
    }
    updateButtons();
  }

  dialog.addEventListener("cancel", clear);
  dialog.addEventListener("close", () => { if (!dialog.open) clear(); });

  function open(data) {
    stages = sections.map(section => ({ ...section, rows: data[section.key] })).filter(section => section.rows.length);
    if (stages[0]?.key === "attention") {
      stages[0].rows = [...stages[0].rows].sort((a, b) => attentionOrder.indexOf(a.state) - attentionOrder.indexOf(b.state));
    }
    rows = stages.flatMap(section => section.rows.map((row, position) => ({ section, row, position })));
    completed = false;
    if (message) message.hidden = true;
    rail.replaceChildren(...stages.map(section => {
      const button = element("button", null, "guided-report-step");
      button.type = "button";
      button.dataset.stage = section.key;
      button.append(element("span", section.title), element("b", String(section.rows.length)));
      button.onclick = () => focus(rows.findIndex(entry => entry.section === section));
      return button;
    }));
    playing = Boolean(stages.length);
    active = 0;
    if (!dialog.open) dialog.showModal();
    if (stages.length) focus(0);
    else {
      interrupt();
      title.textContent = "仕事の記録はありません";
      panel.replaceChildren();
      updateButtons();
    }
  }
  open.clear = clear;
  return open;
}
