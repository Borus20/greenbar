//! Finding bytes, splitting rows into fields, reading numbers and dates.
#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Position of the first `a` or `b` in `s[from..]`, or `s.len()`. 16 bytes at a time.
#[inline]
pub fn find2(s: &[u8], mut i: usize, a: u8, b: u8) -> usize {
    let n = s.len();
    #[cfg(target_arch = "wasm32")]
    {
        let (va, vb) = (u8x16_splat(a), u8x16_splat(b));
        while i + 16 <= n {
            // SAFETY: i + 16 <= n, and v128.load has no alignment requirement.
            let v = unsafe { v128_load(s.as_ptr().add(i) as *const v128) };
            let m = u8x16_bitmask(v128_or(u8x16_eq(v, va), u8x16_eq(v, vb)));
            if m != 0 {
                return i + m.trailing_zeros() as usize;
            }
            i += 16;
        }
    }
    while i < n {
        if s[i] == a || s[i] == b {
            return i;
        }
        i += 1;
    }
    n
}

/// One field of a row. `esc` says that doubled quotes inside still have to be undone.
#[derive(Clone, Copy, Default)]
pub struct Field {
    pub a: usize,
    pub b: usize,
    pub esc: bool,
}

pub struct Fields<'a> {
    pub s: &'a [u8],
    pub pos: usize,
    pub delim: u8,
    pub done: bool,
}
impl<'a> Fields<'a> {
    pub fn new(s: &'a [u8], delim: u8) -> Self {
        Fields {
            s,
            pos: 0,
            delim,
            done: false,
        }
    }
}
impl Iterator for Fields<'_> {
    type Item = Field;
    #[inline]
    fn next(&mut self) -> Option<Field> {
        if self.done {
            return None;
        }
        let (s, start) = (self.s, self.pos);
        if start < s.len() && s[start] == b'"' {
            let (mut i, mut esc) = (start + 1, false);
            loop {
                i = find2(s, i, b'"', b'"');
                if i >= s.len() {
                    break;
                } // never closed: an ordinary character, handled below
                if i + 1 < s.len() && s[i + 1] == b'"' {
                    esc = true;
                    i += 2;
                    continue;
                }
                let mut j = i + 1;
                while j < s.len() && s[j] != self.delim {
                    j += 1;
                }
                if j >= s.len() {
                    self.done = true;
                } else {
                    self.pos = j + 1;
                }
                return Some(Field {
                    a: start + 1,
                    b: i,
                    esc,
                });
            }
        }
        let mut j = start;
        while j < s.len() && s[j] != self.delim {
            j += 1;
        }
        if j >= s.len() {
            self.done = true;
        } else {
            self.pos = j + 1;
        }
        Some(Field {
            a: start,
            b: j,
            esc: false,
        })
    }
}

pub fn trim(mut s: &[u8]) -> &[u8] {
    loop {
        if let [f, r @ ..] = s {
            if *f == b' ' || *f == b'\t' {
                s = r;
                continue;
            }
        }
        if let [r @ .., l] = s {
            if *l == b' ' || *l == b'\t' {
                s = r;
                continue;
            }
        }
        if let [0xC2, 0xA0, r @ ..] = s {
            s = r;
            continue;
        }
        if let [r @ .., 0xC2, 0xA0] = s {
            s = r;
            continue;
        }
        return s;
    }
}

