# Development Log

## Architecture decision (approved)

- **100% free, no server.** All conversion runs in the user's browser (WebAssembly + Web Workers).
  The app is a static site (GitHub Pages / Cloudflare Pages / Vercel Hobby). Documents never leave the device.
- **License:** AGPL-3.0-or-later (required by MuPDF.js; source is public on GitHub).
- **Core libraries:** MuPDF.js (PDF parse/render/write, WASM), fflate (ZIP for DOCX), own colour engine (OKLab).

## Stage 0 — Prototypes & benchmarks (2026-11-18)

All prototypes live in `prototypes/` and run in Node with the same WASM build the browser will use.

### P1/P2/P3 — Vector PDF engine (`prototypes/convert.mjs`, `engine/rewrite.mjs`, `engine/tokenizer.mjs`)

- Content-stream tokenizer + rewriter with graphics-state tracking (q/Q, cm, colour spaces, text state).
- **Lazy colour emission:** original colour operators are dropped; before each painting operator the colour
  mapped for its role (text / fill / stroke / image mask) is emitted. Keeps q/Q semantics exact.
- **Backdrop model:** filled rectangles and placed images are recorded in device space; text colour is
  contrast-checked against what is actually underneath (including sampled image pixels).
- Page background rectangle inserted under the original content.

Results on `ch9.pdf` (Word export, 14 pages, 6 diagram images):

| Metric | Result |
|---|---|
| Extracted text identical to original | 14 / 14 pages |
| Link count identical | 14 / 14 pages |
| Total time (Node, 1 core) | ~1.1 s |
| Size | 839 KB -> 875 KB |

### Colour mapping vs. Microsoft Word dark mode (measured from reference screenshots)

Lightness transfer `T(L) = Lbg + (Ltext - Lbg) * (1 - L)^0.8`, hue kept, chroma x1.5 for darkened tints.

| Light fill | Word dark | Ours | dL (OKLab) |
|---|---|---|---|
| #FFF4D6 | #3E3100 | #3D2F03 | -0.005 |
| #DCE6F1 | #364450 | #333F4C | -0.018 |
| #E8F3E8 | #2B3A2B | #2C392D | 0.000 |

Coloured text is lifted in lightness (hue kept) until it reaches >= 4.5:1 contrast against its backdrop.

### P7 — Image classifier (`engine/images.mjs`)

Signals: border-connected "paper" fraction, flatness, and **solid content** (morphological opening of the
non-paper mask, then connected components kept only if textured).

| Class | Policy | Seen in |
|---|---|---|
| diagram | full smart remap (hue kept, lightness flipped) | all 6 ch9 figures |
| photo-on-paper | remap paper + text drawn on it; keep textured picture regions | all 10 atlas pages |
| photo | keep | — |

Atlas (`Bangladesh-3D-Atlas-preview-Bangla.pdf`, 11 pages of 2160x2700 JPEG + vector overlay):
Bangla headings and body text that are *baked into the JPEG* become light; 3D illustrations are preserved.
~1 s per full-page image in Node (single thread). Text identical on 11 / 11 pages.

