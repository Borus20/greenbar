//! Greenbar's engine: one table at a time, held as the raw bytes of the file plus the place where each row starts.
//! Nothing is copied into cells; a row is split again whenever it is needed, which is quicker than reading memory twice the size.
mod scan;
use core::cell::UnsafeCell;
use scan::*;
use std::fmt::Write;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Text,
    Num(bool),
    Date(Order),
}
impl Kind {
    fn id(self) -> u8 {
        match self {
            Kind::Text => 0,
            Kind::Num(false) => 1,
            Kind::Num(true) => 2,
            Kind::Date(Order::Ymd) => 3,
            Kind::Date(Order::Dmy) => 4,
            Kind::Date(Order::Mdy) => 5,
        }
    }
    fn from(i: u32) -> Kind {
        match i {
            1 => Kind::Num(false),
            2 => Kind::Num(true),
            3 => Kind::Date(Order::Ymd),
            4 => Kind::Date(Order::Dmy),
            5 => Kind::Date(Order::Mdy),
            _ => Kind::Text,
        }
    }
    fn read(self, s: &[u8]) -> Option<f64> {
        match self {
            Kind::Text => None,
            Kind::Num(c) => number(s, c),
            Kind::Date(o) => date(s, o).map(|x| x as f64),
        }
    }
}
struct Filter {
    col: i32,
    op: u8,
    raw: Vec<u8>,
    low: Vec<u8>,
    num: Option<f64>,
}
struct Export {
    pos: usize,
    end: usize,
    head: bool,
    xlsx: bool,
    delim: u8,
}

#[derive(Default)]
struct Table {
    buf: Vec<u8>,
    starts: Vec<u32>,
    view: Vec<u32>,
    out: Vec<u8>,
    input: Vec<u8>,
    delim: u8,
    nl: u8,
    cols: usize,
    header: bool,
    kinds: Vec<Kind>,
    widths: Vec<u32>,
    scanned: usize,
    row_at: usize,
    in_quote: bool,
    loose: bool,
    ready: bool,
    blank: u32,
    broken_quote: u32,
    sort: Option<(usize, bool)>,
    export: Option<Export>,
    group: Vec<Group>,
    group_key: (usize, u32),
    group_kind: (u32, usize),
}
struct Group {
    row: u32,
    key: i64,
    n: u32,
    vals: u32,
    sum: f64,
    min: f64,
    max: f64,
}
struct Cell0(UnsafeCell<Option<Table>>);
// SAFETY: WebAssembly here has one thread, and no exported function calls another while holding the reference.
unsafe impl Sync for Cell0 {}
static T: Cell0 = Cell0(UnsafeCell::new(None));
fn t() -> &'static mut Table {
    unsafe { (*T.0.get()).get_or_insert_with(Table::default) }
}

/// Counts by 64-bit hash with open addressing.
struct Counter {
    slots: Vec<(u64, u32)>,
    len: usize,
}
impl Counter {
    fn new() -> Self {
        Counter {
            slots: vec![(0, u32::MAX); 1024],
            len: 0,
        }
    }
    /// The number that belongs to `h`, or a new one: the caller keeps the data in its own list.
    #[inline]
    fn slot(&mut self, h: u64) -> (u32, bool) {
        if self.len * 2 >= self.slots.len() {
            let old = std::mem::take(&mut self.slots);
            self.slots = vec![(0, u32::MAX); old.len() * 4];
            let m = self.slots.len() - 1;
            for s in old {
                if s.1 != u32::MAX {
                    let mut i = s.0 as usize & m;
                    while self.slots[i].1 != u32::MAX {
                        i = (i + 1) & m;
                    }
                    self.slots[i] = s;
                }
            }
        }
        let m = self.slots.len() - 1;
        let mut i = h as usize & m;
        loop {
            let s = self.slots[i];
            if s.1 == u32::MAX {
                self.slots[i] = (h, self.len as u32);
                self.len += 1;
                return (self.len as u32 - 1, true);
            }
            if s.0 == h {
                return (s.1, false);
            }
            i = (i + 1) & m;
        }
    }
}

fn unquote(s: &[u8], esc: bool, out: &mut Vec<u8>) {
    if !esc {
        out.extend_from_slice(s);
        return;
    }
    let mut i = 0;
    while i < s.len() {
        out.push(s[i]);
        i += if s[i] == b'"' && s.get(i + 1) == Some(&b'"') {
            2
        } else {
            1
        };
    }
}
fn json(s: &[u8], out: &mut Vec<u8>) {
    out.push(b'"');
    for c in String::from_utf8_lossy(s).chars() {
        match c {
            '"' => out.extend(b"\\\""),
            '\\' => out.extend(b"\\\\"),
            c if (c as u32) < 32 => out.extend(format!("\\u{:04x}", c as u32).bytes()),
            c => {
                let mut b = [0; 4];
                out.extend(c.encode_utf8(&mut b).bytes());
            }
        }
    }
    out.push(b'"');
}
fn jnum(v: f64) -> String {
    if v.is_finite() {
        format!("{}", v)
    } else {
        "null".into()
    }
}

impl Table {
    fn rows(&self) -> usize {
        self.starts.len().saturating_sub(1)
    }
    #[inline]
    fn row(&self, r: u32) -> &[u8] {
        let (a, mut b) = (
            self.starts[r as usize] as usize,
            self.starts[r as usize + 1] as usize,
        );
        while b > a && (self.buf[b - 1] == b'\n' || self.buf[b - 1] == b'\r') {
            b -= 1;
        }
        &self.buf[a..b]
    }
    #[inline]
    fn cell(&self, r: u32, c: usize) -> (&[u8], bool) {
        let s = self.row(r);
        match Fields::new(s, self.delim).nth(c) {
            Some(f) => (&s[f.a..f.b], f.esc),
            None => (&[], false),
        }
    }
    fn first(&self) -> u32 {
        self.header as u32
    }