/// Reads "1,234.50", "1.234,50 €", "(12)", "-3e5", "45 %". `comma`: the comma is the decimal sign.
pub fn number(s: &[u8], comma: bool) -> Option<f64> {
    let mut s = trim(s);
    let mut neg = false;
    if s.len() > 2 && s[0] == b'(' && s[s.len() - 1] == b')' {
        neg = true;
        s = &s[1..s.len() - 1];
    }
    for _ in 0..2 {
        match s {
            [b'-', r @ ..] | [0xE2, 0x88, 0x92, r @ ..] if !neg => {
                neg = true;
                s = r;
            }
            [b'+', r @ ..] if !neg => s = r,
            _ => {}
        }
        match s {
            [b'$', r @ ..] | [0xE2, 0x82, 0xAC, r @ ..] | [0xC2, 0xA3, r @ ..] => s = trim(r),
            _ => break,
        }
    }
    match s {
        [r @ .., b'$'] | [r @ .., b'%'] | [r @ .., 0xE2, 0x82, 0xAC] | [r @ .., 0xC2, 0xA3] => s = trim(r),
        _ => {}
    }
    let (dec, sep) = if comma { (b',', b'.') } else { (b'.', b',') };
    let (mut m, mut digits, mut frac, mut seen_dec, mut group, mut grouped, mut lead) =
        (0u64, 0u32, 0i32, false, 0u32, false, 0u32);
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c.is_ascii_digit() {
            if digits < 19 {
                m = m * 10 + (c - b'0') as u64;
                if seen_dec {
                    frac += 1;
                }
            } else if !seen_dec {
                frac -= 1;
            }
            if m != 0 {
                digits += 1;
            }
            if !seen_dec {
                group += 1;
                lead += 1;
            }
        } else if c == dec && !seen_dec {
            if grouped && group != 3 {
                return None;
            }
            seen_dec = true;
        } else if !seen_dec && lead > 0 && (c == sep || c == b' ' || c == b'\'' || c == 0xC2 || c == 0xE2) {
            // a thousands sign: one to three digits before the first, exactly three after each
            if if grouped {
                group != 3
            } else {
                group > 3 || s[i - 1] == b'0' && lead == 1
            } {
                return None;
            }
            if c == 0xC2 {
                if s.get(i + 1) != Some(&0xA0) {
                    return None;
                }
                i += 1;
            }
            if c == 0xE2 {
                if s.get(i + 1..i + 3) != Some(&[0x80, 0xAF]) {
                    return None;
                }
                i += 2;
            }
            grouped = true;
            group = 0;
        } else if (c == b'e' || c == b'E') && (lead > 0 || frac > 0) && !grouped {
            let e: i32 = core::str::from_utf8(&s[i + 1..]).ok()?.parse().ok()?;
            frac = frac.saturating_sub(e);
            i = s.len();
            break;
        } else {
            return None;
        }
        i += 1;
    }
    if lead == 0 && frac == 0 || grouped && !seen_dec && group != 3 || i < s.len() {
        return None;
    }
    let v = if frac == 0 {
        m as f64
    } else if m < 1 << 53 && (-22..=22).contains(&frac) {
        if frac > 0 {
            m as f64 / P10[frac as usize]
        } else {
            m as f64 * P10[(-frac) as usize]
        }
    } else {
        format!("{}e{}", m, -(frac as i64)).parse().ok()?
    };
    Some(if neg { -v } else { v })
}
const P10: [f64; 23] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18,
    1e19, 1e20, 1e21, 1e22,
];

/// A code rather than a quantity: 00123, or more digits than a number can hold. Excel ruins these.
pub fn is_code(s: &[u8]) -> bool {
    let s = trim(s);
    s.iter().all(u8::is_ascii_digit) && (s.len() > 1 && s[0] == b'0' || s.len() > 15)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Order {
    Ymd,
    Dmy,
    Mdy,
}

/// Days since 1970-01-01 in the Gregorian calendar.
pub fn days(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}
pub fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        yoe + era * 400 + if m <= 2 { 1 } else { 0 },
        m,
        doy - (153 * mp + 2) / 5 + 1,
    )
}

