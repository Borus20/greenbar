/// <reference lib="webworker" />
import url from './engine.wasm?url';
import { Engine, type FilterSpec, type Groups, type Meta, type Stats } from './engine.ts';

let e: Engine;
let ready: Promise<void> | null = null;

const start = () =>
  (ready ??= (async () => {
    const r = await fetch(url);
    e = new Engine((await WebAssembly.instantiate(await r.arrayBuffer(), {})).instance);
  })());

/** Old files come in Windows encodings. The engine wants UTF-8. */
function encoding(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  if (b.length > 8 && b.length % 1 === 0) {
    let z = 0;
    const n = Math.min(b.length, 400) & ~1;
    for (let i = 1; i < n; i += 2) z += +(b[i] === 0);
    if (z > n * 0.4) return 'utf-16le';
  }
  for (let cut = 0; cut < 4; cut++)
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, b.length - cut));
      return 'utf-8';
    } catch {
      /* perhaps only the last letter is cut in half */
    }
  let high = 0;
  let pairs = 0;
  let letters = 0;
  for (let i = 0; i < b.length; i++) {
    const h = b[i] >= 0xc0;
    if (h) {
      high++;
      if (b[i - 1] >= 0xc0) pairs++;
    }
    if (h || ((b[i] | 32) >= 97 && (b[i] | 32) <= 122)) letters++;
  }
  return high > letters * 0.2 && pairs > high * 0.5 ? 'windows-1251' : 'windows-1252';
}

const api = {
  async open(file: File, progress: (p: number) => void): Promise<{ meta: Meta; encoding: string }> {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (head[0] === 0x50 && head[1] === 0x4b) throw new Error(/\.xls/i.test(file.name) ? 'xlsx' : 'zip');
    if (head[0] === 0xd0 && head[1] === 0xcf) throw new Error('xlsx');
    const gz = head[0] === 0x1f && head[1] === 0x8b;
    if (file.size > 2_000_000_000) throw new Error('big');
    let read = 0;
    const counted = file.stream().pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(b, c) {
          read += b.length;
          progress(read / file.size);
          c.enqueue(b);
        },
      }),
    );
    const reader = (gz ? counted.pipeThrough(new DecompressionStream('gzip')) : counted).getReader();
    let first = new Uint8Array(0);
    let end = false;
    while (!end && first.length < 65536) {
      const r = await reader.read();
      end = r.done;
      if (r.value) {
        const n = new Uint8Array(first.length + r.value.length);
        n.set(first);
        n.set(r.value, first.length);
        first = n;
      }
    }
    if (!first.length) throw new Error('empty');
    const enc = encoding(first.subarray(0, 1 << 18));
    const dec = enc === 'utf-8' ? null : new TextDecoder(enc);
    const utf = new TextEncoder();
    e.open(
      gz
        ? Math.min(file.size * 4, 1_000_000_000)
        : dec
          ? Math.min(file.size * 1.3, 2_000_000_000)
          : file.size,
    );
    let total = 0;

    const push = (b: Uint8Array) => {
      const v = dec ? utf.encode(dec.decode(b, { stream: true })) : b;
      total += v.length;
      if (total > 2_000_000_000) throw new Error('big');
      for (let i = 0; i < v.length; i += 1 << 24) e.push(v.subarray(i, i + (1 << 24)));
    };

    push(first);
    while (!end) {
      const r = await reader.read();
      end = r.done;
      if (r.value) push(r.value);
    }
    if (dec) {
      const t = utf.encode(dec.decode());
      if (t.length) e.push(t);
    }
    if (!e.finish() && !e.meta().rows) throw new Error('empty');
    return { meta: e.meta(), encoding: enc };
  },
  async demo(rows: number) {
    e.demo(rows);
    return { meta: e.meta(), encoding: 'utf-8' };
  },
  async redo(delim: number) {
    e.redo(delim);
    return e.meta();
  },
  async setup(o: { header?: boolean; kind?: [number, number]; filters: FilterSpec[] }) {
    if (o.header !== undefined) e.header(o.header);
    if (o.kind) e.kind(...o.kind);
    e.filter(o.filters);
    return e.meta();
  },
  async cells(from: number, count: number) {
    return e.cells(from, count, 200);
  },
  async row(at: number) {
    return e.cells(at, 1, 100000)[0];
  },
  async filter(f: FilterSpec[]) {
    return e.filter(f);
  },
  async sort(col: number, dir: 0 | 1 | 2) {
    e.sort(col, dir);
  },
  async stats(col: number): Promise<Stats> {
    return e.stats(col);
  },
  async group(col: number, bucket: number, agg: number, val: number): Promise<Groups> {
    return e.group(col, bucket, agg, val);
  },
  async groupCsv(delim: number) {
    return new Blob(['\uFEFF', e.groupCsv(delim)], { type: 'text/csv' });
  },
  async csv(rows: number, delim: number, progress: (p: number) => void) {
    const parts: BlobPart[] = ['\uFEFF'];
    let n = 0;
    const size = Math.max(1, e.meta().bytes);
    for (const b of e.csv(0, rows, delim)) {
      n += b.length;
      progress(Math.min(1, n / size));
      parts.push(new Blob([b]));
    }
    return new Blob(parts, { type: 'text/csv' });
  },
  async xlsx(rows: number, progress: (p: number) => void) {
    return e.xlsx(rows, (d) => progress(d / rows));
  },
};

export type Api = typeof api;
let queue = Promise.resolve();
self.onmessage = (m: MessageEvent<{ id: number; fn: keyof Api; args: unknown[] }>) => {
  const { id, fn, args } = m.data;
  queue = queue.then(async () => {
    try {
      await start();
      const t = performance.now();
      const value = await (api[fn] as (...a: unknown[]) => Promise<unknown>)(...args, (p: number) =>
        self.postMessage({ id, p }),
      );
      self.postMessage({ id, value, ms: performance.now() - t });
    } catch (x) {
      const s = String((x as Error).message ?? x);
      self.postMessage({ id, error: /memory|unreachable|alloc/i.test(s) ? 'memory' : s });
      if (x instanceof WebAssembly.RuntimeError) ready = null;
    }
  });
};
