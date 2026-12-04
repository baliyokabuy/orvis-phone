const cache = "orvis-phone-shell-v12";
const files = [
  "./index.html", "./phone.css", "./phone.mjs", "./outbox.mjs", "./protocol.mjs", "./manifest.webmanifest",
  "../../icons/orvis-64.png", "../../icons/orvis-180.png", "../../icons/orvis-512.png",
].map(path => new URL(path, self.location).href);
const shell = files[0];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cache).then(store => store.addAll(files)));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(name => name.startsWith("orvis-phone-shell-") && name !== cache)
    .map(name => caches.delete(name)))));
});
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const entry = files.includes(url.href) ? url.href
    : event.request.mode === "navigate" && url.pathname === new URL(shell).pathname ? shell : null;
  if (entry) event.respondWith(fetch(event.request).catch(async () => (await caches.open(cache)).match(entry)));
});
