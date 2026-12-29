import './style.css';
import { OP, type FilterSpec, type Groups, type Meta, type Stats } from './engine.ts';
import { Grid } from './grid.ts';
import { day, decimalComma, fill, initLang, L, lang, NAMES, num, setLang, short, type Lang } from './i18n.ts';
import type { Api } from './worker.ts';

initLang();
const app = document.querySelector('#app') as HTMLElement;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const $ = <T extends HTMLElement = HTMLElement>(q: string, r: ParentNode = document) =>
  r.querySelector(q) as T;

// The worker
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
type Waiting = { ok: (v: never) => void; no: (e: Error) => void; p?: (x: number) => void };
const waiting = new Map<number, Waiting>();
let nextId = 1;
let took = 0;
type Args<K extends keyof Api> =
  Parameters<Api[K]> extends [...infer A, (p: number) => void] ? A : Parameters<Api[K]>;

function call<K extends keyof Api>(
  fn: K,
  args: Args<K>,
  p?: (x: number) => void,
): Promise<Awaited<ReturnType<Api[K]>>> {
  const id = nextId++;
  if (fn !== 'cells' && fn !== 'row') busy(1);
  worker.postMessage({ id, fn, args });
  return new Promise<Awaited<ReturnType<Api[K]>>>((ok, no) =>
    waiting.set(id, { ok: ok as Waiting['ok'], no, p }),
  ).finally(() => {
    if (fn !== 'cells' && fn !== 'row') busy(-1);
  });
}

worker.onmessage = (
  m: MessageEvent<{ id: number; value?: unknown; error?: string; p?: number; ms?: number }>,
) => {
  const d = m.data;
  const w = waiting.get(d.id);
  if (!w) return;
  if (d.p !== undefined) {
    w.p?.(d.p);
    return;
  }
  waiting.delete(d.id);
  if (d.error) w.no(new Error(d.error));
  else {
    took = d.ms ?? 0;
    w.ok(d.value as never);
  }
};
let load = 0;

function busy(n: number): void {
  load += n;
  document.body.classList.toggle('busy', load > 0);
}

// State
let meta: Meta | null = null;
let name = '';
let shown = 0;
let filters: FilterSpec[] = [];
let search = '';
let active = -1;
let tab: 'rows' | 'sum' = 'rows';
let enc = 'utf-8';
let grid: Grid;
let warnings: string[] = [];
const sort = { col: -1, dir: 0 as 0 | 1 | 2 };
const sum = { col: 0, bucket: 0, agg: 0, val: 0 };

const isNum = (c: number) => {
  const k = meta!.cols[c]?.kind;
  return k === 1 || k === 2;
};

const isDate = (c: number) => (meta!.cols[c]?.kind ?? 0) > 2;
const title = (c: number) => (c < 0 ? L().any : meta!.cols[c].name || String(c + 1));

const specs = (): FilterSpec[] => [
  ...(search.trim() ? [{ col: -1, op: OP.contains, value: search }] : []),
  ...filters,
];

function fail(e: unknown): void {
  const m = (e as Error).message;
  const d = L();
  toast(d.err[m] ?? fill(d.oops, { e: m }), true);
  if (m === 'memory') {
    meta = null;
    landing();
  }
}

let tt = 0;

function toast(s: string, bad = false): void {
  let t = $('#toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.setAttribute('role', 'status');
    document.body.appendChild(t);
  }
  t.textContent = s;
  t.className = `on${bad ? ' bad' : ''}`;
  clearTimeout(tt);
  tt = window.setTimeout(() => (t.className = ''), bad ? 9000 : 3000);
}

function cover(text: string): (p: number) => void {
  const c = document.createElement('div');
  c.id = 'cover';
  c.innerHTML = `<p>${esc(text)}</p><progress max="1" value="0"></progress>`;
  $('#cover')?.remove();
  document.body.appendChild(c);
  return (p) => {
    $<HTMLProgressElement>('progress', c).value = p;
  };
}

const uncover = () => $('#cover')?.remove();

// Opening
const langBox = () =>
  `<select id="lang" aria-label="Language">${(Object.keys(NAMES) as Lang[]).map((l) => `<option value="${l}"${l === lang() ? ' selected' : ''}>${NAMES[l]}</option>`).join('')}</select>`;

