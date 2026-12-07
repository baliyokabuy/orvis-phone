import { maxAnswerLength, reviewDecisionAllowed } from "./review.mjs";

const reviewKind = {
  choice: "選択肢への回答", question: "質問への回答", command: "コマンド実行の確認",
  file_change: "ファイル変更の確認", tool: "ツール利用の確認",
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function textAnswer() {
  const field = element("textarea");
  field.rows = 3;
  field.maxLength = maxAnswerLength;
  field.autocomplete = "off";
  const label = element("label", "自分の回答");
  label.append(field);
  return { label, read: () => ({ text: field.value }) };
}

function choiceAnswer(question, index) {
  const group = element("fieldset", null, "review-question");
  group.append(element("legend", question.prompt));
  const option = (name, value, description) => {
    const radio = element("input");
    radio.type = "radio";
    radio.name = `review-choice-${index}`;
    radio.value = value;
    radio.setAttribute("aria-label", name);
    const content = element("span", name);
    if (description) {
      const hint = element("small", description);
      hint.id = `review-option-${index}-${value}-${crypto.randomUUID()}`;
      radio.setAttribute("aria-describedby", hint.id);
      content.append(hint);
    }
    const label = element("label", null, "review-option");
    label.append(radio, content);
    group.append(label);
    return radio;
  };
  for (const [index, item] of question.options.entries()) option(item.label, String(index), item.description);
  let custom;
  if (question.allow_custom) {
    const customChoice = option("自分で入力する", "custom");
    custom = textAnswer();
    custom.label.hidden = true;
    group.append(custom.label);
    group.addEventListener("change", () => { custom.label.hidden = !customChoice.checked; });
  }
  return { group, read: () => {
    const selected = group.querySelector("input:checked")?.value;
    return selected === "custom" ? custom.read() : selected === undefined ? null : Number(selected);
  } };
}

export function reviewForm(offer, aiName, onDecision) {
  const form = element("form", null, "review-form");
  form.autocomplete = "off";
  form.append(element("h3", `${aiName} · ${reviewKind[offer.kind]}`));
  if (offer.tool_name) form.append(element("p", offer.tool_name, "review-copy"));
  if (offer.details) form.append(element("p", offer.details, "review-copy"));
  if (!["choice", "question"].includes(offer.kind)) {
    form.append(element("p", "許可する場合はWindowsで確認してください。"));
  }
  let readAnswer = () => null;
  if (offer.kind === "question" && offer.actions.includes("answer")) {
    const answer = textAnswer();
    form.append(answer.label);
    readAnswer = answer.read;
  } else if (offer.kind === "choice") {
    const questions = offer.questions.map(choiceAnswer);
    for (const question of questions) {
      question.group.disabled = !offer.actions.includes("answer");
      form.append(question.group);
    }
    readAnswer = () => questions.map(question => question.read());
  }
  const confirmation = element("input");
  confirmation.type = "checkbox";
  const label = element("label", null, "check");
  label.append(confirmation, "表示した内容を確認しました");
  const buttons = element("div", null, "review-actions");
  for (const action of offer.actions) {
    const button = element("button", action === "answer" ? "回答をPCに送る" : "断る");
    button.type = "submit";
    button.value = action;
    buttons.append(button);
  }
  let busy = false;
  function updateButtons() {
    for (const button of buttons.children) {
      button.disabled = busy || !confirmation.checked || (button.value === "answer" && !reviewDecisionAllowed(offer, readAnswer()));
    }
  }
  form.append(label, buttons);
  form.addEventListener("input", event => {
    if (event.target !== confirmation) confirmation.checked = false;
    updateButtons();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const action = event.submitter?.value;
    if (busy || !confirmation.checked || !offer.actions.includes(action)) return;
    const decision = action === "answer" ? readAnswer() : "decline";
    if (!reviewDecisionAllowed(offer, decision)) return;
    busy = true;
    updateButtons();
    try {
      await onDecision(decision);
    } finally {
      busy = false;
      updateButtons();
    }
  });
  updateButtons();
  return form;
}

