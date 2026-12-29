/** Bangla digits as typed on phones -> 0-9 */
export const latinDigits = (s: string) => s.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6));

/** "1-5, 10, 20-" -> page numbers within 1..count, or null when the text is not a page list. */
export function parsePages(text: string, count: number): number[] | null {
  // digits, dashes and commas as typed on phones
  const s = latinDigits(text).replace(/[–—]/g, "-").replace(/[;،।]/g, ",").trim();
  if (!s) return null;
  const pages = new Set<number>();
  for (const part of s.split(/,|\s+(?=\d)(?<!-\s*)/).map((p) => p.replace(/\s+/g, "")).filter(Boolean)) {
    const m = /^(\d+)?(-)?(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) return null;
    const from = m[1] ? Number(m[1]) : 1, to = m[2] ? (m[3] ? Number(m[3]) : count) : from;
    for (let p = Math.max(1, Math.min(from, to)); p <= Math.min(count, Math.max(from, to)); p++) pages.add(p);
  }
  return pages.size ? [...pages].sort((a, b) => a - b) : null;
}

/** [1,2,3,7] -> "1-3, 7" */
export function formatPages(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (pages[j + 1] === pages[j] + 1) j++;
    out.push(i === j ? `${pages[i]}` : `${pages[i]}-${pages[j]}`);
    i = j + 1;
  }
  return out.join(", ");
}