function wire(): void {
  $<HTMLSelectElement>('#lang').onchange = (e) => {
    setLang((e.target as HTMLSelectElement).value as Lang);
    if (meta) workspace();
    else landing();
  };
  const f = $<HTMLInputElement>('#file');
  f.onchange = () => {
    if (f.files?.[0]) void openFile(f.files[0]);
    f.value = '';
  };
}

function landing(): void {
  const d = L();
  document.body.className = 'land';
  app.innerHTML = `<header><b class="logo">Greenbar</b>${langBox()}</header><main class="hero"><h1>${d.h1}</h1><p class="lead">${d.lead}</p><div class="acts"><label class="go">${d.choose}<input id="file" type="file" accept=".csv,.tsv,.txt,.tab,.gz,text/csv,text/plain"></label><button id="demo">${d.demo}</button></div><p class="small">${d.drop}</p><p class="small priv">${d.privacy}</p></main>`;
  wire();
  $('#demo').onclick = () => void openDemo();
}

async function openFile(f: File): Promise<void> {
  const p = cover(fill(L().opening, { f: f.name }));
  try {
    const r = await call('open', [f], p);
    opened(r.meta, r.encoding, f.name);
  } catch (e) {
    fail(e);
  } finally {
    uncover();
  }
}

async function openDemo(rows = 1e6): Promise<void> {
  cover(L().working);
  try {
    const r = await call('demo', [rows]);
    opened(r.meta, r.encoding, L().demoName);
  } catch (e) {
    fail(e);
  } finally {
    uncover();
  }
}

function opened(m: Meta, e: string, n: string): void {
  const old = $('#toast');
  if (old) old.className = '';
  meta = m;
  enc = e;
  name = n;
  shown = m.shown;
  filters = [];
  search = '';
  sort.col = -1;
  sort.dir = 0;
  tab = 'rows';
  const d = L();
  warnings = [
    ...(m.brokenQuote ? [fill(d.warnQuote, { n: num(m.brokenQuote) })] : []),
    ...(m.blank ? [fill(d.warnBlank, { n: num(m.blank) })] : []),
  ];
  const cols = m.cols.map((_, i) => i);
  active = cols.find(isNum) ?? cols.find(isDate) ?? 0;
  sum.col = cols.find((c) => m.cols[c].kind === 0 && c > 0) ?? 0;
  sum.bucket = 0;
  sum.agg = 0;
  sum.val = cols.find(isNum) ?? 0;
  if (innerWidth < 900) active = -1;
  workspace();
  status(took);
  if (warnings.length) toast(warnings.join(' '));
}

addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drag');
  document.body.dataset.drop = L().dropnow;
});
addEventListener('dragleave', (e) => {
  if (!(e as DragEvent).relatedTarget) document.body.classList.remove('drag');
});
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drag');
  const f = (e as DragEvent).dataTransfer?.files[0];
  if (f) void openFile(f);
});

// The table
function workspace(): void {
  const d = L();
  document.body.className = 'work';
  document.title = `${name} · Greenbar`;
  app.innerHTML = `<header><b class="logo">Greenbar</b><span class="fname" title="${esc(name)}">${esc(name)}</span><input id="search" type="search" placeholder="${d.search}" aria-label="${d.search}" value="${esc(search)}"><label class="btn">${d.open}<input id="file" type="file" accept=".csv,.tsv,.txt,.tab,.gz,text/csv,text/plain"></label><button id="save" class="go">${d.save}</button>${langBox()}</header>
  <nav><div class="tabs" role="tablist"><button role="tab" data-t="rows">${d.tabRows}</button><button role="tab" data-t="sum">${d.tabSum}</button></div><div id="chips"></div><p id="status" aria-live="polite"></p></nav>
  <div id="main"><div id="grid" dir="ltr" tabindex="0" role="region" aria-label="${d.tabRows}"></div><div id="sum" hidden></div><aside id="side"></aside></div>`;
  wire();
  grid = new Grid(
    $('#grid'),
    (a, n) => call('cells', [a, n]),
    (c) => pick(c),
    (r) => void record(r),
  );
  grid.active = active;
  grid.sort = sort;
  grid.filtered = new Set(filters.map((f) => f.col));
  grid.show(meta!, shown);
  let t = 0;
  $<HTMLInputElement>('#search').oninput = (e) => {
    search = (e.target as HTMLInputElement).value;
    clearTimeout(t);
    t = window.setTimeout(() => void apply(), 220);
  };
  $('#save').onclick = saveBox;
  app
    .querySelectorAll<HTMLElement>('[data-t]')
    .forEach((b) => (b.onclick = () => show(b.dataset.t as typeof tab)));
  chips();
  status();
  show(tab);
  void column();
}

