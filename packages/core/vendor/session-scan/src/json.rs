// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::borrow::Cow;
use std::collections::HashSet;
use std::io::{self, Write};

// ---------- Strict RFC 8259 JSON streaming parser / validator ----------


/// Finds the next `"`, `\`, or control byte `< 0x20` inside a JSON string using 8-byte SWAR.
#[inline(always)]
pub(crate) fn find_json_string_special(b: &[u8], mut i: usize) -> usize {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222;
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const CTRL_SUB: u64 = 0x2020_2020_2020_2020;
    const HIGH_BITS: u64 = 0x8080_8080_8080_8080;
    let len = b.len();
    while i + 8 <= len {
        let chunk = u64::from_ne_bytes([
            b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7],
        ]);
        // Any byte >= 0x20 cannot borrow when subtracting 0x20, so the
        // control-byte test has zero false positives or false negatives.
        if has_zero_byte(chunk ^ QUOTE_MASK)
            || has_zero_byte(chunk ^ SLASH_MASK)
            || (chunk.wrapping_sub(CTRL_SUB) & !chunk & HIGH_BITS) != 0
        {
            break;
        }
        i += 8;
    }
    while i < len {
        let c = b[i];
        if c == b'"' || c == b'\\' || c < 0x20 {
            return i;
        }
        i += 1;
    }
    len
}


pub(crate) enum SearchTextValue {
    Clean(String),
    Segments(Vec<String>),
}

pub(crate) struct JsonParser<'a> {
    pub(crate) b: &'a [u8],
    pub(crate) i: usize,
    pub(crate) hit_depth_limit: bool,
}

impl<'a> JsonParser<'a> {
    pub(crate) fn new(b: &'a [u8]) -> Self {
        Self {
            b,
            i: 0,
            hit_depth_limit: false,
        }
    }

    #[inline(always)]
    pub(crate) fn skip_ws(&mut self) {
        while self.i < self.b.len() {
            match self.b[self.i] {
                b' ' | b'\t' | b'\r' | b'\n' => self.i += 1,
                _ => break,
            }
        }
    }

