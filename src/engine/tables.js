// The look of Excel tables ("Format as Table"). A file only names the style; the program draws it below the cells'
// own formats. The new cells all have a fill, which would hide it, so it is written into the cells first, in its
// original colours: xlsx.js then recolours it like any other format.

import { tinted } from "./drawing.js";
import { partName } from "./xml.js";

const colNo = (ref) => [...ref.replace(/\d+/g, "")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const colName = (n) => { let s = ""; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const attr = (el, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(el ?? "")?.[1];
const isOn = (v) => v === "1" || v === "true";

/** The parts of a built-in style: { fill, color } each, null: nothing of its own. */
function builtIn(name, colors) {
  const m = /^TableStyle(Light|Medium|Dark)(\d+)$/.exec(name ?? "");
  if (!m) return null;
  const n = Number(m[2]) - 1, group = Math.floor(n / 7), k = n % 7, accent = k ? colors["accent" + k] : colors.dk1, W = colors.lt1, grey = tinted(colors.lt1, -0.15);
  const pale = (t) => (k ? tinted(accent, t) : t > 0.7 ? grey : tinted(colors.lt1, -0.35)), strong = { fill: accent, color: W };
  if (m[1] === "Light") return group === 1 ? { headerRow: strong } : { firstRowStripe: { fill: pale(0.8) }, firstColumnStripe: { fill: pale(0.8) } };
  if (m[1] === "Medium") return [
    { headerRow: strong, firstRowStripe: { fill: pale(0.8) }, firstColumnStripe: { fill: pale(0.8) } },
    { wholeTable: { fill: pale(0.8) }, headerRow: strong, totalRow: strong, firstColumn: strong, lastColumn: strong, firstRowStripe: { fill: pale(0.6) }, firstColumnStripe: { fill: pale(0.6) } },
    { headerRow: strong, firstColumn: strong, lastColumn: strong, firstRowStripe: { fill: grey }, firstColumnStripe: { fill: grey } },
    { wholeTable: { fill: pale(0.8) }, firstRowStripe: { fill: pale(0.6) }, firstColumnStripe: { fill: pale(0.6) } },
  ][group] ?? null;
  if (group === 0) { const body = k ? accent : "737373", deep = { fill: tinted(body, -0.25), color: W }; return { wholeTable: { fill: body, color: W }, headerRow: { fill: "000000", color: W }, totalRow: { fill: tinted(body, -0.5), color: W }, firstColumn: deep, lastColumn: deep, firstRowStripe: deep, firstColumnStripe: deep }; }
  const [body, head] = [["dk1", "dk1"], ["accent1", "accent2"], ["accent3", "accent4"], ["accent5", "accent6"]][k] ?? ["dk1", "dk1"], base = colors[body];
  return { wholeTable: { fill: k ? tinted(base, 0.8) : grey }, headerRow: { fill: colors[head], color: W }, firstRowStripe: { fill: k ? tinted(base, 0.6) : tinted(colors.lt1, -0.35) }, firstColumnStripe: { fill: k ? tinted(base, 0.6) : tinted(colors.lt1, -0.35) } };
}

/** @param resolve colour of an element like <color theme="1"/>, or null */
export function writeTableStyles({ files, read, enc, colors, resolve }) {
  const names = Object.keys(files).filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n) && /<tablePart\b/.test(read(n)));
  let styles = names.length ? read("xl/styles.xml") : "";
  if (!styles) return;
  const block = (tag) => new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(styles), items = (tag, item) => block(tag)?.[1].match(new RegExp(`<${item}\\b[^>]*?/>|<${item}\\b[\\s\\S]*?</${item}>`, "g")) ?? [];
  const xfs = items("cellXfs", "xf"), fonts = items("fonts", "font"), fills = items("fills", "fill"), dxfs = items("dxfs", "dxf"), count = xfs.length;
  if (!count || !fonts.length || !fills.length) return;

  /** The parts of a style: built in, or made by the author. */
  const looks = new Map();
  const lookOf = (name) => {
    if (looks.has(name)) return looks.get(name);
    let look = builtIn(name, colors);
    const own = [...styles.matchAll(/<tableStyle\b([^>]*?)(?:\/>|>([\s\S]*?)<\/tableStyle>)/g)].find((m) => attr(m[1], "name") === name);
    if (own) {
      look = {};
      for (const [el] of (own[2] ?? "").matchAll(/<tableStyleElement\b[^>]*>/g)) {
        const d = dxfs[Number(attr(el, "dxfId") ?? -1)] ?? "", fill = /<fill>[\s\S]*?<\/fill>/.exec(d)?.[0] ?? "", font = /<font>[\s\S]*?<\/font>/.exec(d)?.[0] ?? "";
        const f = /<bgColor\b[^>]*\/>/.exec(fill)?.[0] ?? /<fgColor\b[^>]*\/>/.exec(fill)?.[0], c = /<color\b[^>]*\/>/.exec(font)?.[0];
        look[attr(el, "type")] = { fill: f ? resolve(f) : null, color: c ? resolve(c) : null };
      }
    }
    looks.set(name, look);
    return look;
  };

  const memo = new Map(), made = new Map();
  const add = (list, item) => { const k = list === fonts ? "f" + item : "b" + item; if (!made.has(k)) made.set(k, list.push(item) - 1); return made.get(k); };
  /** Number of the cell format that is format s with the look of a part of a table below it. */
  const variant = (s, look, bold) => {
    const key = [s, look.fill, look.color, bold].join("|");
    if (memo.has(key)) return memo.get(key);
    let xf = xfs[s] ?? xfs[0];
    const id = (k) => Number(attr(xf, k) ?? 0), set = (k, v) => { xf = new RegExp(`\\b${k}="`).test(xf) ? xf.replace(new RegExp(`\\b${k}="[^"]*"`), `${k}="${v}"`) : xf.replace("<xf", `<xf ${k}="${v}"`); };
    const font = fonts[id("fontId")] ?? fonts[0], fill = fills[id("fillId")] ?? "", old = /<color\b[^>]*\/>/.exec(font)?.[0];
    if (look.fill && !/patternType="(?!none)|<gradientFill\b/.test(fill)) {
      set("fillId", add(fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${look.fill}"/><bgColor indexed="64"/></patternFill></fill>`));
    }
    if (look.color || bold) {
      let f = font;
      // the usual black gives way to the colour of the style
      if (look.color && (!old || /\btheme="1"/.test(old) || /\b(?:auto|indexed="64")/.test(old))) { const c = `<color rgb="FF${look.color}"/>`; f = old ? f.replace(old, c) : /<font\s*\/>/.test(f) ? `<font>${c}</font>` : f.replace(/<sz\b[^>]*\/>|<font\b[^>]*>/, (m) => (/<sz\b/.test(f) && !/^<sz/.test(m) ? m : m + c)); }
      if (bold && !/<b\s*\/>|<b\b/.test(f)) f = /<font\s*\/>/.test(f) ? "<font><b/></font>" : f.replace(/<font\b[^>]*>/, (m) => m + "<b/>");
      if (f !== font) set("fontId", add(fonts, f));
    }
    const n = xf === (xfs[s] ?? xfs[0]) ? s : xfs.push(xf) - 1;
    memo.set(key, n);
    return n;
  };

  for (const n of names) {
    const rels = read(n.replace(/([^/]+)$/, "_rels/$1.rels")), areas = [];
    for (const [r] of rels.matchAll(/<Relationship\b[^>]*\/table"[^>]*>/g)) {
      const part = partName(attr(r, "Target") ?? "", n), t = read(part), root = /<table\b[^>]*>/.exec(t)?.[0], ref = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(attr(root, "ref") ?? ""), info = /<tableStyleInfo\b[^>]*>/.exec(t)?.[0];
      const look = lookOf(attr(info, "name"));
      if (!ref || !look) continue;
      const a = { c0: colNo(ref[1]), r0: Number(ref[2]), c1: colNo(ref[3]), r1: Number(ref[4]), head: Number(attr(root, "headerRowCount") ?? 1), total: Number(attr(root, "totalsRowCount") ?? 0), look, rows: isOn(attr(info, "showRowStripes")), cols: isOn(attr(info, "showColumnStripes")), first: isOn(attr(info, "showFirstColumn")), last: isOn(attr(info, "showLastColumn")) };
      if ((a.c1 - a.c0 + 1) * (a.r1 - a.r0 + 1) <= 500000) areas.push(a);
    }
    if (!areas.length) continue;
    const partOf = (a, r, c) => {
      const head = r < a.r0 + a.head, total = r > a.r1 - a.total, L = a.look, out = { fill: null, color: null }, use = (p) => { if (p?.fill) out.fill = p.fill; if (p?.color) out.color = p.color; };
      use(L.wholeTable);
      if (!head && !total) {
        if (a.cols) use((c - a.c0) % 2 ? L.secondColumnStripe : L.firstColumnStripe);
        if (a.rows) use((r - a.r0 - a.head) % 2 ? L.secondRowStripe : L.firstRowStripe);
      }
      if (a.last && c === a.c1) use(L.lastColumn);
      if (a.first && c === a.c0) use(L.firstColumn);
      if (head) use(L.headerRow);
      if (total) use(L.totalRow);
      return [out, head || total || (a.last && c === a.c1) || (a.first && c === a.c0)];
    };
    let next = 0;
    const xml = read(n).replace(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g, (m, attrs, body = "") => {
      const r = Number(attr(attrs, "r") ?? next + 1);
      next = r;
      const here = areas.filter((a) => r >= a.r0 && r <= a.r1);
      if (!here.length) return m;
      const cells = new Map();
      let col = 0;
      for (const [c] of body.matchAll(/<c\b[^>]*?\/>|<c\b[\s\S]*?<\/c>/g)) { col = colNo(attr(/^<c\b[^>]*>/.exec(c)[0], "r") ?? colName(col + 1) + r); cells.set(col, c); }
      const plain = isOn(attr(attrs, "customFormat")) ? Number(attr(attrs, "s") ?? 0) : 0;
      for (const a of here) for (let c = a.c0; c <= a.c1; c++) {
        const [look, bold] = partOf(a, r, c), cell = cells.get(c), open = cell && /^<c\b[^>]*>/.exec(cell)[0], s = cell ? Number(attr(open, "s") ?? 0) : plain;
        if (!look.fill && !look.color) continue;
        const v = variant(s, look, bold);
        if (!cell) cells.set(c, `<c r="${colName(c)}${r}" s="${v}"/>`);
        else if (v !== s) cells.set(c, (/\bs="/.test(open) ? open.replace(/\bs="[^"]*"/, `s="${v}"`) : open.replace(/^<c\b/, `<c s="${v}"`)) + cell.slice(open.length));
      }
      return `<row${attrs.trimEnd()}>${[...cells].sort((p, q) => p[0] - q[0]).map((x) => x[1]).join("")}${/<extLst>[\s\S]*<\/extLst>/.exec(body.replace(/<c\b[\s\S]*<\/c>/, ""))?.[0] ?? ""}</row>`;
    });
    files[n] = enc.encode(xml);
  }
  if (xfs.length === count) return;
  const put = (tag, list) => { styles = styles.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`), () => `<${tag} count="${list.length}">${list.join("")}</${tag}>`); };
  put("fonts", fonts); put("fills", fills); put("cellXfs", xfs);
  files["xl/styles.xml"] = enc.encode(styles);
}
