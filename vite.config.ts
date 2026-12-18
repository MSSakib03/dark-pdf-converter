import { defineConfig, type Plugin, type ResolvedConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Writes dist/sw.js from sw/sw.js once the build is on disk: the list of every file the app needs
 * (so it is cached on install and works offline) and a version derived from their contents (so each
 * deploy gets a fresh cache and the old one is deleted).
 */
function serviceWorker(): Plugin {
  let config: ResolvedConfig;
  return {
    name: "dark-pdf-service-worker",
    apply: "build",
    configResolved(c) { config = c; },
    closeBundle() {
      const out = config.build.outDir;
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(out, p).replace(/\\/g, "/"));
        }
      };
      walk(out);
      // the app's own files; not the service worker itself, test files or source maps
      const assets = files.filter((f) => f !== "sw.js" && !f.startsWith("_") && !f.endsWith(".map")).sort();
      const hash = createHash("sha256");
      for (const f of assets) hash.update(f).update(readFileSync(join(out, f)));
      const version = hash.digest("hex").slice(0, 12);
      const list = assets.map((f) => (f === "index.html" ? "./" : "./" + f));
      const src = readFileSync("sw/sw.js", "utf8").replace("__VERSION__", version).replace("__ASSETS__", JSON.stringify(list));
      writeFileSync(join(out, "sw.js"), src);
    },
  };
}

// Content Security Policy for the built page (the dev server needs inline scripts, so build only).
// WebAssembly needs 'wasm-unsafe-eval'; fflate builds its ZIP worker from a blob: URL.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");
const csp = (): Plugin => ({
  name: "dark-pdf-csp",
  apply: "build",
  transformIndexHtml: (html) => html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
});

/** licenses.txt: the licence of this app and of every library shipped in the page and workers. */
const SHIPPED = ["mupdf", "fflate", "react", "react-dom", "scheduler"];
const licenses = (): Plugin => ({
  name: "dark-pdf-licenses",
  apply: "build",
  generateBundle() {
    const parts = [
      "Dark PDF Converter — https://github.com/MSSakib03/dark-pdf-converter",
      "Licensed under the GNU Affero General Public License v3.0 or later (see LICENSE in the repository).",
      "The complete source code of this app is available at the address above.",
      "",
      "This app includes the following third-party software:",
    ];
    for (const name of SHIPPED) {
      const pkg = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
      parts.push("", "=".repeat(72), `${name} ${pkg.version} — ${pkg.license}`, "=".repeat(72), readFileSync(`node_modules/${name}/LICENSE`, "utf8").trim());
    }
    this.emitFile({ type: "asset", fileName: "licenses.txt", source: parts.join("\n") + "\n" });
  },
});

// GitHub Pages serves the site from /<repo>/
export default defineConfig({
  base: process.env.BASE_PATH ?? "/dark-pdf-converter/",
  plugins: [react(), tailwindcss(), csp(), licenses(), serviceWorker()],
  // the deployed commit, so "Source code" links to exactly the code that runs (AGPL)
  define: { __COMMIT__: JSON.stringify(process.env.GITHUB_SHA ?? "") },
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
  optimizeDeps: { exclude: ["mupdf"] }, // keeps import.meta.url valid for the .wasm file
});