    #[inline(always)]
    pub(crate) fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }

    pub(crate) fn expect_byte(&mut self, expected: u8) -> Result<(), ()> {
        self.skip_ws();
        if self.peek() == Some(expected) {
            self.i += 1;
            Ok(())
        } else {
            Err(())
        }
    }

    /// Parses and unescapes a JSON string. Fails on lone UTF-16 surrogates or
    /// malformed escapes so JS `JSON.parse` handles those edge cases identically.
    pub(crate) fn parse_string(&mut self) -> Result<String, ()> {
        match self.parse_string_inner(false)? {
            SearchTextValue::Clean(s) => Ok(s),
            SearchTextValue::Segments(_) => Err(()),
        }
    }

    /// Parses a JSON string for search text matching, splitting at lone UTF-16
    /// surrogates into clean UTF-8 segments. Because Rust search only runs for
    /// surrogate-free queries, no match can ever span across a lone surrogate.
    pub(crate) fn parse_search_text_value(&mut self) -> Result<SearchTextValue, ()> {
        self.parse_string_inner(true)
    }

    #[inline(always)]
    fn parse_string_inner(&mut self, split_lone_surrogates: bool) -> Result<SearchTextValue, ()> {
        self.skip_ws();
        if self.peek() != Some(b'"') {
            return Err(());
        }
        self.i += 1;
        let start = self.i;
        // Fast path: no backslash before closing quote.
        let scan = find_json_string_special(self.b, start);
        if scan >= self.b.len() {
            return Err(());
        }
        if self.b[scan] == b'"' {
            let s = std::str::from_utf8(&self.b[start..scan]).map_err(|_| ())?;
            self.i = scan + 1;
            return Ok(SearchTextValue::Clean(s.to_string()));
        }
        if self.b[scan] < 0x20 {
            return Err(());
        }

        let mut out = String::with_capacity(scan - start + 16);
        let prefix = std::str::from_utf8(&self.b[start..scan]).map_err(|_| ())?;
        out.push_str(prefix);
        self.i = scan;
        let mut segments: Option<Vec<String>> = None;

        while self.i < self.b.len() {
            let c = self.b[self.i];
            if c == b'"' {
                self.i += 1;
                return match segments {
                    None => Ok(SearchTextValue::Clean(out)),
                    Some(mut segs) => {
                        segs.push(out);
                        Ok(SearchTextValue::Segments(segs))
                    }
                };
            }
            if c == b'\\' {
                self.i += 1;
                if self.i >= self.b.len() {
                    return Err(());
                }
                match self.b[self.i] {
                    b'"' => {
                        out.push('"');
                        self.i += 1;
                    }
                    b'\\' => {
                        out.push('\\');
                        self.i += 1;
                    }
                    b'/' => {
                        out.push('/');
                        self.i += 1;
                    }
                    b'b' => {
                        out.push('\x08');
                        self.i += 1;
                    }
                    b'f' => {
                        out.push('\x0c');
                        self.i += 1;
                    }
                    b'n' => {
                        out.push('\n');
                        self.i += 1;
                    }
                    b'r' => {
                        out.push('\r');
                        self.i += 1;
                    }
                    b't' => {
                        out.push('\t');
                        self.i += 1;
                    }
                    b'u' => {
                        self.i += 1;
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            let saved_i = self.i;
                            let mut paired = None;
                            if self.i + 6 <= self.b.len()
                                && self.b[self.i] == b'\\'
                                && self.b[self.i + 1] == b'u'
                            {
                                self.i += 2;
                                if let Ok(low) = self.parse_hex4() {
                                    if (0xDC00..=0xDFFF).contains(&low) {
                                        let cp = 0x10000
                                            + (((code as u32 - 0xD800) << 10)
                                                | (low as u32 - 0xDC00));
                                        paired = char::from_u32(cp);
                                    }
                                }
                            }
                            if let Some(ch) = paired {
                                out.push(ch);
                            } else if split_lone_surrogates {
                                self.i = saved_i;
                                segments
                                    .get_or_insert_with(Vec::new)
                                    .push(std::mem::take(&mut out));
                            } else {
                                return Err(());
                            }
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            if split_lone_surrogates {
                                segments
                                    .get_or_insert_with(Vec::new)
                                    .push(std::mem::take(&mut out));
                            } else {
                                return Err(());
                            }
                        } else {
                            let ch = char::from_u32(code as u32).ok_or(())?;
                            out.push(ch);
                        }
                    }
                    _ => return Err(()),
                }
            } else if c < 0x20 {
                return Err(());
            } else {
                let run_start = self.i;
                self.i = find_json_string_special(self.b, self.i);
                let seg = std::str::from_utf8(&self.b[run_start..self.i]).map_err(|_| ())?;
                out.push_str(seg);
            }
        }
        Err(())
    }

    fn parse_hex4(&mut self) -> Result<u16, ()> {
        if self.i + 4 > self.b.len() {
            return Err(());
        }
        let mut val = 0u16;
        for _ in 0..4 {
            let d = match self.b[self.i] {
                b'0'..=b'9' => (self.b[self.i] - b'0') as u16,
                b'a'..=b'f' => (self.b[self.i] - b'a' + 10) as u16,
                b'A'..=b'F' => (self.b[self.i] - b'A' + 10) as u16,
                _ => return Err(()),
            };
            val = (val << 4) | d;
            self.i += 1;
        }
        Ok(val)
    }

    /// Validates a JSON string in-place without allocating.
    pub(crate) fn skip_string(&mut self) -> Result<(), ()> {
        self.skip_ws();
        if self.peek() != Some(b'"') {
            return Err(());
        }
        self.i += 1;
        while self.i < self.b.len() {
            self.i = find_json_string_special(self.b, self.i);
            if self.i >= self.b.len() {
                return Err(());
            }
            let c = self.b[self.i];
            if c == b'"' {
                self.i += 1;
                return Ok(());
            }
            if c == b'\\' {
                self.i += 1;
                if self.i >= self.b.len() {
                    return Err(());
                }
                match self.b[self.i] {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.i += 1,
                    b'u' => {
                        self.i += 1;
                        let _ = self.parse_hex4()?;
                    }
                    _ => return Err(()),
                }
            } else {
                return Err(());
            }
        }
        Err(())
    }

    pub(crate) fn skip_number(&mut self) -> Result<(), ()> {
        if self.peek() == Some(b'-') {
            self.i += 1;
        }
        match self.peek() {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                self.i += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.i += 1;
                }
            }
            _ => return Err(()),
        }
        if self.peek() == Some(b'.') {
            self.i += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        Ok(())
    }

    /// Strictly validates and skips any JSON value without heap allocation.
    pub(crate) fn skip_value(&mut self, depth: usize) -> Result<(), ()> {
        if depth > 256 {
            self.hit_depth_limit = true;
            return Err(());
        }
        self.skip_ws();
        match self.peek() {
            Some(b'"') => self.skip_string(),
            Some(b'{') => {
                self.i += 1;
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.skip_string()?;
                    self.expect_byte(b':')?;
                    self.skip_value(depth + 1)?;
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(());
                        }
                        _ => return Err(()),
                    }
                }
            }
            Some(b'[') => {
                self.i += 1;
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.skip_value(depth + 1)?;
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(());
                        }
                        _ => return Err(()),
                    }
                }
            }
            Some(b't') => {
                if self.b[self.i..].starts_with(b"true") {
                    self.i += 4;
                    Ok(())
                } else {
                    Err(())
                }
            }
            Some(b'f') => {
                if self.b[self.i..].starts_with(b"false") {
                    self.i += 5;
                    Ok(())
                } else {
                    Err(())
                }
            }
            Some(b'n') => {
                if self.b[self.i..].starts_with(b"null") {
                    self.i += 4;
                    Ok(())
                } else {
                    Err(())
                }
            }
            Some(b'-' | b'0'..=b'9') => self.skip_number(),
            _ => Err(()),
        }
    }

    pub(crate) fn parse_number_f64(&mut self) -> Result<f64, ()> {
        self.skip_ws();
        let start = self.i;
        self.skip_number()?;
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
        let v = s.parse::<f64>().map_err(|_| ())?;
        if v.is_finite() {
            Ok(v)
        } else {
            Err(())
        }
    }

    pub(crate) fn parse_bool(&mut self) -> Result<bool, ()> {
        self.skip_ws();
        if self.b[self.i..].starts_with(b"true") {
            self.i += 4;
            Ok(true)
        } else if self.b[self.i..].starts_with(b"false") {
            self.i += 5;
            Ok(false)
        } else {
            Err(())
        }
    }

    /// Parses a JSON string as a borrowed slice when it contains no escapes,
    /// otherwise falls back to allocating via `parse_string`.
    pub(crate) fn parse_str_cow(&mut self) -> Result<Cow<'a, str>, ()> {
        self.skip_ws();
        if self.peek() != Some(b'"') {
            return Err(());
        }
        let open_pos = self.i;
        self.i += 1;
        let start = self.i;
        let mut scan = start;
        while scan < self.b.len() {
            let c = self.b[scan];
            if c == b'"' {
                let s = std::str::from_utf8(&self.b[start..scan]).map_err(|_| ())?;
                self.i = scan + 1;
                return Ok(Cow::Borrowed(s));
            }
            if c == b'\\' {
                self.i = open_pos;
                return self.parse_string().map(Cow::Owned);
            }
            if c < 0x20 {
                return Err(());
            }
            scan += 1;
        }
        Err(())
    }


    /// Parses a JSON object key by delegating to `parse_string`, so it always
    /// allocates and applies the same lone-surrogate rejection.
    pub(crate) fn parse_key(&mut self) -> Result<String, ()> {
        self.parse_string()
    }

    pub(crate) fn ensure_eof(&mut self) -> Result<(), ()> {
        self.skip_ws();
        if self.i == self.b.len() {
            Ok(())
        } else {
            Err(())
        }
    }
}