    /// Looks at the beginning of the file: which character ends a line, which one separates fields.
    fn sniff(&mut self) {
        let s = &self.buf[..self.buf.len().min(1 << 18)];
        self.nl = if s.contains(&b'\n') || !s.contains(&b'\r') {
            b'\n'
        } else {
            b'\r'
        };
        if self.delim != 0 {
            return;
        }
        let mut best = (0f64, b',');
        for d in *b",;\t|" {
            // the separator that gives most rows the same, largest number of fields
            let mut counts: Vec<usize> = Vec::new();
            let (mut i, mut start, mut q) = (0, 0, false);
            while i < s.len() && counts.len() < 300 {
                let c = s[i];
                if c == b'"' {
                    if q {
                        if s.get(i + 1) == Some(&b'"') {
                            i += 1;
                        } else {
                            q = false;
                        }
                    } else if i == start || s[i - 1] == d {
                        q = true;
                    }
                } else if c == self.nl && !q {
                    if i > start {
                        counts.push(Fields::new(&s[start..i], d).count());
                    }
                    start = i + 1;
                }
                i += 1;
            }
            if counts.is_empty() || s.len() < 1 << 18 && start < s.len() {
                counts.push(Fields::new(&s[start..], d).count());
            }
            let mut sorted = counts.clone();
            sorted.sort_unstable();
            let mid = sorted[sorted.len() / 2];
            let same = counts.iter().filter(|c| **c == mid).count() as f64 / counts.len() as f64;
            let score = if mid < 2 {
                0.0
            } else {
                same * same * (1.0 + (mid as f64).ln() * 0.25)
            };
            if score > best.0 + 1e-9 {
                best = (score, d);
            }
        }
        self.delim = best.1;
    }
    /// Finds row starts in what has arrived so far. A quote counts only at the start of a field.
    fn index(&mut self, last: bool) {
        if self.scanned == 0 && self.row_at == 0 {
            if self.buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
                self.scanned = 3;
                self.row_at = 3;
            }
            self.starts.clear();
        }
        let end = if last {
            self.buf.len()
        } else {
            self.buf.len().saturating_sub(1)
        };
        loop {
            let s = &self.buf[..];
            let mut i = self.scanned;
            while i < end {
                if self.in_quote {
                    i = find2(&s[..end], i, b'"', b'"');
                    if i >= end {
                        break;
                    }
                    if i + 1 < s.len() && s[i + 1] == b'"' {
                        i += 2;
                    } else {
                        self.in_quote = false;
                        i += 1;
                    }
                    continue;
                }
                i = find2(&s[..end], i, self.nl, b'"');
                if i >= end {
                    break;
                }
                if s[i] == b'"' {
                    if !self.loose && (i == self.row_at || s[i - 1] == self.delim) {
                        self.in_quote = true;
                    }
                    i += 1;
                    continue;
                }
                let blank = i == self.row_at || i == self.row_at + 1 && s[self.row_at] == b'\r';
                if blank {
                    self.blank += 1;
                } else {
                    self.starts.push(self.row_at as u32);
                }
                // a blank line is skipped by letting the previous row reach over it: row() strips line ends
                i += 1;
                self.row_at = i;
            }
            self.scanned = i.max(self.scanned);
            if !last {
                return;
            }
            if self.in_quote && !self.loose {
                // a quote that is never closed would swallow the rest of the file: from here on, a line is a row
                self.broken_quote = self.starts.len() as u32 + 1;
                self.in_quote = false;
                self.loose = true;
                self.scanned = self.row_at;
                continue;
            }
            if self.row_at < self.buf.len() {
                self.starts.push(self.row_at as u32);
            }
            self.starts.push(self.buf.len() as u32);
            return;
        }
    }
    fn sample(&self) -> Vec<u32> {
        let n = self.rows() as u32;
        let mut v: Vec<u32> = (self.first()..n.min(1500)).collect();
        if n > 1500 {
            let step = (n / 1500).max(1);
            v.extend((1500..n).step_by(step as usize));
        }
        v
    }
    fn detect(&mut self, guess_header: bool) {
        self.header = false;
        let rows = self.sample();
        self.cols = rows
            .iter()
            .map(|r| Fields::new(self.row(*r), self.delim).count())
            .max()
            .unwrap_or(0)
            .min(4000);
        let mut kinds = Vec::new();
        let mut widths = Vec::new();
        let (skip, semi) = (1, self.delim == b';');
        struct C {
            n: u32,
            num: [u32; 2],
            date: [u32; 3],
            code: bool,
            slash: bool,
            comma: bool,
            len: Vec<u32>,
        }
        let mut cs: Vec<C> = (0..self.cols)
            .map(|_| C {
                n: 0,
                num: [0; 2],
                date: [0; 3],
                code: false,
                slash: false,
                comma: false,
                len: vec![],
            })
            .collect();
        for r in rows.iter().filter(|r| **r >= skip) {
            let s = self.row(*r);
            for (c, f) in Fields::new(s, self.delim).enumerate().take(self.cols) {
                let v = trim(&s[f.a..f.b]);
                let k = &mut cs[c];
                k.len
                    .push(String::from_utf8_lossy(v).chars().take(60).count() as u32);
                if v.is_empty() {
                    continue;
                }
                k.n += 1;
                if v.len() < 48 {
                    for i in 0..2 {
                        if number(v, i == 1).is_some() {
                            k.num[i] += 1;
                        }
                    }
                    for (i, o) in [Order::Ymd, Order::Dmy, Order::Mdy].into_iter().enumerate() {
                        if date(v, o).is_some() {
                            k.date[i] += 1;
                        }
                    }
                    if is_code(v) {
                        k.code = true;
                    }
                    k.slash |= v.contains(&b'/');
                    k.comma |= v.contains(&b',');
                }
            }
        }
        for k in cs.iter_mut() {
            let need = (k.n as f64 * 0.95).ceil().max(1.0) as u32;
            let d = k.date;
            let best = if d[0] >= d[1].max(d[2]) {
                0
            } else if d[1] > d[2] || d[1] == d[2] && !(k.slash && !semi) {
                1
            } else {
                2
            };
            kinds.push(if d[best] >= need {
                Kind::Date([Order::Ymd, Order::Dmy, Order::Mdy][best])
            } else if !k.code && k.num[0].max(k.num[1]) >= need {
                Kind::Num(k.num[1] > k.num[0] || k.num[1] == k.num[0] && semi)
            } else {
                Kind::Text
            });
            k.len.sort_unstable();
            widths.push(k.len.get(k.len.len() * 97 / 100).copied().unwrap_or(4));
        }
        if guess_header && self.rows() > 0 {
            let s = self.row(0);
            let f: Vec<&[u8]> = Fields::new(s, self.delim).map(|f| trim(&s[f.a..f.b])).collect();
            let plain = f.iter().all(|v| {
                number(v, false).is_none()
                    && number(v, true).is_none()
                    && date(v, Order::Ymd).is_none()
                    && date(v, Order::Dmy).is_none()
            });
            let mut u: Vec<_> = f.clone();
            u.sort_unstable();
            u.dedup();
            self.header = plain
                && u.len() == f.len()
                && f.iter().filter(|v| v.is_empty()).count() <= 1
                && (self.rows() > 1 || f.len() > 1);
        }
        self.kinds = kinds;
        self.widths = widths;
    }
    fn all(&mut self) {
        self.view = (self.first()..self.rows() as u32).collect();
    }
    fn name(&self, c: usize) -> Vec<u8> {
        let mut v = Vec::new();
        if self.header && self.rows() > 0 {
            let (s, e) = self.cell(0, c);
            unquote(trim(s), e, &mut v);
        }
        v
    }

    fn pass(&self, f: &Filter, r: u32, tmp: &mut Vec<u8>) -> bool {
        let s = self.row(r);
        let contains = |v: &[u8], tmp: &mut Vec<u8>| {
            if f.low.is_ascii() {
                has_ci(v, &f.low)
            } else if v.is_ascii() {
                false
            } else {
                tmp.clear();
                tmp.extend(String::from_utf8_lossy(v).to_lowercase().bytes());
                has_ci(tmp, &f.low)
            }
        };
        if f.col < 0 {
            return match f.op {
                11 => Fields::new(s, self.delim).count() != self.cols,
                10 => !contains(s, tmp),
                _ => contains(s, tmp),
            };
        }
        let (v, esc) = self.cell(r, f.col as usize);
        let mut own = Vec::new();
        let v = trim(if esc {
            unquote(v, true, &mut own);
            &own
        } else {
            v
        });
        match f.op {
            0 => contains(v, tmp),
            10 => !contains(v, tmp),
            5 => v.is_empty(),
            6 => !v.is_empty(),
            1 | 2 => {
                let k = self.kinds[f.col as usize];
                let same = match (f.num, k.read(v)) {
                    (Some(a), Some(b)) => {
                        a == b
                            || matches!(k, Kind::Date(_))
                                && a as i64 % 86400 == 0
                                && (b - a) >= 0.0
                                && b - a < 86400.0
                    }
                    _ => v.len() == f.low.len() && contains(v, tmp) || v == &f.raw[..],
                };
                same == (f.op == 1)
            }
            7 => {
                if f.low.is_ascii() {
                    v.len() >= f.low.len()
                        && v[..f.low.len()]
                            .iter()
                            .zip(&f.low)
                            .all(|(a, b)| a.to_ascii_lowercase() == *b)
                } else {
                    String::from_utf8_lossy(v)
                        .to_lowercase()
                        .as_bytes()
                        .starts_with(&f.low)
                }
            }
            3 | 4 | 12 | 13 => match (f.num, self.kinds[f.col as usize].read(v)) {
                (Some(a), Some(b)) => match f.op {
                    3 => b > a,
                    4 => b < a,
                    12 => b >= a,
                    _ => b <= a,
                },
                _ => false,
            },
            _ => true,
        }
    }
    /// Filters one after another; "unique" and "repeated" look at what the ones before them let through.
    fn filter(&mut self, fs: &[Filter]) {
        self.all();
        let mut tmp = Vec::new();
        let mut view = std::mem::take(&mut self.view);
        for f in fs {
            if f.op == 8 || f.op == 9 {
                let key = |r: u32, own: &mut Vec<u8>| -> u64 {
                    if f.col < 0 {
                        hash(self.row(r))
                    } else {
                        let (v, e) = self.cell(r, f.col as usize);
                        if e {
                            own.clear();
                            unquote(v, true, own);
                            hash(trim(own))
                        } else {
                            hash(trim(v))
                        }
                    }
                };
                let mut c = Counter::new();
                if f.op == 8 {
                    view.retain(|r| c.slot(key(*r, &mut tmp)).1);
                } else {
                    let mut n: Vec<u32> = vec![];
                    let ids: Vec<u32> = view
                        .iter()
                        .map(|r| {
                            let (i, new) = c.slot(key(*r, &mut tmp));
                            if new {
                                n.push(1);
                            } else {
                                n[i as usize] += 1;
                            }
                            i
                        })
                        .collect();
                    let mut k = 0;
                    view.retain(|_| {
                        k += 1;
                        n[ids[k - 1] as usize] > 1
                    });
                }
            } else {
                view.retain(|r| self.pass(f, *r, &mut tmp));
            }
        }
        self.view = view;
    }
    fn do_sort(&mut self) {
        let Some((col, desc)) = self.sort else {
            self.view.sort_unstable();
            return;
        };
        let kind = self.kinds[col];
        let mut tmp = Vec::new();
        let mut own = Vec::new();
        let mut keys: Vec<(u64, u32)> = Vec::with_capacity(self.view.len());
        for r in &self.view {
            let (v, e) = self.cell(*r, col);
            let v = if e {
                own.clear();
                unquote(v, true, &mut own);
                trim(&own)
            } else {
                trim(v)
            };
            let k = if v.is_empty() {
                None
            } else if kind == Kind::Text {
                tmp.clear();
                fold(v, &mut tmp);
                let mut b = [0u8; 8];
                let n = tmp.len().min(8);
                b[..n].copy_from_slice(&tmp[..n]);
                Some(u64::from_be_bytes(b) >> 1)
            } else {
                kind.read(v).map(|x| {
                    let b = (x + 0.0).to_bits();
                    (if b >> 63 == 1 { !b } else { b | 1 << 63 }) >> 1
                })
            };
            // empty and unreadable cells stay at the end whichever way the column is sorted
            keys.push((
                match k {
                    Some(k) => {
                        if desc {
                            (1 << 63) - 1 - k
                        } else {
                            k
                        }
                    }
                    None => u64::MAX,
                },
                *r,
            ));
        }
        keys.sort_unstable();
        // eight letters (or a halved number) can tie: such runs are compared in full
        let mut i = 0;
        let mut arena: Vec<u8> = Vec::new();
        while i < keys.len() {
            let mut j = i + 1;
            while j < keys.len() && keys[j].0 == keys[i].0 {
                j += 1;
            }
            if j - i > 1 && keys[i].0 != u64::MAX {
                if kind == Kind::Text {
                    arena.clear();
                    let mut v: Vec<(u32, u32, u32)> = Vec::with_capacity(j - i);
                    let mut differ = false;
                    for k in &keys[i..j] {
                        let (s, e) = self.cell(k.1, col);
                        own.clear();
                        unquote(s, e, &mut own);
                        let a = arena.len();
                        fold(trim(&own), &mut arena);
                        if let Some(p) = v.first() {
                            differ |= arena[p.0 as usize..p.1 as usize] != arena[a..];
                        }
                        v.push((a as u32, arena.len() as u32, k.1));
                    }
                    if differ {
                        v.sort_unstable_by(|x, y| {
                            let o = arena[x.0 as usize..x.1 as usize].cmp(&arena[y.0 as usize..y.1 as usize]);
                            (if desc { o.reverse() } else { o }).then(x.2.cmp(&y.2))
                        });
                        for (k, x) in keys[i..j].iter_mut().zip(&v) {
                            k.1 = x.2;
                        }
                    }
                } else {
                    let mut v: Vec<(f64, u32)> = keys[i..j]
                        .iter()
                        .map(|k| {
                            let (s, e) = self.cell(k.1, col);
                            own.clear();
                            unquote(s, e, &mut own);
                            (kind.read(&own).unwrap_or(0.0), k.1)
                        })
                        .collect();
                    if v.iter().any(|x| x.0 != v[0].0) {
                        v.sort_unstable_by(|x, y| {
                            let o = x.0.total_cmp(&y.0);
                            (if desc { o.reverse() } else { o }).then(x.1.cmp(&y.1))
                        });
                        for (k, x) in keys[i..j].iter_mut().zip(&v) {
                            k.1 = x.1;
                        }
                    }
                }
            }
            i = j;
        }
        for (v, k) in self.view.iter_mut().zip(&keys) {
            *v = k.1;
        }
    }

    fn stats(&mut self, col: usize) {
        let kind = self.kinds[col];
        let mut own = Vec::new();
        let (mut empty, mut bad) = (0u32, 0u32);
        let mut vals: Vec<f64> = Vec::new();
        let mut c = Counter::new();
        let mut top: Vec<(u32, u32)> = vec![];
        let mut more = false;
        let (mut sum, mut comp) = (0f64, 0f64);
        for r in &self.view {
            let (v, e) = self.cell(*r, col);
            let v = if e {
                own.clear();
                unquote(v, true, &mut own);
                trim(&own)
            } else {
                trim(v)
            };
            if v.is_empty() {
                empty += 1;
                continue;
            }
            if kind != Kind::Text {
                match kind.read(v) {
                    Some(x) => {
                        vals.push(x);
                        let y = x - comp;
                        let t = sum + y;
                        comp = (t - sum) - y;
                        sum = t;
                    }
                    None => bad += 1,
                }
            }
            if top.len() < 3_000_000 {
                let (i, new) = c.slot(hash(v));
                if new {
                    top.push((1, *r));
                } else {
                    top[i as usize].0 += 1;
                }
            } else {
                more = true;
            }
        }
        let distinct = top.len();
        let n = top.len().min(12);
        if n > 0 {
            if top.len() > n {
                top.select_nth_unstable_by(n - 1, |a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
            }
            top.truncate(n);
            top.sort_unstable_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        }
        let mut o = std::mem::take(&mut self.out);
        o.clear();
        let mut s = String::new();
        let _ = write!(
            s,
            "{{\"rows\":{},\"empty\":{},\"bad\":{},\"distinct\":{},\"more\":{},\"kind\":{}",
            self.view.len(),
            empty,
            bad,
            distinct,
            more,
            kind.id()
        );
        if !vals.is_empty() {
            let n = vals.len();
            let mut at = |q: f64| {
                let i = ((n - 1) as f64 * q).round() as usize;
                *vals.select_nth_unstable_by(i, f64::total_cmp).1
            };
            let (min, lo, q1, med, q3, hi, max) = (
                at(0.0),
                at(0.005),
                at(0.25),
                at(0.5),
                at(0.75),
                at(0.995),
                at(1.0),
            );
            let _ = write!(
                s,
                ",\"n\":{},\"sum\":{},\"min\":{},\"max\":{},\"median\":{},\"q1\":{},\"q3\":{}",
                n,
                jnum(sum),
                jnum(min),
                jnum(max),
                jnum(med),
                jnum(q1),
                jnum(q3)
            );
            // a few extreme values must not flatten the picture: they go into the outermost bars
            let (mut a, mut b) = (min, max);
            if max - hi > 1.5 * (hi - lo) {
                b = hi;
            }
            if lo - min > 1.5 * (hi - lo) {
                a = lo;
            }
            if b > a {
                let raw = (b - a) / 26.0;
                let whole = vals.iter().all(|v| v.fract() == 0.0);
                let step = if matches!(kind, Kind::Date(_)) {
                    *[
                        60.0, 300.0, 900.0, 3600.0, 10800.0, 21600.0, 86400.0, 172800.0, 604800.0, 1209600.0,
                        2629800.0, 7889400.0, 31557600.0,
                    ]
                    .iter()
                    .find(|x| **x >= raw)
                    .unwrap_or(&(31557600.0 * (raw / 31557600.0).ceil()))
                } else {
                    let p = 10f64.powf(raw.log10().floor());
                    p * *[1.0, 2.0, 2.5, 5.0, 10.0]
                        .iter()
                        .find(|x| **x * p >= raw * 0.999)
                        .unwrap()
                }
                .max(if whole { 1.0 } else { 0.0 });
                let from = (a / step + 1e-9).floor();
                let bins = ((b / step + 1e-9).floor() - from) as usize + 1;
                let mut h = vec![0u32; bins.min(60)];
                let l = h.len();
                for v in &vals {
                    let i = ((v / step + 1e-9).floor() - from).clamp(0.0, l as f64 - 1.0) as usize;
                    h[i] += 1;
                }
                let _ = write!(
                    s,
                    ",\"from\":{},\"step\":{},\"cutLow\":{},\"cutHigh\":{},\"bins\":{:?}",
                    jnum(from * step),
                    jnum(step),
                    a > min,
                    b < max,
                    h
                );
            }
        }
        o.extend(s.bytes());
        o.extend(b",\"top\":[");
        for (i, (n, r)) in top.iter().enumerate() {
            if i > 0 {
                o.push(b',');
            }
            let (v, e) = self.cell(*r, col);
            own.clear();
            unquote(v, e, &mut own);
            own.truncate(400);
            o.push(b'[');
            json(trim(&own), &mut o);
            o.extend(format!(",{}]", n).bytes());
        }
        o.extend(b"]}");
        self.out = o;
    }

    fn bucket(&self, v: &[u8], col: usize, b: u32) -> Option<i64> {
        let d = self.kinds[col].read(v)? as i64;
        let day = d.div_euclid(86400);
        let (y, m, _) = civil(day);
        Some(match b {
            1 => y,
            2 => y * 12 + m - 1,
            3 => day,
            4 => (day + 3).rem_euclid(7),
            5 => d.rem_euclid(86400) / 3600,
            _ => y * 4 + (m - 1) / 3,
        })
    }
    fn label(&self, g: &Group, col: usize, b: u32, out: &mut Vec<u8>) {
        if b == 0 || g.key == i64::MIN {
            let (v, e) = self.cell(g.row, col);
            let mut own = vec![];
            unquote(v, e, &mut own);
            out.extend_from_slice(trim(&own));
            return;
        }
        let k = g.key;
        out.extend(
            match b {
                1 => format!("{k}"),
                2 => format!("{:04}-{:02}", k.div_euclid(12), k.rem_euclid(12) + 1),
                3 => {
                    let (y, m, d) = civil(k);
                    format!("{y:04}-{m:02}-{d:02}")
                }
                4 => format!("{}", k + 1),
                5 => format!("{k:02}:00"),
                _ => format!("{} Q{}", k.div_euclid(4), k.rem_euclid(4) + 1),
            }
            .bytes(),
        );
    }
    fn make_group(&mut self, col: usize, bucket: u32, agg: u32, val: usize) {
        let mut c = Counter::new();
        let mut gs: Vec<Group> = vec![];
        let mut own = Vec::new();
        let vk = self.kinds.get(val).copied().unwrap_or(Kind::Text);
        for r in &self.view {
            let s = self.row(*r);
            let (mut kf, mut vf) = (Field::default(), Field::default());
            for (i, f) in Fields::new(s, self.delim).enumerate() {
                if i == col {
                    kf = f;
                }
                if i == val {
                    vf = f;
                }
                if i >= col && (agg == 0 || i >= val) {
                    break;
                }
            }
            let v = &s[kf.a..kf.b];
            let v = if kf.esc {
                own.clear();
                unquote(v, true, &mut own);
                trim(&own)
            } else {
                trim(v)
            };
            let (h, key) = if bucket > 0 {
                match self.bucket(v, col, bucket) {
                    Some(k) => (hash(&k.to_le_bytes()), k),
                    None => (hash(v) ^ 1, i64::MIN),
                }
            } else {
                (hash(v), 0)
            };
            let (i, new) = c.slot(h);
            if new {
                gs.push(Group {
                    row: *r,
                    key,
                    n: 0,
                    vals: 0,
                    sum: 0.0,
                    min: f64::INFINITY,
                    max: f64::NEG_INFINITY,
                });
            }
            let g = &mut gs[i as usize];
            g.n += 1;
            if agg > 0 {
                if let Some(x) = vk.read(&s[vf.a..vf.b]) {
                    g.vals += 1;
                    g.sum += x;
                    g.min = g.min.min(x);
                    g.max = g.max.max(x);
                }
            }
        }
        if bucket > 0 {
            gs.sort_unstable_by_key(|g| {
                if g.key == i64::MIN {
                    (1, g.row as i64)
                } else {
                    (0, g.key)
                }
            });
        } else {
            gs.sort_unstable_by(|a, b| val_of(b, agg).total_cmp(&val_of(a, agg)).then(a.row.cmp(&b.row)));
        }
        self.group = gs;
        self.group_key = (col, bucket);
        self.group_kind = (agg, val);
    }
    fn group_json(&mut self) {
        let mut o = std::mem::take(&mut self.out);
        o.clear();
        o.extend(format!("{{\"groups\":{},\"rows\":[", self.group.len()).bytes());
        let total: f64 = self
            .group
            .iter()
            .map(|g| val_of(g, self.group_kind.0))
            .filter(|x| x.is_finite())
            .sum();
        let mut l = vec![];
        for (i, g) in self.group.iter().take(400).enumerate() {
            if i > 0 {
                o.push(b',');
            }
            l.clear();
            self.label(g, self.group_key.0, self.group_key.1, &mut l);
            l.truncate(300);
            o.push(b'[');
            json(&l, &mut o);
            o.extend(format!(",{},{}]", jnum(val_of(g, self.group_kind.0)), g.n).bytes());
        }
        o.extend(format!("],\"total\":{}}}", jnum(total)).bytes());
        self.out = o;
    }
    fn csv_cell(v: &[u8], delim: u8, o: &mut Vec<u8>) {
        if v.iter()
            .any(|c| *c == delim || *c == b'"' || *c == b'\n' || *c == b'\r')
            || v.first() == Some(&b' ')
        {
            o.push(b'"');
            for c in v {
                if *c == b'"' {
                    o.push(b'"');
                }
                o.push(*c);
            }
            o.push(b'"');
        } else {
            o.extend_from_slice(v);
        }
    }
    fn xml_text(v: &[u8], o: &mut Vec<u8>) {
        o.extend(b"<c t=\"inlineStr\"><is><t xml:space=\"preserve\">");
        for c in String::from_utf8_lossy(v).chars().take(32767) {
            match c {
                '&' => o.extend(b"&amp;"),
                '<' => o.extend(b"&lt;"),
                '>' => o.extend(b"&gt;"),
                '\t' | '\n' => o.push(c as u8),
                c if (c as u32) < 32 || c == '\u{fffe}' || c == '\u{ffff}' => {}
                c => {
                    let mut b = [0; 4];
                    o.extend(c.encode_utf8(&mut b).bytes());
                }
            }
        }
        o.extend(b"</t></is></c>");
    }
    fn export_next(&mut self) {
        let mut o = std::mem::take(&mut self.out);
        o.clear();
        let Some(mut x) = self.export.take() else {
            self.out = o;
            return;
        };
        let mut own = Vec::new();
        if x.head {
            x.head = false;
            if x.xlsx {
                o.extend(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetViews><sheetView workbookViewId=\"0\"><pane ySplit=\"1\" topLeftCell=\"A2\" activePane=\"bottomLeft\" state=\"frozen\"/></sheetView></sheetViews><cols>");
                for (i, w) in self.widths.iter().enumerate() {
                    o.extend(
                        format!(
                            "<col min=\"{0}\" max=\"{0}\" width=\"{1}\" customWidth=\"1\"/>",
                            i + 1,
                            (w + 3).clamp(9, 50)
                        )
                        .bytes(),
                    );
                }
                o.extend(b"</cols><sheetData><row>");
            }
            for c in 0..self.cols {
                let mut n = self.name(c);
                if n.is_empty() {
                    n = format!("{}", c + 1).into_bytes();
                }
                if x.xlsx {
                    Self::xml_text(&n, &mut o);
                } else {
                    if c > 0 {
                        o.push(x.delim);
                    }
                    Self::csv_cell(&n, x.delim, &mut o);
                }
            }
            o.extend(if x.xlsx { &b"</row>"[..] } else { &b"\r\n"[..] });
        }
        while x.pos < x.end && o.len() < 6 << 20 {
            let s = self.row(self.view[x.pos]);
            x.pos += 1;
            if x.xlsx {
                o.extend(b"<row>");
                for (c, f) in Fields::new(s, self.delim).enumerate().take(16384) {
                    let mut v = &s[f.a..f.b];
                    if f.esc {
                        own.clear();
                        unquote(v, true, &mut own);
                        v = &own;
                    }
                    let k = self.kinds.get(c).copied().unwrap_or(Kind::Text);
                    match (k, if v.len() < 48 { k.read(v) } else { None }) {
                        _ if v.is_empty() => o.extend(b"<c/>"),
                        (Kind::Num(_), Some(n)) => o.extend(format!("<c><v>{}</v></c>", n).bytes()),
                        (Kind::Date(_), Some(d)) if d >= -2203891200.0 => {
                            let day = d / 86400.0 + 25569.0;
                            o.extend(
                                format!(
                                    "<c s=\"{}\"><v>{}</v></c>",
                                    if d as i64 % 86400 == 0 { 1 } else { 2 },
                                    day
                                )
                                .bytes(),
                            );
                        }
                        _ => Self::xml_text(v, &mut o),
                    }
                }
                o.extend(b"</row>");
            } else if x.delim == self.delim {
                o.extend_from_slice(s);
                o.extend(b"\r\n");
            } else {
                for (c, f) in Fields::new(s, self.delim).enumerate() {
                    if c > 0 {
                        o.push(x.delim);
                    }
                    own.clear();
                    unquote(&s[f.a..f.b], f.esc, &mut own);
                    // semicolon files go with decimal commas, all others with points: 1,234.50 becomes 1234,50 and back
                    if let Some(Kind::Num(src)) = self.kinds.get(c) {
                        let to = x.delim == b';';
                        if *src != to && number(&own, *src).is_some() {
                            let (dec, sep) = if *src { (b',', b'.') } else { (b'.', b',') };
                            own.retain(|b| *b != sep);
                            for b in own.iter_mut() {
                                if *b == dec {
                                    *b = sep;
                                }
                            }
                        }
                    }
                    Self::csv_cell(&own, x.delim, &mut o);
                }
                o.extend(b"\r\n");
            }
        }
        if x.pos < x.end {
            self.export = Some(x);
        } else if x.xlsx {
            o.extend(b"</sheetData></worksheet>");
        }
        self.out = o;
    }
}
fn val_of(g: &Group, agg: u32) -> f64 {
    match agg {
        0 => g.n as f64,
        _ if g.vals == 0 => 0.0,
        1 => g.sum,
        2 => g.sum / g.vals as f64,
        3 => g.min,
        _ => g.max,
    }
}

