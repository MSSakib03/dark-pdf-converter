// Grid indexes for the backdrop model. A dense page has tens of thousands of shapes and texts; looking
// through all of them for every text made such pages quadratic.

const CELL = 32; // points
const MAX_CELLS = 400; // larger areas are kept in a separate list
const cellKey = (cx, cy) => cx * 65536 + cy;

/** Painted areas in paint order; at(x, y) walks the ones containing a point, topmost first. */
export class Regions {
  constructor() { this.list = []; this.cells = new Map(); this.large = []; }
  get length() { return this.list.length; }
  slice(start) { return this.list.slice(start); }
  push(r) {
    const id = this.list.push(r) - 1;
    const x0 = Math.floor(r.x0 / CELL), x1 = Math.floor(r.x1 / CELL), y0 = Math.floor(r.y0 / CELL), y1 = Math.floor(r.y1 / CELL);
    if (!((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_CELLS)) { this.large.push(id); return; } // also NaN
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const k = cellKey(x, y), c = this.cells.get(k);
      if (c) c.push(id); else this.cells.set(k, [id]);
    }
  }
  /** First non-null result of fn(region) for the regions at a point, topmost first. */
  find(x, y, fn) {
    const a = this.cells.get(cellKey(Math.floor(x / CELL), Math.floor(y / CELL))) ?? [], b = this.large;
    for (let i = a.length - 1, j = b.length - 1; i >= 0 || j >= 0;) {
      const r = this.list[j < 0 || (i >= 0 && a[i] > b[j]) ? a[i--] : b[j--]];
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) continue;
      const v = fn(r);
      if (v !== null) return v;
    }
    return null;
  }
}

/** Points with a fast "is any point inside this rectangle?". */
export class Points {
  constructor() { this.list = []; this.cells = null; }
  push(p) {
    this.list.push(p);
    if (this.cells) this.toCell(p);
  }
  toCell(p) { const k = cellKey(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)), c = this.cells.get(k); if (c) c.push(p); else this.cells.set(k, [p]); }
  anyIn(x0, y0, x1, y1, test = null) {
    const inside = ([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1 && (!test || test(x, y));
    const cx0 = Math.floor(x0 / CELL), cx1 = Math.floor(x1 / CELL), cy0 = Math.floor(y0 / CELL), cy1 = Math.floor(y1 / CELL);
    if (!((cx1 - cx0 + 1) * (cy1 - cy0 + 1) < this.list.length)) return this.list.some(inside);
    if (!this.cells) {
      this.cells = new Map();
      for (const p of this.list) this.toCell(p);
    }
    for (let x = cx0; x <= cx1; x++) for (let y = cy0; y <= cy1; y++) if (this.cells.get(cellKey(x, y))?.some(inside)) return true;
    return false;
  }
}