// ---------- Helpers ----------

#[inline(always)]
pub(crate) fn trim_ascii(mut b: &[u8]) -> &[u8] {
    while let Some(&first) = b.first() {
        if first.is_ascii_whitespace() {
            b = &b[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = b.last() {
        if last.is_ascii_whitespace() {
            b = &b[..b.len() - 1];
        } else {
            break;
        }
    }
    b
}


pub(crate) fn write_json_str<W: Write>(w: &mut W, s: &str) -> io::Result<()> {
    w.write_all(b"\"")?;
    for byte in s.bytes() {
        match byte {
            b'"' => w.write_all(b"\\\"")?,
            b'\\' => w.write_all(b"\\\\")?,
            b'\x08' => w.write_all(b"\\b")?,
            b'\x0c' => w.write_all(b"\\f")?,
            b'\n' => w.write_all(b"\\n")?,
            b'\r' => w.write_all(b"\\r")?,
            b'\t' => w.write_all(b"\\t")?,
            0..=0x1f => write!(w, "\\u{:04x}", byte)?,
            _ => w.write_all(&[byte])?,
        }
    }
    w.write_all(b"\"")
}

pub(crate) fn write_opt_json_str<W: Write>(w: &mut W, s: Option<&str>) -> io::Result<()> {
    match s {
        Some(v) => write_json_str(w, v),
        None => w.write_all(b"null"),
    }
}


#[inline(always)]
pub(crate) fn p_skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

// Strict RFC 8259 JSON string scanner with 8-byte SWAR acceleration.
// Returns `(end_index_after_closing_quote, has_escape)`.
#[inline]
pub(crate) fn p_scan_str_strict(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222; // b'"'
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C; // b'\\'
    const CTRL_MASK: u64 = 0xE0E0_E0E0_E0E0_E0E0; // (b & 0xE0) == 0 iff b < 0x20

    let len = b.len();
    if i >= len || b[i] != b'"' {
        return None;
    }
    i += 1;
    let mut has_escape = false;
    while i < len {
        while i + 8 <= len {
            let chunk = u64::from_ne_bytes([
                b[i],
                b[i + 1],
                b[i + 2],
                b[i + 3],
                b[i + 4],
                b[i + 5],
                b[i + 6],
                b[i + 7],
            ]);
            if has_zero_byte(chunk ^ QUOTE_MASK)
                || has_zero_byte(chunk ^ SLASH_MASK)
                || has_zero_byte(chunk & CTRL_MASK)
            {
                break;
            }
            i += 8;
        }
        if i >= len {
            return None;
        }
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i += 1;
            if i >= len {
                return None;
            }
            match b[i] {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                b'u' => {
                    if i + 4 >= len {
                        return None;
                    }
                    for k in 1..=4 {
                        if !b[i + k].is_ascii_hexdigit() {
                            return None;
                        }
                    }
                    i += 5;
                }
                _ => return None,
            }
            continue;
        }
        if c < 0x20 {
            return None;
        }
        i += 1;
    }
    None
}

pub(crate) fn p_scan_number_strict(b: &[u8], mut i: usize) -> Option<usize> {
    if i < b.len() && b[i] == b'-' {
        i += 1;
    }
    if i >= b.len() {
        return None;
    }
    if b[i] == b'0' {
        i += 1;
    } else if b[i].is_ascii_digit() {
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    } else {
        return None;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        if i >= b.len() || !b[i].is_ascii_digit() {
            return None;
        }
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        if i >= b.len() || !b[i].is_ascii_digit() {
            return None;
        }
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    Some(i)
}

// Strict iterative JSON value validator reusing `stack` (bounded depth 256).
pub(crate) fn p_skip_val_strict_with_stack(b: &[u8], start: usize, stack: &mut Vec<bool>) -> Option<usize> {
    stack.clear();
    let mut i = p_skip_ws(b, start);
    if i >= b.len() {
        return None;
    }
    // Stack entries: true = object, false = array.
    let mut expect_val = true;
    loop {
        i = p_skip_ws(b, i);
        if i >= b.len() {
            return None;
        }
        if expect_val {
            match b[i] {
                b'"' => {
                    let (end, _) = p_scan_str_strict(b, i)?;
                    i = end;
                    expect_val = false;
                }
                b'{' => {
                    if stack.len() >= 256 {
                        return None;
                    }
                    i = p_skip_ws(b, i + 1);
                    if i < b.len() && b[i] == b'}' {
                        i += 1;
                        expect_val = false;
                    } else {
                        stack.push(true);
                        let (ke, _) = p_scan_str_strict(b, i)?;
                        let c = p_skip_ws(b, ke);
                        if c >= b.len() || b[c] != b':' {
                            return None;
                        }
                        i = c + 1;
                        expect_val = true;
                        continue;
                    }
                }
                b'[' => {
                    if stack.len() >= 256 {
                        return None;
                    }
                    i = p_skip_ws(b, i + 1);
                    if i < b.len() && b[i] == b']' {
                        i += 1;
                        expect_val = false;
                    } else {
                        stack.push(false);
                        expect_val = true;
                        continue;
                    }
                }
                b't' => {
                    if b.get(i..i + 4) == Some(b"true") {
                        i += 4;
                        expect_val = false;
                    } else {
                        return None;
                    }
                }
                b'f' => {
                    if b.get(i..i + 5) == Some(b"false") {
                        i += 5;
                        expect_val = false;
                    } else {
                        return None;
                    }
                }
                b'n' => {
                    if b.get(i..i + 4) == Some(b"null") {
                        i += 4;
                        expect_val = false;
                    } else {
                        return None;
                    }
                }
                b'-' | b'0'..=b'9' => {
                    i = p_scan_number_strict(b, i)?;
                    expect_val = false;
                }
                _ => return None,
            }
        }
        while !expect_val {
            let Some(&is_obj) = stack.last() else {
                return Some(i);
            };
            i = p_skip_ws(b, i);
            if i >= b.len() {
                return None;
            }
            if is_obj {
                match b[i] {
                    b'}' => {
                        stack.pop();
                        i += 1;
                    }
                    b',' => {
                        let kstart = p_skip_ws(b, i + 1);
                        let (ke, _) = p_scan_str_strict(b, kstart)?;
                        let c = p_skip_ws(b, ke);
                        if c >= b.len() || b[c] != b':' {
                            return None;
                        }
                        i = c + 1;
                        expect_val = true;
                    }
                    _ => return None,
                }
            } else {
                match b[i] {
                    b']' => {
                        stack.pop();
                        i += 1;
                    }
                    b',' => {
                        i += 1;
                        expect_val = true;
                    }
                    _ => return None,
                }
            }
        }
    }
}

pub(crate) fn p_skip_val_strict(b: &[u8], start: usize) -> Option<usize> {
    let mut stack: Vec<bool> = Vec::new();
    p_skip_val_strict_with_stack(b, start, &mut stack)
}

// Parses a JSON object's direct members strictly, rejecting duplicate or escaped keys.
pub(crate) fn p_parse_object_members_with_stack<'a>(
    obj: &'a [u8],
    members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> Option<()> {
    members.clear();
    let mut i = p_skip_ws(obj, 0);
    if i >= obj.len() || obj[i] != b'{' {
        return None;
    }
    i = p_skip_ws(obj, i + 1);
    if i >= obj.len() {
        return None;
    }
    if obj[i] == b'}' {
        return if p_skip_ws(obj, i + 1) == obj.len() {
            Some(())
        } else {
            None
        };
    }
    let mut seen: Option<HashSet<&'a [u8]>> = None;
    loop {
        let (ke, has_esc) = p_scan_str_strict(obj, i)?;
        if has_esc {
            return None;
        }
        let key = &obj[i + 1..ke - 1];
        if let Some(ref mut set) = seen {
            if !set.insert(key) {
                return None;
            }
        } else if members.len() >= 16 {
            let mut set = HashSet::with_capacity(members.len() * 2);
            for (k, _) in members.iter() {
                set.insert(*k);
            }
            if !set.insert(key) {
                return None;
            }
            seen = Some(set);
        } else if members.iter().any(|(k, _)| *k == key) {
            return None;
        }
        let c = p_skip_ws(obj, ke);
        if c >= obj.len() || obj[c] != b':' {
            return None;
        }
        let vs = p_skip_ws(obj, c + 1);
        let ve = p_skip_val_strict_with_stack(obj, vs, stack)?;
        members.push((key, &obj[vs..ve]));
        i = p_skip_ws(obj, ve);
        if i >= obj.len() {
            return None;
        }
        match obj[i] {
            b',' => {
                i = p_skip_ws(obj, i + 1);
            }
            b'}' => {
                return if p_skip_ws(obj, i + 1) == obj.len() {
                    Some(())
                } else {
                    None
                };
            }
            _ => return None,
        }
    }
}

pub(crate) fn p_parse_object_members<'a>(
    obj: &'a [u8],
    members: &mut Vec<(&'a [u8], &'a [u8])>,
) -> Option<()> {
    let mut stack: Vec<bool> = Vec::new();
    p_parse_object_members_with_stack(obj, members, &mut stack)
}


#[inline(always)]
pub(crate) fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}


pub(crate) fn trim_js_line_bytes(raw: &[u8]) -> Option<&[u8]> {
    let ascii_trimmed = trim_ascii(raw);
    if ascii_trimmed.is_empty() {
        return None;
    }
    // Fast path: standard JSON object lines begin with '{' and end with '}'.
    if ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}' {
        return Some(ascii_trimmed);
    }
    if let Ok(s) = std::str::from_utf8(ascii_trimmed) {
        let trimmed = s.trim_matches(is_js_whitespace);
        if trimmed.is_empty() {
            return None;
        }
        return Some(trimmed.as_bytes());
    }
    Some(ascii_trimmed)
}