// What JavaScript calls
#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 {
    t().out.as_ptr()
}
/// Room for a text argument.
#[no_mangle]
pub extern "C" fn input(len: usize) -> *mut u8 {
    let v = &mut t().input;
    v.clear();
    v.resize(len, 0);
    v.as_mut_ptr()
}
/// A new table. `delim` 0 means: find out.
#[no_mangle]
pub extern "C" fn open(size: usize, delim: u8) -> u32 {
    let x = t();
    *x = Table::default();
    x.delim = delim;
    if x.buf.try_reserve_exact(size + 16).is_err() {
        return 0;
    }
    1
}
#[no_mangle]
pub extern "C" fn chunk(len: usize) -> *mut u8 {
    let b = &mut t().buf;
    if b.try_reserve(len).is_err() {
        return core::ptr::null_mut();
    }
    let n = b.len();
    unsafe { b.as_mut_ptr().add(n) }
}
#[no_mangle]
pub extern "C" fn chunk_done(len: usize) -> u32 {
    let x = t();
    unsafe {
        let n = x.buf.len();
        x.buf.set_len(n + len);
    }
    if !x.ready {
        if x.buf.len() < 1 << 18 {
            return 0;
        }
        x.sniff();
        x.ready = true;
    }
    x.index(false);
    x.starts.len() as u32
}
#[no_mangle]
pub extern "C" fn finish() -> u32 {
    let x = t();
    if !x.ready {
        x.sniff();
        x.ready = true;
    }
    x.index(true);
    x.detect(true);
    x.all();
    x.view.len() as u32
}
/// Reads the same bytes again with another separator.
#[no_mangle]
pub extern "C" fn redo(delim: u8) -> u32 {
    let x = t();
    let buf = std::mem::take(&mut x.buf);
    *x = Table {
        buf,
        delim,
        ..Default::default()
    };
    finish()
}
#[no_mangle]
pub extern "C" fn set_header(on: u32) {
    let x = t();
    x.header = on != 0;
}
#[no_mangle]
pub extern "C" fn set_kind(col: usize, kind: u32) {
    let x = t();
    if col < x.kinds.len() {
        x.kinds[col] = Kind::from(kind);
    }
}
#[no_mangle]
pub extern "C" fn meta() -> usize {
    let x = t();
    let mut o = std::mem::take(&mut x.out);
    o.clear();
    o.extend(format!("{{\"rows\":{},\"shown\":{},\"bytes\":{},\"delim\":{},\"header\":{},\"blank\":{},\"brokenQuote\":{},\"cols\":[", x.rows() as u32 - x.first(), x.view.len(), x.buf.len(), x.delim, x.header, x.blank, x.broken_quote).bytes());
    for c in 0..x.cols {
        if c > 0 {
            o.push(b',');
        }
        o.extend(b"{\"name\":");
        json(&x.name(c), &mut o);
        o.extend(format!(",\"kind\":{},\"w\":{}}}", x.kinds[c].id(), x.widths[c]).bytes());
    }
    o.extend(b"]}");
    x.out = o;
    x.out.len()
}
/// Rows of the current view as text: fields end with 0x1F, rows with 0x1E, the first field is the row number.
#[no_mangle]
pub extern "C" fn cells(from: usize, count: usize, limit: usize) -> usize {
    let x = t();
    let mut o = std::mem::take(&mut x.out);
    o.clear();
    let mut own = vec![];
    for r in x.view.iter().skip(from).take(count) {
        o.extend(format!("{}\x1F", r + 1 - x.first()).bytes());
        let s = x.row(*r);
        for f in Fields::new(s, x.delim).take(x.cols.max(1) + 50) {
            own.clear();
            unquote(&s[f.a..f.b], f.esc, &mut own);
            let mut n = own.len().min(limit);
            while n > 0 && n < own.len() && own[n] & 0xC0 == 0x80 {
                n -= 1;
            }
            o.extend(
                own[..n]
                    .iter()
                    .map(|c| if *c == 0x1F || *c == 0x1E { b' ' } else { *c }),
            );
            o.push(0x1F);
        }
        o.push(0x1E);
    }
    x.out = o;
    x.out.len()
}
/// The filters as text: column 0x1F operation 0x1F value 0x1E, any number of them.
#[no_mangle]
pub extern "C" fn filter() -> u32 {
    let x = t();
    let input = std::mem::take(&mut x.input);
    let mut fs = vec![];
    for line in input.split(|c| *c == 0x1E).filter(|l| !l.is_empty()) {
        let mut p = line.splitn(3, |c| *c == 0x1F);
        let mut n = || p.next().and_then(|s| core::str::from_utf8(s).ok()).unwrap_or("");
        let (col, op, v) = (n().parse().unwrap_or(-1i32), n().parse().unwrap_or(0u8), n());
        let raw = v.trim().as_bytes().to_vec();
        let num = if col >= 0 {
            let k = x.kinds.get(col as usize).copied().unwrap_or(Kind::Text);
            k.read(&raw).or_else(|| match k {
                Kind::Num(c) => number(&raw, !c),
                Kind::Date(_) => [Order::Ymd, Order::Dmy, Order::Mdy]
                    .iter()
                    .find_map(|o| date(&raw, *o))
                    .map(|d| d as f64),
                _ => None,
            })
        } else {
            None
        };
        fs.push(Filter {
            col,
            op,
            low: v.trim().to_lowercase().into_bytes(),
            raw,
            num,
        });
    }
    x.filter(&fs);
    if x.sort.is_some() {
        x.do_sort();
    }
    x.view.len() as u32
}
/// dir: 0 file order, 1 up, 2 down.
#[no_mangle]
pub extern "C" fn sort(col: usize, dir: u32) {
    let x = t();
    x.sort = if dir == 0 || col >= x.cols {
        None
    } else {
        Some((col, dir == 2))
    };
    x.do_sort();
}
#[no_mangle]
pub extern "C" fn stats(col: usize) -> usize {
    let x = t();
    if col >= x.cols {
        return 0;
    }
    x.stats(col);
    x.out.len()
}
/// agg: 0 count, 1 sum, 2 average, 3 smallest, 4 largest. bucket for dates: 1 year, 2 month, 3 day, 4 weekday, 5 hour, 6 quarter.
#[no_mangle]
pub extern "C" fn group(col: usize, bucket: u32, agg: u32, val: usize) -> usize {
    let x = t();
    if col >= x.cols {
        return 0;
    }
    x.make_group(col, bucket, agg, val);
    x.group_json();
    x.out.len()
}
#[no_mangle]
pub extern "C" fn group_csv(delim: u8) -> usize {
    let x = t();
    let mut o = std::mem::take(&mut x.out);
    o.clear();
    let mut l = vec![];
    let (agg, val) = x.group_kind;
    Table::csv_cell(&x.name(x.group_key.0), delim, &mut o);
    o.push(delim);
    if agg > 0 {
        o.extend([&b"sum "[..], b"average ", b"min ", b"max "][agg as usize - 1]);
        Table::csv_cell(&x.name(val), delim, &mut o);
        o.push(delim);
    }
    o.extend(b"rows\r\n");
    for g in &x.group {
        l.clear();
        x.label(g, x.group_key.0, x.group_key.1, &mut l);
        Table::csv_cell(&l, delim, &mut o);
        o.push(delim);
        if agg > 0 {
            let s = format!("{}", val_of(g, agg));
            o.extend(if delim == b';' { s.replace('.', ",") } else { s }.bytes());
            o.push(delim);
        }
        o.extend(format!("{}\r\n", g.n).bytes());
    }
    x.out = o;
    x.out.len()
}
#[no_mangle]
pub extern "C" fn export(from: usize, count: usize, xlsx: u32, delim: u8) {
    let x = t();
    let n = x.view.len();
    x.export = Some(Export {
        pos: from.min(n),
        end: from.saturating_add(count).min(n),
        head: true,
        xlsx: xlsx != 0,
        delim,
    });
}
#[no_mangle]
pub extern "C" fn export_next() -> usize {
    let x = t();
    if x.export.is_none() {
        return 0;
    }
    x.export_next();
    x.out.len()
}
/// CRC-32 of the output, going on from `crc`; a zip file needs it.
#[no_mangle]
pub extern "C" fn crc(crc: u32) -> u32 {
    static TAB: [[u32; 256]; 8] = {
        let mut t = [[0u32; 256]; 8];
        let mut i = 0;
        while i < 256 {
            let mut c = i as u32;
            let mut k = 0;
            while k < 8 {
                c = if c & 1 == 1 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
                k += 1;
            }
            t[0][i] = c;
            i += 1;
        }
        let mut j = 1;
        while j < 8 {
            let mut i = 0;
            while i < 256 {
                t[j][i] = (t[j - 1][i] >> 8) ^ t[0][(t[j - 1][i] & 255) as usize];
                i += 1;
            }
            j += 1;
        }
        t
    };
    let mut c = !crc;
    let mut it = t().out.chunks_exact(8);
    for w in &mut it {
        let a = u32::from_le_bytes([w[0], w[1], w[2], w[3]]) ^ c;
        c = TAB[7][(a & 255) as usize]
            ^ TAB[6][(a >> 8 & 255) as usize]
            ^ TAB[5][(a >> 16 & 255) as usize]
            ^ TAB[4][(a >> 24) as usize]
            ^ TAB[3][w[4] as usize]
            ^ TAB[2][w[5] as usize]
            ^ TAB[1][w[6] as usize]
            ^ TAB[0][w[7] as usize];
    }
    for b in it.remainder() {
        c = TAB[0][((c ^ *b as u32) & 255) as usize] ^ (c >> 8);
    }
    !c
}

