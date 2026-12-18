import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

// Offline support (production only; the dev server must always serve fresh files).
// A new version installs in the background and waits; the page shows "Update" (see App) and the
// new version takes over only when the user chooses to reload, so a running conversion is not cut.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
      const announce = (w: ServiceWorker) => window.dispatchEvent(new CustomEvent("app-update", { detail: w }));
      if (reg.waiting && navigator.serviceWorker.controller) announce(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) announce(w); });
      });
      let reloaded = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => { if (!reloaded) { reloaded = true; location.reload(); } });
      // long-open tabs look for updates now and then
      setInterval(() => { void reg.update().catch(() => {}); }, 60 * 60 * 1000);
    } catch { /* offline mode unavailable */ }
  });
}