#[inline(always)]
pub(crate) fn has_zero_byte(x: u64) -> bool {
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080 != 0
}

#[inline(always)]
pub(crate) fn find_byte_swar(b: &[u8], mut i: usize, target: u8) -> Option<usize> {
    let mask = u64::from_ne_bytes([target; 8]);
    let len = b.len();
    while i + 8 <= len {
        let chunk = u64::from_ne_bytes([
            b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7],
        ]);
        if has_zero_byte(chunk ^ mask) {
            break;
        }
        i += 8;
    }
    while i < len {
        if b[i] == target {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline(always)]
pub(crate) fn find_quote_backslash_or_e2(b: &[u8], mut i: usize) -> usize {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222; // b'"'
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C; // b'\\'
    const E2_MASK: u64 = 0xE2E2_E2E2_E2E2_E2E2; // UTF-8 lead byte for U+2028/U+2029
    let len = b.len();
    while i + 8 <= len {
        let chunk = u64::from_ne_bytes([
            b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7],
        ]);
        if has_zero_byte(chunk ^ QUOTE_MASK)
            || has_zero_byte(chunk ^ SLASH_MASK)
            || has_zero_byte(chunk ^ E2_MASK)
        {
            break;
        }
        i += 8;
    }
    while i < len {
        let c = b[i];
        if c == b'"' || c == b'\\' || c == 0xE2 {
            return i;
        }
        i += 1;
    }
    len
}

