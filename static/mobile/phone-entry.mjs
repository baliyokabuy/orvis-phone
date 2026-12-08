if (window.self === window.top) {
  document.body.hidden = false;
  await import("./phone.mjs");
}
