import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

// Offline support (production only; the dev server must always serve fresh files).
// A new version installs in the background and waits; the page shows "Update" (see App) and the
// new version takes over only when the user chooses to reload, so a running conversion is not cut.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  let controlled = !!navigator.serviceWorker.controller;
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
      const announce = (w: ServiceWorker) => window.dispatchEvent(new CustomEvent("app-update", { detail: w }));
      if (reg.waiting && navigator.serviceWorker.controller) announce(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) announce(w); });
      });
      // another version took over, here or in another tab: the app reloads when nothing can be lost (see App).
      // On the very first visit the worker takes over a page that had none, which changes nothing.
      navigator.serviceWorker.addEventListener("controllerchange", () => { if (controlled) window.dispatchEvent(new Event("app-replaced")); controlled = true; });
      // long-open tabs look for updates now and then
      setInterval(() => { void reg.update().catch(() => {}); }, 60 * 60 * 1000);
    } catch { /* offline mode unavailable */ }
  });
}