#[inline(always)]
pub(crate) fn find_quote_or_backslash(b: &[u8], mut i: usize) -> usize {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222; // b'"'
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C; // b'\\'
    let len = b.len();
    while i + 8 <= len {
        let chunk = u64::from_ne_bytes([
            b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7],
        ]);
        if has_zero_byte(chunk ^ QUOTE_MASK) || has_zero_byte(chunk ^ SLASH_MASK) {
            break;
        }
        i += 8;
    }
    while i < len {
        let c = b[i];
        if c == b'"' || c == b'\\' {
            return i;
        }
        i += 1;
    }
    len
}

/// One JSON string token located without allocating. `token_start` is the index
/// of the opening quote, `str_end` the closing quote, `next` the index just past
/// it. Shared by `verify_disqualified_tail` and `line_fork_check` so their
/// escape and closing-quote rules cannot drift; `scan_usage_line_fast` keeps
/// its own scan because it also rejects raw U+2028/U+2029.
pub(crate) struct StringToken {
    pub(crate) token_start: usize,
    str_end: usize,
    pub(crate) next: usize,
    pub(crate) has_escape: bool,
}

impl StringToken {
    /// The token's contents, without the surrounding quotes.
    #[inline(always)]
    pub(crate) fn key<'a>(&self, b: &'a [u8]) -> &'a [u8] {
        &b[self.token_start + 1..self.str_end]
    }
}

