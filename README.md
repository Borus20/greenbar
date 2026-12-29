# Greenbar

Opens CSV files that are too long for Excel, which stops at 1,048,576 rows. Greenbar handles tens of millions
in the browser: sorts, filters and summarises them, and saves the part you need as an Excel file. The file
never leaves the computer.

![A million taxi rides in Greenbar, with the statistics of the fare column](docs/rows.webp)

The engine is Rust compiled to WebAssembly, without crates and without a bindings generator, in one 260 kB
file. The page is TypeScript without a framework.

![Number of rides for each hour of the day](docs/summary.webp)

## What it does

- Reads CSV, TSV and text files up to 2 GB, also gzipped. Finds the separator, the header, the encoding
  (UTF-8, UTF-16, Windows-1251, Windows-1252) and what each column holds.
- Leaves alone what Excel changes: codes with leading zeros, twenty-digit numbers, text that looks like a date.
- Searches all columns, filters, sorts (accents and case do not matter, empty cells go last), finds repeated
  rows and rows with a wrong number of fields.
- Shows sum, average, median, distribution and most common values of a column. Click a bar to keep its rows.
- Summaries such as the average fare for each street or the number of rows for each hour.
- Saves to .xlsx (more than a million rows are split into sheets) or CSV, with decimal points or commas.

English, Spanish, Portuguese, French, German, Italian, Russian, Turkish, Chinese, Japanese, Korean, Hindi,
Indonesian and Arabic.

## Speed

`node test/speed.ts`, one thread, on the developer's computer. In a browser, reading the file from the disk
comes on top.

|                     | 1 million rows, 77 MB | 10 million rows, 769 MB |
| ------------------- | --------------------- | ----------------------- |
| open                | 0.04 s                | 0.4 s                   |
| search every column | 0.03 s                | 0.3 s                   |
| sort by a number    | 0.3 s                 | 3.6 s                   |
| average per group   | 0.14 s                | 1.4 s                   |
| save as .xlsx       | 3.3 s                 | 32 s                    |

## How it works

The file stays in memory as it is, plus four bytes per row for where the row starts. Nothing is copied into
cells: a row is split again whenever it is needed. Line ends and quotes are found 16 bytes at a time with
SIMD. A view is a list of row numbers; filters shorten it and sorting reorders it. The page draws only the
rows that are on the screen.

| File             | Contents                                                             |
| ---------------- | -------------------------------------------------------------------- |
| `engine/scan.rs` | finding bytes, splitting fields, reading numbers and dates           |
| `engine/lib.rs`  | the table: index, column kinds, filters, sorting, statistics, export |
| `src/engine.ts`  | the same engine seen from JavaScript, and the .xlsx writer           |
| `src/worker.ts`  | runs the engine beside the page; encodings, gzip                     |
| `src/grid.ts`    | the table on the screen                                              |
| `src/main.ts`    | the page                                                             |
| `src/texts/`     | one file per language                                                |

## Commands

```
npm install
npm run dev
npm run build    # static files in dist/
npm test         # compares 300 random tables with Python's csv module and the Excel file with openpyxl
npm run engine   # Rust to WebAssembly, needs rustc with the wasm32-unknown-unknown target
```

All rights reserved. See [LICENSE](LICENSE).