function show(t: typeof tab): void {
  tab = t;
  app
    .querySelectorAll<HTMLElement>('[data-t]')
    .forEach((b) => b.setAttribute('aria-selected', String(b.dataset.t === t)));
  $('#grid').hidden = t !== 'rows';
  $('#side').hidden = t !== 'rows' || (active < 0 && !$('#side').dataset.record);
  $('#sum').hidden = t !== 'sum';
  if (t === 'sum') summary();
  else {
    grid.draw();
  }
}

function status(ms?: number): void {
  const d = L();
  const all = meta!.rows;
  $('#status').innerHTML =
    `<b>${shown === all ? fill(d.rows, { n: num(all) }) : fill(d.of, { n: num(shown), t: num(all) })}</b>${ms !== undefined ? ` <span>${fill(d.took, { s: num(Math.max(0.01, ms / 1000), ms < 100 ? 2 : 1) })}</span>` : ''}`;
}

const chipText = (f: FilterSpec) =>
  f.op === OP.broken
    ? L().brokenRows
    : `${f.col < 0 && (f.op === OP.unique || f.op === OP.repeated) ? L().wholeRow : title(f.col)} ${L().ops[f.op]}${needs(f.op) ? ` ${f.value}` : ''}`;

const needs = (op: number) => ![5, 6, 8, 9, 11].includes(op);

function chips(): void {
  $('#chips').innerHTML =
    filters
      .map((f, i) => `<button data-i="${i}" title="${L().close}">${esc(chipText(f))}<i>✕</i></button>`)
      .join('') + (filters.length > 1 ? `<button data-i="all" class="txt">${L().clear}</button>` : '');
  $('#chips')
    .querySelectorAll<HTMLElement>('button')
    .forEach(
      (b) =>
        (b.onclick = () => {
          if (b.dataset.i === 'all') filters = [];
          else filters.splice(Number(b.dataset.i), 1);
          void apply();
        }),
    );
}

let round = 0;

async function apply(): Promise<void> {
  const r = ++round;
  chips();
  try {
    const n = await call('filter', [specs()]);
    const ms = took;
    if (r !== round) return;
    shown = n;
    grid.filtered = new Set(filters.map((f) => f.col));
    grid.show(meta!, n);
    status(ms);
    if (tab === 'sum') summary();
    else void column();
    if (!n) toast(L().none);
  } catch (e) {
    fail(e);
  }
}

const add = (...f: FilterSpec[]) => {
  filters = [
    ...filters.filter(
      (x) =>
        !f.some(
          (y) =>
            y.col === x.col &&
            y.op === x.op &&
            !(y.op === OP.contains || y.op === OP.notEquals || y.op === OP.lacks),
        ),
    ),
    ...f,
  ];
  void apply();
};

async function resort(col: number, dir: 0 | 1 | 2): Promise<void> {
  sort.col = col;
  sort.dir = dir;
  try {
    await call('sort', [col, dir]);
    const ms = took;
    grid.show(meta!, shown);
    status(ms);
    buttons();
  } catch (e) {
    fail(e);
  }
}

function buttons(): void {
  $('#side')
    .querySelectorAll<HTMLElement>('[data-s]')
    .forEach((b) =>
      b.setAttribute(
        'aria-pressed',
        String(sort.col === active && sort.dir === Number(b.dataset.s) && sort.dir > 0),
      ),
    );
}

function pick(c: number): void {
  active = c;
  grid.active = c;
  delete $('#side').dataset.record;
  $('#side').hidden = false;
  grid.draw();
  void column();
}

// One column, looked at closely
const val = (x: number, c: number) => (isDate(c) ? day(x, x % 86400 !== 0) : num(x, 2));

/** A number as the column itself writes it, so that the engine reads it back the same. */
const raw = (x: number, c: number) =>
  isDate(c)
    ? new Date(x * 1000).toISOString().slice(0, 19).replace('T', ' ')
    : meta!.cols[c].kind === 2
      ? String(+x.toPrecision(12)).replace('.', ',')
      : String(+x.toPrecision(12));

