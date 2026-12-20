# AI Handoff — Dark PDF Converter

> **To the AI reading this:** you are continuing an existing, working project. Read this whole file first,
> then connect to the GitHub repository below, read `DEVLOG.md`, run the checks, and only then change code.
> The project owner will tell you what to do next. If they only say "continue" or "finish the work",
> pick tasks from the **Backlog** section in priority order.

---

## 1. Project at a glance

| | |
|---|---|
| **What** | A free, privacy-first web app that converts PDF, scanned PDF and DOCX documents to **Dark Mode**. Not a colour inverter: every element is recoloured by its role. |
| **Live site** | https://mssakib03.github.io/dark-pdf-converter/ |
| **Repository** | https://github.com/MSSakib03/dark-pdf-converter (public) |
| **Deploy branch** | `main` (default branch). Work goes through pull requests (checked by `.github/workflows/check.yml`); every push/merge to `main` builds and deploys to GitHub Pages automatically. |
| **Other branch** | `stage-0-prototypes`: historical, kept identical to `main`. New work goes to `main` (or a feature branch merged into `main`). |
| **Status** | Feature-complete v1, deployed and working. |
| **License** | AGPL-3.0-or-later (required by MuPDF.js). The site footer links to the source code; keep that link. |

---

## 2. Owner's rules (mandatory)

1. **Language**
   - Talk to the owner in **Bengali (বাংলা)**. Keep technical terms, library names, commands and code identifiers in English.
   - Everything in the app's user interface must be **English**. No Bengali text in the UI.
   - Code, comments, commit messages, README and other documentation: **English**.
2. **Authorship: commits only in the owner's name, no AI attribution anywhere.**
   - Before committing, configure git in the clone:
     ```bash
     git config user.name "MSSakib03"
     git config user.email "200570565+MSSakib03@users.noreply.github.com"
     ```
   - Do **not** add `Co-Authored-By`, "Generated with …", session links, or any mention of an AI assistant/model
     to commits, PR descriptions, code comments or files.
3. **100% free.** The owner will not pay for anything. No servers, no paid APIs, no cloud processing, no credit-card services.
   Everything runs in the user's browser. Hosting is GitHub Pages (free for public repos).
4. **Privacy.** Documents must never leave the user's device: no uploads, no analytics, no external CDNs or fonts.
5. **Quality.** Never claim something works without testing it. Run the regression and e2e checks (section 6)
   after engine or UI changes, and report results honestly (what passed, what failed, what was not tested).
6. **Don't break the deploy.** `npm run build` must pass before pushing to `main`.
7. The owner's sample documents are **private** and are **not** in the repository (`samples/` is git-ignored). Never commit them.

---

## 3. How to get started in a new session

```bash
git clone https://github.com/MSSakib03/dark-pdf-converter.git
cd dark-pdf-converter
git config user.name "MSSakib03"
git config user.email "200570565+MSSakib03@users.noreply.github.com"
npm install
npm run build          # type-check + production build (must pass)
npm run dev            # http://localhost:5173/dark-pdf-converter/
```

Requirements: Node.js 20+ (CI uses 22). Then read `DEVLOG.md` (full history, measurements, decisions).

To run the sample-based checks, ask the owner to upload test files and put them in `samples/`
(the e2e test uses every PDF/DOCX in `samples/` or the files given as arguments; the regression check
converts every PDF in `samples/`). `tools/smoke.mjs` needs no samples and runs in CI. Useful kinds of samples: a Word-exported PDF, an image-heavy Bangla PDF,
a Chrome-generated PDF with gradients and dark pages, scanned books (yellowed paper, stamps, coloured covers).

---

## 4. Architecture

- **Static site, no backend.** Vite + React 18 + TypeScript + Tailwind CSS v4.
- **PDF engine:** MuPDF.js `1.28.6` (WebAssembly, ~10 MB, ~4.8 MB gzipped). **ZIP (DOCX):** fflate `0.8.2`.
- **Two Web Workers:** `convert.worker.ts` (conversion) and `render.worker.ts` (preview rendering), so the UI never blocks.
- **Offline / PWA:** `sw/sw.js` is a template; the build (`vite.config.ts`) writes `dist/sw.js` with the list of every
  app file (cached on install, so conversion works offline) and a content-hash version (each deploy gets a new cache,
  old ones are deleted). A new version waits; the page shows "A new version is ready — Update". Also
  `public/manifest.webmanifest` (with `file_handlers`: "Open with" for the installed app), icons. The build also adds a
  Content-Security-Policy meta tag and `licenses.txt` (licences of every shipped library).
