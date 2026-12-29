# Greenbar

**Open the table Excel can't.** Excel stops at 1,048,576 rows. Greenbar opens CSV files with tens of millions of rows in the browser, sorts, filters and summarises them, and saves the part you need as an Excel file. The file never leaves the computer.

The engine is Rust compiled to WebAssembly, with **no crates and no bindings generator**: one 260 kB file. The page is plain TypeScript without a framework.

## What it does

- Reads CSV, TSV and text files up to 2 GB, also gzipped. Finds the separator, the header, the encoding (UTF-8, UTF-16, Windows-1251, Windows-1252) and what each column holds.
- Keeps what Excel ruins: codes with leading zeros, twenty-digit numbers, dates that are not dates.
- Search in all columns, filters, sorting (accents and case do not matter, empty cells last), repeated rows, rows with a wrong number of fields.
- For every column: sum, average, median, how the values are spread, the most common ones. Click a bar and only those rows are left.
- Summaries: "for each street show the average fare", "for each hour show the number of rows".
- Saves to .xlsx (more than a million rows are split into sheets) or CSV, with decimal points or commas to match.
- English, Russian, German.

## How fast

`node test/speed.ts`, one thread, on the developer's laptop:

| | 1 million rows, 77 MB | 10 million rows, 769 MB |
| --- | --- | --- |
| open | 0.04 s | 0.4 s |
| search every column | 0.03 s | 0.3 s |
| sort by a number | 0.3 s | 3.6 s |
| average per group | 0.14 s | 1.4 s |
| save as .xlsx | 3.3 s | 32 s |

In a browser, reading the file from the disk comes on top.

## How it works

The file stays in memory as it is, plus four bytes per row for where the row starts. Nothing is copied into cells: a row is split again whenever it is needed. Line ends and quotes are found 16 bytes at a time with SIMD. A view is a list of row numbers; filters shorten it and sorting reorders it. The page draws only the forty rows on the screen.

| file | what is in it |
| --- | --- |
| `engine/scan.rs` | finding bytes, splitting fields, reading numbers and dates |
| `engine/lib.rs` | the table: index, column kinds, filters, sorting, statistics, groups, export |
| `src/engine.ts` | the same engine seen from JavaScript, and the .xlsx writer |
| `src/worker.ts` | runs the engine beside the page, encodings, gzip |
| `src/grid.ts` | the endless table |
| `src/main.ts` | the page |

## Commands

```
npm run engine   # Rust to WebAssembly (rustc with the wasm32-unknown-unknown target)
npm test         # 11 tests; 300 random tables are compared with Python's csv module, the Excel file with openpyxl
npm run dev
npm run build    # static files in dist/
```

© All rights reserved.
