// Text files (TXT, Markdown, HTML) -> one dark web page. The page keeps the text as text, reflows on any
// screen and uses the fonts of the device, so every script is shown (MuPDF has no Bengali or Arabic font).
// A PDF is made from it with the browser's own "Save as PDF".

import { decodeText, htmlRecolorer } from "./css.js";
import { ConversionError } from "./errors.js";

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Markdown inside one line: code, links, images, bold, italic, strike-through. */
function inline(text, refs = new Map()) {
  const keep = [];
  const hold = (html) => `\u0001${keep.push(html) - 1}\u0001`;
  const quoted = (v) => v.replace(/"/g, "&quot;"), URL = '((?:[^()\\s]|\\([^()\\s]*\\))+)(?:\\s+(?:"[^"]*"|\'[^\']*\'))?';
  let s = text.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, _q, code) => hold(`<code>${esc(/^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code)}</code>`)).replace(/\\([!-/:-@[-`{-~])/g, (_, c) => hold(esc(c)));
  s = esc(s)
    .replace(new RegExp(`!\\[([^\\]]*)\\]\\(${URL}\\)`, "g"), (_, alt, url) => hold(`<img alt="${quoted(alt)}" src="${url.replace(/"/g, "%22")}"/>`));
  // [text][name] and [name], with the address given elsewhere: "[name]: https://..."; pictures first, which can be links
  const address = (name) => refs.get(name.replace(/\u0001(\d+)\u0001/g, (_, n) => keep[Number(n)].replace(/^<code>([\s\S]*)<\/code>$/, "`$1`")).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim().toLowerCase());
  if (refs.size) s = s
    .replace(/!\[([^\[\]]*)\](?:\[([^\[\]]*)\])?(?![(:])/g, (m, alt, name) => { const url = address(name || alt); return url ? hold(`<img alt="${quoted(alt)}" src="${esc(url).replace(/"/g, "%22")}"/>`) : m; })
    .replace(/\[([^\[\]]+)\](?:\[([^\[\]]*)\])?(?![(:])/g, (m, label, name) => { const url = address(name || label); return url ? `[${label}](${esc(url)})` : m; });
  s = s
    .replace(new RegExp(`\\[([^\\]]+)\\]\\(${URL}\\)`, "g"), (_, label, url) => (/^(https?:|mailto:)/i.test(url) || !/^[a-z][\w+.-]*:/i.test(url) ? hold(`<a href="${url.replace(/"/g, "%22")}">`) + label + hold("</a>") : label))
    .replace(/&lt;(https?:\/\/(?:[^\s&]|&amp;)+)&gt;/g, (_, url) => hold(`<a href="${url}">${url}</a>`))
    .replace(/\*\*\*(?=\S)([^*]*?\S)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
    .replace(/(^|[^\w*])(\*|_)(?=\S)([^*_]*?\S)\2(?![\w*])/g, "$1<em>$3</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  // code inside a link is held twice
  for (let k = 0; k < 3 && s.includes("\u0001"); k++) s = s.replace(/\u0001(\d+)\u0001/g, (_, n) => keep[Number(n)]);
  return s;
}

/** Columns of white space at the start of a line (a tab goes to the next multiple of four). */
const indentOf = (line) => { let n = 0; for (const c of line) { if (c === " ") n++; else if (c === "\t") n += 4 - (n % 4); else break; } return n; };

/** Cells of a table row, without the outer bars. */
const parts = (l) => l.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/);
/** A small Markdown reader: headings, paragraphs, lists, quotes, code blocks, tables, rules. */
export function markdownToHtml(md, refs = new Map()) {
  const out = [];
  let code = null; // definitions inside a code block are code
  const lines = md.replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n").filter((l) => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
    if (fence && !code) code = fence; else if (fence && fence[0] === code[0] && fence.length >= code.length) code = null;
    const d = code ? null : /^ {0,3}\[(?!\^)([^\[\]]+)\]:\s+<?([^\s<>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*$/.exec(l);
    if (d && !refs.has(d[1].trim().toLowerCase())) refs.set(d[1].trim().toLowerCase(), d[2]);
    return !d;
  });
  const line1 = (t) => inline(t, refs);
  let i = 0;
  const list = (indent) => { // consecutive items of one list, nested ones by indentation
    const ordered = /^\s*\d+[.)]\s/.test(lines[i]);
    const start = ordered ? parseInt(lines[i], 10) : 1;
    let html = !ordered ? "<ul>" : start === 1 ? "<ol>" : `<ol start="${start}">`;
    while (i < lines.length) {
      const m = /^(\s*)(?:[-*+]|\d+[.)])(?:\s+(.*))?$/.exec(lines[i]), deep = indentOf(lines[i]);
      if (!m || deep < indent) break;
      if (deep <= indent + 1 && /^\s*\d/.test(lines[i]) !== ordered) break; // another kind of list starts
      if (deep > indent + 1) { html = html.replace(/<\/li>$/, "") + list(deep) + "</li>"; continue; }
      const item = m[2] ?? "", task = /^\[([ xX])\]\s+(.*)$/.exec(item);
      html += `<li>${task ? (task[1] === " " ? "\u2610 " : "\u2611 ") + line1(task[2]) : line1(item)}`;
      i++;
      while (i < lines.length && lines[i].trim() && !/^\s*(?:[-*+]|\d+[.)])\s/.test(lines[i]) && /^\s+/.test(lines[i])) html += " " + line1(lines[i++].trim());
      html += "</li>";
    }
    return html + (ordered ? "</ol>" : "</ul>");
  };
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if ((m = /^\s*(`{3,}|~{3,})/.exec(line))) { // closed by at least as many of the same sign
      const code = [], close = new RegExp(`^\\s*${m[1][0]}{${m[1].length},}\\s*$`);
      for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
    } else if ((m = /^\s{0,3}(#{1,6})(?:\s+(.*))?$/.exec(line))) { out.push(`<h${m[1].length}>${line1((m[2] ?? "").trimEnd().replace(/(?:^|\s)#+$/, "").trim())}</h${m[1].length}>`); i++; }
    else if (indentOf(line) >= 4) { // code by indentation
      const code = [];
      for (; i < lines.length && (indentOf(lines[i]) >= 4 || !lines[i].trim()); i++) code.push(lines[i].replace(/^(?: {4}| {0,3}\t)/, ""));
      while (code.length && !code.at(-1).trim()) code.pop();
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push("<hr/>"); i++; }
    else if (/^\s*>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      // a paragraph in it can go on without the sign
      if (quote.at(-1).trim() && !/^\s*(?:[#>|`~]|[-*+]\s|\d+[.)]\s)/.test(quote.at(-1))) while (i < lines.length && lines[i].trim() && !/^\s*(?:[#>|`~<]|[-*_+]{1,3}(?:\s|$)|\d+[.)]\s)/.test(lines[i])) quote.push(lines[i++]);
      out.push(`<blockquote>${markdownToHtml(quote.join("\n"), refs)}</blockquote>`);
    } else if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) out.push(list(indentOf(line)));
    else if (line.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? "") && parts(line).length === parts(lines[i + 1]).length) {
      const cells = (l) => parts(l).map((c) => line1(c.trim().replace(/\\\|/g, "|")));
      let html = `<table><thead><tr>${cells(line).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`;
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) html += `<tr>${cells(lines[i]).map((c) => `<td>${c}</td>`).join("")}</tr>`;
      out.push(html + "</tbody></table>");
    } else if (/^(=+|-+)\s*$/.test(lines[i + 1] ?? "") && line.trim()) { const h = lines[i + 1][0] === "=" ? 1 : 2; out.push(`<h${h}>${line1(line.trim())}</h${h}>`); i += 2; }
    else {
      const para = [];
      do para.push(line1(lines[i].trim().replace(/\\$/, "")) + (/ {2,}$|\\$/.test(lines[i]) ? "<br/>" : "")); while (++i < lines.length && lines[i].trim() && !/^\s{0,3}(#{1,6}\s|>|```|~~~|(?:[-*+]|\d+[.)])\s)/.test(lines[i]));
      out.push(`<p>${para.join("\n")}</p>`);
    }
  }
  return out.join("\n");
}

/** The style of a page made from plain text or Markdown, in the colours of the theme. */
function sheet(r, hex) {
  const mix = (t) => hex(r.mapper.bg.map((v, i) => v + (r.mapper.text[i] - v) * t));
  return `body{max-width:46rem;margin:0 auto;padding:2rem 1.25rem;font:1rem/1.65 system-ui,-apple-system,"Segoe UI","Noto Sans","Noto Sans Bengali",sans-serif;overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{line-height:1.3;margin:1.6em 0 .6em}h1{font-size:1.9rem}h2{font-size:1.5rem}h3{font-size:1.25rem}
pre,code{font-family:ui-monospace,Consolas,"Noto Sans Mono",monospace;font-size:.92em}code{background:${mix(0.1)};padding:.1em .3em;border-radius:.25em}
pre{background:${mix(0.08)};padding:.9em 1em;border-radius:.4em;overflow:auto;white-space:pre-wrap}pre code{background:none;padding:0}
blockquote{margin:1em 0;padding:.1em 1em;border-left:.25em solid ${mix(0.3)};color:${mix(0.75)}}hr{border:0;border-top:1px solid ${mix(0.25)};margin:2em 0}
table{border-collapse:collapse;margin:1em 0}th,td{border:1px solid ${mix(0.28)};padding:.35em .7em;text-align:left}th{background:${mix(0.1)}}img{max-width:100%}
pre.plain{background:none;padding:0;font-size:1rem;line-height:1.6}`;
}

/**
 * @param {Uint8Array} input
 * @param {"txt"|"md"|"html"} format
 * @returns {{ bytes: Uint8Array, warnings: string[] }}
 */
export function convertText(input, format, { theme }) {
  const text = decodeText(input, format === "html"), r = htmlRecolorer(theme), warnings = [];
  const hex = (rgb) => "#" + rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("");
  if (text.includes("\u0000")) throw new ConversionError("unsupported", "This does not look like a text file.");
  let html;
  if (format === "html") {
    html = r.page(text);
    // a page that says nothing about its encoding: a browser would guess
    if (!/<meta\b[^>]*\bcharset\s*=/i.test(html.slice(0, 20000))) html = html.replace(r.base, '<meta charset="utf-8"/>' + r.base);
    if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(text)) warnings.push("This page uses style sheets from other files. Their colours are not changed.");
  } else {
    const body = format === "md" ? markdownToHtml(text) : `<pre class="plain">${esc(text)}</pre>`;
    const title = esc((format === "md" ? /^#\s+(.+)$/m.exec(text)?.[1] : null) ?? text.trim().split("\n")[0]?.slice(0, 80) ?? "");
    html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>${title}</title>${r.base}<style>${sheet(r, hex)}</style></head><body>\n${body}\n</body></html>\n`;
  }
  return { bytes: new TextEncoder().encode(html), warnings };
}
