// node test/speed.ts [rows]: how long things take on this computer
import { readFileSync } from 'node:fs';
import { Engine, OP } from '../src/engine.ts';
const mod = new WebAssembly.Module(readFileSync(new URL('../src/engine.wasm', import.meta.url)));
const n = Number(process.argv[2] ?? 1e6);
const e = new Engine(new WebAssembly.Instance(mod, {}));

const time = <T>(what: string, f: () => T): T => {
  const t = performance.now();
  const r = f();
  console.log(what.padEnd(34), (performance.now() - t).toFixed(0).padStart(6), 'ms');
  return r;
};

time('make up the rides', () => e.demo(n));
const bytes = e.meta().bytes;
const parts = [...e.csv(0, n, 44)];
console.log(n, 'rows,', (bytes / 1e6).toFixed(0), 'MB');
time('open the file', () => {
  e.open(bytes);
  parts.forEach((p) => e.push(p));
  e.finish();
});
console.log(
  e
    .meta()
    .cols.map((c) => `${c.name}:${c.kind}`)
    .join(' '),
);
time('search all columns', () => e.filter([{ col: -1, op: OP.contains, value: 'zoo' }]));
console.log(e.meta().shown);
time('fare over 40', () => e.filter([{ col: 7, op: OP.more, value: '40' }]));
console.log(e.meta().shown);
e.filter([]);
time('sort by fare', () => e.sort(7, 2));
time('sort by street', () => e.sort(2, 1));
time('sort by time', () => e.sort(1, 2));
time('file order', () => e.sort(0, 0));
time('look at fare', () => e.stats(7));
time('look at ride (all different)', () => e.stats(0));
console.log(JSON.stringify(time('fare by street', () => e.group(2, 0, 2, 7))).slice(0, 200));
console.log(JSON.stringify(time('rides by hour', () => e.group(1, 5, 0, 0))).slice(0, 300));
time('find repeated rows', () => e.filter([{ col: -1, op: OP.repeated, value: '' }]));
e.filter([]);
const t = performance.now();
const b = await e.xlsx(e.meta().shown);
console.log(
  'save as Excel'.padEnd(34),
  (performance.now() - t).toFixed(0),
  'ms,',
  (b.size / 1e6).toFixed(0),
  'MB',
);
console.log('memory', Math.round(process.memoryUsage().external / 1e6), 'MB');