/// Seconds since 1970, without time zones: a table means the clock on the wall.
pub fn date(s: &[u8], order: Order) -> Option<i64> {
    let s = trim(s);
    if s.len() < 6 || s.len() > 40 {
        return None;
    }
    let mut i = 0;
    let mut int = |max: usize| -> Option<(i64, usize, u8)> {
        let a = i;
        let mut v = 0i64;
        while i < s.len() && s[i].is_ascii_digit() {
            v = v * 10 + (s[i] - b'0') as i64;
            i += 1;
            if i - a > max {
                return None;
            }
        }
        if i == a {
            return None;
        }
        let c = s.get(i).copied().unwrap_or(0);
        let l = i - a;
        i += 1;
        Some((v, l, c))
    };
    let (p, pl, c1) = int(4)?;
    if !matches!(c1, b'-' | b'/' | b'.') {
        return None;
    }
    let (q, ql, c2) = int(2)?;
    if c2 != c1 {
        return None;
    }
    let (r, rl, c3) = int(4)?;
    if ql > 2 {
        return None;
    }
    let (mut y, m, d) = match order {
        Order::Ymd => {
            if pl != 4 || rl > 2 {
                return None;
            }
            (p, q, r)
        }
        Order::Dmy | Order::Mdy => {
            if pl > 2 || rl != 4 && rl != 2 {
                return None;
            }
            if order == Order::Dmy {
                (r, q, p)
            } else {
                (r, p, q)
            }
        }
    };
    if order != Order::Ymd && rl == 2 {
        y += if y < 70 { 2000 } else { 1900 };
    }
    let long = [
        31,
        if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) {
            29
        } else {
            28
        },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&m) || d < 1 || d > long[m as usize - 1] {
        return None;
    }
    let day = days(y, m, d) * 86400;
    if c3 == 0 {
        return Some(day);
    }
    if !matches!(c3, b' ' | b'T' | b',') {
        return None;
    }
    while i < s.len() && s[i] == b' ' {
        i += 1;
    }
    let rest = &s[i.min(s.len())..];
    let mut j = 0;
    let mut hms = [0i64; 3];
    for (k, slot) in hms.iter_mut().enumerate() {
        let a = j;
        while j < rest.len() && rest[j].is_ascii_digit() && j - a < 2 {
            *slot = *slot * 10 + (rest[j] - b'0') as i64;
            j += 1;
        }
        if j == a {
            return None;
        }
        if j < rest.len() && rest[j] == b':' && k < 2 {
            j += 1;
        } else {
            if k == 0 {
                return None;
            }
            break;
        }
    }
    if j < rest.len() && (rest[j] == b'.' || rest[j] == b',') {
        j += 1;
        while j < rest.len() && rest[j].is_ascii_digit() {
            j += 1;
        }
    }
    let tail = trim(&rest[j..]);
    match tail {
        [] | [b'Z'] => {}
        [b'+' | b'-', ..] => {}
        [x, b'M' | b'm'] if matches!(x, b'A' | b'a' | b'P' | b'p') => {
            if hms[0] > 12 {
                return None;
            }
            hms[0] = hms[0] % 12 + if matches!(x, b'P' | b'p') { 12 } else { 0 };
        }
        _ => return None,
    }
    if hms[0] > 23 || hms[1] > 59 || hms[2] > 60 {
        return None;
    }
    Some(day + hms[0] * 3600 + hms[1] * 60 + hms[2])
}

const LATIN: &str = "āaăaąaćcĉcċcčcďdđdēeĕeėeęeěeĝgğgġgģgĥhħhĩiīiĭiįiıiĵjķkĺlļlľlłlńnņnňnōoŏoőoŕrŗrřrśsŝsşsšsţtťtŧtũuūuŭuůuűuųuŵwŷyźzżzžzșsțtñnýyÿy";
/// Lower case, and accented letters next to their plain ones: ä sorts with a, ё with е.
pub fn fold(s: &[u8], out: &mut Vec<u8>) {
    if s.is_ascii() {
        out.extend(s.iter().map(u8::to_ascii_lowercase));
        return;
    }
    let mut b = [0u8; 4];
    for c in String::from_utf8_lossy(s).chars() {
        for c in c.to_lowercase() {
            let c = match c {
                'à'..='å' => 'a',
                'ç' => 'c',
                'è'..='ë' => 'e',
                'ì'..='ï' => 'i',
                'ò'..='ö' | 'ø' => 'o',
                'ù'..='ü' => 'u',
                'ё' => 'е',
                c if c < '\u{e0}' || c > '\u{21b}' => c,
                c => {
                    let mut it = LATIN.chars();
                    let mut r = c;
                    while let Some(x) = it.next() {
                        if x == c {
                            r = it.next().unwrap_or(c);
                            break;
                        }
                    }
                    if r.is_ascii() {
                        r
                    } else {
                        c
                    }
                }
            };
            out.extend_from_slice(c.encode_utf8(&mut b).as_bytes());
        }
    }
}
/// Case-blind search for a needle that is already lower case and ASCII.
pub fn has_ci(s: &[u8], needle: &[u8]) -> bool {
    let n = needle.len();
    if n == 0 {
        return true;
    }
    if s.len() < n {
        return false;
    }
    let (lo, up) = (needle[0], needle[0].to_ascii_uppercase());
    let end = s.len() - n + 1;
    let mut i = 0;
    loop {
        i = find2(&s[..end], i, lo, up);
        if i >= end {
            return false;
        }
        if s[i..i + n]
            .iter()
            .zip(needle)
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return true;
        }
        i += 1;
    }
}
pub fn hash(s: &[u8]) -> u64 {
    let mut h = 0x9E37_79B9_7F4A_7C15u64 ^ s.len() as u64;
    let mut c = s.chunks_exact(8);
    for w in &mut c {
        h = (h ^ u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]))
            .wrapping_mul(0xff51_afd7_ed55_8ccd);
        h ^= h >> 32;
    }
    let mut t = 0u64;
    for (i, b) in c.remainder().iter().enumerate() {
        t |= (*b as u64) << (i * 8);
    }
    h = (h ^ t).wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^= h >> 29;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^ (h >> 32)
}