/// Scans the string token opening at `b[i] == b'"'`. `None` means the closing
/// quote is missing, which every caller treats as a malformed line.
#[inline(always)]
pub(crate) fn scan_string_token(b: &[u8], i: usize) -> Option<StringToken> {
    let len = b.len();
    let mut j = i + 1;
    let mut has_escape = false;
    while j < len {
        j = find_quote_or_backslash(b, j);
        if j >= len {
            break;
        }
        if b[j] == b'"' {
            return Some(StringToken {
                token_start: i,
                str_end: j,
                next: j + 1,
                has_escape,
            });
        }
        has_escape = true;
        j += 2;
    }
    None
}

/// Depth mechanics shared by the walks over a single top-level JSON object.
/// Only the bookkeeping lives here; each caller keeps its own key policy and
/// its own result for a malformed or glued line.
pub(crate) struct Depth1 {
    pub(crate) brace: usize,
    pub(crate) bracket: usize,
    pub(crate) expect_key: bool,
}

pub(crate) enum Depth1Step {
    /// Keep walking; the caller advances one byte.
    Continue,
    /// The root object closed; the caller advances one byte before judging.
    Closed,
    /// A `]` with no bracket open.
    Malformed,
}

impl Depth1 {
    #[inline(always)]
    pub(crate) fn new(expect_key: bool) -> Self {
        Self {
            brace: 1,
            bracket: 0,
            expect_key,
        }
    }

    /// A string token here is a top-level key.
    #[inline(always)]
    pub(crate) fn at_key(&self) -> bool {
        self.brace == 1 && self.bracket == 0 && self.expect_key
    }

    /// A string token here is at depth 1, whether in key position or not.
    /// Callers reach it from the `else` of `at_key()` to mean "not a key".
    #[inline(always)]
    pub(crate) fn at_depth1(&self) -> bool {
        self.brace == 1 && self.bracket == 0
    }

    /// A clean close ends the root object at exactly end-of-input with no
    /// bracket left open — anything else means glued or trailing content.
    #[inline(always)]
    pub(crate) fn clean_close(&self, next: usize, len: usize) -> bool {
        self.bracket == 0 && next == len
    }

    #[inline(always)]
    pub(crate) fn step(&mut self, c: u8) -> Depth1Step {
        match c {
            b'{' => self.brace += 1,
            b'}' => {
                self.brace -= 1;
                if self.brace == 0 {
                    return Depth1Step::Closed;
                }
            }
            b'[' => self.bracket += 1,
            b']' => {
                if self.bracket == 0 {
                    return Depth1Step::Malformed;
                }
                self.bracket -= 1;
            }
            b',' if self.brace == 1 && self.bracket == 0 => self.expect_key = true,
            _ => {}
        }
        Depth1Step::Continue
    }
}

#[inline(always)]
pub(crate) fn find_line_break(b: &[u8], mut i: usize) -> usize {
    const LF_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A; // b'\n'
    const CR_MASK: u64 = 0x0D0D_0D0D_0D0D_0D0D; // b'\r'
    let len = b.len();
    while i + 8 <= len {
        let chunk = u64::from_ne_bytes([
            b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7],
        ]);
        if has_zero_byte(chunk ^ LF_MASK) || has_zero_byte(chunk ^ CR_MASK) {
            break;
        }
        i += 8;
    }
    while i < len {
        let c = b[i];
        if c == b'\n' || c == b'\r' {
            return i;
        }
        i += 1;
    }
    len
}


#[inline]
pub(crate) fn contains_bytes_anchored(hay: &[u8], needle: &[u8], anchor_idx: usize) -> bool {
    let nlen = needle.len();
    if nlen == 0 {
        return true;
    }
    if hay.len() < nlen {
        return false;
    }
    let anchor = needle[anchor_idx];
    let tail_after = nlen - 1 - anchor_idx;
    let mut pos = anchor_idx;
    let limit = hay.len() - tail_after;
    while pos < limit {
        match find_byte_swar(&hay[..limit], pos, anchor) {
            Some(idx) => {
                let start = idx - anchor_idx;
                if &hay[start..start + nlen] == needle {
                    return true;
                }
                pos = idx + 1;
            }
            None => return false,
        }
    }
    false
}