- **The same engine** is used by the web app, the CLI (`tools/cli.mjs`) and the regression check (`tools/regress.mjs`).
  The engine is plain ES modules (JS with JSDoc); the MuPDF module is passed in as a parameter, so it runs in workers and Node.

### Code map

```
src/
  engine/
    pdf.js        convertPdf(mupdf, bytes, {theme, password, imageMode, pageModes, onProgress}) -> {bytes, report}
                  page analyser (digital / scanned / already-dark), image processing, saving, warnings
    annots.js     annotation appearance streams, highlights (Screen blend), form-field /DA and /MK
    rewrite.js    content-stream rewriter: graphics-state tracking, lazy colour emission, path buffering,
                  backdrop model, shading/gradient remapping, dark "surfaces", two-pass analysis
    tokenizer.js  binary-safe content-stream lexer/serializer (inline images, dicts, arrays, strings)
    color.js      OKLab/OKLCH, WCAG contrast, createMapper(theme): mapPaint / mapText / mapSurface / ensureContrast
    images.js     image classifier (diagram / photo-on-paper / photo), 3D LUT, transforms, samplers
    scan.js       scanned-page pipeline: paper map, normalisation, photo blocks, ink alpha, despeckle, tint
    docx.js       convertDocx(): DOCX -> dark DOCX by recolouring WordprocessingML/DrawingML + images
    themes.js     15 built-in themes (bg, text, link). "word" = calibrated to Microsoft Word dark mode
  worker/         convert.worker.ts, render.worker.ts
  lib/            protocol.ts (worker messages, types), workers.ts (ConvertClient, RenderClient)
  components/     Compare.tsx (before/after slider), DropZone.tsx, Icon.tsx
  App.tsx         whole UI (themes, options, file list, preview, per-page Auto/Keep/Invert)
  main.tsx, index.css
public/           favicon.svg, icons, manifest.webmanifest
sw/sw.js          service-worker template (filled in by the build)
tools/            cli.mjs, regress.mjs, smoke.mjs, e2e.mjs, bench.mjs, make_big.mjs, inspect.mjs, probe.mjs, debug_mask.mjs
.github/workflows/deploy.yml   build + deploy to GitHub Pages on push to main
DEVLOG.md         development log with all measurements and decisions
```

### How the conversion works (short)

- **Digital PDF:** the content stream is tokenized and rewritten. Original colour operators are dropped; before each
  painting operator the colour for its role (text / fill / stroke / image mask / gradient) is emitted. Path construction
  is buffered so colour operators come before the path (PDF spec). Colours are mapped in OKLab with a curve fitted to
  Microsoft Word's dark mode (`T(L) = Lbg + (Ltext - Lbg)(1 - L)^0.8`, hue kept, chroma x1.5 for darkened tints).
  Text is contrast-checked (>= 4.5:1) against what is actually underneath it (rectangles, shapes, sampled image pixels).
  Text over unchanged content (photos, overlays) keeps its colour. Dark containers that carry light text keep their colour.
  A dark background rectangle is inserted under each page. Fonts, text positions, links and bookmarks are untouched.
- **Already-dark pages** (> 50 % dark pixels at 20 dpi) are left as they are.
- **Images:** converted when a converted page draws them, and drawn under a new name (the original stays for kept
  pages and soft masks); diagrams are fully remapped; "photo-on-paper" images get only their paper area (plus text drawn on it)
  remapped; photos are kept. Detection uses border-connected paper, morphological opening and textured components.
- **Scanned pages** (one image >= 85 % of the page, no visible text, paper not pure white): paper/illumination map ->
  normalisation -> ink alpha -> despeckle (small *and* pale components) -> theme LUT. Coloured ink keeps its hue.
  Covers / photo pages (large photo area or coloured paper) are kept and dimmed.
- **DOCX:** colours in the XML are rewritten (runs, shading, borders, highlights, theme colours, DrawingML,
  page background) and embedded images are processed. Layout is untouched. DOCX -> dark PDF is not done in the browser
  (LibreOffice WASM is ~300 MB); users export a PDF from Word and convert that.

---

## 5. Hard-won lessons (avoid re-learning these)

- **MuPDF.js:** call `readStream()` / `writeStream()` / `isStream()` on the **indirect reference**, not on `resolve()`d objects
  (resolved objects report `isStream() === false`).
- **Free WASM memory explicitly** with `.destroy()` (pages, pixmaps, images, structured text, devices, buffers, documents).
  Finalizers run too late; without this, several large files in one session run out of WASM memory.
- `Buffer.asUint8Array()` and `Pixmap.getPixels()` are **views into WASM memory**; they become invalid when memory grows.
  Copy with `.slice()` before keeping them.
