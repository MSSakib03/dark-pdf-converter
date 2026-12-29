# Dark PDF Converter

Convert PDF, scanned PDF, Word, PowerPoint, Excel, EPUB, text and image files to **Dark Mode** — free, private, and entirely in your browser.

**Live:** https://mssakib03.github.io/dark-pdf-converter/

- **Not a colour inverter.** Every element is recoloured by its role: page background, body text, coloured text,
  table shading, borders, gradients, diagrams, photos and scanned pages each get their own treatment.
- **Text stays text.** Digital PDFs are rewritten at the vector level: text remains selectable and searchable,
  links and bookmarks keep working, fonts (including Bangla and other complex scripts) are untouched.
- **Photos keep their colours.** Diagrams and white image backgrounds turn dark; photographs are preserved.
- **Scanned books look natural.** Yellowed paper, uneven lighting and bleed-through are cleaned up; ink becomes
  light, coloured stamps and handwriting keep their hue, covers are kept as pictures.
- **Word documents** are converted to a dark DOCX: colours change, the layout stays exactly as in Word.
- **More formats.** PPTX, XLSX and EPUB stay in their format with dark colours; JPG and PNG pictures of pages and
  diagrams turn dark, photos are left alone. WebP, AVIF, GIF, BMP and (where the browser can open it) HEIC
  pictures are taken as PNG. Text, Markdown and HTML files become a dark web page.
- **Choose the pages.** Leave pages out, convert only some ("1-5, 10"), turn a page, or draw a box around a part
  that must stay as in the original (a photo, a chart, a stamp).
- **Merge.** The converted PDFs and pictures as one PDF, in the order of the list, with a bookmark per file.
  Links, comments and the bookmarks of the files stay; filled form fields become part of the page.
- **Back to light.** A dark PDF can be made white again for printing; photos stay as they are.
- **Save as PDF.** Word documents and text files can be printed to a dark PDF with the print dialog of the browser.
- **Share menu.** Once installed on a phone, files can be sent to the app from the share menu of other apps.
- **Live preview.** The page you look at is converted with the current settings before you convert the file. Zoom,
  thumbnails and text search included; Word, Excel and PowerPoint files have an approximate preview.
- **Searchable scans (OCR).** Optional Bangla and English text recognition adds hidden text to scanned pages.
- **18 themes + your own** (15 dark, 3 light paper tones for the day), saved by name, with link colour, brightness, contrast and photo brightness.
- **Per-page control.** Pages can be set to *Auto*, *Keep* or *Invert*, one by one or as a list ("1-5, 10").
- **Output options.** Smaller files (images at 150 or 100 dpi), a password for the dark PDF, a memory saver for phones.
- **Survives a refresh.** Files and results are kept in the browser for up to 7 days (can be turned off).
- **Works offline** after the first visit (every app file is cached on install; text recognition after its first use) and can be installed as an app (PWA)
  on phones and desktops; the installed app can open files directly ("Open with").
- **Private by design.** No uploads, no server, no tracking. Processing runs locally with WebAssembly
  ([MuPDF](https://mupdf.com/)) inside Web Workers.

## Run locally

Requirements: [Node.js](https://nodejs.org/) 20 or newer.

```bash
git clone https://github.com/MSSakib03/dark-pdf-converter.git
cd dark-pdf-converter
npm install
npm run dev
```

Open the address printed in the terminal (normally http://localhost:5173/dark-pdf-converter/).

Production build:

```bash
npm run build
npm run preview
```

### Command line

The same engine can be used from the terminal:

```bash
node tools/cli.mjs input.pdf output-dark.pdf word
```

Run it without arguments to see all options. Theme ids: `word`, `amoled`, `deep-black`, `dark-gray`, `standard-gray`, `charcoal`, `soft-dark`, `warm-dark`,
`sepia-dark`, `cool-dark`, `blue-dark`, `midnight`, `green-dark`, `high-contrast`, `night-red`, and the light paper tones `sepia`, `soft-paper`, `green-tint`.

## How it works

| Input | Method |
|---|---|
| Digital PDF | Content-stream rewrite with graphics-state tracking. Colours are mapped in OKLab by role; text is contrast-checked against what is actually underneath it (shapes, images, gradients). Already-dark pages are left as they are. |
| Images in PDFs | Classified as diagram / photo-on-paper / photo. Diagrams are remapped, paper backgrounds inside illustrations become dark, photos are kept. |
| Scanned PDF | Paper and illumination map → normalisation → soft ink mask → theme colours. Coloured ink keeps its hue; covers and photos are kept, the paper around photos turns dark. |
| PPTX | Theme colours with their tints are resolved, mapped by role and written as explicit colours. Slides and shapes that are dark by design stay. |
| XLSX | Every cell style gets the dark background, readable text and faint grid lines; conditional formats and charts too. |
| EPUB | Colours in style sheets and pages are remapped; the text still reflows. |
| DOCX | Run colours, shading, borders, highlights, theme colours, page background and embedded images are recoloured in the document XML. |

Development notes and measurements are in [DEVLOG.md](DEVLOG.md); a complete project handoff (architecture, rules, checks, backlog) is in [AI_HANDOFF.md](AI_HANDOFF.md).

## Known limitations

- Digital signatures become invalid after conversion (the content changes). A warning is shown next to the converted file.
- DOCX → dark PDF goes through the print dialog of the browser ("Save as PDF" in the preview): the pages are the
  approximate preview, not Word's own layout. For the exact layout, export a PDF from Word and convert that PDF.
- Text, Markdown and HTML files become a dark HTML page, not a PDF (the PDF engine has no Bengali or Arabic font);
  "Save as PDF" prints it. Markdown: headings, lists, quotes, code, links, tables, bold and italic.
- A PDF made light again has its text twice in the file (searching finds each hit twice). Bright drawings on a dark
  page turn dark, as text does.
- The share menu needs the installed app and a browser that supports it (Chrome and Edge on Android); it was
  tested in a simulation, not on a phone. HEIC pictures open only where the browser can decode them (Safari).
- Very faint photos inside scanned text pages can still be missed; set such a page to *Keep*.
- Flags and logos drawn as shapes are recoloured like other drawings (white parts turn dark); set such a page to *Keep*.
- The Excel and PowerPoint previews are simple: no charts, number formats, fonts or effects, and at most 200 rows
  and 30 columns of a sheet. Old Office files (.doc, .ppt, .xls) and DRM-protected e-books are not supported.
- Text recognition makes mistakes, more with poor scans, and does not read handwriting.
- Results of password-protected PDFs are not kept after a refresh.
- Very large documents depend on the memory of your device. Measured in Node on a desktop CPU: a 350-page
  digital PDF takes about 30 s (peak ~760 MB), a 128-page scanned book about 2.5 min (peak ~720 MB).
  Large scanned books may fail on phones with little RAM; use a computer for those.

## Deploying your own copy

The site is a static build. Pushing to `main` runs `.github/workflows/deploy.yml`, which builds the site and
publishes it to GitHub Pages (Settings → Pages → Source: **GitHub Actions**). If the repository has a different
name, set `BASE_PATH=/<name>/` for the build.

## License

[GNU AGPL-3.0-or-later](LICENSE). The PDF engine uses [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js)
(AGPL-3.0). If you host a modified version, you must offer its source code to your users.