/// Made-up taxi rides, so that there is something to try. The same number always gives the same rides.
#[no_mangle]
pub extern "C" fn demo(rows: u32) -> u32 {
    let x = t();
    *x = Table::default();
    x.delim = b',';
    x.buf.reserve(rows as usize * 100);
    let mut o = String::with_capacity(rows as usize * 100);
    o.push_str("ride,started,from,to,passengers,km,minutes,fare,tip,payment,rating\n");
    const Z: [&str; 24] = [
        "Old Harbour",
        "North Gate",
        "Airport",
        "Museum Hill",
        "Lindenplatz",
        "University",
        "East Docks",
        "Glass Quarter",
        "Riverside",
        "Central Station",
        "Saint Clara",
        "Mill Road",
        "\"Tower, West\"",
        "Botanic Garden",
        "Fish Market",
        "Kings Yard",
        "Opera",
        "Stadium",
        "Little Lisbon",
        "Brewery Lane",
        "Hospital",
        "Observatory",
        "Zoo",
        "Paper Mill",
    ];
    let mut s = 0x1234_5678_9abc_def1u64;
    let mut rnd = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        (s >> 11) as f64 / (1u64 << 53) as f64
    };
    let mut clock = days(2025, 1, 1) * 86400;
    let gap = 365.0 * 86400.0 / rows.max(1) as f64;
    for i in 0..rows {
        // fewer rides at night, more on Friday and Saturday evening
        let hour = clock.rem_euclid(86400) / 3600;
        let wd = (clock.div_euclid(86400) + 3).rem_euclid(7);
        let busy = [
            0.35, 0.22, 0.14, 0.1, 0.12, 0.3, 0.7, 1.2, 1.5, 1.2, 1.0, 1.0, 1.15, 1.1, 1.05, 1.15, 1.35, 1.6,
            1.75, 1.55, 1.3, 1.15, 1.0, 0.65,
        ][hour as usize]
            * if wd == 4 || wd == 5 {
                if hour > 17 || hour < 4 {
                    1.9
                } else {
                    1.1
                }
            } else if wd == 6 {
                0.8
            } else {
                0.95
            };
        let step = -(1.0 - rnd()).ln() * gap / busy;
        clock += step as i64 + (rnd() < step.fract()) as i64;
        let (a, b) = ((rnd() * rnd() * 24.0) as usize, (rnd().powf(1.5) * 24.0) as usize);
        let air = a == 2 || b == 2;
        let km = if air {
            14.0 + 9.0 * rnd()
        } else {
            0.7 + 5.5 * -(1.0 - rnd() * 0.98).ln() * (0.5 + 0.5 * rnd())
        };
        let slow = 1.6 + busy * 1.1;
        let min = (km * slow * (0.8 + 0.5 * rnd()) + 1.5).ceil();
        let fare = (3.4 + km * 1.85 + min * 0.32 + if air { 5.0 } else { 0.0 }) * 10.0;
        let fare = fare.round() / 10.0;
        let card = rnd() < 0.74;
        let tip = if card && rnd() < 0.66 {
            (fare * (0.05 + 0.2 * rnd()) * 2.0).round() / 2.0
        } else {
            0.0
        };
        let (y, m, d) = civil(clock.div_euclid(86400));
        let q = clock.rem_euclid(86400);
        let _ = write!(
            o,
            "{:07},{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02},{},{},{},{:.1},{},{:.2},{:.2},{},",
            i + 1,
            q / 3600,
            q / 60 % 60,
            q % 60,
            Z[a],
            Z[b],
            1 + (rnd().powi(3) * 5.0) as u32,
            km,
            min,
            fare,
            tip,
            if card {
                "card"
            } else if rnd() < 0.8 {
                "cash"
            } else {
                "app"
            }
        );
        if rnd() < 0.55 {
            let _ = write!(o, "{}", 5 - (rnd().powi(4) * 5.0) as u32);
        }
        o.push('\n');
    }
    x.buf = o.into_bytes();
    finish()
}