let colRound = 0;

async function column(): Promise<void> {
  const side = $('#side');
  const c = active;
  const d = L();
  const r = ++colRound;
  if (side.dataset.record) return;
  if (c < 0) {
    side.hidden = true;
    return;
  }
  let s: Stats;
  try {
    s = await call('stats', [c]);
  } catch (e) {
    fail(e);
    return;
  }
  if (r !== colRound || side.dataset.record || !side.isConnected) return;
  const n = s.rows - s.empty;

  const facts: [string, string][] = [
    [d.filled, num(n)],
    [d.empty, num(s.empty)],
    [d.distinct, `${s.more ? '> ' : ''}${num(s.distinct)}`],
  ];

  if (s.bad) facts.push([d.bad, num(s.bad)]);
  if (s.n) {
    if (isDate(c)) facts.push([d.first, val(s.min!, c)], [d.last, val(s.max!, c)]);
    else
      facts.push(
        [d.sum, num(s.sum!)],
        [d.avg, num(s.sum! / s.n)],
        [d.median, num(s.median!)],
        [d.min, num(s.min!)],
        [d.max, num(s.max!)],
        [d.middle, `${num(s.q1!)} … ${num(s.q3!)}`],
      );
  }
  const bins = s.bins ?? [];
  const hi = Math.max(1, ...bins);
  const top = s.distinct > 1 && (s.top[0]?.[1] ?? 0) > 1 ? s.top : [];
  const tmax = Math.max(1, ...top.map((x) => x[1]));
  const lo = (i: number) => s.from! + i * s.step!;
  const ops = (meta!.cols[c].kind ? [12, 13, 3, 4, 1, 2, 5, 6, 8, 9] : [0, 10, 1, 2, 7, 5, 6, 8, 9])
    .map((o) => `<option value="${o}">${d.ops[o]}</option>`)
    .join('');
  side.innerHTML = `<div class="s-head"><h2>${esc(title(c))}</h2><button class="x" aria-label="${d.close}">✕</button></div>
   <div class="row"><button data-s="1">${d.up}</button><button data-s="2">${d.down}</button>${sort.dir ? `<button data-s="0">${d.unsort}</button>` : ''}</div>
   <form id="ff"><select aria-label="${d.filter}">${ops}</select><input aria-label="${d.value}" placeholder="${d.value}"><button class="go">${d.filter}</button></form>
   <dl>${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
   ${bins.length > 1 ? `<h3>${d.spread}</h3><div class="hist" role="group">${bins.map((b, i) => `<button data-b="${i}" aria-label="${esc(`${val(lo(i), c)} … ${val(lo(i + 1), c)}: ${num(b)}`)}"><i style="height:${b ? Math.max(1.5, (b / hi) * 100) : 0}%"></i></button>`).join('')}</div><div class="axis"><span>${isDate(c) ? day(lo(0)) : short(lo(0))}</span><span>${isDate(c) ? day(lo(bins.length)) : short(lo(bins.length))}</span></div><p class="small">${d.click}${s.cutLow || s.cutHigh ? ` ${d.cut}` : ''}</p>` : ''}
   ${top.length ? `<h3>${d.common}</h3><ul class="bars">${top.map(([v, k], i) => `<li><button data-v="${i}"><span>${v ? esc(v) : d.blank}</span><b>${num(k)}</b><i style="width:${(k / tmax) * 100}%"></i></button></li>`).join('')}</ul>` : ''}
   <h3>${d.kind}</h3><select id="kind">${d.kinds.map((k, i) => `<option value="${i}"${i === meta!.cols[c].kind ? ' selected' : ''}>${k}</option>`).join('')}</select>
   <h3>${d.tools}</h3><div class="col"><button data-f="8">${d.dedupe}</button><button data-f="9">${d.showDup}</button><button data-f="11">${d.showBroken}</button></div>
   <h3>${d.lines}</h3><label class="check"><input type="checkbox" id="hdr"${meta!.header ? ' checked' : ''}> ${d.headerOn}</label><label class="line">${d.sep} <select id="sep">${Object.entries(
     d.seps,
   )
     .map(
       ([k, v]) =>
         `<option value="${k.charCodeAt(0)}"${k.charCodeAt(0) === meta!.delim ? ' selected' : ''}>${v}</option>`,
     )
     .join('')}</select></label><p class="small">${d.enc}: ${enc}. ${warnings.map(esc).join(' ')}</p>`;
  buttons();
  $('.x', side).onclick = () => {
    active = -1;
    grid.active = -1;
    side.hidden = true;
    grid.draw();
  };
  side
    .querySelectorAll<HTMLElement>('[data-s]')
    .forEach((b) => (b.onclick = () => void resort(c, Number(b.dataset.s) as 0 | 1 | 2)));
  const form = $<HTMLFormElement>('#ff', side);
  const op = $<HTMLSelectElement>('select', form);
  const v = $<HTMLInputElement>('input', form);
  op.onchange = () => {
    v.hidden = !needs(Number(op.value));
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (needs(Number(op.value)) && !v.value.trim()) {
      v.focus();
      return;
    }
    add({ col: c, op: Number(op.value), value: v.value.trim() });
  };
  side.querySelectorAll<HTMLElement>('[data-b]').forEach((b) => {
    const i = Number(b.dataset.b);
    b.onclick = () => {
      const f: FilterSpec[] = [];
      if (!(i === 0 && s.cutLow)) f.push({ col: c, op: OP.atLeast, value: raw(lo(i), c) });
      if (!(i === bins.length - 1 && s.cutHigh)) f.push({ col: c, op: OP.less, value: raw(lo(i + 1), c) });
      add(...f);
    };
    tip(b, `${val(lo(i), c)} … ${val(lo(i + 1), c)}`, fill(d.rows, { n: num(bins[i]) }));
  });
  side.querySelectorAll<HTMLElement>('[data-v]').forEach((b) => {
    const [t, k] = top[Number(b.dataset.v)];
    b.onclick = () => add({ col: c, op: OP.equals, value: t });
    tip(b, t, `${num((k / Math.max(1, n)) * 100, 1)} %`);
  });
  side
    .querySelectorAll<HTMLElement>('[data-f]')
    .forEach((b) => (b.onclick = () => add({ col: -1, op: Number(b.dataset.f), value: '' })));

  const setup = async (o: { header?: boolean; kind?: [number, number] }) => {
    meta = await call('setup', [{ ...o, filters: specs() }]);
    shown = meta.shown;
    grid.show(meta, shown);
    status(took);
    void column();
  };

  $<HTMLSelectElement>('#kind', side).onchange = (e) =>
    void setup({ kind: [c, Number((e.target as HTMLSelectElement).value)] }).catch(fail);
  $<HTMLInputElement>('#hdr', side).onchange = (e) =>
    void setup({ header: (e.target as HTMLInputElement).checked }).catch(fail);
  $<HTMLSelectElement>('#sep', side).onchange = (e) => {
    void call('redo', [Number((e.target as HTMLSelectElement).value)])
      .then((m) => opened(m, enc, name))
      .catch(fail);
  };
}

