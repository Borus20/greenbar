/** Shows any number of rows: draws only what is visible and asks for the text of rows as they come into view. */
import type { Meta } from './engine.ts';
const RH = 24;
const HEAD = 34;
const GUT = 86;
const PAGE = 200;
const MAX = 9_000_000; // browsers cannot make an element higher than some 17 million pixels
const esc = (s: string) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

export class Grid {
  private pages = new Map<number, string[][] | null>();
  private top = 0;
  private last = 0;
  private queued = false;
  private version = 0;
  private xs: number[] = [0];
  private size: HTMLElement;
  private pane: HTMLElement;
  private head: HTMLElement;
  private body: HTMLElement;
  meta: Meta | null = null;
  rows = 0;
  active = -1;
  sort: { col: number; dir: number } = { col: -1, dir: 0 };
  filtered = new Set<number>();

  constructor(
    readonly el: HTMLElement,
    private fetchRows: (from: number, count: number) => Promise<string[][]>,
    private onCol: (c: number) => void,
    private onRow: (at: number) => void,
  ) {
    el.innerHTML =
      '<div class="g-size"><div class="g-pane"><div class="g-body"></div><div class="g-head"></div></div></div>';
    this.size = el.firstElementChild as HTMLElement;
    this.pane = this.size.firstElementChild as HTMLElement;
    [this.body, this.head] = [...this.pane.children] as HTMLElement[];
    el.addEventListener('scroll', () => this.scrolled(), { passive: true });
    new ResizeObserver(() => {
      this.layout();
      this.draw();
    }).observe(el);
    this.pane.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const c = t.closest<HTMLElement>('[data-c]');
      const r = t.closest<HTMLElement>('[data-r]');
      if (t.closest('.g-n') && r) this.onRow(Number(r.dataset.r));
      else if (c) this.onCol(Number(c.dataset.c));
    });
    this.pane.addEventListener('dblclick', (e) => {
      const r = (e.target as HTMLElement).closest<HTMLElement>('[data-r]');
      if (r) this.onRow(Number(r.dataset.r));
    });
  }

  private get visible(): number {
    return Math.max(1, (this.el.clientHeight - HEAD) / RH);
  }
  private get range(): number {
    return Math.max(0, this.size.offsetHeight - this.el.clientHeight);
  }

  show(meta: Meta, rows: number, keep = false): void {
    this.meta = meta;
    this.rows = rows;
    this.version++;
    this.pages.clear();
    this.xs = [0];
    for (const c of meta.cols)
      this.xs.push(
        this.xs[this.xs.length - 1] +
          Math.max(84, Math.min(340, Math.max(c.w, c.name.length + 3) * 7.8 + 26)),
      );
    this.layout();
    if (!keep) {
      this.top = 0;
      this.last = 0;
      this.el.scrollTop = 0;
    }
    this.draw();
  }

  private layout(): void {
    const h = this.rows * RH + HEAD + 40;
    this.size.style.height = `${Math.min(MAX, h)}px`;
    this.size.style.width = `${GUT + this.xs[this.xs.length - 1] + 30}px`;
    this.pane.style.width = `${this.el.clientWidth}px`;
    this.pane.style.height = `${this.el.clientHeight}px`;
  }

  /** Small steps move by rows; a jump of the scroll bar goes to that share of the table. */
  private scrolled(): void {
    const y = this.el.scrollTop;
    const d = y - this.last;
    const end = Math.max(0, this.rows - this.visible + 1.5);
    this.last = y;
    if (this.rows * RH + HEAD + 40 <= MAX) this.top = y / RH;
    else if (y <= 0) this.top = 0;
    else if (y >= this.range - 1) this.top = end;
    else if (Math.abs(d) < this.el.clientHeight * 1.5) this.top += d / RH;
    else this.top = (y / this.range) * end;
    this.top = Math.max(0, Math.min(end, this.top));
    this.draw();
  }

  draw(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.paint();
    });
  }

  private page(p: number): string[][] | null {
    const have = this.pages.get(p);
    if (have !== undefined) return have;
    this.pages.set(p, null);
    const v = this.version;
    void this.fetchRows(p * PAGE, PAGE)
      .then((r) => {
        if (v !== this.version) return;
        this.pages.set(p, r);
        if (this.pages.size > 60)
          for (const k of this.pages.keys()) {
            if (this.pages.size <= 40) break;
            if (Math.abs(k - p) > 4) this.pages.delete(k);
          }
        this.draw();
      })
      .catch(() => {
        if (v === this.version) this.pages.delete(p);
      });
    return null;
  }

  private paint(): void {
    const m = this.meta;
    if (!m) return;
    const left = this.el.scrollLeft;
    const w = this.el.clientWidth;
    const n = m.cols.length;
    let a = 0;
    while (a < n - 1 && this.xs[a + 1] < left) a++;
    let b = a;
    while (b < n && this.xs[b] < left + w) b++;
    const x = (c: number) => GUT + this.xs[c] - left;
    const cw = (c: number) => this.xs[c + 1] - this.xs[c];
    let h = `<div class="g-corner" style="width:${GUT}px"></div>`;
    for (let c = a; c < b; c++)
      h += `<button data-c="${c}" class="${c === this.active ? 'on' : ''}${m.cols[c].kind ? (m.cols[c].kind < 3 ? ' num' : '') : ''}" style="left:${x(c)}px;width:${cw(c)}px" title="${esc(m.cols[c].name).replace(/"/g, '&quot;')}"><span>${esc(m.cols[c].name || String(c + 1))}</span>${this.filtered.has(c) ? '<i class="f"></i>' : ''}${this.sort.col === c && this.sort.dir ? `<i>${this.sort.dir === 1 ? '▲' : '▼'}</i>` : ''}</button>`;
    if (this.head.dataset.h !== h) {
      this.head.innerHTML = h;
      this.head.dataset.h = h;
    }
    const first = Math.floor(this.top);
    const count = Math.min(this.rows - first, Math.ceil(this.visible) + 2);
    let o = '';
    for (let i = 0; i < count; i++) {
      const r = first + i;
      const pg = this.page(Math.floor(r / PAGE));
      const row = pg?.[r % PAGE];
      o += `<div class="g-r${r % 6 > 2 ? ' z' : ''}" data-r="${r}" style="transform:translateY(${HEAD + (r - this.top) * RH}px)"><button class="g-n" style="width:${GUT}px" tabindex="-1">${row ? row[0] : ''}</button>`;
      if (row)
        for (let c = a; c < b; c++)
          o += `<span data-c="${c}" class="${m.cols[c].kind === 1 || m.cols[c].kind === 2 ? 'num' : ''}${c === this.active ? ' on' : ''}" style="left:${x(c)}px;width:${cw(c)}px">${esc((row[c + 1] ?? '').replace(/\s+/g, ' '))}</span>`;
      o += '</div>';
    }
    this.body.innerHTML = o;
    if (first + count + PAGE / 2 < this.rows) this.page(Math.floor((first + count + PAGE / 2) / PAGE));
  }
}
