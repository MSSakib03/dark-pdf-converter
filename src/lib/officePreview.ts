// Simple pictures of Excel and PowerPoint files, as web pages: enough to judge the colours of the dark
// copy next to the original. Number formats, fonts, charts and animations are not reproduced.
import { unzipSync, strFromU8 } from "fflate";
import { partName, withoutPrefix } from "../engine/xml.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, "&");
const attr = (el: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(el)?.[1];
const numbered = (names: string[], re: RegExp) => names.filter((n) => re.test(n)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0));
const page = (body: string, css: string) => `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>html,body{margin:0;background:#0b0c0e;font-family:system-ui,"Segoe UI","Noto Sans","Noto Sans Bengali",sans-serif}${css}</style></head><body>${body}</body></html>`;

/** Theme colours of an Office file: dk1, lt1, dk2, lt2, accent1-6, hlink, folHlink. */
function themeColors(xml: string) {
  const out: Record<string, string> = {};
  for (const m of xml.split("</a:clrScheme>")[0].matchAll(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>\s*<a:(?:srgbClr val="([0-9A-Fa-f]{6})"|sysClr [^>]*?lastClr="([0-9A-Fa-f]{6})")/g)) out[m[1]] = m[2] ?? m[3];
  return out;
}

const MAX_ROWS = 200, MAX_COLS = 30;
export function xlsxToHtml(bytes: Uint8Array): string {
  const files = unzipSync(bytes), read = (n: string): string => (files[n] ? withoutPrefix(strFromU8(files[n])) : ""), names = Object.keys(files);
  const theme = themeColors(read(names.find((n) => /^xl\/theme\/theme\d*\.xml$/.test(n)) ?? ""));
  const SLOTS = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
  const color = (el: string | undefined) => { if (!el) return null; const rgb = attr(el, "rgb"), th = attr(el, "theme"); return rgb && /^[0-9A-Fa-f]{6,8}$/.test(rgb) ? rgb.slice(-6) : th !== undefined ? theme[SLOTS[Number(th)]] ?? null : null; };
  const styles = read("xl/styles.xml");
  const list = (tag: string, item: string) => (new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(styles)?.[1].match(new RegExp(`<${item}\\b[^>]*?/>|<${item}\\b[\\s\\S]*?</${item}>`, "g")) ?? []);
  const fonts = list("fonts", "font").map((f) => ({ color: color(/<color\b[^>]*\/>/.exec(f)?.[0]), bold: /<b\s*\/>|<b\s+val="(1|true)"/.test(f), italic: /<i\s*\/>/.test(f) }));
  const fills = list("fills", "fill").map((f) => (/patternType="solid"/.test(f) ? color(/<fgColor\b[^>]*\/>/.exec(f)?.[0]) : null));
  const xfs = list("cellXfs", "xf").map((x) => ({ font: fonts[Number(attr(x, "fontId") ?? 0)], fill: fills[Number(attr(x, "fillId") ?? 0)] ?? null, align: /<alignment\b[^>]*horizontal="(\w+)"/.exec(x)?.[1] }));
  const runs = (si: string) => { // text of a string item; formatted parts keep their colour, reading aids over Japanese text are left out
    si = si.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
    const parts = si.match(/<r>[\s\S]*?<\/r>/g);
    if (!parts) return esc(unxml([...si.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
    return parts.map((r) => { const c = color(/<color\b[^>]*\/>/.exec(r)?.[0]), t = esc(unxml([...r.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""))); return `<span style="${c ? `color:#${c};` : ""}${/<b\s*\/>/.test(r) ? "font-weight:700" : ""}">${t}</span>`; }).join("");
  };
  const shared = (read("xl/sharedStrings.xml").match(/<si>[\s\S]*?<\/si>|<si\s*\/>/g) ?? []).map(runs);
  // the sheets in the order of their tabs; tabs that hold only a chart have no cells
  const rels = new Map([...read("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map(([r]) => [attr(r, "Id") ?? "", partName(attr(r, "Target") ?? "", "xl/workbook.xml")]));
  let sheets = [...read("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)].map(([el]) => ({ title: unxml(attr(el, "name") ?? ""), name: rels.get(/\b[\w.-]+:id="([^"]*)"/.exec(el)?.[1] ?? "") ?? "" })).filter((x) => /^xl\/worksheets\//.test(x.name) && files[x.name]);
  if (!sheets.length) sheets = numbered(names, /^xl\/worksheets\/[^/]+\.xml$/).map((name, k) => ({ title: `Sheet ${k + 1}`, name }));
  const base = xfs[0] ?? { font: fonts[0], fill: null, align: undefined };
  const paper = base.fill ?? "FFFFFF", ink = base.font?.color ?? "000000";
  const colNo = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "A")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  const colName = (n: number) => { let s = ""; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
  let body = "";
  sheets.forEach(({ name, title }) => {
    const rows = read(name).match(/<row\b[^>]*?\/>|<row\b[\s\S]*?<\/row>/g) ?? [];
    let maxCol = 1, html = "", cut = rows.length > MAX_ROWS;
    const data = rows.slice(0, MAX_ROWS).map((row) => {
      const cells = new Map<number, string>();
      for (const c of row.match(/<c\b[^>]*?\/>|<c\b[\s\S]*?<\/c>/g) ?? []) {
        const col = colNo(attr(c, "r") ?? "A");
        if (col > MAX_COLS) { cut = true; continue; }
        maxCol = Math.max(maxCol, col);
        const open = /^<c\b[^>]*>/.exec(c)?.[0] ?? "", t = attr(open, "t"), v = /<v>([\s\S]*?)<\/v>/.exec(c)?.[1] ?? "", xf = xfs[Number(attr(open, "s") ?? 0)] ?? base;
        const text = t === "s" ? shared[Number(v)] ?? "" : t === "inlineStr" ? runs(/<is>([\s\S]*?)<\/is>/.exec(c)?.[1] ?? "") : t === "b" ? (v === "1" ? "TRUE" : "FALSE") : esc(unxml(v));
        const num = !t || t === "n";
        cells.set(col, `<td style="background:#${xf.fill ?? paper};color:#${xf.font?.color ?? ink};${xf.font?.bold ? "font-weight:700;" : ""}${xf.font?.italic ? "font-style:italic;" : ""}text-align:${xf.align ?? (num ? "right" : "left")}">${text}</td>`);
      }
      return { r: attr(row, "r") ?? "", cells };
    });
    for (const { r, cells } of data) { html += `<tr><th>${r}</th>`; for (let c = 1; c <= maxCol; c++) html += cells.get(c) ?? `<td style="background:#${paper}"></td>`; html += "</tr>"; }
    const head = `<tr><th></th>${[...Array(maxCol).keys()].map((c) => `<th>${colName(c + 1)}</th>`).join("")}</tr>`;
    body += `<h2>${esc(title)}</h2><div class="wrap"><table>${head}${html || `<tr><th>1</th><td style="background:#${paper}">&nbsp;</td></tr>`}</table></div>${cut ? `<p>Only the first ${MAX_ROWS} rows and ${MAX_COLS} columns are shown.</p>` : ""}`;
  });
  return page(body || "<p>This workbook has no sheets.</p>", `body{padding:12px;color:#a1a1aa}h2{font-size:13px;margin:14px 0 6px;color:#d4d4d8}p{font-size:12px}.wrap{overflow:auto;max-width:100%}
table{border-collapse:collapse;font-size:13px}td,th{border:1px solid #8885;padding:3px 8px;white-space:nowrap;max-width:28rem;overflow:hidden;text-overflow:ellipsis}th{background:#1c1d21;color:#a1a1aa;font-weight:500;text-align:center;min-width:1.5rem}`);
}

export function pptxToHtml(bytes: Uint8Array): string {
  const files = unzipSync(bytes), read = (n: string | null | undefined) => (n && files[n] ? strFromU8(files[n]) : ""), names = Object.keys(files);
  const relsOf = (name: string) => read(name.replace(/([^/]+)$/, "_rels/$1.rels"));
  const resolve = (from: string, target: string) => partName(target, from);
  const related = (name: string, type: string) => { const t = (new RegExp(`<Relationship\\b[^>]*/${type}"[^>]*>`).exec(relsOf(name))?.[0].match(/\bTarget="([^"]+)"/) ?? [])[1]; return t ? resolve(name, t) : null; };
  const size = /<p:sldSz\b[^>]*>/.exec(read("ppt/presentation.xml"))?.[0] ?? "", W = Number(attr(size, "cx") ?? 12192000), H = Number(attr(size, "cy") ?? 6858000);
  const mime = (n: string) => (/\.png$/i.test(n) ? "image/png" : /\.jpe?g$/i.test(n) ? "image/jpeg" : /\.gif$/i.test(n) ? "image/gif" : /\.svg$/i.test(n) ? "image/svg+xml" : "");
  let budget = 12 * 1024 * 1024; // pictures are written into the page: not without limit
  const dataUrl = (n: string) => {
    const b = files[n], type = mime(n);
    if (!b || !type || b.length > budget) return null;
    budget -= b.length;
    let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return `data:${type};base64,${btoa(s)}`;
  };
  let body = "";
  // in the order in which they are shown
  const ids = new Map([...relsOf("ppt/presentation.xml").matchAll(/<Relationship\b[^>]*>/g)].map(([r]) => [attr(r, "Id") ?? "", resolve("ppt/presentation.xml", attr(r, "Target") ?? "")]));
  const shown = [...read("ppt/presentation.xml").matchAll(/<p:sldId\b[^>]*>/g)].map(([el]) => ids.get(attr(el, "r:id") ?? "") ?? "").filter((n) => files[n]);
  (shown.length ? shown : numbered(names, /^ppt\/slides\/[^/]+\.xml$/)).forEach((name, k) => {
    const layout = related(name, "slideLayout"), master = layout ? related(layout, "slideMaster") : null;
    const theme = themeColors(read(master ? related(master, "theme") : null));
    // which theme colours are paper and ink: the master says it, a slide or a layout can swap them
    const swap = [name, layout].map((n) => /<a:overrideClrMapping\b[^>]*>/.exec(read(n))?.[0]).find(Boolean) ?? /<p:clrMap\b[^>]*>/.exec(read(master))?.[0] ?? "";
    const MAP: Record<string, string> = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2", ...Object.fromEntries([...swap.matchAll(/(\w+)="(\w+)"/g)].map((m) => [m[1], m[2]])) };
    const fill = (xml: string | undefined): string | null => {
      if (!xml) return null;
      const m = /<a:srgbClr val="([0-9A-Fa-f]{6})"|<a:schemeClr val="(\w+)"|<a:sysClr [^>]*?lastClr="([0-9A-Fa-f]{6})"/.exec(xml);
      return m ? m[1] ?? m[3] ?? theme[MAP[m[2]] ?? m[2]] ?? null : null;
    };
    const solid = (xml: string) => (/<a:noFill\s*\/>/.test(xml.split("<a:ln")[0]) ? null : fill(/<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:gradFill\b[\s\S]*?<\/a:gradFill>/.exec(xml.split("<a:ln")[0])?.[0]));
    const parts = [name, layout, master].map(read);
    const bg = parts.map((x) => fill(/<p:bg>[\s\S]*?<\/p:bg>/.exec(x)?.[0])).find(Boolean) ?? theme[MAP.bg1] ?? "FFFFFF", ink = theme[MAP.tx1] ?? "000000";
    // a picture as the background
    const from = [name, layout, master].find((n) => /<p:bg>/.test(read(n))), blipId = from && /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(/<p:bg>[\s\S]*?<\/p:bg>/.exec(read(from))?.[0] ?? "")?.[1];
    const bgTarget = from && blipId ? (new RegExp(`<Relationship\\b[^>]*Id="${blipId}"[^>]*>`).exec(relsOf(from))?.[0].match(/\bTarget="([^"]+)"/) ?? [])[1] : null, bgUrl = from && bgTarget ? dataUrl(resolve(from, bgTarget)) : null;
    /** Position of a placeholder that has none of its own: from the layout, then the master. */
    const inherited = (ph: string) => {
      const type = attr(ph, "type") ?? "body", idx = attr(ph, "idx");
      for (const x of parts.slice(1)) for (const sp of x.match(/<p:sp>[\s\S]*?<\/p:sp>/g) ?? []) {
        const other = /<p:ph\b[^>]*>/.exec(sp)?.[0];
        if (!other) continue;
        const same = idx !== undefined ? attr(other, "idx") === idx : (attr(other, "type") ?? "body") === type || (type === "ctrTitle" && attr(other, "type") === "title") || (type === "subTitle" && attr(other, "type") === "body");
        const xf = same && /<a:xfrm\b[\s\S]*?<\/a:xfrm>/.exec(sp)?.[0];
        if (xf) return xf;
      }
      return null;
    };
    let html = "";
    for (const sp of read(name).match(/<p:(sp|pic|cxnSp|graphicFrame)>[\s\S]*?<\/p:\1>/g) ?? []) {
      const ph = /<p:ph\b[^>]*>/.exec(sp)?.[0], xf = /<([ap]):xfrm\b[\s\S]*?<\/\1:xfrm>/.exec(sp)?.[0] ?? (ph ? inherited(ph) : null);
      if (!xf) continue;
      const off = /<a:off\b[^>]*>/.exec(xf)?.[0] ?? "", ext = /<a:ext\b[^>]*>/.exec(xf)?.[0] ?? "";
      const pct = (v: string | undefined, of: number) => ((Number(v ?? 0) / of) * 100).toFixed(3) + "%";
      const pr = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(sp)?.[0] ?? "", back = solid(pr), line = fill(/<a:ln\b[\s\S]*?<\/a:ln>/.exec(pr)?.[0]);
      const title = /^(title|ctrTitle)$/.test(ph ? attr(ph, "type") ?? "" : "");
      let inner = "";
      const table = /<a:tbl>[\s\S]*?<\/a:tbl>/.exec(sp)?.[0];
      if (sp.startsWith("<p:graphicFrame") && !table) continue; // a chart or a diagram
      if (table) { // the cells with their own colours; what only the table style says is not shown
        const size = Number(/<a:rPr\b[^>]*\bsz="(\d+)"/.exec(table)?.[1] ?? 1800);
        inner = `<table style="font-size:${((size * 127) / W * 100).toFixed(3)}cqw">${(table.match(/<a:tr\b[\s\S]*?<\/a:tr>/g) ?? []).map((tr) => `<tr>${(tr.match(/<a:tc(?=[\s>])[\s\S]*?<\/a:tc>/g) ?? []).filter((c) => !/^<a:tc\b[^>]*\b[hv]Merge="(?:1|true)"/.test(c)).map((c) => {
          const cell = solid(/<a:tcPr\b[\s\S]*?<\/a:tcPr>/.exec(c)?.[0].replace(/<a:ln\w*\b[\s\S]*?<\/a:ln\w*>/g, "") ?? ""), words = fill(/<a:solidFill>[\s\S]*?<\/a:solidFill>/.exec(/<a:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:rPr>)/.exec(c)?.[0] ?? "")?.[0]), open = /^<a:tc\b[^>]*>/.exec(c)![0];
          return `<td colspan="${attr(open, "gridSpan") ?? 1}" rowspan="${attr(open, "rowSpan") ?? 1}" style="${cell ? `background:#${cell};` : ""}${words ? `color:#${words}` : ""}">${(c.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map((q) => [...q.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((t) => esc(unxml(t[1]))).join("")).join("<br/>")}</td>`;
        }).join("")}</tr>`).join("")}</table>`;
      }
      const blip = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(sp)?.[1];
      if (blip) {
        const target = (new RegExp(`<Relationship\\b[^>]*Id="${blip}"[^>]*>`).exec(relsOf(name))?.[0].match(/\bTarget="([^"]+)"/) ?? [])[1], url = target ? dataUrl(resolve(name, target)) : null;
        inner = url ? `<img src="${url}" alt=""/>` : `<div class="nopic">picture</div>`;
      }
      for (const p of /<p:txBody>[\s\S]*?<\/p:txBody>/.exec(sp)?.[0].match(/<a:p>[\s\S]*?<\/a:p>|<a:p\s*\/>/g) ?? []) {
        const align = /<a:pPr\b[^>]*algn="(\w+)"/.exec(p)?.[1];
        const text = (p.match(/<a:r>[\s\S]*?<\/a:r>|<a:br\s*\/>/g) ?? []).map((r) => {
          if (r.startsWith("<a:br")) return "<br/>";
          const rp = /<a:rPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:rPr>)/.exec(r)?.[0] ?? "", c = fill(/<a:solidFill>[\s\S]*?<\/a:solidFill>/.exec(rp)?.[0]), sz = Number(attr(rp, "sz") ?? (title ? 4000 : 1800));
          return `<span style="${c ? `color:#${c};` : ""}font-size:${((sz * 127) / W * 100).toFixed(3)}cqw;${attr(rp, "b") === "1" ? "font-weight:700;" : ""}${attr(rp, "i") === "1" ? "font-style:italic" : ""}">${esc(unxml(/<a:t>([\s\S]*?)<\/a:t>/.exec(r)?.[1] ?? ""))}</span>`;
        }).join("");
        inner += `<p style="text-align:${align === "ctr" ? "center" : align === "r" ? "right" : title ? "center" : "left"}">${text || "&nbsp;"}</p>`;
      }
      html += `<div class="sp" style="${ph && !title ? "justify-content:flex-start;" : ""}left:${pct(attr(off, "x"), W)};top:${pct(attr(off, "y"), H)};width:${pct(attr(ext, "cx"), W)};height:${pct(attr(ext, "cy"), H)};${back ? `background:#${back};` : ""}${line && !blip ? `outline:1px solid #${line};` : ""}">${inner}</div>`;
    }
    body += `<div class="no">${k + 1}</div><div class="slide" style="aspect-ratio:${W}/${H};background:#${bg};color:#${ink}">${bgUrl ? `<img class="bg" src="${bgUrl}" alt=""/>` : ""}${html}</div>`;
  });
  return page(body || "<p>This presentation has no slides.</p>", `body{padding:12px}.no{color:#a1a1aa;font-size:12px;margin:10px 0 4px}.slide{position:relative;container-type:inline-size;overflow:hidden;border-radius:4px;box-shadow:0 2px 12px #0008}
.sp{position:absolute;box-sizing:border-box;overflow:hidden;display:flex;flex-direction:column;justify-content:center;padding:.6cqw 1cqw}.sp p{margin:0;line-height:1.2}.sp img{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}
.sp table{border-collapse:collapse;width:100%;height:100%}.sp td{border:1px solid #8888;padding:.2cqw .6cqw}.bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.nopic{position:absolute;inset:0;display:grid;place-items:center;background:#8883;color:#888;font-size:1.6cqw}`);
}