#[inline]
pub(crate) fn has_unicode_line_sep(bytes: &[u8]) -> bool {
    let mut pos = 0usize;
    let len = bytes.len();
    while pos + 2 < len {
        match find_byte_swar(&bytes[..len - 2], pos, 0xE2) {
            Some(idx) => {
                if bytes[idx + 1] == 0x80 && (bytes[idx + 2] == 0xA8 || bytes[idx + 2] == 0xA9) {
                    return true;
                }
                pos = idx + 1;
            }
            None => return false,
        }
    }
    false
}

pub(crate) fn write_json_f64<W: Write>(w: &mut W, v: f64) -> io::Result<()> {
    if v == 0.0 {
        return w.write_all(b"0");
    }
    if v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0 {
        write!(w, "{}", v as i64)
    } else {
        write!(w, "{}", v)
    }
}


/// Returns true if a trimmed line starting with `{` closes its first top-level
/// object before the end of the line (indicating glued objects `}{` or trailing tokens).
pub(crate) fn has_trailing_after_first_object(trimmed: &[u8]) -> bool {
    if trimmed.is_empty() || trimmed[0] != b'{' {
        return false;
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut depth = 1usize;
    while i < len {
        let c = trimmed[i];
        if c == b'"' {
            i += 1;
            let mut closed = false;
            while i < len {
                i = find_quote_or_backslash(trimmed, i);
                if i >= len {
                    break;
                }
                if trimmed[i] == b'"' {
                    closed = true;
                    i += 1;
                    break;
                }
                i += 2;
            }
            if !closed {
                return false;
            }
            continue;
        }
        if c == b'{' {
            depth += 1;
        } else if c == b'}' {
            depth -= 1;
            if depth == 0 {
                return i + 1 < len;
            }
        }
        i += 1;
    }
    false
}


/// Checks whether a line that failed object parsing is actually syntactically
/// valid JSON (e.g. failed only because of a duplicate key, future schemaVersion,
/// or parser depth limit) so we fall back to JS rather than dropping it as a
/// syntax error.
pub(crate) fn has_duplicate_or_valid_tail(trimmed: &[u8]) -> bool {
    let mut p = JsonParser::new(trimmed);
    p.skip_value(0).is_ok() || p.hit_depth_limit
}

pub(crate) fn p_emit_kv(out: &mut Vec<u8>, first: &mut bool, key: &[u8], val: &[u8]) {
    if !*first {
        out.push(b',');
    }
    *first = false;
    out.push(b'"');
    out.extend_from_slice(key);
    out.extend_from_slice(b"\":");
    out.extend_from_slice(val);
}

/// Strictly parses RFC-3339 / ES ISO-8601 timestamps matching
/// `YYYY-MM-DDTHH:MM:SS(.d{1,3})?(Z|[+-]HH:MM)` for years 1970..=9999.
/// Anything outside this grammar returns `None` so callers fall back to V8 `Date.parse`.
pub(crate) fn parse_strict_iso8601_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = parse_ascii_digits(&b[0..4])?;
    let month = parse_ascii_digits(&b[5..7])?;
    let day = parse_ascii_digits(&b[8..10])?;
    let hour = parse_ascii_digits(&b[11..13])?;
    let minute = parse_ascii_digits(&b[14..16])?;
    let second = parse_ascii_digits(&b[17..19])?;

    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }

    let mut idx = 19usize;
    let ms: i64 = if idx < b.len() && b[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac_len = idx - frac_start;
        match frac_len {
            1 => parse_ascii_digits(&b[frac_start..idx])? * 100,
            2 => parse_ascii_digits(&b[frac_start..idx])? * 10,
            3 => parse_ascii_digits(&b[frac_start..idx])?,
            _ => return None,
        }
    } else {
        0
    };

    if idx >= b.len() {
        return None;
    }
    let tz_offset_ms: i64 = if b[idx] == b'Z' {
        if idx + 1 != b.len() {
            return None;
        }
        0
    } else if b[idx] == b'+' || b[idx] == b'-' {
        let sign = if b[idx] == b'+' { 1i64 } else { -1i64 };
        if idx + 6 != b.len() || b[idx + 3] != b':' {
            return None;
        }
        let off_h = parse_ascii_digits(&b[idx + 1..idx + 3])?;
        let off_m = parse_ascii_digits(&b[idx + 4..idx + 6])?;
        if !(0..=23).contains(&off_h) || !(0..=59).contains(&off_m) {
            return None;
        }
        sign * ((off_h * 60 + off_m) * 60_000)
    } else {
        return None;
    };

    // Howard Hinnant civil-from-days inverse (UTC days since 1970-01-01).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let utc_ms = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1_000 + ms;
    Some(utc_ms - tz_offset_ms)
}