Known issues: soft light halo around illustrations (the picture's own drop shadow is kept); white labels
inside illustrations stay white (Word-like behaviour).

### P4 — DOCX path

- LibreOffice WASM (ZetaOffice) is reported at ~300 MB download: **not viable** for a free, mobile-friendly site.
- **DOCX -> Dark DOCX** (`prototypes/docx_dark.mjs`): recolours run colours, shading, borders, highlights,
  DrawingML, theme colours, page background and embedded images. Layout untouched.
  Verified by rendering with desktop LibreOffice and in Microsoft Word (project owner): correct.

### Stage 0, round 2 — more samples (handbook, two scanned books)

New engine capabilities:

- **Shading / gradient remap:** axial and radial shadings (Function type 2 and stitching type 3) get a
  remapped copy; text gradients are contrast-checked, gradients over photos are kept.
- **Path buffering:** colour operators are now emitted before path construction (PDF-spec compliant).
- **Already-dark pages** (>50% dark pixels in a 20 dpi render) are left untouched (QR codes stay scannable).
- **Dark surfaces:** a two-pass analysis finds dark containers that carry light text (cards, banners);
  they keep their colour. Logos and icons without text on them are still mapped.
- **Text over unchanged content** (photos, overlays) keeps its designed colour.
- **Scanned-page pipeline** (`engine/scan.mjs`): paper/illumination map -> normalisation -> soft ink
  mask (removes bleed-through) -> theme LUT. Coloured inks (stamps, red handwriting) keep their hue.
  Picture pages (covers: large photo area or coloured paper) are kept and dimmed.
- **Scan vs. digital artwork:** a page is treated as a scan only if it is image-only *and* its paper is
  not pure white (90th percentile luminance < 0.975).

Regression set (Node, single thread):

| Sample | Pages | Time | Size | Text identical | Links | Notes |
|---|---|---|---|---|---|---|
| ch9 (Word export) | 14 | 1.6 s | 839 -> 875 KB | 14/14 | 14/14 | |
| atlas (image-heavy, Bangla) | 11 | 18.7 s | 8.6 -> 9.2 MB | 11/11 | 11/11 | |
| handbook (Chrome/Skia, Bangla) | 8 | 2.6 s | 2.2 -> 2.4 MB | 8/8 | 8/8 | 2 dark pages kept, 101 gradients remapped |
| scanned book 1 | 10 | 13.6 s | 8.7 -> 5.1 MB | 10/10 | 10/10 | cover kept as picture page |
| scanned book 2 | 16 | 19.2 s | 11.3 -> 7.4 MB | 16/16 | 16/16 | green cover kept |

DOCX -> Dark DOCX was verified in Microsoft Word by the project owner: correct.

Known issues after round 2:

- Faint speckles where bleed-through was strongest (needs a small despeckle on the ink mask).
- Low-contrast halftone photos inside text pages are only partly detected; picture-page fallback is
  page-level. A per-page override (Auto / Keep / Invert) will be exposed in the UI.

### Not yet covered

- Annotation appearance streams, transparency groups / blend modes, Type3 glyph colours,
  tiling patterns, sampled-function shadings, mobile performance measurement.

## Stage 1 — Browser app (2026-11-19)

- Engine moved to `src/engine/` and shared by the web app, the CLI (`tools/cli.mjs`) and the regression
  check (`tools/regress.mjs`).
- `convertPdf()` / `convertDocx()` are environment-agnostic (MuPDF module passed in), with progress callbacks,
  password handling, signature/repair warnings and a per-page report.
- **Memory:** WASM objects (pages, pixmaps, images, buffers, documents) are now freed explicitly. Before this,
  converting several large files in one process ran out of WASM memory; now all samples pass in one run.
- Web app: Vite + React + TypeScript + Tailwind. Two Web Workers (conversion, preview rendering) so the UI never
  blocks. The conversion worker signals `ready` after loading the WASM module; messages are only posted after
  that (messages sent during module loading were being lost).
- Features: drag-and-drop / multi-file, 15 themes + custom colours with live contrast ratio, image mode
  (Smart / Keep original), progress, cancel, password prompt, before/after slider with page navigation,
  per-file download and ZIP download, responsive layout (phone / tablet / desktop).
- GitHub Pages deployment via `.github/workflows/deploy.yml` (push to `main`).

## Stage 2 — Finishing (2026-12-03)

- **Despeckle (scans):** connected ink components that are both small and pale are removed (bleed-through,
  paper noise). Small but dark components (Bangla diacritic dots, full stops, chandrabindu) are kept.
  Example page: 907 specks removed, ~2.2 s per 6.5 MP page in total.
- **Per-page override** in the preview: Auto / Keep / Invert, with the detected page type shown; changing a
  mode marks the file for re-conversion.
- **Offline / PWA:** service worker (network-first page, cache-first hashed assets), web manifest and icons.
  Verified: after one visit, reloading with the network disabled still loads the app and converts files.
- **Memory:** both document handles share one WASM-side copy of the input (-97 MB on an 88 MB file).
- **Large-file benchmark** (`tools/make_big.mjs`, `tools/bench.mjs`, Node, single thread):

| File | Pages | Time | Per page | Peak RSS |
|---|---|---|---|---|
| ch9 x25 (digital) | 350 | 29 s | 83 ms | 761 MB |
| scanned book 2 x8 | 128 | 155 s | 1.2 s | 717 MB |

  Identical converted images are stored once in the output (128 -> 16 images in the repeated scan file).
- End-to-end test (`tools/e2e.mjs`, Chromium, desktop + iPhone 13 viewport): convert 3 files, preview,
  downloads, per-page Keep, offline reload + conversion — all passing, no page errors.

## Stage 3 — Audit and fixes (2026-12-11)

Full review of the engine, workers and UI. Fixed:

- **Kept images vanished from the output.** Calling `PDFObject.resolve()` on a stream object (image,
  form, shading, ICC profile) makes MuPDF.js 1.28.6 write it as a non-stream on save ("object is not a
  stream"), so every image left unchanged ("Keep original", photos) disappeared. The engine no longer
  calls `resolve()`: MuPDF resolves indirect references itself in `get()` / `is*()` / `forEach()`.
- **Tokenizer:** endless loop on an unterminated `<<` dictionary; CR LF after `ID` shifted inline-image
  data by one byte; `EI` directly after ASCII-hex / ASCII85 data (`...>EI`) swallowed the rest of the
  stream; names with `#xx` escapes (`/Fm#201`) were not decoded, so their resources were never found.
- **Rewriter:** crash on a shading whose `/Function` is an array of functions; crash on `Do` / patterns
  when the page has no resources; an unmatched `Q` popped the page wrapper and turned later shapes black;
  direct (non-indirect) shading patterns with the same name on different pages shared one cache entry
  (wrong colours); Lab colours were read as RGB; missing operands no longer throw.
- **Images:** an explicit stencil `/Mask` is kept when an image is replaced.
- **DOCX:** the "Keep original" image setting was ignored; highlights became `<w:shd>` in the wrong
  position of `<w:rPr>` (schema order, e.g. before `<w:u>`), and light text on a bright highlight was
  unreadable (now >= 7:1); WASM pixmaps/images were not freed.
- **Preview:** a password-protected file showed the previous file's page; old previews' documents were
  never closed in the render worker (memory grew with every re-conversion); object URLs could be revoked
  while still shown; errors stuck after page changes; a crashed render worker left the preview loading
  forever; huge pages could create gigantic pixmaps (now capped at ~16 MP).
- **UI/UX:** dropping a file outside the drop zone made the browser open it and leave the app; files
  added during a conversion are converted in the same run, removed ones are skipped; a password-protected
  PDF asks for the password as soon as it is selected, and Unlock converts it right away; cancelling a
  re-conversion keeps the previous result; ZIP entries with the same name no longer overwrite each other;
  removing the selected file selects the next one; on phones, choosing a file scrolls to the preview;
  "1 page"; theme radios have their names as labels; slider supports Home/End/PageUp/PageDown;
  ids no longer need `crypto.randomUUID()` (missing on plain-HTTP LAN origins); `<noscript>` message.
- **Tools / deps:** `regress.mjs` skips password-protected files instead of crashing; `cli.mjs` has
  `--keep-images`; fflate 0.8.2 -> 0.8.4 (GHSA-px8p-9vwx-vf98: endless loop on malformed ZIP64).

Known, not fixed yet: uncoloured tiling patterns (PaintType 2) lose their colour; forms that rely on the
caller's colour space; `/Separation /None` paints with the previous colour; pages set to Keep that share
resources (images, forms) with converted pages also get the converted resources; the service worker
cache keeps old hashed assets after updates.

### Stage 3b — Scanned books on tinted/grey paper, cover option, responsive UI (2026-12-11)

- **Scanned text pages were left unconverted** on a 132-page Bangla book (light grey-blue paper,
  thick slightly blurred type, many stamps): photo detection flagged text blocks (thick type has many
  mid-tone edge pixels), closing merged them into large "photo" regions, and 20-50 % "photo" made every
  page a picture page that is only dimmed. A photo block now also needs almost no paper (<= 15 % of its
  pixels near the local paper level); text blocks always show 20-45 % paper. Smooth continuous-tone areas
  without paper (which the contrast test missed) count as photo blocks. Result on the book: 0 % photo on
  text pages (was 19-50 %), all 132 pages dark; synthetic photos (smooth mid/dark/light, halftone) pasted
  into a page are still detected (~21 % = their real area). 132 pages in 151 s (Node).
- **Coloured ink** (red/purple stamps, red pen) faded into the dark paper because only darkness counted as
  ink: saturation now counts too (`inkness = max(darkness, 2.4 x saturation)`).
- **Cover option** (PDF): Convert / Keep front / Keep both (first and last page). A mode chosen for the
  page in the preview still wins; the report says "kept (cover)". CLI: `--keep-cover`, `--keep-covers`.
  Image and cover settings are remembered (localStorage); changing the cover setting does not mark DOCX
  results as outdated.
- **UI:** the empty state is centred in the visible height beside the settings; tablets (>= 768 px) get the
  two-column layout with a sticky preview; theme swatches use 6/8/5/6 columns (phone/small tablet/tablet/
  desktop) so they never get oversized; safe-area padding for notched phones; on phones choosing a file
  scrolls to the preview.
- **Pages with a CMYK transparency group came out wrong** (reported on a 326-page Bangla textbook
  exported from Illustrator, pages 22-29, 38-45, 54-61, 134-149, 270-277). Those pages, and only those,
  have `/Group << /S /Transparency /CS /DeviceCMYK >>`, and their graphics states turn overprint on.
  Our colours are RGB; viewers that honour the group blend the page in CMYK (MuPDF: background shifted to
  #292625), and viewers that simulate overprint let the black of the dark background through the light
  text. Converted pages and rewritten forms now blend in DeviceRGB, and overprint is switched off in their
  ExtGStates (it only has a meaning for CMYK and spot inks). Not reproducible in Chrome (PDFium ignores
  both); Acrobat was not available to test.

### Stage 4 — Second deep audit (2026-12-19)

Three independent reviews (engine, front-end, packaging), every finding reproduced before fixing.

**Engine (PDF)**
- Gradients drawn with the `sh` operator were never recoloured (56 in the Biology textbook); CMYK and ICC N=4
  gradients were never recoloured at all (`mapFunction` gave up on 4 components). Both now map their stops
  (through the shading's own colour space, so Lab/ICC work too) and write DeviceRGB; `/Background` and `/Range`
  are handled.
- Forms were rewritten in place: a form also used by a luminosity soft mask had its mask inverted (masked artwork
  disappeared), and kept pages / annotations that reuse the form changed too. Converted forms are now copies under
  a new name (`X1_dk`).
- Found while fixing that: when two objects share one *direct* dictionary (e.g. a copied form and its original
  both holding the same `/Resources`), MuPDF's `garbage=compact` renumbers it twice and references inside point at
  unrelated objects (an image turned into an outline item). `copyDict()` moves such values into indirect objects
  first; used for every copied pattern, shading, function and form.
- Searchable scans (scan + invisible OCR text, render mode 3) counted as digital and got a yellowish page: only
  painted text counts now. Scans stored as several image strips are recognised (large images are summed).
- Converted images keep `/OC` (hidden layers stayed hidden), `/StructParent`, `/Interpolate`, `/Intent`.
- Indexed colour spaces start with lookup entry 0, not black. A warning says that the dark copy of a protected PDF
  has no password.

**DOCX**: an existing white page colour is replaced; the default text colour goes into `rPrDefault` in schema order
(and docDefaults/rPrDefault/rPr are created when missing); Word 2010+ `w14:textFill`/`textOutline` colours,
theme system colours (`sysClr`), SmartArt parts and VML `fillcolor`/`strokecolor` are recoloured.

**App**
- Preview: page-number field ("go to page") and ←/→/PageUp/PageDown; "Full width" toggle; "Open the dark PDF in a
  new tab" (browser viewer: zoom, search); pages flipped quickly render only the page you stop on; re-rendered
  sharp after resizes/rotation; recovers after the preview worker crashed.
- Phones: a vertical swipe over the before/after slider scrolls the page (it was swallowed); horizontal drag or tap
  moves the divider.
- Outdated results: the Download button says it is the version made with the previous settings, the ZIP only
  contains up-to-date files, and a note asks to press Convert. Re-choosing a page's default mode no longer marks the
  file as changed.
- "Leave page?" warning during a conversion or with results not downloaded; Cancel works while a large file is
  being read; a cancelled failed file keeps its error; custom colours are remembered.
- ZIP is built in a worker (no UI freeze); download links live 60 s (slow/iOS downloads).
- Folders can be dropped (read recursively), files pasted with Ctrl+V, "Clear" removes all files, "converting 2 of 5"
  and progress in the tab title.
- Accessibility: status announcements (converted / failed / password), named progress bars, visible text no longer
  replaced by aria-labels, small grey text raised to AA contrast, reduced-motion respected, dismissable notices.

**PWA / build**
- "Works offline after the first visit" was not true: the workers and the 10 MB WASM were only cached once used.
  The build now writes `dist/sw.js` from `sw/sw.js` with every app file (precached on install) and a content-hash
  version (old caches deleted on each deploy, so the cache no longer grows). A new version waits and the page offers
  "Update". Page requests time out after 3 s to the cached copy; only complete (200) responses are cached.
  Tested: offline reload with the server stopped, then a conversion and preview, all from the cache; update banner
  and cache clean-up after a rebuild.
- Content-Security-Policy meta tag (build only); conversion, preview and ZIP tested under it.
- `licenses.txt` built from the shipped libraries' licence files (MuPDF AGPL, fflate/React MIT); "Source code" links
  to the deployed commit.
- CI on pull requests (`check.yml`: build + `tools/smoke.mjs`, a sample-free engine test of 12 checks). The deploy
  workflow runs the smoke test too.
- Manifest: `id`, `lang`, `file_handlers` ("Open with" for the installed app, via `launchQueue`); `color-scheme`,
  Open Graph and canonical tags. Old tools fail with a clear message instead of hanging (`e2e.mjs` takes any sample).

Not done (backlog): converting inline images; a spatial index for very dense pages (40k objects ≈ 10 s).
Not tested: DOCX output in Microsoft Word; swipe gestures on a real phone (logic only, mouse-emulated here).

## Stage 4 — Third audit (2026-12-20)

Checked by converting generated test files (reportlab report with tables, forms and annotations, Word
table styles via python-docx + LibreOffice, a diagram and a photo, a 6-page tinted scan) and by using
the live site (desktop and narrow window).

Engine
- **Annotations and form fields** (`src/engine/annots.js`): appearance streams of converted pages are
  rewritten like forms (new objects, originals kept for kept pages). Multiply/Darken appearances
  (highlights, highlighter pens) are drawn with Screen and a colour that turns the page background into
  a dimmed tint, so the text underneath stays light. `/DA`, `/MK` and FreeText `/DS` are mapped so a
  field edited in a viewer stays dark. Before: typed comments black on dark, white boxes, white fields.
- **Images are converted on use** (in the rewriter's `Do`) and drawn under a new name (`<name>_dkI`).
  Before, every image in a page's resources was converted and replaced in that dictionary: with a shared
  resources dictionary a Keep/cover/already-dark page showed converted images. Cache key: image + mode.
- **Text on kept dark surfaces keeps its colour** (white on a dark header row stayed #A1A1A1 before).
- **DOCX**: dark shading keeps its colour (`mapSurface`); text on a kept fill keeps its colour and light
  text on any fill stays light, decided from cell/paragraph/run shading and from table styles and their
  conditional parts. Before: white header text became #8C8C8C on a lightened fill (~1.4:1).

App
- "Fit page to screen" counts both preview toolbars (`--fit-h`); before, ~40 px of the page or the page
  controls were cut off on desktops.
- Preview worker waits for MuPDF (`ready`), like the conversion worker.
- File list and Convert button right below the drop zone; batch counter counts the batch; locked files
  no longer read "All converted"; arrow keys work in the option groups.
- `tools/e2e.mjs` uses the first PDF given; debug logging removed from the engine.

Checks: `npm run build`, `npm run smoke` (new checks for shared resources, header text, annotations and
DOCX tables), `tools/regress.mjs` on the generated files (text and links unchanged), bench on a 320-page
file (same time as before, 1.4 s). Not run: `tools/e2e.mjs` (no browser could be installed in this
environment); the UI changes were checked by type-check and build only.

## Stage 4 — Fourth audit (2026-12-24)

Every finding was reproduced with a generated file before fixing; `tools/smoke.mjs` covers them (41 checks).

Engine (PDF)
- **Forms:** text without its own colour stayed black (the caller's colour was set after `Do`); a form repeated on
  later pages lost its shapes for the contrast check; dark cards inside forms were inverted; a form that draws itself
  recursed without end.
- **Layered (MRC) scans** became one flat rectangle: the ink layer lost its mask. It is now recoloured with its mask.
- **Transparent images** were judged by their hidden (black) pixels: black line art stayed black. White artwork and
  drop shadows are left as they are. Paper is also found inside a frame.
- **Tiling patterns** are converted; uncoloured ones keep their colour. **Inline images** are converted.
- **Spot colours** use their tint transform (`functions.js`: function types 0, 2, 3, 4).
- **Multiply/Darken** in page content: Screen or Normal is used, chosen per paint.
- One damaged image or page no longer fails the document (warning instead). Documents are freed after errors.
- Pages sharing a resources dictionary no longer overwrite each other's converted images (Auto + Invert).

DOCX: dark shapes with light text stay as designed; transparent PNGs; main part with another name; clear message for
.doc / encrypted files; `displayBackgroundShape` in schema order.

App: a new conversion worker after an engine failure; the service worker caches a page and files of the same version.

Checked: build, smoke, a 150-page generated PDF (text identical, same speed as before), and in a browser: batch with a
broken file, password, preview, offline reload + conversion. Not tested: real sample documents, Microsoft Word,
`tools/e2e.mjs`, a real phone, a real service-worker update after a deploy.

## Features and engine limits (2026-12-24)

App: live preview of the visible page, page lists ("1-5, 10") for Auto/Keep/Invert, zoom, thumbnails, search, Word preview
(docx-preview), saved custom themes with link colour, brightness / contrast / photo sliders, compression, output password,
memory saver with a warning for large files, files and results in IndexedDB (7 days, never passwords).

OCR: Tesseract.js 7 (Bangla, English; integer models), self-hosted. Only pages without any text are read, from the original
page at about 300 dpi. The text goes into the PDF as an invisible form, mapped through the page transform (rotation works).

Formats: PPTX, XLSX, EPUB, PNG, JPEG.

Engine: text widths are tracked, and a string is judged by its first, middle and last letter; Type3 glyph colours;
gradients of every type; pale photos on scanned text pages with an exact outline (a rectangular photo no longer keeps the
whole page light); grid indexes; originals that nothing draws are removed from the file (images were stored twice since
the 4th audit).

| Generated test | Before | After |
|---|---|---|
| 1 page, 40,000 objects (two runs at once) | 9.3 s | 7.2 s (2.1 s alone) |
| 150 text pages | 2.3-2.4 s | 1.6-2.3 s |

Checked: build, `tools/smoke.mjs`, and in a browser with generated files: all of the above, a Bangla scan (recognised,
found by search), refresh, cancelling OCR, phone-size layout, and with the server stopped: reload, conversion and OCR. Not tested: real documents, Word / PowerPoint / Excel,
a real phone, memory limits, `tools/e2e.mjs`, regression on samples.

## Real books: textbooks and old scans (2026-12-24)

Ten real PDFs: six national textbooks (118-310 pages; in five of them all letters are outlines) and four scanned Bangla books.

Found and fixed:

- **Invisible paragraphs.** Flattened pages draw a whole paragraph as one black path, or as one black pixel stretched and
  clipped to the shapes of the letters. Both stayed black. Single-colour images are now paint (`paintFlat`), a path that
  leaves most of its box free is lettering, and pictures seen through letters are converted.
- **CMYK colours were neon** (naive formula). A 9x9x9x9 table made once with MuPDF's own profile is interpolated.
- **Outlined letters** are kept as readable as text: white ones stay white on banners, dark red ones are lightened.
  Backdrops use the real shape and the clip, not the bounding box.
- **Pictures:** skies, faces, white hair and clothes no longer turn dark; white around a cut-out object turns dark; soft edges
  no longer leave halos everywhere; labels inside drawings are converted completely.
- **Covers** made of shapes and one large picture were taken for scans.
- **Speed:** scan processing takes half the time with identical pixels (8 pages compared); saving a textbook 10 s instead of 36 s
  (compression effort 50, about 5 % larger).
- **Photo plates** (several photos with captions on one page) used to stay light as a whole. Now each photo is found by
  its darkness or halftone texture (a sky can be as light as the paper, but blank paper has no texture), gets four
  straight, possibly skewed sides, and only the paper and captions are converted. Library stamps that touch photos,
  dark scan borders and white areas inside photos are handled. Coloured covers with a white label stay whole, and
  darkened paper corners are no longer taken for photos.
- **OCR:** plates without text gave random letters; pages recognised with less than 40 % confidence get no text layer.

Every page was compared by machine: cells with strong contrast in the original and none in the copy are reported.

## UI audit

Used every flow in the browser at phone, tablet and desktop width with files of every format.

- **Phone:** the preview was below all settings, about three screens away from the theme it shows. Order is now files, preview, settings.
- **After converting** the main button was a disabled "All converted". It now downloads the file, or all of them as a ZIP.
- **Failed files** were tried again on every Convert and counted in "Convert 2 files". They are now tried again only when the settings change or with "Try again" on the file.
- A file that is already in the list is not added twice.
- Files dragged over the page show where they can be dropped (anywhere).
- "Reset all settings" (saved themes are kept).
- The tab title says when a conversion finished in the background.
- More than six files: the list scrolls by itself, so the Convert button stays near.
- Smaller things: search bar on phones, 36 px touch targets, "slides" for presentations, the Word preview no longer says a damaged file can still be converted.

## Engine audit with built files

About a hundred small hand-built PDFs, one per feature (text render modes, CMYK, Separation, DeviceN, Indexed, Lab,
ICC, blend modes, soft masks, all shading types, stencil and indexed images, nested forms, page boxes, rotation,
UserUnit, split content streams), a file with every kind of document structure, encryption of every strength,
damaged files, and a Word file with every colour attribute. Structure survives unchanged: outline, named
destinations, page labels, links, form fields and values, attachments, XMP and Info, layers, tags.

Fixed:
- Black text on a box that keeps a bright colour (a yellow marker) became mid grey. It stays black now.
- A FreeText comment without an appearance stream kept its white box under light text. /C and /IC are mapped.
- DOCX: a black highlight turned light; an underline with its own colour stayed black; a file without
  settings.xml or styles.xml showed no page colour or kept black text. Both parts are added when missing.

- A PDF cut off inside its closing table (an interrupted download) was refused. The broken tail is cut after
  the last complete object and MuPDF rebuilds the table; the preview does the same.
- EPUB: hsl() colours, all CSS colour names, system colours (windowtext, canvas) and the old HTML attributes
  (body text/link/vlink, bordercolor, hr color) were not recoloured. Shadows are no longer mapped (a dark shadow
  became a glow).
- XLSX: a workbook without styles.xml stayed light although it was reported as converted; it gets a plain style
  sheet. Formatted text inside a cell without a colour of its own stayed black.
- Word preview: CSS zoom left the page colour unpainted and cut text off; it is scaled with a transform and
  follows the width now.

## Page choice, merge, more formats, light output (2026-12-25)

- **Pages.** `options.pageEdits` (1-based): `remove`, `rotate` (added to /Rotate), `keep` (areas as fractions of
  the page as shown before the turn). Removed pages are dropped with `rearrangePages`, which also drops their
  bookmarks and links; removing every page is refused (`no-pages`). A kept area draws the original content again
  as a form XObject, clipped to the area over white. The page resources must be an indirect object for that: a
  dictionary written into both the page and the form is renumbered twice on save and the form comes out empty.
- **Preview.** Turn, leave out and "keep an area" (drawn on the page) per page; "Leave out" and "Only these" for a
  list of pages. The converted file has fewer pages than the original, so the preview maps the page numbers.
- **Light.** `options.direction: "light"`: pages that are mostly dark are drawn through an inverting group with
  the original luminosity kept for colours; photo-like images are drawn again unchanged. Pages that are light
  already are kept. The text is in the file twice.
- **Light themes.** Sepia, Soft Paper, Green Tint. `adjustTheme` handles light papers.
- **Text files.** TXT, Markdown and HTML become a dark HTML page (`text.js`). MuPDF's HTML engine was tried for a
  direct PDF and rejected: it has no Bengali or Arabic glyphs. The preview has "Save as PDF" (print dialog).
- **Pictures.** WebP, AVIF, GIF, BMP and HEIC are decoded by the browser and taken as PNG when they are added.
- **Merge.** `merge.js` grafts the pages of the converted PDFs, puts pictures on A4-fitted pages and writes one
  bookmark per file. Other formats are skipped with a notice.
- **Word → PDF.** "Save as PDF" in the Word preview prints the drawn pages from a hidden frame.
- **Excel and PowerPoint preview.** `officePreview.ts` turns the sheets and slides into simple HTML, shown in a
  frame without scripts. Colours, text and positions only.
- **Share menu.** `share_target` in the manifest; the service worker keeps the files in a cache of the device and
  the app takes them from there.
- Checked: smoke checks for all of the above; in the browser at desktop and phone width with generated files.
  Not checked: a real phone (share menu, HEIC), the print dialog itself, Office files made by Office.

## Interface redesign (2026-12-25)

- One look for the whole page: warm near-black surfaces, a single amber accent, thin lines in place of boxes inside
  boxes, tighter corners, and a serif (system fonts only) for the few large words. The colours are set once in
  `src/index.css` (`@theme`): the zinc and amber scales are replaced there, so every component follows.
- Settings are one panel with four parts that open and close (Theme, Pages and pictures, Output file, This
  device). A closed part says what is chosen inside; which parts are open is remembered.
- Theme picker: the chosen theme is shown as a piece of a page (name, sample text, link, contrast), with the
  sliders applied. The 18 themes are rows of paint chips by family (`family` in `themes.js`).
- Files: a slim "add files" row, rows with a file tag in the colour of the format, the action button in a footer.
- Preview: grouped toolbar, the tools for many pages behind "Several pages", an empty state that shows a light and
  a dark page.
- Checked in the browser at 1280 px and 375 px: no sideways scrolling, every control at least 32 px high.

## Phone and desktop layout (2026-12-25)

- Phones: the next step (Convert, Download, Cancel) is a bar at the bottom of the screen; the preview toolbars
  take four rows instead of six; touch devices are asked to choose files, not to drop them.
- From 768 px up the page itself does not scroll: the side panel and the preview scroll on their own and the
  action button is pinned under the panel. The theme chips are three short rows (two families side by side), the
  sliders are folded behind "Brightness and contrast", and the parts of the settings open one at a time
  (`<details name>`; older browsers simply allow several open).

## Maps as drawings, and a faster image path (2026-12-25)

- Maps and line drawings on white were taken for "a photo on paper": their outline closes off white land that the
  paper mask (filled from the border) cannot reach, so the land stayed white with a glow around it. `classify()`
  now has `lineDrawing()`: when much of what is not paper is white all the same, and what is left after taking
  every white pixel away is only thin lines or flat colour, the picture is a drawing. Over the ten sample books
  66 of 1604 images change class; all 66 were looked at and are drawings (maps, atoms, lab apparatus, lenses).
- Where the time goes (profiled): in textbooks more than 80 % is image work, in scans half is `processScan` and
  a third is MuPDF's JPEG writer (progressive, not adjustable from JavaScript).
- Faster with the same output: `downscale()` looks its columns up instead of dividing; `transform()` reuses the
  small copy `classify()` has just made and makes no second one when the pixels stay as they are; drawings do
  not look up the colour of a pixel that equals the one before; `processScan` works out the paper colour across
  the width once per pair of map rows. Every sample book was converted with the engine before and after these
  changes: the files are equal byte for byte except the random file ID.
- Not done: several workers at once. The engine is synchronous and one conversion fills one core; using more
  cores needs helpers that prepare images ahead (each with its own copy of the file), so memory use grows.

## Handoff — how to continue

Status: feature-complete v1 (digital PDF, scanned PDF, DOCX -> dark DOCX, 18 themes + custom, per-page
Auto/Keep/Invert, preview, batch/ZIP, offline PWA). All code is in this repository; `main` is the deploy branch.

Setup and checks:

```bash
npm install
npm run dev                      # web app on http://localhost:5173/dark-pdf-converter/
npm run build                    # type-check + production build into dist/
node tools/regress.mjs samples   # convert every PDF in samples/, verify text and links are unchanged
node tools/e2e.mjs               # browser test against `npx vite preview` (needs Playwright + samples)
```

`samples/` is git-ignored on purpose (private test documents). Recreate it locally with your own files
(the e2e test uses every PDF/DOCX there and previews the first PDF).

Code map: engine `src/engine/` (pdf.js, docx.js, rewrite.js, tokenizer.js, color.js, images.js, scan.js,
themes.js), workers `src/worker/`, UI `src/App.tsx` + `src/components/`, offline `sw/sw.js`,
deploy `.github/workflows/deploy.yml`, tools `tools/`.

Possible next steps: transparency groups/blend modes in page content, Type3 glyph
colours, tiling patterns, OCR text layer (tesseract.js), better photo detection inside scanned text pages,
memory reduction for very large scanned books on phones.

## Helper workers for large computers (2026-12-25)

- The engine prepares an image (`prepareImage`, reads only) and puts it into the file (`placeImage`) in two
  steps. `convertPdfSteps` converts page by page; with `pages` and `collect` it only prepares the images of
  some pages, with `imageCache` it takes prepared images instead of making them.
- `helper.worker.ts`: the conversion worker starts helpers that prepare the images of every n-th page on
  other cores, and waits before each page for the helper that has it. What a helper does not deliver is made
  by the conversion worker itself.
- Same file: all checks of `tools/parallel-check.mjs` that were run (three textbooks and one scanned book,
  3 helpers) gave the same bytes except the random file ID; in the browser the file with 3 helpers and the
  file on one core had the same bytes too. The other sample books and compression were not checked.
- Speed, measured on a laptop with 4 cores / 8 threads (English Class 5, built site, quiet computer):
  one core 16.1 s and 16.1 s; 3 helpers 16.5 s; 4 helpers 12.4 s and 15.3 s. So about the same there, at
  times a little faster. Earlier runs on the dev server while other jobs were running gave 31.7 s on one
  core and 35 to 37 s with helpers: threads that run next to each other on four busy cores slow each other.
- If anything unexpected happens with helpers (workers cannot start, an error, no memory), the file is
  converted on one core instead; a helper that sends nothing for 30 seconds is given up and its pages are
  prepared by the conversion worker. Checked in the built site by making the helper path fail on purpose:
  the conversion finished with the same bytes.
- So helpers are used only from 12 threads and 8 GB up, never on touch devices, with the memory saver, when
  making a PDF light, or for files under 1 MB or over 300 MB. **Not measured on such a computer**: whether it
  is faster there is unknown. Everything else converts on one core exactly as before.

## Fifth audit (2026-12-30)

Six rounds over the whole code, each with a fresh look at the fixes of the rounds before. Issues found per round: 34,
about 95, 34, 31, 18, 21. All were fixed except those under "Left open". The audit was closed by the owner after round 6;
no round came back empty.

**PDF**
- Text is judged by what it really stands on: outlined letters, icons, white discs and panels on dark banners, forms that
  paint with the caller's colours, marks and signs on bright panels. One colour of a chart stays one colour, whatever
  the size of the bar.
- Scans: text next to a large photo is no longer kept as a photo (up to half of such a page stayed bright: 16 of 18
  combinations of size and spacing before, none now), and the black edges of photocopies become part of the page.
- Annotations without an appearance, damaged files with missing pages (reported, and the preview, search and OCR text
  stay on the right page), maps with many shapes (40,800 polygons: 25 s before, 6 s now).

**Office files and web pages**
- Slides, Word and Excel: text goes by the shape, photo, group, table style, layout or master it lies on; cover pages,
  letterheads and side bars; slides that keep their background; slides of LibreOffice without a background; faint
  pictures; text shadows and hidden fills of old files; Hancom workbooks; EMF/WMF pictures on white paper.
- Web pages and e-books: text on a bright box that another rule of the style sheet gives, CSS variables, `@layer`.

**App**
- Failed text recognition can be tried again; files that are opened with or shared to the app are shown and not listed
  twice; WebP and HEIC pictures under a .jpg name; tables in the PowerPoint preview; results of several tabs, stored
  results, cancelling and previews that fail.

**Checks:** type check, build, `tools/smoke.mjs` (with new checks for the above), 904 random texts in the Word theme (0
unreadable, 125 on the version before), rendered before/after pictures in LibreOffice and MuPDF. In round 6, before its
fixes: about 660 real Office files, 227 e-mail templates and 15 e-books. The app was run in a simulated browser.

**Not checked:** the interface in a real browser or on a phone, Microsoft Office, Acrobat, `tools/e2e.mjs` and
`tools/regress.mjs` with the owner's samples, links in the text preview on Safari, helper workers in a browser.

**Left open**
- Scatter plots made of thousands of overlapping marker forms: the picture is right, but the file grows (15,000 markers:
  128 KB to 3.6 MB).
- A bordered table inside a picture of a whole document page stays white.
- Word: black text typed over a bright shape behind the text. Bootstrap 5 alerts reach a contrast of 3.2 to 4.3 only.
- A 3 MB web page takes about 3 s (0.2 s before), because its style rules are now followed.
- On purpose: white text on a white page of a PDF becomes visible.

## Interface check in a real browser (2027-01-02)

The interface was run in Chromium for the first time (dev server, generated files, at 1280, 768 and 375 px).

**Fixed**
- A file that waits for its password no longer blocks "Download all" for the files that are ready; the button that
  was greyed out ("Enter the password above") now leads to the password field.
- A damaged PDF was called an "unsupported file type"; empty files get a message of their own.
- Dropped folders: one unreadable file ended the reading of the whole folder, and a folder without usable files gave no
  message. Long lists of rejected files are shortened.
- The drop hint is kept 600 ms after the last `dragover` (200 ms is shorter than the interval some browsers use).
- Ctrl+F with the search open goes to the search field, not to the browser's own search.

**Changed**
- Undo for a removed file (10 s). The password can also be entered in the preview. The whole drop zone opens the
  file dialog. A thin line shows that a page is being drawn.
- The preview toolbar follows the width of the preview (container queries): it broke into three rows on tablets.
- Slim scroll bars; the side panel lines up with the button below it; the before/after labels leave with their side.

**Not checked:** Firefox, Safari, real phones, dropping a real folder, `tools/e2e.mjs` (no Playwright) and
`tools/regress.mjs` (no samples).