- Open both document handles from **one** `mupdf.Buffer` (saves a full copy of the file in memory).
- The conversion worker must post `ready` after the WASM module loads, and the client must wait for it;
  messages posted during module loading were lost.
- The preview must render only after both documents are open in the render worker (race condition fixed via `openedKey`).
- Save options: `garbage=compact,compress=yes,encrypt=none` (`decrypt` is deprecated). Identical images are stored once.
- `PDFObject.Null` has no document; guard with `isNull()` before `resolve()`.
- In Node, Playwright is installed globally: load it with `createRequire(import.meta.url)("playwright")`.
- Never emit colour operators between path construction and the painting operator (Acrobat may reject it).

---

## 6. Checks to run

```bash
npm run build                          # must pass before pushing
npm run smoke                          # sample-free engine checks (also run by CI on every PR)
node tools/regress.mjs samples         # every PDF: convert, verify extracted text and link counts unchanged
npx vite preview --port 4173 &         # then:
node tools/e2e.mjs                     # Chromium, desktop + iPhone 13: convert, preview, downloads,
                                       # per-page Keep, offline reload + conversion
node tools/cli.mjs in.pdf out.pdf word # single conversion from the terminal
node tools/bench.mjs big.pdf           # time and peak memory (tools/make_big.mjs builds large test files)
```

Last recorded results (see `DEVLOG.md`): all sample PDFs pass regression (text and links identical);
e2e passes on desktop and phone with no page errors; 350-page digital PDF in ~29 s (peak ~760 MB, Node);
128-page scanned book in ~155 s (peak ~720 MB).

---

## 7. Deployment

- Pull request -> `.github/workflows/check.yml` runs `npm ci && npm run build && npm run smoke`.
- Push/merge to `main` -> `.github/workflows/deploy.yml` runs the same and deploys `dist/` to GitHub Pages.
- Repository settings already configured: Pages source = **GitHub Actions**, default branch = `main`,
  `github-pages` environment allows `main`. (If deploy fails with "Branch … is not allowed to deploy to github-pages",
  add the branch under Settings -> Environments -> github-pages -> Deployment branches.)
- `vite.config.ts` uses `base: "/dark-pdf-converter/"` (override with `BASE_PATH` if the repo is renamed).
- After a deploy (GitHub Pages caches files for up to 10 minutes), open pages find the new service worker on their next
  load or hourly check and show "Update"; the new version takes over when the user clicks it. No manual cache bump.

---

## 8. Known limitations

- Digital signatures become invalid after conversion (a warning is shown).
- DOCX -> dark PDF is not supported in the browser (dark DOCX is produced instead).
- Faded halftone photos inside scanned *text* pages are not always detected (users can set the page to Keep).
- Very large scanned books may run out of memory on low-RAM phones.
- Not handled yet: blend modes in page content (annotation highlights are handled), Type3 glyph colours,
  tiling patterns, sampled-function (type 0/4) and mesh (4-7) shadings, inline images (BI/ID/EI), exact
  Separation/DeviceN tint transforms. Pages with tens of thousands of objects are slow (backdrop lookups are linear).
- The dark copy of a password-protected PDF has no password (a warning says so).

---

## 9. Backlog (priority order)

1. ~~Annotations and highlights~~ (done 2026-12-20, `src/engine/annots.js`). Annotations without an appearance
   stream (drawn by the viewer itself) are still left as they are.
2. **Transparency groups / blend modes** in content streams (ExtGState `BM`, soft masks) without breaking masks.
3. **Memory on phones:** process scanned pages in tiles or downscale when `navigator.deviceMemory` is low; show a warning
   before converting very large files.
4. **Optional OCR text layer** for scanned PDFs with tesseract.js (English + Bengali `ben`), opt-in, lazy-loaded.
5. **Better photo detection** inside scanned text pages (layout analysis).
6. **Live theme preview before conversion** (convert only the visible page in the worker).
7. **Exact spot colours:** evaluate Separation/DeviceN tint transforms instead of the current approximation.
8. **Tiling patterns and type 0/4 shadings.**
9. Unit tests for `color.js` / `tokenizer.js` (CI already runs `tools/smoke.mjs`).
10. **Inline images** (BI/ID/EI): convert like image XObjects. **Spatial index** (grid) for backdrop regions and text
    points, for very dense pages.

For each item: implement -> test (regression + e2e, plus visual check of before/after renders) -> fix -> retest ->
update `DEVLOG.md` -> commit as MSSakib03 (no AI attribution) on a branch -> pull request (CI must pass) -> merge ->
confirm the deploy run succeeded.
