/** The Rust engine as JavaScript sees it. Knows nothing about workers or the page, so tests can use it directly. */
interface Raw {
  memory: WebAssembly.Memory;
  out_ptr(): number;
  input(n: number): number;
  open(size: number, delim: number): number;
  chunk(n: number): number;
  chunk_done(n: number): number;
  finish(): number;
  redo(delim: number): number;
  set_header(on: number): void;
  set_kind(col: number, kind: number): void;
  meta(): number;
  cells(from: number, count: number, limit: number): number;
  filter(): number;
  sort(col: number, dir: number): void;
  stats(col: number): number;
  group(col: number, bucket: number, agg: number, val: number): number;
  group_csv(delim: number): number;
  export(from: number, count: number, xlsx: number, delim: number): void;
  export_next(): number;
  crc(c: number): number;
  demo(rows: number): number;
}

export interface Column {
  name: string;
  kind: number;
  w: number;
}

export interface Meta {
  rows: number;
  shown: number;
  bytes: number;
  delim: number;
  header: boolean;
  blank: number;
  brokenQuote: number;
  cols: Column[];
}

export interface Stats {
  rows: number;
  empty: number;
  bad: number;
  distinct: number;
  more: boolean;
  kind: number;
  n?: number;
  sum?: number;
  min?: number;
  max?: number;
  median?: number;
  q1?: number;
  q3?: number;
  from?: number;
  step?: number;
  cutLow?: boolean;
  cutHigh?: boolean;
  bins?: number[];
  top: [string, number][];
}

export interface Groups {
  groups: number;
  rows: [string, number, number][];
  total: number;
}

export interface FilterSpec {
  col: number;
  op: number;
  value: string;
}

export const OP = {
  contains: 0,
  equals: 1,
  notEquals: 2,
  more: 3,
  less: 4,
  empty: 5,
  filled: 6,
  starts: 7,
  unique: 8,
  repeated: 9,
  lacks: 10,
  broken: 11,
  atLeast: 12,
  atMost: 13,
} as const;
export const SHEET_ROWS = 1048575; // a sheet holds 1,048,576 rows, one of them is the header
const dec = new TextDecoder();
const enc = new TextEncoder();

export class Engine {
  private x: Raw;

  constructor(inst: WebAssembly.Instance) {
    this.x = inst.exports as unknown as Raw;
  }