pub(crate) fn parse_ascii_digits(b: &[u8]) -> Option<i64> {
    if b.is_empty() {
        return None;
    }
    let mut val = 0i64;
    for &c in b {
        if !c.is_ascii_digit() {
            return None;
        }
        val = val * 10 + (c - b'0') as i64;
    }
    Some(val)
}

pub(crate) fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

pub(crate) fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

// Decodes a validated JSON string slice as a borrowed &str when unescaped, else owned String.
pub(crate) enum BorrowedOrOwnedStr<'a> {
    Borrowed(&'a str),
    Owned(String),
}

impl<'a> BorrowedOrOwnedStr<'a> {
    #[inline(always)]
    pub(crate) fn as_str(&self) -> &str {
        match self {
            BorrowedOrOwnedStr::Borrowed(s) => s,
            BorrowedOrOwnedStr::Owned(s) => s.as_str(),
        }
    }
}

#[inline(always)]
pub(crate) fn a_utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().map(char::len_utf16).sum()
    }
}

// Decodes a validated JSON string slice; returns None for non-strings or lone surrogates.
pub(crate) fn a_decode_json_str(raw: &[u8]) -> Option<String> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    let inner = &raw[1..raw.len() - 1];
    if !inner.contains(&b'\\') {
        let s = std::str::from_utf8(inner).ok()?;
        return Some(s.to_string());
    }
    let mut parser = JsonParser::new(raw);
    let s = parser.parse_string().ok()?;
    parser.skip_ws();
    if parser.i != raw.len() {
        return None;
    }
    Some(s)
}

#[inline]
pub(crate) fn a_decode_json_str_cow_known(raw: &[u8], has_escape: bool) -> Option<BorrowedOrOwnedStr<'_>> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    if !has_escape {
        let s = std::str::from_utf8(&raw[1..raw.len() - 1]).ok()?;
        return Some(BorrowedOrOwnedStr::Borrowed(s));
    }
    a_decode_json_str(raw).map(BorrowedOrOwnedStr::Owned)
}

pub(crate) fn a_parse_u64_val(raw: &[u8]) -> Option<u64> {
    if raw.is_empty() || raw[0] == b'-' {
        return None;
    }
    std::str::from_utf8(raw).ok()?.parse::<u64>().ok()
}

// Strict RFC 3629 multi-byte UTF-8 validator for a single lead byte >= 0x80.
#[inline(never)]
pub(crate) fn a_validate_utf8_char(b: &[u8], i: usize) -> Option<usize> {
    let c0 = b[i];
    if c0 < 0xC2 {
        return None;
    }
    if c0 < 0xE0 {
        if i + 1 < b.len() && (b[i + 1] & 0xC0) == 0x80 {
            return Some(i + 2);
        }
        return None;
    }
    if c0 < 0xF0 {
        if i + 2 >= b.len() {
            return None;
        }
        let c1 = b[i + 1];
        let c2 = b[i + 2];
        if (c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 {
            return None;
        }
        if (c0 == 0xE0 && c1 < 0xA0) || (c0 == 0xED && c1 >= 0xA0) {
            return None;
        }
        return Some(i + 3);
    }
    if c0 <= 0xF4 {
        if i + 3 >= b.len() {
            return None;
        }
        let c1 = b[i + 1];
        let c2 = b[i + 2];
        let c3 = b[i + 3];
        if (c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 || (c3 & 0xC0) != 0x80 {
            return None;
        }
        if (c0 == 0xF0 && c1 < 0x90) || (c0 == 0xF4 && c1 >= 0x90) {
            return None;
        }
        return Some(i + 4);
    }
    None
}

#[inline(always)]
pub(crate) fn a_advance_escape(b: &[u8], backslash_idx: usize) -> Option<usize> {
    let i = backslash_idx + 1;
    let len = b.len();
    if i >= len {
        return None;
    }
    match b[i] {
        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Some(i + 1),
        b'u' => {
            if i + 4 >= len {
                return None;
            }
            if !b[i + 1].is_ascii_hexdigit()
                || !b[i + 2].is_ascii_hexdigit()
                || !b[i + 3].is_ascii_hexdigit()
                || !b[i + 4].is_ascii_hexdigit()
            {
                return None;
            }
            Some(i + 5)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_json_string_special_swar_matches_scalar_all_bytes_and_lanes() {
        for byte in 0u8..=255u8 {
            let is_special = byte == b'"' || byte == b'\\' || byte < 0x20;
            for pos in 0..16usize {
                let mut buf = vec![b'x'; 24];
                buf[pos] = byte;
                let got = find_json_string_special(&buf, 0);
                let expected = if is_special { pos } else { buf.len() };
                assert_eq!(
                    got, expected,
                    "byte=0x{byte:02x} pos={pos}: got {got}, expected {expected}"
                );
            }
        }
    }
}
