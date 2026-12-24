import { defineConfig, type Plugin, type ResolvedConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

const versionOf = (name: string) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version as string;

/**
 * Text recognition files (Tesseract's worker, its WebAssembly program and the Bangla and English
 * models), served from this site under ocr/<version>/. About 8 MB are downloaded when OCR is first used
 * (one of the three programs, depending on the browser), so they are not part of the offline install.
 */
const OCR_VERSION = versionOf("tesseract.js");
const OCR_FILES = [
  "tesseract.js/dist/worker.min.js",
  ...["", "-simd", "-relaxedsimd"].map((v) => `tesseract.js-core/tesseract-core${v}-lstm.wasm.js`),
  ...["ben", "eng"].map((l) => `@tesseract.js-data/${l}/4.0.0_best_int/${l}.traineddata.gz`),
].map((f) => "node_modules/" + f);
const ocrFiles = (): Plugin => ({
  name: "dark-pdf-ocr-files",
  generateBundle() {
    for (const f of OCR_FILES) this.emitFile({ type: "asset", fileName: `ocr/${OCR_VERSION}/${basename(f)}`, source: readFileSync(f) });
  },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const file = req.url?.includes(`/ocr/${OCR_VERSION}/`) && OCR_FILES.find((f) => basename(f) === basename(req.url!.split("?")[0]));
      if (!file) return next();
      res.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "application/octet-stream");
      res.end(readFileSync(file));
    });
  },
});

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
      const assets = files.filter((f) => f !== "sw.js" && !f.startsWith("_") && !f.startsWith("ocr/") && !f.endsWith(".map")).sort();
      const hash = createHash("sha256");
      for (const f of assets) hash.update(f).update(readFileSync(join(out, f)));
      const version = hash.digest("hex").slice(0, 12);
      const list = assets.map((f) => (f === "index.html" ? "./" : "./" + f));
      const src = readFileSync("sw/sw.js", "utf8").replace("__VERSION__", version).replace("__OCR_VERSION__", OCR_VERSION).replace("__ASSETS__", JSON.stringify(list));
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
  "font-src 'self' blob: data:", // fonts embedded in Word documents (preview)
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
const SHIPPED = ["mupdf", "fflate", "react", "react-dom", "scheduler", "docx-preview", "jszip", "tesseract.js", "tesseract.js-core"];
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
      const file = readdirSync(`node_modules/${name}`).find((f) => /^LICENSE/i.test(f))!;
      parts.push("", "=".repeat(72), `${name} ${pkg.version} — ${pkg.license}`, "=".repeat(72), readFileSync(`node_modules/${name}/${file}`, "utf8").trim());
    }
    parts.push("", "=".repeat(72), "Tesseract language data (ben, eng) — Apache-2.0", "=".repeat(72),
      "From https://github.com/tesseract-ocr/tessdata_best, converted to integer models and packaged by @tesseract.js-data.",
      "Licensed under the Apache License, Version 2.0; its text is included above with tesseract.js-core.");
    this.emitFile({ type: "asset", fileName: "licenses.txt", source: parts.join("\n") + "\n" });
  },
});

// GitHub Pages serves the site from /<repo>/
export default defineConfig({
  base: process.env.BASE_PATH ?? "/dark-pdf-converter/",
  plugins: [react(), tailwindcss(), csp(), licenses(), ocrFiles(), serviceWorker()],
  // the deployed commit, so "Source code" links to exactly the code that runs (AGPL)
  define: { __COMMIT__: JSON.stringify(process.env.GITHUB_SHA ?? ""), __OCR_VERSION__: JSON.stringify(OCR_VERSION) },
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
  optimizeDeps: { exclude: ["mupdf"] }, // keeps import.meta.url valid for the .wasm file
});