  private out(n: number): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, this.x.out_ptr(), n);
  }

  private text(n: number): string {
    return dec.decode(this.out(n));
  }

  open(size: number, delim = 0): void {
    if (!this.x.open(size, delim)) throw new Error('memory');
  }

  push(b: Uint8Array): number {
    const p = this.x.chunk(b.length);
    if (!p) throw new Error('memory');
    new Uint8Array(this.x.memory.buffer, p, b.length).set(b);
    return this.x.chunk_done(b.length);
  }

  finish(): number {
    return this.x.finish();
  }

  redo(delim: number): void {
    this.x.redo(delim);
  }

  demo(rows: number): void {
    this.x.demo(rows);
  }

  header(on: boolean): void {
    this.x.set_header(on ? 1 : 0);
  }

  kind(col: number, kind: number): void {
    this.x.set_kind(col, kind);
  }

  meta(): Meta {
    return JSON.parse(this.text(this.x.meta())) as Meta;
  }

  /** Each row starts with its number in the file. */
  cells(from: number, count: number, limit = 200): string[][] {
    const s = this.text(this.x.cells(from, count, limit));
    return s === ''
      ? []
      : s
          .slice(0, -1)
          .split('\x1e')
          .map((r) => r.slice(0, -1).split('\x1f'));
  }

  filter(fs: FilterSpec[]): number {
    const b = enc.encode(
      fs.map((f) => `${f.col}\x1f${f.op}\x1f${f.value.replace(/[\x1e\x1f]/g, ' ')}\x1e`).join(''),
    );
    const p = this.x.input(b.length);
    new Uint8Array(this.x.memory.buffer, p, b.length).set(b);
    return this.x.filter();
  }

  sort(col: number, dir: 0 | 1 | 2): void {
    this.x.sort(col, dir);
  }

  stats(col: number): Stats {
    return JSON.parse(this.text(this.x.stats(col))) as Stats;
  }

  group(col: number, bucket: number, agg: number, val: number): Groups {
    return JSON.parse(this.text(this.x.group(col, bucket, agg, val))) as Groups;
  }

  groupCsv(delim: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.out(this.x.group_csv(delim)));
  }

  *csv(from: number, count: number, delim: number): Generator<Uint8Array<ArrayBuffer>> {
    this.x.export(from, count, 0, delim);
    for (let n; (n = this.x.export_next());) yield new Uint8Array(this.out(n));
  }

  /** An .xlsx file: a zip of small XML files, with one sheet for every 1,048,575 rows. */
  async xlsx(rows: number, step?: (done: number) => void): Promise<Blob> {
    const parts: BlobPart[] = [];
    const dir: Uint8Array<ArrayBuffer>[] = [];
    let at = 0;
    let files = 0;

    const put = (b: Uint8Array<ArrayBuffer>) => {
      parts.push(b);
      at += b.length;
    };

    const add = async (
      name: string,
      source: () => Generator<Uint8Array<ArrayBuffer>>,
      crcOf: (b: Uint8Array) => number,
    ) => {
      const start = at;
      const n = enc.encode(name);
      const z = new CompressionStream('deflate-raw');
      const w = z.writable.getWriter();
      const packed = new Response(z.readable).blob();
      let crc = 0;
      let size = 0;
      for (const b of source()) {
        crc = crcOf(b);
        size += b.length;
        await w.write(b);
      }
      await w.close();
      const blob = await packed;
      if (size > 0xfffffff0 || start + blob.size > 0xfffffff0) throw new Error('zip');

      const head = (central: boolean) => {
        const h = new DataView(new ArrayBuffer(central ? 46 : 30));
        let o = 0;

        const u4 = (v: number) => {
          h.setUint32(o, v, true);
          o += 4;
        };

        const u2 = (v: number) => {
          h.setUint16(o, v, true);
          o += 2;
        };

        u4(central ? 0x02014b50 : 0x04034b50);
        if (central) u2(20);
        u2(20);
        u2(0x800);
        u2(8);
        u2(0);
        u2(0x5a21);
        u4(crc);
        u4(blob.size);
        u4(size);
        u2(n.length);
        u2(0);
        if (central) {
          u2(0);
          u2(0);
          u2(0);
          u4(0);
          u4(start);
        }
        return new Uint8Array(h.buffer);
      };

      put(head(false));
      put(n);
      parts.push(blob);
      at += blob.size;
      dir.push(head(true), n);
      files++;
    };

    const small = (name: string, xml: string) =>
      add(
        name,
        function* () {
          yield enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${xml}`);
        },
        (b) => crc32(b),
      );

    const sheets = Math.max(1, Math.ceil(rows / SHEET_ROWS));
    const ids = Array.from({ length: sheets }, (_, i) => i + 1);
    const P = 'http://schemas.openxmlformats.org';
    const M = `${P}/spreadsheetml/2006/main`;
    const R = `${P}/officeDocument/2006/relationships`;
    const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    await small(
      '[Content_Types].xml',
      `<Types xmlns="${P}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${CT}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${CT}.styles+xml"/>${ids.map((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="${CT}.worksheet+xml"/>`).join('')}</Types>`,
    );
    await small(
      '_rels/.rels',
      `<Relationships xmlns="${P}/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    );
    await small(
      'xl/workbook.xml',
      `<workbook xmlns="${M}" xmlns:r="${R}"><sheets>${ids.map((i) => `<sheet name="Part ${i}" sheetId="${i}" r:id="rId${i}"/>`).join('')}</sheets></workbook>`,
    );
    await small(
      'xl/_rels/workbook.xml.rels',
      `<Relationships xmlns="${P}/package/2006/relationships">${ids.map((i) => `<Relationship Id="rId${i}" Type="${R}/worksheet" Target="worksheets/sheet${i}.xml"/>`).join('')}<Relationship Id="rId${sheets + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    );
    await small(
      'xl/styles.xml',
      `<styleSheet xmlns="${M}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    );
    for (const i of ids) {
      const x = this.x;
      const out = this.out.bind(this);
      let crc = 0;
      await add(
        `xl/worksheets/sheet${i}.xml`,
        function* () {
          x.export((i - 1) * SHEET_ROWS, SHEET_ROWS, 1, 44);
          for (let n; (n = x.export_next());) {
            crc = x.crc(crc) >>> 0;
            yield new Uint8Array(out(n));
          }
        },
        () => crc,
      );
      step?.(Math.min(rows, i * SHEET_ROWS));
    }
    const from = at;
    dir.forEach(put);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, files, true);
    e.setUint16(10, files, true);
    e.setUint32(12, at - from, true);
    e.setUint32(16, from, true);
    put(new Uint8Array(e.buffer));
    return new Blob(parts, { type: `${CT}.sheet` });
  }
}

function crc32(b: Uint8Array): number {
  let c = ~0;
  for (const v of b) {
    c ^= v;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
