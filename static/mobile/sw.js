const cache = "orvis-phone-shell-v40";
const files = [
  "./index.html", "./phone.css", "./phone-entry.mjs", "./phone.mjs", "./outbox.mjs", "./protocol.mjs", "./attachments.mjs", "./manifest.webmanifest",
  "./review.mjs", "./review-form.mjs", "./phone-report.mjs", "../pc-guided-report.mjs",
  "../../icons/orvis-64.png", "../../icons/orvis-180.png", "../../icons/orvis-512.png",
].map(path => new URL(path, self.location).href);
const shell = files[0];
const shellPath = new URL(shell).pathname;
const directoryPath = new URL("./", self.location).pathname;
const deliveryTimeoutMs = 3000;

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cache).then(store => store.addAll(files)));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(name => name.startsWith("orvis-phone-shell-") && name !== cache)
    .map(name => caches.delete(name)))));
});
async function fromNetworkOrCache(request, entry) {
  const stored = await (await caches.open(cache)).match(entry);
  if (!stored) return fetch(request);
  const delivery = new AbortController();
  const timer = setTimeout(() => delivery.abort(), deliveryTimeoutMs);
  try {
    const response = await fetch(request, { signal: delivery.signal });
    if (response.status >= 500) return stored;
    // A server may send headers and then stall before the file arrives.
    if (response.ok) await response.clone().arrayBuffer();
    return response;
  } catch {
    return stored;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const navigation = event.request.mode === "navigate";
  const landing = url.pathname === shellPath || url.pathname === directoryPath;
  const entry = files.includes(url.href) ? url.href : navigation && landing ? shell : null;
  if (entry) event.respondWith(fromNetworkOrCache(event.request, entry));
});
