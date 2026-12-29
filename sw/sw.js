// Service worker: makes the app work offline. Built by vite.config.ts, which fills in the build's
// version and the list of every file the app needs (page, JS, CSS, workers, WASM, icons).
//
// - install: every app file is cached up front, so conversion works offline even if nothing was
//   converted during the first visit. The new version waits until the page lets it take over.
// - activate: caches of older versions are deleted (no growth across deploys), except the one of the version
//   that was active until now, when other tabs are open: they still run it, and its files are no longer on the server.
// - fetch: the page is network-first (3 s timeout, then the cached copy); hashed files are
//   cache-first; other files (manifest, icons) are served from cache and refreshed in the background.
// - share: files sent from the share menu of a phone arrive here as a POST. They are put in a cache
//   of this device, and the page that opens next takes them from there.
// Documents are never sent anywhere: conversion happens in the page, this only caches app files.
const VERSION = "__VERSION__";
const ASSETS = __ASSETS__;
const CACHE = `dark-pdf-${VERSION}`;
const PAGE = new URL("./", self.location).href;
// text recognition files: cached when OCR is first used, kept across app updates
const OCR_CACHE = "darkpdf-ocr-__OCR_VERSION__";
const OCR = /\/ocr\/[\d.]+\/[^/]+$/;
const HASHED = /\/assets\/.+-[A-Za-z0-9_-]{8,}\.\w+$/;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // "reload": past the browser's HTTP cache (GitHub Pages: 10 minutes), which could still hold the
    // previous page; it would point at files that this cache does not have
    await cache.addAll(ASSETS.map((a) => new Request(new URL(a, self.location).href, { cache: "reload" })));
    // first install (no older version controls a page): take over right away
    if (!self.registration.active) await self.skipWaiting();
  })());
});

// the page asks the waiting version to take over when the user chooses to reload
self.addEventListener("message", (event) => { if (event.data === "skip-waiting") self.skipWaiting(); });

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const state = await caches.open("darkpdf-state"), mark = new URL("./active-version", self.location).href;
    const before = await (await state.match(mark))?.json().catch(() => null), tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const keys = await caches.keys(), of = (start, now) => keys.filter((key) => key.startsWith(start) && key !== now);
    // versions from before this was written down: the newest one
    const keep = tabs.length < 2 ? [] : [before?.cache ?? of("dark-pdf-", CACHE).at(-1), before?.ocr ?? of("darkpdf-ocr-", OCR_CACHE).at(-1)];
    for (const key of [...of("dark-pdf-", CACHE), ...of("darkpdf-ocr-", OCR_CACHE)]) if (!keep.includes(key)) await caches.delete(key);
    await state.put(mark, new Response(JSON.stringify({ cache: CACHE, ocr: OCR_CACHE })));
    await self.clients.claim();
  })());
});

const store = (event, req, res) => {
  // only complete responses: a partial (206) or failed response must not replace a good copy
  if (res.status !== 200) return;
  const copy = res.clone();
  event.waitUntil(caches.open(OCR.test(new URL(req.url).pathname) ? OCR_CACHE : CACHE).then((c) => c.put(req, copy)).catch(() => {}));
};

const SHARED = "darkpdf-shared";
const SHARE = new URL("./share", self.location).pathname;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === "POST" && url.origin === self.location.origin && url.pathname === SHARE) {
    event.respondWith((async () => {
      try {
        const files = (await req.formData()).getAll("files").filter((f) => f instanceof File);
        await caches.delete(SHARED);
        const cache = await caches.open(SHARED);
        await Promise.all(files.map((f, i) => cache.put(new URL(`./shared/${i}`, self.location).href,
          new Response(f, { headers: { "Content-Type": f.type || "application/octet-stream", "X-Name": encodeURIComponent(f.name) } }))));
      } catch { /* the page opens without files */ }
      return Response.redirect(new URL("./?shared=1", self.location).href, 303);
    })());
    return;
  }
  if (req.method !== "GET" || url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const res = await Promise.race([fetch(req), new Promise((_, fail) => setTimeout(() => fail(new Error("timeout")), 3000))]);
        // not stored: this cache keeps the page that belongs to its own files. After a deploy the
        // network page needs files of the new version, and would not start offline
        return res;
      } catch {
        // the file itself (the licences), otherwise the app
        const cache = await caches.open(CACHE);
        return (await cache.match(req, { ignoreVary: true, ignoreSearch: true })) || (await cache.match(PAGE, { ignoreVary: true })) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    // ignoreVary: there is one copy of each file. Some servers send "Vary: Origin", and modules loaded
    // on demand are requested with an Origin header that the request at install time did not have
    const hit = (await (await caches.open(CACHE)).match(req, { ignoreVary: true })) || (await caches.match(req, { ignoreVary: true })); // the files of this version first
    if (hit && (HASHED.test(url.pathname) || OCR.test(url.pathname))) return hit;
    const network = fetch(req).then((res) => { store(event, req, res); return res; });
    if (hit) { event.waitUntil(network.catch(() => {})); return hit; } // refresh in the background
    return network;
  })());
});