/** A small label that follows the pointer or the keyboard focus. */
function tip(el: HTMLElement, a: string, b: string): void {
  const on = (x: number, y: number) => {
    let t = $('#tip');
    if (!t) {
      t = document.createElement('div');
      t.id = 'tip';
      document.body.appendChild(t);
    }
    t.innerHTML = `<b>${esc(b)}</b><span>${esc(a.slice(0, 200))}</span>`;
    t.style.display = 'block';
    const w = t.offsetWidth;
    t.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, x - w / 2))}px`;
    t.style.top = `${Math.max(8, y - t.offsetHeight - 14)}px`;
  };

  const off = () => {
    const t = $('#tip');
    if (t) t.style.display = 'none';
  };

  el.onpointermove = (e) => on(e.clientX, e.clientY);
  el.onpointerleave = off;
  el.onfocus = () => {
    if (el.matches(':focus-visible')) {
      const r = el.getBoundingClientRect();
      on(r.left + r.width / 2, r.top);
    }
  };
  el.onblur = off;
  el.addEventListener('click', off);
}

async function record(at: number): Promise<void> {
  const side = $('#side');
  const d = L();
  const r = await call('row', [at]);
  if (!r) return;
  side.dataset.record = '1';
  side.hidden = false;
  const n = Math.max(meta!.cols.length, r.length - 1);
  side.innerHTML = `<div class="s-head"><h2>${fill(d.record, { n: num(Number(r[0])) })}</h2><button class="x" aria-label="${d.close}">✕</button></div><dl class="rec">${Array.from({ length: n }, (_, i) => `<div><dt>${esc(meta!.cols[i]?.name || String(i + 1))}</dt><dd>${r[i + 1] ? esc(r[i + 1]) : `<em>${d.blank}</em>`}</dd></div>`).join('')}</dl><button id="cp">${d.copy}</button>`;
  $('.x', side).onclick = () => {
    delete side.dataset.record;
    side.hidden = active < 0;
    void column();
  };
  $('#cp', side).onclick = () => {
    void navigator.clipboard.writeText(r.slice(1).join('\t')).then(() => toast(d.copied));
  };
}

// Summary
let sumRound = 0;

function summary(): void {
  const d = L();
  const box = $('#sum');
  const all = meta!.cols.map((_, i) => i);
  const nums = all.filter(isNum);
  if (!isDate(sum.col)) sum.bucket = 0;
  else if (!sum.bucket) sum.bucket = 2;
  if (!nums.length) sum.agg = 0;
  else if (!isNum(sum.val)) sum.val = nums[0];
  const opt = (v: number, t: string, on: boolean) =>
    `<option value="${v}"${on ? ' selected' : ''}>${esc(t)}</option>`;
  box.innerHTML = `<div class="ask"><label>${d.by} <select id="s-col">${all.map((c) => opt(c, title(c), c === sum.col)).join('')}</select></label>${isDate(sum.col) ? `<select id="s-b" aria-label="${d.by}">${d.buckets.map((b, i) => (i ? opt(i, b, i === sum.bucket) : '')).join('')}</select>` : ''}<label>${d.show} <select id="s-agg">${d.aggs.map((a, i) => (i && !nums.length ? '' : opt(i, a, i === sum.agg))).join('')}</select></label>${sum.agg ? `<label>${d.ofcol} <select id="s-val">${nums.map((c) => opt(c, title(c), c === sum.val)).join('')}</select></label>` : ''}<button id="s-save">${d.saveSum}</button></div><div id="s-out"></div>`;

  const on = (id: string, f: (v: number) => void) => {
    const e = $<HTMLSelectElement>(id);
    if (e)
      e.onchange = () => {
        f(Number(e.value));
        summary();
      };
  };

  on('#s-col', (v) => {
    sum.col = v;
    sum.bucket = 0;
  });
  on('#s-b', (v) => (sum.bucket = v));
  on('#s-agg', (v) => (sum.agg = v));
  on('#s-val', (v) => (sum.val = v));
  $('#s-save').onclick = () =>
    void call('groupCsv', [decimalComma() ? 59 : 44])
      .then((b) => download(b, 'summary.csv'))
      .catch(fail);
  void drawSummary();
}

async function drawSummary(): Promise<void> {
  const r = ++sumRound;
  const d = L();
  const { col, bucket, agg, val: vc } = sum;
  let g: Groups;
  try {
    g = await call('group', [col, bucket, agg, vc]);
  } catch (e) {
    fail(e);
    return;
  }
  if (r !== sumRound || tab !== 'sum') return;
  status(took);
  const hi = Math.max(1e-12, ...g.rows.map((x) => x[1] ?? 0));
  const out = $('#s-out');
  const lab = (s: string) => (s === '' ? d.blank : bucket === 4 ? (d.week[Number(s) - 1] ?? s) : s);
  const additive = agg < 2;
  const neg = g.rows.some((x) => x[1] < 0);
  const head = agg ? `${d.aggs[agg]}: ${title(vc)}` : d.aggs[0];
  const time = bucket > 0 ? g.rows.filter((x) => x[0] !== '') : [];
  const ticks = niceTicks(hi);
  const plot =
    time.length > 1 && !neg
      ? `<figure><figcaption>${esc(head)}</figcaption><div class="plot"><div class="yax">${ticks.map((t) => `<span style="bottom:${(t / ticks[ticks.length - 1]) * 100}%">${short(t)}</span>`).join('')}</div><div class="cols">${ticks.map((t) => `<hr style="bottom:${(t / ticks[ticks.length - 1]) * 100}%">`).join('')}${time.map((x, i) => `<div data-g="${i}" tabindex="0"><i style="height:${((x[1] ?? 0) / ticks[ticks.length - 1]) * 100}%"></i></div>`).join('')}</div></div><div class="xax">${pickLabels(time.map((x) => lab(x[0])))}</div></figure>`
      : '';
  out.innerHTML = `${plot}<table><thead><tr><th>${esc(title(col))}</th><th class="num">${esc(head)}</th><th class="b"></th>${agg ? `<th class="num">${d.aggs[0]}</th>` : ''}${additive && !neg ? `<th class="num">${d.share}</th>` : ''}</tr></thead><tbody>${g.rows.map((x, i) => `<tr><td>${bucket ? esc(lab(x[0])) : `<button data-k="${i}">${esc(lab(x[0]))}</button>`}</td><td class="num">${x[1] === null ? '' : num(x[1])}</td><td class="b"><i style="width:${Math.max(0, ((x[1] ?? 0) / hi) * 100)}%"></i></td>${agg ? `<td class="num">${num(x[2])}</td>` : ''}${additive && !neg ? `<td class="num">${g.total ? num((x[1] / g.total) * 100, 1) : 0} %</td>` : ''}</tr>`).join('')}</tbody></table><p class="small">${g.groups > 400 ? fill(d.firstGroups, { n: num(g.groups) }) : fill(d.groups, { n: num(g.groups) })}</p>`;
  out.querySelectorAll<HTMLElement>('[data-g]').forEach((e) => {
    const x = time[Number(e.dataset.g)];
    tip(e, lab(x[0]), num(x[1]));
  });
  out.querySelectorAll<HTMLElement>('[data-k]').forEach(
    (e) =>
      (e.onclick = () => {
        const v = g.rows[Number(e.dataset.k)][0];
        tab = 'rows';
        show('rows');
        add(v === '' ? { col, op: OP.empty, value: '' } : { col, op: OP.equals, value: v });
      }),
  );
}

function niceTicks(hi: number): number[] {
  const p = 10 ** Math.floor(Math.log10(hi / 3));
  const s = [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => hi / x <= 4.2)!;
  return Array.from({ length: Math.ceil(hi / s) + 1 }, (_, i) => i * s);
}

/** At most a dozen labels, evenly picked. */
function pickLabels(l: string[]): string {
  const step = Math.ceil(l.length / (innerWidth < 700 ? 5 : 12));
  return l.map((s, i) => `<span>${i % step === 0 ? esc(s) : ''}</span>`).join('');
}

// Saving
function download(b: Blob, n: string): void {
  const u = URL.createObjectURL(b);
  const a = document.createElement('a');
  a.href = u;
  a.download = n;
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}

function saveBox(): void {
  const d = L();
  const b = document.createElement('dialog');
  b.innerHTML = `<h2>${fill(d.saveT, { n: num(shown) })}</h2>${(
    [
      ['x', d.asXlsx, d.asXlsxP],
      ['44', d.asCsv, d.asCsvP],
      ['59', d.asCsv2, d.asCsv2P],
    ] as const
  )
    .map(([k, t, p]) => `<button data-k="${k}"><b>${t}</b><span>${p}</span></button>`)
    .join('')}<button class="txt">${d.close}</button>`;
  document.body.appendChild(b);
  b.showModal();

  const end = () => {
    b.close();
    b.remove();
  };

  b.oncancel = end;
  b.onclick = (e) => {
    if (e.target === b) end();
  };
  $('.txt', b).onclick = end;
  b.querySelectorAll<HTMLElement>('[data-k]').forEach(
    (x) =>
      (x.onclick = async () => {
        end();
        const base =
          (name
            .replace(/\.(csv|tsv|txt|tab|gz)$/gi, '')
            .replace(/\.(csv|tsv|txt)$/i, '')
            .replace(/[\\/:*?"<>|]/g, '') || 'table') + (shown < meta!.rows ? '-part' : '');
        const p = cover(d.saving);
        try {
          download(
            x.dataset.k === 'x'
              ? await call('xlsx', [shown], p)
              : await call('csv', [shown, Number(x.dataset.k)], p),
            `${base}.${x.dataset.k === 'x' ? 'xlsx' : 'csv'}`,
          );
          status(took);
        } catch (e) {
          fail(e);
        } finally {
          uncover();
        }
      }),
  );
}

landing();
if (location.hash === '#demo') void openDemo();
if (import.meta.env.DEV)
  Object.assign(window, {
    gb: {
      openFile,
      openDemo,
      call,
      get grid() {
        return grid;
      },
    },
  });
