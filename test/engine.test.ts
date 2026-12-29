import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, OP } from '../src/engine.ts';

const mod = new WebAssembly.Module(readFileSync(new URL('../src/engine.wasm', import.meta.url)));
const enc = new TextEncoder();
const dec = new TextDecoder();

function load(text: string | Uint8Array, piece = 1 << 20): Engine {
  const e = new Engine(new WebAssembly.Instance(mod, {}));
  const b = typeof text === 'string' ? enc.encode(text) : text;
  e.open(b.length);
  for (let i = 0; i < b.length; i += piece) e.push(b.subarray(i, i + piece));
  e.finish();
  return e;
}

const rows = (e: Engine, n = 1e6) => e.cells(0, n, 1e6).map((r) => r.slice(1));
const col = (e: Engine, c: number) => rows(e).map((r) => r[c]);
const join2 = (g: Generator<Uint8Array>) => dec.decode(Buffer.concat([...g]));
let seed = 7;

const rnd = (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return Math.floor((seed / 0x7fffffff) * n) % n;
};

test('quotes, line ends inside cells, a byte order mark, blank lines', () => {
  const e = load(
    '\uFEFFname,note\r\n"Smith, John","said ""hi"""\r\n\r\nAnn,"two\r\nlines"\r\nBob,5" pipe\r\n"",x',
  );
  assert.deepEqual(rows(e), [
    ['Smith, John', 'said "hi"'],
    ['Ann', 'two\r\nlines'],
    ['Bob', '5" pipe'],
    ['', 'x'],
  ]);
  assert.equal(e.meta().header, true);
  assert.deepEqual(
    e.meta().cols.map((c) => c.name),
    ['name', 'note'],
  );
  assert.equal(e.meta().blank, 1);
});
test('the separator is found', () => {
  for (const [d, s] of [
    [59, 'a;b;c\n1,5;2;x\n3,5;4;y\n'],
    [9, 'a\tb\n1\t2, 3\n3\t4, 5\n'],
    [124, 'a|b\nx, y|2\nz|3\n'],
    [44, 'a,b\n"x;y;z",1\n"p;q;r",2\n'],
    [44, 'alone\n1\n2\n'],
  ] as const)
    assert.equal(load(s).meta().delim, d, s);
});
test('kinds of columns: numbers both ways, dates, codes that must stay text', () => {
  const e = load(
    'zip;euro;when;iban;us;t\n01234;1.234,50 €;31.12.2025;12345678901234567890;$1,234.50;a\n99999;-0,5;01.02.2025 13:05;22345678901234567890;(12.00);b\n',
  );
  assert.deepEqual(
    e.meta().cols.map((c) => c.kind),
    [0, 2, 4, 0, 1, 0],
  );
  const s = e.stats(1);
  assert.equal(s.sum, 1234);
  assert.equal(e.stats(4).min, -12);
  assert.equal(new Date(e.stats(2).max! * 1000).toISOString(), '2025-12-31T00:00:00.000Z');
  assert.deepEqual(load('d,x\n12/31/2025,1\n01/02/2025,2\n').meta().cols[0].kind, 5);
  assert.deepEqual(load('d,x\n31/12/2025,1\n01/02/2025,2\n').meta().cols[0].kind, 4);
  assert.equal(load('v,x\n0.125,1\n0.250,2\n').stats(0).sum, 0.375);
  assert.equal(load('v;x\n0.125;1\n0.250;2\n').stats(0).sum, 0.375);
});
test('a quote that is never closed does not eat the file', () => {
  const e = load('a,b\n1,"oops\n' + Array.from({ length: 500 }, (_, i) => `${i},z\n`).join(''));
  assert.equal(e.meta().shown, 501);
  assert.ok(e.meta().brokenQuote > 0);
});
test('sorting: numbers, text without case and accents, empties last, order kept among equals', () => {
  const e = load(
    'n,t,i\n10,Zoe,1\n9,ärger,2\n,adam,3\n-3.5,Bob,4\n9,abcdefghij2,5\n1e3,abcdefghij1,6\n0,Ёлка,7\n-0.25,ель,8\n',
  );
  e.sort(0, 1);
  assert.deepEqual(col(e, 2), ['4', '8', '7', '2', '5', '1', '6', '3']);
  e.sort(0, 2);
  assert.deepEqual(col(e, 2), ['6', '1', '2', '5', '7', '8', '4', '3']);
  e.sort(1, 1);
  assert.deepEqual(col(e, 2), ['6', '5', '3', '2', '4', '1', '7', '8']);
  e.sort(1, 0);
  assert.deepEqual(col(e, 2), ['1', '2', '3', '4', '5', '6', '7', '8']);
});
test('filters', () => {
  const e = load(
    'n,t,d\n10,Straße,2025-01-01 10:00\n9,МОСКВА,2025-01-02\n,"a ""q"" b",2025-02-01\n9,Москва река,\n',
  );

  const f = (c: number, op: number, value = '') => {
    e.filter([{ col: c, op, value }]);
    return e.cells(0, 9).map((r) => +r[0]);
  };

  assert.deepEqual(f(1, OP.contains, 'москва'), [2, 4]);
  assert.deepEqual(f(1, OP.contains, 'STR'), [1]);
  assert.deepEqual(f(1, OP.contains, '"q"'), [3]);
  assert.deepEqual(f(1, OP.equals, 'москва'), [2]);
  assert.deepEqual(f(0, OP.more, '9'), [1]);
  assert.deepEqual(f(0, OP.atLeast, '9'), [1, 2, 4]);
  assert.deepEqual(f(0, OP.empty), [3]);
  assert.deepEqual(f(0, OP.equals, '9.0'), [2, 4]);
  assert.deepEqual(f(2, OP.equals, '2025-01-01'), [1]);
  assert.deepEqual(f(2, OP.less, '2.1.2025'), [1]);
  assert.deepEqual(f(0, OP.unique), [1, 2, 3]);
  assert.deepEqual(f(0, OP.repeated), [2, 4]);
  assert.deepEqual(f(-1, OP.contains, 'река'), [4]);
  assert.deepEqual(f(1, OP.starts, 'мос'), [2, 4]);
  assert.deepEqual(f(1, OP.lacks, 'москва'), [1, 3]);
  e.filter([
    { col: 0, op: OP.equals, value: '9' },
    { col: 2, op: OP.filled, value: '' },
  ]);
  assert.equal(e.meta().shown, 1);
  assert.equal(load('a,b\n1,2\n1,2,3\n4\n').filter([{ col: -1, op: OP.broken, value: '' }]) >= 1, true);
});
test('groups and time buckets', () => {
  const e = load('who,when,sum\na,2025-01-31,1.5\nb,2025-02-01,2\na,2025-02-28 23:00,3\n"a",,4\n');
  assert.deepEqual(e.group(0, 0, 1, 2).rows, [
    ['a', 8.5, 3],
    ['b', 2, 1],
  ]);
  assert.deepEqual(e.group(1, 2, 0, 0).rows, [
    ['2025-01', 1, 1],
    ['2025-02', 2, 2],
    ['', 1, 1],
  ]);
  assert.equal(e.group(1, 4, 0, 0).rows[0][0], '5');
  assert.equal(dec.decode(e.groupCsv(59)).split('\r\n')[0], 'when;rows');
});
test('random tables read the same as in Python, and come back the same', () => {
  const dir = mkdtempSync(join(tmpdir(), 'greenbar-'));
  const alphabet = ['a', 'B', 'ж', '"', ',', '\n', '\r\n', ' ', '1', '7', '.', '€', 'x;y', '\t'];
  const tables = Array.from({ length: 300 }, () => {
    const w = 2 + rnd(5);
    return Array.from({ length: 3 + rnd(30) }, () =>
      Array.from(
        { length: w },
        (_, c) =>
          (c === 0 ? 'k' : '') +
          Array.from({ length: rnd(6) }, () => alphabet[rnd(alphabet.length)]).join(''),
      ),
    );
  });
  const q = (s: string) => (/[",\r\n]/.test(s) || rnd(4) === 0 ? `"${s.replaceAll('"', '""')}"` : s);
  const out: string[] = [];
  tables.forEach((t, i) => {
    const text = t.map((r) => r.map(q).join(',')).join(rnd(2) ? '\n' : '\r\n');
    writeFileSync(join(dir, `${i}.csv`), text);
    const e = new Engine(new WebAssembly.Instance(mod, {}));
    const b = enc.encode(text);
    const piece = 1 + rnd(40);
    e.open(b.length, 44);
    for (let k = 0; k < b.length; k += piece) e.push(b.subarray(k, k + piece));
    e.finish();
    e.header(false);
    e.filter([]);
    assert.deepEqual(rows(e), t, `table ${i}`);
    out.push(JSON.stringify(rows(e)));
    e.meta().cols.forEach((_, c) => e.kind(c, 0));
    const again = join2(e.csv(0, 1e9, 59));
    const e2 = new Engine(new WebAssembly.Instance(mod, {}));
    const b2 = enc.encode(again);
    e2.open(b2.length, 59);
    e2.push(b2);
    e2.finish();
    e2.header(false);
    e2.filter([]);
    assert.deepEqual(rows(e2).slice(1), t);
  });
  writeFileSync(join(dir, 'out.json'), `[${out.join(',')}]`);
  const r = execFileSync('python', [
    '-c',
    `import csv,json,sys,os
d=sys.argv[1]; o=json.load(open(os.path.join(d,'out.json'),encoding='utf8')); bad=0
for i,t in enumerate(o):
    p=list(csv.reader(open(os.path.join(d,f'{i}.csv'),encoding='utf8',newline='')))
    bad+= p!=t
print(bad)`,
    dir,
  ])
    .toString()
    .trim();
  assert.equal(r, '0');
});
test('an Excel file that openpyxl can read, codes and dates intact', async () => {
  const e = load(
    'code,sum,day,text\n00042,1.5,2025-12-31,<a&b>\n00043,,2025-01-01,"two\nlines"\n00044,-3,2024-02-29,"  ""ж"" "\n',
  );
  const dir = mkdtempSync(join(tmpdir(), 'greenbar-'));
  const p = join(dir, 'a.xlsx');
  writeFileSync(p, Buffer.from(await (await e.xlsx(3)).arrayBuffer()));
  const r = JSON.parse(
    execFileSync('python', [
      '-X',
      'utf8',
      '-c',
      'import openpyxl,json,sys; print(json.dumps([[str(c) for c in r] for r in openpyxl.load_workbook(sys.argv[1]).active.values]))',
      p,
    ]).toString(),
  );
  assert.deepEqual(r, [
    ['code', 'sum', 'day', 'text'],
    ['00042', '1.5', '2025-12-31 00:00:00', '<a&b>'],
    ['00043', 'None', '2025-01-01 00:00:00', 'two\nlines'],
    ['00044', '-3', '2024-02-29 00:00:00', '  "ж" '],
  ]);
});
test('the picture of a column: even bars for even values', () => {
  const e = load('v\n' + Array.from({ length: 500 }, (_, i) => (55 + (i % 50) / 10).toFixed(1)).join('\n'));
  const s = e.stats(0);
  assert.equal(new Set(s.bins).size, 1);
  assert.equal(
    s.bins!.reduce((a, b) => a + b),
    500,
  );
  assert.deepEqual(load('v\n1\n2\n2\n5\n').stats(0).bins, [1, 2, 0, 0, 1]);
});
test('saving for the other kind of Excel swaps points and commas in numbers only', () => {
  const lines = (e: Engine, d: number) =>
    join2(e.csv(0, 99, d))
      .trim()
      .split('\r\n')
      .slice(1);

  assert.deepEqual(lines(load('a,b,t\n"1,234.50",2025-01-02,x.y\n7,2025-01-03,"p,q"\n'), 59), [
    '1234,50;2025-01-02;x.y',
    '7;2025-01-03;p,q',
  ]);
  assert.deepEqual(lines(load('a;t\n1.234,5;x.y\n-0,25;z\n'), 44), ['1234.5,x.y', '-0.25,z']);
});
