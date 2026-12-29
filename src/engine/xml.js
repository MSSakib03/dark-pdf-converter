/** Some programs write every element of a workbook with a prefix (<x:row>): the same without it. */
export function withoutPrefix(xml) {
  const m = /<([\w.-]+):(?:styleSheet|worksheet|workbook|sst)\b[^>]*>/.exec(xml.slice(0, 4000));
  if (!m || / xmlns="/.test(m[0])) return xml;
  return xml.replaceAll(`<${m[1]}:`, "<").replaceAll(`</${m[1]}:`, "</").replace(` xmlns:${m[1]}="`, ' xmlns="');
}

/** Name of the part that a relationship of another part points to. */
export function partName(target, from) {
  const path = new URL(target, "file:///" + from).pathname.slice(1);
  try { return decodeURIComponent(path); } catch { return path; }
}
