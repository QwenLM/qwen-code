// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Zero-dependency Rust CLI helper for parallel session directory scanning.
// Invoked on the fast track by `SessionService.listSessions({ forCatalog: true })`
// and `SessionService.listAllProjectSessionIds()`; any unreadable, managed,
// malformed, or race-mutated file is marked `"fallback"` so TypeScript runs the
// authoritative legacy reader without semantic drift.

#[cfg(unix)]
use std::cmp::Reverse;
#[cfg(unix)]
use std::collections::BinaryHeap;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
#[cfg(unix)]
use std::sync::{mpsc, Arc, Condvar};
use std::sync::Mutex;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const LITE_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_CATALOG_HEAD_BYTES: usize = 1024 * 1024;
const PRUNE_READ_BUF_SIZE: usize = 64 * 1024;
const PRUNE_CHUNK_FLUSH_BYTES: usize = 128 * 1024;
#[cfg(unix)]
const PRUNE_CHANNEL_BOUND: usize = 4;
const DEFAULT_PREFIX_CHUNK_SIZE: u64 = 1024 * 1024;
const MIN_PREFIX_CHUNK_SIZE: u64 = 64;
const MAX_PREFIX_CHUNK_SIZE: u64 = 64 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_BYTES: usize = 128 * 1024 * 1024;
const ARTIFACT_READ_BUF_SIZE: usize = 256 * 1024;
const ARTIFACT_JS_STREAM_CHUNK_BYTES: u64 = 64 * 1024;
#[cfg(unix)]
const ARTIFACT_SINGLE_FILE_MT_MIN_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PROMPT_SCAN_LINES: usize = 10;
const DEFAULT_MAX_FILES: usize = 10_000;
const PROMPT_CODE_POINT_CAP: usize = 201;
const EXIT_CODE_LINE_TOO_LARGE: i32 = 3;
const SOURCE_SHA256: &str = match option_env!("QWEN_SESSION_SCAN_SOURCE_SHA256") {
    Some(v) => v,
    None => "unknown",
};

// Platform-specific O_NOFOLLOW | O_NONBLOCK constants (verified against OS headers).
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const OPEN_SAFE_FLAGS: i32 = 0x20000 | 0x800; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const OPEN_SAFE_FLAGS: i32 = 0x8000 | 0x800; // O_NOFOLLOW (0o100000 on arm64) | O_NONBLOCK

#[cfg(all(target_os = "linux", target_arch = "riscv64"))]
const OPEN_SAFE_FLAGS: i32 = 0x20000 | 0x800; // O_NOFOLLOW (asm-generic 0o400000) | O_NONBLOCK

#[cfg(target_os = "macos")]
const OPEN_SAFE_FLAGS: i32 = 0x0100 | 0x0004; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(
    unix,
    not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "riscv64"),
        target_os = "macos"
    ))
))]
const OPEN_SAFE_FLAGS: i32 = 0;

// Platform-specific O_NONBLOCK without O_NOFOLLOW (for ledger reads that follow symlinks
// like fs.createReadStream while refusing to block on FIFOs).
#[cfg(target_os = "linux")]
const OPEN_NONBLOCK_FLAGS: i32 = 0x800;

#[cfg(target_os = "macos")]
const OPEN_NONBLOCK_FLAGS: i32 = 0x0004;

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
const OPEN_NONBLOCK_FLAGS: i32 = 0;

// ---------- Platform file opening & metadata identity ----------

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    size: u64,
    mtime_secs: i64,
    mtime_nanos: i64,
    ctime_secs: i64,
    ctime_nanos: i64,
}

fn system_time_to_ms(t: SystemTime) -> f64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0,
        Err(e) => {
            let d = e.duration();
            -((d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0)
        }
    }
}

#[cfg(unix)]
fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    use std::os::unix::fs::MetadataExt;
    FileStamp {
        size: meta.len(),
        mtime_secs: meta.mtime(),
        mtime_nanos: meta.mtime_nsec(),
        ctime_secs: meta.ctime(),
        ctime_nanos: meta.ctime_nsec(),
    }
}

#[cfg(not(unix))]
fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    let (mtime_secs, mtime_nanos) = match meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()) {
        Some(d) => (d.as_secs() as i64, d.subsec_nanos() as i64),
        None => (0, 0),
    };
    FileStamp {
        size: meta.len(),
        mtime_secs,
        mtime_nanos,
        ctime_secs: 0,
        ctime_nanos: 0,
    }
}

enum SafeOpen {
    Opened(File, fs::Metadata),
    Skip,
    Fallback,
}

fn open_regular_nofollow(path: &Path) -> SafeOpen {
    let lmeta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) => {
            return if e.kind() == io::ErrorKind::NotFound {
                SafeOpen::Skip
            } else {
                SafeOpen::Fallback
            };
        }
    };
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return SafeOpen::Skip;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if OPEN_SAFE_FLAGS != 0 {
            opts.custom_flags(OPEN_SAFE_FLAGS);
        }
    }

    let file = match opts.open(path) {
        Ok(f) => f,
        Err(e) => {
            if e.kind() == io::ErrorKind::NotFound {
                return SafeOpen::Skip;
            }
            #[cfg(unix)]
            if let Some(code) = e.raw_os_error() {
                // ELOOP on Linux (40) or macOS (62)
                if code == 40 || code == 62 {
                    return SafeOpen::Skip;
                }
            }
            return SafeOpen::Fallback;
        }
    };

    let fmeta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return SafeOpen::Fallback,
    };
    if !fmeta.is_file() {
        return SafeOpen::Skip;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if lmeta.dev() != fmeta.dev() || lmeta.ino() != fmeta.ino() {
            return SafeOpen::Skip;
        }
    }

    SafeOpen::Opened(file, fmeta)
}

fn read_exact_at(file: &mut File, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))?;
    } else {
        file.seek(SeekFrom::Start(0))?;
    }
    let mut total = 0usize;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

// ---------- Strict RFC 8259 JSON streaming parser / validator ----------

struct JsonParser<'a> {
    b: &'a [u8],
    i: usize,
    hit_depth_limit: bool,
}

impl<'a> JsonParser<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self {
            b,
            i: 0,
            hit_depth_limit: false,
        }
    }

    #[inline(always)]
    fn skip_ws(&mut self) {
        while self.i < self.b.len() {
            match self.b[self.i] {
                b' ' | b'\t' | b'\r' | b'\n' => self.i += 1,
                _ => break,
            }
        }
    }

    #[inline(always)]
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }

    fn expect_byte(&mut self, expected: u8) -> Result<(), ()> {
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
    fn parse_string(&mut self) -> Result<String, ()> {
        match self.parse_string_inner(false)? {
            SearchTextValue::Clean(s) => Ok(s),
            SearchTextValue::Segments(_) => Err(()),
        }
    }

    /// Parses a JSON string for search text matching, splitting at lone UTF-16
    /// surrogates into clean UTF-8 segments. Because Rust search only runs for
    /// surrogate-free queries, no match can ever span across a lone surrogate.
    fn parse_search_text_value(&mut self) -> Result<SearchTextValue, ()> {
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
    fn skip_string(&mut self) -> Result<(), ()> {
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

    fn skip_number(&mut self) -> Result<(), ()> {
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
    fn skip_value(&mut self, depth: usize) -> Result<(), ()> {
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

    fn parse_number_f64(&mut self) -> Result<f64, ()> {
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

    fn parse_bool(&mut self) -> Result<bool, ()> {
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
    fn parse_str_cow(&mut self) -> Result<Cow<'a, str>, ()> {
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

    /// Parses a JSON object key as a borrowed slice when it contains no escapes,
    /// otherwise falls back to allocating.
    fn parse_key(&mut self) -> Result<String, ()> {
        self.parse_string()
    }

    fn ensure_eof(&mut self) -> Result<(), ()> {
        self.skip_ws();
        if self.i == self.b.len() {
            Ok(())
        } else {
            Err(())
        }
    }
}

// ---------- Transcript record parsing ----------

#[derive(Default)]
struct SystemPayloadFields {
    parent_session_id: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    engine: Option<String>,
    has_display_text: bool,
    display_text: Option<String>,
    has_input_annotations: bool,
}

#[derive(Default)]
struct ParsedRecord {
    session_id: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    git_branch: Option<String>,
    has_non_string_git_branch: bool,
    rec_type: Option<String>,
    has_subtype: bool,
    subtype: Option<String>,
    system_payload: SystemPayloadFields,
    first_part_text: Option<String>,
    part_text_non_string: bool,
}

fn parse_system_payload(p: &mut JsonParser<'_>) -> Result<SystemPayloadFields, ()> {
    let mut out = SystemPayloadFields::default();
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok(out);
    }
    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(out);
    }
    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "parentSessionId" => {
                if p.peek() == Some(b'"') {
                    out.parent_session_id = Some(p.parse_string()?);
                } else {
                    out.parent_session_id = None;
                    p.skip_value(2)?;
                }
            }
            "sourceType" => {
                if p.peek() == Some(b'"') {
                    out.source_type = Some(p.parse_string()?);
                } else {
                    out.source_type = None;
                    p.skip_value(2)?;
                }
            }
            "sourceId" => {
                if p.peek() == Some(b'"') {
                    out.source_id = Some(p.parse_string()?);
                } else {
                    out.source_id = None;
                    p.skip_value(2)?;
                }
            }
            "engine" => {
                if p.peek() == Some(b'"') {
                    out.engine = Some(p.parse_string()?);
                } else {
                    out.engine = None;
                    p.skip_value(2)?;
                }
            }
            "displayText" => {
                out.has_display_text = true;
                if p.peek() == Some(b'"') {
                    out.display_text = Some(p.parse_string()?);
                } else {
                    out.display_text = None;
                    p.skip_value(2)?;
                }
            }
            "inputAnnotations" => {
                let start = p.i;
                p.skip_value(2)?;
                let annotations = &p.b[start..p.i];
                out.has_input_annotations = annotations.starts_with(b"[")
                    && annotations[1..annotations.len() - 1]
                        .iter()
                        .any(|byte| !byte.is_ascii_whitespace());
            }
            _ => p.skip_value(2)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok(out);
            }
            _ => return Err(()),
        }
    }
}

/// Parses `message.parts` matching `SessionService.extractPromptText`:
/// finds the FIRST part object containing a `"text"` key.
fn parse_message_first_text(p: &mut JsonParser<'_>) -> Result<(Option<String>, bool), ()> {
    let mut first_text: Option<String> = None;
    let mut found_text_key = false;
    let mut non_string = false;

    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((None, false));
    }
    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((None, false));
    }
    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        if key == "parts" && p.peek() == Some(b'[') {
            p.i += 1;
            p.skip_ws();
            if p.peek() == Some(b']') {
                p.i += 1;
            } else {
                loop {
                    p.skip_ws();
                    if !found_text_key && p.peek() == Some(b'{') {
                        p.i += 1;
                        p.skip_ws();
                        if p.peek() == Some(b'}') {
                            p.i += 1;
                        } else {
                            loop {
                                let pk = p.parse_key()?;
                                p.expect_byte(b':')?;
                                p.skip_ws();
                                if pk == "text" {
                                    found_text_key = true;
                                    if p.peek() == Some(b'"') {
                                        first_text = Some(p.parse_string()?);
                                    } else {
                                        non_string = true;
                                        p.skip_value(4)?;
                                    }
                                } else {
                                    p.skip_value(4)?;
                                }
                                p.skip_ws();
                                match p.peek() {
                                    Some(b',') => p.i += 1,
                                    Some(b'}') => {
                                        p.i += 1;
                                        break;
                                    }
                                    _ => return Err(()),
                                }
                            }
                        }
                    } else {
                        p.skip_value(3)?;
                    }
                    p.skip_ws();
                    match p.peek() {
                        Some(b',') => p.i += 1,
                        Some(b']') => {
                            p.i += 1;
                            break;
                        }
                        _ => return Err(()),
                    }
                }
            }
        } else {
            p.skip_value(2)?;
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok((first_text, non_string));
            }
            _ => return Err(()),
        }
    }
}

fn parse_record_line(line: &[u8]) -> Result<ParsedRecord, ()> {
    let mut p = JsonParser::new(line);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        return Err(());
    }
    p.i += 1;
    let mut rec = ParsedRecord::default();
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        p.ensure_eof()?;
        return Ok(rec);
    }
    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "sessionId" => {
                if p.peek() == Some(b'"') {
                    rec.session_id = Some(p.parse_string()?);
                } else {
                    rec.session_id = None;
                    p.skip_value(1)?;
                }
            }
            "cwd" => {
                if p.peek() == Some(b'"') {
                    rec.cwd = Some(p.parse_string()?);
                } else {
                    rec.cwd = None;
                    p.skip_value(1)?;
                }
            }
            "timestamp" => {
                if p.peek() == Some(b'"') {
                    rec.timestamp = Some(p.parse_string()?);
                } else {
                    rec.timestamp = None;
                    p.skip_value(1)?;
                }
            }
            "gitBranch" => {
                if p.peek() == Some(b'"') {
                    rec.git_branch = Some(p.parse_string()?);
                    rec.has_non_string_git_branch = false;
                } else {
                    rec.git_branch = None;
                    rec.has_non_string_git_branch = true;
                    p.skip_value(1)?;
                }
            }
            "type" => {
                if p.peek() == Some(b'"') {
                    rec.rec_type = Some(p.parse_string()?);
                } else {
                    rec.rec_type = None;
                    p.skip_value(1)?;
                }
            }
            "subtype" => {
                rec.has_subtype = true;
                if p.peek() == Some(b'"') {
                    rec.subtype = Some(p.parse_string()?);
                } else {
                    rec.subtype = None;
                    p.skip_value(1)?;
                }
            }
            "systemPayload" => {
                rec.system_payload = parse_system_payload(&mut p)?;
            }
            "message" => {
                let (txt, non_str) = parse_message_first_text(&mut p)?;
                rec.first_part_text = txt;
                rec.part_text_non_string = non_str;
            }
            _ => p.skip_value(1)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return Err(()),
        }
    }
    p.ensure_eof()?;
    Ok(rec)
}

fn is_managed_first_record(rec: &ParsedRecord) -> bool {
    if rec.subtype.as_deref() == Some("managed_session_header_v1") {
        return true;
    }
    rec.rec_type.as_deref() == Some("system")
        && rec.subtype.as_deref() == Some("session_execution_engine")
        && rec.system_payload.engine.as_deref() == Some("managed")
}

// ---------- Tail custom_title & session_source extraction ----------

fn find_substring(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Scans a single JSONL line (matching `extractLastJsonStringFields` on a line
/// containing `"subtype":"custom_title"`) for `"customTitle"` and `"titleSource"`.
fn extract_title_fields_from_line(line: &[u8]) -> Result<Option<(String, Option<String>)>, ()> {
    let mut custom_title: Option<String> = None;
    let mut title_source: Option<String> = None;

    // Walk every JSON string literal in the line looking for `"customTitle": "..."`
    // and `"titleSource": "..."`, matching `findNextJsonStringField` in sessionStorageUtils.ts.
    let mut i = 0usize;
    while i < line.len() {
        if line[i] != b'"' {
            i += 1;
            continue;
        }
        let mut p = JsonParser {
            b: line,
            i,
            hit_depth_limit: false,
        };
        let Ok(token) = p.parse_string() else {
            i += 1;
            continue;
        };
        i = p.i;
        if token != "customTitle" && token != "titleSource" {
            continue;
        }
        p.skip_ws();
        if p.peek() != Some(b':') {
            continue;
        }
        p.i += 1;
        p.skip_ws();
        if p.peek() != Some(b'"') {
            continue;
        }
        match p.parse_string() {
            Ok(val) => {
                if token == "customTitle" {
                    custom_title = Some(val);
                } else if title_source.is_none() {
                    title_source = Some(val);
                }
                i = p.i;
            }
            Err(()) => return Err(()),
        }
    }

    Ok(custom_title.map(|t| (t, title_source)))
}

fn extract_last_custom_title_from_window(
    buf: &[u8],
) -> Result<Option<(String, Option<String>)>, ()> {
    let marker = b"\"subtype\":\"custom_title\"";
    for line in buf.rsplit(|&c| c == b'\n') {
        if !find_substring(line, marker) {
            continue;
        }
        if let Some(pair) = extract_title_fields_from_line(line)? {
            return Ok(Some(pair));
        }
    }
    Ok(None)
}

fn extract_session_source_from_tail(
    tail: &[u8],
    first_segment_is_partial: bool,
) -> (Option<String>, Option<String>) {
    let lines: Vec<&[u8]> = tail.split(|&c| c == b'\n').collect();
    let start = if first_segment_is_partial { 1 } else { 0 };
    for line in lines[start..].iter().rev() {
        let trimmed = trim_ascii(line);
        if trimmed.is_empty() {
            continue;
        }
        if !find_substring(trimmed, b"session_source") {
            continue;
        }
        let Ok(rec) = parse_record_line(trimmed) else {
            continue;
        };
        if rec.rec_type.as_deref() != Some("system")
            || rec.subtype.as_deref() != Some("session_source")
        {
            continue;
        }
        if let Some(st) = rec.system_payload.source_type {
            return (Some(st), rec.system_payload.source_id);
        }
    }
    (None, None)
}

// ---------- Title sidecar parsing ----------

struct TitleSidecar {
    display_name: String,
    source: String,
}

fn read_title_sidecar(path: &Path) -> Option<TitleSidecar> {
    let mut file = match open_regular_nofollow(path) {
        SafeOpen::Opened(f, _) => f,
        SafeOpen::Skip | SafeOpen::Fallback => return None,
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    let mut p = JsonParser::new(&bytes);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        return None;
    }
    p.i += 1;
    let mut version_ok = false;
    let mut display_name: Option<String> = None;
    let mut source: Option<String> = None;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        return None;
    }
    loop {
        let key = p.parse_key().ok()?;
        p.expect_byte(b':').ok()?;
        p.skip_ws();
        match key.as_str() {
            "version" => {
                let start = p.i;
                p.skip_value(1).ok()?;
                version_ok = trim_ascii(&bytes[start..p.i]) == b"1";
            }
            "displayName" => {
                if p.peek() == Some(b'"') {
                    display_name = Some(p.parse_string().ok()?);
                } else {
                    display_name = None;
                    p.skip_value(1).ok()?;
                }
            }
            "source" => {
                if p.peek() == Some(b'"') {
                    source = Some(p.parse_string().ok()?);
                } else {
                    source = None;
                    p.skip_value(1).ok()?;
                }
            }
            _ => p.skip_value(1).ok()?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return None,
        }
    }
    p.ensure_eof().ok()?;
    if !version_ok {
        return None;
    }
    let trimmed = display_name?.trim().to_string();
    if trimmed.is_empty() || trimmed.chars().count() > 256 {
        return None;
    }
    let src = source?;
    if src != "manual" && src != "auto" && src != "prompt" {
        return None;
    }
    Some(TitleSidecar {
        display_name: trimmed,
        source: src,
    })
}

// ---------- Helpers ----------

#[inline(always)]
fn trim_ascii(mut b: &[u8]) -> &[u8] {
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

fn is_session_file_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return false;
    };
    let len = stem.len();
    (32..=36).contains(&len) && stem.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn cap_prompt_code_points(s: &str, max_cp: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_cp {
            break;
        }
        out.push(ch);
    }
    out
}

fn write_json_str<W: Write>(w: &mut W, s: &str) -> io::Result<()> {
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

fn write_opt_json_str<W: Write>(w: &mut W, s: Option<&str>) -> io::Result<()> {
    match s {
        Some(v) => write_json_str(w, v),
        None => w.write_all(b"null"),
    }
}

// ---------- Subcommand: scan-catalog ----------

struct CatalogEntry {
    name: String,
    mtime_ms: f64,
    status: &'static str, // "ok" | "skip" | "fallback"
    session_id: Option<String>,
    cwd: Option<String>,
    start_time: Option<String>,
    git_branch: Option<String>,
    prompt_text: Option<String>,
    parent_session_id: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    custom_title: Option<String>,
    title_source: Option<String>,
    sidecar_display_name: Option<String>,
    sidecar_source: Option<String>,
}

impl CatalogEntry {
    fn status_only(name: String, mtime_ms: f64, status: &'static str) -> Self {
        Self {
            name,
            mtime_ms,
            status,
            session_id: None,
            cwd: None,
            start_time: None,
            git_branch: None,
            prompt_text: None,
            parent_session_id: None,
            source_type: None,
            source_id: None,
            custom_title: None,
            title_source: None,
            sidecar_display_name: None,
            sidecar_source: None,
        }
    }
}

fn extract_first_prompt(records: &[ParsedRecord]) -> Result<Option<String>, ()> {
    for rec in records {
        if rec.rec_type.as_deref() != Some("user") || rec.has_subtype {
            continue;
        }
        if rec.system_payload.has_display_text {
            if let Some(ref dt) = rec.system_payload.display_text {
                if !dt.is_empty() {
                    // The TypeScript catalog reader projects annotated prompt labels.
                    if rec.system_payload.has_input_annotations {
                        return Err(());
                    }
                    return Ok(Some(cap_prompt_code_points(dt, PROMPT_CODE_POINT_CAP)));
                }
            }
            continue;
        }
        if rec.part_text_non_string {
            return Err(());
        }
        if let Some(ref txt) = rec.first_part_text {
            if !txt.is_empty() {
                return Ok(Some(cap_prompt_code_points(txt, PROMPT_CODE_POINT_CAP)));
            }
        }
    }
    Ok(None)
}

struct HeadMetadata {
    prompt_text: Option<String>,
    parent_session_id: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    saw_session_source: bool,
}

fn parse_catalog_lines(slice: &[u8], records: &mut Vec<ParsedRecord>) -> Result<(), ()> {
    for line in slice.split(|&c| c == b'\n' || c == b'\r') {
        let trimmed = trim_ascii(line);
        if trimmed.is_empty() {
            continue;
        }
        let rec = parse_record_line(trimmed)?;
        if records.is_empty() && is_managed_first_record(&rec) {
            return Err(());
        }
        records.push(rec);
        if records.len() >= MAX_PROMPT_SCAN_LINES {
            break;
        }
    }
    Ok(())
}

fn extract_head_metadata(records: &[ParsedRecord]) -> Result<HeadMetadata, ()> {
    let prompt_text = extract_first_prompt(records)?;
    let mut parent_session_id: Option<String> = None;
    let mut raw_source_type: Option<String> = None;
    let mut source_id: Option<String> = None;
    let mut saw_session_source = false;

    for rec in records {
        if rec.rec_type.as_deref() == Some("system")
            && rec.subtype.as_deref() == Some("parent_session")
            && parent_session_id.is_none()
        {
            if let Some(ref pid) = rec.system_payload.parent_session_id {
                parent_session_id = Some(pid.clone());
            }
        }
        if rec.rec_type.as_deref() == Some("system")
            && rec.subtype.as_deref() == Some("session_source")
        {
            saw_session_source = true;
            if raw_source_type.is_none() {
                if let Some(ref st) = rec.system_payload.source_type {
                    raw_source_type = Some(st.clone());
                    source_id = rec.system_payload.source_id.clone();
                }
            }
        }
    }

    Ok(HeadMetadata {
        prompt_text,
        parent_session_id,
        source_type: raw_source_type.filter(|s| !s.is_empty()),
        source_id,
        saw_session_source,
    })
}

fn scan_one_catalog_entry(
    chats_dir: &Path,
    name: String,
    mtime_ms: f64,
    title_sidecars: &HashSet<String>,
    buf: &mut Vec<u8>,
) -> CatalogEntry {
    let file_path = chats_dir.join(&name);
    let (mut file, initial_meta) = match open_regular_nofollow(&file_path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => return CatalogEntry::status_only(name, mtime_ms, "skip"),
        SafeOpen::Fallback => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
    };

    let size = initial_meta.len() as usize;
    if size == 0 {
        return CatalogEntry::status_only(name, mtime_ms, "skip");
    }
    let initial_stamp = file_stamp(&initial_meta);

    let fits = size <= LITE_READ_BUF_SIZE * 2;
    let head_len = if fits { size } else { LITE_READ_BUF_SIZE };
    buf.resize(head_len, 0);
    match read_exact_at(&mut file, 0, &mut buf[..head_len]) {
        Ok(n) if n == head_len => {}
        _ => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
    }

    let head_complete = size <= LITE_READ_BUF_SIZE;
    let head_window_len = head_len.min(LITE_READ_BUF_SIZE);
    let head_records_end = if head_complete {
        head_window_len
    } else {
        buf[..head_window_len]
            .iter()
            .rposition(|&c| c == b'\n' || c == b'\r')
            .map(|p| p + 1)
            .unwrap_or(0)
    };

    let mut records: Vec<ParsedRecord> = Vec::with_capacity(MAX_PROMPT_SCAN_LINES);
    if parse_catalog_lines(&buf[..head_records_end], &mut records).is_err() {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    }

    if records.is_empty() {
        return if head_complete {
            CatalogEntry::status_only(name, mtime_ms, "skip")
        } else {
            CatalogEntry::status_only(name, mtime_ms, "fallback")
        };
    }

    let (Some(session_id), Some(cwd), Some(start_time)) = (
        records[0].session_id.clone(),
        records[0].cwd.clone(),
        records[0].timestamp.clone(),
    ) else {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    };
    if records[0].has_non_string_git_branch {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    }
    let git_branch = records[0].git_branch.clone();

    let Ok(mut head_meta) = extract_head_metadata(&records) else {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    };

    // Prepare head-title slice strictly from the initial 64 KiB window (matching
    // readSessionTitleInfoFromFileSync) before possibly overwriting `buf` with
    // extended head continuation chunks or tail reads.
    let head_title_end = buf[..head_window_len]
        .iter()
        .rposition(|&c| c == b'\n')
        .map(|p| p + 1)
        .unwrap_or(0);
    let head_title_fallback = if !fits {
        match extract_last_custom_title_from_window(&buf[..head_title_end]) {
            Ok(pair) => pair,
            Err(()) => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
        }
    } else {
        None
    };

    // Bounded head continuation: when line 0 completed inside the initial 64 KiB
    // window, fewer than MAX_PROMPT_SCAN_LINES lines were read, and early-complete
    // metadata (prompt + non-empty session_source) is not yet resolved, continue
    // scanning forward up to MAX_CATALOG_HEAD_BYTES until MAX_PROMPT_SCAN_LINES
    // or EOF so large early snapshots (e.g. attribution_snapshot /
    // memory_catalog_snapshot) stay on the fast path without missing any later
    // post-snapshot metadata (including parent_session written after
    // session_source in a subsequent 64 KiB chunk).
    if !head_complete
        && records.len() < MAX_PROMPT_SCAN_LINES
        && (head_meta.prompt_text.is_none() || head_meta.source_type.is_none())
    {
        if fits {
            if parse_catalog_lines(&buf[head_records_end..size], &mut records).is_err() {
                return CatalogEntry::status_only(name, mtime_ms, "fallback");
            }
        } else {
            let max_head_end = size.min(MAX_CATALOG_HEAD_BYTES);
            let mut pending_len = head_len - head_records_end;
            if pending_len > 0 {
                buf.copy_within(head_records_end..head_len, 0);
            }
            let mut next_offset = head_len;
            while records.len() < MAX_PROMPT_SCAN_LINES && next_offset < max_head_end {
                let step = (max_head_end - next_offset).min(LITE_READ_BUF_SIZE);
                buf.resize(pending_len + step, 0);
                match read_exact_at(
                    &mut file,
                    next_offset as u64,
                    &mut buf[pending_len..pending_len + step],
                ) {
                    Ok(n) if n == step => {}
                    _ => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
                }
                next_offset += step;
                let total_len = pending_len + step;
                let reached_eof = next_offset == size;
                let complete_end = if reached_eof {
                    total_len
                } else {
                    buf[pending_len..total_len]
                        .iter()
                        .rposition(|&c| c == b'\n' || c == b'\r')
                        .map(|p| pending_len + p + 1)
                        .unwrap_or(0)
                };
                if complete_end > 0 {
                    if parse_catalog_lines(&buf[..complete_end], &mut records).is_err() {
                        return CatalogEntry::status_only(name, mtime_ms, "fallback");
                    }
                    let rem = total_len - complete_end;
                    if rem > 0 {
                        buf.copy_within(complete_end..total_len, 0);
                    }
                    pending_len = rem;
                    if records.len() >= MAX_PROMPT_SCAN_LINES || reached_eof {
                        break;
                    }
                } else {
                    pending_len = total_len;
                }
            }
            if next_offset != size && records.len() < MAX_PROMPT_SCAN_LINES {
                return CatalogEntry::status_only(name, mtime_ms, "fallback");
            }
        }
        let Ok(updated) = extract_head_metadata(&records) else {
            return CatalogEntry::status_only(name, mtime_ms, "fallback");
        };
        head_meta = updated;
    }

    let HeadMetadata {
        prompt_text,
        parent_session_id,
        mut source_type,
        mut source_id,
        saw_session_source,
    } = head_meta;

    let (tail_start_in_buf, tail_end_in_buf, first_seg_partial) = if fits {
        let off = size.saturating_sub(LITE_READ_BUF_SIZE);
        let partial = off > 0 && buf[off - 1] != b'\n';
        (off, size, partial)
    } else {
        let tail_offset = size.saturating_sub(LITE_READ_BUF_SIZE);
        let read_len = LITE_READ_BUF_SIZE + 1;
        buf.resize(read_len, 0);
        match read_exact_at(&mut file, (tail_offset - 1) as u64, &mut buf[..read_len]) {
            Ok(n) if n == read_len => (1, read_len, buf[0] != b'\n'),
            _ => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
        }
    };

    // TOCTOU re-stat check matching readCatalogTranscript.
    let current_meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
    };
    if file_stamp(&current_meta) != initial_stamp {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    }

    let tail_slice = &buf[tail_start_in_buf..tail_end_in_buf];
    if source_type.is_none()
        && (!head_complete || records.len() == MAX_PROMPT_SCAN_LINES || saw_session_source)
    {
        let (tail_st, tail_sid) = extract_session_source_from_tail(tail_slice, first_seg_partial);
        if let Some(st) = tail_st {
            if !st.is_empty() {
                source_type = Some(st);
            }
            if tail_sid.is_some() {
                source_id = tail_sid;
            }
        }
    }

    let mut title_pair = match extract_last_custom_title_from_window(tail_slice) {
        Ok(pair) => pair,
        Err(()) => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
    };
    if title_pair.is_none() && !head_complete {
        if fits {
            title_pair = match extract_last_custom_title_from_window(&buf[..head_title_end]) {
                Ok(pair) => pair,
                Err(()) => return CatalogEntry::status_only(name, mtime_ms, "fallback"),
            };
        } else {
            title_pair = head_title_fallback;
        }
    }

    let (custom_title, title_source) = match title_pair {
        Some((t, src)) if !t.is_empty() => {
            let valid_src = src.filter(|s| s == "manual" || s == "auto");
            (Some(t), valid_src)
        }
        _ => (None, None),
    };

    // Only read `<sessionId>.title.json` when prompt or customTitle is missing AND
    // the file exists in our directory listing (avoids ENOENT syscalls).
    let (sidecar_display_name, sidecar_source) =
        if (prompt_text.is_none() || custom_title.is_none())
            && !session_id.contains('/')
            && !session_id.contains('\\')
            && !session_id.contains("..")
        {
            let sidecar_name = format!("{}.title.json", session_id);
            if title_sidecars.contains(&sidecar_name) {
                match read_title_sidecar(&chats_dir.join(&sidecar_name)) {
                    Some(sc) => (Some(sc.display_name), Some(sc.source)),
                    None => (None, None),
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

    CatalogEntry {
        name,
        mtime_ms,
        status: "ok",
        session_id: Some(session_id),
        cwd: Some(cwd),
        start_time: Some(start_time),
        git_branch,
        prompt_text,
        parent_session_id: parent_session_id.filter(|s| !s.is_empty()),
        source_type,
        source_id,
        custom_title,
        title_source,
        sidecar_display_name,
        sidecar_source,
    }
}

fn cmd_scan_catalog(
    dir: &str,
    threads: usize,
    max_files: usize,
    cursor_mtime: Option<f64>,
    has_cursor_name: bool,
) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let mut title_sidecars: HashSet<String> = HashSet::new();
    let mut candidates: Vec<(String, f64)> = Vec::new();

    let read_dir = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            println!("{{\"version\":1,\"truncated\":false,\"entries\":[]}}");
            return Ok(());
        }
        Err(e) => return Err(e),
    };

    for entry in read_dir {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.ends_with(".title.json") {
            title_sidecars.insert(name);
            continue;
        }
        if !is_session_file_name(&name) {
            continue;
        }
        let path = chats_dir.join(&name);
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        candidates.push((name, system_time_to_ms(modified)));
    }

    candidates.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    if let Some(cm) = cursor_mtime {
        // When a composite cursor (with filename tie-breaker) is in use, retain
        // the entire equal-mtime boundary group so TypeScript applies the exact
        // `localeCompare` tie-break without locale divergence.
        candidates.retain(|(_name, mtime)| {
            if has_cursor_name {
                *mtime <= cm
            } else {
                *mtime < cm
            }
        });
    }

    let truncated = candidates.len() > max_files;
    if truncated {
        candidates.truncate(max_files);
    }

    let total = candidates.len();
    let worker_count = threads.max(1).min(total.max(1));
    let chunk_size = (total + worker_count - 1) / worker_count;

    let mut entries: Vec<CatalogEntry> = Vec::with_capacity(total);
    thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for chunk in candidates.chunks(chunk_size.max(1)) {
            let dir_ref = &chats_dir;
            let sidecars_ref = &title_sidecars;
            handles.push(s.spawn(move || {
                let mut local = Vec::with_capacity(chunk.len());
                let mut buf = Vec::with_capacity(LITE_READ_BUF_SIZE * 2);
                for (name, mtime_ms) in chunk {
                    local.push(scan_one_catalog_entry(
                        dir_ref,
                        name.clone(),
                        *mtime_ms,
                        sidecars_ref,
                        &mut buf,
                    ));
                }
                local
            }));
        }
        for h in handles {
            if let Ok(local) = h.join() {
                entries.extend(local);
            }
        }
    });

    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());
    write!(
        out,
        "{{\"version\":1,\"truncated\":{},\"entries\":[",
        truncated
    )?;
    for (idx, e) in entries.iter().enumerate() {
        if idx > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"{\"name\":")?;
        write_json_str(&mut out, &e.name)?;
        write!(out, ",\"mtimeMs\":{},\"status\":\"{}\"", e.mtime_ms, e.status)?;
        if e.status == "ok" {
            out.write_all(b",\"sessionId\":")?;
            write_opt_json_str(&mut out, e.session_id.as_deref())?;
            out.write_all(b",\"cwd\":")?;
            write_opt_json_str(&mut out, e.cwd.as_deref())?;
            out.write_all(b",\"startTime\":")?;
            write_opt_json_str(&mut out, e.start_time.as_deref())?;
            if let Some(ref gb) = e.git_branch {
                out.write_all(b",\"gitBranch\":")?;
                write_json_str(&mut out, gb)?;
            }
            if let Some(ref pt) = e.prompt_text {
                out.write_all(b",\"promptText\":")?;
                write_json_str(&mut out, pt)?;
            }
            if let Some(ref pid) = e.parent_session_id {
                out.write_all(b",\"parentSessionId\":")?;
                write_json_str(&mut out, pid)?;
            }
            if let Some(ref st) = e.source_type {
                out.write_all(b",\"sourceType\":")?;
                write_json_str(&mut out, st)?;
            }
            if let Some(ref sid) = e.source_id {
                out.write_all(b",\"sourceId\":")?;
                write_json_str(&mut out, sid)?;
            }
            if let Some(ref ct) = e.custom_title {
                out.write_all(b",\"customTitle\":")?;
                write_json_str(&mut out, ct)?;
            }
            if let Some(ref ts) = e.title_source {
                out.write_all(b",\"titleSource\":")?;
                write_json_str(&mut out, ts)?;
            }
            if let (Some(ref dn), Some(ref sc)) = (&e.sidecar_display_name, &e.sidecar_source) {
                out.write_all(b",\"titleSidecar\":{\"displayName\":")?;
                write_json_str(&mut out, dn)?;
                out.write_all(b",\"source\":")?;
                write_json_str(&mut out, sc)?;
                out.write_all(b"}")?;
            }
        }
        out.write_all(b"}")?;
    }
    out.write_all(b"]}\n")?;
    out.flush()
}

// ---------- Subcommand: scan-project-ids ----------

struct ProjectIdEntry {
    name: String,
    status: &'static str, // "ok" | "skip" | "fallback"
    session_id: Option<String>,
    cwd: Option<String>,
}

fn scan_one_project_id(chats_dir: &Path, name: String, buf: &mut Vec<u8>) -> ProjectIdEntry {
    let file_path = chats_dir.join(&name);
    let (mut file, meta) = match open_regular_nofollow(&file_path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => {
            return ProjectIdEntry {
                name,
                status: "skip",
                session_id: None,
                cwd: None,
            };
        }
        SafeOpen::Fallback => {
            return ProjectIdEntry {
                name,
                status: "fallback",
                session_id: None,
                cwd: None,
            };
        }
    };

    let size = meta.len() as usize;
    if size == 0 {
        return ProjectIdEntry {
            name,
            status: "skip",
            session_id: None,
            cwd: None,
        };
    }

    let read_len = size.min(LITE_READ_BUF_SIZE);
    buf.resize(read_len, 0);
    let Ok(n) = read_exact_at(&mut file, 0, &mut buf[..read_len]) else {
        return ProjectIdEntry {
            name,
            status: "fallback",
            session_id: None,
            cwd: None,
        };
    };

    let complete = size <= LITE_READ_BUF_SIZE;
    let slice = &buf[..n];
    // Find first non-empty line.
    let mut pos = 0usize;
    while pos < slice.len() {
        let rel_end = slice[pos..]
            .iter()
            .position(|&c| c == b'\n' || c == b'\r');
        let (line_end, next_pos) = match rel_end {
            Some(rel) => (pos + rel, pos + rel + 1),
            None => {
                if !complete {
                    return ProjectIdEntry {
                        name,
                        status: "fallback",
                        session_id: None,
                        cwd: None,
                    };
                }
                (slice.len(), slice.len())
            }
        };
        let trimmed = trim_ascii(&slice[pos..line_end]);
        pos = next_pos;
        if trimmed.is_empty() {
            continue;
        }
        return match parse_record_line(trimmed) {
            Ok(rec) => match (rec.session_id, rec.cwd) {
                (Some(sid), Some(cwd)) => ProjectIdEntry {
                    name,
                    status: "ok",
                    session_id: Some(sid),
                    cwd: Some(cwd),
                },
                _ => ProjectIdEntry {
                    name,
                    status: "fallback",
                    session_id: None,
                    cwd: None,
                },
            },
            Err(()) => ProjectIdEntry {
                name,
                status: "fallback",
                session_id: None,
                cwd: None,
            },
        };
    }

    ProjectIdEntry {
        name,
        status: if complete { "skip" } else { "fallback" },
        session_id: None,
        cwd: None,
    }
}

fn cmd_scan_project_ids(dir: &str, threads: usize, max_files: usize) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let read_dir = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            println!("{{\"version\":1,\"entries\":[]}}");
            return Ok(());
        }
        Err(e) => return Err(e),
    };

    let mut names: Vec<String> = Vec::new();
    for entry in read_dir {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if is_session_file_name(&name) {
            names.push(name);
        }
    }
    names.sort();
    if names.len() > max_files {
        names.truncate(max_files);
    }

    let total = names.len();
    let worker_count = threads.max(1).min(total.max(1));
    let chunk_size = (total + worker_count - 1) / worker_count;

    let mut entries: Vec<ProjectIdEntry> = Vec::with_capacity(total);
    thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for chunk in names.chunks(chunk_size.max(1)) {
            let dir_ref = &chats_dir;
            handles.push(s.spawn(move || {
                let mut local = Vec::with_capacity(chunk.len());
                let mut buf = Vec::with_capacity(LITE_READ_BUF_SIZE);
                for name in chunk {
                    local.push(scan_one_project_id(dir_ref, name.clone(), &mut buf));
                }
                local
            }));
        }
        for h in handles {
            if let Ok(local) = h.join() {
                entries.extend(local);
            }
        }
    });

    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(128 * 1024, stdout.lock());
    out.write_all(b"{\"version\":1,\"entries\":[")?;
    for (idx, e) in entries.iter().enumerate() {
        if idx > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"{\"name\":")?;
        write_json_str(&mut out, &e.name)?;
        write!(out, ",\"status\":\"{}\"", e.status)?;
        if e.status == "ok" {
            out.write_all(b",\"sessionId\":")?;
            write_opt_json_str(&mut out, e.session_id.as_deref())?;
            out.write_all(b",\"cwd\":")?;
            write_opt_json_str(&mut out, e.cwd.as_deref())?;
        }
        out.write_all(b"}")?;
    }
    out.write_all(b"]}\n")?;
    out.flush()
}

// ---------- Multi-threaded JSONL transcript pruner (`prune-transcript`) ----------
//
// Strictly validates JSON syntax of skipped subtrees so malformed records inside
// pruned fields are never hidden from TypeScript's `SessionExecutionEngineAccumulator`.
// Any malformed line, multi-JSON line, duplicate/escaped key, or unrecognized
// structure is emitted verbatim.

enum PruneError {
    Io(io::Error),
    LineTooLarge(usize),
}

impl From<io::Error> for PruneError {
    fn from(e: io::Error) -> Self {
        PruneError::Io(e)
    }
}

#[inline(always)]
fn p_skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

// Strict RFC 8259 JSON string scanner with 8-byte SWAR acceleration.
// Returns `(end_index_after_closing_quote, has_escape)`.
#[inline]
fn p_scan_str_strict(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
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

fn p_scan_number_strict(b: &[u8], mut i: usize) -> Option<usize> {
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
fn p_skip_val_strict_with_stack(b: &[u8], start: usize, stack: &mut Vec<bool>) -> Option<usize> {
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

fn p_skip_val_strict(b: &[u8], start: usize) -> Option<usize> {
    let mut stack: Vec<bool> = Vec::new();
    p_skip_val_strict_with_stack(b, start, &mut stack)
}

// Parses a JSON object's direct members strictly, rejecting duplicate or escaped keys.
fn p_parse_object_members_with_stack<'a>(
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

fn p_parse_object_members<'a>(
    obj: &'a [u8],
    members: &mut Vec<(&'a [u8], &'a [u8])>,
) -> Option<()> {
    let mut stack: Vec<bool> = Vec::new();
    p_parse_object_members_with_stack(obj, members, &mut stack)
}

fn p_emit_kv(out: &mut Vec<u8>, first: &mut bool, key: &[u8], val: &[u8]) {
    if !*first {
        out.push(b',');
    }
    *first = false;
    out.push(b'"');
    out.extend_from_slice(key);
    out.extend_from_slice(b"\":");
    out.extend_from_slice(val);
}

fn p_prune_ui_telemetry(sp: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut sp_members = Vec::new();
    p_parse_object_members(sp, &mut sp_members)?;
    let ui_ev = sp_members
        .iter()
        .find(|(k, _)| *k == b"uiEvent")
        .map(|(_, v)| *v)?;
    if ui_ev.first() != Some(&b'{') {
        return None;
    }
    let mut ev_members = Vec::new();
    p_parse_object_members(ui_ev, &mut ev_members)?;
    let ev_name = ev_members
        .iter()
        .find(|(k, _)| *k == b"event.name")
        .map(|(_, v)| *v);
    if let Some(en) = ev_name {
        if en == b"\"hook_lifecycle\"" || en.contains(&b'\\') {
            return None; // Keep full hook_lifecycle or escaped event.name payload verbatim.
        }
    }
    if let Some((_, kind_v)) = ev_members.iter().find(|(k, _)| *k == b"kind") {
        if *kind_v == b"\"hook\"" || kind_v.contains(&b'\\') {
            return None; // parseHookLifecycle matches kind === "hook" even without event.name.
        }
    }
    let prompt_id = ev_members
        .iter()
        .find(|(k, _)| *k == b"prompt_id")
        .map(|(_, v)| *v);
    out.extend_from_slice(b"{\"uiEvent\":{");
    let mut first = true;
    if let Some(en) = ev_name {
        p_emit_kv(out, &mut first, b"event.name", en);
    }
    if let Some(pid) = prompt_id {
        p_emit_kv(out, &mut first, b"prompt_id", pid);
    }
    out.extend_from_slice(b"}}");
    Some(())
}

fn p_prune_file_history(sp: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut sp_members = Vec::new();
    p_parse_object_members(sp, &mut sp_members)?;
    let snaps = sp_members
        .iter()
        .find(|(k, _)| *k == b"snapshots")
        .map(|(_, v)| *v);
    let Some(arr) = snaps else {
        out.extend_from_slice(b"{}");
        return Some(());
    };
    if arr.first() != Some(&b'[') {
        out.extend_from_slice(b"{}");
        return Some(());
    }
    let start_out = out.len();
    out.extend_from_slice(b"{\"snapshots\":[");
    let mut i = p_skip_ws(arr, 1);
    if i >= arr.len() {
        out.truncate(start_out);
        return None;
    }
    let mut first = true;
    let mut elem_members = Vec::new();
    if arr[i] != b']' {
        loop {
            let ve = match p_skip_val_strict(arr, i) {
                Some(e) => e,
                None => {
                    out.truncate(start_out);
                    return None;
                }
            };
            let elem = &arr[i..ve];
            if !first {
                out.push(b',');
            }
            first = false;
            if elem.first() == Some(&b'{')
                && p_parse_object_members(elem, &mut elem_members).is_some()
            {
                out.push(b'{');
                if let Some((_, pid)) = elem_members.iter().find(|(k, _)| *k == b"promptId") {
                    out.extend_from_slice(b"\"promptId\":");
                    out.extend_from_slice(pid);
                }
                out.push(b'}');
            } else {
                out.extend_from_slice(elem);
            }
            i = p_skip_ws(arr, ve);
            if i >= arr.len() {
                out.truncate(start_out);
                return None;
            }
            match arr[i] {
                b',' => i = p_skip_ws(arr, i + 1),
                b']' => break,
                _ => {
                    out.truncate(start_out);
                    return None;
                }
            }
        }
    }
    if p_skip_ws(arr, i + 1) != arr.len() {
        out.truncate(start_out);
        return None;
    }
    out.extend_from_slice(b"]}");
    Some(())
}

fn p_json_val_is_truthy(val: &[u8]) -> bool {
    match val {
        b"false" | b"null" | b"\"\"" | b"0" | b"-0" | b"0.0" | b"-0.0" => false,
        _ => {
            if val.first() == Some(&b'{') || val.first() == Some(&b'[') || val == b"true" {
                return true;
            }
            if val.first() == Some(&b'"') {
                return val.len() > 2;
            }
            if let Ok(s) = std::str::from_utf8(val) {
                if let Ok(n) = s.parse::<f64>() {
                    return n != 0.0 && !n.is_nan();
                }
            }
            true
        }
    }
}

fn p_prune_chat_compression(sp: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut sp_members = Vec::new();
    p_parse_object_members(sp, &mut sp_members)?;
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &sp_members {
        match k {
            b"compressedHistory" => {
                if p_json_val_is_truthy(v) {
                    p_emit_kv(out, &mut first, k, b"true");
                } else {
                    p_emit_kv(out, &mut first, k, v);
                }
            }
            b"info" => {
                p_emit_kv(out, &mut first, k, b"true");
            }
            _ => {}
        }
    }
    out.push(b'}');
    Some(())
}

fn p_prune_id_name(obj: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(obj, &mut members)?;
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if k == b"id" || k == b"name" {
            p_emit_kv(out, &mut first, k, v);
        }
    }
    out.push(b'}');
    Some(())
}

fn p_prune_inline_data(obj: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(obj, &mut members)?;
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if k == b"data" && v.first() == Some(&b'"') && v.len() > 64 {
            p_emit_kv(out, &mut first, k, b"\"\"");
        } else {
            p_emit_kv(out, &mut first, k, v);
        }
    }
    out.push(b'}');
    Some(())
}

// Conservative check for long (>256B) JSON strings: returns true only when an
// unmistakable non-whitespace visible ASCII byte (outside escape sequences) is present.
fn p_long_json_str_clearly_non_blank(val: &[u8]) -> bool {
    if val.len() < 2 || val[0] != b'"' {
        return false;
    }
    let inner = &val[1..val.len() - 1];
    let mut i = 0;
    while i < inner.len() {
        let c = inner[i];
        if c == b'\\' {
            if i + 1 < inner.len() && inner[i + 1] == b'u' {
                i += 6;
            } else {
                i += 2;
            }
            continue;
        }
        if (0x21..=0x7e).contains(&c) {
            return true;
        }
        i += 1;
    }
    false
}

fn p_prune_part(part: &[u8], record_type: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(part, &mut members)?;
    let start_out = out.len();
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        match k {
            b"functionCall" | b"functionResponse" => {
                if !first {
                    out.push(b',');
                }
                first = false;
                out.push(b'"');
                out.extend_from_slice(k);
                out.extend_from_slice(b"\":");
                if v.first() == Some(&b'{') {
                    if p_prune_id_name(v, out).is_none() {
                        out.extend_from_slice(v);
                    }
                } else {
                    out.extend_from_slice(v);
                }
            }
            b"thought" => {
                p_emit_kv(out, &mut first, k, v);
            }
            b"text" => {
                if record_type == b"user" {
                    p_emit_kv(out, &mut first, k, v);
                } else if record_type == b"assistant" {
                    if v.len() > 256 && p_long_json_str_clearly_non_blank(v) {
                        p_emit_kv(out, &mut first, k, b"\"x\"");
                    } else {
                        p_emit_kv(out, &mut first, k, v);
                    }
                }
                // For tool_result, text inside message.parts is never read by buildIndex.
            }
            b"inlineData" => {
                if record_type == b"user" {
                    if !first {
                        out.push(b',');
                    }
                    first = false;
                    out.extend_from_slice(b"\"inlineData\":");
                    if v.first() == Some(&b'{') {
                        if p_prune_inline_data(v, out).is_none() {
                            out.extend_from_slice(v);
                        }
                    } else {
                        out.extend_from_slice(v);
                    }
                }
            }
            _ => {
                if record_type == b"user" {
                    p_emit_kv(out, &mut first, k, v);
                }
            }
        }
    }
    let _ = start_out;
    out.push(b'}');
    Some(())
}

fn p_prune_message(msg: &[u8], record_type: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(msg, &mut members)?;
    let start_out = out.len();
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if k == b"parts" && v.first() == Some(&b'[') {
            if !first {
                out.push(b',');
            }
            first = false;
            out.extend_from_slice(b"\"parts\":[");
            let mut i = p_skip_ws(v, 1);
            if i >= v.len() {
                out.truncate(start_out);
                return None;
            }
            let mut pfirst = true;
            if v[i] != b']' {
                loop {
                    let ve = match p_skip_val_strict(v, i) {
                        Some(e) => e,
                        None => {
                            out.truncate(start_out);
                            return None;
                        }
                    };
                    let part = &v[i..ve];
                    if !pfirst {
                        out.push(b',');
                    }
                    pfirst = false;
                    if part.first() == Some(&b'{') {
                        let pstart = out.len();
                        if p_prune_part(part, record_type, out).is_none() {
                            out.truncate(pstart);
                            out.extend_from_slice(part);
                        }
                    } else {
                        out.extend_from_slice(part);
                    }
                    i = p_skip_ws(v, ve);
                    if i >= v.len() {
                        out.truncate(start_out);
                        return None;
                    }
                    match v[i] {
                        b',' => i = p_skip_ws(v, i + 1),
                        b']' => break,
                        _ => {
                            out.truncate(start_out);
                            return None;
                        }
                    }
                }
            }
            if p_skip_ws(v, i + 1) != v.len() {
                out.truncate(start_out);
                return None;
            }
            out.push(b']');
        } else {
            p_emit_kv(out, &mut first, k, v);
        }
    }
    out.push(b'}');
    Some(())
}

fn prune_transcript_line(line: &[u8], out: &mut Vec<u8>) -> bool {
    let mut members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
    if p_parse_object_members(line, &mut members).is_none() {
        return false;
    }
    let mut typ: &[u8] = b"";
    let mut subtype: &[u8] = b"";
    for &(k, v) in &members {
        if k == b"type" && v.len() >= 2 && v[0] == b'"' {
            typ = &v[1..v.len() - 1];
            if typ.contains(&b'\\') {
                return false;
            }
        } else if k == b"subtype" && v.len() >= 2 && v[0] == b'"' {
            subtype = &v[1..v.len() - 1];
            if subtype.contains(&b'\\') {
                return false;
            }
        }
    }

    let start_out = out.len();
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        match k {
            b"toolCallResult"
            | b"backgroundTurn"
            | b"gitBranch"
            | b"model"
            | b"cwd"
            | b"version" => continue,
            b"systemPayload" => match subtype {
                b"attribution_snapshot" => {
                    let mut sp_members = Vec::new();
                    if v.first() == Some(&b'{')
                        && p_parse_object_members(v, &mut sp_members).is_some()
                    {
                        if sp_members.iter().any(|(sk, _)| *sk == b"snapshot") {
                            p_emit_kv(out, &mut first, k, b"{\"snapshot\":true}");
                        } else {
                            p_emit_kv(out, &mut first, k, b"{}");
                        }
                    } else {
                        p_emit_kv(out, &mut first, k, v);
                    }
                }
                b"memory_catalog_snapshot" | b"permission_context_snapshot" => continue,
                b"ui_telemetry" => {
                    let save = out.len();
                    if !first {
                        out.push(b',');
                    }
                    out.extend_from_slice(b"\"systemPayload\":");
                    if p_prune_ui_telemetry(v, out).is_some() {
                        first = false;
                    } else {
                        out.truncate(save);
                        p_emit_kv(out, &mut first, k, v);
                    }
                }
                b"file_history_snapshot" => {
                    let save = out.len();
                    if !first {
                        out.push(b',');
                    }
                    out.extend_from_slice(b"\"systemPayload\":");
                    if p_prune_file_history(v, out).is_some() {
                        first = false;
                    } else {
                        out.truncate(save);
                        p_emit_kv(out, &mut first, k, v);
                    }
                }
                b"chat_compression" => {
                    let save = out.len();
                    if !first {
                        out.push(b',');
                    }
                    out.extend_from_slice(b"\"systemPayload\":");
                    if p_prune_chat_compression(v, out).is_some() {
                        first = false;
                    } else {
                        out.truncate(save);
                        p_emit_kv(out, &mut first, k, v);
                    }
                }
                _ => p_emit_kv(out, &mut first, k, v),
            },
            b"message" => {
                if matches!(typ, b"assistant" | b"tool_result" | b"user")
                    && v.first() == Some(&b'{')
                {
                    let save = out.len();
                    if !first {
                        out.push(b',');
                    }
                    out.extend_from_slice(b"\"message\":");
                    if p_prune_message(v, typ, out).is_some() {
                        first = false;
                    } else {
                        out.truncate(save);
                        p_emit_kv(out, &mut first, k, v);
                    }
                } else {
                    p_emit_kv(out, &mut first, k, v);
                }
            }
            _ => p_emit_kv(out, &mut first, k, v),
        }
    }
    let _ = start_out;
    out.push(b'}');
    true
}

fn emit_pruned_physical_line(
    raw_before_lf: &[u8],
    line_offset: u64,
    max_line_bytes: usize,
    out: &mut Vec<u8>,
) -> Result<(), PruneError> {
    if raw_before_lf.len() > max_line_bytes {
        return Err(PruneError::LineTooLarge(raw_before_lf.len()));
    }
    let line_no_cr = if raw_before_lf.last() == Some(&b'\r') {
        &raw_before_lf[..raw_before_lf.len() - 1]
    } else {
        raw_before_lf
    };
    let trimmed_start = p_skip_ws(line_no_cr, 0);
    if trimmed_start == line_no_cr.len() {
        return Ok(());
    }
    let trimmed_end = line_no_cr
        .iter()
        .rposition(|&b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        .map(|p| p + 1)
        .unwrap_or(trimmed_start);
    let trimmed = &line_no_cr[trimmed_start..trimmed_end];
    let _ = write!(out, "{}\t{}\t", line_offset, line_no_cr.len());
    let before = out.len();
    if !prune_transcript_line(trimmed, out) {
        out.truncate(before);
        out.extend_from_slice(trimmed);
    }
    out.push(b'\n');
    Ok(())
}

#[cfg(unix)]
fn pread_at_unix(file: &File, mut offset: u64, buf: &mut [u8]) -> io::Result<usize> {
    use std::os::unix::fs::FileExt;
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read_at(&mut buf[filled..], offset)?;
        if n == 0 {
            break;
        }
        filled += n;
        offset += n as u64;
    }
    Ok(filled)
}

#[cfg(unix)]
fn find_next_newline_at(file: &File, start: u64, limit: u64) -> io::Result<Option<u64>> {
    let mut pos = start;
    let mut probe = [0u8; 64 * 1024];
    let max_probe_end = limit.min(start.saturating_add(4 * 1024 * 1024));
    while pos < max_probe_end {
        let to_read = (max_probe_end - pos).min(probe.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut probe[..to_read])?;
        if n == 0 {
            return Ok(None);
        }
        if let Some(rel) = probe[..n].iter().position(|&b| b == b'\n') {
            return Ok(Some(pos + rel as u64 + 1));
        }
        pos += n as u64;
    }
    Ok(None)
}

#[cfg(unix)]
fn prune_partition_unix_with_sink<F>(
    file: &File,
    scan_start: u64,
    p_start: u64,
    p_end: u64,
    max_line_bytes: usize,
    mut sink: F,
) -> Result<(), PruneError>
where
    F: FnMut(Vec<u8>) -> Result<bool, PruneError>,
{
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    let mut buf = vec![0u8; PRUNE_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset = p_start;
    let mut pos = p_start;
    let mut bytes_read: u64 = 0;

    while pos < p_end {
        // Align every read to the global scan_start + k * PRUNE_READ_BUF_SIZE
        // grid so cross-chunk max_line_bytes rejections report the exact same
        // measuredBytes as JS fs.createReadStream(start: scanStartOffset).
        let rel_from_scan = pos - scan_start;
        let until_grid = PRUNE_READ_BUF_SIZE - (rel_from_scan as usize % PRUNE_READ_BUF_SIZE);
        let to_read = (p_end - pos).min(until_grid as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        bytes_read += n as u64;
        let chunk = &buf[..n];
        let mut cursor = 0usize;
        while cursor < chunk.len() {
            if let Some(nl_rel) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let piece = &chunk[cursor..nl];
                if pending.is_empty() {
                    emit_pruned_physical_line(
                        piece,
                        pos + cursor as u64,
                        max_line_bytes,
                        &mut out,
                    )?;
                } else {
                    if pending.len() + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(pending.len() + piece.len()));
                    }
                    pending.extend_from_slice(piece);
                    emit_pruned_physical_line(
                        &pending,
                        pending_offset,
                        max_line_bytes,
                        &mut out,
                    )?;
                    pending.clear();
                }
                if out.len() >= PRUNE_CHUNK_FLUSH_BYTES {
                    let flushed =
                        std::mem::replace(&mut out, Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES));
                    if !sink(flushed)? {
                        return Ok(());
                    }
                }
                cursor = nl + 1;
            } else {
                let piece = &chunk[cursor..];
                if pending.is_empty() {
                    pending_offset = pos + cursor as u64;
                }
                if pending.len() + piece.len() > max_line_bytes {
                    return Err(PruneError::LineTooLarge(pending.len() + piece.len()));
                }
                pending.extend_from_slice(piece);
                cursor = chunk.len();
            }
        }
        pos += n as u64;
    }
    if bytes_read != p_end - p_start {
        return Err(PruneError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "file truncated during scan",
        )));
    }
    if !pending.is_empty() {
        emit_pruned_physical_line(&pending, pending_offset, max_line_bytes, &mut out)?;
    }
    if !out.is_empty() {
        let _ = sink(out)?;
    }
    Ok(())
}

// ---------- Zero-dependency SHA-256 & parallel chunked prefix verification ----------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

macro_rules! sha256_rnd {
    ($a:ident, $b:ident, $c:ident, $d:ident, $e:ident, $f:ident, $g:ident, $h:ident, $wk:expr) => {{
        let s1 = $e.rotate_right(6) ^ $e.rotate_right(11) ^ $e.rotate_right(25);
        let ch = ($e & $f) ^ ((!$e) & $g);
        let t1 = $h.wrapping_add(s1).wrapping_add(ch).wrapping_add($wk);
        let s0 = $a.rotate_right(2) ^ $a.rotate_right(13) ^ $a.rotate_right(22);
        let maj = ($a & $b) ^ ($a & $c) ^ ($b & $c);
        $d = $d.wrapping_add(t1);
        $h = t1.wrapping_add(s0).wrapping_add(maj);
    }};
}

macro_rules! sha256_msg_sched {
    ($w:ident, $i:expr) => {{
        let w15 = $w[($i + 1) & 15];
        let w2 = $w[($i + 14) & 15];
        let s0 = w15.rotate_right(7) ^ w15.rotate_right(18) ^ (w15 >> 3);
        let s1 = w2.rotate_right(17) ^ w2.rotate_right(19) ^ (w2 >> 10);
        let val = $w[$i & 15]
            .wrapping_add(s0)
            .wrapping_add($w[($i + 9) & 15])
            .wrapping_add(s1);
        $w[$i & 15] = val;
        val
    }};
}

fn sha256_compress_scalar(state: &mut [u32; 8], blocks: &[u8]) {
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for chunk in blocks.chunks_exact(64) {
        let mut w = [0u32; 16];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);

        sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[0].wrapping_add(w[0]));
        sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[1].wrapping_add(w[1]));
        sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[2].wrapping_add(w[2]));
        sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[3].wrapping_add(w[3]));
        sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[4].wrapping_add(w[4]));
        sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[5].wrapping_add(w[5]));
        sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[6].wrapping_add(w[6]));
        sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[7].wrapping_add(w[7]));
        sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[8].wrapping_add(w[8]));
        sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[9].wrapping_add(w[9]));
        sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[10].wrapping_add(w[10]));
        sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[11].wrapping_add(w[11]));
        sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[12].wrapping_add(w[12]));
        sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[13].wrapping_add(w[13]));
        sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[14].wrapping_add(w[14]));
        sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[15].wrapping_add(w[15]));

        let mut base = 16usize;
        while base < 64 {
            let w0 = sha256_msg_sched!(w, 0);
            sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[base].wrapping_add(w0));
            let w1 = sha256_msg_sched!(w, 1);
            sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[base + 1].wrapping_add(w1));
            let w2 = sha256_msg_sched!(w, 2);
            sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[base + 2].wrapping_add(w2));
            let w3 = sha256_msg_sched!(w, 3);
            sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[base + 3].wrapping_add(w3));
            let w4 = sha256_msg_sched!(w, 4);
            sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[base + 4].wrapping_add(w4));
            let w5 = sha256_msg_sched!(w, 5);
            sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[base + 5].wrapping_add(w5));
            let w6 = sha256_msg_sched!(w, 6);
            sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[base + 6].wrapping_add(w6));
            let w7 = sha256_msg_sched!(w, 7);
            sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[base + 7].wrapping_add(w7));
            let w8 = sha256_msg_sched!(w, 8);
            sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[base + 8].wrapping_add(w8));
            let w9 = sha256_msg_sched!(w, 9);
            sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[base + 9].wrapping_add(w9));
            let w10 = sha256_msg_sched!(w, 10);
            sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[base + 10].wrapping_add(w10));
            let w11 = sha256_msg_sched!(w, 11);
            sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[base + 11].wrapping_add(w11));
            let w12 = sha256_msg_sched!(w, 12);
            sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[base + 12].wrapping_add(w12));
            let w13 = sha256_msg_sched!(w, 13);
            sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[base + 13].wrapping_add(w13));
            let w14 = sha256_msg_sched!(w, 14);
            sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[base + 14].wrapping_add(w14));
            let w15 = sha256_msg_sched!(w, 15);
            sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[base + 15].wrapping_add(w15));
            base += 16;
        }

        a = a.wrapping_add(sa);
        b = b.wrapping_add(sb);
        c = c.wrapping_add(sc);
        d = d.wrapping_add(sd);
        e = e.wrapping_add(se);
        f = f.wrapping_add(sf);
        g = g.wrapping_add(sg);
        h = h.wrapping_add(sh);
    }
    *state = [a, b, c, d, e, f, g, h];
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,bmi1,bmi2")]
unsafe fn sha256_compress_avx2_8x(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn rotr256<const N: i32, const M: i32>(x: __m256i) -> __m256i {
        _mm256_or_si256(_mm256_srli_epi32::<N>(x), _mm256_slli_epi32::<M>(x))
    }

    #[inline(always)]
    unsafe fn transpose4x2(
        r0: __m256i,
        r1: __m256i,
        r2: __m256i,
        r3: __m256i,
    ) -> (__m256i, __m256i, __m256i, __m256i) {
        let t0 = _mm256_unpacklo_epi32(r0, r1);
        let t1 = _mm256_unpacklo_epi32(r2, r3);
        let t2 = _mm256_unpackhi_epi32(r0, r1);
        let t3 = _mm256_unpackhi_epi32(r2, r3);
        (
            _mm256_unpacklo_epi64(t0, t1),
            _mm256_unpackhi_epi64(t0, t1),
            _mm256_unpacklo_epi64(t2, t3),
            _mm256_unpackhi_epi64(t2, t3),
        )
    }

    let bswap = _mm256_setr_epi8(
        3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
        3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
    );
    let mut wk = [[0u32; 64]; 8];
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;

    let mut offset = 0usize;
    while offset + 512 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let mut w = [_mm256_setzero_si256(); 16];
        for grp in 0..4 {
            let load_pair = |lo_blk: usize, hi_blk: usize| -> __m256i {
                let lo = _mm_loadu_si128(ptr.add(lo_blk * 64 + grp * 16) as *const __m128i);
                let hi = _mm_loadu_si128(ptr.add(hi_blk * 64 + grp * 16) as *const __m128i);
                _mm256_shuffle_epi8(
                    _mm256_inserti128_si256::<1>(_mm256_castsi128_si256(lo), hi),
                    bswap,
                )
            };
            let v0 = load_pair(0, 4);
            let v1 = load_pair(1, 5);
            let v2 = load_pair(2, 6);
            let v3 = load_pair(3, 7);
            let kv128 = _mm_loadu_si128(SHA256_K.as_ptr().add(grp * 4) as *const __m128i);
            let kv = _mm256_broadcastsi128_si256(kv128);
            let s0 = _mm256_add_epi32(v0, kv);
            let s1 = _mm256_add_epi32(v1, kv);
            let s2 = _mm256_add_epi32(v2, kv);
            let s3 = _mm256_add_epi32(v3, kv);
            _mm_storeu_si128(
                wk[0].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s0),
            );
            _mm_storeu_si128(
                wk[4].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s0),
            );
            _mm_storeu_si128(
                wk[1].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s1),
            );
            _mm_storeu_si128(
                wk[5].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s1),
            );
            _mm_storeu_si128(
                wk[2].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s2),
            );
            _mm_storeu_si128(
                wk[6].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s2),
            );
            _mm_storeu_si128(
                wk[3].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s3),
            );
            _mm_storeu_si128(
                wk[7].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s3),
            );
            let (t0, t1, t2, t3) = transpose4x2(v0, v1, v2, v3);
            w[grp * 4] = t0;
            w[grp * 4 + 1] = t1;
            w[grp * 4 + 2] = t2;
            w[grp * 4 + 3] = t3;
        }
        let mut r = 16usize;
        while r < 64 {
            let mut t = [_mm256_setzero_si256(); 4];
            for j in 0..4 {
                let idx = r + j;
                let w15 = w[(idx + 1) & 15];
                let w2 = w[(idx + 14) & 15];
                let s0 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<7, 25>(w15), rotr256::<18, 14>(w15)),
                    _mm256_srli_epi32::<3>(w15),
                );
                let s1 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<17, 15>(w2), rotr256::<19, 13>(w2)),
                    _mm256_srli_epi32::<10>(w2),
                );
                let val = _mm256_add_epi32(
                    _mm256_add_epi32(w[idx & 15], s0),
                    _mm256_add_epi32(w[(idx + 9) & 15], s1),
                );
                w[idx & 15] = val;
                t[j] = val;
            }
            let (t0, t1, t2, t3) = transpose4x2(t[0], t[1], t[2], t[3]);
            let kv128 = _mm_loadu_si128(SHA256_K.as_ptr().add(r) as *const __m128i);
            let kv = _mm256_broadcastsi128_si256(kv128);
            let s0 = _mm256_add_epi32(t0, kv);
            let s1 = _mm256_add_epi32(t1, kv);
            let s2 = _mm256_add_epi32(t2, kv);
            let s3 = _mm256_add_epi32(t3, kv);
            _mm_storeu_si128(
                wk[0].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s0),
            );
            _mm_storeu_si128(
                wk[4].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s0),
            );
            _mm_storeu_si128(
                wk[1].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s1),
            );
            _mm_storeu_si128(
                wk[5].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s1),
            );
            _mm_storeu_si128(
                wk[2].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s2),
            );
            _mm_storeu_si128(
                wk[6].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s2),
            );
            _mm_storeu_si128(
                wk[3].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s3),
            );
            _mm_storeu_si128(
                wk[7].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s3),
            );
            r += 4;
        }

        for p in &wk {
            let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);
            let mut r = 0usize;
            while r < 64 {
                sha256_rnd!(a, b, c, d, e, f, g, h, p[r]);
                sha256_rnd!(h, a, b, c, d, e, f, g, p[r + 1]);
                sha256_rnd!(g, h, a, b, c, d, e, f, p[r + 2]);
                sha256_rnd!(f, g, h, a, b, c, d, e, p[r + 3]);
                sha256_rnd!(e, f, g, h, a, b, c, d, p[r + 4]);
                sha256_rnd!(d, e, f, g, h, a, b, c, p[r + 5]);
                sha256_rnd!(c, d, e, f, g, h, a, b, p[r + 6]);
                sha256_rnd!(b, c, d, e, f, g, h, a, p[r + 7]);
                r += 8;
            }
            a = a.wrapping_add(sa);
            b = b.wrapping_add(sb);
            c = c.wrapping_add(sc);
            d = d.wrapping_add(sd);
            e = e.wrapping_add(se);
            f = f.wrapping_add(sf);
            g = g.wrapping_add(sg);
            h = h.wrapping_add(sh);
        }
        offset += 512;
    }
    *state = [a, b, c, d, e, f, g, h];
}

#[cfg(all(unix, target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
unsafe fn sha256_compress_avx2_8way(states: &mut [[u32; 8]; 8], lanes: [&[u8]; 8]) {
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn rotr256<const N: i32, const M: i32>(x: __m256i) -> __m256i {
        _mm256_or_si256(_mm256_srli_epi32::<N>(x), _mm256_slli_epi32::<M>(x))
    }

    let nblocks = lanes[0].len() / 64;
    let mut a = _mm256_setr_epi32(
        states[0][0] as i32, states[1][0] as i32, states[2][0] as i32, states[3][0] as i32,
        states[4][0] as i32, states[5][0] as i32, states[6][0] as i32, states[7][0] as i32,
    );
    let mut b = _mm256_setr_epi32(
        states[0][1] as i32, states[1][1] as i32, states[2][1] as i32, states[3][1] as i32,
        states[4][1] as i32, states[5][1] as i32, states[6][1] as i32, states[7][1] as i32,
    );
    let mut c = _mm256_setr_epi32(
        states[0][2] as i32, states[1][2] as i32, states[2][2] as i32, states[3][2] as i32,
        states[4][2] as i32, states[5][2] as i32, states[6][2] as i32, states[7][2] as i32,
    );
    let mut d = _mm256_setr_epi32(
        states[0][3] as i32, states[1][3] as i32, states[2][3] as i32, states[3][3] as i32,
        states[4][3] as i32, states[5][3] as i32, states[6][3] as i32, states[7][3] as i32,
    );
    let mut e = _mm256_setr_epi32(
        states[0][4] as i32, states[1][4] as i32, states[2][4] as i32, states[3][4] as i32,
        states[4][4] as i32, states[5][4] as i32, states[6][4] as i32, states[7][4] as i32,
    );
    let mut f = _mm256_setr_epi32(
        states[0][5] as i32, states[1][5] as i32, states[2][5] as i32, states[3][5] as i32,
        states[4][5] as i32, states[5][5] as i32, states[6][5] as i32, states[7][5] as i32,
    );
    let mut g = _mm256_setr_epi32(
        states[0][6] as i32, states[1][6] as i32, states[2][6] as i32, states[3][6] as i32,
        states[4][6] as i32, states[5][6] as i32, states[6][6] as i32, states[7][6] as i32,
    );
    let mut h = _mm256_setr_epi32(
        states[0][7] as i32, states[1][7] as i32, states[2][7] as i32, states[3][7] as i32,
        states[4][7] as i32, states[5][7] as i32, states[6][7] as i32, states[7][7] as i32,
    );
    let mut w = [_mm256_setzero_si256(); 16];
    for blk in 0..nblocks {
        let off = blk * 64;
        for i in 0..16 {
            let j = off + i * 4;
            let load = |l: usize| -> i32 {
                let s = lanes[l];
                u32::from_be_bytes([s[j], s[j + 1], s[j + 2], s[j + 3]]) as i32
            };
            w[i] = _mm256_setr_epi32(
                load(0), load(1), load(2), load(3), load(4), load(5), load(6), load(7),
            );
        }
        let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);
        for r in 0..64 {
            let wi = if r < 16 {
                w[r]
            } else {
                let w15 = w[(r + 1) & 15];
                let w2 = w[(r + 14) & 15];
                let s0 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<7, 25>(w15), rotr256::<18, 14>(w15)),
                    _mm256_srli_epi32::<3>(w15),
                );
                let s1 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<17, 15>(w2), rotr256::<19, 13>(w2)),
                    _mm256_srli_epi32::<10>(w2),
                );
                let val = _mm256_add_epi32(
                    _mm256_add_epi32(w[r & 15], s0),
                    _mm256_add_epi32(w[(r + 9) & 15], s1),
                );
                w[r & 15] = val;
                val
            };
            let s1 = _mm256_xor_si256(
                _mm256_xor_si256(rotr256::<6, 26>(e), rotr256::<11, 21>(e)),
                rotr256::<25, 7>(e),
            );
            let ch = _mm256_xor_si256(_mm256_and_si256(e, f), _mm256_andnot_si256(e, g));
            let t1 = _mm256_add_epi32(
                _mm256_add_epi32(_mm256_add_epi32(h, s1), ch),
                _mm256_add_epi32(_mm256_set1_epi32(SHA256_K[r] as i32), wi),
            );
            let s0 = _mm256_xor_si256(
                _mm256_xor_si256(rotr256::<2, 30>(a), rotr256::<13, 19>(a)),
                rotr256::<22, 10>(a),
            );
            let maj = _mm256_xor_si256(
                _mm256_xor_si256(_mm256_and_si256(a, b), _mm256_and_si256(a, c)),
                _mm256_and_si256(b, c),
            );
            let t2 = _mm256_add_epi32(s0, maj);
            h = g;
            g = f;
            f = e;
            e = _mm256_add_epi32(d, t1);
            d = c;
            c = b;
            b = a;
            a = _mm256_add_epi32(t1, t2);
        }
        a = _mm256_add_epi32(a, sa);
        b = _mm256_add_epi32(b, sb);
        c = _mm256_add_epi32(c, sc);
        d = _mm256_add_epi32(d, sd);
        e = _mm256_add_epi32(e, se);
        f = _mm256_add_epi32(f, sf);
        g = _mm256_add_epi32(g, sg);
        h = _mm256_add_epi32(h, sh);
    }
    let regs = [a, b, c, d, e, f, g, h];
    for (word_i, reg) in regs.iter().enumerate() {
        let mut tmp = [0u32; 8];
        _mm256_storeu_si256(tmp.as_mut_ptr() as *mut __m256i, *reg);
        for lane in 0..8 {
            states[lane][word_i] = tmp[lane];
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1")]
unsafe fn sha256_compress_shani(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::x86_64::*;

    let bswap = _mm_setr_epi8(3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);

    // Load [A,B,C,D] and [E,F,G,H] and pack into SHA-NI register layout:
    // state0 = [A, B, E, F] (lanes 3..0), state1 = [C, D, G, H] (lanes 3..0).
    let tmp = _mm_loadu_si128(state.as_ptr() as *const __m128i);
    let mut state1 = _mm_loadu_si128(state.as_ptr().add(4) as *const __m128i);
    let tmp = _mm_shuffle_epi32::<0xB1>(tmp);
    state1 = _mm_shuffle_epi32::<0x1B>(state1);
    let mut state0 = _mm_alignr_epi8::<8>(tmp, state1);
    state1 = _mm_blend_epi16::<0xF0>(state1, tmp);

    let mut offset = 0usize;
    while offset + 64 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let abef_save = state0;
        let cdgh_save = state1;

        let mut msg0 = _mm_shuffle_epi8(_mm_loadu_si128(ptr as *const __m128i), bswap);
        let mut msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr() as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        let mut msg1 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(16) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg1, _mm_loadu_si128(SHA256_K.as_ptr().add(4) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg0 = _mm_sha256msg1_epu32(msg0, msg1);

        let mut msg2 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(32) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg2, _mm_loadu_si128(SHA256_K.as_ptr().add(8) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg1 = _mm_sha256msg1_epu32(msg1, msg2);

        let mut msg3 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(48) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg3, _mm_loadu_si128(SHA256_K.as_ptr().add(12) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8::<4>(msg3, msg2));
        msg0 = _mm_sha256msg2_epu32(msg0, msg3);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg2 = _mm_sha256msg1_epu32(msg2, msg3);

        // Rounds 16..51 (9 groups of 4 rounds with schedule updates)
        let mut k_off = 16usize;
        while k_off < 52 {
            msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr().add(k_off) as *const __m128i));
            state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
            msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8::<4>(msg0, msg3));
            msg1 = _mm_sha256msg2_epu32(msg1, msg0);
            msg = _mm_shuffle_epi32::<0x0E>(msg);
            state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
            msg3 = _mm_sha256msg1_epu32(msg3, msg0);

            let prev0 = msg0;
            msg0 = msg1;
            msg1 = msg2;
            msg2 = msg3;
            msg3 = prev0;
            k_off += 4;
        }

        // Rounds 52..55
        msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr().add(52) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8::<4>(msg0, msg3));
        msg1 = _mm_sha256msg2_epu32(msg1, msg0);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        // Rounds 56..59
        msg = _mm_add_epi32(msg1, _mm_loadu_si128(SHA256_K.as_ptr().add(56) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8::<4>(msg1, msg0));
        msg2 = _mm_sha256msg2_epu32(msg2, msg1);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        // Rounds 60..63
        msg = _mm_add_epi32(msg2, _mm_loadu_si128(SHA256_K.as_ptr().add(60) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        state0 = _mm_add_epi32(state0, abef_save);
        state1 = _mm_add_epi32(state1, cdgh_save);
        offset += 64;
    }

    let tmp = _mm_shuffle_epi32::<0x1B>(state0);
    let state1 = _mm_shuffle_epi32::<0xB1>(state1);
    let abcd = _mm_blend_epi16::<0xF0>(tmp, state1);
    let efgh = _mm_alignr_epi8::<8>(state1, tmp);
    _mm_storeu_si128(state.as_mut_ptr() as *mut __m128i, abcd);
    _mm_storeu_si128(state.as_mut_ptr().add(4) as *mut __m128i, efgh);
}

#[cfg(all(target_arch = "aarch64", target_endian = "little"))]
#[target_feature(enable = "sha2")]
unsafe fn sha256_compress_aarch64_sha2(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::aarch64::*;

    let mut abcd = vld1q_u32(state.as_ptr());
    let mut efgh = vld1q_u32(state.as_ptr().add(4));

    let mut offset = 0usize;
    while offset + 64 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let abcd_save = abcd;
        let efgh_save = efgh;

        let mut w0 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr)));
        let mut w1 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(16))));
        let mut w2 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(32))));
        let mut w3 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(48))));

        // Rounds 0..47 (12 groups of 4 rounds + message schedule)
        let mut k_off = 0usize;
        while k_off < 48 {
            let wk = vaddq_u32(w0, vld1q_u32(SHA256_K.as_ptr().add(k_off)));
            let prev = abcd;
            abcd = vsha256hq_u32(abcd, efgh, wk);
            efgh = vsha256h2q_u32(efgh, prev, wk);
            let next_w = vsha256su1q_u32(vsha256su0q_u32(w0, w1), w2, w3);
            w0 = w1;
            w1 = w2;
            w2 = w3;
            w3 = next_w;
            k_off += 4;
        }

        // Rounds 48..63 (final 4 groups of 4 rounds)
        for (w, k_idx) in [(w0, 48usize), (w1, 52), (w2, 56), (w3, 60)] {
            let wk = vaddq_u32(w, vld1q_u32(SHA256_K.as_ptr().add(k_idx)));
            let prev = abcd;
            abcd = vsha256hq_u32(abcd, efgh, wk);
            efgh = vsha256h2q_u32(efgh, prev, wk);
        }

        abcd = vaddq_u32(abcd, abcd_save);
        efgh = vaddq_u32(efgh, efgh_save);
        offset += 64;
    }

    vst1q_u32(state.as_mut_ptr(), abcd);
    vst1q_u32(state.as_mut_ptr().add(4), efgh);
}

#[derive(Clone)]
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: SHA256_IV,
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(&mut self, blocks: &[u8]) {
        #[cfg(target_arch = "x86_64")]
        {
            if std::is_x86_feature_detected!("sha") && std::is_x86_feature_detected!("sse4.1") {
                unsafe { sha256_compress_shani(&mut self.state, blocks) };
                return;
            }
            if blocks.len() >= 512
                && std::is_x86_feature_detected!("avx2")
                && std::is_x86_feature_detected!("bmi1")
                && std::is_x86_feature_detected!("bmi2")
            {
                let aligned = blocks.len() & !511;
                unsafe { sha256_compress_avx2_8x(&mut self.state, &blocks[..aligned]) };
                if aligned < blocks.len() {
                    sha256_compress_scalar(&mut self.state, &blocks[aligned..]);
                }
                return;
            }
        }
        #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
        {
            if std::arch::is_aarch64_feature_detected!("sha2") {
                unsafe { sha256_compress_aarch64_sha2(&mut self.state, blocks) };
                return;
            }
        }
        sha256_compress_scalar(&mut self.state, blocks);
    }

    fn update(&mut self, mut data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.total_len = self.total_len.saturating_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                sha256_compress_scalar(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        let aligned = data.len() & !63;
        if aligned > 0 {
            self.compress(&data[..aligned]);
        }
        let rem = &data[aligned..];
        if !rem.is_empty() {
            self.buf[..rem.len()].copy_from_slice(rem);
            self.buf_len = rem.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            sha256_compress_scalar(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        sha256_compress_scalar(&mut self.state, &block);
        let mut out = [0u8; 32];
        for (i, &w) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
        }
        out
    }

    fn export_midstate(&self) -> String {
        let mut state_bytes = [0u8; 32];
        for (i, &w) in self.state.iter().enumerate() {
            state_bytes[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
        }
        format!(
            "{}:{}:{}",
            hex_encode(&state_bytes),
            self.total_len,
            hex_encode(&self.buf[..self.buf_len])
        )
    }

    fn from_midstate(spec: &str) -> Option<Self> {
        let mut parts = spec.split(':');
        let state_hex = parts.next()?;
        let len_str = parts.next()?;
        let tail_hex = parts.next()?;
        if parts.next().is_some() || state_hex.len() != 64 || tail_hex.len() > 126 {
            return None;
        }
        let total_len = len_str.parse::<u64>().ok()?;
        let state_bytes = hex_decode(state_hex)?;
        let tail_bytes = hex_decode(tail_hex)?;
        if state_bytes.len() != 32 || tail_bytes.len() != (total_len % 64) as usize {
            return None;
        }
        let mut state = [0u32; 8];
        for i in 0..8 {
            let j = i * 4;
            state[i] = u32::from_be_bytes([
                state_bytes[j],
                state_bytes[j + 1],
                state_bytes[j + 2],
                state_bytes[j + 3],
            ]);
        }
        let mut buf = [0u8; 64];
        buf[..tail_bytes.len()].copy_from_slice(&tail_bytes);
        Some(Self {
            state,
            buf,
            buf_len: tail_bytes.len(),
            total_len,
        })
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Some(out)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn is_valid_prefix_chunk_size(chunk_size: u64) -> bool {
    chunk_size >= MIN_PREFIX_CHUNK_SIZE
        && chunk_size <= MAX_PREFIX_CHUNK_SIZE
        && chunk_size % 64 == 0
}

fn compute_chunk_root(
    chunk_size: u64,
    prefix_size: u64,
    full_chunks: &[[u8; 32]],
    tail_digest: Option<&[u8; 32]>,
) -> [u8; 32] {
    let mut h = Sha256::new();
    for digest in full_chunks {
        h.update(digest);
    }
    if let Some(tail) = tail_digest {
        h.update(tail);
    }
    h.update(&chunk_size.to_le_bytes());
    h.update(&prefix_size.to_le_bytes());
    h.finalize()
}

struct ChunkHashAccumulator {
    chunk_size: u64,
    current: Sha256,
    full_chunks: Vec<[u8; 32]>,
}

impl ChunkHashAccumulator {
    fn new(chunk_size: u64, initial_tail: Sha256) -> Self {
        Self {
            chunk_size,
            current: initial_tail,
            full_chunks: Vec::new(),
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            let need = (self.chunk_size - self.current.total_len) as usize;
            let take = need.min(data.len());
            self.current.update(&data[..take]);
            data = &data[take..];
            if self.current.total_len == self.chunk_size {
                let done = std::mem::replace(&mut self.current, Sha256::new());
                self.full_chunks.push(done.finalize());
            }
        }
    }
}

fn encode_chunk_hashes_hex(chunks: &[[u8; 32]]) -> String {
    let mut raw = Vec::with_capacity(chunks.len() * 32);
    for c in chunks {
        raw.extend_from_slice(c);
    }
    hex_encode(&raw)
}

fn write_prune_hash_trailer<W: Write>(
    out: &mut W,
    linear: &Sha256,
    chunk_size: u64,
    delta_full_chunks: &[[u8; 32]],
    tail_hasher: &Sha256,
    include_chunk_root: bool,
    total_prefix_size: u64,
    snapshot_stable: bool,
) -> io::Result<()> {
    let sha256_hex = hex_encode(&linear.clone().finalize());
    let linear_mid = linear.export_midstate();
    let delta_hex = encode_chunk_hashes_hex(delta_full_chunks);
    let tail_mid = tail_hasher.export_midstate();
    if include_chunk_root && total_prefix_size > 0 {
        let tail_digest = if tail_hasher.total_len > 0 {
            Some(tail_hasher.clone().finalize())
        } else {
            None
        };
        let root_hex = hex_encode(&compute_chunk_root(
            chunk_size,
            total_prefix_size,
            delta_full_chunks,
            tail_digest.as_ref(),
        ));
        writeln!(
            out,
            "#hash\t{{\"version\":1,\"sha256\":\"{}\",\"linearMidstate\":\"{}\",\"chunkSize\":{},\"deltaFullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"chunkRoot\":\"{}\",\"snapshotStable\":{}}}",
            sha256_hex, linear_mid, chunk_size, delta_hex, tail_mid, root_hex, snapshot_stable
        )
    } else {
        writeln!(
            out,
            "#hash\t{{\"version\":1,\"sha256\":\"{}\",\"linearMidstate\":\"{}\",\"chunkSize\":{},\"deltaFullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"snapshotStable\":{}}}",
            sha256_hex, linear_mid, chunk_size, delta_hex, tail_mid, snapshot_stable
        )
    }
}

fn read_chunk_exact_or_eof(file: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

fn prune_sequential_streaming<W: Write>(
    file: &mut File,
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    out_writer: &mut W,
    mut hash_ctx: Option<(&mut Sha256, &mut ChunkHashAccumulator)>,
) -> Result<(), PruneError> {
    file.seek(SeekFrom::Start(start_offset))?;
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    let mut buf = vec![0u8; PRUNE_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset = start_offset;
    let mut pos = start_offset;
    let mut bytes_read: u64 = 0;

    while pos < end_offset {
        let to_read = (end_offset - pos).min(buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        bytes_read += n as u64;
        let chunk = &buf[..n];
        if let Some((ref mut linear, ref mut chunks)) = hash_ctx {
            linear.update(chunk);
            chunks.update(chunk);
        }
        let mut cursor = 0usize;
        while cursor < chunk.len() {
            if let Some(nl_rel) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let piece = &chunk[cursor..nl];
                if pending.is_empty() {
                    emit_pruned_physical_line(
                        piece,
                        pos + cursor as u64,
                        max_line_bytes,
                        &mut out,
                    )?;
                } else {
                    if pending.len() + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(pending.len() + piece.len()));
                    }
                    pending.extend_from_slice(piece);
                    emit_pruned_physical_line(
                        &pending,
                        pending_offset,
                        max_line_bytes,
                        &mut out,
                    )?;
                    pending.clear();
                }
                if out.len() >= PRUNE_CHUNK_FLUSH_BYTES {
                    out_writer.write_all(&out)?;
                    out.clear();
                }
                cursor = nl + 1;
            } else {
                let piece = &chunk[cursor..];
                if pending.is_empty() {
                    pending_offset = pos + cursor as u64;
                }
                if pending.len() + piece.len() > max_line_bytes {
                    return Err(PruneError::LineTooLarge(pending.len() + piece.len()));
                }
                pending.extend_from_slice(piece);
                cursor = chunk.len();
            }
        }
        pos += n as u64;
    }
    if bytes_read != end_offset - start_offset {
        return Err(PruneError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "file truncated during scan",
        )));
    }
    if !pending.is_empty() {
        emit_pruned_physical_line(&pending, pending_offset, max_line_bytes, &mut out)?;
    }
    if !out.is_empty() {
        out_writer.write_all(&out)?;
    }
    Ok(())
}

#[cfg(unix)]
enum ChunkHashRole {
    FullFresh,
    FromTail {
        initial: Sha256,
        completes_chunk: bool,
    },
    PartialTailFresh,
}

#[cfg(unix)]
struct PruneHashTask {
    raw: Arc<Vec<u8>>,
    carry_line: Option<(u64, Vec<u8>)>,
    inner_start: usize,
    inner_end: usize,
    block_file_offset: u64,
    final_tail: Option<(u64, Vec<u8>)>,
    chunk_role: ChunkHashRole,
}

#[cfg(unix)]
struct PruneHashOutput {
    pruned: Vec<u8>,
    full_chunk: Option<[u8; 32]>,
    tail_midstate: Option<Sha256>,
}

#[cfg(unix)]
fn execute_prune_hash_task(
    task: PruneHashTask,
    max_line_bytes: usize,
) -> Result<PruneHashOutput, PruneError> {
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    if let Some((offset, line)) = task.carry_line {
        emit_pruned_physical_line(&line, offset, max_line_bytes, &mut out)?;
    }
    if task.inner_start < task.inner_end {
        let slice = &task.raw[task.inner_start..task.inner_end];
        let mut cursor = 0usize;
        while cursor < slice.len() {
            if let Some(nl_rel) = slice[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let line_offset = task.block_file_offset + (task.inner_start + cursor) as u64;
                emit_pruned_physical_line(
                    &slice[cursor..nl],
                    line_offset,
                    max_line_bytes,
                    &mut out,
                )?;
                cursor = nl + 1;
            } else {
                break;
            }
        }
    }
    if let Some((offset, line)) = task.final_tail {
        emit_pruned_physical_line(&line, offset, max_line_bytes, &mut out)?;
    }
    let (full_chunk, tail_midstate) = match task.chunk_role {
        ChunkHashRole::FullFresh => {
            let mut h = Sha256::new();
            h.update(&task.raw);
            (Some(h.finalize()), None)
        }
        ChunkHashRole::FromTail {
            mut initial,
            completes_chunk,
        } => {
            initial.update(&task.raw);
            if completes_chunk {
                (Some(initial.finalize()), None)
            } else {
                (None, Some(initial))
            }
        }
        ChunkHashRole::PartialTailFresh => {
            let mut h = Sha256::new();
            h.update(&task.raw);
            (None, Some(h))
        }
    };
    Ok(PruneHashOutput {
        pruned: out,
        full_chunk,
        tail_midstate,
    })
}

#[cfg(unix)]
fn split_block_lines_on_64k_grid(
    raw: &[u8],
    scan_start: u64,
    block_offset: u64,
    is_last_block: bool,
    max_line_bytes: usize,
    carry: &mut Vec<u8>,
    carry_offset: &mut u64,
    carry_active: &mut bool,
) -> Result<(Option<(u64, Vec<u8>)>, usize, usize, Option<(u64, Vec<u8>)>), PruneError> {
    let mut carry_line: Option<(u64, Vec<u8>)> = None;
    let mut inner_start = 0usize;
    let mut inner_end = 0usize;
    let mut in_block_line_len = 0usize;
    let mut in_block_line_start = 0usize;

    let mut pos = 0usize;
    while pos < raw.len() {
        let abs_pos = block_offset + pos as u64;
        let rel_from_scan = abs_pos - scan_start;
        let until_grid = PRUNE_READ_BUF_SIZE - (rel_from_scan as usize % PRUNE_READ_BUF_SIZE);
        let slice_end = (pos + until_grid).min(raw.len());
        let chunk = &raw[pos..slice_end];

        let mut cursor = 0usize;
        let at_grid_or_eof = ((block_offset + slice_end as u64 - scan_start)
            % PRUNE_READ_BUF_SIZE as u64
            == 0)
            || (is_last_block && slice_end == raw.len());
        while cursor < chunk.len() {
            if let Some(nl_rel) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let abs_nl = pos + nl;
                let piece = &chunk[cursor..nl];
                if *carry_active {
                    if carry.len() + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(carry.len() + piece.len()));
                    }
                    carry.extend_from_slice(piece);
                    carry_line = Some((*carry_offset, std::mem::take(carry)));
                    *carry_active = false;
                    inner_start = abs_nl + 1;
                    inner_end = abs_nl + 1;
                } else if in_block_line_len > 0 {
                    if in_block_line_len + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(in_block_line_len + piece.len()));
                    }
                    in_block_line_len = 0;
                    inner_end = abs_nl + 1;
                } else {
                    if piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(piece.len()));
                    }
                    inner_end = abs_nl + 1;
                }
                cursor = nl + 1;
            } else {
                let piece = &chunk[cursor..];
                if *carry_active {
                    if at_grid_or_eof && carry.len() + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(carry.len() + piece.len()));
                    }
                    carry.extend_from_slice(piece);
                } else {
                    if in_block_line_len == 0 {
                        in_block_line_start = pos + cursor;
                    }
                    if at_grid_or_eof && in_block_line_len + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(in_block_line_len + piece.len()));
                    }
                    in_block_line_len += piece.len();
                }
                cursor = chunk.len();
            }
        }
        pos = slice_end;
    }

    if *carry_active {
        inner_start = 0;
        inner_end = 0;
    } else if in_block_line_len > 0 {
        carry.extend_from_slice(&raw[in_block_line_start..]);
        *carry_offset = block_offset + in_block_line_start as u64;
        *carry_active = true;
    }

    let final_tail = if is_last_block && *carry_active {
        *carry_active = false;
        Some((*carry_offset, std::mem::take(carry)))
    } else {
        None
    };

    Ok((carry_line, inner_start, inner_end, final_tail))
}

#[cfg(unix)]
fn prune_parallel_single_pass_with_hash<W: Write>(
    file: &File,
    start_offset: u64,
    actual_end: u64,
    max_line_bytes: usize,
    worker_count: usize,
    chunk_size: u64,
    initial_linear: Sha256,
    initial_tail: Sha256,
    out: &mut W,
) -> Result<(Sha256, Vec<[u8; 32]>, Sha256), PruneError> {
    let cancel = AtomicBool::new(false);
    let cancel_ref = &cancel;
    let linear_result: Mutex<Option<Sha256>> = Mutex::new(None);
    let linear_result_ref = &linear_result;
    let mut delta_full_chunks: Vec<[u8; 32]> = Vec::new();
    let mut final_tail_hasher = Sha256::new();
    let mut stream_err: Option<PruneError> = None;

    let queue_bound = (worker_count * 2).clamp(4, 16);

    thread::scope(|s| {
        let (linear_tx, linear_rx) = mpsc::sync_channel::<Arc<Vec<u8>>>(queue_bound);
        let (order_tx, order_rx) =
            mpsc::sync_channel::<mpsc::Receiver<Result<PruneHashOutput, PruneError>>>(queue_bound);

        let mut worker_txs = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let (wtx, wrx) = mpsc::sync_channel::<(
                PruneHashTask,
                mpsc::SyncSender<Result<PruneHashOutput, PruneError>>,
            )>(2);
            worker_txs.push(wtx);
            s.spawn(move || {
                for (task, res_tx) in wrx {
                    if cancel_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let res = execute_prune_hash_task(task, max_line_bytes);
                    let _ = res_tx.send(res);
                }
            });
        }

        // Dedicated linear SHA-256 thread consuming the exact same Arc<Vec<u8>>
        // buffers read once by the reader thread (zero duplicate disk reads).
        s.spawn(move || {
            let mut linear = initial_linear;
            for block in linear_rx {
                if cancel_ref.load(Ordering::Relaxed) {
                    break;
                }
                linear.update(&block);
            }
            if !cancel_ref.load(Ordering::Relaxed) {
                if let Ok(mut guard) = linear_result_ref.lock() {
                    *guard = Some(linear);
                }
            }
        });

        // Single sequential reader thread: reads [start_offset, actual_end) once,
        // aligned to prefix chunk boundaries, and fans out zero-copy Arc blocks.
        s.spawn(move || {
            let mut pos = start_offset;
            let mut block_idx = 0usize;
            let mut carry: Vec<u8> = Vec::new();
            let mut carry_offset = start_offset;
            let mut carry_active = false;
            let align_to_file_chunks = initial_tail.total_len > 0 || start_offset % chunk_size == 0;
            let mut first_tail_opt = Some(initial_tail);

            while pos < actual_end && !cancel_ref.load(Ordering::Relaxed) {
                let offset_in_chunk = if align_to_file_chunks {
                    pos % chunk_size
                } else {
                    (pos - start_offset) % chunk_size
                };
                let until_chunk_end = chunk_size - offset_in_chunk;
                let to_read = (actual_end - pos).min(until_chunk_end) as usize;
                let mut buf = vec![0u8; to_read];
                let read_res = pread_at_unix(file, pos, &mut buf);
                let n = match read_res {
                    Ok(n) => n,
                    Err(e) => {
                        let (rtx, rrx) = mpsc::sync_channel(1);
                        let _ = rtx.send(Err(PruneError::Io(e)));
                        let _ = order_tx.send(rrx);
                        break;
                    }
                };
                if n != to_read {
                    let (rtx, rrx) = mpsc::sync_channel(1);
                    let _ = rtx.send(Err(PruneError::Io(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "file truncated during scan",
                    ))));
                    let _ = order_tx.send(rrx);
                    break;
                }
                let is_last_block = pos + n as u64 == actual_end;
                let split_res = split_block_lines_on_64k_grid(
                    &buf,
                    start_offset,
                    pos,
                    is_last_block,
                    max_line_bytes,
                    &mut carry,
                    &mut carry_offset,
                    &mut carry_active,
                );
                let (carry_line, inner_start, inner_end, final_tail) = match split_res {
                    Ok(v) => v,
                    Err(err) => {
                        let (rtx, rrx) = mpsc::sync_channel(1);
                        let _ = rtx.send(Err(err));
                        let _ = order_tx.send(rrx);
                        break;
                    }
                };

                let chunk_role = if let Some(initial) = first_tail_opt.take() {
                    if initial.total_len > 0 {
                        let completes_chunk = initial.total_len + n as u64 == chunk_size;
                        ChunkHashRole::FromTail {
                            initial,
                            completes_chunk,
                        }
                    } else if n as u64 == chunk_size {
                        ChunkHashRole::FullFresh
                    } else {
                        ChunkHashRole::PartialTailFresh
                    }
                } else if n as u64 == chunk_size {
                    ChunkHashRole::FullFresh
                } else {
                    ChunkHashRole::PartialTailFresh
                };

                let raw_arc = Arc::new(buf);
                if linear_tx.send(Arc::clone(&raw_arc)).is_err() {
                    break;
                }

                let task = PruneHashTask {
                    raw: raw_arc,
                    carry_line,
                    inner_start,
                    inner_end,
                    block_file_offset: pos,
                    final_tail,
                    chunk_role,
                };
                let (rtx, rrx) = mpsc::sync_channel(1);
                let target_worker = block_idx % worker_txs.len();
                if worker_txs[target_worker].send((task, rtx)).is_err() {
                    break;
                }
                if order_tx.send(rrx).is_err() {
                    break;
                }

                pos += n as u64;
                block_idx += 1;
            }
            drop(linear_tx);
            drop(worker_txs);
            drop(order_tx);
        });

        for rrx in order_rx {
            match rrx.recv() {
                Ok(Ok(block_out)) => {
                    if !block_out.pruned.is_empty() {
                        if let Err(e) = out.write_all(&block_out.pruned) {
                            stream_err = Some(PruneError::Io(e));
                            cancel_ref.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                    if let Some(digest) = block_out.full_chunk {
                        delta_full_chunks.push(digest);
                        final_tail_hasher = Sha256::new();
                    } else if let Some(tail) = block_out.tail_midstate {
                        final_tail_hasher = tail;
                    }
                }
                Ok(Err(err)) => {
                    stream_err = Some(err);
                    cancel_ref.store(true, Ordering::Relaxed);
                    break;
                }
                Err(_) => {
                    stream_err = Some(PruneError::Io(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "prune worker terminated unexpectedly",
                    )));
                    cancel_ref.store(true, Ordering::Relaxed);
                    break;
                }
            }
        }
        // Drop order_rx (if loop broke early) before scope joins workers.
    });

    if let Some(err) = stream_err {
        return Err(err);
    }
    let linear = linear_result
        .into_inner()
        .ok()
        .flatten()
        .ok_or_else(|| {
            PruneError::Io(io::Error::new(
                io::ErrorKind::Other,
                "linear SHA-256 worker did not produce a digest",
            ))
        })?;
    Ok((linear, delta_full_chunks, final_tail_hasher))
}

struct PruneTranscriptOptions<'a> {
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    threads: usize,
    emit_hash: bool,
    chunk_size: u64,
    initial_linear_midstate: Option<&'a str>,
    initial_tail_midstate: Option<&'a str>,
}

fn cmd_prune_transcript(
    file_path: &str,
    opts: PruneTranscriptOptions<'_>,
) -> Result<(), PruneError> {
    if (opts.emit_hash || opts.initial_tail_midstate.is_some())
        && !is_valid_prefix_chunk_size(opts.chunk_size)
    {
        return Err(PruneError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid chunk size",
        )));
    }

    let initial_linear = if let Some(spec) = opts.initial_linear_midstate {
        let parsed = Sha256::from_midstate(spec).ok_or_else(|| {
            PruneError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid initial linear midstate",
            ))
        })?;
        if parsed.total_len != opts.start_offset {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "initial linear midstate length does not match start_offset",
            )));
        }
        parsed
    } else {
        Sha256::new()
    };

    let initial_tail = if let Some(spec) = opts.initial_tail_midstate {
        let parsed = Sha256::from_midstate(spec).ok_or_else(|| {
            PruneError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid initial tail midstate",
            ))
        })?;
        let expected_tail_len = opts.start_offset % opts.chunk_size;
        if parsed.total_len != expected_tail_len {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "initial tail midstate length does not match start_offset % chunk_size",
            )));
        }
        parsed
    } else {
        Sha256::new()
    };

    let include_chunk_root = opts.start_offset == 0
        && opts.initial_linear_midstate.is_none()
        && opts.initial_tail_midstate.is_none();

    let path = Path::new(file_path);
    let (mut file, meta) = match open_regular_nofollow(path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::NotFound,
                "not a regular file",
            )));
        }
        SafeOpen::Fallback => {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unable to open file safely",
            )));
        }
    };

    let file_len = meta.len();
    let before_mtime = meta.modified().ok();
    let actual_end = opts.end_offset.min(file_len);
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());

    let check_snapshot_stable = |f: &File| -> bool {
        let Some(before_m) = before_mtime else {
            return false;
        };
        f.metadata()
            .ok()
            .and_then(|after| {
                let after_m = after.modified().ok()?;
                Some(after.len() == file_len && after_m == before_m)
            })
            .unwrap_or(false)
    };

    if actual_end <= opts.start_offset {
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":0,\"endsWithNewline\":false}}"
        )?;
        if opts.emit_hash {
            let stable = check_snapshot_stable(&file);
            write_prune_hash_trailer(
                &mut out,
                &initial_linear,
                opts.chunk_size,
                &[],
                &initial_tail,
                include_chunk_root,
                actual_end,
                stable,
            )?;
        }
        out.flush()?;
        return Ok(());
    }

    let expected_bytes = actual_end - opts.start_offset;

    #[cfg(unix)]
    {
        let mut last = [0u8; 1];
        let last_n = pread_at_unix(&file, actual_end - 1, &mut last)?;
        if last_n != 1 {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated before scan",
            )));
        }
        let ends_with_newline = last[0] == b'\n';
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{}}}",
            expected_bytes, ends_with_newline
        )?;

        if opts.emit_hash {
            let can_parallel_hash = expected_bytes >= 1024 * 1024
                && opts.threads > 1
                && opts.chunk_size >= 64 * 1024
                && opts.chunk_size <= 4 * 1024 * 1024;
            if can_parallel_hash {
                let worker_count = opts.threads.clamp(2, 8);
                let (linear, delta_chunks, final_tail) = prune_parallel_single_pass_with_hash(
                    &file,
                    opts.start_offset,
                    actual_end,
                    opts.max_line_bytes,
                    worker_count,
                    opts.chunk_size,
                    initial_linear,
                    initial_tail,
                    &mut out,
                )?;
                let stable = check_snapshot_stable(&file);
                write_prune_hash_trailer(
                    &mut out,
                    &linear,
                    opts.chunk_size,
                    &delta_chunks,
                    &final_tail,
                    include_chunk_root,
                    actual_end,
                    stable,
                )?;
            } else {
                let mut linear = initial_linear;
                let mut chunks = ChunkHashAccumulator::new(opts.chunk_size, initial_tail);
                prune_sequential_streaming(
                    &mut file,
                    opts.start_offset,
                    actual_end,
                    opts.max_line_bytes,
                    &mut out,
                    Some((&mut linear, &mut chunks)),
                )?;
                let stable = check_snapshot_stable(&file);
                write_prune_hash_trailer(
                    &mut out,
                    &linear,
                    opts.chunk_size,
                    &chunks.full_chunks,
                    &chunks.current,
                    include_chunk_root,
                    actual_end,
                    stable,
                )?;
            }
            out.flush()?;
            return Ok(());
        }

        let worker_count = if expected_bytes >= 1024 * 1024 && opts.threads > 1 {
            opts.threads.clamp(2, 8)
        } else {
            1
        };

        let mut bounds = Vec::with_capacity(worker_count + 1);
        bounds.push(opts.start_offset);
        if worker_count > 1 {
            for t in 1..worker_count {
                let approx =
                    opts.start_offset + (expected_bytes / worker_count as u64) * t as u64;
                if approx <= *bounds.last().unwrap() || approx >= actual_end {
                    continue;
                }
                if let Some(split) = find_next_newline_at(&file, approx, actual_end)? {
                    if split > *bounds.last().unwrap() && split < actual_end {
                        bounds.push(split);
                    }
                }
            }
        }
        bounds.push(actual_end);

        let file_ref = &file;
        if bounds.len() <= 2 {
            prune_partition_unix_with_sink(
                file_ref,
                opts.start_offset,
                bounds[0],
                bounds[1],
                opts.max_line_bytes,
                |chunk| {
                    out.write_all(&chunk)?;
                    Ok(true)
                },
            )?;
            out.flush()?;
            return Ok(());
        }

        let mut stream_err: Option<PruneError> = None;
        thread::scope(|s| {
            let mut receivers = Vec::with_capacity(bounds.len() - 1);
            for w in bounds.windows(2) {
                let (ps, pe) = (w[0], w[1]);
                let (tx, rx) =
                    mpsc::sync_channel::<Result<Vec<u8>, PruneError>>(PRUNE_CHANNEL_BOUND);
                receivers.push(rx);
                s.spawn(move || {
                    let res = prune_partition_unix_with_sink(
                        file_ref,
                        opts.start_offset,
                        ps,
                        pe,
                        opts.max_line_bytes,
                        |chunk| Ok(tx.send(Ok(chunk)).is_ok()),
                    );
                    if let Err(err) = res {
                        let _ = tx.send(Err(err));
                    }
                });
            }

            'outer: for rx in &receivers {
                for msg in rx.iter() {
                    match msg {
                        Ok(chunk) => {
                            if let Err(e) = out.write_all(&chunk) {
                                stream_err = Some(PruneError::Io(e));
                                break 'outer;
                            }
                        }
                        Err(err) => {
                            stream_err = Some(err);
                            break 'outer;
                        }
                    }
                }
            }
            // Drop all receivers before leaving thread::scope so any worker
            // blocked on a bounded sync_channel unblocks immediately.
            drop(receivers);
        });
        if let Some(err) = stream_err {
            return Err(err);
        }
        out.flush()?;
        Ok(())
    }

    #[cfg(not(unix))]
    {
        let _ = opts.threads;
        let mut last = [0u8; 1];
        file.seek(SeekFrom::Start(actual_end - 1))?;
        let last_n = file.read(&mut last)?;
        if last_n != 1 {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated before scan",
            )));
        }
        let ends_with_newline = last[0] == b'\n';
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{}}}",
            expected_bytes, ends_with_newline
        )?;
        if opts.emit_hash {
            let mut linear = initial_linear;
            let mut chunks = ChunkHashAccumulator::new(opts.chunk_size, initial_tail);
            prune_sequential_streaming(
                &mut file,
                opts.start_offset,
                actual_end,
                opts.max_line_bytes,
                &mut out,
                Some((&mut linear, &mut chunks)),
            )?;
            let stable = check_snapshot_stable(&file);
            write_prune_hash_trailer(
                &mut out,
                &linear,
                opts.chunk_size,
                &chunks.full_chunks,
                &chunks.current,
                include_chunk_root,
                actual_end,
                stable,
            )?;
        } else {
            prune_sequential_streaming(
                &mut file,
                opts.start_offset,
                actual_end,
                opts.max_line_bytes,
                &mut out,
                None,
            )?;
        }
        out.flush()?;
        Ok(())
    }
}

// ---------- Subcommand: verify-prefix ----------

#[cfg(unix)]
fn hash_single_range_unix(
    file: &File,
    start: u64,
    end: u64,
    buf: &mut [u8],
) -> io::Result<[u8; 32]> {
    let mut h = Sha256::new();
    let mut pos = start;
    while pos < end {
        let to_read = (end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n != to_read {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        h.update(&buf[..n]);
        pos += n as u64;
    }
    Ok(h.finalize())
}

#[cfg(all(unix, target_arch = "x86_64"))]
fn hash_eight_full_chunks_avx2_unix(
    file: &File,
    first_chunk_idx: usize,
    chunk_size: u64,
    step_bufs: &mut [Vec<u8>; 8],
) -> io::Result<[[u8; 32]; 8]> {
    let mut states = [SHA256_IV; 8];
    let step = step_bufs[0].len();
    let mut off = 0u64;
    while off < chunk_size {
        let to_read = (chunk_size - off).min(step as u64) as usize;
        for lane in 0..8 {
            let base = (first_chunk_idx + lane) as u64 * chunk_size + off;
            let n = pread_at_unix(file, base, &mut step_bufs[lane][..to_read])?;
            if n != to_read {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during prefix verification",
                ));
            }
        }
        let refs: [&[u8]; 8] = [
            &step_bufs[0][..to_read],
            &step_bufs[1][..to_read],
            &step_bufs[2][..to_read],
            &step_bufs[3][..to_read],
            &step_bufs[4][..to_read],
            &step_bufs[5][..to_read],
            &step_bufs[6][..to_read],
            &step_bufs[7][..to_read],
        ];
        unsafe { sha256_compress_avx2_8way(&mut states, refs) };
        off += to_read as u64;
    }
    // Every full chunk has identical byte length `chunk_size` (a multiple of 64),
    // so every lane shares the exact same single 64-byte SHA-256 final padding block.
    let mut pad = [0u8; 64];
    pad[0] = 0x80;
    pad[56..64].copy_from_slice(&(chunk_size.wrapping_mul(8)).to_be_bytes());
    let mut digests = [[0u8; 32]; 8];
    for lane in 0..8 {
        sha256_compress_scalar(&mut states[lane], &pad);
        for (w_idx, &word) in states[lane].iter().enumerate() {
            digests[lane][w_idx * 4..w_idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
    }
    Ok(digests)
}

#[cfg(unix)]
fn compute_all_chunk_hashes_parallel_unix(
    file: &File,
    prefix_size: u64,
    chunk_size: u64,
    threads: usize,
) -> io::Result<(Vec<[u8; 32]>, Option<[u8; 32]>)> {
    let full_chunks = (prefix_size / chunk_size) as usize;
    let tail_len = (prefix_size % chunk_size) as usize;
    let total_chunks = full_chunks + usize::from(tail_len > 0);
    let mut digests = vec![[0u8; 32]; total_chunks];
    let io_failed = AtomicBool::new(false);
    let io_failed_ref = &io_failed;

    #[cfg(target_arch = "x86_64")]
    let use_avx2_8way = full_chunks >= 8
        && !(std::is_x86_feature_detected!("sha") && std::is_x86_feature_detected!("sse4.1"))
        && std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2_8way = false;

    let worker_count = threads.clamp(1, 16);

    #[cfg(target_arch = "x86_64")]
    if use_avx2_8way {
        let group_count = full_chunks / 8;
        let avx_chunks = group_count * 8;
        let next_group = AtomicUsize::new(0);
        let next_group_ref = &next_group;
        let group_threads = worker_count.min(group_count.max(1));
        let (avx_slice, rem_slice) = digests.split_at_mut(avx_chunks);
        let group_slots: Vec<Mutex<&mut [[u8; 32]]>> =
            avx_slice.chunks_mut(8).map(Mutex::new).collect();
        let group_slots_ref = &group_slots;
        let step_size = (chunk_size as usize).min(64 * 1024);

        thread::scope(|s| {
            // Also hash any remaining <8 full chunks + tail concurrently.
            if !rem_slice.is_empty() {
                s.spawn(move || {
                    let mut buf = vec![0u8; 256 * 1024];
                    for (local_i, slot) in rem_slice.iter_mut().enumerate() {
                        if io_failed_ref.load(Ordering::Relaxed) {
                            return;
                        }
                        let c_idx = avx_chunks + local_i;
                        let c_start = c_idx as u64 * chunk_size;
                        let c_end = (c_start + chunk_size).min(prefix_size);
                        match hash_single_range_unix(file, c_start, c_end, &mut buf) {
                            Ok(d) => *slot = d,
                            Err(_) => {
                                io_failed_ref.store(true, Ordering::Relaxed);
                                return;
                            }
                        }
                    }
                });
            }

            for _ in 0..group_threads {
                s.spawn(move || {
                    let mut step_bufs: [Vec<u8>; 8] =
                        std::array::from_fn(|_| vec![0u8; step_size]);
                    loop {
                        if io_failed_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let g = next_group_ref.fetch_add(1, Ordering::Relaxed);
                        if g >= group_count {
                            break;
                        }
                        match hash_eight_full_chunks_avx2_unix(
                            file,
                            g * 8,
                            chunk_size,
                            &mut step_bufs,
                        ) {
                            Ok(eight) => {
                                if let Ok(mut guard) = group_slots_ref[g].lock() {
                                    guard.copy_from_slice(&eight);
                                }
                            }
                            Err(_) => {
                                io_failed_ref.store(true, Ordering::Relaxed);
                                break;
                            }
                        }
                    }
                });
            }
        });

        if io_failed.load(Ordering::Relaxed) {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        let tail = if tail_len > 0 { digests.pop() } else { None };
        return Ok((digests, tail));
    }

    if !use_avx2_8way {
        let actual_workers = worker_count.min(total_chunks.max(1));
        if actual_workers <= 1 {
            let mut buf = vec![0u8; 256 * 1024];
            for (c_idx, slot) in digests.iter_mut().enumerate() {
                let c_start = c_idx as u64 * chunk_size;
                let c_end = (c_start + chunk_size).min(prefix_size);
                *slot = hash_single_range_unix(file, c_start, c_end, &mut buf)?;
            }
        } else {
            let per = (total_chunks + actual_workers - 1) / actual_workers;
            thread::scope(|s| {
                let mut offset_idx = 0usize;
                for slice in digests.chunks_mut(per) {
                    let start_idx = offset_idx;
                    offset_idx += slice.len();
                    s.spawn(move || {
                        let mut buf = vec![0u8; 256 * 1024];
                        for (local_i, slot) in slice.iter_mut().enumerate() {
                            if io_failed_ref.load(Ordering::Relaxed) {
                                return;
                            }
                            let c_idx = start_idx + local_i;
                            let c_start = c_idx as u64 * chunk_size;
                            let c_end = (c_start + chunk_size).min(prefix_size);
                            match hash_single_range_unix(file, c_start, c_end, &mut buf) {
                                Ok(d) => *slot = d,
                                Err(_) => {
                                    io_failed_ref.store(true, Ordering::Relaxed);
                                    return;
                                }
                            }
                        }
                    });
                }
            });
            if io_failed.load(Ordering::Relaxed) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during prefix verification",
                ));
            }
        }
    }

    let tail = if tail_len > 0 { digests.pop() } else { None };
    Ok((digests, tail))
}

fn hash_prefix_sequential(
    file: &mut File,
    prefix_size: u64,
    chunk_size: u64,
    compute_linear: bool,
) -> io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> {
    file.seek(SeekFrom::Start(0))?;
    let mut linear = Sha256::new();
    let mut chunks = ChunkHashAccumulator::new(chunk_size, Sha256::new());
    let mut buf = vec![0u8; 256 * 1024];
    let mut rem = prefix_size;
    while rem > 0 {
        let to_read = rem.min(buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut buf[..to_read])?;
        if n != to_read {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        if compute_linear {
            linear.update(&buf[..n]);
        }
        chunks.update(&buf[..n]);
        rem -= n as u64;
    }
    Ok((linear, chunks.full_chunks, chunks.current))
}

fn cmd_verify_prefix(
    file_path: &str,
    prefix_size: u64,
    chunk_size: u64,
    expected_chunk_root: Option<&str>,
    expected_sha256: Option<&str>,
    require_trailing_newline: bool,
    threads: usize,
) -> io::Result<()> {
    if !is_valid_prefix_chunk_size(chunk_size) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid chunk size",
        ));
    }
    if expected_chunk_root.is_none() == expected_sha256.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "verify-prefix requires exactly one of --expected-chunk-root or --expected-sha256",
        ));
    }
    let expected_root_bytes = match expected_chunk_root {
        Some(hex) if hex.len() == 64 => Some(hex_decode(hex).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "invalid expected-chunk-root hex")
        })?),
        Some(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid expected-chunk-root length",
            ));
        }
        None => None,
    };
    let expected_sha_bytes = match expected_sha256 {
        Some(hex) if hex.len() == 64 => Some(hex_decode(hex).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "invalid expected-sha256 hex")
        })?),
        Some(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid expected-sha256 length",
            ));
        }
        None => None,
    };

    let path = Path::new(file_path);
    let (mut file, meta) = match open_regular_nofollow(path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "not a regular file",
            ));
        }
        SafeOpen::Fallback => {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unable to open file safely",
            ));
        }
    };

    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());

    if prefix_size == 0 || meta.len() < prefix_size {
        writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
        out.flush()?;
        return Ok(());
    }

    if require_trailing_newline {
        let mut last = [0u8; 1];
        #[cfg(unix)]
        let n = pread_at_unix(&file, prefix_size - 1, &mut last)?;
        #[cfg(not(unix))]
        let n = {
            file.seek(SeekFrom::Start(prefix_size - 1))?;
            file.read(&mut last)?
        };
        if n != 1 || last[0] != b'\n' {
            writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
            out.flush()?;
            return Ok(());
        }
    }

    // Mode A: multi-threaded chunked SHA-256 verification
    if let Some(expected_root) = expected_root_bytes {
        #[cfg(unix)]
        let computed = compute_all_chunk_hashes_parallel_unix(
            &file,
            prefix_size,
            chunk_size,
            threads,
        );
        #[cfg(not(unix))]
        let computed = {
            let _ = threads;
            hash_prefix_sequential(&mut file, prefix_size, chunk_size, false).map(
                |(_, full_chunks, tail_hasher)| {
                    let tail = if tail_hasher.total_len > 0 {
                        Some(tail_hasher.finalize())
                    } else {
                        None
                    };
                    (full_chunks, tail)
                },
            )
        };

        let matched = match computed {
            Ok((full_chunks, tail_digest)) => {
                let actual_root = compute_chunk_root(
                    chunk_size,
                    prefix_size,
                    &full_chunks,
                    tail_digest.as_ref(),
                );
                constant_time_eq(&actual_root, &expected_root)
            }
            Err(_) => false,
        };
        writeln!(out, "{{\"version\":1,\"matched\":{}}}", matched)?;
        out.flush()?;
        return Ok(());
    }

    // Mode B: linear SHA-256 verification that also returns upgrade chunk/midstate metadata.
    // On Unix with multiple threads, fan zero-copy chunk blocks to parallel chunk hashers
    // alongside the linear SHA-256 thread so upgrading a legacy base avoids paying 2x single-core CPU.
    let expected_sha = expected_sha_bytes.unwrap();
    #[cfg(unix)]
    let upgrade_res: io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> = if prefix_size >= chunk_size
        && threads > 1
        && chunk_size >= 64 * 1024
        && chunk_size <= 4 * 1024 * 1024
    {
        let worker_count = threads.clamp(2, 8);
        let queue_bound = (worker_count * 2).clamp(4, 16);
        let linear_out: Mutex<Option<Sha256>> = Mutex::new(None);
        let linear_out_ref = &linear_out;
        let cancel = AtomicBool::new(false);
        let cancel_ref = &cancel;
        let mut full_chunks: Vec<[u8; 32]> = Vec::new();
        let mut tail_hasher = Sha256::new();
        let mut read_err: Option<io::Error> = None;

        thread::scope(|s| {
            let (linear_tx, linear_rx) = mpsc::sync_channel::<Arc<Vec<u8>>>(queue_bound);
            let (order_tx, order_rx) =
                mpsc::sync_channel::<mpsc::Receiver<io::Result<(Option<[u8; 32]>, Option<Sha256>)>>>(
                    queue_bound,
                );
            let mut worker_txs = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                let (wtx, wrx) = mpsc::sync_channel::<(
                    Arc<Vec<u8>>,
                    bool,
                    mpsc::SyncSender<io::Result<(Option<[u8; 32]>, Option<Sha256>)>>,
                )>(2);
                worker_txs.push(wtx);
                s.spawn(move || {
                    for (block, is_full, rtx) in wrx {
                        if cancel_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let mut h = Sha256::new();
                        h.update(&block);
                        let res = if is_full {
                            Ok((Some(h.finalize()), None))
                        } else {
                            Ok((None, Some(h)))
                        };
                        let _ = rtx.send(res);
                    }
                });
            }
            s.spawn(move || {
                let mut h = Sha256::new();
                for block in linear_rx {
                    if cancel_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    h.update(&block);
                }
                if !cancel_ref.load(Ordering::Relaxed) {
                    if let Ok(mut guard) = linear_out_ref.lock() {
                        *guard = Some(h);
                    }
                }
            });
            let file_ref = &file;
            s.spawn(move || {
                let mut pos = 0u64;
                let mut idx = 0usize;
                while pos < prefix_size && !cancel_ref.load(Ordering::Relaxed) {
                    let to_read = (prefix_size - pos).min(chunk_size) as usize;
                    let mut buf = vec![0u8; to_read];
                    match pread_at_unix(file_ref, pos, &mut buf) {
                        Ok(n) if n == to_read => {
                            let arc = Arc::new(buf);
                            if linear_tx.send(Arc::clone(&arc)).is_err() {
                                break;
                            }
                            let is_full = to_read as u64 == chunk_size;
                            let (rtx, rrx) = mpsc::sync_channel(1);
                            let target_worker = idx % worker_txs.len();
                            if worker_txs[target_worker].send((arc, is_full, rtx)).is_err() {
                                break;
                            }
                            if order_tx.send(rrx).is_err() {
                                break;
                            }
                            pos += n as u64;
                            idx += 1;
                        }
                        Ok(_) => {
                            let (rtx, rrx) = mpsc::sync_channel(1);
                            let _ = rtx.send(Err(io::Error::new(
                                io::ErrorKind::UnexpectedEof,
                                "file truncated during prefix verification",
                            )));
                            let _ = order_tx.send(rrx);
                            break;
                        }
                        Err(e) => {
                            let (rtx, rrx) = mpsc::sync_channel(1);
                            let _ = rtx.send(Err(e));
                            let _ = order_tx.send(rrx);
                            break;
                        }
                    }
                }
                drop(linear_tx);
                drop(worker_txs);
                drop(order_tx);
            });

            for rrx in order_rx {
                match rrx.recv() {
                    Ok(Ok((Some(d), _))) => {
                        full_chunks.push(d);
                        tail_hasher = Sha256::new();
                    }
                    Ok(Ok((None, Some(t)))) => {
                        tail_hasher = t;
                    }
                    Ok(Ok((None, None))) => {}
                    Ok(Err(e)) => {
                        read_err = Some(e);
                        cancel_ref.store(true, Ordering::Relaxed);
                        break;
                    }
                    Err(_) => {
                        read_err = Some(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "verify worker terminated unexpectedly",
                        ));
                        cancel_ref.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
        });

        if let Some(e) = read_err {
            Err(e)
        } else if let Some(linear) = linear_out.into_inner().ok().flatten() {
            Ok((linear, full_chunks, tail_hasher))
        } else {
            Err(io::Error::new(
                io::ErrorKind::Other,
                "linear SHA-256 worker did not produce a digest",
            ))
        }
    } else {
        hash_prefix_sequential(&mut file, prefix_size, chunk_size, true)
    };
    #[cfg(not(unix))]
    let upgrade_res: io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> = {
        let _ = threads;
        hash_prefix_sequential(&mut file, prefix_size, chunk_size, true)
    };

    let (linear, full_chunks, tail_hasher) = match upgrade_res {
        Ok(v) => v,
        Err(_) => {
            writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
            out.flush()?;
            return Ok(());
        }
    };
    let actual_sha = linear.clone().finalize();
    if !constant_time_eq(&actual_sha, &expected_sha) {
        writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
        out.flush()?;
        return Ok(());
    }
    let tail_digest = if tail_hasher.total_len > 0 {
        Some(tail_hasher.clone().finalize())
    } else {
        None
    };
    let root_hex = hex_encode(&compute_chunk_root(
        chunk_size,
        prefix_size,
        &full_chunks,
        tail_digest.as_ref(),
    ));
    writeln!(
        out,
        "{{\"version\":1,\"matched\":true,\"linearMidstate\":\"{}\",\"chunkSize\":{},\"fullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"chunkRoot\":\"{}\"}}",
        linear.export_midstate(),
        chunk_size,
        encode_chunk_hashes_hex(&full_chunks),
        tail_hasher.export_midstate(),
        root_hex
    )?;
    out.flush()
}

// ---------- Subcommand: search-sessions ----------

const SEARCH_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_SEARCH_LINE_BYTES: usize = 64 * 1024 * 1024;
const PREFILTER_MAX_NEEDLE_BYTES: usize = 64;
#[cfg(unix)]
const SEARCH_PARALLEL_FILE_MIN_BYTES: u64 = 8 * 1024 * 1024;
#[cfg(unix)]
const SEARCH_PROBE_BYTES: u64 = 2 * 1024 * 1024;
#[cfg(unix)]
const SEARCH_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const USER_PROMPT_SUBMIT_CONTEXT_OPEN: &str = "<qwen:user-prompt-submit-context>";
const USER_PROMPT_SUBMIT_CONTEXT_CLOSE: &str = "</qwen:user-prompt-submit-context>";

#[inline(always)]
fn is_js_whitespace(c: char) -> bool {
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

fn fold_js_string_into(text: &str, out: &mut String, pending_space: &mut bool) {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C) {
                if !out.is_empty() {
                    *pending_space = true;
                }
            } else {
                if *pending_space {
                    out.push(' ');
                    *pending_space = false;
                }
                out.push(b.to_ascii_lowercase() as char);
            }
            i += 1;
        } else {
            let rest = &text[i..];
            let Some(ch) = rest.chars().next() else {
                break;
            };
            i += ch.len_utf8();
            if is_js_whitespace(ch) {
                if !out.is_empty() {
                    *pending_space = true;
                }
            } else {
                if *pending_space {
                    out.push(' ');
                    *pending_space = false;
                }
                for lc in ch.to_lowercase() {
                    out.push(if lc == 'ς' { 'σ' } else { lc });
                }
            }
        }
    }
}

fn normalize_search_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut pending_space = false;
    fold_js_string_into(raw, &mut out, &mut pending_space);
    out
}

fn is_user_prompt_submit_context_part_text(text: &str) -> bool {
    let trimmed = text.trim_matches(is_js_whitespace);
    let prefix = "<qwen:user-prompt-submit-context>\n";
    let suffix = "\n</qwen:user-prompt-submit-context>";
    if !trimmed.starts_with(prefix) || !trimmed.ends_with(suffix) {
        return false;
    }
    let body = if trimmed.len() <= prefix.len() + suffix.len() {
        ""
    } else {
        &trimmed[prefix.len()..trimmed.len() - suffix.len()]
    };
    !body.contains(USER_PROMPT_SUBMIT_CONTEXT_OPEN)
        && !body.contains(USER_PROMPT_SUBMIT_CONTEXT_CLOSE)
}

fn trim_js_line_bytes(raw: &[u8]) -> Option<&[u8]> {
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
fn has_zero_byte(x: u64) -> bool {
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080 != 0
}

#[inline(always)]
fn eq_byte_mask_u64(w: u64, splat: u64) -> u64 {
    let x = w ^ splat;
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080
}

/// Finds the next `"`, `\`, or control byte `< 0x20` inside a JSON string using 8-byte SWAR.
#[inline(always)]
fn find_json_string_special(b: &[u8], mut i: usize) -> usize {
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

#[inline(always)]
fn find_byte_swar(b: &[u8], mut i: usize, target: u8) -> Option<usize> {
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
fn find_quote_backslash_or_e2(b: &[u8], mut i: usize) -> usize {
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
fn find_quote_or_backslash(b: &[u8], mut i: usize) -> usize {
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

#[inline(always)]
fn find_line_break(b: &[u8], mut i: usize) -> usize {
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

#[inline(always)]
fn find_last_line_break(b: &[u8]) -> Option<usize> {
    const LF_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A;
    const CR_MASK: u64 = 0x0D0D_0D0D_0D0D_0D0D;
    let mut i = b.len();
    while i >= 8 {
        let s = i - 8;
        let chunk = u64::from_ne_bytes([
            b[s], b[s + 1], b[s + 2], b[s + 3], b[s + 4], b[s + 5], b[s + 6], b[s + 7],
        ]);
        if has_zero_byte(chunk ^ LF_MASK) || has_zero_byte(chunk ^ CR_MASK) {
            break;
        }
        i = s;
    }
    while i > 0 {
        i -= 1;
        let c = b[i];
        if c == b'\n' || c == b'\r' {
            return Some(i);
        }
    }
    None
}

// ---------- Sound Byte-Level Prefilter (Zero False Negatives) ----------

/// Exhaustively verified across all 1,114,112 Unicode code points against V8
/// `toLowerCase()` + `ς → σ`: no distinct code point folds into these ranges,
/// and no non-`\u` JSON escape can synthesize printable ASCII outside `"`, `\`, `/`.
#[inline]
fn is_safe_prefilter_char(c: char) -> bool {
    if c.is_ascii() {
        let b = c as u8;
        return (0x21..=0x7E).contains(&b) && b != b'"' && b != b'\\' && b != b'/';
    }
    let cp = c as u32;
    matches!(
        cp,
        0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7A3
            | 0x1F300..=0x1FAFF
    )
}

#[inline]
fn prefilter_byte_rarity(b: u8) -> usize {
    if b >= 0x80 {
        return 100;
    }
    match b {
        b'e' | b't' | b'a' | b'o' | b'i' | b'n' | b's' | b'r' => 10,
        b'u' | b'c' | b'l' | b'd' | b'h' => 22,
        b'a'..=b'z' => 42,
        _ => 65,
    }
}

#[inline(always)]
fn matches_needle_at(hay: &[u8], start: usize, needle: &[u8], is_alpha: &[bool]) -> bool {
    let nlen = needle.len();
    if start + nlen > hay.len() {
        return false;
    }
    let slice = &hay[start..start + nlen];
    for j in 0..nlen {
        let b = slice[j];
        let want = needle[j];
        if is_alpha[j] {
            if (b | 0x20) != want {
                return false;
            }
        } else if b != want {
            return false;
        }
    }
    true
}

fn prefilter_may_match_scalar(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    has_i: bool,
    has_k: bool,
) -> bool {
    let len = hay.len();
    let nlen = needle.len();
    let n0 = needle[0];
    let n0_alpha = is_alpha[0];
    let mut i = 0usize;
    while i < len {
        let b = hay[i];
        if b == b'\\' && i + 1 < len && hay[i + 1] == b'u' {
            return true;
        }
        if has_i && b == 0xC4 && i + 1 < len && hay[i + 1] == 0xB0 {
            return true;
        }
        if has_k && b == 0xE2 && i + 2 < len && hay[i + 1] == 0x84 && hay[i + 2] == 0xAA {
            return true;
        }
        let head_ok = if n0_alpha { (b | 0x20) == n0 } else { b == n0 };
        if head_ok && i + nlen <= len && matches_needle_at(hay, i, needle, is_alpha) {
            return true;
        }
        i += 1;
    }
    false
}

fn prefilter_may_match_swar(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    anchor0: usize,
    has_i: bool,
    has_k: bool,
) -> bool {
    let len = hay.len();
    let nlen = needle.len();
    if len < 8 {
        return prefilter_may_match_scalar(hay, needle, is_alpha, has_i, has_k);
    }

    const BS_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const U_MASK: u64 = 0x7575_7575_7575_7575;
    const OR20: u64 = 0x2020_2020_2020_2020;
    const C4_MASK: u64 = 0xC4C4_C4C4_C4C4_C4C4;
    const B0_MASK: u64 = 0xB0B0_B0B0_B0B0_B0B0;
    const E2_MASK: u64 = 0xE2E2_E2E2_E2E2_E2E2;
    const B84_MASK: u64 = 0x8484_8484_8484_8484;

    let a0_splat = u64::from_le_bytes([needle[anchor0]; 8]);
    let a0_alpha = is_alpha[anchor0];
    let has_pair = nlen >= 2;
    let a1_splat = if has_pair {
        u64::from_le_bytes([needle[anchor0 + 1]; 8])
    } else {
        0
    };
    let a1_alpha = if has_pair { is_alpha[anchor0 + 1] } else { false };

    let mut prev_bs = false;
    let mut prev_a0 = false;
    let mut prev_c4 = false;
    let mut prev_e2 = false;
    let mut i = 0usize;

    while i + 8 <= len {
        let w = u64::from_le_bytes([
            hay[i], hay[i + 1], hay[i + 2], hay[i + 3], hay[i + 4], hay[i + 5], hay[i + 6],
            hay[i + 7],
        ]);

        let m_bs = eq_byte_mask_u64(w, BS_MASK);
        let m_u = eq_byte_mask_u64(w, U_MASK);
        if ((m_bs << 8) | if prev_bs { 0x80 } else { 0 }) & m_u != 0 {
            return true;
        }
        prev_bs = (m_bs >> 56) != 0;

        if has_i {
            let m_c4 = eq_byte_mask_u64(w, C4_MASK);
            let m_b0 = eq_byte_mask_u64(w, B0_MASK);
            if ((m_c4 << 8) | if prev_c4 { 0x80 } else { 0 }) & m_b0 != 0 {
                return true;
            }
            prev_c4 = (m_c4 >> 56) != 0;
        }

        if has_k {
            let m_e2 = eq_byte_mask_u64(w, E2_MASK);
            let m_84 = eq_byte_mask_u64(w, B84_MASK);
            let mut mk = ((m_e2 << 8) | if prev_e2 { 0x80 } else { 0 }) & m_84;
            prev_e2 = (m_e2 >> 56) != 0;
            while mk != 0 {
                let lane = (mk.trailing_zeros() / 8) as usize;
                let pos84 = i + lane;
                if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                    return true;
                }
                mk &= mk - 1;
            }
        }

        let w0 = if a0_alpha { w | OR20 } else { w };
        let m0 = eq_byte_mask_u64(w0, a0_splat);
        if !has_pair {
            if m0 != 0 {
                return true;
            }
        } else {
            let w1 = if a1_alpha { w | OR20 } else { w };
            let m1 = eq_byte_mask_u64(w1, a1_splat);
            let mut mp = ((m0 << 8) | if prev_a0 { 0x80 } else { 0 }) & m1;
            prev_a0 = (m0 >> 56) != 0;
            while mp != 0 {
                let lane = (mp.trailing_zeros() / 8) as usize;
                let pos1 = i + lane;
                if pos1 >= anchor0 + 1 {
                    let cand = pos1 - (anchor0 + 1);
                    if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                        return true;
                    }
                }
                mp &= mp - 1;
            }
        }

        i += 8;
    }

    let overlap = nlen.max(3) - 1;
    let tail_start = i.saturating_sub(overlap);
    prefilter_may_match_scalar(&hay[tail_start..], needle, is_alpha, has_i, has_k)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn prefilter_may_match_avx2(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    anchor0: usize,
    has_i: bool,
    has_k: bool,
) -> bool {
    use std::arch::x86_64::*;

    let len = hay.len();
    let nlen = needle.len();
    if len < 32 {
        return prefilter_may_match_swar(hay, needle, is_alpha, anchor0, has_i, has_k);
    }

    let v_bs = _mm256_set1_epi8(b'\\' as i8);
    let v_u = _mm256_set1_epi8(b'u' as i8);
    let v_20 = _mm256_set1_epi8(0x20);
    let v_zero = _mm256_setzero_si256();
    let v_a0 = _mm256_set1_epi8(needle[anchor0] as i8);
    let v_or0 = if is_alpha[anchor0] { v_20 } else { v_zero };

    let mut i = 0usize;
    if nlen >= 2 && !has_i && !has_k {
        let v_a1 = _mm256_set1_epi8(needle[anchor0 + 1] as i8);
        let v_or1 = if is_alpha[anchor0 + 1] { v_20 } else { v_zero };
        let mut prev_bs = 0u32;
        let mut prev_a0 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            let m1 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or1), v_a1)) as u32;
            let mut mp = ((m0 << 1) | prev_a0) & m1;
            prev_a0 = m0 >> 31;

            if (m_bsu | mp) != 0 {
                if m_bsu != 0 {
                    return true;
                }
                while mp != 0 {
                    let tz = mp.trailing_zeros() as usize;
                    let pos1 = i + tz;
                    if pos1 >= anchor0 + 1 {
                        let cand = pos1 - (anchor0 + 1);
                        if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                            return true;
                        }
                    }
                    mp &= mp - 1;
                }
            }
            i += 32;
        }
    } else if nlen >= 2 {
        let v_a1 = _mm256_set1_epi8(needle[anchor0 + 1] as i8);
        let v_or1 = if is_alpha[anchor0 + 1] { v_20 } else { v_zero };
        let v_c4 = _mm256_set1_epi8(0xC4u8 as i8);
        let v_b0 = _mm256_set1_epi8(0xB0u8 as i8);
        let v_e2 = _mm256_set1_epi8(0xE2u8 as i8);
        let v_84 = _mm256_set1_epi8(0x84u8 as i8);
        let mut prev_bs = 0u32;
        let mut prev_a0 = 0u32;
        let mut prev_c4 = 0u32;
        let mut prev_e2 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m_i = if has_i {
                let m_c4 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_c4)) as u32;
                let m_b0 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_b0)) as u32;
                let r = ((m_c4 << 1) | prev_c4) & m_b0;
                prev_c4 = m_c4 >> 31;
                r
            } else {
                0
            };

            let mut mk = if has_k {
                let m_e2 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_e2)) as u32;
                let m_84 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_84)) as u32;
                let r = ((m_e2 << 1) | prev_e2) & m_84;
                prev_e2 = m_e2 >> 31;
                r
            } else {
                0
            };

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            let m1 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or1), v_a1)) as u32;
            let mut mp = ((m0 << 1) | prev_a0) & m1;
            prev_a0 = m0 >> 31;

            if (m_bsu | m_i | mk | mp) != 0 {
                if (m_bsu | m_i) != 0 {
                    return true;
                }
                while mk != 0 {
                    let tz = mk.trailing_zeros() as usize;
                    let pos84 = i + tz;
                    if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                        return true;
                    }
                    mk &= mk - 1;
                }
                while mp != 0 {
                    let tz = mp.trailing_zeros() as usize;
                    let pos1 = i + tz;
                    if pos1 >= anchor0 + 1 {
                        let cand = pos1 - (anchor0 + 1);
                        if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                            return true;
                        }
                    }
                    mp &= mp - 1;
                }
            }
            i += 32;
        }
    } else {
        let v_c4 = _mm256_set1_epi8(0xC4u8 as i8);
        let v_b0 = _mm256_set1_epi8(0xB0u8 as i8);
        let v_e2 = _mm256_set1_epi8(0xE2u8 as i8);
        let v_84 = _mm256_set1_epi8(0x84u8 as i8);
        let mut prev_bs = 0u32;
        let mut prev_c4 = 0u32;
        let mut prev_e2 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            if (m_bsu | m0) != 0 {
                return true;
            }
            if has_i {
                let m_c4 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_c4)) as u32;
                let m_b0 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_b0)) as u32;
                if (((m_c4 << 1) | prev_c4) & m_b0) != 0 {
                    return true;
                }
                prev_c4 = m_c4 >> 31;
            }
            if has_k {
                let m_e2 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_e2)) as u32;
                let m_84 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_84)) as u32;
                let mut mk = ((m_e2 << 1) | prev_e2) & m_84;
                prev_e2 = m_e2 >> 31;
                while mk != 0 {
                    let tz = mk.trailing_zeros() as usize;
                    let pos84 = i + tz;
                    if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                        return true;
                    }
                    mk &= mk - 1;
                }
            }
            i += 32;
        }
    }

    let overlap = nlen.max(3) - 1;
    let tail_start = i.saturating_sub(overlap);
    prefilter_may_match_scalar(&hay[tail_start..], needle, is_alpha, has_i, has_k)
}

/// Single-pass check returning `true` iff `tail` contains `\u`, OR contains BOTH
/// `"type"` and (`"user"` or `"assistant"`). Used to skip `verify_disqualified_tail`
/// on ~98% of non-searchable `system:*` and `tool_result` lines in one memory pass.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn tail_may_override_or_glue_avx2(tail: &[u8]) -> bool {
    use std::arch::x86_64::*;

    let len = tail.len();
    let v_bs = _mm256_set1_epi8(b'\\' as i8);
    let v_u = _mm256_set1_epi8(b'u' as i8);
    let v_a = _mm256_set1_epi8(b'a' as i8);
    let v_s = _mm256_set1_epi8(b's' as i8);
    let v_t = _mm256_set1_epi8(b't' as i8);
    let v_y = _mm256_set1_epi8(b'y' as i8);

    let mut prev_bs = 0u32;
    let mut prev_ua = 0u32;
    let mut prev_t = 0u32;
    let mut saw_ua = false;
    let mut saw_type = false;
    let mut i = 0usize;

    while i + 32 <= len {
        let chunk = _mm256_loadu_si256(tail.as_ptr().add(i) as *const __m256i);
        let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
        let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
        let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
        prev_bs = m_bs >> 31;

        let m_ua = if saw_ua {
            0
        } else {
            let m_a = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_a)) as u32;
            let m_s = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_s)) as u32;
            let m_u_or_a = m_u | m_a;
            let r = ((m_u_or_a << 1) | prev_ua) & m_s;
            prev_ua = m_u_or_a >> 31;
            r
        };

        let m_ty = if saw_type {
            0
        } else {
            let m_t = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_t)) as u32;
            let m_y = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_y)) as u32;
            let r = ((m_t << 1) | prev_t) & m_y;
            prev_t = m_t >> 31;
            r
        };

        if (m_bsu | m_ua | m_ty) != 0 {
            if m_bsu != 0 {
                return true;
            }
            let mut m = m_ua;
            while m != 0 {
                let pos_s = i + m.trailing_zeros() as usize;
                if pos_s >= 2 {
                    let cand = pos_s - 2;
                    if (cand + 6 <= len && &tail[cand..cand + 6] == b"\"user\"")
                        || (cand + 11 <= len && &tail[cand..cand + 11] == b"\"assistant\"")
                    {
                        saw_ua = true;
                        if saw_type {
                            return true;
                        }
                        break;
                    }
                }
                m &= m - 1;
            }
            let mut mt = m_ty;
            while mt != 0 {
                let pos_y = i + mt.trailing_zeros() as usize;
                if pos_y >= 2 {
                    let cand = pos_y - 2;
                    if cand + 6 <= len && &tail[cand..cand + 6] == b"\"type\"" {
                        saw_type = true;
                        if saw_ua {
                            return true;
                        }
                        break;
                    }
                }
                mt &= mt - 1;
            }
        }
        i += 32;
    }

    let rem = &tail[i.saturating_sub(10)..];
    if contains_bytes_anchored(rem, b"\\u", 0) {
        return true;
    }
    if !saw_ua
        && (contains_bytes_anchored(rem, b"\"user\"", 1)
            || contains_bytes_anchored(rem, b"\"assistant\"", 1))
    {
        saw_ua = true;
    }
    if !saw_type && contains_bytes_anchored(rem, b"\"type\"", 1) {
        saw_type = true;
    }
    saw_ua && saw_type
}

fn tail_may_override_or_glue_swar(tail: &[u8]) -> bool {
    let len = tail.len();
    const BS_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const U_MASK: u64 = 0x7575_7575_7575_7575;
    const A_MASK: u64 = 0x6161_6161_6161_6161;
    const S_MASK: u64 = 0x7373_7373_7373_7373;
    const T_MASK: u64 = 0x7474_7474_7474_7474;
    const Y_MASK: u64 = 0x7979_7979_7979_7979;

    let mut prev_bs = false;
    let mut prev_ua = false;
    let mut prev_t = false;
    let mut saw_ua = false;
    let mut saw_type = false;
    let mut i = 0usize;

    while i + 8 <= len {
        let w = u64::from_le_bytes([
            tail[i], tail[i + 1], tail[i + 2], tail[i + 3], tail[i + 4], tail[i + 5], tail[i + 6],
            tail[i + 7],
        ]);
        let m_bs = eq_byte_mask_u64(w, BS_MASK);
        let m_u = eq_byte_mask_u64(w, U_MASK);
        if ((m_bs << 8) | if prev_bs { 0x80 } else { 0 }) & m_u != 0 {
            return true;
        }
        prev_bs = (m_bs >> 56) != 0;

        if !saw_ua {
            let m_u_or_a = m_u | eq_byte_mask_u64(w, A_MASK);
            let m_s = eq_byte_mask_u64(w, S_MASK);
            let mut m = ((m_u_or_a << 8) | if prev_ua { 0x80 } else { 0 }) & m_s;
            prev_ua = (m_u_or_a >> 56) != 0;
            while m != 0 {
                let pos_s = i + (m.trailing_zeros() / 8) as usize;
                if pos_s >= 2 {
                    let cand = pos_s - 2;
                    if (cand + 6 <= len && &tail[cand..cand + 6] == b"\"user\"")
                        || (cand + 11 <= len && &tail[cand..cand + 11] == b"\"assistant\"")
                    {
                        saw_ua = true;
                        if saw_type {
                            return true;
                        }
                        break;
                    }
                }
                m &= m - 1;
            }
        }

        if !saw_type {
            let m_t = eq_byte_mask_u64(w, T_MASK);
            let m_y = eq_byte_mask_u64(w, Y_MASK);
            let mut mt = ((m_t << 8) | if prev_t { 0x80 } else { 0 }) & m_y;
            prev_t = (m_t >> 56) != 0;
            while mt != 0 {
                let pos_y = i + (mt.trailing_zeros() / 8) as usize;
                if pos_y >= 2 {
                    let cand = pos_y - 2;
                    if cand + 6 <= len && &tail[cand..cand + 6] == b"\"type\"" {
                        saw_type = true;
                        if saw_ua {
                            return true;
                        }
                        break;
                    }
                }
                mt &= mt - 1;
            }
        }
        i += 8;
    }

    let rem = &tail[i.saturating_sub(10)..];
    if contains_bytes_anchored(rem, b"\\u", 0) {
        return true;
    }
    if !saw_ua
        && (contains_bytes_anchored(rem, b"\"user\"", 1)
            || contains_bytes_anchored(rem, b"\"assistant\"", 1))
    {
        saw_ua = true;
    }
    if !saw_type && contains_bytes_anchored(rem, b"\"type\"", 1) {
        saw_type = true;
    }
    saw_ua && saw_type
}

#[inline]
fn tail_may_override_or_glue(tail: &[u8], use_avx2: bool) -> bool {
    if tail.len() < 2 {
        return false;
    }
    #[cfg(target_arch = "x86_64")]
    if use_avx2 && tail.len() >= 32 {
        return unsafe { tail_may_override_or_glue_avx2(tail) };
    }
    #[cfg(not(target_arch = "x86_64"))]
    let _ = use_avx2;
    tail_may_override_or_glue_swar(tail)
}

enum QueryPrefilter {
    None {
        use_avx2: bool,
    },
    Needle {
        bytes: Vec<u8>,
        is_alpha: Vec<bool>,
        anchor0: usize,
        has_i: bool,
        has_k: bool,
        use_avx2: bool,
    },
}

impl QueryPrefilter {
    fn from_folded_query(folded_query: &str) -> Self {
        #[cfg(target_arch = "x86_64")]
        let use_avx2 = std::is_x86_feature_detected!("avx2");
        #[cfg(not(target_arch = "x86_64"))]
        let use_avx2 = false;

        let mut best_bytes: Vec<u8> = Vec::new();
        let mut best_score: usize = 0;

        let mut cur_bytes: Vec<u8> = Vec::new();
        let consider = |run: &[u8], best_bytes: &mut Vec<u8>, best_score: &mut usize| {
            if run.is_empty() {
                return;
            }
            let pair_bonus = if run.len() >= 2 {
                let mut best_pair = 0usize;
                for k in 0..run.len() - 1 {
                    let r = prefilter_byte_rarity(run[k]) + prefilter_byte_rarity(run[k + 1]);
                    if r > best_pair {
                        best_pair = r;
                    }
                }
                1000 + best_pair
            } else {
                prefilter_byte_rarity(run[0])
            };
            let score = pair_bonus + run.len().min(12) * 12;
            if score > *best_score {
                *best_score = score;
                best_bytes.clear();
                best_bytes.extend_from_slice(run);
            }
        };

        for token in folded_query.split(' ') {
            cur_bytes.clear();
            let mut ch_buf = [0u8; 4];
            for c in token.chars() {
                if is_safe_prefilter_char(c) {
                    let enc = c.encode_utf8(&mut ch_buf).as_bytes();
                    if cur_bytes.len() + enc.len() > PREFILTER_MAX_NEEDLE_BYTES {
                        consider(&cur_bytes, &mut best_bytes, &mut best_score);
                        cur_bytes.clear();
                    }
                    cur_bytes.extend_from_slice(enc);
                } else {
                    consider(&cur_bytes, &mut best_bytes, &mut best_score);
                    cur_bytes.clear();
                }
            }
            consider(&cur_bytes, &mut best_bytes, &mut best_score);
        }

        if best_bytes.is_empty() {
            return QueryPrefilter::None { use_avx2 };
        }

        let is_alpha: Vec<bool> = best_bytes
            .iter()
            .map(|&b| b.is_ascii_lowercase())
            .collect();
        let has_i = best_bytes.contains(&b'i');
        let has_k = best_bytes.contains(&b'k');
        let mut anchor0 = 0usize;
        if best_bytes.len() >= 2 {
            let mut best_pair = 0usize;
            for k in 0..best_bytes.len() - 1 {
                let r = prefilter_byte_rarity(best_bytes[k])
                    + prefilter_byte_rarity(best_bytes[k + 1]);
                if r > best_pair {
                    best_pair = r;
                    anchor0 = k;
                }
            }
        }

        QueryPrefilter::Needle {
            bytes: best_bytes,
            is_alpha,
            anchor0,
            has_i,
            has_k,
            use_avx2,
        }
    }

    #[inline]
    fn is_active(&self) -> bool {
        matches!(self, QueryPrefilter::Needle { .. })
    }

    #[inline]
    fn use_avx2(&self) -> bool {
        match self {
            QueryPrefilter::None { use_avx2 } | QueryPrefilter::Needle { use_avx2, .. } => {
                *use_avx2
            }
        }
    }

    #[inline]
    fn overlap_bytes(&self) -> usize {
        match self {
            QueryPrefilter::None { .. } => 0,
            QueryPrefilter::Needle { bytes, .. } => bytes.len().max(3) - 1,
        }
    }

    #[inline]
    fn may_match(&self, hay: &[u8]) -> bool {
        match self {
            QueryPrefilter::None { .. } => true,
            QueryPrefilter::Needle {
                bytes,
                is_alpha,
                anchor0,
                has_i,
                has_k,
                use_avx2,
            } => {
                if hay.is_empty() {
                    return false;
                }
                #[cfg(target_arch = "x86_64")]
                if *use_avx2 && hay.len() >= 32 {
                    return unsafe {
                        prefilter_may_match_avx2(hay, bytes, is_alpha, *anchor0, *has_i, *has_k)
                    };
                }
                #[cfg(not(target_arch = "x86_64"))]
                let _ = use_avx2;
                prefilter_may_match_swar(hay, bytes, is_alpha, *anchor0, *has_i, *has_k)
            }
        }
    }

    #[inline]
    fn boundary_may_match(&self, prefix: &[u8], suffix: &[u8]) -> bool {
        let overlap = self.overlap_bytes();
        if overlap == 0 {
            return true;
        }
        if prefix.is_empty() || suffix.is_empty() {
            return false;
        }
        let p_len = prefix.len().min(overlap);
        let s_len = suffix.len().min(overlap);
        let mut buf = [0u8; PREFILTER_MAX_NEEDLE_BYTES * 2];
        buf[..p_len].copy_from_slice(&prefix[prefix.len() - p_len..]);
        buf[p_len..p_len + s_len].copy_from_slice(&suffix[..s_len]);
        self.may_match(&buf[..p_len + s_len])
    }
}

/// One JSON string token located without allocating. `token_start` is the index
/// of the opening quote, `str_end` the closing quote, `next` the index just past
/// it. Shared by `verify_disqualified_tail` and `line_fork_check` so their
/// escape and closing-quote rules cannot drift; `scan_usage_line_fast` keeps
/// its own scan because it also rejects raw U+2028/U+2029.
struct StringToken {
    token_start: usize,
    str_end: usize,
    next: usize,
    has_escape: bool,
}

impl StringToken {
    /// The token's contents, without the surrounding quotes.
    #[inline(always)]
    fn key<'a>(&self, b: &'a [u8]) -> &'a [u8] {
        &b[self.token_start + 1..self.str_end]
    }
}

/// Scans the string token opening at `b[i] == b'"'`. `None` means the closing
/// quote is missing, which every caller treats as a malformed line.
#[inline(always)]
fn scan_string_token(b: &[u8], i: usize) -> Option<StringToken> {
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
struct Depth1 {
    brace: usize,
    bracket: usize,
    expect_key: bool,
}

enum Depth1Step {
    /// Keep walking; the caller advances one byte.
    Continue,
    /// The root object closed; the caller advances one byte before judging.
    Closed,
    /// A `]` with no bracket open.
    Malformed,
}

impl Depth1 {
    #[inline(always)]
    fn new(expect_key: bool) -> Self {
        Self {
            brace: 1,
            bracket: 0,
            expect_key,
        }
    }

    /// A string token here is a top-level key.
    #[inline(always)]
    fn at_key(&self) -> bool {
        self.brace == 1 && self.bracket == 0 && self.expect_key
    }

    /// A string token here is at depth 1, whether in key position or not.
    /// Callers reach it from the `else` of `at_key()` to mean "not a key".
    #[inline(always)]
    fn at_depth1(&self) -> bool {
        self.brace == 1 && self.bracket == 0
    }

    /// A clean close ends the root object at exactly end-of-input with no
    /// bracket left open — anything else means glued or trailing content.
    #[inline(always)]
    fn clean_close(&self, next: usize, len: usize) -> bool {
        self.bracket == 0 && next == len
    }

    #[inline(always)]
    fn step(&mut self, c: u8) -> Depth1Step {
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

/// Verifies that the remainder of a JSON object line (starting inside top-level
/// depth 1 right after a disqualifying `"type"` or `"subtype"` value) is a single
/// top-level object with no trailing glued objects and no duplicate/escaped
/// top-level `"type"` override.
fn verify_disqualified_tail(b: &[u8], start: usize) -> bool {
    let mut i = start;
    let len = b.len();
    let mut d = Depth1::new(false);

    while i < len {
        let c = b[i];
        if c == b'"' {
            let tok = match scan_string_token(b, i) {
                Some(t) => t,
                None => return false,
            };
            i = tok.next;
            if d.at_key() {
                d.expect_key = false;
                if tok.has_escape || tok.key(b) == b"type" {
                    return false;
                }
            }
            continue;
        }
        match d.step(c) {
            Depth1Step::Continue => i += 1,
            Depth1Step::Closed => {
                i += 1;
                return d.clean_close(i, len);
            }
            Depth1Step::Malformed => return false,
        }
    }
    false
}

/// Mirrors `recoverObjectsFromLine` in `jsonl-utils.ts`: returns `false` only
/// when no balanced top-level `{...}` object exists in `b`, guaranteeing that
/// `jsonl.parseLineTolerant` yields `[]`.
fn line_has_complete_top_level_object(b: &[u8]) -> bool {
    let mut depth: isize = 0;
    let mut in_string = false;
    let mut escape = false;
    let mut start_set = false;
    let mut i = 0usize;
    let len = b.len();

    while i < len {
        if in_string {
            if escape {
                escape = false;
                i += 1;
                continue;
            }
            i = find_quote_or_backslash(b, i);
            if i >= len {
                break;
            }
            if b[i] == b'\\' {
                escape = true;
            } else {
                in_string = false;
            }
            i += 1;
            continue;
        }
        let c = b[i];
        match c {
            b'"' => in_string = true,
            b'{' => {
                if depth == 0 {
                    start_set = true;
                }
                depth += 1;
            }
            b'}' => {
                depth -= 1;
                if depth == 0 && start_set {
                    return true;
                } else if depth < 0 {
                    depth = 0;
                    start_set = false;
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Fast zero-allocation reject for non-searchable lines (`system`, `tool_result`,
/// or records with `subtype`), which account for ~96% of real transcript bytes.
/// Returns `true` only when the line cannot yield any searchable `user`/`assistant`
/// record under `jsonl.parseLineTolerant`.
fn try_fast_skip_non_searchable(trimmed: &[u8], use_avx2: bool) -> bool {
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return false;
    }
    let mut p = JsonParser::new(trimmed);
    p.i = 1;
    let mut disqualified = false;
    let mut keys_seen = 0usize;

    while keys_seen < 16 && p.i < 4096 {
        p.skip_ws();
        match p.peek() {
            Some(b'}') => {
                return disqualified && p.i + 1 == trimmed.len();
            }
            Some(b'"') => {}
            _ => return false,
        }
        let Ok(key) = p.parse_key() else {
            return false;
        };
        if p.expect_byte(b':').is_err() {
            return false;
        }
        p.skip_ws();
        keys_seen += 1;

        if key == "type" {
            if p.peek() == Some(b'"') {
                let Ok(val) = p.parse_string() else {
                    return false;
                };
                if val != "user" && val != "assistant" {
                    disqualified = true;
                }
            } else {
                if p.skip_value(1).is_err() {
                    return false;
                }
                disqualified = true;
            }
        } else if key == "subtype" {
            if p.skip_value(1).is_err() {
                return false;
            }
            disqualified = true;
        } else {
            if key == "message" || key == "systemPayload" || key == "toolCallResult" {
                return false;
            }
            if p.skip_value(1).is_err() {
                return false;
            }
        }

        if disqualified {
            let tail = &trimmed[p.i..];
            // A disqualified record can only yield a searchable user/assistant record
            // (via duplicate/escaped "type" override or a glued second object) if the
            // remaining bytes contain `\u` OR both `"type"` and `"user"`/`"assistant"`.
            if !tail_may_override_or_glue(tail, use_avx2) {
                return true;
            }
            return verify_disqualified_tail(trimmed, p.i);
        }

        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            _ => return false,
        }
    }
    false
}

enum SearchTextValue {
    Clean(String),
    Segments(Vec<String>),
}

#[derive(Default)]
struct SearchRecord {
    session_id: Option<String>,
    cwd: Option<String>,
    rec_type: Option<String>,
    has_subtype: bool,
    system_payload_is_object: bool,
    system_payload_has_hook_context_str: bool,
    system_payload_display_text: Option<SearchTextValue>,
    total_parts: usize,
    text_parts: Vec<(usize, SearchTextValue)>,
}

enum ParseSearchErr {
    DepthLimit,
    Malformed,
}

fn parse_search_system_payload(
    p: &mut JsonParser<'_>,
) -> Result<(bool, bool, Option<SearchTextValue>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((false, false, None));
    }
    p.i += 1;
    let mut has_hook_context_str = false;
    let mut display_text: Option<SearchTextValue> = None;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((true, false, None));
    }
    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "hookContext" => {
                if p.peek() == Some(b'"') {
                    p.skip_string()?;
                    has_hook_context_str = true;
                } else {
                    has_hook_context_str = false;
                    p.skip_value(2)?;
                }
            }
            "displayText" => {
                if p.peek() == Some(b'"') {
                    display_text = Some(p.parse_search_text_value()?);
                } else {
                    display_text = None;
                    p.skip_value(2)?;
                }
            }
            _ => p.skip_value(2)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok((true, has_hook_context_str, display_text));
            }
            _ => return Err(()),
        }
    }
}

fn parse_search_message_parts(
    p: &mut JsonParser<'_>,
) -> Result<(usize, Vec<(usize, SearchTextValue)>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((0, Vec::new()));
    }
    p.i += 1;
    let mut total_parts = 0usize;
    let mut text_parts: Vec<(usize, SearchTextValue)> = Vec::new();
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((0, text_parts));
    }
    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        if key == "parts" {
            total_parts = 0;
            text_parts.clear();
            if p.peek() == Some(b'[') {
                p.i += 1;
                p.skip_ws();
                if p.peek() == Some(b']') {
                    p.i += 1;
                } else {
                    loop {
                        let part_idx = total_parts;
                        total_parts += 1;
                        p.skip_ws();
                        if p.peek() == Some(b'{') {
                            p.i += 1;
                            let mut part_text: Option<SearchTextValue> = None;
                            p.skip_ws();
                            if p.peek() == Some(b'}') {
                                p.i += 1;
                            } else {
                                loop {
                                    let pk = p.parse_key()?;
                                    p.expect_byte(b':')?;
                                    p.skip_ws();
                                    if pk == "text" {
                                        if p.peek() == Some(b'"') {
                                            part_text = Some(p.parse_search_text_value()?);
                                        } else {
                                            part_text = None;
                                            p.skip_value(4)?;
                                        }
                                    } else {
                                        p.skip_value(4)?;
                                    }
                                    p.skip_ws();
                                    match p.peek() {
                                        Some(b',') => p.i += 1,
                                        Some(b'}') => {
                                            p.i += 1;
                                            break;
                                        }
                                        _ => return Err(()),
                                    }
                                }
                            }
                            if let Some(t) = part_text {
                                text_parts.push((part_idx, t));
                            }
                        } else {
                            p.skip_value(3)?;
                        }
                        p.skip_ws();
                        match p.peek() {
                            Some(b',') => p.i += 1,
                            Some(b']') => {
                                p.i += 1;
                                break;
                            }
                            _ => return Err(()),
                        }
                    }
                }
            } else {
                p.skip_value(2)?;
            }
        } else {
            p.skip_value(2)?;
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok((total_parts, text_parts));
            }
            _ => return Err(()),
        }
    }
}

fn parse_search_record(line: &[u8]) -> Result<SearchRecord, ParseSearchErr> {
    let mut p = JsonParser::new(line);
    let res = (|| -> Result<SearchRecord, ()> {
        p.skip_ws();
        if p.peek() != Some(b'{') {
            return Err(());
        }
        p.i += 1;
        let mut rec = SearchRecord::default();
        p.skip_ws();
        if p.peek() == Some(b'}') {
            p.i += 1;
            p.ensure_eof()?;
            return Ok(rec);
        }
        loop {
            let key = p.parse_key()?;
            p.expect_byte(b':')?;
            p.skip_ws();
            match key.as_str() {
                "sessionId" => {
                    if p.peek() == Some(b'"') {
                        rec.session_id = Some(p.parse_string()?);
                    } else {
                        rec.session_id = None;
                        p.skip_value(1)?;
                    }
                }
                "cwd" => {
                    if p.peek() == Some(b'"') {
                        rec.cwd = Some(p.parse_string()?);
                    } else {
                        rec.cwd = None;
                        p.skip_value(1)?;
                    }
                }
                "type" => {
                    if p.peek() == Some(b'"') {
                        rec.rec_type = Some(p.parse_string()?);
                    } else {
                        rec.rec_type = None;
                        p.skip_value(1)?;
                    }
                }
                "subtype" => {
                    rec.has_subtype = true;
                    p.skip_value(1)?;
                }
                "systemPayload" => {
                    let (is_obj, has_hc, dt) = parse_search_system_payload(&mut p)?;
                    rec.system_payload_is_object = is_obj;
                    rec.system_payload_has_hook_context_str = has_hc;
                    rec.system_payload_display_text = dt;
                }
                "message" => {
                    let (total_parts, text_parts) = parse_search_message_parts(&mut p)?;
                    rec.total_parts = total_parts;
                    rec.text_parts = text_parts;
                }
                _ => p.skip_value(1)?,
            }
            p.skip_ws();
            match p.peek() {
                Some(b',') => p.i += 1,
                Some(b'}') => {
                    p.i += 1;
                    break;
                }
                _ => return Err(()),
            }
        }
        p.ensure_eof()?;
        Ok(rec)
    })();
    match res {
        Ok(rec) => Ok(rec),
        Err(()) => {
            if p.hit_depth_limit {
                Err(ParseSearchErr::DepthLimit)
            } else {
                Err(ParseSearchErr::Malformed)
            }
        }
    }
}

fn is_user_prompt_submit_context_part_value(val: &SearchTextValue) -> Result<bool, ()> {
    match val {
        SearchTextValue::Clean(s) => Ok(is_user_prompt_submit_context_part_text(s)),
        SearchTextValue::Segments(segs) => {
            if segs.first().is_some_and(|s| {
                s.trim_start_matches(is_js_whitespace)
                    .starts_with(USER_PROMPT_SUBMIT_CONTEXT_OPEN)
            }) {
                Err(())
            } else {
                Ok(false)
            }
        }
    }
}

fn fold_search_text_value_and_check(
    val: &SearchTextValue,
    folded_query: &str,
    folded_buf: &mut String,
    pending_space: &mut bool,
) -> bool {
    match val {
        SearchTextValue::Clean(s) => {
            fold_js_string_into(s, folded_buf, pending_space);
            false
        }
        SearchTextValue::Segments(segs) => {
            if segs.is_empty() {
                return false;
            }
            fold_js_string_into(&segs[0], folded_buf, pending_space);
            if !folded_buf.is_empty() && folded_buf.contains(folded_query) {
                return true;
            }
            for seg in &segs[1..segs.len() - 1] {
                folded_buf.clear();
                *pending_space = false;
                fold_js_string_into(seg, folded_buf, pending_space);
                if !folded_buf.is_empty() && folded_buf.contains(folded_query) {
                    return true;
                }
            }
            if segs.len() >= 2 {
                folded_buf.clear();
                *pending_space = false;
                fold_js_string_into(&segs[segs.len() - 1], folded_buf, pending_space);
            }
            false
        }
    }
}

fn search_record_matches(
    rec: &SearchRecord,
    folded_query: &str,
    folded_buf: &mut String,
) -> Result<bool, ()> {
    if rec.has_subtype {
        return Ok(false);
    }
    let rec_type = match rec.rec_type.as_deref() {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return Ok(false),
    };

    folded_buf.clear();
    let mut pending_space = false;

    if rec_type == "user" {
        let has_final_hook_context = if rec.total_parts > 1 {
            if let Some((idx, t)) = rec.text_parts.last() {
                if *idx == rec.total_parts - 1 {
                    is_user_prompt_submit_context_part_value(t)?
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };
        let is_user_prompt_payload = rec.system_payload_is_object
            && (rec.system_payload_has_hook_context_str || has_final_hook_context);
        if is_user_prompt_payload {
            if let Some(ref display_text) = rec.system_payload_display_text {
                if fold_search_text_value_and_check(
                    display_text,
                    folded_query,
                    folded_buf,
                    &mut pending_space,
                ) {
                    return Ok(true);
                }
                return Ok(!folded_buf.is_empty() && folded_buf.contains(folded_query));
            }
        }
        let strip_last = !rec.system_payload_is_object && has_final_hook_context;
        let parts_slice = if strip_last {
            &rec.text_parts[..rec.text_parts.len() - 1]
        } else {
            &rec.text_parts[..]
        };
        for (idx, (_, t)) in parts_slice.iter().enumerate() {
            if idx > 0 && !folded_buf.is_empty() {
                pending_space = true;
            }
            if fold_search_text_value_and_check(t, folded_query, folded_buf, &mut pending_space) {
                return Ok(true);
            }
        }
    } else {
        for (idx, (_, t)) in rec.text_parts.iter().enumerate() {
            if idx > 0 && !folded_buf.is_empty() {
                pending_space = true;
            }
            if fold_search_text_value_and_check(t, folded_query, folded_buf, &mut pending_space) {
                return Ok(true);
            }
        }
    }

    Ok(!folded_buf.is_empty() && folded_buf.contains(folded_query))
}

enum FileSearchResult {
    NoMatch,
    Fallback {
        name: String,
    },
    Match {
        name: String,
        session_id: String,
        cwd: String,
        line_offset: u64,
        line_length: usize,
        file_size: u64,
        dev: Option<u64>,
        ino: Option<u64>,
    },
}

#[derive(Clone, Copy)]
enum RangeScanOutcome {
    NoMatch,
    Fallback,
    Match {
        line_offset: u64,
        line_length: usize,
    },
}

fn file_dev_ino(meta: &fs::Metadata) -> (Option<u64>, Option<u64>) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (Some(meta.dev()), Some(meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        (None, None)
    }
}

struct SearchWorkerScratch {
    read_buf: Vec<u8>,
    line_buf: Vec<u8>,
    overlap_tail: Vec<u8>,
    folded_buf: String,
}

impl SearchWorkerScratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; SEARCH_READ_BUF_SIZE],
            line_buf: Vec::with_capacity(64 * 1024),
            overlap_tail: Vec::with_capacity(PREFILTER_MAX_NEEDLE_BYTES),
            folded_buf: String::with_capacity(64 * 1024),
        }
    }
}

fn update_overlap_tail(overlap_tail: &mut Vec<u8>, src: &[u8], overlap: usize) {
    if overlap == 0 || src.is_empty() {
        return;
    }
    if src.len() >= overlap {
        overlap_tail.clear();
        overlap_tail.extend_from_slice(&src[src.len() - overlap..]);
    } else {
        overlap_tail.extend_from_slice(src);
        if overlap_tail.len() > overlap {
            let drop_n = overlap_tail.len() - overlap;
            overlap_tail.drain(..drop_n);
        }
    }
}

fn enter_discarding_long_line(
    line_buf: &mut Vec<u8>,
    overlap_tail: &mut Vec<u8>,
    seg: &[u8],
    overlap: usize,
) {
    overlap_tail.clear();
    if seg.len() >= overlap {
        overlap_tail.extend_from_slice(&seg[seg.len() - overlap..]);
    } else {
        let need = overlap - seg.len();
        let take_start = line_buf.len().saturating_sub(need);
        overlap_tail.extend_from_slice(&line_buf[take_start..]);
        overlap_tail.extend_from_slice(seg);
    }
    line_buf.clear();
}

fn outcome_to_file_result(
    outcome: RangeScanOutcome,
    name: String,
    session_id: String,
    cwd: String,
    file_size: u64,
    dev: Option<u64>,
    ino: Option<u64>,
) -> FileSearchResult {
    match outcome {
        RangeScanOutcome::NoMatch => FileSearchResult::NoMatch,
        RangeScanOutcome::Fallback => FileSearchResult::Fallback { name },
        RangeScanOutcome::Match {
            line_offset,
            line_length,
        } => FileSearchResult::Match {
            name,
            session_id,
            cwd,
            line_offset,
            line_length,
            file_size: file_size.max(line_offset.saturating_add(line_length as u64)),
            dev,
            ino,
        },
    }
}

enum RangeReader<'a> {
    Seq(&'a mut File),
    #[cfg(unix)]
    Pread(&'a File),
}

impl<'a> RangeReader<'a> {
    fn read_next(&mut self, offset: u64, buf: &mut [u8], read_limit: u64) -> io::Result<usize> {
        #[cfg(not(unix))]
        let _ = (offset, read_limit);
        match self {
            RangeReader::Seq(f) => loop {
                match f.read(buf) {
                    Ok(n) => return Ok(n),
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                }
            },
            #[cfg(unix)]
            RangeReader::Pread(f) => {
                if offset >= read_limit {
                    return Ok(0);
                }
                let to_read = (read_limit - offset).min(buf.len() as u64) as usize;
                let n = pread_at_unix(f, offset, &mut buf[..to_read])?;
                if n == 0 && offset < read_limit {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "file truncated during parallel search",
                    ));
                }
                Ok(n)
            }
        }
    }
}

fn process_search_line(
    line_bytes: &[u8],
    line_offset: u64,
    folded_query: &str,
    use_avx2: bool,
    first_record_found: &mut bool,
    first_session_id: &mut Option<String>,
    first_cwd: &mut Option<String>,
    folded_buf: &mut String,
) -> Result<Option<(u64, usize)>, ()> {
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return Ok(None);
    };
    if *first_record_found && try_fast_skip_non_searchable(trimmed, use_avx2) {
        return Ok(None);
    }
    let rec = match parse_search_record(trimmed) {
        Ok(rec) => rec,
        Err(ParseSearchErr::DepthLimit) => return Err(()),
        Err(ParseSearchErr::Malformed) => {
            if *first_record_found && !line_has_complete_top_level_object(trimmed) {
                return Ok(None);
            }
            return Err(());
        }
    };
    if !*first_record_found {
        let (Some(sid), Some(cwd)) = (rec.session_id.clone(), rec.cwd.clone()) else {
            return Err(());
        };
        *first_session_id = Some(sid);
        *first_cwd = Some(cwd);
        *first_record_found = true;
    }
    if search_record_matches(&rec, folded_query, folded_buf)? {
        return Ok(Some((line_offset, line_bytes.len())));
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
fn scan_search_range(
    reader: &mut RangeReader<'_>,
    range_start: u64,
    range_end: u64,
    read_limit: u64,
    folded_query: &str,
    prefilter: &QueryPrefilter,
    stop: &AtomicBool,
    cancel_chunk: Option<(&AtomicUsize, usize)>,
    first_record_found: &mut bool,
    first_session_id: &mut Option<String>,
    first_cwd: &mut Option<String>,
    scratch: &mut SearchWorkerScratch,
) -> RangeScanOutcome {
    let prefilter_active = prefilter.is_active();
    let overlap = prefilter.overlap_bytes();
    let use_avx2 = prefilter.use_avx2();

    let mut file_pos: u64 = range_start;
    let mut line_start: u64 = range_start;
    let mut pending_cr = false;
    let mut current_line_may_match = false;
    let mut discarding_long_line = false;
    scratch.line_buf.clear();
    scratch.overlap_tail.clear();

    let is_cancelled = || -> bool {
        if stop.load(Ordering::Relaxed) {
            return true;
        }
        if let Some((earliest, my_chunk)) = cancel_chunk {
            if earliest.load(Ordering::Relaxed) < my_chunk {
                return true;
            }
        }
        false
    };

    loop {
        if is_cancelled() || line_start >= range_end {
            return RangeScanOutcome::NoMatch;
        }
        let n = match reader.read_next(file_pos, &mut scratch.read_buf, read_limit) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return RangeScanOutcome::Fallback,
        };

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if scratch.read_buf[0] == b'\n' {
                file_pos += 1;
                line_start = file_pos;
                i = 1;
                if line_start >= range_end {
                    return RangeScanOutcome::NoMatch;
                }
            }
        }
        if i >= n {
            continue;
        }

        // Chunk-level prefilter fast-skip: once the first record header is
        // known, if neither the chunk nor the boundary spanning from the
        // pending line prefix can trigger the prefilter, skip directly to
        // the chunk's final line break without splitting interior lines.
        if *first_record_found && prefilter_active && !current_line_may_match {
            let chunk = &scratch.read_buf[i..n];
            let prefix_src: &[u8] = if discarding_long_line {
                &scratch.overlap_tail
            } else {
                &scratch.line_buf
            };
            let chunk_may_match =
                prefilter.may_match(chunk) || prefilter.boundary_may_match(prefix_src, chunk);
            if !chunk_may_match {
                let chunk_base = file_pos;
                if let Some(last_br) = find_last_line_break(chunk) {
                    discarding_long_line = false;
                    scratch.overlap_tail.clear();
                    scratch.line_buf.clear();
                    if chunk[last_br] == b'\r' && last_br + 1 == chunk.len() {
                        pending_cr = true;
                        file_pos = chunk_base + chunk.len() as u64;
                        line_start = file_pos;
                        if line_start >= range_end {
                            return RangeScanOutcome::NoMatch;
                        }
                    } else {
                        let next_start = chunk_base + (last_br + 1) as u64;
                        if next_start >= range_end {
                            return RangeScanOutcome::NoMatch;
                        }
                        scratch.line_buf.extend_from_slice(&chunk[last_br + 1..]);
                        line_start = next_start;
                        file_pos = chunk_base + chunk.len() as u64;
                    }
                } else {
                    if discarding_long_line {
                        update_overlap_tail(&mut scratch.overlap_tail, chunk, overlap);
                    } else if scratch.line_buf.len() + chunk.len() > MAX_SEARCH_LINE_BYTES {
                        enter_discarding_long_line(
                            &mut scratch.line_buf,
                            &mut scratch.overlap_tail,
                            chunk,
                            overlap,
                        );
                        discarding_long_line = true;
                    } else {
                        scratch.line_buf.extend_from_slice(chunk);
                    }
                    file_pos = chunk_base + chunk.len() as u64;
                }
                continue;
            }
        }

        while i < n {
            if is_cancelled() {
                return RangeScanOutcome::NoMatch;
            }
            let seg_start = i;
            i = find_line_break(&scratch.read_buf[..n], i);
            let term = if i < n { Some(scratch.read_buf[i]) } else { None };
            let seg = &scratch.read_buf[seg_start..i];

            if let Some(t) = term {
                let mut just_found_first = false;
                if discarding_long_line {
                    if !seg.is_empty()
                        && (!prefilter_active
                            || prefilter.boundary_may_match(&scratch.overlap_tail, seg)
                            || prefilter.may_match(seg))
                    {
                        return RangeScanOutcome::Fallback;
                    }
                    discarding_long_line = false;
                    scratch.overlap_tail.clear();
                    current_line_may_match = false;
                } else {
                    let prev_empty = scratch.line_buf.is_empty();
                    let need_eval = !*first_record_found
                        || !prefilter_active
                        || current_line_may_match
                        || prefilter.may_match(seg)
                        || (!prev_empty && prefilter.boundary_may_match(&scratch.line_buf, seg));

                    if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                        if need_eval {
                            return RangeScanOutcome::Fallback;
                        }
                    } else if need_eval {
                        let was_found = *first_record_found;
                        let line_slice = if prev_empty {
                            seg
                        } else {
                            scratch.line_buf.extend_from_slice(seg);
                            scratch.line_buf.as_slice()
                        };
                        match process_search_line(
                            line_slice,
                            line_start,
                            folded_query,
                            use_avx2,
                            first_record_found,
                            first_session_id,
                            first_cwd,
                            &mut scratch.folded_buf,
                        ) {
                            Ok(Some((offset, len))) => {
                                return RangeScanOutcome::Match {
                                    line_offset: offset,
                                    line_length: len,
                                };
                            }
                            Ok(None) => {}
                            Err(()) => return RangeScanOutcome::Fallback,
                        }
                        just_found_first = !was_found && *first_record_found;
                    }
                    scratch.line_buf.clear();
                    current_line_may_match = false;
                }

                // Advance past delimiter (\r\n counts as one line break).
                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if scratch.read_buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
                file_pos += (seg.len() + delim_len) as u64;
                line_start = file_pos;
                if line_start >= range_end {
                    return RangeScanOutcome::NoMatch;
                }

                // Immediately fast-skip the remainder of chunk 0 once line 0 is parsed.
                if just_found_first && prefilter_active && i < n {
                    let rem = &scratch.read_buf[i..n];
                    if !prefilter.may_match(rem) {
                        let rem_base = file_pos;
                        if let Some(last_br) = find_last_line_break(rem) {
                            if rem[last_br] == b'\r' && last_br + 1 == rem.len() {
                                pending_cr = true;
                                file_pos = rem_base + rem.len() as u64;
                                line_start = file_pos;
                                if line_start >= range_end {
                                    return RangeScanOutcome::NoMatch;
                                }
                            } else {
                                let next_start = rem_base + (last_br + 1) as u64;
                                if next_start >= range_end {
                                    return RangeScanOutcome::NoMatch;
                                }
                                scratch.line_buf.extend_from_slice(&rem[last_br + 1..]);
                                line_start = next_start;
                                file_pos = rem_base + rem.len() as u64;
                            }
                        } else {
                            scratch.line_buf.extend_from_slice(rem);
                            file_pos = rem_base + rem.len() as u64;
                        }
                        break;
                    }
                }
            } else {
                // End of current read buffer mid-line.
                if discarding_long_line {
                    if !prefilter_active
                        || prefilter.boundary_may_match(&scratch.overlap_tail, seg)
                        || prefilter.may_match(seg)
                    {
                        return RangeScanOutcome::Fallback;
                    }
                    update_overlap_tail(&mut scratch.overlap_tail, seg, overlap);
                } else {
                    if !current_line_may_match && prefilter_active {
                        current_line_may_match = prefilter.may_match(seg)
                            || (!scratch.line_buf.is_empty()
                                && prefilter.boundary_may_match(&scratch.line_buf, seg));
                    }
                    if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                        if !*first_record_found || !prefilter_active || current_line_may_match {
                            return RangeScanOutcome::Fallback;
                        }
                        enter_discarding_long_line(
                            &mut scratch.line_buf,
                            &mut scratch.overlap_tail,
                            seg,
                            overlap,
                        );
                        discarding_long_line = true;
                    } else {
                        scratch.line_buf.extend_from_slice(seg);
                    }
                }
                file_pos += seg.len() as u64;
            }
        }
    }

    // Flush trailing line without a final newline.
    if !discarding_long_line && !scratch.line_buf.is_empty() && line_start < range_end {
        let need_eval = !*first_record_found
            || !prefilter_active
            || current_line_may_match
            || prefilter.may_match(&scratch.line_buf);
        if need_eval {
            match process_search_line(
                &scratch.line_buf,
                line_start,
                folded_query,
                use_avx2,
                first_record_found,
                first_session_id,
                first_cwd,
                &mut scratch.folded_buf,
            ) {
                Ok(Some((offset, len))) => {
                    return RangeScanOutcome::Match {
                        line_offset: offset,
                        line_length: len,
                    };
                }
                Ok(None) => {}
                Err(()) => return RangeScanOutcome::Fallback,
            }
        }
    }

    RangeScanOutcome::NoMatch
}

fn scan_one_search_file(
    chats_dir: &Path,
    name: String,
    folded_query: &str,
    prefilter: &QueryPrefilter,
    stop: &AtomicBool,
    scratch: &mut SearchWorkerScratch,
) -> FileSearchResult {
    if stop.load(Ordering::Relaxed) {
        return FileSearchResult::NoMatch;
    }

    let file_path = chats_dir.join(&name);
    let (mut file, meta) = match open_regular_nofollow(&file_path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => return FileSearchResult::NoMatch,
        SafeOpen::Fallback => return FileSearchResult::Fallback { name },
    };

    let file_size = meta.len();
    if file_size == 0 {
        return FileSearchResult::NoMatch;
    }
    let (dev, ino) = file_dev_ino(&meta);

    let mut first_session_id: Option<String> = None;
    let mut first_cwd: Option<String> = None;
    let mut first_record_found = false;
    let mut reader = RangeReader::Seq(&mut file);

    let outcome = scan_search_range(
        &mut reader,
        0,
        u64::MAX,
        u64::MAX,
        folded_query,
        prefilter,
        stop,
        None,
        &mut first_record_found,
        &mut first_session_id,
        &mut first_cwd,
        scratch,
    );
    outcome_to_file_result(
        outcome,
        name,
        first_session_id.unwrap_or_default(),
        first_cwd.unwrap_or_default(),
        file_size,
        dev,
        ino,
    )
}

/// Aligns a chunk's nominal start offset (`nom_start > 0`) to the exact start
/// byte offset of the first physical line whose start lies in `[nom_start, nom_end)`.
/// Handles `\n`, `\r\n`, and standalone `\r` across chunk boundaries identically to
/// sequential scanning.
#[cfg(unix)]
fn align_chunk_start_unix(
    file: &File,
    nom_start: u64,
    nom_end: u64,
    file_size: u64,
    buf: &mut [u8],
) -> io::Result<Option<u64>> {
    if nom_start == 0 {
        return Ok(Some(0));
    }
    if nom_start >= nom_end {
        return Ok(None);
    }
    let mut two = [0u8; 2];
    let n2 = pread_at_unix(file, nom_start - 1, &mut two)?;
    if n2 < 2 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "file truncated during chunk alignment",
        ));
    }
    if two[0] == b'\n' {
        return Ok(Some(nom_start));
    }
    if two[0] == b'\r' {
        if two[1] == b'\n' {
            let s = nom_start + 1;
            return Ok(if s < nom_end { Some(s) } else { None });
        }
        return Ok(Some(nom_start));
    }

    let mut pos = nom_start;
    while pos < nom_end {
        let to_read = (nom_end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during chunk alignment",
            ));
        }
        let br = find_line_break(&buf[..n], 0);
        if br < n {
            let br_pos = pos + br as u64;
            if buf[br] == b'\n' {
                let s = br_pos + 1;
                return Ok(if s < nom_end { Some(s) } else { None });
            }
            let next_is_lf = if br + 1 < n {
                buf[br + 1] == b'\n'
            } else if br_pos + 1 < file_size {
                let mut b1 = [0u8; 1];
                if pread_at_unix(file, br_pos + 1, &mut b1)? != 1 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "file truncated during chunk alignment",
                    ));
                }
                b1[0] == b'\n'
            } else {
                false
            };
            let s = br_pos + if next_is_lf { 2 } else { 1 };
            return Ok(if s < nom_end { Some(s) } else { None });
        }
        pos += n as u64;
    }
    Ok(None)
}

#[cfg(unix)]
struct TailProgress {
    results: Vec<Option<RangeScanOutcome>>,
    emitted: bool,
}

#[cfg(unix)]
struct SharedLargeTail {
    name: String,
    file: File,
    file_size: u64,
    dev: Option<u64>,
    ino: Option<u64>,
    session_id: String,
    cwd: String,
    probe_end: u64,
    chunk_size: u64,
    earliest_hit_chunk: AtomicUsize,
    progress_mu: Mutex<TailProgress>,
}

#[cfg(unix)]
struct TailChunkTask {
    file_idx: usize,
    chunk_idx: usize,
    tail: Arc<SharedLargeTail>,
}

#[cfg(unix)]
impl PartialEq for TailChunkTask {
    fn eq(&self, other: &Self) -> bool {
        self.file_idx == other.file_idx && self.chunk_idx == other.chunk_idx
    }
}

#[cfg(unix)]
impl Eq for TailChunkTask {}

#[cfg(unix)]
impl PartialOrd for TailChunkTask {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[cfg(unix)]
impl Ord for TailChunkTask {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        Reverse((self.file_idx, self.chunk_idx)).cmp(&Reverse((other.file_idx, other.chunk_idx)))
    }
}

fn write_search_result_line(out: &mut impl Write, result: &FileSearchResult) -> io::Result<()> {
    match result {
        FileSearchResult::NoMatch => Ok(()),
        FileSearchResult::Fallback { name } => {
            out.write_all(b"{\"type\":\"fallback\",\"name\":")?;
            write_json_str(out, name)?;
            out.write_all(b"}\n")
        }
        FileSearchResult::Match {
            name,
            session_id,
            cwd,
            line_offset,
            line_length,
            file_size,
            dev,
            ino,
        } => {
            out.write_all(b"{\"type\":\"match\",\"name\":")?;
            write_json_str(out, name)?;
            out.write_all(b",\"sessionId\":")?;
            write_json_str(out, session_id)?;
            out.write_all(b",\"cwd\":")?;
            write_json_str(out, cwd)?;
            write!(
                out,
                ",\"lineOffset\":{},\"lineLength\":{},\"fileSize\":{}",
                line_offset, line_length, file_size
            )?;
            if let (Some(d), Some(inod)) = (dev, ino) {
                write!(out, ",\"dev\":\"{}\",\"ino\":\"{}\"", d, inod)?;
            }
            out.write_all(b"}\n")
        }
    }
}

fn emit_search_file_result(
    out_state: &Mutex<(
        BufWriter<io::Stdout>,
        usize,
        BTreeMap<usize, FileSearchResult>,
    )>,
    stop: &AtomicBool,
    write_error: &Mutex<Option<io::Error>>,
    file_idx: usize,
    res: FileSearchResult,
) {
    if stop.load(Ordering::Relaxed) {
        return;
    }
    let mut guard = out_state.lock().unwrap();
    guard.2.insert(file_idx, res);
    let mut emitted_any = false;
    while let Some(ready) = {
        let next_emit = guard.1;
        guard.2.remove(&next_emit)
    } {
        guard.1 += 1;
        let is_visible = !matches!(ready, FileSearchResult::NoMatch);
        if is_visible {
            emitted_any = true;
        }
        if let Err(e) = write_search_result_line(&mut guard.0, &ready) {
            stop.store(true, Ordering::Relaxed);
            if e.kind() != io::ErrorKind::BrokenPipe {
                let mut eg = write_error.lock().unwrap();
                if eg.is_none() {
                    *eg = Some(e);
                }
            }
            break;
        }
    }
    if emitted_any && !stop.load(Ordering::Relaxed) {
        if let Err(e) = guard.0.flush() {
            stop.store(true, Ordering::Relaxed);
            if e.kind() != io::ErrorKind::BrokenPipe {
                let mut eg = write_error.lock().unwrap();
                if eg.is_none() {
                    *eg = Some(e);
                }
            }
        }
    }
}

fn cmd_search_sessions(
    dir: &str,
    threads: usize,
    max_files: usize,
    query_stdin: bool,
) -> io::Result<()> {
    if !query_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "search-sessions requires --query-stdin",
        ));
    }

    let mut raw_query = String::new();
    io::stdin().read_to_string(&mut raw_query)?;
    let folded_query = normalize_search_query(&raw_query);

    let chats_dir = PathBuf::from(dir);
    let read_dir = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let stdout = io::stdout();
            let mut out = BufWriter::new(stdout.lock());
            out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
            return out.flush();
        }
        Err(e) => return Err(e),
    };

    if folded_query.is_empty() {
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
        return out.flush();
    }

    let mut candidates: Vec<(String, f64, u64)> = Vec::new();
    for entry in read_dir {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !is_session_file_name(&name) {
            continue;
        }
        let Ok(lmeta) = fs::symlink_metadata(chats_dir.join(&name)) else {
            continue;
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() {
            continue;
        }
        let Ok(modified) = lmeta.modified() else {
            continue;
        };
        candidates.push((name, system_time_to_ms(modified), lmeta.len()));
    }

    candidates.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let limit = max_files.max(1);
    if candidates.len() > limit {
        candidates.truncate(limit);
    }

    let out_state = Mutex::new((
        BufWriter::with_capacity(64 * 1024, io::stdout()),
        0usize,
        BTreeMap::<usize, FileSearchResult>::new(),
    ));

    {
        let mut guard = out_state.lock().unwrap();
        if let Err(e) = guard
            .0
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.0.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let prefilter = QueryPrefilter::from_folded_query(&folded_query);
    let total = candidates.len();
    let stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);

    #[cfg(unix)]
    {
        struct SearchQueueState {
            next_file: usize,
            active_probes: usize,
            continuations: BinaryHeap<TailChunkTask>,
        }

        enum DequeuedTask {
            WholeFile(usize),
            LargeProbe(usize),
            TailChunk(TailChunkTask),
        }

        let has_large_file = threads > 1
            && candidates
                .iter()
                .any(|(_, _, sz)| *sz >= SEARCH_PARALLEL_FILE_MIN_BYTES);
        let worker_count = if has_large_file {
            threads.max(1)
        } else {
            threads.max(1).min(total.max(1))
        };

        let queue_mu = Mutex::new(SearchQueueState {
            next_file: 0,
            active_probes: 0,
            continuations: BinaryHeap::new(),
        });
        let queue_cv = Condvar::new();

        thread::scope(|s| {
            for _ in 0..worker_count {
                let dir_ref = &chats_dir;
                let candidates_ref = &candidates;
                let query_ref = folded_query.as_str();
                let prefilter_ref = &prefilter;
                let queue_mu_ref = &queue_mu;
                let queue_cv_ref = &queue_cv;
                let stop_ref = &stop;
                let out_ref = &out_state;
                let err_ref = &write_error;
                s.spawn(move || {
                    let mut scratch = SearchWorkerScratch::new();
                    loop {
                        let task = {
                            let mut q = queue_mu_ref.lock().unwrap();
                            loop {
                                if stop_ref.load(Ordering::Relaxed) {
                                    break None;
                                }
                                if let Some(tc) = q.continuations.pop() {
                                    break Some(DequeuedTask::TailChunk(tc));
                                }
                                if q.next_file < total {
                                    let file_idx = q.next_file;
                                    q.next_file += 1;
                                    if threads > 1
                                        && candidates_ref[file_idx].2
                                            >= SEARCH_PARALLEL_FILE_MIN_BYTES
                                    {
                                        q.active_probes += 1;
                                        break Some(DequeuedTask::LargeProbe(file_idx));
                                    }
                                    break Some(DequeuedTask::WholeFile(file_idx));
                                }
                                if q.active_probes == 0 {
                                    break None;
                                }
                                q = queue_cv_ref.wait(q).unwrap();
                            }
                        };

                        let Some(task) = task else {
                            break;
                        };

                        match task {
                            DequeuedTask::WholeFile(file_idx) => {
                                let name = candidates_ref[file_idx].0.clone();
                                let res = scan_one_search_file(
                                    dir_ref,
                                    name,
                                    query_ref,
                                    prefilter_ref,
                                    stop_ref,
                                    &mut scratch,
                                );
                                emit_search_file_result(out_ref, stop_ref, err_ref, file_idx, res);
                            }
                            DequeuedTask::LargeProbe(file_idx) => {
                                let name = candidates_ref[file_idx].0.clone();
                                let mut immediate_res: Option<FileSearchResult> = None;
                                let mut tail_to_spawn: Option<(Arc<SharedLargeTail>, usize)> = None;

                                if !stop_ref.load(Ordering::Relaxed) {
                                    let file_path = dir_ref.join(&name);
                                    match open_regular_nofollow(&file_path) {
                                        SafeOpen::Skip => {
                                            immediate_res = Some(FileSearchResult::NoMatch);
                                        }
                                        SafeOpen::Fallback => {
                                            immediate_res =
                                                Some(FileSearchResult::Fallback { name });
                                        }
                                        SafeOpen::Opened(mut file, meta) => {
                                            let file_size = meta.len();
                                            if file_size == 0 {
                                                immediate_res = Some(FileSearchResult::NoMatch);
                                            } else if file_size < SEARCH_PARALLEL_FILE_MIN_BYTES {
                                                let (dev, ino) = file_dev_ino(&meta);
                                                let mut first_sid = None;
                                                let mut first_cwd = None;
                                                let mut first_found = false;
                                                let mut reader = RangeReader::Seq(&mut file);
                                                let out = scan_search_range(
                                                    &mut reader,
                                                    0,
                                                    u64::MAX,
                                                    u64::MAX,
                                                    query_ref,
                                                    prefilter_ref,
                                                    stop_ref,
                                                    None,
                                                    &mut first_found,
                                                    &mut first_sid,
                                                    &mut first_cwd,
                                                    &mut scratch,
                                                );
                                                immediate_res = Some(outcome_to_file_result(
                                                    out,
                                                    name,
                                                    first_sid.unwrap_or_default(),
                                                    first_cwd.unwrap_or_default(),
                                                    file_size,
                                                    dev,
                                                    ino,
                                                ));
                                            } else {
                                                let (dev, ino) = file_dev_ino(&meta);
                                                let probe_end = SEARCH_PROBE_BYTES.min(file_size);
                                                let mut reader = RangeReader::Pread(&file);
                                                let mut first_found = false;
                                                let mut first_sid = None;
                                                let mut first_cwd = None;
                                                let probe_out = scan_search_range(
                                                    &mut reader,
                                                    0,
                                                    probe_end,
                                                    file_size,
                                                    query_ref,
                                                    prefilter_ref,
                                                    stop_ref,
                                                    None,
                                                    &mut first_found,
                                                    &mut first_sid,
                                                    &mut first_cwd,
                                                    &mut scratch,
                                                );
                                                match probe_out {
                                                    RangeScanOutcome::Match { .. }
                                                    | RangeScanOutcome::Fallback => {
                                                        immediate_res =
                                                            Some(outcome_to_file_result(
                                                                probe_out,
                                                                name,
                                                                first_sid.unwrap_or_default(),
                                                                first_cwd.unwrap_or_default(),
                                                                file_size,
                                                                dev,
                                                                ino,
                                                            ));
                                                    }
                                                    RangeScanOutcome::NoMatch => {
                                                        let rem = file_size - probe_end;
                                                        if rem == 0
                                                            || stop_ref.load(Ordering::Relaxed)
                                                        {
                                                            immediate_res =
                                                                Some(FileSearchResult::NoMatch);
                                                        } else if first_found {
                                                            let num_chunks = ((rem
                                                                + SEARCH_CHUNK_BYTES
                                                                - 1)
                                                                / SEARCH_CHUNK_BYTES)
                                                                .max(1)
                                                                as usize;
                                                            let chunk_size = ((rem
                                                                + num_chunks as u64
                                                                - 1)
                                                                / num_chunks as u64)
                                                                .max(1);
                                                            let tail = Arc::new(SharedLargeTail {
                                                                name,
                                                                file,
                                                                file_size,
                                                                dev,
                                                                ino,
                                                                session_id: first_sid
                                                                    .unwrap_or_default(),
                                                                cwd: first_cwd.unwrap_or_default(),
                                                                probe_end,
                                                                chunk_size,
                                                                earliest_hit_chunk:
                                                                    AtomicUsize::new(usize::MAX),
                                                                progress_mu: Mutex::new(
                                                                    TailProgress {
                                                                        results: vec![
                                                                            None;
                                                                            num_chunks
                                                                        ],
                                                                        emitted: false,
                                                                    },
                                                                ),
                                                            });
                                                            tail_to_spawn =
                                                                Some((tail, num_chunks));
                                                        } else {
                                                            // First 2 MiB contained only blank
                                                            // lines: finish sequentially so the
                                                            // first real record header is parsed
                                                            // before chunking.
                                                            let mut seq_reader =
                                                                RangeReader::Pread(&file);
                                                            let seq_out =
                                                                match align_chunk_start_unix(
                                                                    &file,
                                                                    probe_end,
                                                                    file_size,
                                                                    file_size,
                                                                    &mut scratch.read_buf,
                                                                ) {
                                                                    Err(_) => {
                                                                        RangeScanOutcome::Fallback
                                                                    }
                                                                    Ok(None) => {
                                                                        RangeScanOutcome::NoMatch
                                                                    }
                                                                    Ok(Some(aligned_start)) => {
                                                                        scan_search_range(
                                                                            &mut seq_reader,
                                                                            aligned_start,
                                                                            file_size,
                                                                            file_size,
                                                                            query_ref,
                                                                            prefilter_ref,
                                                                            stop_ref,
                                                                            None,
                                                                            &mut first_found,
                                                                            &mut first_sid,
                                                                            &mut first_cwd,
                                                                            &mut scratch,
                                                                        )
                                                                    }
                                                                };
                                                            immediate_res =
                                                                Some(outcome_to_file_result(
                                                                    seq_out,
                                                                    name,
                                                                    first_sid.unwrap_or_default(),
                                                                    first_cwd.unwrap_or_default(),
                                                                    file_size,
                                                                    dev,
                                                                    ino,
                                                                ));
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                // Always decrement active_probes and wake waiters if continuations
                                // were added or no more work remains.
                                {
                                    let mut q = queue_mu_ref.lock().unwrap();
                                    q.active_probes -= 1;
                                    if let Some((tail, num_chunks)) = tail_to_spawn {
                                        for chunk_idx in 0..num_chunks {
                                            q.continuations.push(TailChunkTask {
                                                file_idx,
                                                chunk_idx,
                                                tail: Arc::clone(&tail),
                                            });
                                        }
                                        queue_cv_ref.notify_all();
                                    } else if q.active_probes == 0
                                        && q.next_file >= total
                                        && q.continuations.is_empty()
                                    {
                                        queue_cv_ref.notify_all();
                                    }
                                }

                                if let Some(res) = immediate_res {
                                    emit_search_file_result(
                                        out_ref, stop_ref, err_ref, file_idx, res,
                                    );
                                }
                            }
                            DequeuedTask::TailChunk(tc) => {
                                let TailChunkTask {
                                    file_idx,
                                    chunk_idx,
                                    tail,
                                } = tc;
                                let outcome = if tail.earliest_hit_chunk.load(Ordering::Relaxed)
                                    < chunk_idx
                                {
                                    RangeScanOutcome::NoMatch
                                } else {
                                    let nom_start =
                                        tail.probe_end + (chunk_idx as u64) * tail.chunk_size;
                                    let nom_end = (tail.probe_end
                                        + ((chunk_idx as u64 + 1) * tail.chunk_size))
                                        .min(tail.file_size);
                                    let out = if nom_start >= tail.file_size {
                                        RangeScanOutcome::NoMatch
                                    } else {
                                        match align_chunk_start_unix(
                                            &tail.file,
                                            nom_start,
                                            nom_end,
                                            tail.file_size,
                                            &mut scratch.read_buf,
                                        ) {
                                            Err(_) => RangeScanOutcome::Fallback,
                                            Ok(None) => RangeScanOutcome::NoMatch,
                                            Ok(Some(aligned_start)) => {
                                                let mut reader = RangeReader::Pread(&tail.file);
                                                let mut first_found = true;
                                                let mut sid = None;
                                                let mut cwd = None;
                                                scan_search_range(
                                                    &mut reader,
                                                    aligned_start,
                                                    nom_end,
                                                    tail.file_size,
                                                    query_ref,
                                                    prefilter_ref,
                                                    stop_ref,
                                                    Some((&tail.earliest_hit_chunk, chunk_idx)),
                                                    &mut first_found,
                                                    &mut sid,
                                                    &mut cwd,
                                                    &mut scratch,
                                                )
                                            }
                                        }
                                    };
                                    if !matches!(out, RangeScanOutcome::NoMatch) {
                                        tail.earliest_hit_chunk
                                            .fetch_min(chunk_idx, Ordering::Relaxed);
                                    }
                                    out
                                };

                                let to_emit = {
                                    let mut pg = tail.progress_mu.lock().unwrap();
                                    pg.results[chunk_idx] = Some(outcome);
                                    if pg.emitted {
                                        None
                                    } else {
                                        let mut resolved: Option<RangeScanOutcome> = None;
                                        let mut all_done = true;
                                        for slot in &pg.results {
                                            match slot {
                                                None => {
                                                    all_done = false;
                                                    break;
                                                }
                                                Some(RangeScanOutcome::NoMatch) => {}
                                                Some(hit_or_fb) => {
                                                    resolved = Some(*hit_or_fb);
                                                    break;
                                                }
                                            }
                                        }
                                        if let Some(r_out) = resolved {
                                            pg.emitted = true;
                                            Some(outcome_to_file_result(
                                                r_out,
                                                tail.name.clone(),
                                                tail.session_id.clone(),
                                                tail.cwd.clone(),
                                                tail.file_size,
                                                tail.dev,
                                                tail.ino,
                                            ))
                                        } else if all_done {
                                            pg.emitted = true;
                                            Some(FileSearchResult::NoMatch)
                                        } else {
                                            None
                                        }
                                    }
                                };

                                // Drop Arc<SharedLargeTail> before emitting so the File fd
                                // closes immediately once the last chunk finishes.
                                drop(tail);
                                if let Some(res) = to_emit {
                                    emit_search_file_result(
                                        out_ref, stop_ref, err_ref, file_idx, res,
                                    );
                                }
                            }
                        }

                        if stop_ref.load(Ordering::Relaxed) {
                            let _q = queue_mu_ref.lock().unwrap();
                            queue_cv_ref.notify_all();
                            break;
                        }
                    }
                });
            }
        });
    }

    #[cfg(not(unix))]
    {
        let next_idx = AtomicUsize::new(0);
        let worker_count = threads.max(1).min(total.max(1));

        thread::scope(|s| {
            for _ in 0..worker_count {
                let dir_ref = &chats_dir;
                let candidates_ref = &candidates;
                let query_ref = folded_query.as_str();
                let prefilter_ref = &prefilter;
                let next_ref = &next_idx;
                let stop_ref = &stop;
                let out_ref = &out_state;
                let err_ref = &write_error;
                s.spawn(move || {
                    let mut scratch = SearchWorkerScratch::new();
                    loop {
                        if stop_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= total {
                            break;
                        }
                        let name = candidates_ref[idx].0.clone();
                        let res = scan_one_search_file(
                            dir_ref,
                            name,
                            query_ref,
                            prefilter_ref,
                            stop_ref,
                            &mut scratch,
                        );
                        emit_search_file_result(out_ref, stop_ref, err_ref, idx, res);
                    }
                });
            }
        });
    }

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(err);
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut guard = out_state.lock().unwrap();
    if let Err(e) = guard
        .0
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.0.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}

// ---------- Usage replay & token ledger aggregation ----------

const MAX_USAGE_LINE_BYTES: usize = 64 * 1024 * 1024;
const MAX_LEDGER_LINE_BYTES: usize = 16 * 1024 * 1024;
const USAGE_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_TRACKED_EXECUTION_IDS: usize = 10_000;
const MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS: usize = 10_000;
#[cfg(unix)]
const TOKEN_LEDGER_PARALLEL_MIN_BYTES: u64 = 1024 * 1024;

#[inline]
fn contains_bytes_anchored(hay: &[u8], needle: &[u8], anchor_idx: usize) -> bool {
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
fn has_unicode_line_sep(bytes: &[u8]) -> bool {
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

fn write_json_f64<W: Write>(w: &mut W, v: f64) -> io::Result<()> {
    if v == 0.0 {
        return w.write_all(b"0");
    }
    if v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0 {
        write!(w, "{}", v as i64)
    } else {
        write!(w, "{}", v)
    }
}

fn parse_ascii_digits(b: &[u8]) -> Option<i64> {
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

fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn days_in_month(year: i64, month: i64) -> i64 {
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

/// Strictly parses RFC-3339 / ES ISO-8601 timestamps matching
/// `YYYY-MM-DDTHH:MM:SS(.d{1,3})?(Z|[+-]HH:MM)` for years 1970..=9999.
/// Anything outside this grammar returns `None` so callers fall back to V8 `Date.parse`.
fn parse_strict_iso8601_ms(s: &str) -> Option<i64> {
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

fn is_js_object_prototype_prop(name: &str) -> bool {
    matches!(
        name,
        "__proto__"
            | "constructor"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    )
}

/// Outcome of the depth-1 `forkedFrom` pre-check for one transcript line.
enum ForkCheck {
    /// No raw `"forkedFrom"` substring at all — the common case.
    Clean,
    /// A single well-formed object carries a raw top-level `forkedFrom` key.
    /// JS `retainTranscriptRows` drops exactly this row; skip it, keep the file.
    Forked,
    /// The substring sits inside a string/nested payload (JS re-stringifies the
    /// retained row, which this scan cannot reproduce), or the line is malformed
    /// or `}{`-glued (JS recovers multiple records). Defer to the JS authority.
    Fallback,
}

/// Detects a raw top-level `forkedFrom` key without JSON-parsing the payload.
/// Mirrors the depth-1 rule of JS `hasTopLevelForkedFrom` / `Object.hasOwn`:
/// only an unescaped key directly under the root object counts, never the
/// string `"forkedFrom"` quoted inside a tool output. Glued or malformed lines
/// fall back so JS recovery stays authoritative.
fn line_fork_check(trimmed: &[u8]) -> ForkCheck {
    if !contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 7) {
        return ForkCheck::Clean;
    }
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return ForkCheck::Fallback;
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut d = Depth1::new(true);
    let mut forked = false;
    while i < len {
        let c = trimmed[i];
        if c == b'"' {
            let tok = match scan_string_token(trimmed, i) {
                Some(t) => t,
                None => return ForkCheck::Fallback,
            };
            i = tok.next;
            if d.at_key() {
                d.expect_key = false;
                if !tok.has_escape && tok.key(trimmed) == b"forkedFrom" {
                    // Match JS hasTopLevelForkedFrom strictly: preceded by `{`
                    // or `,` (with optional spaces/tabs) and followed by `:`.
                    // A malformed >64 KiB line failing this check is kept by
                    // JS, so fall back rather than dropping it.
                    let mut before = tok.token_start;
                    while before > 0 && matches!(trimmed[before - 1], b' ' | b'\t') {
                        before -= 1;
                    }
                    let mut after = i;
                    while after < len && matches!(trimmed[after], b' ' | b'\t') {
                        after += 1;
                    }
                    if before > 0
                        && matches!(trimmed[before - 1], b'{' | b',')
                        && after < len
                        && trimmed[after] == b':'
                    {
                        forked = true;
                    } else {
                        return ForkCheck::Fallback;
                    }
                }
            }
            continue;
        }
        match d.step(c) {
            Depth1Step::Continue => i += 1,
            Depth1Step::Closed => {
                i += 1;
                if !d.clean_close(i, len) {
                    return ForkCheck::Fallback;
                }
                return if forked {
                    ForkCheck::Forked
                } else {
                    ForkCheck::Fallback
                };
            }
            Depth1Step::Malformed => return ForkCheck::Fallback,
        }
    }
    ForkCheck::Fallback
}

/// Mirrors JS `extractJsonStringField(line, 'timestamp')`: the FIRST raw
/// `"timestamp"` substring followed by `:` (spaces/tabs allowed) and a closed
/// JSON string value, anywhere in the line (depth-blind, exactly like the JS
/// raw scan). A nested payload timestamp preceding the top-level one therefore
/// wins, matching JS. `Err` on a matched value that cannot be strictly
/// unescaped: JS keeps the raw text, which then fails strict-ISO and falls back
/// here too, so deferring to JS preserves parity.
fn first_timestamp_field(trimmed: &[u8]) -> Result<Option<String>, ()> {
    const NEEDLE: &[u8] = b"\"timestamp\"";
    let len = trimmed.len();
    let mut search_from = 0usize;
    while search_from + NEEDLE.len() <= len {
        let Some(rel) = trimmed[search_from..]
            .windows(NEEDLE.len())
            .position(|w| w == NEEDLE)
        else {
            break;
        };
        let key_offset = search_from + rel;
        let mut i = key_offset + NEEDLE.len();
        while i < len && (trimmed[i] == b' ' || trimmed[i] == b'\t') {
            i += 1;
        }
        if i >= len || trimmed[i] != b':' {
            search_from = key_offset + 1;
            continue;
        }
        i += 1;
        while i < len && (trimmed[i] == b' ' || trimmed[i] == b'\t') {
            i += 1;
        }
        if i >= len || trimmed[i] != b'"' {
            search_from = key_offset + 1;
            continue;
        }
        let mut j = i + 1;
        let mut closed = false;
        while j < len {
            match trimmed[j] {
                b'\\' => {
                    if j + 1 >= len {
                        break;
                    }
                    j += 2;
                }
                b'"' => {
                    closed = true;
                    break;
                }
                _ => j += 1,
            }
        }
        if !closed {
            return Ok(None);
        }
        let mut p = JsonParser {
            b: trimmed,
            i,
            hit_depth_limit: false,
        };
        return Ok(Some(p.parse_string()?));
    }
    Ok(None)
}

/// Result of parsing a single transcript line for usage replay.
struct ParsedUsageLine {
    /// Structural top-level `"timestamp"` (`JSON.parse` / `extractLastTopLevelTimestamp`
    /// semantics), used for the session end timestamp.
    top_timestamp: Option<String>,
    /// True when a `"timestamp"` substring precedes the top-level key (or
    /// appears with no top-level key), meaning JS `extractJsonStringField`'s
    /// first raw match can differ and must be read via `first_timestamp_field`.
    row_ts_differs: bool,
    /// Parsed `ui_telemetry` event, if this line is a `system/ui_telemetry` row.
    ui_event: Option<ParsedUiTelemetryEvent>,
}

const FORK_PARSE_UTF8_BOUND: usize = 64 * 1024 * 3;

#[derive(Debug, PartialEq)]
enum FastUsageLine {
    NonTelemetry {
        top_timestamp: Option<String>,
        row_ts_differs: bool,
    },
    NeedsTelemetry,
    Forked,
}

/// Verifies a transcript JSON object line in a single SWAR-accelerated pass
/// without building a DOM, combining raw `U+2028`/`U+2029` detection,
/// top-level `forkedFrom` detection (for lines exceeding JS's 64 KiB UTF-16
/// `parseLineTolerant` threshold), top-level `subtype: "ui_telemetry"` routing,
/// glued-object (`}{`) rejection, escaped top-level key rejection, and
/// top-level `"timestamp"` extraction.
fn scan_usage_line_fast(trimmed: &[u8], check_top_forked: bool) -> Result<FastUsageLine, ()> {
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return Err(());
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut d = Depth1::new(true);
    let mut top_timestamp: Option<String> = None;
    let mut row_ts_differs = false;
    let mut seen_subtype = false;
    let mut seen_top_forked = false;

    while i < len {
        let c = trimmed[i];
        if c == b'"' {
            let token_start = i;
            let str_start = i + 1;
            i += 1;
            let mut has_escape = false;
            let mut closed = false;
            while i < len {
                i = find_quote_backslash_or_e2(trimmed, i);
                if i >= len {
                    break;
                }
                let ch = trimmed[i];
                if ch == b'"' {
                    closed = true;
                    break;
                }
                if ch == 0xE2 {
                    if i + 2 < len
                        && trimmed[i + 1] == 0x80
                        && (trimmed[i + 2] == 0xA8 || trimmed[i + 2] == 0xA9)
                    {
                        return Err(());
                    }
                    i += 1;
                    continue;
                }
                has_escape = true;
                i += 2;
            }
            if !closed {
                return Err(());
            }
            let str_end = i;
            i += 1;

            if d.at_key() {
                d.expect_key = false;
                if has_escape {
                    return Err(());
                }
                let key = &trimmed[str_start..str_end];
                if key == b"timestamp" {
                    if top_timestamp.is_some() {
                        return Err(());
                    }
                    row_ts_differs =
                        contains_bytes_anchored(&trimmed[..token_start], b"\"timestamp\"", 3);
                    let mut p = JsonParser {
                        b: trimmed,
                        i,
                        hit_depth_limit: false,
                    };
                    p.expect_byte(b':')?;
                    p.skip_ws();
                    if p.peek() != Some(b'"') {
                        return Err(());
                    }
                    let val = p.parse_string()?;
                    p.skip_ws();
                    if !matches!(p.peek(), Some(b',') | Some(b'}')) {
                        return Err(());
                    }
                    top_timestamp = Some(val);
                    i = p.i;
                    continue;
                } else if key == b"subtype" {
                    if seen_subtype {
                        return Err(());
                    }
                    seen_subtype = true;
                    let mut p = JsonParser {
                        b: trimmed,
                        i,
                        hit_depth_limit: false,
                    };
                    p.expect_byte(b':')?;
                    p.skip_ws();
                    if p.peek() == Some(b'"') {
                        let val_start = p.i;
                        p.skip_string()?;
                        let raw_val = &trimmed[val_start..p.i];
                        if raw_val.contains(&b'\\') || has_unicode_line_sep(raw_val) {
                            return Err(());
                        }
                        if raw_val == b"\"ui_telemetry\"" {
                            return Ok(FastUsageLine::NeedsTelemetry);
                        }
                        p.skip_ws();
                        if !matches!(p.peek(), Some(b',') | Some(b'}')) {
                            return Err(());
                        }
                        i = p.i;
                        continue;
                    }
                } else if check_top_forked && key == b"forkedFrom" {
                    let mut before = token_start;
                    while before > 0 && matches!(trimmed[before - 1], b' ' | b'\t') {
                        before -= 1;
                    }
                    let mut after = i;
                    while after < len && matches!(trimmed[after], b' ' | b'\t') {
                        after += 1;
                    }
                    if before > 0
                        && matches!(trimmed[before - 1], b'{' | b',')
                        && after < len
                        && trimmed[after] == b':'
                    {
                        seen_top_forked = true;
                    } else {
                        return Err(());
                    }
                }
            } else if d.at_depth1() && !has_escape {
                let key = &trimmed[str_start..str_end];
                if key == b"timestamp" || (check_top_forked && key == b"forkedFrom") {
                    // Corrupt depth-1 `"timestamp":` or `"forkedFrom":`
                    // appearing where no key is expected (e.g. missing comma):
                    // JS raw scanners still match it, so fall back for parity.
                    let mut k = i;
                    while k < len && matches!(trimmed[k], b' ' | b'\t') {
                        k += 1;
                    }
                    if k < len && trimmed[k] == b':' {
                        return Err(());
                    }
                }
            }
            continue;
        }
        if c >= 0x80 {
            return Err(());
        }
        match d.step(c) {
            Depth1Step::Continue => i += 1,
            Depth1Step::Closed => {
                i += 1;
                if !d.clean_close(i, len) {
                    return Err(());
                }
                if seen_top_forked {
                    return Ok(FastUsageLine::Forked);
                }
                if top_timestamp.is_none() {
                    row_ts_differs = contains_bytes_anchored(trimmed, b"\"timestamp\"", 3);
                } else if row_ts_differs && trimmed.len() <= FORK_PARSE_UTF8_BOUND {
                    // When a nested `"timestamp"` precedes the top-level
                    // one and the line can fall within JS's 64 KiB UTF-16
                    // parse threshold (at most 3 UTF-8 bytes per UTF-16
                    // code unit), JS `parseLineTolerant` rejects syntax
                    // errors elsewhere on the line and falls back to
                    // `lastTsFallback`. Verify full JSON syntax so corrupt
                    // lines defer to JS instead of diverging on endTs.
                    let mut vp = JsonParser::new(trimmed);
                    vp.skip_value(0)?;
                    vp.ensure_eof()?;
                }
                return Ok(FastUsageLine::NonTelemetry {
                    top_timestamp,
                    row_ts_differs,
                });
            }
            Depth1Step::Malformed => return Err(()),
        }
    }
    Err(())
}

struct UsageHeader {
    session_id: String,
    cwd: String,
    timestamp: Option<String>,
}

fn parse_usage_header_line(trimmed: &[u8]) -> Result<Option<UsageHeader>, ()> {
    let mut p = JsonParser::new(trimmed);
    p.expect_byte(b'{')?;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        p.ensure_eof()?;
        return Ok(None);
    }
    let mut session_id: Option<String> = None;
    let mut seen_session_id = false;
    let mut cwd: Option<String> = None;
    let mut seen_cwd = false;
    let mut timestamp: Option<String> = None;
    let mut seen_timestamp = false;

    loop {
        p.skip_ws();
        let key_start = p.i;
        let key = p.parse_key()?;
        let key_escaped = trimmed[key_start..p.i].contains(&b'\\');
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "forkedFrom" => return Err(()),
            "sessionId" => {
                if seen_session_id || key_escaped {
                    return Err(());
                }
                seen_session_id = true;
                if p.peek() == Some(b'"') {
                    session_id = Some(p.parse_string()?);
                } else if p.b[p.i..].starts_with(b"null") {
                    p.i += 4;
                    session_id = None;
                } else {
                    return Err(());
                }
            }
            "cwd" => {
                if seen_cwd || key_escaped {
                    return Err(());
                }
                seen_cwd = true;
                if p.peek() == Some(b'"') {
                    cwd = Some(p.parse_string()?);
                } else {
                    return Err(());
                }
            }
            "timestamp" => {
                if seen_timestamp || key_escaped {
                    return Err(());
                }
                seen_timestamp = true;
                if p.peek() == Some(b'"') {
                    timestamp = Some(p.parse_string()?);
                } else if p.b[p.i..].starts_with(b"null") {
                    p.i += 4;
                    timestamp = None;
                } else {
                    return Err(());
                }
            }
            _ => p.skip_value(1)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return Err(()),
        }
    }
    p.ensure_eof()?;

    match session_id {
        Some(sid) if !sid.is_empty() => {
            let cwd_str = cwd.ok_or(())?;
            Ok(Some(UsageHeader {
                session_id: sid,
                cwd: cwd_str,
                timestamp,
            }))
        }
        _ => Ok(None),
    }
}

#[derive(Default)]
struct UsageModelCounters {
    requests: f64,
    errors: f64,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
    total_latency_ms: f64,
    error_latency_ms: f64,
}

#[derive(Default)]
struct UsageToolCounters {
    count: f64,
    success: f64,
    fail: f64,
    total_duration_ms: f64,
}

struct PostRunApiEvent {
    is_error: bool,
    execution_id: String,
    effective_time: i64,
    model: String,
    duration_ms: f64,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
}

const MAX_POST_RUN_API_EVENTS: usize = 20_000;

#[derive(Default)]
struct FileUsageAccum {
    has_events: bool,
    has_unreadable_time: bool,
    max_observed_time: Option<i64>,
    first_event_time: Option<i64>,
    latest_event_time: Option<i64>,
    model_order: Vec<String>,
    models: BTreeMap<String, UsageModelCounters>,
    tool_total_calls: f64,
    tool_total_success: f64,
    tool_total_fail: f64,
    tool_order: Vec<String>,
    tools_by_name: BTreeMap<String, UsageToolCounters>,
    lines_added: f64,
    lines_removed: f64,
    exec_ids_overflowed: bool,
    seen_exec_id_events: usize,
    request_execution_ids: HashSet<String>,
    successful_request_execution_ids: HashSet<String>,
    post_run_api_events: Vec<PostRunApiEvent>,
}

impl FileUsageAccum {
    fn observe_time(&mut self, t: i64) {
        self.max_observed_time = Some(match self.max_observed_time {
            Some(prev) => prev.max(t),
            None => t,
        });
    }

    fn record_execution_id(&mut self, id: Option<&str>, successful: bool) {
        let Some(id_str) = id else { return };
        if id_str.is_empty() || self.exec_ids_overflowed {
            return;
        }
        if !self.request_execution_ids.contains(id_str)
            && self.request_execution_ids.len() >= MAX_TRACKED_EXECUTION_IDS
        {
            self.exec_ids_overflowed = true;
            self.request_execution_ids.clear();
            self.successful_request_execution_ids.clear();
            return;
        }
        self.request_execution_ids.insert(id_str.to_string());
        if successful {
            if !self.successful_request_execution_ids.contains(id_str)
                && self.successful_request_execution_ids.len() >= MAX_TRACKED_EXECUTION_IDS
            {
                self.exec_ids_overflowed = true;
                self.request_execution_ids.clear();
                self.successful_request_execution_ids.clear();
                return;
            }
            self.successful_request_execution_ids
                .insert(id_str.to_string());
        }
    }

    fn all_counters_finite(&self) -> bool {
        if !(self.tool_total_calls.is_finite()
            && self.tool_total_success.is_finite()
            && self.tool_total_fail.is_finite()
            && self.lines_added.is_finite()
            && self.lines_removed.is_finite())
        {
            return false;
        }
        for m in self.models.values() {
            if !(m.requests.is_finite()
                && m.errors.is_finite()
                && m.input_tokens.is_finite()
                && m.output_tokens.is_finite()
                && m.cached_tokens.is_finite()
                && m.thoughts_tokens.is_finite()
                && m.total_tokens.is_finite()
                && m.total_latency_ms.is_finite()
                && m.error_latency_ms.is_finite())
            {
                return false;
            }
        }
        for t in self.tools_by_name.values() {
            if !(t.count.is_finite()
                && t.success.is_finite()
                && t.fail.is_finite()
                && t.total_duration_ms.is_finite())
            {
                return false;
            }
        }
        for ev in &self.post_run_api_events {
            if !(ev.duration_ms.is_finite()
                && ev.input_tokens.is_finite()
                && ev.output_tokens.is_finite()
                && ev.cached_tokens.is_finite()
                && ev.thoughts_tokens.is_finite()
                && ev.total_tokens.is_finite())
            {
                return false;
            }
        }
        true
    }
}

#[derive(Default)]
struct ParsedUiTelemetryEvent {
    event_name: Option<String>,
    event_timestamp: Option<String>,
    execution_id: Option<String>,
    has_non_empty_execution_id: bool,
    model: Option<String>,
    duration_ms: Option<f64>,
    input_token_count: Option<f64>,
    output_token_count: Option<f64>,
    cached_content_token_count: Option<f64>,
    thoughts_token_count: Option<f64>,
    total_token_count: Option<f64>,
    function_name: Option<String>,
    success: Option<bool>,
    model_added_lines: Option<f64>,
    model_removed_lines: Option<f64>,
}

fn parse_tool_metadata_lines(p: &mut JsonParser<'_>) -> Result<(Option<f64>, Option<f64>), ()> {
    p.skip_ws();
    if p.b[p.i..].starts_with(b"null") {
        p.i += 4;
        return Ok((None, None));
    }
    if p.peek() != Some(b'{') {
        p.skip_value(3)?;
        return Ok((None, None));
    }
    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((None, None));
    }
    let mut added: Option<f64> = None;
    let mut seen_added = false;
    let mut removed: Option<f64> = None;
    let mut seen_removed = false;
    loop {
        let key = p.parse_str_cow()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_ref() {
            "model_added_lines" => {
                if seen_added {
                    return Err(());
                }
                seen_added = true;
                if p.b[p.i..].starts_with(b"null") {
                    p.i += 4;
                } else {
                    added = Some(p.parse_number_f64()?);
                }
            }
            "model_removed_lines" => {
                if seen_removed {
                    return Err(());
                }
                seen_removed = true;
                if p.b[p.i..].starts_with(b"null") {
                    p.i += 4;
                } else {
                    removed = Some(p.parse_number_f64()?);
                }
            }
            _ => p.skip_value(4)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return Err(()),
        }
    }
    Ok((added, removed))
}

fn parse_ui_event_object(
    p: &mut JsonParser<'_>,
    need_execution_id: bool,
) -> Result<Option<ParsedUiTelemetryEvent>, ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(2)?;
        return Ok(None);
    }
    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(Some(ParsedUiTelemetryEvent::default()));
    }
    let mut ev = ParsedUiTelemetryEvent::default();
    let mut seen_mask: u32 = 0;
    let mut is_lifecycle = false;

    loop {
        let key = p.parse_str_cow()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        let bit: u32 = match key.as_ref() {
            "event.name" => 1 << 0,
            "event.timestamp" => 1 << 1,
            "execution_id" => 1 << 2,
            "model" => 1 << 3,
            "duration_ms" => 1 << 4,
            "input_token_count" => 1 << 5,
            "output_token_count" => 1 << 6,
            "cached_content_token_count" => 1 << 7,
            "thoughts_token_count" => 1 << 8,
            "total_token_count" => 1 << 9,
            "function_name" => 1 << 10,
            "success" => 1 << 11,
            "metadata" => 1 << 12,
            _ => 0,
        };
        if bit != 0 {
            if (seen_mask & bit) != 0 {
                return Err(());
            }
            seen_mask |= bit;
        }

        if is_lifecycle {
            p.skip_value(3)?;
        } else {
            match key.as_ref() {
                "event.name" => {
                    if p.peek() == Some(b'"') {
                        let name = p.parse_str_cow()?;
                        if matches!(
                            name.as_ref(),
                            "request_lifecycle" | "tool_lifecycle" | "hook_lifecycle"
                        ) {
                            is_lifecycle = true;
                        } else {
                            ev.event_name = Some(name.into_owned());
                        }
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "event.timestamp" => {
                    if p.peek() == Some(b'"') {
                        ev.event_timestamp = Some(p.parse_string()?);
                    } else if p.b[p.i..].starts_with(b"null") {
                        p.i += 4;
                    } else {
                        return Err(());
                    }
                }
                "execution_id" => {
                    if p.peek() == Some(b'"') {
                        if need_execution_id {
                            let s = p.parse_string()?;
                            ev.has_non_empty_execution_id = !s.is_empty();
                            ev.execution_id = Some(s);
                        } else {
                            let s = p.parse_str_cow()?;
                            ev.has_non_empty_execution_id = !s.is_empty();
                        }
                    } else if p.b[p.i..].starts_with(b"null") {
                        p.i += 4;
                    } else {
                        return Err(());
                    }
                }
                "model" => {
                    if p.peek() == Some(b'"') {
                        ev.model = Some(p.parse_string()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "duration_ms" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.duration_ms = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "input_token_count" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.input_token_count = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "output_token_count" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.output_token_count = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "cached_content_token_count" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.cached_content_token_count = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "thoughts_token_count" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.thoughts_token_count = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "total_token_count" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        ev.total_token_count = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "function_name" => {
                    if p.peek() == Some(b'"') {
                        ev.function_name = Some(p.parse_string()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "success" => {
                    if matches!(p.peek(), Some(b't' | b'f')) {
                        ev.success = Some(p.parse_bool()?);
                    } else {
                        p.skip_value(3)?;
                    }
                }
                "metadata" => {
                    let (added, removed) = parse_tool_metadata_lines(p)?;
                    ev.model_added_lines = added;
                    ev.model_removed_lines = removed;
                }
                _ => p.skip_value(3)?,
            }
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return Err(()),
        }
    }
    if is_lifecycle {
        return Ok(None);
    }
    Ok(Some(ev))
}

/// Returns the top-level `timestamp`, the parsed `uiEvent` (when this is a
/// `system/ui_telemetry` row), and `row_ts_differs` (see
/// `scan_usage_line_fast`). Fork rows are pre-filtered by
/// `line_fork_check`; an escaped top-level `forkedFrom` key still errs here.
fn parse_usage_telemetry_line(
    trimmed: &[u8],
    need_execution_id: bool,
) -> Result<ParsedUsageLine, ()> {
    let mut p = JsonParser::new(trimmed);
    p.expect_byte(b'{')?;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        p.ensure_eof()?;
        return Ok(ParsedUsageLine {
            top_timestamp: None,
            row_ts_differs: false,
            ui_event: None,
        });
    }

    let mut is_system_type = false;
    let mut seen_type = false;
    let mut is_ui_telemetry_subtype = false;
    let mut seen_subtype = false;
    let mut timestamp: Option<String> = None;
    let mut seen_timestamp = false;
    let mut ts_key_offset: usize = 0;
    let mut ui_event: Option<ParsedUiTelemetryEvent> = None;
    let mut seen_payload = false;

    loop {
        p.skip_ws();
        let key_start = p.i;
        let key = p.parse_str_cow()?;
        let key_escaped = trimmed[key_start..p.i].contains(&b'\\');
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_ref() {
            "forkedFrom" => return Err(()),
            "type" => {
                if seen_type || key_escaped {
                    return Err(());
                }
                seen_type = true;
                if p.peek() == Some(b'"') {
                    is_system_type = p.parse_str_cow()?.as_ref() == "system";
                } else {
                    p.skip_value(1)?;
                }
            }
            "subtype" => {
                if seen_subtype || key_escaped {
                    return Err(());
                }
                seen_subtype = true;
                if p.peek() == Some(b'"') {
                    is_ui_telemetry_subtype = p.parse_str_cow()?.as_ref() == "ui_telemetry";
                } else {
                    p.skip_value(1)?;
                }
            }
            "timestamp" => {
                if seen_timestamp || key_escaped {
                    return Err(());
                }
                seen_timestamp = true;
                ts_key_offset = key_start;
                if p.peek() == Some(b'"') {
                    timestamp = Some(p.parse_string()?);
                } else {
                    return Err(());
                }
            }
            "systemPayload" => {
                if seen_payload || key_escaped {
                    return Err(());
                }
                seen_payload = true;
                if p.peek() == Some(b'{') {
                    p.i += 1;
                    p.skip_ws();
                    if p.peek() == Some(b'}') {
                        p.i += 1;
                    } else {
                        let mut seen_ui_event = false;
                        loop {
                            let sk = p.parse_str_cow()?;
                            p.expect_byte(b':')?;
                            p.skip_ws();
                            if sk.as_ref() == "uiEvent" {
                                if seen_ui_event {
                                    return Err(());
                                }
                                seen_ui_event = true;
                                ui_event = parse_ui_event_object(&mut p, need_execution_id)?;
                            } else {
                                p.skip_value(2)?;
                            }
                            p.skip_ws();
                            match p.peek() {
                                Some(b',') => p.i += 1,
                                Some(b'}') => {
                                    p.i += 1;
                                    break;
                                }
                                _ => return Err(()),
                            }
                        }
                    }
                } else {
                    p.skip_value(1)?;
                }
            }
            _ => p.skip_value(1)?,
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                break;
            }
            _ => return Err(()),
        }
    }
    p.ensure_eof()?;

    let row_ts_differs = if timestamp.is_some() {
        contains_bytes_anchored(&trimmed[..ts_key_offset], b"\"timestamp\"", 3)
    } else {
        contains_bytes_anchored(trimmed, b"\"timestamp\"", 3)
    };
    let is_ui_telemetry = is_system_type && is_ui_telemetry_subtype;
    Ok(ParsedUsageLine {
        top_timestamp: timestamp,
        row_ts_differs,
        ui_event: if is_ui_telemetry { ui_event } else { None },
    })
}

struct UsageFileMeta {
    path: String,
    is_regular_entry: bool,
    size: u64,
    mtime_ms: f64,
    mtime_secs: i64,
    mtime_nanos: i64,
}

enum UsageFileResult {
    Ok {
        idx: usize,
        header: UsageHeader,
        end_timestamp: Option<String>,
        last_ts_fallback: Option<String>,
        accum: FileUsageAccum,
        omit_exec_ids: bool,
    },
    Empty {
        idx: usize,
    },
    Skip {
        idx: usize,
    },
    Fallback {
        idx: usize,
    },
}

fn apply_ui_telemetry_event(
    accum: &mut FileUsageAccum,
    ev: ParsedUiTelemetryEvent,
    row_time: Option<i64>,
    after_ms: Option<i64>,
    collect_exec_ids: bool,
) -> Result<(), ()> {
    let event_name = ev.event_name.as_deref().unwrap_or("");
    if matches!(
        event_name,
        "request_lifecycle" | "tool_lifecycle" | "hook_lifecycle"
    ) {
        return Ok(());
    }

    let event_time = match ev.event_timestamp.as_deref() {
        Some("") | None => None,
        Some(ts) => Some(parse_strict_iso8601_ms(ts).ok_or(())?),
    };
    let effective_time = event_time.or(row_time);
    match effective_time {
        Some(t) => accum.observe_time(t),
        None => accum.has_unreadable_time = true,
    }

    match event_name {
        "qwen-code.api_response" => {
            let model = ev.model.ok_or(())?;
            if is_js_object_prototype_prop(&model) {
                return Err(());
            }
            let duration_ms = ev.duration_ms.ok_or(())?;
            let input = ev.input_token_count.ok_or(())?;
            let output = ev.output_token_count.ok_or(())?;
            let cached = ev.cached_content_token_count.ok_or(())?;
            let thoughts = ev.thoughts_token_count.ok_or(())?;
            let total = ev.total_token_count.ok_or(())?;

            if let (Some(after), Some(et), Some(eid)) =
                (after_ms, effective_time, ev.execution_id.as_deref())
            {
                if !eid.is_empty() && et > after {
                    if accum.post_run_api_events.len() >= MAX_POST_RUN_API_EVENTS {
                        return Err(());
                    }
                    accum.post_run_api_events.push(PostRunApiEvent {
                        is_error: false,
                        execution_id: eid.to_string(),
                        effective_time: et,
                        model: model.clone(),
                        duration_ms,
                        input_tokens: input,
                        output_tokens: output,
                        cached_tokens: cached,
                        thoughts_tokens: thoughts,
                        total_tokens: total,
                    });
                }
            }

            if collect_exec_ids {
                accum.record_execution_id(ev.execution_id.as_deref(), true);
            } else if ev.has_non_empty_execution_id {
                accum.seen_exec_id_events += 1;
                if accum.seen_exec_id_events > MAX_TRACKED_EXECUTION_IDS {
                    return Err(());
                }
            }
            if !accum.models.contains_key(&model) {
                accum.model_order.push(model.clone());
            }
            let m = accum.models.entry(model).or_default();
            m.requests += 1.0;
            m.total_latency_ms += duration_ms;
            m.input_tokens += input;
            m.output_tokens += output;
            m.cached_tokens += cached;
            m.thoughts_tokens += thoughts;
            m.total_tokens += total;
            accum.has_events = true;
            if let Some(t) = effective_time {
                accum.first_event_time = Some(accum.first_event_time.map_or(t, |p| p.min(t)));
                accum.latest_event_time = Some(accum.latest_event_time.map_or(t, |p| p.max(t)));
            }
        }
        "qwen-code.api_error" => {
            let model = ev.model.ok_or(())?;
            if is_js_object_prototype_prop(&model) {
                return Err(());
            }
            let duration_ms = ev.duration_ms.ok_or(())?;

            if let (Some(after), Some(et), Some(eid)) =
                (after_ms, effective_time, ev.execution_id.as_deref())
            {
                if !eid.is_empty() && et > after {
                    if accum.post_run_api_events.len() >= MAX_POST_RUN_API_EVENTS {
                        return Err(());
                    }
                    accum.post_run_api_events.push(PostRunApiEvent {
                        is_error: true,
                        execution_id: eid.to_string(),
                        effective_time: et,
                        model: model.clone(),
                        duration_ms,
                        input_tokens: 0.0,
                        output_tokens: 0.0,
                        cached_tokens: 0.0,
                        thoughts_tokens: 0.0,
                        total_tokens: 0.0,
                    });
                }
            }

            if collect_exec_ids {
                accum.record_execution_id(ev.execution_id.as_deref(), false);
            } else if ev.has_non_empty_execution_id {
                accum.seen_exec_id_events += 1;
                if accum.seen_exec_id_events > MAX_TRACKED_EXECUTION_IDS {
                    return Err(());
                }
            }
            if !accum.models.contains_key(&model) {
                accum.model_order.push(model.clone());
            }
            let m = accum.models.entry(model).or_default();
            m.requests += 1.0;
            m.errors += 1.0;
            m.total_latency_ms += duration_ms;
            m.error_latency_ms += duration_ms;
            accum.has_events = true;
            if let Some(t) = effective_time {
                accum.first_event_time = Some(accum.first_event_time.map_or(t, |p| p.min(t)));
                accum.latest_event_time = Some(accum.latest_event_time.map_or(t, |p| p.max(t)));
            }
        }
        "qwen-code.tool_call" => {
            if let (Some(after), Some(et)) = (after_ms, effective_time) {
                if et >= after {
                    return Ok(());
                }
            }
            let fn_name = ev.function_name.ok_or(())?;
            if is_js_object_prototype_prop(&fn_name) {
                return Err(());
            }
            let duration_ms = ev.duration_ms.ok_or(())?;
            let success = ev.success.ok_or(())?;

            accum.tool_total_calls += 1.0;
            if success {
                accum.tool_total_success += 1.0;
            } else {
                accum.tool_total_fail += 1.0;
            }
            if !accum.tools_by_name.contains_key(&fn_name) {
                accum.tool_order.push(fn_name.clone());
            }
            let tstats = accum.tools_by_name.entry(fn_name).or_default();
            tstats.count += 1.0;
            tstats.total_duration_ms += duration_ms;
            if success {
                tstats.success += 1.0;
            } else {
                tstats.fail += 1.0;
            }
            if let Some(added) = ev.model_added_lines {
                accum.lines_added += added;
            }
            if let Some(removed) = ev.model_removed_lines {
                accum.lines_removed += removed;
            }
            accum.has_events = true;
            if let Some(t) = effective_time {
                accum.first_event_time = Some(accum.first_event_time.map_or(t, |p| p.min(t)));
                accum.latest_event_time = Some(accum.latest_event_time.map_or(t, |p| p.max(t)));
            }
        }
        _ => {}
    }
    Ok(())
}

struct UsageWorkerScratch {
    read_buf: Vec<u8>,
    line_buf: Vec<u8>,
}

impl UsageWorkerScratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; USAGE_READ_BUF_SIZE],
            line_buf: Vec::with_capacity(64 * 1024),
        }
    }
}

fn scan_one_usage_file(
    idx: usize,
    path_str: &str,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&HashSet<String>>,
    stop: &AtomicBool,
    scratch: &mut UsageWorkerScratch,
) -> UsageFileResult {
    let mut file = match open_regular_nofollow(Path::new(path_str)) {
        SafeOpen::Opened(f, _) => f,
        SafeOpen::Skip => return UsageFileResult::Skip { idx },
        SafeOpen::Fallback => return UsageFileResult::Fallback { idx },
    };

    let mut header: Option<UsageHeader> = None;
    let mut collect_exec_ids = !omit_exec_ids_default || force_keep_exec_ids;
    let mut accum = FileUsageAccum::default();
    let mut last_line_ts: Option<String> = None;
    let mut last_ts_fallback: Option<String> = None;
    let mut pending_cr = false;
    scratch.line_buf.clear();

    let process_line = |line_bytes: &[u8],
                        header: &mut Option<UsageHeader>,
                        collect_exec_ids: &mut bool,
                        accum: &mut FileUsageAccum,
                        last_line_ts: &mut Option<String>,
                        last_ts_fallback: &mut Option<String>|
     -> Result<bool, ()> {
        let fast_object_bounds = line_bytes.len() >= 2
            && line_bytes[0] == b'{'
            && line_bytes[line_bytes.len() - 1] == b'}';
        let trimmed = if fast_object_bounds {
            line_bytes
        } else {
            if has_unicode_line_sep(line_bytes) {
                return Err(());
            }
            match trim_js_line_bytes(line_bytes) {
                Some(t) => t,
                None => return Ok(true),
            }
        };

        let is_first = header.is_none();
        let parsed = if is_first {
            if fast_object_bounds && has_unicode_line_sep(trimmed) {
                return Err(());
            }
            match line_fork_check(trimmed) {
                ForkCheck::Forked => return Ok(true),
                ForkCheck::Fallback => return Err(()),
                ForkCheck::Clean => {}
            }
            match parse_usage_header_line(trimmed)? {
                Some(h) => {
                    if !*collect_exec_ids
                        && keep_exec_id_sessions
                            .is_some_and(|set| set.contains(h.session_id.as_str()))
                    {
                        *collect_exec_ids = true;
                    }
                    *header = Some(h);
                }
                None => return Ok(false),
            }
            let need_execution_id = *collect_exec_ids || after_ms.is_some();
            if contains_bytes_anchored(trimmed, b"\"ui_telemetry\"", 3) {
                parse_usage_telemetry_line(trimmed, need_execution_id)?
            } else {
                match scan_usage_line_fast(trimmed, false)? {
                    FastUsageLine::NonTelemetry {
                        top_timestamp,
                        row_ts_differs,
                    } => ParsedUsageLine {
                        top_timestamp,
                        row_ts_differs,
                        ui_event: None,
                    },
                    FastUsageLine::NeedsTelemetry => {
                        parse_usage_telemetry_line(trimmed, need_execution_id)?
                    }
                    FastUsageLine::Forked => return Ok(true),
                }
            }
        } else {
            let check_top_forked = if trimmed.len() <= FORK_PARSE_UTF8_BOUND {
                if contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 7) {
                    if fast_object_bounds && has_unicode_line_sep(trimmed) {
                        return Err(());
                    }
                    match line_fork_check(trimmed) {
                        ForkCheck::Forked => return Ok(true),
                        ForkCheck::Fallback => return Err(()),
                        ForkCheck::Clean => {}
                    }
                }
                false
            } else {
                true
            };
            match scan_usage_line_fast(trimmed, check_top_forked)? {
                FastUsageLine::Forked => return Ok(true),
                FastUsageLine::NonTelemetry {
                    top_timestamp,
                    row_ts_differs,
                } => ParsedUsageLine {
                    top_timestamp,
                    row_ts_differs,
                    ui_event: None,
                },
                FastUsageLine::NeedsTelemetry => {
                    if fast_object_bounds && has_unicode_line_sep(trimmed) {
                        return Err(());
                    }
                    let need_execution_id = *collect_exec_ids || after_ms.is_some();
                    parse_usage_telemetry_line(trimmed, need_execution_id)?
                }
            }
        };

        // Borrow `parsed.top_timestamp` on the common path so we only clone it
        // once (into `*last_ts_fallback`) and move the original into
        // `*last_line_ts`, avoiding an extra per-line allocation. When
        // `row_ts_differs` is true, move `row_ts_owned` directly into
        // `*last_ts_fallback` while keeping `*last_line_ts` distinct.
        let mut row_ts_owned = if parsed.row_ts_differs {
            first_timestamp_field(trimmed)?
        } else {
            None
        };
        let row_ts_ref = if parsed.row_ts_differs {
            row_ts_owned.as_deref()
        } else {
            parsed.top_timestamp.as_deref()
        };

        let row_time = match row_ts_ref {
            Some(ts) => Some(parse_strict_iso8601_ms(ts).ok_or(())?),
            None => None,
        };
        match row_time {
            Some(t) => {
                accum.observe_time(t);
                *last_ts_fallback = if parsed.row_ts_differs {
                    row_ts_owned.take()
                } else {
                    parsed.top_timestamp.clone()
                };
            }
            None => {
                accum.has_unreadable_time = true;
            }
        }
        *last_line_ts = parsed.top_timestamp;

        if let Some(ev) = parsed.ui_event {
            apply_ui_telemetry_event(accum, ev, row_time, after_ms, *collect_exec_ids)?;
        }
        Ok(true)
    };

    loop {
        if stop.load(Ordering::Relaxed) {
            return UsageFileResult::Fallback { idx };
        }
        let n = match file.read(&mut scratch.read_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return UsageFileResult::Fallback { idx },
        };

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if scratch.read_buf[0] == b'\n' {
                i = 1;
            }
        }

        while i < n {
            let seg_start = i;
            i = find_line_break(&scratch.read_buf[..n], i);
            let term = if i < n { Some(scratch.read_buf[i]) } else { None };
            let seg = &scratch.read_buf[seg_start..i];
            if scratch.line_buf.len() + seg.len() > MAX_USAGE_LINE_BYTES {
                return UsageFileResult::Fallback { idx };
            }
            if let Some(t) = term {
                let line_slice = if scratch.line_buf.is_empty() {
                    seg
                } else {
                    scratch.line_buf.extend_from_slice(seg);
                    scratch.line_buf.as_slice()
                };
                match process_line(
                    line_slice,
                    &mut header,
                    &mut collect_exec_ids,
                    &mut accum,
                    &mut last_line_ts,
                    &mut last_ts_fallback,
                ) {
                    Ok(true) => {}
                    Ok(false) => return UsageFileResult::Empty { idx },
                    Err(()) => return UsageFileResult::Fallback { idx },
                }
                scratch.line_buf.clear();

                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if scratch.read_buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
            } else {
                scratch.line_buf.extend_from_slice(seg);
            }
        }
    }

    if !scratch.line_buf.is_empty() {
        match process_line(
            &scratch.line_buf,
            &mut header,
            &mut collect_exec_ids,
            &mut accum,
            &mut last_line_ts,
            &mut last_ts_fallback,
        ) {
            Ok(true) => {}
            Ok(false) => return UsageFileResult::Empty { idx },
            Err(()) => return UsageFileResult::Fallback { idx },
        }
    }

    match header {
        Some(h) => {
            if !accum.all_counters_finite() {
                return UsageFileResult::Fallback { idx };
            }
            UsageFileResult::Ok {
                idx,
                header: h,
                end_timestamp: last_line_ts,
                last_ts_fallback,
                accum,
                omit_exec_ids: !collect_exec_ids,
            }
        }
        None => UsageFileResult::Empty { idx },
    }
}

fn write_usage_meta_fields<W: Write>(w: &mut W, meta: &UsageFileMeta) -> io::Result<()> {
    w.write_all(b",\"path\":")?;
    write_json_str(w, &meta.path)?;
    write!(
        w,
        ",\"reg\":{},\"size\":{},\"mtimeMs\":",
        meta.is_regular_entry, meta.size
    )?;
    if meta.mtime_ms.is_finite() {
        write_json_f64(w, meta.mtime_ms)?;
    } else {
        w.write_all(b"0")?;
    }
    write!(w, ",\"ms\":{},\"mn\":{}", meta.mtime_secs, meta.mtime_nanos)
}

fn write_usage_file_result<W: Write>(
    w: &mut W,
    res: &UsageFileResult,
    meta: Option<&UsageFileMeta>,
) -> io::Result<()> {
    match res {
        UsageFileResult::Empty { idx } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{}", idx)?;
            if let Some(m) = meta {
                write_usage_meta_fields(w, m)?;
            }
            w.write_all(b",\"status\":\"empty\"}\n")
        }
        UsageFileResult::Skip { idx } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{}", idx)?;
            if let Some(m) = meta {
                write_usage_meta_fields(w, m)?;
            }
            w.write_all(b",\"status\":\"skip\"}\n")
        }
        UsageFileResult::Fallback { idx } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{}", idx)?;
            if let Some(m) = meta {
                write_usage_meta_fields(w, m)?;
            }
            w.write_all(b",\"status\":\"fallback\"}\n")
        }
        UsageFileResult::Ok {
            idx,
            header,
            end_timestamp,
            last_ts_fallback,
            accum,
            omit_exec_ids,
        } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{}", idx)?;
            if let Some(m) = meta {
                write_usage_meta_fields(w, m)?;
            }
            w.write_all(b",\"status\":\"ok\",\"sessionId\":")?;
            write_json_str(w, &header.session_id)?;
            w.write_all(b",\"cwd\":")?;
            write_json_str(w, &header.cwd)?;
            w.write_all(b",\"headerTimestamp\":")?;
            match &header.timestamp {
                Some(ts) => write_json_str(w, ts)?,
                None => w.write_all(b"null")?,
            }
            w.write_all(b",\"endTimestamp\":")?;
            match end_timestamp {
                Some(ts) => write_json_str(w, ts)?,
                None => w.write_all(b"null")?,
            }
            w.write_all(b",\"lastTsFallback\":")?;
            match last_ts_fallback {
                Some(ts) => write_json_str(w, ts)?,
                None => w.write_all(b"null")?,
            }
            write!(
                w,
                ",\"hasEvents\":{},\"hasUnreadableTime\":{}",
                accum.has_events, accum.has_unreadable_time
            )?;
            w.write_all(b",\"maxObservedTime\":")?;
            match accum.max_observed_time {
                Some(t) => write!(w, "{}", t)?,
                None => w.write_all(b"null")?,
            }
            w.write_all(b",\"firstEventTime\":")?;
            match accum.first_event_time {
                Some(t) => write!(w, "{}", t)?,
                None => w.write_all(b"null")?,
            }
            w.write_all(b",\"latestEventTime\":")?;
            match accum.latest_event_time {
                Some(t) => write!(w, "{}", t)?,
                None => w.write_all(b"null")?,
            }
            w.write_all(b",\"models\":[")?;
            for (mi, name) in accum.model_order.iter().enumerate() {
                let m = &accum.models[name];
                if mi > 0 {
                    w.write_all(b",")?;
                }
                w.write_all(b"[")?;
                write_json_str(w, name)?;
                w.write_all(b",[")?;
                write_json_f64(w, m.requests)?;
                w.write_all(b",")?;
                write_json_f64(w, m.errors)?;
                w.write_all(b",")?;
                write_json_f64(w, m.input_tokens)?;
                w.write_all(b",")?;
                write_json_f64(w, m.output_tokens)?;
                w.write_all(b",")?;
                write_json_f64(w, m.cached_tokens)?;
                w.write_all(b",")?;
                write_json_f64(w, m.thoughts_tokens)?;
                w.write_all(b",")?;
                write_json_f64(w, m.total_tokens)?;
                w.write_all(b",")?;
                write_json_f64(w, m.total_latency_ms)?;
                w.write_all(b",")?;
                write_json_f64(w, m.error_latency_ms)?;
                w.write_all(b"]]")?;
            }
            w.write_all(b"],\"tools\":[")?;
            write_json_f64(w, accum.tool_total_calls)?;
            w.write_all(b",")?;
            write_json_f64(w, accum.tool_total_success)?;
            w.write_all(b",")?;
            write_json_f64(w, accum.tool_total_fail)?;
            w.write_all(b",[")?;
            for (ti, name) in accum.tool_order.iter().enumerate() {
                let t = &accum.tools_by_name[name];
                if ti > 0 {
                    w.write_all(b",")?;
                }
                w.write_all(b"[")?;
                write_json_str(w, name)?;
                w.write_all(b",[")?;
                write_json_f64(w, t.count)?;
                w.write_all(b",")?;
                write_json_f64(w, t.success)?;
                w.write_all(b",")?;
                write_json_f64(w, t.fail)?;
                w.write_all(b",")?;
                write_json_f64(w, t.total_duration_ms)?;
                w.write_all(b"]]")?;
            }
            w.write_all(b"]],\"files\":[")?;
            write_json_f64(w, accum.lines_added)?;
            w.write_all(b",")?;
            write_json_f64(w, accum.lines_removed)?;
            w.write_all(b"]")?;

            if *omit_exec_ids {
                w.write_all(b",\"executionIdsOmitted\":true")?;
                if accum.seen_exec_id_events > 0 {
                    w.write_all(b",\"hasRequestExecutionIds\":true")?;
                }
            } else if !accum.exec_ids_overflowed && !accum.request_execution_ids.is_empty() {
                let mut ids: Vec<&str> = accum
                    .request_execution_ids
                    .iter()
                    .map(|s| s.as_str())
                    .collect();
                ids.sort_unstable();
                w.write_all(b",\"requestExecutionIds\":[")?;
                for (ii, id) in ids.iter().enumerate() {
                    if ii > 0 {
                        w.write_all(b",")?;
                    }
                    write_json_str(w, id)?;
                }
                w.write_all(b"]")?;
                let succ_len = accum.successful_request_execution_ids.len();
                if succ_len == ids.len() {
                    w.write_all(b",\"allExecutionIdsSuccessful\":true")?;
                } else if succ_len > 0 {
                    let failed_len = ids.len() - succ_len;
                    if failed_len < succ_len {
                        w.write_all(b",\"failedRequestExecutionIds\":[")?;
                        let mut first = true;
                        for id in &ids {
                            if !accum.successful_request_execution_ids.contains(*id) {
                                if !first {
                                    w.write_all(b",")?;
                                }
                                first = false;
                                write_json_str(w, id)?;
                            }
                        }
                        w.write_all(b"]")?;
                    } else {
                        let mut succ_ids: Vec<&str> = accum
                            .successful_request_execution_ids
                            .iter()
                            .map(|s| s.as_str())
                            .collect();
                        succ_ids.sort_unstable();
                        w.write_all(b",\"successfulRequestExecutionIds\":[")?;
                        for (ii, id) in succ_ids.iter().enumerate() {
                            if ii > 0 {
                                w.write_all(b",")?;
                            }
                            write_json_str(w, id)?;
                        }
                        w.write_all(b"]")?;
                    }
                }
            }
            if !accum.post_run_api_events.is_empty() {
                w.write_all(b",\"postRunApiEvents\":[")?;
                for (ei, ev) in accum.post_run_api_events.iter().enumerate() {
                    if ei > 0 {
                        w.write_all(b",")?;
                    }
                    write!(w, "[{},", if ev.is_error { 1 } else { 0 })?;
                    write_json_str(w, &ev.execution_id)?;
                    write!(w, ",{},", ev.effective_time)?;
                    write_json_str(w, &ev.model)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.duration_ms)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.input_tokens)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.output_tokens)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.cached_tokens)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.thoughts_tokens)?;
                    w.write_all(b",")?;
                    write_json_f64(w, ev.total_tokens)?;
                    w.write_all(b"]")?;
                }
                w.write_all(b"]")?;
            }
            w.write_all(b"}\n")
        }
    }
}

fn emit_usage_file_result<W: Write>(
    w: &mut W,
    res: &UsageFileResult,
    meta: Option<&UsageFileMeta>,
) -> io::Result<()> {
    write_usage_file_result(w, res, meta)?;
    w.flush()
}

enum CachedMtime {
    Exact { secs: i64, nanos: i64 },
    Ms(f64),
}

struct CachedFingerprint {
    size: u64,
    mtime: CachedMtime,
}

#[derive(Default)]
struct UsageDiscoveryManifest {
    selected_sessions: HashSet<String>,
    keep_exec_id_sessions: HashSet<String>,
    deferred_sessions: HashSet<String>,
    exempt_paths: HashSet<String>,
    after_ms_by_path: HashMap<String, i64>,
    cached_fingerprints: HashMap<String, CachedFingerprint>,
}

fn parse_usage_discovery_manifest(stdin_buf: &str) -> UsageDiscoveryManifest {
    let mut manifest = UsageDiscoveryManifest::default();
    for line in stdin_buf
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter(|l| !l.is_empty())
    {
        let mut parts = line.split('\t');
        let Some(tag) = parts.next() else {
            continue;
        };
        match tag {
            "S" => {
                if let Some(sid) = parts.next() {
                    if !sid.is_empty() {
                        manifest.selected_sessions.insert(sid.to_string());
                    }
                }
            }
            "K" => {
                if let Some(sid) = parts.next() {
                    if !sid.is_empty() {
                        manifest.keep_exec_id_sessions.insert(sid.to_string());
                    }
                }
            }
            "D" => {
                if let Some(sid) = parts.next() {
                    if !sid.is_empty() {
                        manifest.deferred_sessions.insert(sid.to_string());
                    }
                }
            }
            "E" => {
                if let Some(p) = parts.next() {
                    if !p.is_empty() {
                        manifest.exempt_paths.insert(p.to_string());
                    }
                }
            }
            "A" => {
                let (Some(p), Some(after_str)) = (parts.next(), parts.next()) else {
                    eprintln!("invalid A manifest row");
                    std::process::exit(2);
                };
                let Ok(after_val) = after_str.parse::<i64>() else {
                    eprintln!("invalid afterMs in manifest: {}", after_str);
                    std::process::exit(2);
                };
                manifest.after_ms_by_path.insert(p.to_string(), after_val);
            }
            "C" => {
                let (Some(p), Some(size_str), Some(t1)) =
                    (parts.next(), parts.next(), parts.next())
                else {
                    eprintln!("invalid C manifest row");
                    std::process::exit(2);
                };
                let Ok(size) = size_str.parse::<u64>() else {
                    eprintln!("invalid size in manifest: {}", size_str);
                    std::process::exit(2);
                };
                let mtime = match parts.next() {
                    Some(t2) => {
                        let (Ok(secs), Ok(nanos)) = (t1.parse::<i64>(), t2.parse::<i64>()) else {
                            eprintln!("invalid exact mtime in manifest");
                            std::process::exit(2);
                        };
                        CachedMtime::Exact { secs, nanos }
                    }
                    None => {
                        let Ok(ms) = t1.parse::<f64>() else {
                            eprintln!("invalid mtimeMs in manifest: {}", t1);
                            std::process::exit(2);
                        };
                        if !ms.is_finite() {
                            eprintln!("non-finite mtimeMs in manifest: {}", t1);
                            std::process::exit(2);
                        }
                        CachedMtime::Ms(ms)
                    }
                };
                manifest
                    .cached_fingerprints
                    .insert(p.to_string(), CachedFingerprint { size, mtime });
            }
            _ => {
                eprintln!("unknown manifest tag: {}", tag);
                std::process::exit(2);
            }
        }
    }
    manifest
}

fn meta_mtime_ms(meta: &fs::Metadata, stamp: &FileStamp) -> f64 {
    #[cfg(unix)]
    {
        let _ = meta;
        (stamp.mtime_secs as f64) * 1000.0 + (stamp.mtime_nanos as f64) / 1_000_000.0
    }
    #[cfg(not(unix))]
    {
        let _ = stamp;
        meta.modified().ok().map(system_time_to_ms).unwrap_or(0.0)
    }
}

enum DiscoveredRawEntry {
    File {
        session_id: String,
        meta: UsageFileMeta,
    },
    NonRegular {
        path: String,
        is_regular_entry: bool,
    },
    StatErr {
        path: String,
        is_regular_entry: bool,
        err: String,
    },
}

enum DiscoveredChatsDir {
    Ok(Vec<DiscoveredRawEntry>),
    Err { dir: String, err: String },
    NonUtf8,
}

fn cmd_summarize_usage_projects_dir(
    projects_dir: &str,
    since_ms: Option<f64>,
    omit_execution_ids: bool,
    manifest_stdin: bool,
    threads: usize,
) -> io::Result<()> {
    let manifest = if manifest_stdin {
        let mut stdin_buf = String::new();
        io::stdin().read_to_string(&mut stdin_buf)?;
        parse_usage_discovery_manifest(&stdin_buf)
    } else {
        UsageDiscoveryManifest::default()
    };

    let proj_entries = fs::read_dir(projects_dir)?;
    let mut proj_dirs: Vec<PathBuf> = Vec::new();
    for entry_res in proj_entries {
        let entry = entry_res?;
        proj_dirs.push(entry.path());
    }
    proj_dirs.sort_unstable_by(|a, b| a.file_name().cmp(&b.file_name()));

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, io::stdout()));
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let dir_count = proj_dirs.len();
    let dir_results: Vec<Mutex<Option<DiscoveredChatsDir>>> =
        (0..dir_count).map(|_| Mutex::new(None)).collect();
    let next_dir = AtomicUsize::new(0);
    let disc_workers = threads.max(1).min(dir_count.max(1));

    thread::scope(|s| {
        for _ in 0..disc_workers {
            let proj_dirs_ref = &proj_dirs;
            let dir_results_ref = &dir_results;
            let next_dir_ref = &next_dir;
            let selected_ref = &manifest.selected_sessions;
            s.spawn(move || loop {
                let d_idx = next_dir_ref.fetch_add(1, Ordering::Relaxed);
                if d_idx >= dir_count {
                    break;
                }
                let chats_dir = proj_dirs_ref[d_idx].join("chats");
                let Some(chats_dir_str) = chats_dir.to_str() else {
                    *dir_results_ref[d_idx].lock().unwrap() = Some(DiscoveredChatsDir::NonUtf8);
                    continue;
                };
                let read_res = match fs::read_dir(&chats_dir) {
                    Ok(rd) => rd,
                    Err(e) => {
                        *dir_results_ref[d_idx].lock().unwrap() = Some(DiscoveredChatsDir::Err {
                            dir: chats_dir_str.to_string(),
                            err: e.to_string(),
                        });
                        continue;
                    }
                };
                let mut entries: Vec<DiscoveredRawEntry> = Vec::new();
                let mut non_utf8 = false;
                for ent_res in read_res {
                    let ent = match ent_res {
                        Ok(e) => e,
                        Err(_) => continue,
                    };
                    let os_name = ent.file_name();
                    let Some(name) = os_name.to_str() else {
                        non_utf8 = true;
                        break;
                    };
                    if !name.ends_with(".jsonl") || name.ends_with(".ledger.jsonl") {
                        continue;
                    }
                    let file_session_id = &name[..name.len() - 6];
                    if !selected_ref.is_empty() && !selected_ref.contains(file_session_id) {
                        continue;
                    }
                    let file_path = chats_dir.join(name);
                    let Some(path_str) = file_path.to_str() else {
                        non_utf8 = true;
                        break;
                    };
                    let is_regular_entry =
                        ent.file_type().map(|ft| ft.is_file()).unwrap_or(false);
                    match fs::metadata(&file_path) {
                        Ok(meta) => {
                            if !meta.is_file() {
                                entries.push(DiscoveredRawEntry::NonRegular {
                                    path: path_str.to_string(),
                                    is_regular_entry,
                                });
                            } else {
                                let stamp = file_stamp(&meta);
                                let mtime_ms = meta_mtime_ms(&meta, &stamp);
                                entries.push(DiscoveredRawEntry::File {
                                    session_id: file_session_id.to_string(),
                                    meta: UsageFileMeta {
                                        path: path_str.to_string(),
                                        is_regular_entry,
                                        size: stamp.size,
                                        mtime_ms,
                                        mtime_secs: stamp.mtime_secs,
                                        mtime_nanos: stamp.mtime_nanos,
                                    },
                                });
                            }
                        }
                        Err(e) => {
                            entries.push(DiscoveredRawEntry::StatErr {
                                path: path_str.to_string(),
                                is_regular_entry,
                                err: e.to_string(),
                            });
                        }
                    }
                }
                if non_utf8 {
                    *dir_results_ref[d_idx].lock().unwrap() = Some(DiscoveredChatsDir::NonUtf8);
                } else {
                    entries.sort_unstable_by(|a, b| {
                        let pa = match a {
                            DiscoveredRawEntry::File { meta, .. } => meta.path.as_str(),
                            DiscoveredRawEntry::NonRegular { path, .. }
                            | DiscoveredRawEntry::StatErr { path, .. } => path.as_str(),
                        };
                        let pb = match b {
                            DiscoveredRawEntry::File { meta, .. } => meta.path.as_str(),
                            DiscoveredRawEntry::NonRegular { path, .. }
                            | DiscoveredRawEntry::StatErr { path, .. } => path.as_str(),
                        };
                        pa.cmp(pb)
                    });
                    *dir_results_ref[d_idx].lock().unwrap() = Some(DiscoveredChatsDir::Ok(entries));
                }
            });
        }
    });

    // Flatten in deterministic directory order and count paths per sessionId so
    // duplicate-session transcripts keep execution IDs automatically.
    let mut flat_entries: Vec<DiscoveredRawEntry> = Vec::new();
    let mut dir_errors: Vec<(String, String)> = Vec::new();
    let mut session_path_counts: HashMap<String, usize> = HashMap::new();
    for slot in dir_results {
        match slot.into_inner().unwrap() {
            Some(DiscoveredChatsDir::NonUtf8) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "non-utf8 path under projectsDir",
                ));
            }
            Some(DiscoveredChatsDir::Err { dir, err }) => {
                dir_errors.push((dir, err));
            }
            Some(DiscoveredChatsDir::Ok(entries)) => {
                for entry in entries {
                    if let DiscoveredRawEntry::File { ref session_id, .. } = entry {
                        *session_path_counts.entry(session_id.clone()).or_insert(0) += 1;
                    }
                    flat_entries.push(entry);
                }
            }
            None => {}
        }
    }

    struct ScanTask {
        idx: usize,
        meta: UsageFileMeta,
        after_ms: Option<i64>,
        force_keep_exec_ids: bool,
    }

    let total_discovered = flat_entries.len();
    let mut scan_tasks: Vec<ScanTask> = Vec::new();
    {
        let mut guard = out.lock().unwrap();
        let emit_discovery_res: io::Result<()> = (|| {
            for (dir, err) in &dir_errors {
                guard.write_all(b"{\"type\":\"dir_err\",\"dir\":")?;
                write_json_str(&mut *guard, dir)?;
                guard.write_all(b",\"err\":")?;
                write_json_str(&mut *guard, err)?;
                guard.write_all(b"}\n")?;
            }
            for (idx, entry) in flat_entries.into_iter().enumerate() {
                match entry {
                    DiscoveredRawEntry::StatErr {
                        path,
                        is_regular_entry,
                        err,
                    } => {
                        write!(guard, "{{\"type\":\"disc\",\"idx\":{},\"path\":", idx)?;
                        write_json_str(&mut *guard, &path)?;
                        write!(guard, ",\"reg\":{},\"st\":\"stat_err\",\"err\":", is_regular_entry)?;
                        write_json_str(&mut *guard, &err)?;
                        guard.write_all(b"}\n")?;
                    }
                    DiscoveredRawEntry::NonRegular {
                        path,
                        is_regular_entry,
                    } => {
                        write!(guard, "{{\"type\":\"disc\",\"idx\":{},\"path\":", idx)?;
                        write_json_str(&mut *guard, &path)?;
                        write!(
                            guard,
                            ",\"reg\":{},\"st\":\"non_regular\"}}\n",
                            is_regular_entry
                        )?;
                    }
                    DiscoveredRawEntry::File { session_id, meta } => {
                        let outside_window = since_ms.is_some_and(|s| meta.mtime_ms < s)
                            && !manifest.exempt_paths.contains(&meta.path);
                        if outside_window {
                            write!(guard, "{{\"type\":\"disc\",\"idx\":{}", idx)?;
                            write_usage_meta_fields(&mut *guard, &meta)?;
                            guard.write_all(b",\"st\":\"old\"}\n")?;
                            continue;
                        }
                        if manifest.deferred_sessions.contains(&session_id) {
                            write!(guard, "{{\"type\":\"disc\",\"idx\":{}", idx)?;
                            write_usage_meta_fields(&mut *guard, &meta)?;
                            guard.write_all(b",\"st\":\"deferred\"}\n")?;
                            continue;
                        }
                        if let Some(fp) = manifest.cached_fingerprints.get(&meta.path) {
                            let mtime_match = match fp.mtime {
                                CachedMtime::Exact { secs, nanos } => {
                                    meta.mtime_secs == secs && meta.mtime_nanos == nanos
                                }
                                CachedMtime::Ms(ms) => meta.mtime_ms == ms,
                            };
                            if fp.size == meta.size && mtime_match {
                                write!(guard, "{{\"type\":\"disc\",\"idx\":{}", idx)?;
                                write_usage_meta_fields(&mut *guard, &meta)?;
                                guard.write_all(b",\"st\":\"unchanged\"}\n")?;
                                continue;
                            }
                        }
                        let after_ms = manifest.after_ms_by_path.get(&meta.path).copied();
                        let force_keep_exec_ids = !omit_execution_ids
                            || session_path_counts.get(&session_id).copied().unwrap_or(0) > 1
                            || manifest.keep_exec_id_sessions.contains(&session_id);
                        scan_tasks.push(ScanTask {
                            idx,
                            meta,
                            after_ms,
                            force_keep_exec_ids,
                        });
                    }
                }
            }
            guard.flush()
        })();
        if let Err(e) = emit_discovery_res {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let task_count = scan_tasks.len();
    let next_task = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let scan_workers = threads.max(1).min(task_count.max(1));

    if task_count > 0 {
        thread::scope(|s| {
            for _ in 0..scan_workers {
                let tasks_ref = &scan_tasks;
                let next_ref = &next_task;
                let stop_ref = &stop;
                let out_ref = &out;
                let err_ref = &write_error;
                let keep_ref = &manifest.keep_exec_id_sessions;
                s.spawn(move || {
                    let mut scratch = UsageWorkerScratch::new();
                    loop {
                        if stop_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let ti = next_ref.fetch_add(1, Ordering::Relaxed);
                        if ti >= task_count {
                            break;
                        }
                        let task = &tasks_ref[ti];
                        let res = scan_one_usage_file(
                            task.idx,
                            &task.meta.path,
                            task.after_ms,
                            omit_execution_ids,
                            task.force_keep_exec_ids,
                            Some(keep_ref),
                            stop_ref,
                            &mut scratch,
                        );
                        if stop_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let mut guard = out_ref.lock().unwrap();
                        if let Err(e) =
                            emit_usage_file_result(&mut *guard, &res, Some(&task.meta))
                        {
                            stop_ref.store(true, Ordering::Relaxed);
                            if e.kind() != io::ErrorKind::BrokenPipe {
                                let mut eg = err_ref.lock().unwrap();
                                if eg.is_none() {
                                    *eg = Some(e);
                                }
                            }
                            break;
                        }
                    }
                });
            }
        });
    }

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(err);
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut guard = out.lock().unwrap();
    if let Err(e) = write!(
        guard,
        "{{\"type\":\"done\",\"discovered\":{}}}\n",
        total_discovered
    )
    .and_then(|()| guard.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}

fn cmd_summarize_usage(
    threads: usize,
    files_stdin: bool,
    projects_dir: Option<&str>,
    since_ms: Option<f64>,
    omit_execution_ids: bool,
    manifest_stdin: bool,
) -> io::Result<()> {
    if let Some(dir) = projects_dir {
        if files_stdin {
            eprintln!("summarize-usage cannot combine --projects-dir with --files-stdin");
            std::process::exit(2);
        }
        return cmd_summarize_usage_projects_dir(
            dir,
            since_ms,
            omit_execution_ids,
            manifest_stdin,
            threads,
        );
    }
    if !files_stdin {
        eprintln!("summarize-usage requires --files-stdin or --projects-dir");
        std::process::exit(2);
    }
    let mut stdin_buf = String::new();
    io::stdin().read_to_string(&mut stdin_buf)?;
    let mut inputs: Vec<(&str, Option<i64>, bool)> = Vec::new();
    for line in stdin_buf
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter(|l| !l.is_empty())
    {
        let mut parts = line.split('\t');
        let p = parts.next().unwrap_or("");
        let after_ms = match parts.next() {
            None | Some("") => None,
            Some(after_str) => {
                let Ok(after_val) = after_str.parse::<i64>() else {
                    eprintln!("invalid afterMs on stdin: {}", after_str);
                    std::process::exit(2);
                };
                Some(after_val)
            }
        };
        let force_keep_ids = match parts.next() {
            None | Some("") => false,
            Some("k") => true,
            Some(other) => {
                eprintln!("invalid file flag on stdin: {}", other);
                std::process::exit(2);
            }
        };
        inputs.push((p, after_ms, force_keep_ids));
    }

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, io::stdout()));
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let total = inputs.len();
    let next_idx = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let worker_count = threads.max(1).min(total.max(1));

    thread::scope(|s| {
        for _ in 0..worker_count {
            let inputs_ref = &inputs;
            let next_ref = &next_idx;
            let stop_ref = &stop;
            let out_ref = &out;
            let err_ref = &write_error;
            s.spawn(move || {
                let mut scratch = UsageWorkerScratch::new();
                loop {
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= total {
                        break;
                    }
                    let (path_str, after_ms, force_keep_ids) = inputs_ref[idx];
                    let res = scan_one_usage_file(
                        idx,
                        path_str,
                        after_ms,
                        omit_execution_ids,
                        force_keep_ids,
                        None,
                        stop_ref,
                        &mut scratch,
                    );
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let mut guard = out_ref.lock().unwrap();
                    if let Err(e) = emit_usage_file_result(&mut *guard, &res, None) {
                        stop_ref.store(true, Ordering::Relaxed);
                        if e.kind() != io::ErrorKind::BrokenPipe {
                            let mut eg = err_ref.lock().unwrap();
                            if eg.is_none() {
                                *eg = Some(e);
                            }
                        }
                        break;
                    }
                }
            });
        }
    });

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(err);
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut guard = out.lock().unwrap();
    if let Err(e) = guard
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}

// ---------- Token usage monthly ledger aggregation ----------

// Must stay aligned with `SCHEMA_VERSION` in `packages/core/src/services/tokenUsageService.ts`.
const LEDGER_SCHEMA_VERSION: f64 = 1.0;

struct LedgerParsedRow {
    execution_id: Option<String>,
    local_date: String,
    session_id: String,
    model: String,
    auth_type: String,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
    api_duration_ms: f64,
    #[cfg(unix)]
    needs_sequential_resum: bool,
}

#[derive(Default)]
struct LedgerBucket {
    requests: f64,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
    api_duration_ms: f64,
    session_ids: HashSet<String>,
    has_unidentified: bool,
    unidentified_session_ids: HashSet<String>,
}

#[derive(Default)]
struct LedgerDayEntry {
    model_order: Vec<String>,
    models: HashMap<String, LedgerBucket>,
}

#[derive(Default)]
struct LedgerChunkAccum {
    dropped: usize,
    valid_count: usize,
    #[cfg(unix)]
    needs_sequential_resum: bool,
    incomplete_evidence: bool,
    day_order: Vec<String>,
    days: HashMap<String, LedgerDayEntry>,
    execution_records: Vec<String>,
    latest_day: Option<String>,
    latest_day_count: usize,
    latest_day_records: Option<Vec<String>>,
    latest_day_unflushed: usize,
}

#[cfg(unix)]
#[inline]
fn is_exact_non_neg_safe_int(v: f64) -> bool {
    v >= 0.0 && v.fract() == 0.0 && v <= 9_007_199_254_740_991.0
}

fn output_includes_thoughts(auth_type: &str) -> bool {
    matches!(
        auth_type,
        "openai" | "openai-responses" | "qwen-oauth" | "qwen-subscription"
    )
}

fn normalized_output_tokens(rec: &LedgerParsedRow) -> f64 {
    if output_includes_thoughts(&rec.auth_type) {
        rec.output_tokens
    } else {
        rec.output_tokens + rec.thoughts_tokens
    }
}

struct SharedLedgerBudgets {
    valid_count: AtomicUsize,
    day_counts: Mutex<BTreeMap<String, usize>>,
}

impl SharedLedgerBudgets {
    fn new() -> Self {
        Self {
            valid_count: AtomicUsize::new(0),
            day_counts: Mutex::new(BTreeMap::new()),
        }
    }

    fn flush_day_count(&self, day: &str, delta: usize) -> usize {
        let mut map = self.day_counts.lock().unwrap();
        let entry = map.entry(day.to_string()).or_insert(0);
        *entry += delta;
        *entry
    }
}

impl LedgerChunkAccum {
    fn add_record(
        &mut self,
        rec: LedgerParsedRow,
        raw_trimmed: &[u8],
        shared: &SharedLedgerBudgets,
    ) {
        self.valid_count += 1;
        #[cfg(unix)]
        if rec.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }

        let day_entry = if let Some(entry) = self.days.get_mut(rec.local_date.as_str()) {
            entry
        } else {
            self.day_order.push(rec.local_date.clone());
            self.days.entry(rec.local_date.clone()).or_default()
        };
        let bucket = if let Some(b) = day_entry.models.get_mut(rec.model.as_str()) {
            b
        } else {
            day_entry.model_order.push(rec.model.clone());
            day_entry.models.entry(rec.model.clone()).or_default()
        };
        let norm_out = normalized_output_tokens(&rec);
        bucket.requests += 1.0;
        bucket.input_tokens += rec.input_tokens;
        bucket.output_tokens += norm_out;
        bucket.cached_tokens += rec.cached_tokens;
        bucket.thoughts_tokens += rec.thoughts_tokens;
        let component_total = rec.input_tokens + norm_out;
        bucket.total_tokens += if component_total != 0.0 {
            component_total
        } else {
            rec.total_tokens
        };
        bucket.api_duration_ms += rec.api_duration_ms;

        if !rec.session_id.is_empty() && !bucket.session_ids.contains(rec.session_id.as_str()) {
            bucket.session_ids.insert(rec.session_id.clone());
        }
        let has_exec_id = rec
            .execution_id
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if !has_exec_id {
            bucket.has_unidentified = true;
            if !rec.session_id.is_empty()
                && !bucket
                    .unidentified_session_ids
                    .contains(rec.session_id.as_str())
            {
                bucket
                    .unidentified_session_ids
                    .insert(rec.session_id.clone());
            }
        }

        let mut raw_owned: Option<String> = None;

        // Latest-day evidence retention (up to MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS).
        let is_newer_day = match self.latest_day.as_deref() {
            None => true,
            Some(prev) => rec.local_date.as_str() > prev,
        };
        if is_newer_day {
            if let (Some(prev_day), true) = (
                self.latest_day.as_deref(),
                self.latest_day_unflushed > 0,
            ) {
                shared.flush_day_count(prev_day, self.latest_day_unflushed);
            }
            self.latest_day = Some(rec.local_date.clone());
            self.latest_day_count = 1;
            self.latest_day_unflushed = 1;
            let raw_str = std::str::from_utf8(raw_trimmed).unwrap().to_string();
            raw_owned = Some(raw_str.clone());
            self.latest_day_records = Some(vec![raw_str]);
        } else if self.latest_day.as_deref() == Some(rec.local_date.as_str()) {
            self.latest_day_count += 1;
            self.latest_day_unflushed += 1;
            if self.latest_day_records.is_some() {
                let mut exceeded =
                    self.latest_day_count > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS;
                if !exceeded && self.latest_day_unflushed >= 256 {
                    let global_day =
                        shared.flush_day_count(&rec.local_date, self.latest_day_unflushed);
                    self.latest_day_unflushed = 0;
                    if global_day > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
                        exceeded = true;
                    }
                }
                if exceeded {
                    self.latest_day_records = None;
                } else if let Some(ref mut rows) = self.latest_day_records {
                    let raw_str = std::str::from_utf8(raw_trimmed).unwrap().to_string();
                    raw_owned = Some(raw_str.clone());
                    rows.push(raw_str);
                }
            }
        }

        // Shared execution-evidence budget across all chunks so parallel runs
        // drop retained records as soon as the global 10,000 cap is crossed.
        let global_valid = shared.valid_count.fetch_add(1, Ordering::Relaxed) + 1;
        if global_valid > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
            if !self.incomplete_evidence {
                self.incomplete_evidence = true;
                self.execution_records.clear();
                self.execution_records.shrink_to_fit();
            }
        } else if !self.incomplete_evidence && has_exec_id {
            let raw_str = match raw_owned {
                Some(s) => s,
                None => std::str::from_utf8(raw_trimmed).unwrap().to_string(),
            };
            self.execution_records.push(raw_str);
        }
    }

    #[cfg(unix)]
    fn merge_from(&mut self, mut other: LedgerChunkAccum) {
        self.dropped += other.dropped;
        if other.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }
        let combined_valid = self.valid_count + other.valid_count;
        for day in other.day_order {
            let Some(mut src_day) = other.days.remove(&day) else {
                continue;
            };
            let Some(dst_day) = self.days.get_mut(&day) else {
                self.day_order.push(day.clone());
                self.days.insert(day, src_day);
                continue;
            };
            for model in src_day.model_order {
                let Some(src) = src_day.models.remove(&model) else {
                    continue;
                };
                let Some(dst) = dst_day.models.get_mut(&model) else {
                    dst_day.model_order.push(model.clone());
                    dst_day.models.insert(model, src);
                    continue;
                };
                dst.requests += src.requests;
                dst.input_tokens += src.input_tokens;
                dst.output_tokens += src.output_tokens;
                dst.cached_tokens += src.cached_tokens;
                dst.thoughts_tokens += src.thoughts_tokens;
                dst.total_tokens += src.total_tokens;
                dst.api_duration_ms += src.api_duration_ms;
                for sid in src.session_ids {
                    dst.session_ids.insert(sid);
                }
                if src.has_unidentified {
                    dst.has_unidentified = true;
                }
                for sid in src.unidentified_session_ids {
                    dst.unidentified_session_ids.insert(sid);
                }
            }
        }

        if let Some(other_day) = other.latest_day {
            match self.latest_day.as_deref() {
                None => {
                    self.latest_day = Some(other_day);
                    self.latest_day_count = other.latest_day_count;
                    self.latest_day_records = other.latest_day_records;
                }
                Some(self_day) if other_day.as_str() > self_day => {
                    self.latest_day = Some(other_day);
                    self.latest_day_count = other.latest_day_count;
                    self.latest_day_records = other.latest_day_records;
                }
                Some(self_day) if other_day.as_str() == self_day => {
                    self.latest_day_count += other.latest_day_count;
                    if self.latest_day_count > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
                        self.latest_day_records = None;
                    } else if let (Some(dst_rows), Some(src_rows)) =
                        (&mut self.latest_day_records, other.latest_day_records)
                    {
                        dst_rows.extend(src_rows);
                    } else {
                        self.latest_day_records = None;
                    }
                }
                _ => {}
            }
        }

        self.valid_count = combined_valid;
        if self.incomplete_evidence
            || other.incomplete_evidence
            || combined_valid > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS
        {
            self.incomplete_evidence = true;
            self.execution_records.clear();
        } else {
            self.execution_records.extend(other.execution_records);
        }
    }
}

/// Returns true if a trimmed line starting with `{` closes its first top-level
/// object before the end of the line (indicating glued objects `}{` or trailing tokens).
fn has_trailing_after_first_object(trimmed: &[u8]) -> bool {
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

enum LedgerLineOutcome {
    Valid(LedgerParsedRow),
    BeforeSince,
    InvalidRecord,
    SyntaxError,
    Fallback,
}

fn parse_token_usage_line(trimmed: &[u8], since: &str) -> LedgerLineOutcome {
    if trimmed.len() > MAX_LEDGER_LINE_BYTES {
        return LedgerLineOutcome::Fallback;
    }
    let mut p = JsonParser::new(trimmed);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        if p.skip_value(0).is_ok() {
            if p.ensure_eof().is_ok() {
                // Matches `jsonl.parseLineTolerant`, which drops non-object JSON
                // primitives/arrays before `isTokenUsageRecord` counts `dropped`.
                return LedgerLineOutcome::SyntaxError;
            }
            return LedgerLineOutcome::Fallback;
        }
        // JS `recoverObjectsFromLine` recovers balanced top-level `{...}`
        // fragments starting at any `{` on the line; fall back whenever `{`,
        // `\u` escapes, or a JSON parser depth limit appear so we never silently
        // drop a recoverable row.
        if p.hit_depth_limit
            || contains_bytes_anchored(trimmed, b"{", 0)
            || contains_bytes_anchored(trimmed, b"\\u", 0)
        {
            return LedgerLineOutcome::Fallback;
        }
        return LedgerLineOutcome::SyntaxError;
    }

    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        if p.ensure_eof().is_ok() {
            return LedgerLineOutcome::InvalidRecord;
        }
        return LedgerLineOutcome::Fallback;
    }

    let mut seen_mask: u32 = 0;
    let mut invalid = false;
    let mut schema_version: Option<i64> = None;
    let mut has_id = false;
    let mut execution_id: Option<String> = None;
    let mut has_timestamp = false;
    let mut local_date: Option<String> = None;
    let mut has_local_month = false;
    let mut session_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut auth_type: Option<String> = None;
    let mut has_source = false;
    let mut input_tokens: Option<f64> = None;
    let mut output_tokens: Option<f64> = None;
    let mut cached_tokens: Option<f64> = None;
    let mut thoughts_tokens: Option<f64> = None;
    let mut total_tokens: Option<f64> = None;
    let mut api_duration_ms: Option<f64> = None;

    let parse_res: Result<(), ()> = (|| {
        loop {
            let key = p.parse_key()?;
            p.expect_byte(b':')?;
            p.skip_ws();
            let bit: u32 = match key.as_str() {
                "schemaVersion" => 1 << 0,
                "id" => 1 << 1,
                "executionId" => 1 << 2,
                "timestamp" => 1 << 3,
                "localDate" => 1 << 4,
                "localMonth" => 1 << 5,
                "sessionId" => 1 << 6,
                "model" => 1 << 7,
                "authType" => 1 << 8,
                "source" => 1 << 9,
                "inputTokens" => 1 << 10,
                "outputTokens" => 1 << 11,
                "cachedTokens" => 1 << 12,
                "thoughtsTokens" => 1 << 13,
                "totalTokens" => 1 << 14,
                "apiDurationMs" => 1 << 15,
                _ => 0,
            };
            if bit != 0 {
                if (seen_mask & bit) != 0 {
                    // Duplicate critical key — delegate to JS.
                    return Err(());
                }
                seen_mask |= bit;
            }
            match key.as_str() {
                "schemaVersion" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        let v = p.parse_number_f64()?;
                        if v.fract() == 0.0 && v >= 1.0 && v <= LEDGER_SCHEMA_VERSION {
                            schema_version = Some(v as i64);
                        } else if v.fract() == 0.0 && v > LEDGER_SCHEMA_VERSION {
                            // Future schema version bump — fall back to TS rather than dropping.
                            return Err(());
                        } else {
                            invalid = true;
                        }
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "id" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_id = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "executionId" => {
                    if p.peek() == Some(b'"') {
                        execution_id = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "timestamp" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_timestamp = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "localDate" => {
                    if p.peek() == Some(b'"') {
                        local_date = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "localMonth" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_local_month = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "sessionId" => {
                    if p.peek() == Some(b'"') {
                        session_id = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "model" => {
                    if p.peek() == Some(b'"') {
                        model = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "authType" => {
                    if p.peek() == Some(b'"') {
                        auth_type = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "source" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_source = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "inputTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        input_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "outputTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        output_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "cachedTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        cached_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "thoughtsTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        thoughts_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "totalTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        total_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "apiDurationMs" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        api_duration_ms = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                _ => p.skip_value(1)?,
            }
            p.skip_ws();
            match p.peek() {
                Some(b',') => p.i += 1,
                Some(b'}') => {
                    p.i += 1;
                    break;
                }
                _ => return Err(()),
            }
        }
        Ok(())
    })();

    if parse_res.is_err() {
        if p.hit_depth_limit
            || std::str::from_utf8(trimmed).is_err()
            || has_trailing_after_first_object(trimmed)
            || contains_bytes_anchored(trimmed, b"\\u", 0)
            || has_duplicate_or_valid_tail(trimmed)
        {
            return LedgerLineOutcome::Fallback;
        }
        return LedgerLineOutcome::SyntaxError;
    }

    if p.ensure_eof().is_err() {
        return LedgerLineOutcome::Fallback;
    }

    if invalid || !has_id || !has_timestamp || !has_local_month || !has_source {
        return LedgerLineOutcome::InvalidRecord;
    }

    let (
        Some(_sv),
        Some(local_date),
        Some(session_id),
        Some(model),
        Some(auth_type),
        Some(input_tokens),
        Some(output_tokens),
        Some(cached_tokens),
        Some(thoughts_tokens),
        Some(total_tokens),
        Some(api_duration_ms),
    ) = (
        schema_version,
        local_date,
        session_id,
        model,
        auth_type,
        input_tokens,
        output_tokens,
        cached_tokens,
        thoughts_tokens,
        total_tokens,
        api_duration_ms,
    )
    else {
        return LedgerLineOutcome::InvalidRecord;
    };

    if std::str::from_utf8(trimmed).is_err() {
        return LedgerLineOutcome::Fallback;
    }

    if !local_date.is_ascii() {
        return LedgerLineOutcome::Fallback;
    }
    if !since.is_empty() && local_date.as_str() < since {
        return LedgerLineOutcome::BeforeSince;
    }

    #[cfg(unix)]
    let needs_sequential_resum = !(is_exact_non_neg_safe_int(input_tokens)
        && is_exact_non_neg_safe_int(output_tokens)
        && is_exact_non_neg_safe_int(cached_tokens)
        && is_exact_non_neg_safe_int(thoughts_tokens)
        && is_exact_non_neg_safe_int(total_tokens)
        && is_exact_non_neg_safe_int(api_duration_ms));

    LedgerLineOutcome::Valid(LedgerParsedRow {
        execution_id,
        local_date,
        session_id,
        model,
        auth_type,
        input_tokens,
        output_tokens,
        cached_tokens,
        thoughts_tokens,
        total_tokens,
        api_duration_ms,
        #[cfg(unix)]
        needs_sequential_resum,
    })
}

/// Checks whether a line that failed object parsing is actually syntactically
/// valid JSON (e.g. failed only because of a duplicate key, future schemaVersion,
/// or parser depth limit) so we fall back to JS rather than dropping it as a
/// syntax error.
fn has_duplicate_or_valid_tail(trimmed: &[u8]) -> bool {
    let mut p = JsonParser::new(trimmed);
    p.skip_value(0).is_ok() || p.hit_depth_limit
}

fn process_ledger_line(
    line_bytes: &[u8],
    since: &str,
    accum: &mut LedgerChunkAccum,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> bool {
    if has_unicode_line_sep(line_bytes) {
        fallback_flag.store(true, Ordering::Relaxed);
        return false;
    }
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return true;
    };
    match parse_token_usage_line(trimmed, since) {
        LedgerLineOutcome::Valid(rec) => {
            accum.add_record(rec, trimmed, shared);
            true
        }
        LedgerLineOutcome::BeforeSince | LedgerLineOutcome::SyntaxError => true,
        LedgerLineOutcome::InvalidRecord => {
            accum.dropped += 1;
            true
        }
        LedgerLineOutcome::Fallback => {
            fallback_flag.store(true, Ordering::Relaxed);
            false
        }
    }
}

#[cfg(unix)]
fn scan_ledger_chunk_unix(
    file: &File,
    start: u64,
    end: u64,
    since: &str,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> io::Result<LedgerChunkAccum> {
    let mut accum = LedgerChunkAccum::default();
    let mut buf = vec![0u8; USAGE_READ_BUF_SIZE];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut pos = start;
    let mut pending_cr = false;

    while pos < end {
        if fallback_flag.load(Ordering::Relaxed) {
            return Ok(accum);
        }
        let to_read = (end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        pos += n as u64;

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if buf[0] == b'\n' {
                i = 1;
            }
        }
        while i < n {
            let seg_start = i;
            i = find_line_break(&buf[..n], i);
            let term = if i < n { Some(buf[i]) } else { None };
            let seg = &buf[seg_start..i];
            if line_buf.len() + seg.len() > MAX_LEDGER_LINE_BYTES {
                fallback_flag.store(true, Ordering::Relaxed);
                return Ok(accum);
            }
            if let Some(t) = term {
                let slice = if line_buf.is_empty() {
                    seg
                } else {
                    line_buf.extend_from_slice(seg);
                    line_buf.as_slice()
                };
                if !process_ledger_line(slice, since, &mut accum, shared, fallback_flag) {
                    return Ok(accum);
                }
                line_buf.clear();
                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
            } else {
                line_buf.extend_from_slice(seg);
            }
        }
    }
    if !line_buf.is_empty() && !fallback_flag.load(Ordering::Relaxed) {
        let _ = process_ledger_line(&line_buf, since, &mut accum, shared, fallback_flag);
    }
    Ok(accum)
}

fn scan_ledger_streaming(
    file: &mut File,
    since: &str,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> io::Result<LedgerChunkAccum> {
    let mut accum = LedgerChunkAccum::default();
    let mut buf = vec![0u8; USAGE_READ_BUF_SIZE];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut pending_cr = false;

    loop {
        if fallback_flag.load(Ordering::Relaxed) {
            return Ok(accum);
        }
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if buf[0] == b'\n' {
                i = 1;
            }
        }
        while i < n {
            let seg_start = i;
            i = find_line_break(&buf[..n], i);
            let term = if i < n { Some(buf[i]) } else { None };
            let seg = &buf[seg_start..i];
            if line_buf.len() + seg.len() > MAX_LEDGER_LINE_BYTES {
                fallback_flag.store(true, Ordering::Relaxed);
                return Ok(accum);
            }
            if let Some(t) = term {
                let slice = if line_buf.is_empty() {
                    seg
                } else {
                    line_buf.extend_from_slice(seg);
                    line_buf.as_slice()
                };
                if !process_ledger_line(slice, since, &mut accum, shared, fallback_flag) {
                    return Ok(accum);
                }
                line_buf.clear();
                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
            } else {
                line_buf.extend_from_slice(seg);
            }
        }
    }
    if !line_buf.is_empty() && !fallback_flag.load(Ordering::Relaxed) {
        let _ = process_ledger_line(&line_buf, since, &mut accum, shared, fallback_flag);
    }
    Ok(accum)
}

fn open_nonblock_following_symlinks(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(OPEN_NONBLOCK_FLAGS)
            .open(path)
    }
    #[cfg(not(unix))]
    {
        File::open(path)
    }
}

fn cmd_aggregate_token_ledger(
    file_path: &str,
    since: &str,
    threads: usize,
) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(64 * 1024, io::stdout());
    if !since.is_ascii() {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }

    let mut file = open_nonblock_following_symlinks(Path::new(file_path))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }
    let file_size = meta.len();
    let fallback_flag = AtomicBool::new(false);

    let accum = if file_size == 0 {
        LedgerChunkAccum::default()
    } else {
        #[cfg(unix)]
        let parallel_accum: Option<io::Result<LedgerChunkAccum>> =
            if file_size >= TOKEN_LEDGER_PARALLEL_MIN_BYTES && threads > 1 {
                let worker_count = threads.clamp(2, 16);
                let mut bounds = vec![0u64];
                let step = file_size / (worker_count as u64);
                for k in 1..worker_count {
                    let target_pos = (k as u64) * step;
                    if target_pos <= *bounds.last().unwrap() {
                        continue;
                    }
                    if let Some(next_nl) = find_next_newline_at(&file, target_pos, file_size)? {
                        if next_nl < file_size && next_nl > *bounds.last().unwrap() {
                            bounds.push(next_nl);
                        }
                    }
                }
                bounds.push(file_size);
                if bounds.len() > 2 {
                    let chunk_count = bounds.len() - 1;
                    let shared = SharedLedgerBudgets::new();
                    let mut results: Vec<Option<io::Result<LedgerChunkAccum>>> =
                        (0..chunk_count).map(|_| None).collect();
                    let results_mutex: Vec<Mutex<Option<io::Result<LedgerChunkAccum>>>> =
                        results.drain(..).map(Mutex::new).collect();
                    thread::scope(|s| {
                        for ci in 0..chunk_count {
                            let f_ref = &file;
                            let start = bounds[ci];
                            let end = bounds[ci + 1];
                            let sh_ref = &shared;
                            let fb_ref = &fallback_flag;
                            let slot = &results_mutex[ci];
                            s.spawn(move || {
                                let r = scan_ledger_chunk_unix(
                                    f_ref, start, end, since, sh_ref, fb_ref,
                                );
                                *slot.lock().unwrap() = Some(r);
                            });
                        }
                    });
                    let mut merged = LedgerChunkAccum::default();
                    let mut io_err: Option<io::Error> = None;
                    for slot in results_mutex {
                        match slot.into_inner().unwrap() {
                            Some(Ok(part)) => merged.merge_from(part),
                            Some(Err(e)) => {
                                if io_err.is_none() {
                                    io_err = Some(e);
                                }
                            }
                            None => {}
                        }
                    }
                    let bucket_left_safe_int = merged.days.values().any(|day_entry| {
                        day_entry.models.values().any(|b| {
                            !(is_exact_non_neg_safe_int(b.requests)
                                && is_exact_non_neg_safe_int(b.input_tokens)
                                && is_exact_non_neg_safe_int(b.output_tokens)
                                && is_exact_non_neg_safe_int(b.cached_tokens)
                                && is_exact_non_neg_safe_int(b.thoughts_tokens)
                                && is_exact_non_neg_safe_int(b.total_tokens)
                                && is_exact_non_neg_safe_int(b.api_duration_ms))
                        })
                    });
                    match io_err {
                        Some(e) => Some(Err(e)),
                        None if (merged.needs_sequential_resum || bucket_left_safe_int)
                            && !fallback_flag.load(Ordering::Relaxed) =>
                        {
                            // Re-sum sequentially whenever any input is negative/fractional/>2^53-1
                            // or any merged sum leaves [0, 2^53-1], guaranteeing exact left-to-right
                            // IEEE-754 parity with single-threaded JS regardless of core count.
                            file.seek(SeekFrom::Start(0))?;
                            let seq_shared = SharedLedgerBudgets::new();
                            Some(scan_ledger_streaming(
                                &mut file,
                                since,
                                &seq_shared,
                                &fallback_flag,
                            ))
                        }
                        None => Some(Ok(merged)),
                    }
                } else {
                    None
                }
            } else {
                None
            };

        #[cfg(not(unix))]
        let parallel_accum: Option<io::Result<LedgerChunkAccum>> = {
            let _ = threads;
            None
        };

        match parallel_accum {
            Some(res) => res?,
            None => {
                let seq_shared = SharedLedgerBudgets::new();
                scan_ledger_streaming(&mut file, since, &seq_shared, &fallback_flag)?
            }
        }
    };

    let has_non_finite_bucket = accum.days.values().any(|day_entry| {
        day_entry.models.values().any(|b| {
            !(b.requests.is_finite()
                && b.input_tokens.is_finite()
                && b.output_tokens.is_finite()
                && b.cached_tokens.is_finite()
                && b.thoughts_tokens.is_finite()
                && b.total_tokens.is_finite()
                && b.api_duration_ms.is_finite())
        })
    });
    if fallback_flag.load(Ordering::Relaxed) || has_non_finite_bucket {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }

    write!(
        out,
        "{{\"version\":1,\"status\":\"ok\",\"dropped\":{},\"validCount\":{},\"incompleteEvidence\":{},\"days\":[",
        accum.dropped, accum.valid_count, accum.incomplete_evidence
    )?;
    for (di, day) in accum.day_order.iter().enumerate() {
        let day_entry = &accum.days[day];
        if di > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"[")?;
        write_json_str(&mut out, day)?;
        out.write_all(b",[")?;
        for (mi, model) in day_entry.model_order.iter().enumerate() {
            let b = &day_entry.models[model];
            if mi > 0 {
                out.write_all(b",")?;
            }
            out.write_all(b"[")?;
            write_json_str(&mut out, model)?;
            out.write_all(b",[")?;
            write_json_f64(&mut out, b.requests)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.input_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.output_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.cached_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.thoughts_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.total_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.api_duration_ms)?;
            out.write_all(b"],[")?;
            let mut sids: Vec<&str> = b.session_ids.iter().map(|s| s.as_str()).collect();
            sids.sort_unstable();
            for (si, sid) in sids.iter().enumerate() {
                if si > 0 {
                    out.write_all(b",")?;
                }
                write_json_str(&mut out, sid)?;
            }
            if b.has_unidentified {
                out.write_all(b"],[")?;
                let mut usids: Vec<&str> = b
                    .unidentified_session_ids
                    .iter()
                    .map(|s| s.as_str())
                    .collect();
                usids.sort_unstable();
                for (ui, sid) in usids.iter().enumerate() {
                    if ui > 0 {
                        out.write_all(b",")?;
                    }
                    write_json_str(&mut out, sid)?;
                }
                out.write_all(b"]]")?;
            } else {
                out.write_all(b"],null]")?;
            }
        }
        out.write_all(b"]]")?;
    }
    out.write_all(b"],\"executionRecords\":[")?;
    if !accum.incomplete_evidence {
        for (ri, raw_rec) in accum.execution_records.iter().enumerate() {
            if ri > 0 {
                out.write_all(b",")?;
            }
            out.write_all(raw_rec.as_bytes())?;
        }
    }
    out.write_all(b"],\"latestDay\":")?;
    match &accum.latest_day {
        Some(day) => write_json_str(&mut out, day)?,
        None => out.write_all(b"null")?,
    }
    out.write_all(b",\"latestDayRecords\":")?;
    match &accum.latest_day_records {
        Some(rows) => {
            out.write_all(b"[")?;
            for (ri, raw_rec) in rows.iter().enumerate() {
                if ri > 0 {
                    out.write_all(b",")?;
                }
                out.write_all(raw_rec.as_bytes())?;
            }
            out.write_all(b"]")?;
        }
        None => out.write_all(b"null")?,
    }
    out.write_all(b"}\n")?;
    out.flush()?;
    Ok(())
}

// ---------- Cold session artifact library scanner (`scan-artifacts`) ----------

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline(always)]
fn zero_byte_mask(x: u64) -> u64 {
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080
}

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline]
fn find_lf_swar(b: &[u8]) -> Option<usize> {
    const LF_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A;
    let len = b.len();
    let mut i = 0usize;
    while i + 8 <= len {
        let chunk = u64::from_le_bytes([
            b[i],
            b[i + 1],
            b[i + 2],
            b[i + 3],
            b[i + 4],
            b[i + 5],
            b[i + 6],
            b[i + 7],
        ]);
        let hit = zero_byte_mask(chunk ^ LF_MASK);
        if hit != 0 {
            return Some(i + (hit.trailing_zeros() >> 3) as usize);
        }
        i += 8;
    }
    while i < len {
        if b[i] == b'\n' {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline(always)]
fn find_lf_fast(b: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        let ptr = b.as_ptr();
        let nl = _mm_set1_epi8(b'\n' as i8);
        let mut i = 0usize;
        while i + 32 <= len {
            let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let v1 = _mm_loadu_si128(ptr.add(i + 16) as *const __m128i);
            let m0 = _mm_movemask_epi8(_mm_cmpeq_epi8(v0, nl)) as u32;
            let m1 = _mm_movemask_epi8(_mm_cmpeq_epi8(v1, nl)) as u32;
            let m = m0 | (m1 << 16);
            if m != 0 {
                return Some(i + m.trailing_zeros() as usize);
            }
            i += 32;
        }
        while i + 16 <= len {
            let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let m0 = _mm_movemask_epi8(_mm_cmpeq_epi8(v0, nl)) as u32;
            if m0 != 0 {
                return Some(i + m0.trailing_zeros() as usize);
            }
            i += 16;
        }
        while i < len {
            if *ptr.add(i) == b'\n' {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    unsafe {
        use std::arch::aarch64::*;
        let len = b.len();
        let ptr = b.as_ptr();
        let nl = vdupq_n_u8(b'\n');
        let mut i = 0usize;
        while i + 16 <= len {
            let v = vld1q_u8(ptr.add(i));
            let eq = vceqq_u8(v, nl);
            if vmaxvq_u8(eq) != 0 {
                let mask = vget_lane_u64(
                    vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(eq), 4)),
                    0,
                );
                return Some(i + (mask.trailing_zeros() >> 2) as usize);
            }
            i += 16;
        }
        while i < len {
            if *ptr.add(i) == b'\n' {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    )))]
    {
        find_lf_swar(b)
    }
}

// Strict RFC 3629 multi-byte UTF-8 validator for a single lead byte >= 0x80.
#[inline(never)]
fn a_validate_utf8_char(b: &[u8], i: usize) -> Option<usize> {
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
fn a_advance_escape(b: &[u8], backslash_idx: usize) -> Option<usize> {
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

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline]
fn a_scan_str_strict_utf8_swar(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222;
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const CTRL_MASK: u64 = 0xE0E0_E0E0_E0E0_E0E0;
    const HIGH_BIT_MASK: u64 = 0x8080_8080_8080_8080;

    let len = b.len();
    if i >= len || b[i] != b'"' {
        return None;
    }
    i += 1;
    let mut has_escape = false;
    while i + 8 <= len {
        let chunk = u64::from_le_bytes([
            b[i],
            b[i + 1],
            b[i + 2],
            b[i + 3],
            b[i + 4],
            b[i + 5],
            b[i + 6],
            b[i + 7],
        ]);
        let hit = zero_byte_mask(chunk ^ QUOTE_MASK)
            | zero_byte_mask(chunk ^ SLASH_MASK)
            | zero_byte_mask(chunk & CTRL_MASK)
            | (chunk & HIGH_BIT_MASK);
        if hit == 0 {
            i += 8;
            continue;
        }
        i += (hit.trailing_zeros() >> 3) as usize;
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i = a_advance_escape(b, i)?;
            continue;
        }
        if c >= 0x80 {
            i = a_validate_utf8_char(b, i)?;
            continue;
        }
        return None;
    }
    while i < len {
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i = a_advance_escape(b, i)?;
            continue;
        }
        if c < 0x20 {
            return None;
        }
        if c >= 0x80 {
            i = a_validate_utf8_char(b, i)?;
            continue;
        }
        i += 1;
    }
    None
}

// Cold continuation for JSON strings that span beyond the first 16 bytes,
// contain escapes, or contain non-ASCII UTF-8 bytes.
#[cfg(target_arch = "x86_64")]
#[inline(never)]
fn a_scan_str_strict_utf8_slow_x64(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        let mut has_escape = false;
        let ptr = b.as_ptr();
        let v_quote = _mm_set1_epi8(b'"' as i8);
        let v_slash = _mm_set1_epi8(b'\\' as i8);
        let v_space = _mm_set1_epi8(0x20);
        while i + 16 <= len {
            let v = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(_mm_cmpeq_epi8(v, v_quote), _mm_cmpeq_epi8(v, v_slash)),
                _mm_cmplt_epi8(v, v_space),
            )) as u32;
            if m == 0 {
                i += 16;
                while i + 32 <= len {
                    let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
                    let v1 = _mm_loadu_si128(ptr.add(i + 16) as *const __m128i);
                    let m0 = _mm_movemask_epi8(_mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(v0, v_quote), _mm_cmpeq_epi8(v0, v_slash)),
                        _mm_cmplt_epi8(v0, v_space),
                    )) as u32;
                    if m0 != 0 {
                        i += m0.trailing_zeros() as usize;
                        break;
                    }
                    let m1 = _mm_movemask_epi8(_mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(v1, v_quote), _mm_cmpeq_epi8(v1, v_slash)),
                        _mm_cmplt_epi8(v1, v_space),
                    )) as u32;
                    if m1 != 0 {
                        i += 16 + m1.trailing_zeros() as usize;
                        break;
                    }
                    i += 32;
                }
                if i + 16 > len {
                    break;
                }
                let c = *ptr.add(i);
                if c == b'"' {
                    return Some((i + 1, has_escape));
                }
                if c != b'\\' && (0x20..0x80).contains(&c) {
                    continue;
                }
            } else {
                i += m.trailing_zeros() as usize;
            }
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            return None;
        }
        while i < len {
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c < 0x20 {
                return None;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            i += 1;
        }
        None
    }
}

// Strict RFC 8259 JSON string scanner fused with RFC 3629 UTF-8 validation.
// Returns `Some((end_after_closing_quote, has_escape))` iff `b[i..end]` is a
// valid JSON string AND valid UTF-8.
#[inline(always)]
fn a_scan_str_strict_utf8(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        if i >= len || b[i] != b'"' {
            return None;
        }
        i += 1;
        if i + 16 <= len {
            let ptr = b.as_ptr();
            let v = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            // Signed `< 0x20` catches BOTH control bytes [0x00..=0x1F] AND non-ASCII [0x80..=0xFF].
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(
                    _mm_cmpeq_epi8(v, _mm_set1_epi8(b'"' as i8)),
                    _mm_cmpeq_epi8(v, _mm_set1_epi8(b'\\' as i8)),
                ),
                _mm_cmplt_epi8(v, _mm_set1_epi8(0x20)),
            )) as u32;
            if m != 0 {
                let off = m.trailing_zeros() as usize;
                let idx = i + off;
                if *ptr.add(idx) == b'"' {
                    return Some((idx + 1, false));
                }
                return a_scan_str_strict_utf8_slow_x64(b, idx);
            }
            return a_scan_str_strict_utf8_slow_x64(b, i + 16);
        }
        a_scan_str_strict_utf8_slow_x64(b, i)
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    unsafe {
        use std::arch::aarch64::*;
        let len = b.len();
        if i >= len || b[i] != b'"' {
            return None;
        }
        i += 1;
        let mut has_escape = false;
        let ptr = b.as_ptr();
        let v_quote = vdupq_n_u8(b'"');
        let v_slash = vdupq_n_u8(b'\\');
        let v_space = vdupq_n_u8(0x20);
        let v_high = vdupq_n_u8(0x80);
        while i + 16 <= len {
            let v = vld1q_u8(ptr.add(i));
            let hit = vorrq_u8(
                vorrq_u8(vceqq_u8(v, v_quote), vceqq_u8(v, v_slash)),
                vorrq_u8(vcltq_u8(v, v_space), vcgeq_u8(v, v_high)),
            );
            if vmaxvq_u8(hit) == 0 {
                i += 16;
                continue;
            }
            let mask = vget_lane_u64(
                vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hit), 4)),
                0,
            );
            i += (mask.trailing_zeros() >> 2) as usize;
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            return None;
        }
        while i < len {
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c < 0x20 {
                return None;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            i += 1;
        }
        None
    }

    #[cfg(not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    )))]
    {
        let _ = &mut i;
        a_scan_str_strict_utf8_swar(b, i)
    }
}

// Strict iterative RFC 8259 JSON value validator fused with UTF-8 validation.
// Uses a stack-allocated 256-bit container stack and compact-JSON fast paths.
#[inline]
fn a_skip_val_strict_utf8(b: &[u8], mut i: usize) -> Option<usize> {
    let len = b.len();
    let mut stack = [0u64; 4]; // bit = 1 for object, 0 for array
    let mut depth: usize = 0;
    let mut in_obj = false;

    'val: loop {
        if i >= len {
            return None;
        }
        let mut c = b[i];
        if c <= b' ' {
            i = p_skip_ws(b, i);
            if i >= len {
                return None;
            }
            c = b[i];
        }
        match c {
            b'"' => {
                let (end, _) = a_scan_str_strict_utf8(b, i)?;
                i = end;
            }
            b'{' => {
                if depth >= 256 {
                    return None;
                }
                i += 1;
                if i < len && b[i] <= b' ' {
                    i = p_skip_ws(b, i);
                }
                if i >= len {
                    return None;
                }
                if b[i] == b'}' {
                    i += 1;
                } else {
                    stack[depth >> 6] |= 1u64 << (depth & 63);
                    depth += 1;
                    in_obj = true;
                    let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                    i = ke;
                    if i < len && b[i] == b':' {
                        i += 1;
                    } else {
                        i = p_skip_ws(b, i);
                        if i >= len || b[i] != b':' {
                            return None;
                        }
                        i += 1;
                    }
                    if i < len && b[i] == b'"' {
                        let (ve, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ve;
                    } else {
                        continue 'val;
                    }
                }
            }
            b'[' => {
                if depth >= 256 {
                    return None;
                }
                i += 1;
                if i < len && b[i] <= b' ' {
                    i = p_skip_ws(b, i);
                }
                if i >= len {
                    return None;
                }
                if b[i] == b']' {
                    i += 1;
                } else {
                    stack[depth >> 6] &= !(1u64 << (depth & 63));
                    depth += 1;
                    in_obj = false;
                    continue 'val;
                }
            }
            b'0'..=b'9' | b'-' => {
                i = p_scan_number_strict(b, i)?;
            }
            b't' => {
                if b.get(i..i + 4) == Some(b"true") {
                    i += 4;
                } else {
                    return None;
                }
            }
            b'f' => {
                if b.get(i..i + 5) == Some(b"false") {
                    i += 5;
                } else {
                    return None;
                }
            }
            b'n' => {
                if b.get(i..i + 4) == Some(b"null") {
                    i += 4;
                } else {
                    return None;
                }
            }
            _ => return None,
        }

        loop {
            if depth == 0 {
                return Some(i);
            }
            if i >= len {
                return None;
            }
            let mut ch = b[i];
            if ch <= b' ' {
                i = p_skip_ws(b, i);
                if i >= len {
                    return None;
                }
                ch = b[i];
            }
            if in_obj {
                if ch == b',' {
                    i += 1;
                    if i < len && b[i] == b'"' {
                        let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ke;
                    } else {
                        i = p_skip_ws(b, i);
                        let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ke;
                    }
                    if i < len && b[i] == b':' {
                        i += 1;
                    } else {
                        i = p_skip_ws(b, i);
                        if i >= len || b[i] != b':' {
                            return None;
                        }
                        i += 1;
                    }
                    if i < len && b[i] == b'"' {
                        let (ve, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ve;
                        continue;
                    }
                    continue 'val;
                } else if ch == b'}' {
                    depth -= 1;
                    i += 1;
                    if depth > 0 {
                        let top = depth - 1;
                        in_obj = (stack[top >> 6] >> (top & 63)) & 1 != 0;
                    }
                } else {
                    return None;
                }
            } else if ch == b',' {
                i += 1;
                continue 'val;
            } else if ch == b']' {
                depth -= 1;
                i += 1;
                if depth > 0 {
                    let top = depth - 1;
                    in_obj = (stack[top >> 6] >> (top & 63)) & 1 != 0;
                }
            } else {
                return None;
            }
        }
    }
}

// Reproduces the exact `measuredBytes` reported by Node's 64 KiB chunked
// `fs.createReadStream` reader when a physical line exceeds `max_line_bytes`,
// allowing larger OS read buffers without changing error semantics.
#[inline]
fn first_exceed_64k_boundary(line_file_start: u64, max_line_bytes: usize) -> u64 {
    let threshold = line_file_start.saturating_add(max_line_bytes as u64);
    (threshold / ARTIFACT_JS_STREAM_CHUNK_BYTES)
        .saturating_add(1)
        .saturating_mul(ARTIFACT_JS_STREAM_CHUNK_BYTES)
}

#[inline]
fn exact_64k_line_too_large_measured(
    line_file_start: u64,
    observed_end_off: u64,
    max_line_bytes: usize,
) -> usize {
    let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
    let trigger_off = observed_end_off.min(first_boundary);
    (trigger_off.saturating_sub(line_file_start)) as usize
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArtifactRecordRole {
    ConversationNonSystem,
    ConversationSystem,
    ConversationCustomTitle,
    NonBlockingSideSystem,
    BlockingNonConvSystem,
    Artifact,
}

impl ArtifactRecordRole {
    #[inline(always)]
    fn is_conversation(self) -> bool {
        matches!(
            self,
            ArtifactRecordRole::ConversationNonSystem
                | ArtifactRecordRole::ConversationSystem
                | ArtifactRecordRole::ConversationCustomTitle
        )
    }

    #[inline(always)]
    fn is_non_blocking_when_inactive(self) -> bool {
        matches!(
            self,
            ArtifactRecordRole::Artifact
                | ArtifactRecordRole::ConversationCustomTitle
                | ArtifactRecordRole::NonBlockingSideSystem
        )
    }
}

#[derive(Clone, Copy)]
struct ArenaStr {
    offset: u32,
    len: u32,
}

impl ArenaStr {
    const NONE: Self = Self { offset: 0, len: 0 };

    #[inline(always)]
    fn slice(self, buf: &str) -> &str {
        let start = self.offset as usize;
        &buf[start..start + self.len as usize]
    }

    #[inline(always)]
    fn opt_slice(self, buf: &str) -> Option<&str> {
        if self.len == 0 {
            None
        } else {
            Some(self.slice(buf))
        }
    }
}

struct ArtifactLeanRecord {
    uuid: ArenaStr,
    parent_uuid: ArenaStr, // len == 0 encodes None (empty parentUuid always falls back)
    role: ArtifactRecordRole,
    retained_delta: usize,
    raw_artifact: Option<Vec<u8>>,
}

struct ArtifactRecordArena {
    bytes: String,
    records: Vec<ArtifactLeanRecord>,
}

impl ArtifactRecordArena {
    fn new() -> Self {
        Self {
            bytes: String::new(),
            records: Vec::new(),
        }
    }

    #[inline]
    fn push_str(&mut self, s: &str) -> Option<ArenaStr> {
        let offset = u32::try_from(self.bytes.len()).ok()?;
        let len = u32::try_from(s.len()).ok()?;
        offset.checked_add(len)?;
        self.bytes.push_str(s);
        Some(ArenaStr { offset, len })
    }
}

struct ArtifactScanScratch {
    read_buf: Vec<u8>,
    pending: Vec<u8>,
    extra_keys: Vec<(usize, usize)>,
}

impl ArtifactScanScratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; ARTIFACT_READ_BUF_SIZE],
            pending: Vec::new(),
            extra_keys: Vec::new(),
        }
    }

    fn reset_for_next_file(&mut self) {
        self.pending.clear();
        if self.pending.capacity() > ARTIFACT_READ_BUF_SIZE {
            self.pending.shrink_to(ARTIFACT_READ_BUF_SIZE);
        }
        self.extra_keys.clear();
    }
}

struct ArtifactFirstMeta {
    cwd: Option<String>,
    version: Option<String>,
}

struct ArtifactScanRequest {
    key: String,
    path: String,
    expected_session_id: String,
    expected_size: u64,
    expected_dev: Option<u64>,
    expected_ino: Option<u64>,
}

enum FileArtifactOutcome {
    Ok {
        first_cwd: Option<String>,
        first_version: Option<String>,
        artifact_parent_uuid: Option<String>,
        artifact_records: Vec<Vec<u8>>,
    },
    Empty,
    LineTooLarge(usize),
    RetainedTooLarge(usize),
    Changed,
    Fallback,
    // Internal batch-worker signal: global live retained estimate exceeded the
    // shared budget while other workers were active; re-run sequentially later.
    Deferred,
}

#[cfg(unix)]
enum ArtifactPartitionStop {
    None,
    LineTooLarge(usize),
    Fallback,
}

#[cfg(unix)]
struct ArtifactPartitionResult {
    arena: ArtifactRecordArena,
    first_meta: Option<ArtifactFirstMeta>,
    stop: ArtifactPartitionStop,
    truncated: bool,
}

struct BatchMemoryBudget<'a> {
    global_retained: &'a AtomicUsize,
    active_workers: &'a AtomicUsize,
}

struct BatchWorkerGuard<'a> {
    budget: &'a BatchMemoryBudget<'a>,
    held_bytes: usize,
    pending_local: usize,
    batch_quantum: usize,
}

impl<'a> BatchWorkerGuard<'a> {
    fn enter(budget: &'a BatchMemoryBudget<'a>, max_retained_bytes: usize) -> Self {
        budget.active_workers.fetch_add(1, Ordering::Relaxed);
        Self {
            budget,
            held_bytes: 0,
            pending_local: 0,
            batch_quantum: (max_retained_bytes / 32).clamp(1, 64 * 1024),
        }
    }

    #[inline(always)]
    fn try_reserve(&mut self, delta: usize, max_retained_bytes: usize) -> bool {
        self.pending_local = self.pending_local.saturating_add(delta);
        if self.pending_local < self.batch_quantum {
            return true;
        }
        self.flush_and_check(max_retained_bytes)
    }

    fn flush_and_check(&mut self, max_retained_bytes: usize) -> bool {
        let flush = self.pending_local;
        if flush == 0 {
            return true;
        }
        self.pending_local = 0;
        let prev = self
            .budget
            .global_retained
            .fetch_add(flush, Ordering::Relaxed);
        self.held_bytes = self.held_bytes.saturating_add(flush);
        let after = prev.saturating_add(flush);
        if after > max_retained_bytes && self.budget.active_workers.load(Ordering::Relaxed) > 1 {
            return false;
        }
        true
    }
}

impl<'a> Drop for BatchWorkerGuard<'a> {
    fn drop(&mut self) {
        if self.held_bytes > 0 {
            self.budget
                .global_retained
                .fetch_sub(self.held_bytes, Ordering::Relaxed);
        }
        self.budget.active_workers.fetch_sub(1, Ordering::Relaxed);
    }
}

enum ParsedArtifactLine {
    Blank,
    Record(ArtifactLeanRecord, Option<ArtifactFirstMeta>),
    Fallback,
}

enum ArtifactScanError {
    Usage(String),
    Io(io::Error),
}

#[inline(always)]
fn a_utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().map(char::len_utf16).sum()
    }
}

// Decodes a validated JSON string slice; returns None for non-strings or lone surrogates.
fn a_decode_json_str(raw: &[u8]) -> Option<String> {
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

// Decodes a validated JSON string slice as a borrowed &str when unescaped, else owned String.
enum BorrowedOrOwnedStr<'a> {
    Borrowed(&'a str),
    Owned(String),
}

impl<'a> BorrowedOrOwnedStr<'a> {
    #[inline(always)]
    fn as_str(&self) -> &str {
        match self {
            BorrowedOrOwnedStr::Borrowed(s) => s,
            BorrowedOrOwnedStr::Owned(s) => s.as_str(),
        }
    }
}

#[inline]
fn a_decode_json_str_cow_known(raw: &[u8], has_escape: bool) -> Option<BorrowedOrOwnedStr<'_>> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    if !has_escape {
        let s = std::str::from_utf8(&raw[1..raw.len() - 1]).ok()?;
        return Some(BorrowedOrOwnedStr::Borrowed(s));
    }
    a_decode_json_str(raw).map(BorrowedOrOwnedStr::Owned)
}

fn a_parse_u64_val(raw: &[u8]) -> Option<u64> {
    if raw.is_empty() || raw[0] == b'-' {
        return None;
    }
    std::str::from_utf8(raw).ok()?.parse::<u64>().ok()
}

fn parse_artifact_scan_request_line(line: &[u8]) -> Result<ArtifactScanRequest, String> {
    let mut members = Vec::with_capacity(8);
    let mut stack = Vec::with_capacity(8);
    if p_parse_object_members_with_stack(line, &mut members, &mut stack).is_none() {
        return Err("invalid request JSON object".to_string());
    }
    let mut key: Option<String> = None;
    let mut path: Option<String> = None;
    let mut expected_session_id: Option<String> = None;
    let mut expected_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;

    for (k, v) in &members {
        match *k {
            b"key" => key = Some(a_decode_json_str(v).ok_or("invalid key")?),
            b"path" => path = Some(a_decode_json_str(v).ok_or("invalid path")?),
            b"expectedSessionId" => {
                expected_session_id =
                    Some(a_decode_json_str(v).ok_or("invalid expectedSessionId")?);
            }
            b"expectedSize" => {
                expected_size = Some(a_parse_u64_val(v).ok_or("invalid expectedSize")?);
            }
            b"expectedDev" => {
                if *v != b"null" {
                    expected_dev = Some(a_parse_u64_val(v).ok_or("invalid expectedDev")?);
                }
            }
            b"expectedIno" => {
                if *v != b"null" {
                    expected_ino = Some(a_parse_u64_val(v).ok_or("invalid expectedIno")?);
                }
            }
            _ => {}
        }
    }

    Ok(ArtifactScanRequest {
        key: key.ok_or("missing key")?,
        path: path.ok_or("missing path")?,
        expected_session_id: expected_session_id.ok_or("missing expectedSessionId")?,
        expected_size: expected_size.ok_or("missing expectedSize")?,
        expected_dev,
        expected_ino,
    })
}

// Computes the UTF-16 code-unit length of a byte slice already validated as
// RFC 3629 UTF-8 by the fused scanner, avoiding a second UTF-8 validation pass.
#[inline]
fn a_utf16_len_validated_utf8(b: &[u8]) -> usize {
    if b.is_ascii() {
        return b.len();
    }
    let mut u16_len = 0usize;
    for &byte in b {
        if (byte & 0xC0) != 0x80 {
            u16_len += 1 + usize::from(byte >= 0xF0);
        }
    }
    u16_len
}

#[inline]
fn a_trim_json_ws(mut b: &[u8]) -> &[u8] {
    while let Some(&first) = b.first() {
        if matches!(first, b' ' | b'\t' | b'\r' | b'\n') {
            b = &b[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = b.last() {
        if matches!(last, b' ' | b'\t' | b'\r' | b'\n') {
            b = &b[..b.len() - 1];
        } else {
            break;
        }
    }
    b
}

const ARTIFACT_KEY_UUID: u32 = 1 << 0;
const ARTIFACT_KEY_PARENT_UUID: u32 = 1 << 1;
const ARTIFACT_KEY_SESSION_ID: u32 = 1 << 2;
const ARTIFACT_KEY_TYPE: u32 = 1 << 3;
const ARTIFACT_KEY_SUBTYPE: u32 = 1 << 4;
const ARTIFACT_KEY_TIMESTAMP: u32 = 1 << 5;
const ARTIFACT_KEY_CWD: u32 = 1 << 6;
const ARTIFACT_KEY_VERSION: u32 = 1 << 7;
const ARTIFACT_KEY_PROVENANCE: u32 = 1 << 8;
const ARTIFACT_KEY_GIT_BRANCH: u32 = 1 << 9;
const ARTIFACT_KEY_SYSTEM_PAYLOAD: u32 = 1 << 10;
const ARTIFACT_KEY_MESSAGE: u32 = 1 << 11;
const ARTIFACT_KEY_TOOL_CALL_RESULT: u32 = 1 << 12;
const ARTIFACT_KEY_BACKGROUND_TURN: u32 = 1 << 13;
const ARTIFACT_KEY_MODEL: u32 = 1 << 14;
const ARTIFACT_KEY_USAGE_METADATA: u32 = 1 << 15;
const ARTIFACT_KEY_CONTEXT_WINDOW_SIZE: u32 = 1 << 16;
const ARTIFACT_KEY_PROMPT_ID: u32 = 1 << 17;
const ARTIFACT_KEY_EXECUTION_CONTEXT: u32 = 1 << 18;
const ARTIFACT_KEY_DAEMON_PROMPT_ID: u32 = 1 << 19;

#[inline(always)]
fn artifact_known_key_bit(key: &[u8]) -> u32 {
    match key.len() {
        3 => if key == b"cwd" { ARTIFACT_KEY_CWD } else { 0 },
        4 => match key {
            b"uuid" => ARTIFACT_KEY_UUID,
            b"type" => ARTIFACT_KEY_TYPE,
            _ => 0,
        },
        5 => if key == b"model" { ARTIFACT_KEY_MODEL } else { 0 },
        7 => match key {
            b"subtype" => ARTIFACT_KEY_SUBTYPE,
            b"version" => ARTIFACT_KEY_VERSION,
            b"message" => ARTIFACT_KEY_MESSAGE,
            _ => 0,
        },
        8 => if key == b"promptId" { ARTIFACT_KEY_PROMPT_ID } else { 0 },
        9 => match key {
            b"sessionId" => ARTIFACT_KEY_SESSION_ID,
            b"timestamp" => ARTIFACT_KEY_TIMESTAMP,
            b"gitBranch" => ARTIFACT_KEY_GIT_BRANCH,
            _ => 0,
        },
        10 => match key {
            b"parentUuid" => ARTIFACT_KEY_PARENT_UUID,
            b"provenance" => ARTIFACT_KEY_PROVENANCE,
            _ => 0,
        },
        13 => match key {
            b"systemPayload" => ARTIFACT_KEY_SYSTEM_PAYLOAD,
            b"usageMetadata" => ARTIFACT_KEY_USAGE_METADATA,
            _ => 0,
        },
        14 => match key {
            b"toolCallResult" => ARTIFACT_KEY_TOOL_CALL_RESULT,
            b"backgroundTurn" => ARTIFACT_KEY_BACKGROUND_TURN,
            b"daemonPromptId" => ARTIFACT_KEY_DAEMON_PROMPT_ID,
            _ => 0,
        },
        16 => if key == b"executionContext" { ARTIFACT_KEY_EXECUTION_CONTEXT } else { 0 },
        17 => if key == b"contextWindowSize" { ARTIFACT_KEY_CONTEXT_WINDOW_SIZE } else { 0 },
        _ => 0,
    }
}

fn parse_artifact_physical_line(
    trimmed_cr: &[u8],
    expected_session_id: &str,
    expected_session_id_u16: usize,
    capture_first_meta: bool,
    extra_keys: &mut Vec<(usize, usize)>,
    arena: &mut ArtifactRecordArena,
) -> ParsedArtifactLine {
    let ascii_trimmed = trim_ascii(trimmed_cr);
    if ascii_trimmed.is_empty() {
        return ParsedArtifactLine::Blank;
    }
    if !(ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}') {
        let Ok(line_str) = std::str::from_utf8(trimmed_cr) else {
            return ParsedArtifactLine::Fallback;
        };
        if line_str.trim_matches(is_js_whitespace).is_empty() {
            return ParsedArtifactLine::Blank;
        }
        return ParsedArtifactLine::Fallback;
    }

    let len = trimmed_cr.len();
    let mut i = if trimmed_cr[0] == b'{' {
        0
    } else {
        p_skip_ws(trimmed_cr, 0)
    };
    if i >= len || trimmed_cr[i] != b'{' {
        return ParsedArtifactLine::Fallback;
    }
    i += 1;
    if i < len && trimmed_cr[i] <= b' ' {
        i = p_skip_ws(trimmed_cr, i);
    }
    if i >= len || trimmed_cr[i] == b'}' {
        return ParsedArtifactLine::Fallback;
    }

    extra_keys.clear();
    let mut seen_known: u32 = 0;
    let mut seen_extra: Option<HashSet<&[u8]>> = None;

    let mut uuid_raw: Option<(&[u8], bool)> = None;
    let mut parent_raw: Option<Option<(&[u8], bool)>> = None;
    let mut has_valid_sid = false;
    let mut type_info: Option<(bool, usize)> = None; // (is_system, type_u16)
    let mut subtype_raw: Option<(&[u8], bool)> = None;
    let mut ts_raw: Option<(&[u8], bool)> = None;
    let mut cwd_raw: Option<(&[u8], bool)> = None;
    let mut version_raw: Option<(&[u8], bool)> = None;

    loop {
        let Some((ke, key_has_esc)) = a_scan_str_strict_utf8(trimmed_cr, i) else {
            return ParsedArtifactLine::Fallback;
        };
        if key_has_esc {
            return ParsedArtifactLine::Fallback;
        }
        let ks = i + 1;
        let ke_inner = ke - 1;
        let key = &trimmed_cr[ks..ke_inner];
        let known_bit = artifact_known_key_bit(key);
        if known_bit != 0 {
            if seen_known & known_bit != 0 {
                return ParsedArtifactLine::Fallback;
            }
            seen_known |= known_bit;
        } else if let Some(ref mut set) = seen_extra {
            if !set.insert(key) {
                return ParsedArtifactLine::Fallback;
            }
        } else if extra_keys.len() >= 16 {
            let mut set = HashSet::with_capacity(extra_keys.len() * 2);
            for &(es, ee) in extra_keys.iter() {
                set.insert(&trimmed_cr[es..ee]);
            }
            if !set.insert(key) {
                return ParsedArtifactLine::Fallback;
            }
            seen_extra = Some(set);
        } else {
            if extra_keys
                .iter()
                .any(|&(es, ee)| &trimmed_cr[es..ee] == key)
            {
                return ParsedArtifactLine::Fallback;
            }
            extra_keys.push((ks, ke_inner));
        }

        i = ke;
        if i < len && trimmed_cr[i] == b':' {
            i += 1;
        } else {
            i = p_skip_ws(trimmed_cr, i);
            if i >= len || trimmed_cr[i] != b':' {
                return ParsedArtifactLine::Fallback;
            }
            i += 1;
        }
        if i < len && trimmed_cr[i] <= b' ' {
            i = p_skip_ws(trimmed_cr, i);
        }
        if i >= len {
            return ParsedArtifactLine::Fallback;
        }
        let vs = i;

        let ve = match known_bit {
            ARTIFACT_KEY_UUID => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                if end - vs <= 2 {
                    return ParsedArtifactLine::Fallback;
                }
                uuid_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_PARENT_UUID => {
                if trimmed_cr[vs] == b'"' {
                    let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    if end - vs <= 2 {
                        return ParsedArtifactLine::Fallback;
                    }
                    parent_raw = Some(Some((&trimmed_cr[vs..end], has_esc)));
                    end
                } else if trimmed_cr.get(vs..vs + 4) == Some(b"null") {
                    parent_raw = Some(None);
                    vs + 4
                } else {
                    return ParsedArtifactLine::Fallback;
                }
            }
            ARTIFACT_KEY_SESSION_ID => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                if !has_esc {
                    if &trimmed_cr[vs + 1..end - 1] != expected_session_id.as_bytes() {
                        return ParsedArtifactLine::Fallback;
                    }
                } else {
                    let Some(decoded) = a_decode_json_str(&trimmed_cr[vs..end]) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    if decoded != expected_session_id {
                        return ParsedArtifactLine::Fallback;
                    }
                }
                has_valid_sid = true;
                end
            }
            ARTIFACT_KEY_TYPE => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                let info = if !has_esc {
                    match &trimmed_cr[vs + 1..end - 1] {
                        b"user" => (false, 4),
                        b"assistant" => (false, 9),
                        b"tool_result" => (false, 11),
                        b"system" => (true, 6),
                        _ => return ParsedArtifactLine::Fallback,
                    }
                } else {
                    let Some(decoded) = a_decode_json_str(&trimmed_cr[vs..end]) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    match decoded.as_str() {
                        "user" => (false, 4),
                        "assistant" => (false, 9),
                        "tool_result" => (false, 11),
                        "system" => (true, 6),
                        _ => return ParsedArtifactLine::Fallback,
                    }
                };
                type_info = Some(info);
                end
            }
            ARTIFACT_KEY_SUBTYPE => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                subtype_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_TIMESTAMP => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                ts_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_CWD if capture_first_meta => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                cwd_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_VERSION if capture_first_meta => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                version_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            _ => {
                let Some(end) = a_skip_val_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                end
            }
        };

        i = ve;
        if i < len && trimmed_cr[i] <= b' ' {
            i = p_skip_ws(trimmed_cr, i);
        }
        if i >= len {
            return ParsedArtifactLine::Fallback;
        }
        match trimmed_cr[i] {
            b',' => {
                i += 1;
                if i < len && trimmed_cr[i] <= b' ' {
                    i = p_skip_ws(trimmed_cr, i);
                }
            }
            b'}' => {
                if p_skip_ws(trimmed_cr, i + 1) != len {
                    return ParsedArtifactLine::Fallback;
                }
                break;
            }
            _ => return ParsedArtifactLine::Fallback,
        }
    }

    if !has_valid_sid {
        return ParsedArtifactLine::Fallback;
    }
    let Some((is_system, type_u16)) = type_info else {
        return ParsedArtifactLine::Fallback;
    };

    let Some((uuid_slice, uuid_esc)) = uuid_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let Some(uuid_cow) = a_decode_json_str_cow_known(uuid_slice, uuid_esc) else {
        return ParsedArtifactLine::Fallback;
    };
    let uuid_str = uuid_cow.as_str();
    if uuid_str.is_empty() {
        return ParsedArtifactLine::Fallback;
    }
    let uuid_u16 = a_utf16_len(uuid_str);

    let Some(parent_entry) = parent_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let (parent_cow, parent_u16) = match parent_entry {
        None => (None, 0usize),
        Some((p_slice, p_esc)) => {
            let Some(p_cow) = a_decode_json_str_cow_known(p_slice, p_esc) else {
                return ParsedArtifactLine::Fallback;
            };
            let p_str = p_cow.as_str();
            if p_str.is_empty() {
                return ParsedArtifactLine::Fallback;
            }
            let u16_len = a_utf16_len(p_str);
            (Some(p_cow), u16_len)
        }
    };

    let (subtype_u16, role) = if let Some((sub_slice, sub_esc)) = subtype_raw {
        let Some(sub_cow) = a_decode_json_str_cow_known(sub_slice, sub_esc) else {
            return ParsedArtifactLine::Fallback;
        };
        let sub_str = sub_cow.as_str();
        let sub_u16 = a_utf16_len(sub_str);
        let role = if !is_system {
            ArtifactRecordRole::ConversationNonSystem
        } else {
            match sub_str {
                "session_artifact_event" | "session_artifact_snapshot" => {
                    ArtifactRecordRole::Artifact
                }
                "custom_title" => ArtifactRecordRole::ConversationCustomTitle,
                "session_sources_snapshot" | "generated_ui_state" => {
                    ArtifactRecordRole::NonBlockingSideSystem
                }
                "managed_session_header_v1"
                | "managed_session_event_v1"
                | "managed_session_commit_v1"
                | "managed_session_snapshot_base_v1" => {
                    ArtifactRecordRole::BlockingNonConvSystem
                }
                _ => ArtifactRecordRole::ConversationSystem,
            }
        };
        (sub_u16, role)
    } else {
        let role = if is_system {
            ArtifactRecordRole::ConversationSystem
        } else {
            ArtifactRecordRole::ConversationNonSystem
        };
        (0usize, role)
    };

    let ts_u16 = if let Some((ts_slice, ts_esc)) = ts_raw {
        let Some(ts_cow) = a_decode_json_str_cow_known(ts_slice, ts_esc) else {
            return ParsedArtifactLine::Fallback;
        };
        a_utf16_len(ts_cow.as_str())
    } else {
        0usize
    };

    let first_meta = if capture_first_meta {
        let cwd = match cwd_raw {
            None => None,
            Some((v, has_esc)) => match a_decode_json_str_cow_known(v, has_esc) {
                Some(s) => Some(s.as_str().to_string()),
                None => return ParsedArtifactLine::Fallback,
            },
        };
        let version = match version_raw {
            None => None,
            Some((v, has_esc)) => match a_decode_json_str_cow_known(v, has_esc) {
                Some(s) => Some(s.as_str().to_string()),
                None => return ParsedArtifactLine::Fallback,
            },
        };
        Some(ArtifactFirstMeta { cwd, version })
    } else {
        None
    };

    let (retained_delta, raw_artifact) = if role == ArtifactRecordRole::Artifact {
        // Ensure strict single-line NDJSON emission by refusing bare CR/LF inside raw JSON.
        if trimmed_cr.contains(&b'\r') || trimmed_cr.contains(&b'\n') {
            return ParsedArtifactLine::Fallback;
        }
        // Every byte of `trimmed_cr` has already been validated as strict RFC 3629 UTF-8
        // (ASCII structural tokens/whitespace + fused UTF-8 string scans above), so count
        // UTF-16 code units and trim JSON whitespace directly on bytes without re-validating.
        let delta = 256usize.saturating_add(
            a_utf16_len_validated_utf8(trimmed_cr).saturating_mul(2),
        );
        let clean = a_trim_json_ws(trimmed_cr).to_vec();
        (delta, Some(clean))
    } else {
        let fields_u16 = uuid_u16
            .saturating_add(parent_u16)
            .saturating_add(expected_session_id_u16)
            .saturating_add(ts_u16)
            .saturating_add(type_u16)
            .saturating_add(subtype_u16);
        let delta = 256usize.saturating_add(fields_u16.saturating_mul(2));
        (delta, None)
    };

    let Some(uuid_arena) = arena.push_str(uuid_str) else {
        return ParsedArtifactLine::Fallback;
    };
    let parent_arena = match parent_cow {
        None => ArenaStr::NONE,
        Some(p_cow) => match arena.push_str(p_cow.as_str()) {
            Some(s) => s,
            None => return ParsedArtifactLine::Fallback,
        },
    };

    ParsedArtifactLine::Record(
        ArtifactLeanRecord {
            uuid: uuid_arena,
            parent_uuid: parent_arena,
            role,
            retained_delta,
            raw_artifact,
        },
        first_meta,
    )
}

fn scan_artifact_range_sequential(
    file: &mut File,
    expected_size: u64,
    expected_session_id: &str,
    max_line_bytes: usize,
    max_retained_bytes: usize,
    stop: &AtomicBool,
    mut worker_guard: Option<&mut BatchWorkerGuard<'_>>,
    scratch: &mut ArtifactScanScratch,
) -> Result<(ArtifactRecordArena, Option<ArtifactFirstMeta>), FileArtifactOutcome> {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return Err(FileArtifactOutcome::Fallback);
    }
    scratch.reset_for_next_file();
    let sid_u16 = a_utf16_len(expected_session_id);
    let mut arena = ArtifactRecordArena::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;
    let mut remaining = expected_size;
    let mut file_pos: u64 = 0;
    let mut line_file_start: u64 = 0;

    while remaining > 0 {
        if stop.load(Ordering::Relaxed) {
            return Err(FileArtifactOutcome::Fallback);
        }
        let to_read = (remaining as usize).min(ARTIFACT_READ_BUF_SIZE);
        let n = match file.read(&mut scratch.read_buf[..to_read]) {
            Ok(0) => return Err(FileArtifactOutcome::Changed),
            Ok(n) => n,
            Err(_) => return Err(FileArtifactOutcome::Fallback),
        };
        let chunk_file_start = file_pos;
        file_pos += n as u64;
        remaining -= n as u64;
        let chunk = &scratch.read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_nl;
            let nl_file_off = chunk_file_start + line_end as u64;
            let current = &chunk[line_start..line_end];
            let total_line_len = scratch.pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return Err(FileArtifactOutcome::LineTooLarge(
                    exact_64k_line_too_large_measured(line_file_start, nl_file_off, max_line_bytes),
                ));
            }
            let raw_line: &[u8] = if !scratch.pending.is_empty() {
                scratch.pending.extend_from_slice(current);
                &scratch.pending
            } else {
                current
            };
            let trimmed_cr = if raw_line.last() == Some(&b'\r') {
                &raw_line[..raw_line.len() - 1]
            } else {
                raw_line
            };
            match parse_artifact_physical_line(
                trimmed_cr,
                expected_session_id,
                sid_u16,
                first_meta.is_none(),
                &mut scratch.extra_keys,
                &mut arena,
            ) {
                ParsedArtifactLine::Blank => {}
                ParsedArtifactLine::Fallback => return Err(FileArtifactOutcome::Fallback),
                ParsedArtifactLine::Record(rec, fm) => {
                    if first_meta.is_none() {
                        first_meta = fm;
                    }
                    retained_bytes = retained_bytes.saturating_add(rec.retained_delta);
                    if retained_bytes > max_retained_bytes {
                        return Err(FileArtifactOutcome::RetainedTooLarge(retained_bytes));
                    }
                    if let Some(ref mut guard) = worker_guard {
                        if !guard.try_reserve(rec.retained_delta, max_retained_bytes) {
                            return Err(FileArtifactOutcome::Deferred);
                        }
                    }
                    arena.records.push(rec);
                }
            }
            scratch.pending.clear();
            line_start = line_end + 1;
            line_file_start = nl_file_off + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = scratch.pending.len() + tail.len();
            if next_pending > max_line_bytes {
                let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
                if file_pos >= first_boundary || remaining == 0 {
                    return Err(FileArtifactOutcome::LineTooLarge(
                        exact_64k_line_too_large_measured(
                            line_file_start,
                            file_pos,
                            max_line_bytes,
                        ),
                    ));
                }
            }
            scratch.pending.extend_from_slice(tail);
        }
    }

    if !scratch.pending.is_empty() {
        let trimmed_cr = if scratch.pending.last() == Some(&b'\r') {
            &scratch.pending[..scratch.pending.len() - 1]
        } else {
            &scratch.pending
        };
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            first_meta.is_none(),
            &mut scratch.extra_keys,
            &mut arena,
        ) {
            ParsedArtifactLine::Blank => {}
            ParsedArtifactLine::Fallback => return Err(FileArtifactOutcome::Fallback),
            ParsedArtifactLine::Record(rec, fm) => {
                if first_meta.is_none() {
                    first_meta = fm;
                }
                retained_bytes = retained_bytes.saturating_add(rec.retained_delta);
                if retained_bytes > max_retained_bytes {
                    return Err(FileArtifactOutcome::RetainedTooLarge(retained_bytes));
                }
                if let Some(ref mut guard) = worker_guard {
                    if !guard.try_reserve(rec.retained_delta, max_retained_bytes) {
                        return Err(FileArtifactOutcome::Deferred);
                    }
                }
                arena.records.push(rec);
            }
        }
    }

    if let Some(ref mut guard) = worker_guard {
        if !guard.flush_and_check(max_retained_bytes) {
            return Err(FileArtifactOutcome::Deferred);
        }
    }

    Ok((arena, first_meta))
}

#[cfg(unix)]
fn find_next_newline_bounded(
    file: &File,
    start: u64,
    limit: u64,
    max_probe_bytes: u64,
) -> io::Result<Option<u64>> {
    let mut buf = [0u8; 64 * 1024];
    let mut pos = start;
    let probe_limit = limit.min(start.saturating_add(max_probe_bytes));
    while pos < probe_limit {
        let to_read = ((probe_limit - pos) as usize).min(buf.len());
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            return Ok(None);
        }
        if let Some(rel) = find_lf_fast(&buf[..n]) {
            return Ok(Some(pos + rel as u64));
        }
        pos += n as u64;
    }
    Ok(None)
}

#[cfg(unix)]
fn scan_artifact_partition_unix(
    file: &File,
    part_start: u64,
    part_end: u64,
    is_first_partition: bool,
    expected_session_id: &str,
    sid_u16: usize,
    max_line_bytes: usize,
    max_retained_bytes: usize,
    shared_retained: &AtomicUsize,
    stop: &AtomicBool,
) -> ArtifactPartitionResult {
    let mut scratch = ArtifactScanScratch::new();
    let mut arena = ArtifactRecordArena::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut pos = part_start;
    let mut line_file_start = part_start;
    let shared_quantum = (max_retained_bytes / 32).clamp(1, 64 * 1024);
    let mut local_shared_pending: usize = 0;

    while pos < part_end {
        if stop.load(Ordering::Relaxed) {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::Fallback,
                truncated: false,
            };
        }
        if shared_retained.load(Ordering::Relaxed) > max_retained_bytes {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::None,
                truncated: true,
            };
        }
        let to_read = ((part_end - pos) as usize).min(ARTIFACT_READ_BUF_SIZE);
        let n = match pread_at_unix(file, pos, &mut scratch.read_buf[..to_read]) {
            Ok(0) => {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
            Ok(n) => n,
            Err(_) => {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
        };
        let chunk_file_start = pos;
        pos += n as u64;
        let chunk = &scratch.read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_nl;
            let nl_file_off = chunk_file_start + line_end as u64;
            let current = &chunk[line_start..line_end];
            let total_line_len = scratch.pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::LineTooLarge(
                        exact_64k_line_too_large_measured(
                            line_file_start,
                            nl_file_off,
                            max_line_bytes,
                        ),
                    ),
                    truncated: false,
                };
            }
            let raw_line: &[u8] = if !scratch.pending.is_empty() {
                scratch.pending.extend_from_slice(current);
                &scratch.pending
            } else {
                current
            };
            let trimmed_cr = if raw_line.last() == Some(&b'\r') {
                &raw_line[..raw_line.len() - 1]
            } else {
                raw_line
            };
            match parse_artifact_physical_line(
                trimmed_cr,
                expected_session_id,
                sid_u16,
                is_first_partition && first_meta.is_none(),
                &mut scratch.extra_keys,
                &mut arena,
            ) {
                ParsedArtifactLine::Blank => {}
                ParsedArtifactLine::Fallback => {
                    return ArtifactPartitionResult {
                        arena,
                        first_meta,
                        stop: ArtifactPartitionStop::Fallback,
                        truncated: false,
                    };
                }
                ParsedArtifactLine::Record(rec, fm) => {
                    if is_first_partition && first_meta.is_none() {
                        first_meta = fm;
                    }
                    let delta = rec.retained_delta;
                    arena.records.push(rec);
                    local_shared_pending = local_shared_pending.saturating_add(delta);
                    if local_shared_pending >= shared_quantum {
                        let flush = local_shared_pending;
                        local_shared_pending = 0;
                        let prev_shared = shared_retained.fetch_add(flush, Ordering::Relaxed);
                        if prev_shared.saturating_add(flush) > max_retained_bytes {
                            // Global shared budget exceeded; stop immediately to cap RSS.
                            return ArtifactPartitionResult {
                                arena,
                                first_meta,
                                stop: ArtifactPartitionStop::None,
                                truncated: true,
                            };
                        }
                    }
                }
            }
            scratch.pending.clear();
            line_start = line_end + 1;
            line_file_start = nl_file_off + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = scratch.pending.len() + tail.len();
            if next_pending > max_line_bytes {
                let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
                if pos >= first_boundary || pos >= part_end {
                    return ArtifactPartitionResult {
                        arena,
                        first_meta,
                        stop: ArtifactPartitionStop::LineTooLarge(
                            exact_64k_line_too_large_measured(
                                line_file_start,
                                pos,
                                max_line_bytes,
                            ),
                        ),
                        truncated: false,
                    };
                }
            }
            scratch.pending.extend_from_slice(tail);
        }
    }

    if !scratch.pending.is_empty() {
        let trimmed_cr = if scratch.pending.last() == Some(&b'\r') {
            &scratch.pending[..scratch.pending.len() - 1]
        } else {
            &scratch.pending
        };
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            is_first_partition && first_meta.is_none(),
            &mut scratch.extra_keys,
            &mut arena,
        ) {
            ParsedArtifactLine::Blank => {}
            ParsedArtifactLine::Fallback => {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
            ParsedArtifactLine::Record(rec, fm) => {
                if is_first_partition && first_meta.is_none() {
                    first_meta = fm;
                }
                let delta = rec.retained_delta;
                arena.records.push(rec);
                local_shared_pending = local_shared_pending.saturating_add(delta);
            }
        }
    }

    if local_shared_pending > 0 {
        let prev_shared = shared_retained.fetch_add(local_shared_pending, Ordering::Relaxed);
        if prev_shared.saturating_add(local_shared_pending) > max_retained_bytes {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::None,
                truncated: true,
            };
        }
    }

    ArtifactPartitionResult {
        arena,
        first_meta,
        stop: ArtifactPartitionStop::None,
        truncated: false,
    }
}

#[cfg(unix)]
fn scan_artifact_single_file_mt_unix(
    file: &File,
    expected_size: u64,
    expected_session_id: &str,
    max_line_bytes: usize,
    max_retained_bytes: usize,
    threads: usize,
    stop: &AtomicBool,
) -> Option<Result<(ArtifactRecordArena, Option<ArtifactFirstMeta>), FileArtifactOutcome>> {
    let num_parts = threads.clamp(2, 8);
    let max_probe = (max_line_bytes as u64).saturating_add(ARTIFACT_READ_BUF_SIZE as u64);
    let mut boundaries: Vec<u64> = Vec::with_capacity(num_parts + 1);
    boundaries.push(0);
    for k in 1..num_parts {
        let raw = (expected_size / num_parts as u64) * k as u64;
        if raw <= *boundaries.last().unwrap() {
            continue;
        }
        match find_next_newline_bounded(file, raw, expected_size, max_probe) {
            Ok(Some(nl)) => {
                let next_start = nl + 1;
                if next_start < expected_size && next_start > *boundaries.last().unwrap() {
                    boundaries.push(next_start);
                }
            }
            Ok(None) => {
                // Either reached EOF or a single line exceeds max_line_bytes; fall back
                // to sequential scan so line_too_large triggers deterministically.
                return None;
            }
            Err(_) => return None,
        }
    }
    boundaries.push(expected_size);
    let part_count = boundaries.len() - 1;
    if part_count < 2 {
        return None;
    }

    let sid_u16 = a_utf16_len(expected_session_id);
    let shared_retained = AtomicUsize::new(0);
    let mut part_results: Vec<Option<ArtifactPartitionResult>> =
        (0..part_count).map(|_| None).collect();
    let results_mutex = Mutex::new(&mut part_results);

    thread::scope(|s| {
        for p in 0..part_count {
            let p_start = boundaries[p];
            let p_end = boundaries[p + 1];
            let is_first = p == 0;
            let res_ref = &results_mutex;
            let shared_ref = &shared_retained;
            s.spawn(move || {
                let res = scan_artifact_partition_unix(
                    file,
                    p_start,
                    p_end,
                    is_first,
                    expected_session_id,
                    sid_u16,
                    max_line_bytes,
                    max_retained_bytes,
                    shared_ref,
                    stop,
                );
                let mut guard = res_ref.lock().unwrap();
                guard[p] = Some(res);
            });
        }
    });

    // If partition 0 produced no records cleanly (e.g. leading blank lines), fall
    // back to sequential scan so the file's true first record captures first_meta.
    if let Some(first_part) = part_results.first().and_then(|o| o.as_ref()) {
        if first_part.arena.records.is_empty()
            && matches!(first_part.stop, ArtifactPartitionStop::None)
            && !first_part.truncated
        {
            return None;
        }
    }

    let mut total_records = 0usize;
    let mut total_bytes = 0usize;
    for pr in part_results.iter().flatten() {
        total_records += pr.arena.records.len();
        total_bytes = match total_bytes.checked_add(pr.arena.bytes.len()) {
            Some(v) if v <= u32::MAX as usize => v,
            _ => return Some(Err(FileArtifactOutcome::Fallback)),
        };
    }
    let mut merged = ArtifactRecordArena {
        bytes: String::with_capacity(total_bytes),
        records: Vec::with_capacity(total_records),
    };
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;

    for (idx, opt_pr) in part_results.into_iter().enumerate() {
        let Some(pr) = opt_pr else {
            return Some(Err(FileArtifactOutcome::Fallback));
        };
        if idx == 0 {
            first_meta = pr.first_meta;
        }
        let base_off = merged.bytes.len() as u32;
        merged.bytes.push_str(&pr.arena.bytes);
        for mut rec in pr.arena.records {
            retained_bytes = retained_bytes.saturating_add(rec.retained_delta);
            if retained_bytes > max_retained_bytes {
                return Some(Err(FileArtifactOutcome::RetainedTooLarge(retained_bytes)));
            }
            rec.uuid.offset += base_off;
            if rec.parent_uuid.len != 0 {
                rec.parent_uuid.offset += base_off;
            }
            merged.records.push(rec);
        }
        match pr.stop {
            ArtifactPartitionStop::None => {}
            ArtifactPartitionStop::LineTooLarge(measured) => {
                return Some(Err(FileArtifactOutcome::LineTooLarge(measured)));
            }
            ArtifactPartitionStop::Fallback => {
                return Some(Err(FileArtifactOutcome::Fallback));
            }
        }
        if pr.truncated {
            // Shared multi-partition budget stopped scanning early; drop all
            // partition buffers and fall back to sequential 1x-memory scan so
            // exact error ordering and measuredBytes match JS byte-for-byte.
            return None;
        }
    }

    Some(Ok((merged, first_meta)))
}

fn finalize_artifact_records(
    arena: ArtifactRecordArena,
    first_meta: Option<ArtifactFirstMeta>,
) -> FileArtifactOutcome {
    let ArtifactRecordArena { bytes, records } = arena;
    if records.is_empty() {
        return FileArtifactOutcome::Fallback;
    }

    let first_cwd = first_meta.as_ref().and_then(|m| m.cwd.clone());
    let first_version = first_meta.as_ref().and_then(|m| m.version.clone());
    let side_records_only = records
        .iter()
        .all(|r| r.role != ArtifactRecordRole::ConversationNonSystem);
    let has_any_artifact = records.iter().any(|r| r.role == ArtifactRecordRole::Artifact);

    let leaf_idx = records.iter().rposition(|r| r.role.is_conversation());
    let Some(leaf_idx) = leaf_idx else {
        if !side_records_only {
            return FileArtifactOutcome::Fallback;
        }
        let artifact_records = if has_any_artifact {
            records
                .into_iter()
                .filter_map(|r| {
                    if r.role == ArtifactRecordRole::Artifact {
                        r.raw_artifact
                    } else {
                        None
                    }
                })
                .collect()
        } else {
            Vec::new()
        };
        return FileArtifactOutcome::Ok {
            first_cwd,
            first_version,
            artifact_parent_uuid: None,
            artifact_records,
        };
    };

    // Build first_by_uuid map over conversation records (matching prepareTranscriptRecords).
    let mut first_by_uuid: HashMap<&str, usize> = HashMap::with_capacity(records.len());
    let mut has_dup_conv_uuid = false;
    for (idx, rec) in records.iter().enumerate() {
        if rec.role.is_conversation() {
            match first_by_uuid.entry(rec.uuid.slice(&bytes)) {
                std::collections::hash_map::Entry::Vacant(e) => {
                    e.insert(idx);
                }
                std::collections::hash_map::Entry::Occupied(_) => {
                    has_dup_conv_uuid = true;
                }
            }
        }
    }

    // Walk active chain from leaf to root; any cycle or gap falls back to JS.
    // Because `first_by_uuid` maps each distinct conversation UUID to a unique
    // canonical record index, a `Vec<bool>` indexed by canonical index is
    // isomorphic to a `HashSet<&str>` without hashing twice.
    let mut is_active_idx = vec![false; records.len()];
    let mut cur_idx = if !has_dup_conv_uuid {
        leaf_idx
    } else {
        match first_by_uuid.get(records[leaf_idx].uuid.slice(&bytes)) {
            Some(&idx) => idx,
            None => return FileArtifactOutcome::Fallback,
        }
    };
    let first_active_canon_idx = loop {
        if is_active_idx[cur_idx] {
            return FileArtifactOutcome::Fallback;
        }
        is_active_idx[cur_idx] = true;
        let Some(parent) = records[cur_idx].parent_uuid.opt_slice(&bytes) else {
            break cur_idx;
        };
        let next_idx = if !has_dup_conv_uuid
            && cur_idx > 0
            && records[cur_idx - 1].role.is_conversation()
            && records[cur_idx - 1].uuid.slice(&bytes) == parent
        {
            cur_idx - 1
        } else {
            let Some(&pidx) = first_by_uuid.get(parent) else {
                return FileArtifactOutcome::Fallback;
            };
            pidx
        };
        cur_idx = next_idx;
    };

    let artifact_parent_uuid = Some(records[leaf_idx].uuid.slice(&bytes).to_string());

    if !has_any_artifact {
        return FileArtifactOutcome::Ok {
            first_cwd,
            first_version,
            artifact_parent_uuid,
            artifact_records: Vec::new(),
        };
    }

    if side_records_only {
        let artifact_records = records
            .into_iter()
            .filter_map(|r| {
                if r.role == ArtifactRecordRole::Artifact {
                    r.raw_artifact
                } else {
                    None
                }
            })
            .collect();
        return FileArtifactOutcome::Ok {
            first_cwd,
            first_version,
            artifact_parent_uuid,
            artifact_records,
        };
    }

    let is_active_uuid = |u: &str| -> bool {
        first_by_uuid
            .get(u)
            .map_or(false, |&idx| is_active_idx[idx])
    };

    // Reject duplicate UUID collisions between active conversation records and artifact records.
    for rec in &records {
        if rec.role == ArtifactRecordRole::Artifact && is_active_uuid(rec.uuid.slice(&bytes)) {
            return FileArtifactOutcome::Fallback;
        }
    }

    // Mirror selectActiveSideArtifactRecordUuids exactly.
    let first_active_uuid = records[first_active_canon_idx].uuid.slice(&bytes);
    let first_active_index = records
        .iter()
        .position(|r| r.uuid.slice(&bytes) == first_active_uuid);

    let len = records.len();
    let mut next_active = vec![false; len];
    let mut next_blocking = vec![false; len];
    let mut has_next_active = false;
    let mut has_next_blocking = false;
    for idx in (0..len).rev() {
        next_active[idx] = has_next_active;
        next_blocking[idx] = has_next_blocking;
        let rec = &records[idx];
        if is_active_uuid(rec.uuid.slice(&bytes)) {
            has_next_active = true;
            has_next_blocking = false;
        } else if !rec.role.is_non_blocking_when_inactive() {
            has_next_blocking = true;
        }
    }

    let mut selected_uuids: HashSet<&str> = HashSet::new();
    let mut included_side_uuids: HashSet<&str> = HashSet::new();
    let mut previous_active_uuid: Option<&str> = None;
    for (idx, rec) in records.iter().enumerate() {
        let rec_uuid = rec.uuid.slice(&bytes);
        if is_active_uuid(rec_uuid) {
            previous_active_uuid = Some(rec_uuid);
            continue;
        }
        if rec.role != ArtifactRecordRole::Artifact {
            continue;
        }
        let is_in_active_segment =
            !next_blocking[idx] && (next_active[idx] || previous_active_uuid.is_some());
        if let Some(parent) = rec.parent_uuid.opt_slice(&bytes) {
            if (is_active_uuid(parent) || included_side_uuids.contains(parent))
                && is_in_active_segment
                && (previous_active_uuid == Some(parent) || included_side_uuids.contains(parent))
            {
                selected_uuids.insert(rec_uuid);
                included_side_uuids.insert(rec_uuid);
            }
        } else if first_active_index.map_or(false, |fai| idx < fai) && is_in_active_segment {
            selected_uuids.insert(rec_uuid);
            included_side_uuids.insert(rec_uuid);
        }
    }

    let mut artifact_records: Vec<Vec<u8>> = Vec::with_capacity(selected_uuids.len());
    for rec in records {
        if rec.role == ArtifactRecordRole::Artifact
            && selected_uuids.contains(rec.uuid.slice(&bytes))
        {
            if let Some(raw) = rec.raw_artifact {
                artifact_records.push(raw);
            }
        }
    }

    FileArtifactOutcome::Ok {
        first_cwd,
        first_version,
        artifact_parent_uuid,
        artifact_records,
    }
}

fn scan_one_artifact_file(
    req: &ArtifactScanRequest,
    max_line_bytes: usize,
    max_retained_bytes: usize,
    single_file_threads: usize,
    stop: &AtomicBool,
    worker_guard: Option<&mut BatchWorkerGuard<'_>>,
    scratch: &mut ArtifactScanScratch,
) -> FileArtifactOutcome {
    let (mut file, fmeta) = match open_regular_nofollow(Path::new(&req.path)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip | SafeOpen::Fallback => return FileArtifactOutcome::Fallback,
    };

    if fmeta.len() != req.expected_size {
        return FileArtifactOutcome::Changed;
    }
    #[cfg(unix)]
    {
        let (dev, ino) = file_dev_ino(&fmeta);
        if let Some(expected_dev) = req.expected_dev {
            if dev != Some(expected_dev) {
                return FileArtifactOutcome::Changed;
            }
        }
        if let Some(expected_ino) = req.expected_ino {
            if ino != Some(expected_ino) {
                return FileArtifactOutcome::Changed;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (&req.expected_dev, &req.expected_ino, single_file_threads);
    }

    if req.expected_size == 0 {
        return FileArtifactOutcome::Empty;
    }

    let before_stamp = file_stamp(&fmeta);

    #[cfg(unix)]
    let scanned = if single_file_threads > 1 && req.expected_size >= ARTIFACT_SINGLE_FILE_MT_MIN_BYTES {
        match scan_artifact_single_file_mt_unix(
            &file,
            req.expected_size,
            &req.expected_session_id,
            max_line_bytes,
            max_retained_bytes,
            single_file_threads,
            stop,
        ) {
            Some(result) => result,
            None => scan_artifact_range_sequential(
                &mut file,
                req.expected_size,
                &req.expected_session_id,
                max_line_bytes,
                max_retained_bytes,
                stop,
                worker_guard,
                scratch,
            ),
        }
    } else {
        scan_artifact_range_sequential(
            &mut file,
            req.expected_size,
            &req.expected_session_id,
            max_line_bytes,
            max_retained_bytes,
            stop,
            worker_guard,
            scratch,
        )
    };

    #[cfg(not(unix))]
    let scanned = scan_artifact_range_sequential(
        &mut file,
        req.expected_size,
        &req.expected_session_id,
        max_line_bytes,
        max_retained_bytes,
        stop,
        worker_guard,
        scratch,
    );

    if matches!(scanned, Err(FileArtifactOutcome::Deferred)) {
        return FileArtifactOutcome::Deferred;
    }

    match file.metadata() {
        Ok(after_meta) if file_stamp(&after_meta) == before_stamp => {}
        _ => return FileArtifactOutcome::Changed,
    }

    match scanned {
        Ok((arena, first_meta)) => finalize_artifact_records(arena, first_meta),
        Err(outcome) => outcome,
    }
}

fn write_artifact_result_line(
    out: &mut impl Write,
    key: &str,
    outcome: &FileArtifactOutcome,
) -> io::Result<()> {
    out.write_all(b"{\"type\":\"result\",\"key\":")?;
    write_json_str(out, key)?;
    match outcome {
        FileArtifactOutcome::Ok {
            first_cwd,
            first_version,
            artifact_parent_uuid,
            artifact_records,
        } => {
            out.write_all(b",\"status\":\"ok\"")?;
            if let Some(cwd) = first_cwd {
                out.write_all(b",\"firstCwd\":")?;
                write_json_str(out, cwd)?;
            }
            if let Some(version) = first_version {
                out.write_all(b",\"firstVersion\":")?;
                write_json_str(out, version)?;
            }
            out.write_all(b",\"artifactParentUuid\":")?;
            write_opt_json_str(out, artifact_parent_uuid.as_deref())?;
            out.write_all(b",\"artifactRecords\":[")?;
            for (idx, raw) in artifact_records.iter().enumerate() {
                if idx > 0 {
                    out.write_all(b",")?;
                }
                out.write_all(raw)?;
            }
            out.write_all(b"]}\n")?;
        }
        FileArtifactOutcome::Empty => {
            out.write_all(b",\"status\":\"empty\"}\n")?;
        }
        FileArtifactOutcome::LineTooLarge(measured) => {
            write!(
                out,
                ",\"status\":\"line_too_large\",\"measuredBytes\":{}}}\n",
                measured
            )?;
        }
        FileArtifactOutcome::RetainedTooLarge(measured) => {
            write!(
                out,
                ",\"status\":\"retained_too_large\",\"measuredBytes\":{}}}\n",
                measured
            )?;
        }
        FileArtifactOutcome::Changed => {
            out.write_all(b",\"status\":\"changed\"}\n")?;
        }
        FileArtifactOutcome::Fallback | FileArtifactOutcome::Deferred => {
            out.write_all(b",\"status\":\"fallback\"}\n")?;
        }
    }
    Ok(())
}

fn cmd_scan_artifacts(
    target: &str,
    threads: usize,
    max_line_bytes: usize,
    max_retained_bytes: usize,
) -> Result<(), ArtifactScanError> {
    if target != "-" {
        return Err(ArtifactScanError::Usage(
            "scan-artifacts requires '-' as target and reads NDJSON requests from stdin"
                .to_string(),
        ));
    }
    let mut stdin_bytes = Vec::new();
    io::stdin()
        .read_to_end(&mut stdin_bytes)
        .map_err(ArtifactScanError::Io)?;

    let mut requests: Vec<ArtifactScanRequest> = Vec::new();
    for raw_line in stdin_bytes.split(|&b| b == b'\n') {
        let trimmed = trim_ascii(raw_line);
        if trimmed.is_empty() {
            continue;
        }
        let req = parse_artifact_scan_request_line(trimmed).map_err(ArtifactScanError::Usage)?;
        requests.push(req);
    }

    let mut writer = BufWriter::with_capacity(64 * 1024, io::stdout());
    if let Err(e) = writer
        .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(ArtifactScanError::Io(e));
    }

    if requests.is_empty() {
        if let Err(e) = writer
            .write_all(b"{\"type\":\"done\"}\n")
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(ArtifactScanError::Io(e));
        }
        return Ok(());
    }

    let stop = AtomicBool::new(false);

    if requests.len() == 1 {
        let req = &requests[0];
        let mut scratch = ArtifactScanScratch::new();
        let outcome = scan_one_artifact_file(
            req,
            max_line_bytes,
            max_retained_bytes,
            threads,
            &stop,
            None,
            &mut scratch,
        );
        if let Err(e) = write_artifact_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.write_all(b"{\"type\":\"done\"}\n"))
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(ArtifactScanError::Io(e));
        }
        return Ok(());
    }

    // LPT (largest-file-first) scheduling reduces tail latency when a batch mixes
    // huge 250 MiB transcripts with small sessions.
    requests.sort_by(|a, b| b.expected_size.cmp(&a.expected_size));

    let total = requests.len();
    let worker_count = threads.clamp(1, 32).min(total);
    let next_idx = AtomicUsize::new(0);
    let global_retained = AtomicUsize::new(0);
    let active_workers = AtomicUsize::new(0);
    let batch_budget = BatchMemoryBudget {
        global_retained: &global_retained,
        active_workers: &active_workers,
    };
    let deferred: Mutex<Vec<usize>> = Mutex::new(Vec::new());
    let out_mutex = Mutex::new(writer);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);

    thread::scope(|s| {
        for _ in 0..worker_count {
            let reqs_ref = &requests;
            let next_ref = &next_idx;
            let stop_ref = &stop;
            let budget_ref = &batch_budget;
            let deferred_ref = &deferred;
            let out_ref = &out_mutex;
            let err_ref = &write_error;
            s.spawn(move || {
                let mut scratch = ArtifactScanScratch::new();
                loop {
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= total {
                        break;
                    }
                    let req = &reqs_ref[idx];
                    // Keep the shared-budget reservation alive through finalize,
                    // stdout flush, and outcome drop so concurrent writers cannot
                    // multiply live RSS while waiting on stdout backpressure.
                    let mut worker_guard =
                        BatchWorkerGuard::enter(budget_ref, max_retained_bytes);
                    let outcome = scan_one_artifact_file(
                        req,
                        max_line_bytes,
                        max_retained_bytes,
                        1,
                        stop_ref,
                        Some(&mut worker_guard),
                        &mut scratch,
                    );
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    if matches!(outcome, FileArtifactOutcome::Deferred) {
                        drop(outcome);
                        drop(worker_guard);
                        deferred_ref.lock().unwrap().push(idx);
                        continue;
                    }
                    let mut guard = out_ref.lock().unwrap();
                    if let Err(e) = write_artifact_result_line(&mut *guard, &req.key, &outcome)
                        .and_then(|()| guard.flush())
                    {
                        stop_ref.store(true, Ordering::Relaxed);
                        if e.kind() != io::ErrorKind::BrokenPipe {
                            let mut eg = err_ref.lock().unwrap();
                            if eg.is_none() {
                                *eg = Some(e);
                            }
                        }
                        break;
                    }
                    drop(guard);
                    drop(outcome);
                    drop(worker_guard);
                }
            });
        }
    });

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(ArtifactScanError::Io(err));
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut writer = out_mutex.into_inner().unwrap();
    let deferred_indices = deferred.into_inner().unwrap();
    let mut deferred_scratch = ArtifactScanScratch::new();
    for idx in deferred_indices {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let req = &requests[idx];
        let outcome = scan_one_artifact_file(
            req,
            max_line_bytes,
            max_retained_bytes,
            1,
            &stop,
            None,
            &mut deferred_scratch,
        );
        if let Err(e) = write_artifact_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(ArtifactScanError::Io(e));
        }
    }

    if let Err(e) = writer
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(ArtifactScanError::Io(e));
    }
    Ok(())
}

fn default_threads() -> usize {
    thread::available_parallelism()
        .map(|n| n.get().clamp(2, 16))
        .unwrap_or(4)
}

const PR_CMD_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_PR_CMD_LINE_BYTES: usize = 4 * 1024 * 1024;
// Mirror of `PR_COMMAND_MAX_LENGTH` in `packages/core/src/services/pr-command-scanner.ts`
// (consumed by `session-pr-backfill.ts`); update together and rebuild binaries if raised.
const PR_COMMAND_MAX_UTF16_LEN: usize = 16 * 1024;
const PR_REVIEW_MARKER: &[u8] = b"/review";
const PR_VERIFY_MARKER: &[u8] = b"/verify-pr";
const PR_CMD_TAIL_OVERLAP: usize = if PR_REVIEW_MARKER.len() > PR_VERIFY_MARKER.len() {
    PR_REVIEW_MARKER.len()
} else {
    PR_VERIFY_MARKER.len()
};

enum PrCommandFileResult {
    Ok { idx: usize, prompts: Vec<String> },
    Skip { idx: usize },
    Fallback { idx: usize },
}

#[inline]
fn contains_pr_command_marker(haystack: &[u8]) -> bool {
    contains_bytes_anchored(haystack, PR_REVIEW_MARKER, 1)
        || contains_bytes_anchored(haystack, PR_VERIFY_MARKER, 1)
}

fn parse_json_is_js_truthy(p: &mut JsonParser<'_>, depth: usize) -> Result<bool, ()> {
    p.skip_ws();
    match p.peek().ok_or(())? {
        b'n' => {
            p.skip_value(depth)?;
            Ok(false)
        }
        b'f' => {
            p.skip_value(depth)?;
            Ok(false)
        }
        b't' => {
            p.skip_value(depth)?;
            Ok(true)
        }
        b'"' => {
            let s = p.parse_string()?;
            Ok(!s.is_empty())
        }
        b'-' | b'0'..=b'9' => {
            let n = p.parse_number_f64()?;
            Ok(n != 0.0 && !n.is_nan())
        }
        b'{' | b'[' => {
            p.skip_value(depth)?;
            Ok(true)
        }
        _ => Err(()),
    }
}

fn parse_pr_system_payload(p: &mut JsonParser<'_>) -> Result<(bool, Option<String>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((false, None));
    }
    p.i += 1;
    let mut is_invocation = false;
    let mut raw_command: Option<String> = None;
    let mut seen_mask: u8 = 0;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((is_invocation, raw_command));
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "phase" => {
                if seen_mask & 1 != 0 {
                    return Err(());
                }
                seen_mask |= 1;
                if p.peek() == Some(b'"') {
                    is_invocation = p.parse_string()? == "invocation";
                } else {
                    p.skip_value(2)?;
                }
            }
            "rawCommand" => {
                if seen_mask & 2 != 0 {
                    return Err(());
                }
                seen_mask |= 2;
                if p.peek() == Some(b'"') {
                    raw_command = Some(p.parse_string()?);
                } else {
                    p.skip_value(2)?;
                }
            }
            _ => {
                p.skip_value(2)?;
            }
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok((is_invocation, raw_command));
            }
            _ => return Err(()),
        }
    }
}

fn parse_pr_user_first_part(p: &mut JsonParser<'_>) -> Result<Option<String>, ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(3)?;
        return Ok(None);
    }
    p.i += 1;
    let mut text: Option<String> = None;
    let mut has_truthy_fn_resp = false;
    let mut seen_mask: u8 = 0;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(None);
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "text" => {
                if seen_mask & 1 != 0 {
                    return Err(());
                }
                seen_mask |= 1;
                if p.peek() == Some(b'"') {
                    text = Some(p.parse_string()?);
                } else {
                    p.skip_value(4)?;
                }
            }
            "functionResponse" => {
                if seen_mask & 2 != 0 {
                    return Err(());
                }
                seen_mask |= 2;
                has_truthy_fn_resp = parse_json_is_js_truthy(p, 4)?;
            }
            _ => {
                p.skip_value(4)?;
            }
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok(if has_truthy_fn_resp { None } else { text });
            }
            _ => return Err(()),
        }
    }
}

fn parse_pr_user_message(p: &mut JsonParser<'_>) -> Result<Option<String>, ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok(None);
    }
    p.i += 1;
    let mut first_text: Option<String> = None;
    let mut seen_parts = false;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(first_text);
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        if key == "parts" {
            if seen_parts {
                return Err(());
            }
            seen_parts = true;
            if p.peek() == Some(b'[') {
                p.i += 1;
                p.skip_ws();
                if p.peek() == Some(b']') {
                    p.i += 1;
                } else {
                    first_text = parse_pr_user_first_part(p)?;
                    loop {
                        p.skip_ws();
                        match p.peek() {
                            Some(b',') => {
                                p.i += 1;
                                p.skip_value(3)?;
                            }
                            Some(b']') => {
                                p.i += 1;
                                break;
                            }
                            _ => return Err(()),
                        }
                    }
                }
            } else if p.peek() == Some(b'{') {
                // JS `parts?.[0]` also reads property `"0"` on a JSON object;
                // escalate to JS fallback rather than silently dropping it.
                return Err(());
            } else {
                p.skip_value(2)?;
            }
        } else {
            p.skip_value(2)?;
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok(first_text);
            }
            _ => return Err(()),
        }
    }
}

/// Extracts the candidate PR command prompt from a single JSONL line if and
/// only if `collectCommandPrNumbers` in TypeScript could accept it.
/// Returns `Ok(None)` when the line cannot match (including syntax-error lines
/// that JS `JSON.parse` ignores) and `Err(())` when the file must fall back
/// to JS streaming.
fn extract_pr_command_prompt(line: &[u8]) -> Result<Option<String>, ()> {
    if !contains_pr_command_marker(line) {
        return Ok(None);
    }
    if std::str::from_utf8(line).is_err() {
        return Err(());
    }
    let mut p = JsonParser::new(line);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        if p.skip_value(0).is_ok() && p.ensure_eof().is_ok() {
            return Ok(None);
        }
        if p.hit_depth_limit {
            return Err(());
        }
        return Ok(None);
    }

    let parse_res: Result<Option<String>, ()> = (|| {
        p.i += 1;
        let mut rec_type: u8 = 0; // 1 = system, 2 = user, 3 = other
        let mut is_slash_command = false;
        let mut sys_invocation = false;
        let mut sys_raw_command: Option<String> = None;
        let mut user_first_text: Option<String> = None;
        let mut seen_mask: u8 = 0;

        p.skip_ws();
        if p.peek() == Some(b'}') {
            p.i += 1;
        } else {
            loop {
                p.skip_ws();
                let key = p.parse_key()?;
                p.expect_byte(b':')?;
                p.skip_ws();
                match key.as_str() {
                    "type" => {
                        if seen_mask & 1 != 0 {
                            return Err(());
                        }
                        seen_mask |= 1;
                        if p.peek() == Some(b'"') {
                            rec_type = match p.parse_string()?.as_str() {
                                "system" => 1,
                                "user" => 2,
                                _ => 3,
                            };
                        } else {
                            p.skip_value(1)?;
                            rec_type = 3;
                        }
                    }
                    "subtype" => {
                        if seen_mask & 2 != 0 {
                            return Err(());
                        }
                        seen_mask |= 2;
                        if p.peek() == Some(b'"') {
                            is_slash_command = p.parse_string()? == "slash_command";
                        } else {
                            p.skip_value(1)?;
                        }
                    }
                    "systemPayload" => {
                        if seen_mask & 4 != 0 {
                            return Err(());
                        }
                        seen_mask |= 4;
                        let (inv, raw_cmd) = parse_pr_system_payload(&mut p)?;
                        sys_invocation = inv;
                        sys_raw_command = raw_cmd;
                    }
                    "message" => {
                        if seen_mask & 8 != 0 {
                            return Err(());
                        }
                        seen_mask |= 8;
                        user_first_text = parse_pr_user_message(&mut p)?;
                    }
                    _ => {
                        p.skip_value(1)?;
                    }
                }
                p.skip_ws();
                match p.peek() {
                    Some(b',') => p.i += 1,
                    Some(b'}') => {
                        p.i += 1;
                        break;
                    }
                    _ => return Err(()),
                }
            }
        }
        p.ensure_eof()?;

        let prompt = if rec_type == 1 && is_slash_command && sys_invocation {
            sys_raw_command
        } else if rec_type == 2 {
            user_first_text
        } else {
            None
        };
        Ok(prompt)
    })();

    match parse_res {
        Ok(Some(prompt)) => {
            if prompt.encode_utf16().count() > PR_COMMAND_MAX_UTF16_LEN {
                return Ok(None);
            }
            let trimmed = prompt.trim_start_matches(|c: char| {
                (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}'
            });
            if trimmed.starts_with("/review") || trimmed.starts_with("/verify-pr") {
                Ok(Some(prompt))
            } else {
                Ok(None)
            }
        }
        Ok(None) => Ok(None),
        Err(()) => {
            if p.hit_depth_limit
                || contains_bytes_anchored(line, b"\\u", 0)
                || has_duplicate_or_valid_tail(line)
            {
                Err(())
            } else {
                Ok(None)
            }
        }
    }
}

fn boundary_has_pr_marker(prefix: &[u8], seg: &[u8]) -> bool {
    if prefix.is_empty() || seg.is_empty() {
        return false;
    }
    let mut boundary = [0u8; PR_CMD_TAIL_OVERLAP * 2];
    let p_start = prefix.len().saturating_sub(PR_CMD_TAIL_OVERLAP);
    let p_len = prefix.len() - p_start;
    let c_len = seg.len().min(PR_CMD_TAIL_OVERLAP);
    boundary[..p_len].copy_from_slice(&prefix[p_start..]);
    boundary[p_len..p_len + c_len].copy_from_slice(&seg[..c_len]);
    contains_pr_command_marker(&boundary[..p_len + c_len])
}

fn scan_one_pr_command_file(
    idx: usize,
    path_str: &str,
    stop: &AtomicBool,
    read_buf: &mut [u8],
    line_buf: &mut Vec<u8>,
) -> PrCommandFileResult {
    if stop.load(Ordering::Relaxed) {
        return PrCommandFileResult::Skip { idx };
    }
    let mut file = match open_regular_nofollow(Path::new(path_str)) {
        SafeOpen::Opened(f, _) => f,
        SafeOpen::Skip => return PrCommandFileResult::Skip { idx },
        SafeOpen::Fallback => return PrCommandFileResult::Fallback { idx },
    };

    let mut prompts: Vec<String> = Vec::new();
    line_buf.clear();
    let mut line_has_marker = false;
    let mut discarding_long_line = false;
    let mut overlap_tail: Vec<u8> = Vec::with_capacity(PR_CMD_TAIL_OVERLAP * 2);

    loop {
        if stop.load(Ordering::Relaxed) {
            return PrCommandFileResult::Skip { idx };
        }
        let n = match file.read(read_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return PrCommandFileResult::Fallback { idx },
        };
        let chunk = &read_buf[..n];
        // Fast skip: if neither this 64 KiB chunk nor the 10-byte boundary
        // spanning from the pending line prefix contains `/review` or
        // `/verify-pr` (and `line_has_marker` is false), no line ending
        // inside `chunk` can match — jump directly past its last `\n` in O(1)
        // with respect to `line_buf.len()`.
        let prefix_src: &[u8] = if discarding_long_line {
            &overlap_tail
        } else {
            line_buf.as_slice()
        };
        let chunk_may_match =
            contains_pr_command_marker(chunk) || boundary_has_pr_marker(prefix_src, chunk);
        if !chunk_may_match && (discarding_long_line || !line_has_marker) {
            if let Some(last_nl) = chunk.iter().rposition(|&b| b == b'\n') {
                discarding_long_line = false;
                overlap_tail.clear();
                line_buf.clear();
                line_has_marker = false;
                // `rem.len() <= PR_CMD_READ_BUF_SIZE (64 KiB) < MAX_PR_CMD_LINE_BYTES (4 MiB)`.
                line_buf.extend_from_slice(&chunk[last_nl + 1..]);
                continue;
            }
        }
        let mut start = 0usize;

        while start < n {
            if let Some(rel) = chunk[start..].iter().position(|&b| b == b'\n') {
                let seg = &chunk[start..start + rel];
                if discarding_long_line {
                    if !seg.is_empty()
                        && chunk_may_match
                        && (boundary_has_pr_marker(&overlap_tail, seg)
                            || contains_pr_command_marker(seg))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    discarding_long_line = false;
                    overlap_tail.clear();
                } else if line_buf.is_empty() {
                    if chunk_may_match {
                        match extract_pr_command_prompt(seg) {
                            Ok(Some(prompt)) => prompts.push(prompt),
                            Ok(None) => {}
                            Err(()) => return PrCommandFileResult::Fallback { idx },
                        }
                    }
                } else {
                    let matched = line_has_marker
                        || (chunk_may_match
                            && (contains_pr_command_marker(seg)
                                || boundary_has_pr_marker(line_buf, seg)));
                    if line_buf.len() + seg.len() > MAX_PR_CMD_LINE_BYTES {
                        if matched {
                            return PrCommandFileResult::Fallback { idx };
                        }
                        line_buf.clear();
                        line_has_marker = false;
                    } else {
                        if matched {
                            line_buf.extend_from_slice(seg);
                            match extract_pr_command_prompt(line_buf) {
                                Ok(Some(prompt)) => prompts.push(prompt),
                                Ok(None) => {}
                                Err(()) => return PrCommandFileResult::Fallback { idx },
                            }
                        }
                        line_buf.clear();
                        line_has_marker = false;
                    }
                }
                start += rel + 1;
            } else {
                let seg = &chunk[start..];
                if discarding_long_line {
                    if chunk_may_match
                        && (boundary_has_pr_marker(&overlap_tail, seg)
                            || contains_pr_command_marker(seg))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    if seg.len() >= PR_CMD_TAIL_OVERLAP {
                        overlap_tail.clear();
                        overlap_tail
                            .extend_from_slice(&seg[seg.len() - PR_CMD_TAIL_OVERLAP..]);
                    } else {
                        overlap_tail.extend_from_slice(seg);
                        if overlap_tail.len() > PR_CMD_TAIL_OVERLAP {
                            let drop_n = overlap_tail.len() - PR_CMD_TAIL_OVERLAP;
                            overlap_tail.drain(..drop_n);
                        }
                    }
                } else if line_buf.len() + seg.len() > MAX_PR_CMD_LINE_BYTES {
                    if line_has_marker
                        || (chunk_may_match
                            && (contains_pr_command_marker(seg)
                                || boundary_has_pr_marker(line_buf, seg)))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    overlap_tail.clear();
                    if seg.len() >= PR_CMD_TAIL_OVERLAP {
                        overlap_tail
                            .extend_from_slice(&seg[seg.len() - PR_CMD_TAIL_OVERLAP..]);
                    } else {
                        let need = PR_CMD_TAIL_OVERLAP - seg.len();
                        let take_start = line_buf.len().saturating_sub(need);
                        overlap_tail.extend_from_slice(&line_buf[take_start..]);
                        overlap_tail.extend_from_slice(seg);
                    }
                    line_buf.clear();
                    line_has_marker = false;
                    discarding_long_line = true;
                } else {
                    if !line_has_marker
                        && chunk_may_match
                        && (contains_pr_command_marker(seg)
                            || boundary_has_pr_marker(line_buf, seg))
                    {
                        line_has_marker = true;
                    }
                    line_buf.extend_from_slice(seg);
                }
                break;
            }
        }
    }

    if !discarding_long_line && !line_buf.is_empty() && line_has_marker {
        match extract_pr_command_prompt(line_buf) {
            Ok(Some(prompt)) => prompts.push(prompt),
            Ok(None) => {}
            Err(()) => return PrCommandFileResult::Fallback { idx },
        }
    }
    PrCommandFileResult::Ok { idx, prompts }
}

fn write_pr_command_file_result<W: Write>(
    w: &mut W,
    res: &PrCommandFileResult,
) -> io::Result<()> {
    match res {
        PrCommandFileResult::Skip { idx } => {
            writeln!(w, "{{\"type\":\"file\",\"idx\":{},\"status\":\"skip\"}}", idx)
        }
        PrCommandFileResult::Fallback { idx } => {
            writeln!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"fallback\"}}",
                idx
            )
        }
        PrCommandFileResult::Ok { idx, prompts } => {
            write!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"ok\",\"prompts\":[",
                idx
            )?;
            for (i, prompt) in prompts.iter().enumerate() {
                if i > 0 {
                    w.write_all(b",")?;
                }
                write_json_str(w, prompt)?;
            }
            w.write_all(b"]}\n")
        }
    }
}

fn emit_pr_command_file_result<W: Write>(
    w: &mut W,
    res: &PrCommandFileResult,
) -> io::Result<()> {
    write_pr_command_file_result(w, res)?;
    w.flush()
}

fn cmd_scan_pr_commands(threads: usize, files_stdin: bool) -> io::Result<()> {
    if !files_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "scan-pr-commands requires --files-stdin",
        ));
    }
    let mut stdin_raw = String::new();
    io::stdin().read_to_string(&mut stdin_raw)?;
    let files: Vec<String> = stdin_raw
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, io::stdout()));
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    if !files.is_empty() {
        let next_idx = AtomicUsize::new(0);
        let stop = AtomicBool::new(false);
        let write_err: Mutex<Option<io::Error>> = Mutex::new(None);
        let worker_count = threads.clamp(1, 32).min(files.len());
        let files_ref = &files;
        let next_ref = &next_idx;
        let stop_ref = &stop;
        let out_ref = &out;
        let err_ref = &write_err;

        thread::scope(|scope| {
            for _ in 0..worker_count {
                scope.spawn(move || {
                    let mut read_buf = vec![0u8; PR_CMD_READ_BUF_SIZE];
                    let mut line_buf: Vec<u8> = Vec::with_capacity(8 * 1024);
                    loop {
                        if stop_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= files_ref.len() {
                            break;
                        }
                        let res = scan_one_pr_command_file(
                            idx,
                            &files_ref[idx],
                            stop_ref,
                            &mut read_buf,
                            &mut line_buf,
                        );
                        if stop_ref.load(Ordering::Relaxed) {
                            break;
                        }
                        let mut guard = out_ref.lock().unwrap();
                        if let Err(e) = emit_pr_command_file_result(&mut *guard, &res) {
                            stop_ref.store(true, Ordering::Relaxed);
                            let mut eg = err_ref.lock().unwrap();
                            if eg.is_none() {
                                *eg = Some(e);
                            }
                            break;
                        }
                    }
                });
            }
        });

        if let Some(e) = write_err.into_inner().unwrap() {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let mut guard = out.lock().unwrap();
    if let Err(e) = guard
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}

// ============================================================================
// scan-prompt-time: fast dual-track last-user-prompt-time & prefix SHA-256
// ============================================================================

const DEFAULT_MAX_INDEX_BYTES: usize = 512 * 1024 * 1024;
const PROMPT_TIME_READ_BUF_SIZE: usize = 64 * 1024;
#[cfg(unix)]
const PROMPT_TIME_SHA_READ_BUF_SIZE: usize = 256 * 1024;
#[cfg(unix)]
const PROMPT_TIME_SINGLE_FILE_MT_MIN_BYTES: u64 = 4 * 1024 * 1024;
// Exact byte constants matching packages/core/src/services/session-prompt-time-scanner.ts:
// INDEX_ENTRY_BASE_BYTES (256) + INDEX_CONTAINER_BASE_BYTES * 2 (128) = 384.
// Kept in lockstep by the cross-language estimatedBytes assertion in
// session-prompt-time-scanner.test.ts (compareDualTrack).
const PROMPT_TIME_BASE_ESTIMATE_OVERHEAD: usize = 256 + 64 * 2;
// INDEX_ENTRY_BASE_BYTES (256) + INDEX_HINT_BASE_BYTES * 2 (128) + INDEX_MAP_ENTRY_BYTES (48) = 432.
const PROMPT_TIME_NODE_ESTIMATE_OVERHEAD: usize = 256 + 64 * 2 + 48;
const PROMPT_UUID_BLOOM_MIN_BYTES: usize = 256;
const PROMPT_UUID_BLOOM_MAX_BYTES: usize = 131_072;
const PROMPT_UUID_BLOOM_DEFAULT_HASHES: usize = 7;
const PROMPT_UUID_BLOOM_MAX_ITEMS: usize = 120_000;
// 9999-12-31T23:59:59.999Z in Unix milliseconds.
const MAX_4DIGIT_UTC_YEAR_MS: i64 = 253_402_300_799_999;

const PROMPT_FLAG_CONVERSATION: u8 = 1 << 0;
const PROMPT_FLAG_METADATA_REANCHOR: u8 = 1 << 1;
const PROMPT_FLAG_MANAGED_HEADER: u8 = 1 << 2;
const PROMPT_FLAG_SESSION_MISMATCH: u8 = 1 << 3;

struct PromptTimeScanRequest {
    key: String,
    path: String,
    expected_session_id: String,
    expected_size: u64,
    expected_dev: Option<u64>,
    expected_ino: Option<u64>,
}

struct PromptFirstOwner {
    session_id: String,
    cwd: Option<String>,
}

struct PromptLeanRecord {
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    flags: u8,
    last_user_prompt_at: Option<Box<str>>,
    node_estimate_bytes: usize,
}

struct PromptScanNode {
    parent_uuid: Option<Box<str>>,
    conversation: bool,
    metadata_reanchor: bool,
    last_user_prompt_at: Option<Box<str>>,
}

struct PromptUuidBloomEncoded {
    bits: String,
    hashes: usize,
    count: usize,
}

enum ParsedPromptLine {
    Blank,
    Skip,
    Record(PromptLeanRecord, Option<PromptFirstOwner>),
    Fallback,
}

enum PromptTimeScanError {
    Usage(String),
    Io(io::Error),
}

enum FilePromptTimeOutcome {
    Ok {
        last_user_prompt_at: Option<String>,
        leaf_uuid: String,
        anchor_leaf_uuid: Option<String>,
        first_owner: PromptFirstOwner,
        prefix_sha256: String,
        prefix_uuid_bloom: Option<PromptUuidBloomEncoded>,
        estimated_bytes: usize,
    },
    Managed {
        leaf_uuid: String,
        first_owner: PromptFirstOwner,
        estimated_bytes: usize,
    },
    Empty {
        estimated_bytes: usize,
    },
    SessionMismatch {
        estimated_bytes: usize,
    },
    LineTooLarge {
        measured_bytes: usize,
        estimated_bytes: usize,
    },
    IndexTooLarge {
        measured_bytes: usize,
    },
    Changed,
    Fallback,
    Deferred,
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push('=');
    }
    out
}

#[inline]
fn hash_uuid_32(uuid: &str, seed: u32) -> u32 {
    let mut h = seed;
    for unit in uuid.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h
}

fn select_prompt_bloom_byte_length(expected_items: usize) -> Option<usize> {
    if expected_items > PROMPT_UUID_BLOOM_MAX_ITEMS {
        return None;
    }
    // Exact integer equivalent of Math.ceil(expected_items * 1.25).
    let target_bytes = (expected_items.saturating_mul(5).saturating_add(3)) / 4;
    let mut bytes = PROMPT_UUID_BLOOM_MIN_BYTES;
    while bytes < target_bytes && bytes < PROMPT_UUID_BLOOM_MAX_BYTES {
        bytes <<= 1;
    }
    Some(bytes)
}

fn build_prompt_uuid_bloom<'a>(
    uuids: impl Iterator<Item = &'a str>,
    expected_items: usize,
) -> Option<PromptUuidBloomEncoded> {
    let byte_len = select_prompt_bloom_byte_length(expected_items)?;
    let mut buf = vec![0u8; byte_len];
    let mask = ((byte_len << 3) - 1) as u32;
    let mut count = 0usize;
    for uuid in uuids {
        let h1 = hash_uuid_32(uuid, 0x811c_9dc5);
        let h2 = hash_uuid_32(uuid, 0x9e37_79b1) | 1;
        for i in 0..(PROMPT_UUID_BLOOM_DEFAULT_HASHES as u32) {
            let bit = (h1.wrapping_add(i.wrapping_mul(h2)) & mask) as usize;
            buf[bit >> 3] |= 1u8 << (bit & 7);
        }
        count += 1;
    }
    if count > byte_len {
        return None;
    }
    Some(PromptUuidBloomEncoded {
        bits: base64_encode(&buf),
        hashes: PROMPT_UUID_BLOOM_DEFAULT_HASHES,
        count,
    })
}

fn format_utc_iso8601_ms(ms: i64) -> String {
    let total_secs = ms / 1_000;
    let millis = (ms % 1_000) as u32;
    let days = total_secs / 86_400;
    let rem_secs = (total_secs % 86_400) as u32;
    let hour = rem_secs / 3_600;
    let minute = (rem_secs % 3_600) / 60;
    let second = rem_secs % 60;
    // Howard Hinnant civil_from_days (days since 1970-01-01, valid for ms >= 0).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

enum PromptTimestampResult {
    Valid(Box<str>),
    Fallback,
}

fn canonicalize_prompt_timestamp(ts_str: &str) -> PromptTimestampResult {
    let Some(ms) = parse_strict_iso8601_ms(ts_str) else {
        return PromptTimestampResult::Fallback;
    };
    if !(0..=MAX_4DIGIT_UTC_YEAR_MS).contains(&ms) {
        return PromptTimestampResult::Fallback;
    }
    let b = ts_str.as_bytes();
    if b.len() == 24 && b[19] == b'.' && b[23] == b'Z' {
        return PromptTimestampResult::Valid(ts_str.into());
    }
    PromptTimestampResult::Valid(format_utc_iso8601_ms(ms).into_boxed_str())
}

fn parse_prompt_time_request_line(line: &[u8]) -> Result<PromptTimeScanRequest, String> {
    let mut members = Vec::with_capacity(8);
    let mut stack = Vec::with_capacity(8);
    if p_parse_object_members_with_stack(line, &mut members, &mut stack).is_none() {
        return Err("invalid request JSON object".to_string());
    }
    let mut key: Option<String> = None;
    let mut path: Option<String> = None;
    let mut expected_session_id: Option<String> = None;
    let mut expected_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;

    for (k, v) in &members {
        match *k {
            b"key" => key = Some(a_decode_json_str(v).ok_or("invalid key")?),
            b"path" => path = Some(a_decode_json_str(v).ok_or("invalid path")?),
            b"expectedSessionId" => {
                expected_session_id =
                    Some(a_decode_json_str(v).ok_or("invalid expectedSessionId")?);
            }
            b"expectedSize" => {
                expected_size = Some(a_parse_u64_val(v).ok_or("invalid expectedSize")?);
            }
            b"expectedDev" => {
                if *v != b"null" {
                    expected_dev = Some(a_parse_u64_val(v).ok_or("invalid expectedDev")?);
                }
            }
            b"expectedIno" => {
                if *v != b"null" {
                    expected_ino = Some(a_parse_u64_val(v).ok_or("invalid expectedIno")?);
                }
            }
            _ => {}
        }
    }

    Ok(PromptTimeScanRequest {
        key: key.ok_or("missing key")?,
        path: path.ok_or("missing path")?,
        expected_session_id: expected_session_id.ok_or("missing expectedSessionId")?,
        expected_size: expected_size.ok_or("missing expectedSize")?,
        expected_dev,
        expected_ino,
    })
}

// The prompt-time member walk has no precomputed escape flag, so derive it here
// and reuse the shared decoder (same semantics as the pre-refactor cow helper).
#[inline]
fn prompt_decode_json_str_cow(raw: &[u8]) -> Option<BorrowedOrOwnedStr<'_>> {
    a_decode_json_str_cow_known(raw, raw.contains(&b'\\'))
}

fn parse_prompt_time_physical_line(
    trimmed_cr: &[u8],
    expected_session_id: &str,
    capture_first_owner: bool,
    stack: &mut Vec<bool>,
) -> ParsedPromptLine {
    let Ok(line_str) = std::str::from_utf8(trimmed_cr) else {
        return ParsedPromptLine::Fallback;
    };
    let ascii_trimmed = trim_ascii(trimmed_cr);
    if ascii_trimmed.is_empty() {
        return ParsedPromptLine::Blank;
    }
    if !(ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}') {
        if line_str.trim_matches(is_js_whitespace).is_empty() {
            return ParsedPromptLine::Blank;
        }
        return ParsedPromptLine::Fallback;
    }

    let mut local_members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
    if p_parse_object_members_with_stack(trimmed_cr, &mut local_members, stack).is_none() {
        return ParsedPromptLine::Fallback;
    }

    let mut uuid_raw: Option<&[u8]> = None;
    let mut parent_raw: Option<&[u8]> = None;
    let mut sid_raw: Option<&[u8]> = None;
    let mut type_raw: Option<&[u8]> = None;
    let mut subtype_raw: Option<&[u8]> = None;
    let mut cwd_raw: Option<&[u8]> = None;
    let mut ts_raw: Option<&[u8]> = None;
    let mut has_forked_from = false;
    let mut has_agent_id = false;
    let mut is_sidechain_true = false;
    let mut provenance_raw: Option<&[u8]> = None;

    for &(k, v) in &local_members {
        match k {
            b"uuid" => uuid_raw = Some(v),
            b"parentUuid" => parent_raw = Some(v),
            b"sessionId" => sid_raw = Some(v),
            b"type" => type_raw = Some(v),
            b"subtype" => subtype_raw = Some(v),
            b"cwd" if capture_first_owner => cwd_raw = Some(v),
            b"timestamp" => ts_raw = Some(v),
            b"forkedFrom" => has_forked_from = true,
            b"agentId" => has_agent_id = true,
            b"isSidechain" => is_sidechain_true = v == b"true",
            b"provenance" => provenance_raw = Some(v),
            _ => {}
        }
    }

    // Required identity fields matching parsePromptScanEnvelope:
    // non-string or empty string => skip line (valid JSON, non-envelope);
    // string decode error (lone surrogate) => fail-closed Fallback to JS.
    let Some(uuid_v) = uuid_raw else {
        return ParsedPromptLine::Skip;
    };
    if uuid_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(uuid_cow) = prompt_decode_json_str_cow(uuid_v) else {
        return ParsedPromptLine::Fallback;
    };
    let uuid_str = uuid_cow.as_str();
    if uuid_str.is_empty() {
        return ParsedPromptLine::Skip;
    }

    let Some(parent_v) = parent_raw else {
        return ParsedPromptLine::Skip;
    };
    let (parent_uuid, parent_u16): (Option<Box<str>>, usize) = if parent_v == b"null" {
        (None, 0)
    } else if parent_v.first() == Some(&b'"') {
        let Some(p_cow) = prompt_decode_json_str_cow(parent_v) else {
            return ParsedPromptLine::Fallback;
        };
        let p_str = p_cow.as_str();
        if p_str.is_empty() {
            return ParsedPromptLine::Fallback;
        }
        let u16_len = a_utf16_len(p_str);
        (Some(p_str.into()), u16_len)
    } else {
        return ParsedPromptLine::Skip;
    };

    let Some(sid_v) = sid_raw else {
        return ParsedPromptLine::Skip;
    };
    if sid_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(sid_cow) = prompt_decode_json_str_cow(sid_v) else {
        return ParsedPromptLine::Fallback;
    };
    let sid_str = sid_cow.as_str();
    if sid_str.is_empty() {
        return ParsedPromptLine::Skip;
    }

    let Some(type_v) = type_raw else {
        return ParsedPromptLine::Skip;
    };
    if type_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(type_cow) = prompt_decode_json_str_cow(type_v) else {
        return ParsedPromptLine::Fallback;
    };
    let type_str = type_cow.as_str();
    let is_user = type_str == "user";
    let is_system = type_str == "system";
    if !is_user && !is_system && type_str != "assistant" && type_str != "tool_result" {
        return ParsedPromptLine::Skip;
    }

    // Optional subtype: non-string becomes None (matching parsePromptScanEnvelope).
    let subtype_cow: Option<BorrowedOrOwnedStr<'_>> = match subtype_raw {
        Some(v) if v.first() == Some(&b'"') => match prompt_decode_json_str_cow(v) {
            Some(c) => Some(c),
            None => return ParsedPromptLine::Fallback,
        },
        _ => None,
    };
    let subtype_str = subtype_cow.as_ref().map(|c| c.as_str());

    let mut flags: u8 = 0;
    if sid_str != expected_session_id {
        flags |= PROMPT_FLAG_SESSION_MISMATCH;
    }
    if subtype_str == Some("managed_session_header_v1") {
        flags |= PROMPT_FLAG_MANAGED_HEADER;
    }
    let is_non_conversation_system = is_system
        && matches!(
            subtype_str,
            Some(
                "session_artifact_event"
                    | "session_artifact_snapshot"
                    | "session_sources_snapshot"
                    | "generated_ui_state"
                    | "managed_session_header_v1"
                    | "managed_session_event_v1"
                    | "managed_session_commit_v1"
                    | "managed_session_snapshot_base_v1"
            )
        );
    if !is_non_conversation_system {
        flags |= PROMPT_FLAG_CONVERSATION;
    }
    if is_system && matches!(subtype_str, Some("custom_title" | "session_source")) {
        flags |= PROMPT_FLAG_METADATA_REANCHOR;
    }

    // User prompt timestamp (matching userPromptTimestamp in last-user-prompt-time.ts).
    let mut last_user_prompt_at: Option<Box<str>> = None;
    let mut prompt_ts_u16: usize = 0;
    if is_user && !has_forked_from && !has_agent_id && !is_sidechain_true {
        let subtype_allowed = matches!(
            subtype_str,
            None | Some("mid_turn_user_message" | "realtime_message" | "agent_mention")
        );
        let provenance_allowed = match provenance_raw {
            None => true,
            Some(v) if v.first() == Some(&b'"') => match prompt_decode_json_str_cow(v) {
                Some(c) => c.as_str() == "real_user",
                None => return ParsedPromptLine::Fallback,
            },
            Some(_) => false,
        };
        if subtype_allowed && provenance_allowed {
            if let Some(ts_v) = ts_raw {
                if ts_v.first() == Some(&b'"') {
                    let Some(ts_cow) = prompt_decode_json_str_cow(ts_v) else {
                        return ParsedPromptLine::Fallback;
                    };
                    match canonicalize_prompt_timestamp(ts_cow.as_str()) {
                        PromptTimestampResult::Valid(iso) => {
                            prompt_ts_u16 = iso.len(); // canonical ISO-8601 is pure ASCII
                            last_user_prompt_at = Some(iso);
                        }
                        PromptTimestampResult::Fallback => {
                            return ParsedPromptLine::Fallback;
                        }
                    }
                }
            }
        }
    }

    let first_owner = if capture_first_owner {
        let cwd = match cwd_raw {
            Some(v) if v.first() == Some(&b'"') => match a_decode_json_str(v) {
                Some(s) => Some(s),
                None => return ParsedPromptLine::Fallback,
            },
            _ => None,
        };
        Some(PromptFirstOwner {
            session_id: sid_str.to_string(),
            cwd,
        })
    } else {
        None
    };

    let uuid_u16 = a_utf16_len(uuid_str);
    let node_estimate_bytes = PROMPT_TIME_NODE_ESTIMATE_OVERHEAD
        .saturating_add(uuid_u16.saturating_mul(4))
        .saturating_add(parent_u16.saturating_mul(2))
        .saturating_add(prompt_ts_u16.saturating_mul(2));

    ParsedPromptLine::Record(
        PromptLeanRecord {
            uuid: uuid_str.into(),
            parent_uuid,
            flags,
            last_user_prompt_at,
            node_estimate_bytes,
        },
        first_owner,
    )
}

fn prompt_time_base_estimate_bytes(path: &str) -> usize {
    PROMPT_TIME_BASE_ESTIMATE_OVERHEAD.saturating_add(a_utf16_len(path).saturating_mul(2))
}

fn finalize_prompt_time_from_state(
    nodes: HashMap<Box<str>, PromptScanNode>,
    leaf_uuid: Option<String>,
    first_owner: Option<PromptFirstOwner>,
    has_managed_header: bool,
    session_id_mismatch: bool,
    sha256_hex: Option<String>,
    estimated_bytes: usize,
) -> FilePromptTimeOutcome {
    if session_id_mismatch {
        return FilePromptTimeOutcome::SessionMismatch { estimated_bytes };
    }
    let (Some(leaf_uuid), Some(first_owner)) = (leaf_uuid, first_owner) else {
        return FilePromptTimeOutcome::Empty { estimated_bytes };
    };
    if has_managed_header {
        return FilePromptTimeOutcome::Managed {
            leaf_uuid,
            first_owner,
            estimated_bytes,
        };
    }
    let Some(prefix_sha256) = sha256_hex else {
        return FilePromptTimeOutcome::Fallback;
    };

    // Walk active chain from leafUuid to find newest user prompt timestamp.
    let mut last_user_prompt_at: Option<String> = None;
    {
        let mut visited: HashSet<&str> = HashSet::new();
        let mut current: Option<&str> = Some(leaf_uuid.as_str());
        while let Some(curr) = current {
            if !visited.insert(curr) {
                break;
            }
            let Some(node) = nodes.get(curr) else {
                break;
            };
            if !node.conversation {
                break;
            }
            if let Some(ref ts) = node.last_user_prompt_at {
                last_user_prompt_at = Some(ts.to_string());
                break;
            }
            current = node.parent_uuid.as_deref();
        }
    }

    // Resolve sidecar leaf across trailing custom_title / session_source re-anchors.
    let (resolved_leaf, anchor_leaf) = {
        let mut base_leaf = leaf_uuid.as_str();
        let mut seen: HashSet<&str> = HashSet::new();
        while seen.insert(base_leaf) {
            let Some(node) = nodes.get(base_leaf) else {
                break;
            };
            if !node.metadata_reanchor {
                break;
            }
            let Some(parent) = node.parent_uuid.as_deref() else {
                break;
            };
            let Some(parent_node) = nodes.get(parent) else {
                break;
            };
            if !parent_node.conversation {
                break;
            }
            base_leaf = parent;
        }
        if base_leaf != leaf_uuid.as_str() {
            (base_leaf.to_string(), Some(leaf_uuid))
        } else {
            (leaf_uuid, None)
        }
    };

    let prefix_uuid_bloom =
        build_prompt_uuid_bloom(nodes.keys().map(|k| k.as_ref()), nodes.len());

    FilePromptTimeOutcome::Ok {
        last_user_prompt_at,
        leaf_uuid: resolved_leaf,
        anchor_leaf_uuid: anchor_leaf,
        first_owner,
        prefix_sha256,
        prefix_uuid_bloom,
        estimated_bytes,
    }
}

fn scan_prompt_time_range_sequential(
    file: &mut File,
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    stop: &AtomicBool,
    mut worker_guard: Option<&mut BatchWorkerGuard<'_>>,
) -> FilePromptTimeOutcome {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return FilePromptTimeOutcome::Fallback;
    }
    let mut buf = vec![0u8; PROMPT_TIME_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut nodes: HashMap<Box<str>, PromptScanNode> = HashMap::new();
    let mut leaf_uuid: Option<String> = None;
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut has_managed_header = false;
    let mut session_id_mismatch = false;
    let mut estimated_bytes = prompt_time_base_estimate_bytes(&req.path);
    let mut hasher = Sha256::new();
    let mut remaining = req.expected_size;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while remaining > 0 {
        if stop.load(Ordering::Relaxed) {
            return FilePromptTimeOutcome::Fallback;
        }
        let to_read = (remaining as usize).min(PROMPT_TIME_READ_BUF_SIZE);
        let n = match file.read(&mut buf[..to_read]) {
            Ok(0) => return FilePromptTimeOutcome::Changed,
            Ok(n) => n,
            Err(_) => return FilePromptTimeOutcome::Fallback,
        };
        remaining -= n as u64;
        let chunk = &buf[..n];
        hasher.update(chunk);

        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = chunk[line_start..].iter().position(|&b| b == b'\n') else {
                break;
            };
            let line_end = line_start + rel_nl;
            let current = &chunk[line_start..line_end];
            let total_line_len = pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes: total_line_len,
                    estimated_bytes,
                };
            }
            let raw_line: &[u8] = if !pending.is_empty() {
                pending.extend_from_slice(current);
                &pending
            } else {
                current
            };
            let trimmed_cr = if raw_line.last() == Some(&b'\r') {
                &raw_line[..raw_line.len() - 1]
            } else {
                raw_line
            };
            match parse_prompt_time_physical_line(
                trimmed_cr,
                &req.expected_session_id,
                first_owner.is_none(),
                &mut stack,
            ) {
                ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
                ParsedPromptLine::Fallback => return FilePromptTimeOutcome::Fallback,
                ParsedPromptLine::Record(rec, fo) => {
                    if first_owner.is_none() {
                        first_owner = fo;
                    }
                    if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                        session_id_mismatch = true;
                    }
                    if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                        has_managed_header = true;
                    }
                    let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
                    if conversation {
                        leaf_uuid = Some(rec.uuid.to_string());
                    }
                    if !nodes.contains_key(&rec.uuid) {
                        let delta = rec.node_estimate_bytes;
                        estimated_bytes = estimated_bytes.saturating_add(delta);
                        if estimated_bytes > max_index_bytes {
                            return FilePromptTimeOutcome::IndexTooLarge {
                                measured_bytes: estimated_bytes,
                            };
                        }
                        if let Some(ref mut guard) = worker_guard {
                            if !guard.try_reserve(delta, max_index_bytes) {
                                return FilePromptTimeOutcome::Deferred;
                            }
                        }
                        nodes.insert(
                            rec.uuid,
                            PromptScanNode {
                                parent_uuid: rec.parent_uuid,
                                conversation,
                                metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                                last_user_prompt_at: rec.last_user_prompt_at,
                            },
                        );
                    } else if estimated_bytes > max_index_bytes {
                        return FilePromptTimeOutcome::IndexTooLarge {
                            measured_bytes: estimated_bytes,
                        };
                    }
                }
            }
            pending.clear();
            line_start = line_end + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = pending.len() + tail.len();
            if next_pending > max_line_bytes {
                return FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes: next_pending,
                    estimated_bytes,
                };
            }
            pending.extend_from_slice(tail);
        }
    }

    if !pending.is_empty() {
        let trimmed_cr = if pending.last() == Some(&b'\r') {
            &pending[..pending.len() - 1]
        } else {
            &pending
        };
        match parse_prompt_time_physical_line(
            trimmed_cr,
            &req.expected_session_id,
            first_owner.is_none(),
            &mut stack,
        ) {
            ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
            ParsedPromptLine::Fallback => return FilePromptTimeOutcome::Fallback,
            ParsedPromptLine::Record(rec, fo) => {
                if first_owner.is_none() {
                    first_owner = fo;
                }
                if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                    session_id_mismatch = true;
                }
                if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                    has_managed_header = true;
                }
                let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
                if conversation {
                    leaf_uuid = Some(rec.uuid.to_string());
                }
                if !nodes.contains_key(&rec.uuid) {
                    let delta = rec.node_estimate_bytes;
                    estimated_bytes = estimated_bytes.saturating_add(delta);
                    if estimated_bytes > max_index_bytes {
                        return FilePromptTimeOutcome::IndexTooLarge {
                            measured_bytes: estimated_bytes,
                        };
                    }
                    if let Some(ref mut guard) = worker_guard {
                        if !guard.try_reserve(delta, max_index_bytes) {
                            return FilePromptTimeOutcome::Deferred;
                        }
                    }
                    nodes.insert(
                        rec.uuid,
                        PromptScanNode {
                            parent_uuid: rec.parent_uuid,
                            conversation,
                            metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                            last_user_prompt_at: rec.last_user_prompt_at,
                        },
                    );
                } else if estimated_bytes > max_index_bytes {
                    return FilePromptTimeOutcome::IndexTooLarge {
                        measured_bytes: estimated_bytes,
                    };
                }
            }
        }
    }

    let sha256_hex = if has_managed_header || session_id_mismatch || leaf_uuid.is_none() {
        None
    } else {
        Some(hex_encode(&hasher.finalize()))
    };
    finalize_prompt_time_from_state(
        nodes,
        leaf_uuid,
        first_owner,
        has_managed_header,
        session_id_mismatch,
        sha256_hex,
        estimated_bytes,
    )
}

#[cfg(unix)]
enum PromptPartitionStop {
    None,
    LineTooLarge(usize),
    Changed,
    Fallback,
}

#[cfg(unix)]
struct PromptPartitionResult {
    records: Vec<PromptLeanRecord>,
    first_owner: Option<PromptFirstOwner>,
    stop: PromptPartitionStop,
    truncated: bool,
}

#[cfg(unix)]
fn scan_prompt_time_partition_unix(
    file: &File,
    part_start: u64,
    part_end: u64,
    expected_session_id: &str,
    max_line_bytes: usize,
    max_index_bytes: usize,
    shared_estimated: &AtomicUsize,
    stop: &AtomicBool,
) -> PromptPartitionResult {
    let mut buf = vec![0u8; PROMPT_TIME_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut records: Vec<PromptLeanRecord> = Vec::new();
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut pos = part_start;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while pos < part_end {
        if stop.load(Ordering::Relaxed) {
            return PromptPartitionResult {
                records,
                first_owner,
                stop: PromptPartitionStop::Fallback,
                truncated: false,
            };
        }
        if shared_estimated.load(Ordering::Relaxed) > max_index_bytes {
            return PromptPartitionResult {
                records,
                first_owner,
                stop: PromptPartitionStop::None,
                truncated: true,
            };
        }
        // Align reads to the global 64 KiB grid so cross-chunk max_line_bytes
        // measurements match sequential forEachLineInSnapshot byte-for-byte.
        let chunk_rem = PROMPT_TIME_READ_BUF_SIZE - (pos as usize % PROMPT_TIME_READ_BUF_SIZE);
        let to_read = ((part_end - pos) as usize).min(chunk_rem);
        let n = match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Changed,
                    truncated: false,
                };
            }
            Ok(n) => n,
            Err(_) => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Fallback,
                    truncated: false,
                };
            }
        };
        pos += n as u64;
        let chunk = &buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = chunk[line_start..].iter().position(|&b| b == b'\n') else {
                break;
            };
            let line_end = line_start + rel_nl;
            let current = &chunk[line_start..line_end];
            let total_line_len = pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::LineTooLarge(total_line_len),
                    truncated: false,
                };
            }
            let raw_line: &[u8] = if !pending.is_empty() {
                pending.extend_from_slice(current);
                &pending
            } else {
                current
            };
            let trimmed_cr = if raw_line.last() == Some(&b'\r') {
                &raw_line[..raw_line.len() - 1]
            } else {
                raw_line
            };
            match parse_prompt_time_physical_line(
                trimmed_cr,
                expected_session_id,
                first_owner.is_none(),
                &mut stack,
            ) {
                ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
                ParsedPromptLine::Fallback => {
                    return PromptPartitionResult {
                        records,
                        first_owner,
                        stop: PromptPartitionStop::Fallback,
                        truncated: false,
                    };
                }
                ParsedPromptLine::Record(rec, fo) => {
                    if first_owner.is_none() {
                        first_owner = fo;
                    }
                    let delta = rec.node_estimate_bytes;
                    let prev_shared = shared_estimated.fetch_add(delta, Ordering::Relaxed);
                    records.push(rec);
                    if prev_shared.saturating_add(delta) > max_index_bytes {
                        return PromptPartitionResult {
                            records,
                            first_owner,
                            stop: PromptPartitionStop::None,
                            truncated: true,
                        };
                    }
                }
            }
            pending.clear();
            line_start = line_end + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = pending.len() + tail.len();
            if next_pending > max_line_bytes {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::LineTooLarge(next_pending),
                    truncated: false,
                };
            }
            pending.extend_from_slice(tail);
        }
    }

    if !pending.is_empty() {
        let trimmed_cr = if pending.last() == Some(&b'\r') {
            &pending[..pending.len() - 1]
        } else {
            &pending
        };
        match parse_prompt_time_physical_line(
            trimmed_cr,
            expected_session_id,
            first_owner.is_none(),
            &mut stack,
        ) {
            ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
            ParsedPromptLine::Fallback => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Fallback,
                    truncated: false,
                };
            }
            ParsedPromptLine::Record(rec, fo) => {
                if first_owner.is_none() {
                    first_owner = fo;
                }
                let delta = rec.node_estimate_bytes;
                let prev_shared = shared_estimated.fetch_add(delta, Ordering::Relaxed);
                records.push(rec);
                if prev_shared.saturating_add(delta) > max_index_bytes {
                    return PromptPartitionResult {
                        records,
                        first_owner,
                        stop: PromptPartitionStop::None,
                        truncated: true,
                    };
                }
            }
        }
    }

    PromptPartitionResult {
        records,
        first_owner,
        stop: PromptPartitionStop::None,
        truncated: false,
    }
}

#[cfg(unix)]
enum Sha256PrefixOutcome {
    Done(String),
    Changed,
    Aborted,
    Error,
}

#[cfg(unix)]
fn sha256_file_prefix_unix(
    file: &File,
    expected_size: u64,
    stop: &AtomicBool,
    abort_hash: &AtomicBool,
) -> Sha256PrefixOutcome {
    let mut buf = vec![0u8; PROMPT_TIME_SHA_READ_BUF_SIZE];
    let mut hasher = Sha256::new();
    let mut pos: u64 = 0;
    while pos < expected_size {
        if stop.load(Ordering::Relaxed) || abort_hash.load(Ordering::Relaxed) {
            return Sha256PrefixOutcome::Aborted;
        }
        let to_read = ((expected_size - pos) as usize).min(buf.len());
        match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => return Sha256PrefixOutcome::Changed,
            Ok(n) => {
                hasher.update(&buf[..n]);
                pos += n as u64;
            }
            Err(_) => return Sha256PrefixOutcome::Error,
        }
    }
    Sha256PrefixOutcome::Done(hex_encode(&hasher.finalize()))
}

#[cfg(unix)]
fn scan_prompt_time_single_file_mt_unix(
    file: &File,
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    threads: usize,
    stop: &AtomicBool,
) -> Option<FilePromptTimeOutcome> {
    // Cap JSON parser workers at 4 so they stay well ahead of the linear
    // SHA-256 thread without contending with it on memory bandwidth.
    let num_parts = threads.clamp(2, 4);
    let max_probe = (max_line_bytes as u64).saturating_add(PROMPT_TIME_READ_BUF_SIZE as u64);
    let mut boundaries: Vec<u64> = Vec::with_capacity(num_parts + 1);
    boundaries.push(0);
    for k in 1..num_parts {
        let raw = (req.expected_size / num_parts as u64) * k as u64;
        if raw <= *boundaries.last().unwrap() {
            continue;
        }
        match find_next_newline_bounded(file, raw, req.expected_size, max_probe) {
            Ok(Some(nl)) => {
                let next_start = nl + 1;
                if next_start < req.expected_size && next_start > *boundaries.last().unwrap() {
                    boundaries.push(next_start);
                }
            }
            Ok(None) | Err(_) => return None,
        }
    }
    boundaries.push(req.expected_size);
    let part_count = boundaries.len() - 1;
    if part_count < 2 {
        return None;
    }

    let base_estimate = prompt_time_base_estimate_bytes(&req.path);
    let shared_estimated = AtomicUsize::new(base_estimate);
    let abort_hash = AtomicBool::new(false);
    let mut part_results: Vec<Option<PromptPartitionResult>> =
        (0..part_count).map(|_| None).collect();
    let results_mutex = Mutex::new(&mut part_results);
    let sha_result: Mutex<Option<Sha256PrefixOutcome>> = Mutex::new(None);

    thread::scope(|s| {
        let sha_ref = &sha_result;
        let abort_ref = &abort_hash;
        s.spawn(move || {
            let outcome = sha256_file_prefix_unix(file, req.expected_size, stop, abort_ref);
            *sha_ref.lock().unwrap() = Some(outcome);
        });

        for p in 0..part_count {
            let p_start = boundaries[p];
            let p_end = boundaries[p + 1];
            let res_ref = &results_mutex;
            let shared_ref = &shared_estimated;
            s.spawn(move || {
                let res = scan_prompt_time_partition_unix(
                    file,
                    p_start,
                    p_end,
                    &req.expected_session_id,
                    max_line_bytes,
                    max_index_bytes,
                    shared_ref,
                    stop,
                );
                if !matches!(res.stop, PromptPartitionStop::None) || res.truncated {
                    abort_ref.store(true, Ordering::Relaxed);
                }
                let mut guard = res_ref.lock().unwrap();
                guard[p] = Some(res);
            });
        }
    });

    let mut total_records = 0usize;
    for pr in part_results.iter().flatten() {
        total_records += pr.records.len();
    }
    let mut nodes: HashMap<Box<str>, PromptScanNode> = HashMap::with_capacity(total_records);
    let mut leaf_uuid: Option<String> = None;
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut has_managed_header = false;
    let mut session_id_mismatch = false;
    let mut estimated_bytes = base_estimate;

    for opt_pr in part_results {
        let Some(pr) = opt_pr else {
            return Some(FilePromptTimeOutcome::Fallback);
        };
        if first_owner.is_none() {
            first_owner = pr.first_owner;
        }
        for rec in pr.records {
            if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                session_id_mismatch = true;
            }
            if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                has_managed_header = true;
            }
            let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
            if conversation {
                leaf_uuid = Some(rec.uuid.to_string());
            }
            if !nodes.contains_key(&rec.uuid) {
                estimated_bytes = estimated_bytes.saturating_add(rec.node_estimate_bytes);
                if estimated_bytes > max_index_bytes {
                    return Some(FilePromptTimeOutcome::IndexTooLarge {
                        measured_bytes: estimated_bytes,
                    });
                }
                nodes.insert(
                    rec.uuid,
                    PromptScanNode {
                        parent_uuid: rec.parent_uuid,
                        conversation,
                        metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                        last_user_prompt_at: rec.last_user_prompt_at,
                    },
                );
            } else if estimated_bytes > max_index_bytes {
                return Some(FilePromptTimeOutcome::IndexTooLarge {
                    measured_bytes: estimated_bytes,
                });
            }
        }
        match pr.stop {
            PromptPartitionStop::None => {}
            PromptPartitionStop::LineTooLarge(measured_bytes) => {
                return Some(FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes,
                    estimated_bytes,
                });
            }
            PromptPartitionStop::Changed => {
                return Some(FilePromptTimeOutcome::Changed);
            }
            PromptPartitionStop::Fallback => {
                return Some(FilePromptTimeOutcome::Fallback);
            }
        }
        if pr.truncated {
            // Shared multi-partition budget stopped scanning early; drop all
            // partition buffers and fall back to sequential scan so exact
            // error ordering and measuredBytes match JS byte-for-byte.
            return None;
        }
    }

    let sha256_hex = if has_managed_header || session_id_mismatch || leaf_uuid.is_none() {
        None
    } else {
        match sha_result.into_inner().unwrap() {
            Some(Sha256PrefixOutcome::Done(hex)) => Some(hex),
            Some(Sha256PrefixOutcome::Changed) => return Some(FilePromptTimeOutcome::Changed),
            _ => return Some(FilePromptTimeOutcome::Fallback),
        }
    };

    Some(finalize_prompt_time_from_state(
        nodes,
        leaf_uuid,
        first_owner,
        has_managed_header,
        session_id_mismatch,
        sha256_hex,
        estimated_bytes,
    ))
}

fn prompt_time_snapshot_stable(
    before: &FileStamp,
    after_meta: &fs::Metadata,
    expected_size: u64,
) -> bool {
    let after_len = after_meta.len();
    if after_len < expected_size || after_len < before.size {
        return false;
    }
    if after_len == before.size {
        return file_stamp(after_meta) == *before;
    }
    // File grew append-only while scanning [0, expected_size), matching
    // JS hasSnapshotSignature(..., allowAppend = true).
    true
}

fn scan_one_prompt_time_file(
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    single_file_threads: usize,
    stop: &AtomicBool,
    worker_guard: Option<&mut BatchWorkerGuard<'_>>,
) -> FilePromptTimeOutcome {
    let (mut file, fmeta) = match open_regular_nofollow(Path::new(&req.path)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip | SafeOpen::Fallback => return FilePromptTimeOutcome::Fallback,
    };

    if fmeta.len() < req.expected_size {
        return FilePromptTimeOutcome::Changed;
    }
    #[cfg(unix)]
    {
        let (dev, ino) = file_dev_ino(&fmeta);
        if let Some(expected_dev) = req.expected_dev {
            if dev != Some(expected_dev) {
                return FilePromptTimeOutcome::Changed;
            }
        }
        if let Some(expected_ino) = req.expected_ino {
            if ino != Some(expected_ino) {
                return FilePromptTimeOutcome::Changed;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (&req.expected_dev, &req.expected_ino, single_file_threads);
    }

    if req.expected_size == 0 {
        return FilePromptTimeOutcome::Empty {
            estimated_bytes: prompt_time_base_estimate_bytes(&req.path),
        };
    }

    let before_stamp = file_stamp(&fmeta);

    #[cfg(unix)]
    let outcome = if single_file_threads > 1
        && req.expected_size >= PROMPT_TIME_SINGLE_FILE_MT_MIN_BYTES
    {
        match scan_prompt_time_single_file_mt_unix(
            &file,
            req,
            max_line_bytes,
            max_index_bytes,
            single_file_threads,
            stop,
        ) {
            Some(res) => res,
            None => scan_prompt_time_range_sequential(
                &mut file,
                req,
                max_line_bytes,
                max_index_bytes,
                stop,
                worker_guard,
            ),
        }
    } else {
        scan_prompt_time_range_sequential(
            &mut file,
            req,
            max_line_bytes,
            max_index_bytes,
            stop,
            worker_guard,
        )
    };

    #[cfg(not(unix))]
    let outcome = scan_prompt_time_range_sequential(
        &mut file,
        req,
        max_line_bytes,
        max_index_bytes,
        stop,
        worker_guard,
    );

    if matches!(outcome, FilePromptTimeOutcome::Deferred) {
        return FilePromptTimeOutcome::Deferred;
    }

    match file.metadata() {
        Ok(after_meta) if prompt_time_snapshot_stable(&before_stamp, &after_meta, req.expected_size) => {
            outcome
        }
        _ => FilePromptTimeOutcome::Changed,
    }
}

fn write_prompt_first_owner(out: &mut impl Write, owner: &PromptFirstOwner) -> io::Result<()> {
    out.write_all(b"{\"sessionId\":")?;
    write_json_str(out, &owner.session_id)?;
    if let Some(ref cwd) = owner.cwd {
        out.write_all(b",\"cwd\":")?;
        write_json_str(out, cwd)?;
    }
    out.write_all(b"}")
}

fn write_prompt_time_result_line(
    out: &mut impl Write,
    key: &str,
    outcome: &FilePromptTimeOutcome,
) -> io::Result<()> {
    out.write_all(b"{\"type\":\"result\",\"key\":")?;
    write_json_str(out, key)?;
    match outcome {
        FilePromptTimeOutcome::Ok {
            last_user_prompt_at,
            leaf_uuid,
            anchor_leaf_uuid,
            first_owner,
            prefix_sha256,
            prefix_uuid_bloom,
            estimated_bytes,
        } => {
            out.write_all(b",\"status\":\"ok\",\"lastUserPromptAt\":")?;
            write_opt_json_str(out, last_user_prompt_at.as_deref())?;
            out.write_all(b",\"leafUuid\":")?;
            write_json_str(out, leaf_uuid)?;
            if let Some(ref anchor) = anchor_leaf_uuid {
                out.write_all(b",\"anchorLeafUuid\":")?;
                write_json_str(out, anchor)?;
            }
            out.write_all(b",\"firstRecordOwner\":")?;
            write_prompt_first_owner(out, first_owner)?;
            out.write_all(b",\"prefixSha256\":")?;
            write_json_str(out, prefix_sha256)?;
            if let Some(ref bloom) = prefix_uuid_bloom {
                out.write_all(b",\"prefixUuidBloom\":{\"bits\":")?;
                write_json_str(out, &bloom.bits)?;
                write!(out, ",\"hashes\":{},\"count\":{}}}", bloom.hashes, bloom.count)?;
            }
            write!(out, ",\"estimatedBytes\":{}}}\n", estimated_bytes)?;
        }
        FilePromptTimeOutcome::Managed {
            leaf_uuid,
            first_owner,
            estimated_bytes,
        } => {
            out.write_all(b",\"status\":\"managed\",\"leafUuid\":")?;
            write_json_str(out, leaf_uuid)?;
            out.write_all(b",\"firstRecordOwner\":")?;
            write_prompt_first_owner(out, first_owner)?;
            write!(out, ",\"estimatedBytes\":{}}}\n", estimated_bytes)?;
        }
        FilePromptTimeOutcome::Empty { estimated_bytes } => {
            write!(
                out,
                ",\"status\":\"empty\",\"estimatedBytes\":{}}}\n",
                estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::SessionMismatch { estimated_bytes } => {
            write!(
                out,
                ",\"status\":\"session_mismatch\",\"estimatedBytes\":{}}}\n",
                estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::LineTooLarge {
            measured_bytes,
            estimated_bytes,
        } => {
            write!(
                out,
                ",\"status\":\"line_too_large\",\"measuredBytes\":{},\"estimatedBytes\":{}}}\n",
                measured_bytes, estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::IndexTooLarge { measured_bytes } => {
            write!(
                out,
                ",\"status\":\"index_too_large\",\"measuredBytes\":{}}}\n",
                measured_bytes
            )?;
        }
        FilePromptTimeOutcome::Changed => {
            out.write_all(b",\"status\":\"changed\"}\n")?;
        }
        FilePromptTimeOutcome::Fallback | FilePromptTimeOutcome::Deferred => {
            out.write_all(b",\"status\":\"fallback\"}\n")?;
        }
    }
    Ok(())
}

fn cmd_scan_prompt_time(
    target: &str,
    threads: usize,
    max_line_bytes: usize,
    max_index_bytes: usize,
) -> Result<(), PromptTimeScanError> {
    if target != "-" {
        return Err(PromptTimeScanError::Usage(
            "scan-prompt-time requires '-' as target and reads NDJSON requests from stdin"
                .to_string(),
        ));
    }
    let mut stdin_bytes = Vec::new();
    io::stdin()
        .read_to_end(&mut stdin_bytes)
        .map_err(PromptTimeScanError::Io)?;

    let mut requests: Vec<PromptTimeScanRequest> = Vec::new();
    for raw_line in stdin_bytes.split(|&b| b == b'\n') {
        let trimmed = trim_ascii(raw_line);
        if trimmed.is_empty() {
            continue;
        }
        let req = parse_prompt_time_request_line(trimmed).map_err(PromptTimeScanError::Usage)?;
        requests.push(req);
    }

    let mut writer = BufWriter::with_capacity(64 * 1024, io::stdout());
    if let Err(e) = writer
        .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(PromptTimeScanError::Io(e));
    }

    if requests.is_empty() {
        if let Err(e) = writer
            .write_all(b"{\"type\":\"done\"}\n")
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
        return Ok(());
    }

    let stop = AtomicBool::new(false);

    if requests.len() == 1 {
        let req = &requests[0];
        let outcome = scan_one_prompt_time_file(
            req,
            max_line_bytes,
            max_index_bytes,
            threads,
            &stop,
            None,
        );
        if let Err(e) = write_prompt_time_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.write_all(b"{\"type\":\"done\"}\n"))
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
        return Ok(());
    }

    // LPT (largest-file-first) scheduling minimizes tail latency on mixed batches.
    requests.sort_by(|a, b| b.expected_size.cmp(&a.expected_size));

    let total = requests.len();
    let worker_count = threads.clamp(1, 32).min(total);
    let next_idx = AtomicUsize::new(0);
    let global_retained = AtomicUsize::new(0);
    let active_workers = AtomicUsize::new(0);
    let batch_budget = BatchMemoryBudget {
        global_retained: &global_retained,
        active_workers: &active_workers,
    };
    let deferred: Mutex<Vec<usize>> = Mutex::new(Vec::new());
    let out_mutex = Mutex::new(writer);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);

    thread::scope(|s| {
        for _ in 0..worker_count {
            let reqs_ref = &requests;
            let next_ref = &next_idx;
            let stop_ref = &stop;
            let budget_ref = &batch_budget;
            let deferred_ref = &deferred;
            let out_ref = &out_mutex;
            let err_ref = &write_error;
            s.spawn(move || loop {
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let req = &reqs_ref[idx];
                let mut worker_guard = BatchWorkerGuard::enter(budget_ref, max_index_bytes);
                let outcome = scan_one_prompt_time_file(
                    req,
                    max_line_bytes,
                    max_index_bytes,
                    1,
                    stop_ref,
                    Some(&mut worker_guard),
                );
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                if matches!(outcome, FilePromptTimeOutcome::Deferred) {
                    drop(outcome);
                    drop(worker_guard);
                    deferred_ref.lock().unwrap().push(idx);
                    continue;
                }
                let mut guard = out_ref.lock().unwrap();
                if let Err(e) = write_prompt_time_result_line(&mut *guard, &req.key, &outcome)
                    .and_then(|()| guard.flush())
                {
                    stop_ref.store(true, Ordering::Relaxed);
                    if e.kind() != io::ErrorKind::BrokenPipe {
                        let mut eg = err_ref.lock().unwrap();
                        if eg.is_none() {
                            *eg = Some(e);
                        }
                    }
                    break;
                }
                drop(guard);
                drop(outcome);
                drop(worker_guard);
            });
        }
    });

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(PromptTimeScanError::Io(err));
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut writer = out_mutex.into_inner().unwrap();
    let deferred_indices = deferred.into_inner().unwrap();
    for idx in deferred_indices {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let req = &requests[idx];
        let outcome =
            scan_one_prompt_time_file(req, max_line_bytes, max_index_bytes, 1, &stop, None);
        if let Err(e) = write_prompt_time_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
    }

    if let Err(e) = writer
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(PromptTimeScanError::Io(e));
    }
    Ok(())
}
// ============================================================================
// Streaming session export projection (project-export)
// ============================================================================

const EXPORT_READ_BUF_SIZE: usize = 256 * 1024;
const EXPORT_MAX_LINE_BYTES_DEFAULT: usize = 64 * 1024 * 1024;

#[derive(Debug)]
enum ProjectExportError {
    Io(io::Error),
}

impl std::fmt::Display for ProjectExportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProjectExportError::Io(e) => write!(f, "io error: {}", e),
        }
    }
}

impl From<io::Error> for ProjectExportError {
    fn from(e: io::Error) -> Self {
        ProjectExportError::Io(e)
    }
}

struct ProjectExportOptions<'a> {
    expected_session_id: Option<&'a str>,
    expected_size: Option<u64>,
    #[cfg_attr(not(unix), allow(dead_code))]
    expected_dev: Option<u64>,
    #[cfg_attr(not(unix), allow(dead_code))]
    expected_ino: Option<u64>,
    max_bytes: Option<u64>,
    max_line_bytes: usize,
}

fn is_export_non_conversation_subtype(subtype: &str) -> bool {
    matches!(
        subtype,
        "session_artifact_event"
            | "session_artifact_snapshot"
            | "session_sources_snapshot"
            | "generated_ui_state"
            | "managed_session_header_v1"
            | "managed_session_event_v1"
            | "managed_session_commit_v1"
            | "managed_session_snapshot_base_v1"
    )
}

fn is_export_kept_system_subtype(subtype: &str) -> bool {
    matches!(
        subtype,
        "slash_command"
            | "notification"
            | "cron"
            | "mid_turn_user_message"
            | "realtime_message"
            | "goal_state"
            | "goal_runtime"
            | "agent_mention"
            | "agent_message"
            | "turn_result"
            | "background_task_completed"
            | "agent_session_ready"
    )
}

fn is_export_droppable_internal_system_subtype(subtype: &str) -> bool {
    matches!(
        subtype,
        "chat_compression"
            | "microcompaction"
            | "memory_catalog_snapshot"
            | "permission_context_snapshot"
            | "session_clear"
            | "ui_telemetry"
            | "at_command"
            | "attribution_snapshot"
            | "background_notification_delivery"
            | "custom_title"
            | "parent_session"
            | "rewind"
            | "agent_bootstrap"
            | "agent_launch_prompt"
            | "agent_retry"
            | "file_history_snapshot"
            | "session_source"
            | "session_model"
            | "omni_recall"
            | "session_execution_engine"
            | "session_approval_mode"
            | "session_workflow_mode"
            | "branch_checkpoint"
            | "goal_turn_end"
            | "tool_loop_end"
            | "turn_attempt"
            | "user_text_elements"
    )
}

fn is_export_known_subtype(subtype: &str) -> bool {
    subtype == "code_mode_tool_result"
        || is_export_non_conversation_subtype(subtype)
        || is_export_kept_system_subtype(subtype)
        || is_export_droppable_internal_system_subtype(subtype)
}

fn parse_export_json_string(raw: &[u8]) -> Option<String> {
    let mut parser = JsonParser::new(raw);
    let parsed = parser.parse_string().ok()?;
    parser.skip_ws();
    if parser.i != raw.len() {
        return None;
    }
    Some(parsed)
}

fn write_export_status<W: Write>(
    out: &mut W,
    status: &str,
    extra: Option<(&str, &str)>,
    measured_bytes: Option<u64>,
) -> io::Result<()> {
    out.write_all(b"s\t{\"status\":")?;
    write_json_str(out, status)?;
    if let Some((k, v)) = extra {
        out.write_all(b",")?;
        write_json_str(out, k)?;
        out.write_all(b":")?;
        write_json_str(out, v)?;
    }
    if let Some(bytes) = measured_bytes {
        write!(out, ",\"measuredBytes\":{}", bytes)?;
    }
    out.write_all(b"}\n")?;
    out.flush()
}

struct ExportRecordMeta {
    offset: u64,
    len: u32,
    uuid: String,
    parent_uuid: Option<String>,
    is_droppable_internal_system: bool,
}

enum ExportPass1Outcome {
    Ready {
        first_session_id: String,
        first_cwd: Option<String>,
        first_timestamp: String,
        records: Vec<ExportRecordMeta>,
        conv_index_by_uuid: HashMap<String, usize>,
        last_conv_index: Option<usize>,
    },
    Empty,
    LineTooLarge(u64),
    Fallback(&'static str),
}

fn scan_export_index(
    file: &mut File,
    max_line_bytes: usize,
) -> io::Result<ExportPass1Outcome> {
    let mut read_buf = vec![0u8; EXPORT_READ_BUF_SIZE];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut line_start_offset: u64 = 0;
    let mut file_pos: u64 = 0;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    let mut records: Vec<ExportRecordMeta> = Vec::new();
    let mut conv_index_by_uuid: HashMap<String, usize> = HashMap::new();
    let mut last_conv_index: Option<usize> = None;
    let mut first_session_id: Option<String> = None;
    let mut first_cwd: Option<String> = None;
    let mut first_timestamp: Option<String> = None;
    let mut saw_any_record = false;

    let process_line = |raw_before_lf: &[u8],
                        raw_start_offset: u64,
                        stack: &mut Vec<bool>,
                        records: &mut Vec<ExportRecordMeta>,
                        conv_index_by_uuid: &mut HashMap<String, usize>,
                        last_conv_index: &mut Option<usize>,
                        first_session_id: &mut Option<String>,
                        first_cwd: &mut Option<String>,
                        first_timestamp: &mut Option<String>,
                        saw_any_record: &mut bool|
     -> Result<(), ExportPass1Outcome> {
        if raw_before_lf.len() > max_line_bytes {
            return Err(ExportPass1Outcome::LineTooLarge(raw_before_lf.len() as u64));
        }
        let line_no_cr = if raw_before_lf.last() == Some(&b'\r') {
            &raw_before_lf[..raw_before_lf.len() - 1]
        } else {
            raw_before_lf
        };
        let trimmed_start = p_skip_ws(line_no_cr, 0);
        if trimmed_start == line_no_cr.len() {
            return Ok(());
        }
        let trimmed_end = line_no_cr
            .iter()
            .rposition(|&b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
            .map(|p| p + 1)
            .unwrap_or(trimmed_start);
        let trimmed = &line_no_cr[trimmed_start..trimmed_end];
        if trimmed.len() > u32::MAX as usize {
            return Err(ExportPass1Outcome::LineTooLarge(trimmed.len() as u64));
        }
        if std::str::from_utf8(trimmed).is_err() {
            return Err(ExportPass1Outcome::Fallback("invalid_utf8"));
        }
        let mut members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
        if p_parse_object_members_with_stack(trimmed, &mut members, stack).is_none() {
            return Err(ExportPass1Outcome::Fallback("invalid_json"));
        }

        let mut uuid_raw: Option<&[u8]> = None;
        let mut parent_raw: Option<&[u8]> = None;
        let mut session_id_raw: Option<&[u8]> = None;
        let mut type_raw: Option<&[u8]> = None;
        let mut subtype_raw: Option<&[u8]> = None;
        let mut timestamp_raw: Option<&[u8]> = None;
        let mut cwd_raw: Option<&[u8]> = None;
        let mut has_message = false;

        for &(k, v) in members.iter() {
            match k {
                b"uuid" => uuid_raw = Some(v),
                b"parentUuid" => parent_raw = Some(v),
                b"sessionId" => session_id_raw = Some(v),
                b"type" => type_raw = Some(v),
                b"subtype" => subtype_raw = Some(v),
                b"timestamp" => timestamp_raw = Some(v),
                b"cwd" => {
                    if !*saw_any_record {
                        cwd_raw = Some(v);
                    }
                }
                b"message" => has_message = true,
                _ => {}
            }
        }

        let uuid = match uuid_raw.and_then(parse_export_json_string) {
            Some(s) if !s.is_empty() => s,
            _ => return Err(ExportPass1Outcome::Fallback("invalid_identity")),
        };
        let parent_uuid = match parent_raw {
            Some(b"null") => None,
            Some(v) => match parse_export_json_string(v) {
                Some(s) => Some(s),
                None => return Err(ExportPass1Outcome::Fallback("invalid_identity")),
            },
            None => return Err(ExportPass1Outcome::Fallback("invalid_identity")),
        };
        let session_id = match session_id_raw.and_then(parse_export_json_string) {
            Some(s) if !s.is_empty() => s,
            _ => return Err(ExportPass1Outcome::Fallback("invalid_identity")),
        };
        let rec_type = match type_raw.and_then(parse_export_json_string) {
            Some(s) if matches!(s.as_str(), "user" | "assistant" | "tool_result" | "system") => s,
            _ => return Err(ExportPass1Outcome::Fallback("unknown_type")),
        };
        let subtype = match subtype_raw {
            None => None,
            Some(v) => match parse_export_json_string(v) {
                Some(s) if is_export_known_subtype(&s) => Some(s),
                _ => return Err(ExportPass1Outcome::Fallback("unknown_subtype")),
            },
        };
        let timestamp_str = match timestamp_raw {
            None => None,
            Some(v) => parse_export_json_string(v),
        };
        let timestamp_valid_or_absent = match (&timestamp_raw, &timestamp_str) {
            (None, _) => true,
            (Some(_), Some(ts)) => parse_strict_iso8601_ms(ts).is_some(),
            (Some(_), None) => false,
        };

        if !*saw_any_record {
            *saw_any_record = true;
            *first_session_id = Some(session_id.clone());
            *first_cwd = match cwd_raw {
                None => None,
                Some(v) => match parse_export_json_string(v) {
                    Some(s) => Some(s),
                    None => return Err(ExportPass1Outcome::Fallback("invalid_first_cwd")),
                },
            };
            *first_timestamp = match timestamp_str {
                Some(ts) => Some(ts),
                None => return Err(ExportPass1Outcome::Fallback("missing_first_timestamp")),
            };
        } else if first_session_id.as_deref() != Some(session_id.as_str()) {
            return Err(ExportPass1Outcome::Fallback("mixed_session_ids"));
        }

        let is_conversation = !(rec_type == "system"
            && subtype
                .as_deref()
                .map_or(false, is_export_non_conversation_subtype));
        let is_droppable_internal_system = rec_type == "system"
            && subtype
                .as_deref()
                .map_or(false, is_export_droppable_internal_system_subtype)
            && !has_message
            && timestamp_valid_or_absent;

        let rec_idx = records.len();
        if is_conversation {
            if conv_index_by_uuid.contains_key(&uuid) {
                return Err(ExportPass1Outcome::Fallback("duplicate_uuid"));
            }
            conv_index_by_uuid.insert(uuid.clone(), rec_idx);
            *last_conv_index = Some(rec_idx);
        }

        records.push(ExportRecordMeta {
            offset: raw_start_offset + trimmed_start as u64,
            len: trimmed.len() as u32,
            uuid,
            parent_uuid,
            is_droppable_internal_system,
        });
        Ok(())
    };

    loop {
        let n = file.read(&mut read_buf)?;
        if n == 0 {
            break;
        }
        let chunk = &read_buf[..n];
        let mut cursor = 0usize;
        while cursor < chunk.len() {
            if let Some(rel_nl) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let seg = &chunk[cursor..cursor + rel_nl];
                if line_buf.is_empty() {
                    if let Err(outcome) = process_line(
                        seg,
                        line_start_offset,
                        &mut stack,
                        &mut records,
                        &mut conv_index_by_uuid,
                        &mut last_conv_index,
                        &mut first_session_id,
                        &mut first_cwd,
                        &mut first_timestamp,
                        &mut saw_any_record,
                    ) {
                        return Ok(outcome);
                    }
                } else {
                    if line_buf.len() + seg.len() > max_line_bytes {
                        return Ok(ExportPass1Outcome::LineTooLarge(
                            (line_buf.len() + seg.len()) as u64,
                        ));
                    }
                    line_buf.extend_from_slice(seg);
                    if let Err(outcome) = process_line(
                        &line_buf,
                        line_start_offset,
                        &mut stack,
                        &mut records,
                        &mut conv_index_by_uuid,
                        &mut last_conv_index,
                        &mut first_session_id,
                        &mut first_cwd,
                        &mut first_timestamp,
                        &mut saw_any_record,
                    ) {
                        return Ok(outcome);
                    }
                    line_buf.clear();
                }
                cursor += rel_nl + 1;
                line_start_offset = file_pos + cursor as u64;
            } else {
                let seg = &chunk[cursor..];
                if line_buf.len() + seg.len() > max_line_bytes {
                    return Ok(ExportPass1Outcome::LineTooLarge(
                        (line_buf.len() + seg.len()) as u64,
                    ));
                }
                line_buf.extend_from_slice(seg);
                cursor = chunk.len();
            }
        }
        file_pos += n as u64;
    }

    if !line_buf.is_empty() {
        if let Err(outcome) = process_line(
            &line_buf,
            line_start_offset,
            &mut stack,
            &mut records,
            &mut conv_index_by_uuid,
            &mut last_conv_index,
            &mut first_session_id,
            &mut first_cwd,
            &mut first_timestamp,
            &mut saw_any_record,
        ) {
            return Ok(outcome);
        }
    }

    if !saw_any_record {
        return Ok(ExportPass1Outcome::Empty);
    }

    Ok(ExportPass1Outcome::Ready {
        first_session_id: first_session_id.unwrap(),
        first_cwd,
        first_timestamp: first_timestamp.unwrap(),
        records,
        conv_index_by_uuid,
        last_conv_index,
    })
}

fn rewrite_export_record_line(
    raw: &[u8],
    expected_uuid: &str,
    emit_pos: usize,
    is_droppable_internal_system: bool,
    prev_emitted_uuid: Option<&str>,
    stack: &mut Vec<bool>,
    out: &mut Vec<u8>,
) -> bool {
    let mut members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
    if p_parse_object_members_with_stack(raw, &mut members, stack).is_none() {
        return false;
    }
    let mut uuid_matched = false;
    for &(k, v) in members.iter() {
        if k == b"uuid" {
            uuid_matched = parse_export_json_string(v).as_deref() == Some(expected_uuid);
            break;
        }
    }
    if !uuid_matched {
        return false;
    }

    out.clear();
    out.extend_from_slice(b"r\t{");
    let mut first = true;
    for &(k, v) in members.iter() {
        match k {
            b"provenance" | b"version" => continue,
            b"cwd" | b"gitBranch" if emit_pos > 0 => continue,
            b"systemPayload" if emit_pos == 0 && is_droppable_internal_system => continue,
            b"parentUuid" if emit_pos > 0 => {
                if !first {
                    out.push(b',');
                }
                first = false;
                out.extend_from_slice(b"\"parentUuid\":");
                let _ = write_opt_json_str(out, prev_emitted_uuid);
            }
            _ => p_emit_kv(out, &mut first, k, v),
        }
    }
    out.extend_from_slice(b"}\n");
    true
}

fn run_project_export<W: Write>(
    target: &str,
    opts: &ProjectExportOptions<'_>,
    out: &mut W,
) -> Result<(), ProjectExportError> {
    let (mut file, before_meta) = match open_regular_nofollow(Path::new(target)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => {
            write_export_status(out, "fallback", Some(("reason", "not_regular")), None)?;
            return Ok(());
        }
        SafeOpen::Fallback => {
            write_export_status(out, "fallback", Some(("reason", "open_error")), None)?;
            return Ok(());
        }
    };

    let before_stamp = file_stamp(&before_meta);
    let file_size = before_meta.len();

    if let Some(exp_size) = opts.expected_size {
        if file_size != exp_size {
            write_export_status(out, "changed", None, None)?;
            return Ok(());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Some(exp_dev) = opts.expected_dev {
            if before_meta.dev() != exp_dev {
                write_export_status(out, "changed", None, None)?;
                return Ok(());
            }
        }
        if let Some(exp_ino) = opts.expected_ino {
            if before_meta.ino() != exp_ino {
                write_export_status(out, "changed", None, None)?;
                return Ok(());
            }
        }
    }

    if let Some(limit) = opts.max_bytes {
        if file_size > limit {
            write_export_status(out, "too_large", None, Some(file_size))?;
            return Ok(());
        }
    }

    if file_size == 0 {
        write_export_status(out, "empty", None, None)?;
        return Ok(());
    }

    let pass1 = scan_export_index(&mut file, opts.max_line_bytes)?;
    let (
        first_session_id,
        first_cwd,
        first_timestamp,
        records,
        conv_index_by_uuid,
        last_conv_index,
    ) = match pass1 {
        ExportPass1Outcome::Ready {
            first_session_id,
            first_cwd,
            first_timestamp,
            records,
            conv_index_by_uuid,
            last_conv_index,
        } => (
            first_session_id,
            first_cwd,
            first_timestamp,
            records,
            conv_index_by_uuid,
            last_conv_index,
        ),
        ExportPass1Outcome::Empty => {
            write_export_status(out, "empty", None, None)?;
            return Ok(());
        }
        ExportPass1Outcome::LineTooLarge(measured) => {
            write_export_status(out, "line_too_large", None, Some(measured))?;
            return Ok(());
        }
        ExportPass1Outcome::Fallback(reason) => {
            write_export_status(out, "fallback", Some(("reason", reason)), None)?;
            return Ok(());
        }
    };

    if let Some(expected_sid) = opts.expected_session_id {
        if first_session_id != expected_sid {
            write_export_status(out, "fallback", Some(("reason", "session_id_mismatch")), None)?;
            return Ok(());
        }
    }

    let Some(leaf_idx) = last_conv_index else {
        write_export_status(out, "empty", None, None)?;
        return Ok(());
    };

    // Walk active chain leaf -> root, rejecting cycles and missing parents to JS fallback.
    let mut active_indices: Vec<usize> = Vec::new();
    let mut visited: HashSet<usize> = HashSet::new();
    let mut current_idx = leaf_idx;
    loop {
        if !visited.insert(current_idx) {
            write_export_status(out, "fallback", Some(("reason", "parent_cycle")), None)?;
            return Ok(());
        }
        active_indices.push(current_idx);
        match records[current_idx].parent_uuid.as_deref() {
            None => break,
            Some(parent_uuid) => match conv_index_by_uuid.get(parent_uuid) {
                Some(&parent_idx) => current_idx = parent_idx,
                None => {
                    write_export_status(out, "fallback", Some(("reason", "history_gap")), None)?;
                    return Ok(());
                }
            },
        }
    }
    active_indices.reverse();

    let active_record_count = active_indices.len();
    let mut emitted_indices: Vec<usize> = Vec::with_capacity(active_record_count);
    let mut excluded_internal_system_count: usize = 0;
    for (pos, &rec_idx) in active_indices.iter().enumerate() {
        if pos > 0 && records[rec_idx].is_droppable_internal_system {
            excluded_internal_system_count += 1;
        } else {
            emitted_indices.push(rec_idx);
        }
    }

    // Re-check file stability before emitting header so mid-Pass-1 races don't stream garbage.
    match file.metadata() {
        Ok(mid_meta) if file_stamp(&mid_meta) == before_stamp => {}
        _ => {
            write_export_status(out, "changed", None, None)?;
            return Ok(());
        }
    }

    out.write_all(b"h\t{\"version\":1,\"sessionId\":")?;
    write_json_str(out, &first_session_id)?;
    out.write_all(b",\"firstCwd\":")?;
    write_opt_json_str(out, first_cwd.as_deref())?;
    out.write_all(b",\"firstTimestamp\":")?;
    write_json_str(out, &first_timestamp)?;
    write!(
        out,
        ",\"excludedInternalSystemCount\":{},\"activeRecordCount\":{},\"emittedRecordCount\":{},\"fileSize\":{}}}\n",
        excluded_internal_system_count,
        active_record_count,
        emitted_indices.len(),
        file_size
    )?;
    out.flush()?;

    let mut raw_buf: Vec<u8> = Vec::new();
    let mut out_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut stack: Vec<bool> = Vec::with_capacity(32);
    let mut prev_emitted_uuid: Option<&str> = None;

    for (emit_pos, &rec_idx) in emitted_indices.iter().enumerate() {
        let rec = &records[rec_idx];
        let rec_len = rec.len as usize;
        raw_buf.resize(rec_len, 0);
        if file.seek(SeekFrom::Start(rec.offset)).is_err()
            || file.read_exact(&mut raw_buf).is_err()
        {
            out.write_all(b"t\t{\"status\":\"changed\"}\n")?;
            out.flush()?;
            return Ok(());
        }
        if !rewrite_export_record_line(
            &raw_buf,
            &rec.uuid,
            emit_pos,
            rec.is_droppable_internal_system,
            prev_emitted_uuid,
            &mut stack,
            &mut out_buf,
        ) {
            out.write_all(b"t\t{\"status\":\"changed\"}\n")?;
            out.flush()?;
            return Ok(());
        }
        out.write_all(&out_buf)?;
        prev_emitted_uuid = Some(&rec.uuid);
    }

    match file.metadata() {
        Ok(after_meta) if file_stamp(&after_meta) == before_stamp => {
            out.write_all(b"t\t{\"status\":\"ok\"}\n")?;
        }
        _ => {
            out.write_all(b"t\t{\"status\":\"changed\"}\n")?;
        }
    }
    out.flush()?;
    Ok(())
}

fn cmd_project_export(
    target: &str,
    opts: &ProjectExportOptions<'_>,
) -> Result<(), ProjectExportError> {
    let stdout = io::stdout();
    let mut writer = BufWriter::with_capacity(64 * 1024, stdout.lock());
    run_project_export(target, opts, &mut writer)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("--source-sha256") {
        println!("{}", SOURCE_SHA256);
        return;
    }
    if args.len() < 2 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|verify-prefix|search-sessions|scan-artifacts|scan-prompt-time|summarize-usage|aggregate-token-ledger|scan-pr-commands|project-export|--source-sha256> [path] [options]");
        std::process::exit(2);
    }

    let subcmd = args[1].as_str();
    let mut threads = default_threads();
    let mut max_files = DEFAULT_MAX_FILES;
    let mut cursor_mtime: Option<f64> = None;
    let mut has_cursor_name = false;
    let mut start_offset: u64 = 0;
    let mut end_offset: u64 = u64::MAX;
    let mut max_line_bytes: usize = DEFAULT_MAX_LINE_BYTES;
    let mut has_max_line_bytes = false;
    let mut max_retained_bytes: usize = DEFAULT_MAX_RETAINED_BYTES;
    let mut max_index_bytes: usize = DEFAULT_MAX_INDEX_BYTES;
    let mut has_max_index_bytes = false;
    let mut query_stdin = false;
    let mut files_stdin = false;
    let mut since_date = String::new();
    let mut emit_hash = false;
    let mut chunk_size: u64 = DEFAULT_PREFIX_CHUNK_SIZE;
    let mut has_chunk_size = false;
    let mut initial_linear_midstate: Option<String> = None;
    let mut initial_tail_midstate: Option<String> = None;
    let mut prefix_size: Option<u64> = None;
    let mut expected_chunk_root: Option<String> = None;
    let mut expected_sha256: Option<String> = None;
    let mut require_trailing_newline = false;
    let mut expected_session_id: Option<String> = None;
    let mut expected_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;
    let mut max_bytes: Option<u64> = None;

    if subcmd == "summarize-usage" || subcmd == "scan-pr-commands" {
        let mut projects_dir: Option<String> = None;
        let mut since_ms: Option<f64> = None;
        let mut omit_execution_ids = false;
        let mut manifest_stdin = false;
        let mut i = 2usize;
        while i < args.len() {
            match args[i].as_str() {
                "--files-stdin" => {
                    files_stdin = true;
                }
                "--projects-dir" if subcmd == "summarize-usage" => {
                    i += 1;
                    let Some(v) = args.get(i) else {
                        eprintln!("--projects-dir requires a value");
                        std::process::exit(2);
                    };
                    projects_dir = Some(v.clone());
                }
                "--since-ms" if subcmd == "summarize-usage" => {
                    i += 1;
                    let Some(v) = args.get(i).and_then(|s| s.parse::<f64>().ok()) else {
                        eprintln!("--since-ms requires a finite number");
                        std::process::exit(2);
                    };
                    if !v.is_finite() {
                        eprintln!("--since-ms requires a finite number");
                        std::process::exit(2);
                    }
                    since_ms = Some(v);
                }
                "--omit-execution-ids" if subcmd == "summarize-usage" => {
                    omit_execution_ids = true;
                }
                "--manifest-stdin" if subcmd == "summarize-usage" => {
                    manifest_stdin = true;
                }
                "--threads" => {
                    i += 1;
                    if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                        threads = v.clamp(1, 32);
                    }
                }
                _ => {
                    eprintln!("unknown option: {}", args[i]);
                    std::process::exit(2);
                }
            }
            i += 1;
        }
        let res = if subcmd == "summarize-usage" {
            cmd_summarize_usage(
                threads,
                files_stdin,
                projects_dir.as_deref(),
                since_ms,
                omit_execution_ids,
                manifest_stdin,
            )
        } else {
            cmd_scan_pr_commands(threads, files_stdin)
        };
        if let Err(e) = res {
            eprintln!("qwen-session-scan: {}", e);
            std::process::exit(1);
        }
        return;
    }

    if args.len() < 3 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|verify-prefix|search-sessions|scan-artifacts|scan-prompt-time|summarize-usage|aggregate-token-ledger|scan-pr-commands|project-export|--source-sha256> [path] [options]");
        std::process::exit(2);
    }

    let target = args[2].as_str();
    let mut i = 3usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = v.clamp(1, 32);
                }
            }
            "--max-files" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_files = v;
                }
            }
            "--cursor-mtime" => {
                i += 1;
                cursor_mtime = args.get(i).and_then(|s| s.parse::<f64>().ok());
            }
            "--cursor-inclusive" => {
                has_cursor_name = true;
            }
            "--start-offset" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    start_offset = v;
                }
            }
            "--end-offset" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    end_offset = v;
                }
            }
            "--max-line-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_line_bytes = v;
                    has_max_line_bytes = true;
                }
            }
            "--max-retained-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_retained_bytes = v;
                }
            }
            "--max-index-bytes" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => {
                        max_index_bytes = v;
                        has_max_index_bytes = true;
                    }
                    None => {
                        eprintln!("invalid --max-index-bytes");
                        std::process::exit(2);
                    }
                }
            }
            "--query-stdin" => {
                query_stdin = true;
            }
            "--since" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    since_date = v.clone();
                } else {
                    eprintln!("missing value for --since");
                    std::process::exit(2);
                }
            }
            "--emit-hash" => {
                emit_hash = true;
            }
            "--chunk-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => {
                        chunk_size = v;
                        has_chunk_size = true;
                    }
                    None => {
                        eprintln!("invalid --chunk-size");
                        std::process::exit(2);
                    }
                }
            }
            "--initial-linear-midstate" => {
                i += 1;
                match args.get(i) {
                    Some(v) => initial_linear_midstate = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --initial-linear-midstate");
                        std::process::exit(2);
                    }
                }
            }
            "--initial-tail-midstate" => {
                i += 1;
                match args.get(i) {
                    Some(v) => initial_tail_midstate = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --initial-tail-midstate");
                        std::process::exit(2);
                    }
                }
            }
            "--prefix-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => prefix_size = Some(v),
                    None => {
                        eprintln!("invalid --prefix-size");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-chunk-root" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_chunk_root = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --expected-chunk-root");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-sha256" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_sha256 = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --expected-sha256");
                        std::process::exit(2);
                    }
                }
            }
            "--require-trailing-newline" => {
                require_trailing_newline = true;
            }
            "--expected-session-id" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() && !v.starts_with("--") => {
                        expected_session_id = Some(v.clone());
                    }
                    _ => {
                        eprintln!("missing value for --expected-session-id");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_size = Some(v),
                    None => {
                        eprintln!("invalid --expected-size");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-dev" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_dev = Some(v),
                    None => {
                        eprintln!("invalid --expected-dev");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-ino" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_ino = Some(v),
                    None => {
                        eprintln!("invalid --expected-ino");
                        std::process::exit(2);
                    }
                }
            }
            "--max-bytes" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => max_bytes = Some(v),
                    None => {
                        eprintln!("invalid --max-bytes");
                        std::process::exit(2);
                    }
                }
            }
            _ => {
                eprintln!("unknown option: {}", args[i]);
                std::process::exit(2);
            }
        }
        i += 1;
    }

    // Reject subcommand-specific hashing/verification flags passed to the wrong subcommand.
    if subcmd != "prune-transcript"
        && (emit_hash || initial_linear_midstate.is_some() || initial_tail_midstate.is_some())
    {
        eprintln!(
            "--emit-hash/--initial-*-midstate are only valid for prune-transcript"
        );
        std::process::exit(2);
    }
    if subcmd != "verify-prefix"
        && (prefix_size.is_some()
            || expected_chunk_root.is_some()
            || expected_sha256.is_some()
            || require_trailing_newline)
    {
        eprintln!(
            "--prefix-size/--expected-*/--require-trailing-newline are only valid for verify-prefix"
        );
        std::process::exit(2);
    }
    if subcmd != "scan-prompt-time" && has_max_index_bytes {
        eprintln!("--max-index-bytes is only valid for scan-prompt-time");
        std::process::exit(2);
    }
    if subcmd != "prune-transcript" && subcmd != "verify-prefix" && has_chunk_size {
        eprintln!("--chunk-size is only valid for prune-transcript or verify-prefix");
        std::process::exit(2);
    }
    if (has_chunk_size
        || emit_hash
        || initial_tail_midstate.is_some()
        || subcmd == "verify-prefix")
        && !is_valid_prefix_chunk_size(chunk_size)
    {
        eprintln!("invalid --chunk-size");
        std::process::exit(2);
    }

    if subcmd != "project-export"
        && (expected_session_id.is_some()
            || expected_size.is_some()
            || expected_dev.is_some()
            || expected_ino.is_some()
            || max_bytes.is_some())
    {
        eprintln!(
            "--expected-session-id/--expected-size/--expected-dev/--expected-ino/--max-bytes are only valid for project-export"
        );
        std::process::exit(2);
    }

    if subcmd == "project-export" {
        let export_max_line_bytes = if has_max_line_bytes {
            max_line_bytes
        } else {
            EXPORT_MAX_LINE_BYTES_DEFAULT
        };
        match cmd_project_export(
            target,
            &ProjectExportOptions {
                expected_session_id: expected_session_id.as_deref(),
                expected_size,
                expected_dev,
                expected_ino,
                max_bytes,
                max_line_bytes: export_max_line_bytes,
            },
        ) {
            Ok(()) => return,
            Err(e) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "prune-transcript" {
        match cmd_prune_transcript(
            target,
            PruneTranscriptOptions {
                start_offset,
                end_offset,
                max_line_bytes,
                threads,
                emit_hash,
                chunk_size,
                initial_linear_midstate: initial_linear_midstate.as_deref(),
                initial_tail_midstate: initial_tail_midstate.as_deref(),
            },
        ) {
            Ok(()) => return,
            Err(PruneError::LineTooLarge(measured)) => {
                eprintln!(
                    "{{\"code\":\"line_too_large\",\"measuredBytes\":{}}}",
                    measured
                );
                std::process::exit(EXIT_CODE_LINE_TOO_LARGE);
            }
            Err(PruneError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "scan-artifacts" {
        match cmd_scan_artifacts(target, threads, max_line_bytes, max_retained_bytes) {
            Ok(()) => return,
            Err(ArtifactScanError::Usage(msg)) => {
                eprintln!("qwen-session-scan: {}", msg);
                std::process::exit(2);
            }
            Err(ArtifactScanError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "scan-prompt-time" {
        match cmd_scan_prompt_time(target, threads, max_line_bytes, max_index_bytes) {
            Ok(()) => return,
            Err(PromptTimeScanError::Usage(msg)) => {
                eprintln!("qwen-session-scan: {}", msg);
                std::process::exit(2);
            }
            Err(PromptTimeScanError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    let res = match subcmd {
        "scan-catalog" => {
            cmd_scan_catalog(target, threads, max_files, cursor_mtime, has_cursor_name)
        }
        "scan-project-ids" => cmd_scan_project_ids(target, threads, max_files),
        "search-sessions" => cmd_search_sessions(target, threads, max_files, query_stdin),
        "aggregate-token-ledger" => cmd_aggregate_token_ledger(target, &since_date, threads),
        "verify-prefix" => {
            let psize = match prefix_size {
                Some(v) => v,
                None => {
                    eprintln!("verify-prefix requires --prefix-size");
                    std::process::exit(2);
                }
            };
            if expected_chunk_root.is_none() == expected_sha256.is_none() {
                eprintln!(
                    "verify-prefix requires exactly one of --expected-chunk-root or --expected-sha256"
                );
                std::process::exit(2);
            }
            if let Some(hex) = expected_chunk_root.as_deref() {
                if hex.len() != 64 || hex_decode(hex).is_none() {
                    eprintln!("invalid --expected-chunk-root");
                    std::process::exit(2);
                }
            }
            if let Some(hex) = expected_sha256.as_deref() {
                if hex.len() != 64 || hex_decode(hex).is_none() {
                    eprintln!("invalid --expected-sha256");
                    std::process::exit(2);
                }
            }
            cmd_verify_prefix(
                target,
                psize,
                chunk_size,
                expected_chunk_root.as_deref(),
                expected_sha256.as_deref(),
                require_trailing_newline,
                threads,
            )
        }
        _ => {
            eprintln!("unknown subcommand: {}", subcmd);
            std::process::exit(2);
        }
    };

    if let Err(e) = res {
        eprintln!("qwen-session-scan: {}", e);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RecordingWriter {
        buf: Vec<u8>,
        flushed_frames: Vec<String>,
    }

    impl RecordingWriter {
        fn new() -> Self {
            Self {
                buf: Vec::new(),
                flushed_frames: Vec::new(),
            }
        }
    }

    impl Write for RecordingWriter {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.buf.extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            self.flushed_frames
                .push(String::from_utf8(std::mem::take(&mut self.buf)).unwrap());
            Ok(())
        }
    }

    #[test]
    fn emit_usage_file_result_flushes_every_frame() {
        let mut recorder = RecordingWriter::new();
        let mut buffered = BufWriter::with_capacity(64 * 1024, &mut recorder);
        let fixtures = [
            UsageFileResult::Empty { idx: 0 },
            UsageFileResult::Skip { idx: 1 },
            UsageFileResult::Fallback { idx: 2 },
            UsageFileResult::Ok {
                idx: 3,
                header: UsageHeader {
                    session_id: "s1".to_string(),
                    cwd: "/proj".to_string(),
                    timestamp: Some("2026-12-01T10:00:00.000Z".to_string()),
                },
                end_timestamp: Some("2026-12-01T10:01:00.000Z".to_string()),
                last_ts_fallback: Some("2026-12-01T10:01:00.000Z".to_string()),
                accum: FileUsageAccum::default(),
                omit_exec_ids: false,
            },
        ];

        for res in &fixtures {
            emit_usage_file_result(&mut buffered, res, None).unwrap();
        }
        drop(buffered);

        assert_eq!(recorder.flushed_frames.len(), fixtures.len());
        assert_eq!(
            recorder.flushed_frames[0],
            "{\"type\":\"file\",\"idx\":0,\"status\":\"empty\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[1],
            "{\"type\":\"file\",\"idx\":1,\"status\":\"skip\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[2],
            "{\"type\":\"file\",\"idx\":2,\"status\":\"fallback\"}\n"
        );
        assert!(
            recorder.flushed_frames[3].starts_with("{\"type\":\"file\",\"idx\":3,\"status\":\"ok\"")
                && recorder.flushed_frames[3].ends_with('\n')
        );
    }

    #[test]
    fn ledger_chunk_accum_get_mut_preserves_order_and_merges_cleanly() {
        let shared = SharedLedgerBudgets::new();
        let make_row = |day: &str, model: &str, sid: &str, tokens: f64| LedgerParsedRow {
            execution_id: Some("ex".to_string()),
            local_date: day.to_string(),
            session_id: sid.to_string(),
            model: model.to_string(),
            auth_type: "openai".to_string(),
            input_tokens: tokens,
            output_tokens: 0.0,
            cached_tokens: 0.0,
            thoughts_tokens: 0.0,
            total_tokens: tokens,
            api_duration_ms: 1.0,
            #[cfg(unix)]
            needs_sequential_resum: false,
        };

        let mut a = LedgerChunkAccum::default();
        a.add_record(make_row("2026-12-02", "z", "s1", 10.0), b"{}", &shared);
        a.add_record(make_row("2026-12-02", "a", "s1", 5.0), b"{}", &shared);
        // Repeat hit on existing day/model/session
        a.add_record(make_row("2026-12-02", "z", "s1", 7.0), b"{}", &shared);

        assert_eq!(a.day_order, vec!["2026-12-02"]);
        assert_eq!(a.days["2026-12-02"].model_order, vec!["z", "a"]);
        assert_eq!(a.days["2026-12-02"].models["z"].input_tokens, 17.0);
        assert_eq!(a.days["2026-12-02"].models["z"].requests, 2.0);
        assert_eq!(a.days["2026-12-02"].models["z"].session_ids.len(), 1);

        #[cfg(unix)]
        {
            let mut b = LedgerChunkAccum::default();
            // Existing day with both existing model ("a") and new model ("m"), plus new earlier day
            b.add_record(make_row("2026-12-02", "m", "s2", 3.0), b"{}", &shared);
            b.add_record(make_row("2026-12-02", "a", "s2", 4.0), b"{}", &shared);
            b.add_record(make_row("2026-12-01", "k", "s3", 9.0), b"{}", &shared);

            a.merge_from(b);
            assert_eq!(a.day_order, vec!["2026-12-02", "2026-12-01"]);
            assert_eq!(a.days["2026-12-02"].model_order, vec!["z", "a", "m"]);
            assert_eq!(a.days["2026-12-02"].models["a"].input_tokens, 9.0);
            assert_eq!(a.days["2026-12-02"].models["a"].session_ids.len(), 2);
            assert_eq!(a.days["2026-12-02"].models["m"].input_tokens, 3.0);
            assert_eq!(a.days["2026-12-01"].model_order, vec!["k"]);
            assert_eq!(a.days["2026-12-01"].models["k"].input_tokens, 9.0);
        }
    }

    #[test]
    fn depth1_rejects_bracket_open_at_root_close() {
        // `clean_close` must require bracket == 0: a root object closed while a
        // bracket is still open is malformed, and JS falls back on it.
        assert!(scan_usage_line_fast(br#"{"a":[1}"#, false).is_err());
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a":[1}"#),
            ForkCheck::Fallback
        ));
        assert!(!verify_disqualified_tail(br#""x":[1}"#, 4));
    }

    #[test]
    fn depth1_rejects_stray_close_bracket() {
        // A `]` with no bracket open must bail rather than underflow the depth.
        // The fork fixture keeps the key's framing valid and re-opens a bracket
        // afterwards, so a wrapping decrement would land back at zero and pass
        // `clean_close` — only the stray-`]` guard rejects this line.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a"]:[1}"#),
            ForkCheck::Fallback
        ));
        assert!(scan_usage_line_fast(br#"{"a"]:[}"#, false).is_err());
        assert!(!verify_disqualified_tail(br#""a"]:[}"#, 3));
    }

    #[test]
    fn depth1_rejects_stray_close_bracket_without_reopen() {
        // The fixtures above re-open a bracket, so `clean_close` rejects them
        // even when the stray-`]` bail is skipped instead of underflowing.
        // With no bracket left open the walk reaches a clean close, so only
        // the bail itself rejects these lines.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a"]:1}"#),
            ForkCheck::Fallback
        ));
        assert!(scan_usage_line_fast(br#"{"a"]:1}"#, false).is_err());
        assert!(!verify_disqualified_tail(br#""a"]:1}"#, 3));
    }

    #[test]
    fn shared_string_scan_skips_the_escaped_byte() {
        // An escaped quote inside a value must not close the token: skipping
        // only the backslash would read it as the closing quote and desync
        // every later token on the line. Pinned through both callers of the
        // shared scan — since #19618 the usage walk has its own scan, so a
        // fixture routed only through it would leave the helper unpinned.
        assert!(matches!(
            line_fork_check(br#"{"text":"a\"b","forkedFrom":"p"}"#),
            ForkCheck::Forked
        ));
        assert!(!verify_disqualified_tail(br#""subtype":"x","a\"b":1}"#, 13));
        // An escaped top-level key is rejected even when it is not `type`.
        assert!(!verify_disqualified_tail(br#""subtype":"x","a\u0062":1}"#, 13));
        assert_eq!(
            scan_usage_line_fast(br#"{"type":"user","text":"a\"b","timestamp":"t"}"#, false),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("t".to_string()),
                row_ts_differs: false,
            })
        );
    }

    #[test]
    fn shared_scan_callers_pin_none_mapping_and_key_consumption() {
        // The two callers of the shared scan each wire two things the helper
        // cannot pin for them: what an unterminated string maps to, and the
        // key-consumption reset. Without these a `None => Forked` / `None =>
        // true` mapping, or a dropped reset, keeps the whole suite green.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","x":"y}"#),
            ForkCheck::Fallback
        ));
        assert!(!verify_disqualified_tail(br#""subtype":"x","x":"y}"#, 13));
        // A value that spells a key must not be read as one: the reset is what
        // disarms key position after the preceding key was consumed.
        assert!(matches!(
            line_fork_check(br#"{"text":"forkedFrom","forkedFrom":"p"}"#),
            ForkCheck::Forked
        ));
        assert!(verify_disqualified_tail(br#""subtype":"x","k":"type"}"#, 13));
    }

    #[test]
    fn comma_only_arms_a_key_at_depth_one() {
        // A comma inside a nested object must not arm key position: the
        // depth-1 `"timestamp"` that follows a missing comma has to stay a
        // non-key string and fall back, not be parsed as a top-level key.
        assert!(
            scan_usage_line_fast(br#"{"payload":{"a":1,"b":2} "timestamp":"t"}"#, false).is_err()
        );
    }

    #[test]
    fn disqualified_tail_accepts_clean_and_rejects_glued() {
        // The caller's own close wiring, not just the shared predicate: a clean
        // tail must be accepted (this is the ~95% fast path the function exists
        // for), a glued tail must be rejected so JS keeps the second record, and
        // a duplicate top-level `type` must be rejected as an override.
        // Offsets start right after the disqualified `"subtype":"x"` value.
        assert!(verify_disqualified_tail(br#""subtype":"x","message":{"a":1}}"#, 13));
        assert!(!verify_disqualified_tail(br#""subtype":"x"}{"type":"user"}"#, 13));
        assert!(!verify_disqualified_tail(br#""subtype":"x","type":"user"}"#, 13));
        // The walk starts right after a value, so `expect_key` must begin false.
        // On a malformed missing-comma tail the next string is therefore not a
        // key and the duplicate-`type` check does not fire. This pins the
        // behaviour the refactor preserves, not a claim that accepting such a
        // tail is desirable; changing it is a separate question.
        assert!(verify_disqualified_tail(br#""subtype":"x" "type":"user"}"#, 13));
    }

    #[test]
    fn depth_one_excludes_strings_inside_a_top_level_array() {
        // `at_depth1` must require bracket == 0 as well as brace == 1: a
        // `"timestamp"` string sitting inside a top-level array is not a
        // depth-1 token, so it must not reach the corrupt-key fallback.
        assert!(scan_usage_line_fast(br#"{"a":["timestamp":1]}"#, false).is_ok());
    }

    #[test]
    fn key_position_requires_depth_one_not_a_nested_open() {
        // `expect_key` stays armed across `{` and `[`, so `at_key` must test the
        // depth itself: a key-shaped token inside a nested open is not a
        // top-level key. Both of its depth conjuncts are load-bearing here.
        assert!(matches!(
            line_fork_check(br#"{[,"forkedFrom":"p"]}"#),
            ForkCheck::Fallback
        ));
        assert_eq!(
            scan_usage_line_fast(br#"{{"timestamp":"t"}}"#, false),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: None,
                row_ts_differs: true,
            })
        );
        assert_eq!(
            scan_usage_line_fast(br#"{"a":1,["timestamp":"t"]}"#, false),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: None,
                row_ts_differs: true,
            })
        );
    }

    #[test]
    fn comma_inside_a_top_level_array_does_not_arm_a_key() {
        // The comma arm needs its bracket conjunct as well as its brace one:
        // a comma inside a top-level array must not arm key position, or the
        // missing-comma `"timestamp"` after the array would be parsed as a
        // top-level key instead of falling back.
        assert!(
            scan_usage_line_fast(br#"{"a":["x","y"] "timestamp":"t"}"#, false).is_err()
        );
    }

    #[test]
    fn fork_check_matches_js_depth_one_rule() {
        // No raw substring -> Clean (the common fast path).
        assert!(matches!(
            line_fork_check(br#"{"type":"user","timestamp":"t"}"#),
            ForkCheck::Clean
        ));
        // Raw top-level key, string or object value -> Forked (JS drops the row).
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"parent","type":"user"}"#),
            ForkCheck::Forked
        ));
        assert!(matches!(
            line_fork_check(br#"{"type":"user","forkedFrom":{"sessionId":"p"}}"#),
            ForkCheck::Forked
        ));
        // Nested payload key -> Fallback (JS keeps + re-stringifies the row).
        assert!(matches!(
            line_fork_check(br#"{"payload":{"forkedFrom":"p"}}"#),
            ForkCheck::Fallback
        ));
        // Escaped \"forkedFrom\" inside a string value is NOT a contiguous raw
        // substring (a backslash sits between the word and the closing quote),
        // so JS line.includes('"forkedFrom"') is false and the row is kept raw:
        // Clean, exactly like JS.
        assert!(matches!(
            line_fork_check(r#"{"text":"quote \"forkedFrom\" here"}"#.as_bytes()),
            ForkCheck::Clean
        ));
        // Glued objects in either order -> Fallback (JS recovers the non-forked record).
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p"}{"type":"user"}"#),
            ForkCheck::Fallback
        ));
        assert!(matches!(
            line_fork_check(br#"{"type":"user"}{"forkedFrom":"p"}"#),
            ForkCheck::Fallback
        ));
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p"} {"type":"user"}"#),
            ForkCheck::Fallback
        ));
        // Malformed / unterminated / missing delimiters -> Fallback.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p""#),
            ForkCheck::Fallback
        ));
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom","timestamp":"2026-01-01T00:00:00.000Z"}"#),
            ForkCheck::Fallback
        ));
        assert!(matches!(
            line_fork_check(br#"{"a":1, x "forkedFrom":"p"}"#),
            ForkCheck::Fallback
        ));
    }

    #[test]
    fn first_timestamp_field_mirrors_js_raw_first_match() {
        let ts = |b: &[u8]| first_timestamp_field(b).unwrap();
        assert_eq!(
            ts(br#"{"timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Some("2026-01-01T00:00:00.000Z".to_string())
        );
        // A nested payload timestamp BEFORE the top-level one wins (depth-blind).
        assert_eq!(
            ts(br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Some("2020-01-01T00:00:00.000Z".to_string())
        );
        // Escaped \"timestamp\" inside a string is not a match (backslash before colon).
        assert_eq!(
            ts(r#"{"text":"\"timestamp\":\"2020\"","timestamp":"2026-01-01T00:00:00.000Z"}"#.as_bytes()),
            Some("2026-01-01T00:00:00.000Z".to_string())
        );
        // Non-string top-level value is skipped; the next string match wins.
        assert_eq!(
            ts(br#"{"timestamp":123,"payload":{"timestamp":"2020-01-01T00:00:00.000Z"}}"#),
            Some("2020-01-01T00:00:00.000Z".to_string())
        );
        // Spaces/tabs around the colon are tolerated.
        assert_eq!(
            ts(br#"{"timestamp" : "2026-01-01T00:00:00.000Z"}"#),
            Some("2026-01-01T00:00:00.000Z".to_string())
        );
        assert_eq!(ts(br#"{"type":"user"}"#), None);
        // Invalid escape in the first raw match must return Err (so the file
        // falls back to JS rather than advancing to a later top-level timestamp).
        assert!(first_timestamp_field(
            br#"{"payload":{"timestamp":"\qbad"},"timestamp":"2026-01-01T00:00:00.000Z"}"#
        )
        .is_err());
    }

    #[test]
    fn non_telemetry_accepts_nested_timestamp_but_keeps_structural_end() {
        let scan = |b: &[u8]| scan_usage_line_fast(b, false);
        // Common line: top-level ts is the first match -> row_ts_differs = false,
        // so the caller skips the extra raw scan.
        assert_eq!(
            scan(br#"{"type":"user","timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: false,
            })
        );
        assert_eq!(
            scan(br#"{"type":"user"}"#),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: None,
                row_ts_differs: false,
            })
        );
        // Nested-before-top: accepted; returns the TOP-LEVEL ts for the end
        // timestamp and flags that the raw row time differs.
        assert_eq!(
            scan(
                br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"timestamp":"2026-01-01T00:00:00.000Z"}"#
            ),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: true,
            })
        );
        // Nested-only (no top-level ts): accepted with None, raw row time differs.
        assert_eq!(
            scan(br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"}}"#),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: None,
                row_ts_differs: true,
            })
        );
        // Top-level subtype: "ui_telemetry" routes straight to telemetry parsing.
        assert_eq!(
            scan(br#"{"type":"system","subtype":"ui_telemetry","timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Ok(FastUsageLine::NeedsTelemetry)
        );
        // Nested "ui_telemetry" string inside non-telemetry payload stays fast.
        assert_eq!(
            scan(br#"{"type":"user","text":"mentions \"ui_telemetry\"","timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: false,
            })
        );
        // Top-level forkedFrom detected when check_top_forked=true, nested ignored.
        assert_eq!(
            scan_usage_line_fast(
                br#"{"forkedFrom":"parent","type":"user","timestamp":"2026-01-01T00:00:00.000Z"}"#,
                true
            ),
            Ok(FastUsageLine::Forked)
        );
        assert_eq!(
            scan_usage_line_fast(
                br#"{"payload":{"forkedFrom":"parent"},"timestamp":"2026-01-01T00:00:00.000Z"}"#,
                true
            ),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: false,
            })
        );
        // Raw UTF-8 U+2028 / U+2029 inside string triggers fail-closed fallback.
        assert!(scan("{\"text\":\"a\u{2028}b\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}".as_bytes()).is_err());
        assert!(scan("{\"text\":\"a\u{2029}b\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}".as_bytes()).is_err());
        // Preserved fail-closed rejections.
        assert!(scan(
            br#"{"timestamp":"2026-01-01T00:00:00.000Z","timestamp":"2027-01-01T00:00:00.000Z"}"#
        )
        .is_err()); // duplicate top-level timestamp (JSON.parse last-wins divergence)
        assert!(scan(
            r#"{"timest\u0061mp":"2026-01-01T00:00:00.000Z"}"#.as_bytes()
        )
        .is_err()); // escaped top-level key
        assert!(scan(
            br#"{"timestamp":"2026-01-01T00:00:00.000Z"}{"type":"user"}"#
        )
        .is_err()); // glued objects
        // Corrupt <=64 KiB line with nested-before-top timestamp must fail closed
        // so JS parseLineTolerant decides endTs vs lastTsFallback.
        assert!(scan(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"timestamp":"2026-01-01T00:00:00.000Z",}"#
        )
        .is_err()); // trailing comma
        // Missing comma before depth-1 `"timestamp":` must fail closed to match
        // JS extractLastTopLevelTimestamp (including after `"subtype"` value).
        assert!(scan(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"} "timestamp":"2026-01-01T00:00:00.000Z"}"#
        )
        .is_err());
        assert!(scan(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"subtype":"timestamp":"2026-01-01T00:00:00.000Z"}"#
        )
        .is_err());
        // Valid `"subtype":"timestamp",` (followed by `,`, not `:`) stays accepted.
        assert_eq!(
            scan(br#"{"subtype":"timestamp","timestamp":"2026-01-01T00:00:00.000Z"}"#),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: true,
            })
        );
    }

    #[test]
    fn write_usage_file_result_compresses_and_omits_execution_ids() {
        let render = |accum: FileUsageAccum, omit: bool| -> String {
            let res = UsageFileResult::Ok {
                idx: 0,
                header: UsageHeader {
                    session_id: "s1".to_string(),
                    cwd: "/proj".to_string(),
                    timestamp: Some("2026-12-01T10:00:00.000Z".to_string()),
                },
                end_timestamp: Some("2026-12-01T10:01:00.000Z".to_string()),
                last_ts_fallback: Some("2026-12-01T10:01:00.000Z".to_string()),
                accum,
                omit_exec_ids: omit,
            };
            let mut buf = Vec::new();
            write_usage_file_result(&mut buf, &res, None).unwrap();
            String::from_utf8(buf).unwrap()
        };

        // All successful -> emits allExecutionIdsSuccessful instead of duplicating IDs.
        let mut all_ok = FileUsageAccum::default();
        all_ok.record_execution_id(Some("a"), true);
        all_ok.record_execution_id(Some("b"), true);
        let out_ok = render(all_ok, false);
        assert!(out_ok.contains("\"requestExecutionIds\":[\"a\",\"b\"]"));
        assert!(out_ok.contains("\"allExecutionIdsSuccessful\":true"));
        assert!(!out_ok.contains("\"successfulRequestExecutionIds\""));
        assert!(!out_ok.contains("\"failedRequestExecutionIds\""));

        // Few failures -> emits compact failedRequestExecutionIds delta.
        let mut few_err = FileUsageAccum::default();
        few_err.record_execution_id(Some("a"), true);
        few_err.record_execution_id(Some("b"), true);
        few_err.record_execution_id(Some("c"), false);
        let out_few = render(few_err, false);
        assert!(out_few.contains("\"requestExecutionIds\":[\"a\",\"b\",\"c\"]"));
        assert!(out_few.contains("\"failedRequestExecutionIds\":[\"c\"]"));
        assert!(!out_few.contains("\"successfulRequestExecutionIds\""));

        // Majority failures -> emits compact successfulRequestExecutionIds.
        let mut many_err = FileUsageAccum::default();
        many_err.record_execution_id(Some("a"), true);
        many_err.record_execution_id(Some("b"), false);
        many_err.record_execution_id(Some("c"), false);
        let out_many = render(many_err, false);
        assert!(out_many.contains("\"requestExecutionIds\":[\"a\",\"b\",\"c\"]"));
        assert!(out_many.contains("\"successfulRequestExecutionIds\":[\"a\"]"));
        assert!(!out_many.contains("\"failedRequestExecutionIds\""));

        // Omitted -> emits executionIdsOmitted flag only, plus 1-bit
        // hasRequestExecutionIds when at least one non-empty execution_id was seen.
        let out_omit_empty = render(FileUsageAccum::default(), true);
        assert!(out_omit_empty.contains("\"executionIdsOmitted\":true"));
        assert!(!out_omit_empty.contains("\"hasRequestExecutionIds\""));
        assert!(!out_omit_empty.contains("\"requestExecutionIds\""));

        let mut omit_with_id = FileUsageAccum::default();
        omit_with_id.seen_exec_id_events = 3;
        let out_omit_id = render(omit_with_id, true);
        assert!(out_omit_id.contains("\"executionIdsOmitted\":true"));
        assert!(out_omit_id.contains("\"hasRequestExecutionIds\":true"));
        assert!(!out_omit_id.contains("\"requestExecutionIds\""));
    }

    #[test]
    fn parse_usage_discovery_manifest_parses_all_directives() {
        let m = parse_usage_discovery_manifest(
            "S\tsid-1\nK\tsid-2\nD\tsid-3\nE\t/p/exempt.jsonl\nA\t/p/after.jsonl\t123456\nC\t/p/exact.jsonl\t4096\t1700000000\t123456789\nC\t/p/ms.jsonl\t1024\t1700000000123.5\n",
        );
        assert!(m.selected_sessions.contains("sid-1"));
        assert!(m.keep_exec_id_sessions.contains("sid-2"));
        assert!(m.deferred_sessions.contains("sid-3"));
        assert!(m.exempt_paths.contains("/p/exempt.jsonl"));
        assert_eq!(m.after_ms_by_path.get("/p/after.jsonl"), Some(&123456));
        let exact = m.cached_fingerprints.get("/p/exact.jsonl").unwrap();
        assert_eq!(exact.size, 4096);
        assert!(matches!(
            exact.mtime,
            CachedMtime::Exact {
                secs: 1700000000,
                nanos: 123456789
            }
        ));
        let ms = m.cached_fingerprints.get("/p/ms.jsonl").unwrap();
        assert_eq!(ms.size, 1024);
        assert!(matches!(ms.mtime, CachedMtime::Ms(v) if v == 1700000000123.5));
    }

    #[test]
    fn emit_pr_command_file_result_flushes_every_frame() {
        let mut recorder = RecordingWriter::new();
        let mut buffered = BufWriter::with_capacity(64 * 1024, &mut recorder);
        let fixtures = [
            PrCommandFileResult::Skip { idx: 0 },
            PrCommandFileResult::Fallback { idx: 1 },
            PrCommandFileResult::Ok {
                idx: 2,
                prompts: vec![
                    "/review 19321".to_string(),
                    "/verify-pr #42 \"quoted\" \\path\nline2".to_string(),
                ],
            },
        ];
        for res in &fixtures {
            emit_pr_command_file_result(&mut buffered, res).unwrap();
        }
        drop(buffered);

        assert_eq!(recorder.flushed_frames.len(), fixtures.len());
        assert_eq!(
            recorder.flushed_frames[0],
            "{\"type\":\"file\",\"idx\":0,\"status\":\"skip\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[1],
            "{\"type\":\"file\",\"idx\":1,\"status\":\"fallback\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[2],
            "{\"type\":\"file\",\"idx\":2,\"status\":\"ok\",\"prompts\":[\"/review 19321\",\"/verify-pr #42 \\\"quoted\\\" \\\\path\\nline2\"]}\n"
        );
    }

    #[test]
    fn extract_pr_command_prompt_handles_user_system_falsy_fn_resp_and_guards() {
        // system slash_command invocation + negative subtype/phase guards
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 123"}}"#
            ),
            Ok(Some("/review 123".to_string()))
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"other","systemPayload":{"phase":"invocation","rawCommand":"/review 123"}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"result","rawCommand":"/review 123"}}"#
            ),
            Ok(None)
        );
        // user parts[0] with BOM leading whitespace and all JS-falsy / JS-truthy functionResponse variants
        assert_eq!(
            extract_pr_command_prompt(
                "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"\u{feff} /verify-pr 99\",\"functionResponse\":null},{\"text\":\"/review 888\"}]}}".as_bytes()
            ),
            Ok(Some("\u{feff} /verify-pr 99".to_string()))
        );
        for falsy in ["null", "false", "0", "-0", "\"\""] {
            let line = format!(
                "{{\"type\":\"user\",\"message\":{{\"parts\":[{{\"functionResponse\":{falsy},\"text\":\"/review 555\"}}]}}}}"
            );
            assert_eq!(
                extract_pr_command_prompt(line.as_bytes()),
                Ok(Some("/review 555".to_string())),
                "falsy functionResponse={falsy} must keep prompt"
            );
        }
        for truthy in ["true", "1", "\"x\"", "[]", "{\"id\":\"1\"}"] {
            let line = format!(
                "{{\"type\":\"user\",\"message\":{{\"parts\":[{{\"functionResponse\":{truthy},\"text\":\"/review 555\"}}]}}}}"
            );
            assert_eq!(
                extract_pr_command_prompt(line.as_bytes()),
                Ok(None),
                "truthy functionResponse={truthy} must drop prompt"
            );
        }
        // assistant / tool prose quoting /review is skipped
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"assistant","message":{"parts":[{"text":"/review 123"}]}}"#
            ),
            Ok(None)
        );
        // truncated syntax error is skipped cleanly
        assert_eq!(
            extract_pr_command_prompt(br#"{"type":"user","message":{"parts":[{"text":"/review 123""#),
            Ok(None)
        );
        // U+0085 (NEL) is NOT JS \s and must NOT be stripped before /review
        assert_eq!(
            extract_pr_command_prompt(
                "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"\u{0085}/review 123\"}]}}".as_bytes()
            ),
            Ok(None)
        );
        // duplicate top-level & nested keys (including last-occurrence non-matching type) escalate to fallback
        for dup_line in [
            r#"{"type":"assistant","type":"user","message":{"parts":[{"text":"/review 123"}]}}"#,
            r#"{"type":"user","message":{"parts":[{"text":"/review 7","text":null}]}}"#,
            r#"{"type":"user","message":{"parts":[{"text":"/review 7"}],"parts":null}}"#,
            r#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 7","rawCommand":null}}"#,
            r#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","phase":null,"rawCommand":"/review 7"}}"#,
        ] {
            assert_eq!(
                extract_pr_command_prompt(dup_line.as_bytes()),
                Err(()),
                "duplicate key line must escalate to fallback: {dup_line}"
            );
        }
        // message.parts object with "0" key escalates to fail-closed fallback (JS parts?.[0])
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":{"0":{"text":"/review 122"}}}}"#
            ),
            Err(())
        );
        // trailing commas at every object level are rejected as invalid JSON (Ok(None), matching JSON.parse)
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123"}]},}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123"}],}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123",}]}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 123",}}"#
            ),
            Ok(None)
        );
    }

    #[test]
    fn scan_one_pr_command_file_flushes_unterminated_eof_record() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-pr-cmd-eof-test-{}.jsonl",
            std::process::id()
        ));
        let content = concat!(
            "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"/review 4001\"}]}}\n",
            "{\"type\":\"system\",\"subtype\":\"slash_command\",\"systemPayload\":{\"phase\":\"invocation\",\"rawCommand\":\"/verify-pr 4002\"}}"
        );
        fs::write(&tmp, content).unwrap();
        let stop = AtomicBool::new(false);
        let mut read_buf = vec![0u8; PR_CMD_READ_BUF_SIZE];
        let mut line_buf = Vec::new();
        let res = scan_one_pr_command_file(0, tmp.to_str().unwrap(), &stop, &mut read_buf, &mut line_buf);
        let _ = fs::remove_file(&tmp);
        match res {
            PrCommandFileResult::Ok { idx, prompts } => {
                assert_eq!(idx, 0);
                assert_eq!(
                    prompts,
                    vec!["/review 4001".to_string(), "/verify-pr 4002".to_string()]
                );
            }
            _ => panic!("expected Ok with unterminated EOF record"),
        }
    }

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

    #[test]
    fn query_prefilter_unicode_invariants_and_simd_swar_scalar_parity() {
        // 1. Exhaustive Unicode invariant check across all valid Rust scalar values.
        for cp in 0u32..=0x10FFFF {
            let Some(ch) = char::from_u32(cp) else {
                continue;
            };
            let folded: String = ch
                .to_lowercase()
                .map(|c| if c == 'ς' { 'σ' } else { c })
                .collect();
            let mut orig_buf = [0u8; 4];
            let orig = ch.encode_utf8(&mut orig_buf);
            if folded.as_str() == &*orig {
                continue;
            }
            // Skip standard ASCII A..Z -> a..z.
            if ch.is_ascii_uppercase() && folded.len() == 1 && folded.as_bytes()[0] == (ch as u8) + 32
            {
                continue;
            }
            for fc in folded.chars() {
                if is_safe_prefilter_char(fc) {
                    assert!(
                        (ch == '\u{0130}' && fc == 'i') || (ch == '\u{212A}' && fc == 'k'),
                        "unexpected non-standard case-fold collision: U+{cp:04X} -> '{fc}' (U+{:04X})",
                        fc as u32
                    );
                }
            }
        }

        // 2. Parity across AVX2, SWAR, and scalar at every byte offset 0..80.
        let queries = [
            "a",
            "9",
            "i",
            "k",
            "verify-pr",
            "check",
            "fix issue",
            "过载诊断",
            "🚀",
        ];
        for q in queries {
            let folded = normalize_search_query(q);
            let pf = QueryPrefilter::from_folded_query(&folded);
            let QueryPrefilter::Needle {
                ref bytes,
                ref is_alpha,
                anchor0,
                has_i,
                has_k,
                ..
            } = pf
            else {
                panic!("expected Needle prefilter for query {q}");
            };

            let triggers: Vec<Vec<u8>> = {
                let mut v = vec![
                    bytes.clone(),
                    bytes
                        .iter()
                        .enumerate()
                        .map(|(j, &b)| if is_alpha[j] { b.to_ascii_uppercase() } else { b })
                        .collect(),
                    b"\\u".to_vec(),
                ];
                let expected_has_i = bytes.contains(&b'i');
                let expected_has_k = bytes.contains(&b'k');
                assert_eq!(has_i, expected_has_i, "has_i mismatch for query {q}");
                assert_eq!(has_k, expected_has_k, "has_k mismatch for query {q}");
                if expected_has_i {
                    v.push(vec![0xC4, 0xB0]); // İ
                }
                if expected_has_k {
                    v.push(vec![0xE2, 0x84, 0xAA]); // K
                }
                v
            };

            // Negative control (no trigger at all).
            let neg = vec![b' '; 96];
            assert!(!prefilter_may_match_scalar(&neg, bytes, is_alpha, has_i, has_k));
            assert!(!prefilter_may_match_swar(&neg, bytes, is_alpha, anchor0, has_i, has_k));
            #[cfg(target_arch = "x86_64")]
            if std::is_x86_feature_detected!("avx2") {
                assert!(!unsafe {
                    prefilter_may_match_avx2(&neg, bytes, is_alpha, anchor0, has_i, has_k)
                });
            }

            // Positive placement across 8-byte SWAR & 32-byte AVX2 boundaries.
            for trig in &triggers {
                for off in 0..=80usize {
                    let mut hay = vec![b' '; 96];
                    hay[off..off + trig.len()].copy_from_slice(trig);
                    assert!(
                        prefilter_may_match_scalar(&hay, bytes, is_alpha, has_i, has_k),
                        "scalar miss for q={q} off={off}"
                    );
                    assert!(
                        prefilter_may_match_swar(&hay, bytes, is_alpha, anchor0, has_i, has_k),
                        "swar miss for q={q} off={off}"
                    );
                    #[cfg(target_arch = "x86_64")]
                    if std::is_x86_feature_detected!("avx2") {
                        assert!(
                            unsafe {
                                prefilter_may_match_avx2(
                                    &hay, bytes, is_alpha, anchor0, has_i, has_k,
                                )
                            },
                            "avx2 miss for q={q} off={off}"
                        );
                    }
                }
                // Boundary split test for every split point inside trig.
                for split in 1..trig.len() {
                    let mut pfx = vec![b' '; 40];
                    pfx.extend_from_slice(&trig[..split]);
                    let mut sfx = trig[split..].to_vec();
                    sfx.extend_from_slice(&[b' '; 40]);
                    assert!(
                        pf.boundary_may_match(&pfx, &sfx),
                        "boundary_may_match miss for q={q} split={split}"
                    );
                }
            }
        }

        // Case-foldable non-ASCII query falls back cleanly to QueryPrefilter::None.
        assert!(!QueryPrefilter::from_folded_query(&normalize_search_query("οδυσσευς")).is_active());
    }

    #[test]
    fn tail_may_override_or_glue_simd_swar_parity() {
        let cases: &[(&[u8], bool)] = &[
            (br#","subtype":"attribution_snapshot","systemPayload":{"type":"attribution-snapshot"}}"#, false),
            (br#","message":{"role":"user","parts":[{"functionResponse":{"name":"read"}}]}}"#, false),
            (br#","x":"esc \u0075ser"}"#, true),
            (br#","type":"user"}"#, true),
            (br#","type":"assistant"}"#, true),
            (br#","role":"user","type":"nested"}"#, true),
            (br#","type":"nested","role":"assistant"}"#, true),
        ];
        for (base, expected) in cases {
            for pad in 0..=40usize {
                let mut tail = vec![b' '; pad];
                tail.extend_from_slice(base);
                tail.extend_from_slice(&[b' '; 40]);
                assert_eq!(
                    tail_may_override_or_glue_swar(&tail),
                    *expected,
                    "swar mismatch pad={pad} base={}",
                    String::from_utf8_lossy(base)
                );
                #[cfg(target_arch = "x86_64")]
                if std::is_x86_feature_detected!("avx2") {
                    assert_eq!(
                        unsafe { tail_may_override_or_glue_avx2(&tail) },
                        *expected,
                        "avx2 mismatch pad={pad} base={}",
                        String::from_utf8_lossy(base)
                    );
                }
            }
        }
    }

    #[test]
    fn parse_search_text_value_lone_surrogates_and_truncated_line_check() {
        let mut folded_buf = String::new();
        let line = br#"{"type":"assistant","sessionId":"s1","cwd":"/tmp","message":{"parts":[{"text":"pre\uD800\u0061fter\uDC00\uD83D\uDE80tail"}]}}"#;
        let rec = parse_search_record(line).ok().unwrap();
        assert!(search_record_matches(&rec, "pre", &mut folded_buf).unwrap());
        assert!(search_record_matches(&rec, "after", &mut folded_buf).unwrap());
        assert!(search_record_matches(&rec, "🚀tail", &mut folded_buf).unwrap());
        assert!(!search_record_matches(&rec, "preafter", &mut folded_buf).unwrap());
        assert!(!search_record_matches(&rec, "after🚀", &mut folded_buf).unwrap());

        // Lone surrogate inside a user hook-context part escalates to Err(()) fallback.
        let hook_line = br#"{"type":"user","sessionId":"s1","cwd":"/tmp","message":{"parts":[{"text":"hi"},{"text":"<qwen:user-prompt-submit-context>\nbody\uD800\n</qwen:user-prompt-submit-context>"}]}}"#;
        let hook_rec = parse_search_record(hook_line).ok().unwrap();
        assert!(search_record_matches(&hook_rec, "hi", &mut folded_buf).is_err());

        // Truncated vs complete/glued line detection.
        assert!(!line_has_complete_top_level_object(br#"{"uuid":"1","text":"unterminated"#));
        assert!(!line_has_complete_top_level_object(br#"{"a":{"b":1}"#));
        assert!(!line_has_complete_top_level_object(br#""just a string""#));
        assert!(!line_has_complete_top_level_object(br#"[1, 2, 3]"#));
        assert!(line_has_complete_top_level_object(br#"{"a":1}{"b":2}"#));
        assert!(line_has_complete_top_level_object(br#"}GARBAGE{"type":"user"}"#));
        assert!(!line_has_complete_top_level_object(br#"{"a":"}"#));
        assert!(line_has_complete_top_level_object(br#"{"a":"}"}"#));
    }

    #[cfg(unix)]
    #[test]
    fn align_chunk_start_unix_partitions_lf_crlf_cr_and_giant_lines_exactly() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-search-align-test-{}.jsonl",
            std::process::id()
        ));
        // Mix of \n, \r\n, standalone \r, blank lines, a giant line spanning >2 chunks, and no final newline.
        let data = format!(
            "line0\nline1\r\nline2\rline3\r\n{}\nline5\r\n\nline7",
            "x".repeat(220)
        );
        fs::write(&tmp, data.as_bytes()).unwrap();
        let file = File::open(&tmp).unwrap();
        let file_size = data.len() as u64;
        let _ = fs::remove_file(&tmp);

        // Compute authoritative sequential line starts.
        let mut expected_starts: Vec<u64> = Vec::new();
        {
            let b = data.as_bytes();
            let mut pos = 0usize;
            while pos < b.len() {
                expected_starts.push(pos as u64);
                let br = find_line_break(b, pos);
                if br >= b.len() {
                    break;
                }
                pos = if b[br] == b'\r' && br + 1 < b.len() && b[br + 1] == b'\n' {
                    br + 2
                } else {
                    br + 1
                };
            }
        }

        // Test every chunk size from 3 bytes up to 64 bytes (stress-testing split \r\n and multi-chunk lines).
        let mut scratch_buf = vec![0u8; 32];
        for chunk_size in 3u64..=64u64 {
            let mut visited: Vec<u64> = Vec::new();
            let num_chunks = (file_size + chunk_size - 1) / chunk_size;
            for c in 0..num_chunks {
                let nom_start = c * chunk_size;
                let nom_end = ((c + 1) * chunk_size).min(file_size);
                let aligned =
                    align_chunk_start_unix(&file, nom_start, nom_end, file_size, &mut scratch_buf)
                        .unwrap();
                let Some(mut pos) = aligned else {
                    continue;
                };
                let b = data.as_bytes();
                while pos < nom_end {
                    visited.push(pos);
                    let br = find_line_break(b, pos as usize);
                    if br >= b.len() {
                        break;
                    }
                    pos = if b[br] == b'\r' && br + 1 < b.len() && b[br + 1] == b'\n' {
                        (br + 2) as u64
                    } else {
                        (br + 1) as u64
                    };
                }
            }
            assert_eq!(
                visited, expected_starts,
                "partition mismatch at chunk_size={chunk_size}"
            );
        }
    }

    #[test]
    fn project_export_streams_active_chain_strips_internal_system_and_stitches_parents() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-project-export-basic-{}.jsonl",
            std::process::id()
        ));
        let sid = "11111111-1111-4111-8111-111111111111";
        let lines = [
            // index 0 on active chain: droppable internal system record; must stay emitted with cwd/gitBranch preserved and systemPayload stripped
            format!(
                r#"{{"uuid":"r0","parentUuid":null,"sessionId":"{sid}","timestamp":"2026-12-09T00:00:00.000Z","type":"system","subtype":"session_source","cwd":"/repo/app","gitBranch":"main","version":"0.29.6","provenance":"internal","systemPayload":{{"sourceType":"default","pad":"xxxx"}}}}"#
            ),
            // active user turn
            format!(
                r#"{{"uuid":"r1","parentUuid":"r0","sessionId":"{sid}","timestamp":"2026-12-09T00:00:01.000Z","type":"user","cwd":"/repo/app","gitBranch":"main","version":"0.29.6","provenance":"real_user","message":{{"role":"user","parts":[{{"text":"hello"}}]}}}}"#
            ),
            // off-chain rewound branch (must be dropped completely)
            format!(
                r#"{{"uuid":"dead1","parentUuid":"r1","sessionId":"{sid}","timestamp":"2026-12-09T00:00:02.000Z","type":"assistant","cwd":"/repo/app","message":{{"role":"model","parts":[{{"text":"abandoned"}}]}}}}"#
            ),
            // droppable internal system record on active chain (must be counted & omitted)
            format!(
                r#"{{"uuid":"sys_attr","parentUuid":"r1","sessionId":"{sid}","timestamp":"2026-12-09T00:00:03.000Z","type":"system","subtype":"attribution_snapshot","systemPayload":{{"snapshot":"huge"}}}}"#
            ),
            // another droppable internal system record on active chain
            format!(
                r#"{{"uuid":"sys_tel","parentUuid":"sys_attr","sessionId":"{sid}","timestamp":"2026-12-09T00:00:04.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{{"uiEvent":{{"event.name":"tick"}}}}}}"#
            ),
            // active assistant turn whose parentUuid must stitch back to r1; preserves backgroundTurn
            format!(
                r#"{{"uuid":"r2","parentUuid":"sys_tel","sessionId":"{sid}","timestamp":"2026-12-09T00:00:05.000Z","type":"assistant","cwd":"/repo/app","gitBranch":"main","backgroundTurn":{{"turnId":"bg-1"}},"message":{{"role":"model","parts":[{{"text":"world"}}]}}}}"#
            ),
            // non-conversation trailing side artifact (must not become active leaf)
            format!(
                r#"{{"uuid":"art1","parentUuid":"r2","sessionId":"{sid}","timestamp":"2026-12-09T00:00:06.000Z","type":"system","subtype":"session_artifact_event","systemPayload":{{"op":"add"}}}}"#
            ),
        ];
        fs::write(&tmp, lines.join("\n") + "\n").unwrap();

        let mut out = Vec::new();
        run_project_export(
            tmp.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&tmp);

        let text = String::from_utf8(out).unwrap();
        let out_lines: Vec<&str> = text.lines().collect();
        assert_eq!(out_lines.len(), 5, "header + 3 emitted records + trailer: {text}");
        assert!(out_lines[0].starts_with("h\t"));
        assert!(out_lines[0].contains("\"excludedInternalSystemCount\":2"));
        assert!(out_lines[0].contains("\"activeRecordCount\":5"));
        assert!(out_lines[0].contains("\"emittedRecordCount\":3"));
        assert!(out_lines[0].contains("\"firstCwd\":\"/repo/app\""));

        // r0 keeps cwd/gitBranch and strips systemPayload/version/provenance
        assert!(out_lines[1].starts_with("r\t"));
        assert!(out_lines[1].contains("\"uuid\":\"r0\""));
        assert!(out_lines[1].contains("\"cwd\":\"/repo/app\""));
        assert!(out_lines[1].contains("\"gitBranch\":\"main\""));
        assert!(!out_lines[1].contains("systemPayload"));
        assert!(!out_lines[1].contains("provenance"));
        assert!(!out_lines[1].contains("version"));

        // r1 strips cwd/gitBranch/version/provenance
        assert!(out_lines[2].contains("\"uuid\":\"r1\""));
        assert!(out_lines[2].contains("\"parentUuid\":\"r0\""));
        assert!(!out_lines[2].contains("\"cwd\""));
        assert!(!out_lines[2].contains("\"gitBranch\""));

        // r2 stitched parentUuid back to r1 and preserved backgroundTurn
        assert!(out_lines[3].contains("\"uuid\":\"r2\""));
        assert!(out_lines[3].contains("\"parentUuid\":\"r1\""));
        assert!(out_lines[3].contains("\"backgroundTurn\":{\"turnId\":\"bg-1\"}"));

        // trailer ok
        assert_eq!(out_lines[4], "t\t{\"status\":\"ok\"}");
    }

    #[test]
    fn project_export_fail_closed_fallbacks_and_bounds() {
        let base = std::env::temp_dir().join(format!("qwen-project-export-fb-{}", std::process::id()));
        let sid = "22222222-2222-4222-8222-222222222222";

        // 1. max_bytes exceeded -> too_large
        let p_large = base.with_extension("large.jsonl");
        let rec = format!(
            r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","timestamp":"2026-12-09T00:00:00.000Z","type":"user"}}"#
        );
        fs::write(&p_large, format!("{rec}\n")).unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_large.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: Some(10),
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_large);
        assert!(String::from_utf8(out).unwrap().contains("\"status\":\"too_large\""));

        // 2. history gap -> fallback("history_gap")
        let p_gap = base.with_extension("gap.jsonl");
        fs::write(
            &p_gap,
            format!(
                r#"{{"uuid":"u2","parentUuid":"missing","sessionId":"{sid}","timestamp":"2026-12-09T00:00:00.000Z","type":"user"}}"#
            ) + "\n",
        )
        .unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_gap.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_gap);
        assert!(String::from_utf8(out).unwrap().contains("\"reason\":\"history_gap\""));

        // 3. unknown subtype -> fallback("unknown_subtype")
        let p_unk = base.with_extension("unk.jsonl");
        fs::write(
            &p_unk,
            format!(
                r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","timestamp":"2026-12-09T00:00:00.000Z","type":"system","subtype":"future_unknown_subtype"}}"#
            ) + "\n",
        )
        .unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_unk.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_unk);
        assert!(String::from_utf8(out).unwrap().contains("\"reason\":\"unknown_subtype\""));

        // 4. duplicate uuid -> fallback("duplicate_uuid")
        let p_dup = base.with_extension("dup.jsonl");
        fs::write(&p_dup, format!("{rec}\n{rec}\n")).unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_dup.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_dup);
        assert!(String::from_utf8(out).unwrap().contains("\"reason\":\"duplicate_uuid\""));

        // 5. glued json objects on one line -> fallback("invalid_json")
        let p_glued = base.with_extension("glued.jsonl");
        fs::write(&p_glued, format!("{rec}{rec}\n")).unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_glued.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: None,
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_glued);
        assert!(String::from_utf8(out).unwrap().contains("\"reason\":\"invalid_json\""));

        // 6. expected_size mismatch -> changed
        let p_chg = base.with_extension("chg.jsonl");
        fs::write(&p_chg, format!("{rec}\n")).unwrap();
        let mut out = Vec::new();
        run_project_export(
            p_chg.to_str().unwrap(),
            &ProjectExportOptions {
                expected_session_id: Some(sid),
                expected_size: Some(999999),
                expected_dev: None,
                expected_ino: None,
                max_bytes: None,
                max_line_bytes: EXPORT_MAX_LINE_BYTES_DEFAULT,
            },
            &mut out,
        )
        .unwrap();
        let _ = fs::remove_file(&p_chg);
        assert!(String::from_utf8(out).unwrap().contains("\"status\":\"changed\""));
    }

    #[test]
    fn artifact_find_lf_fast_and_swar_match_std_position() {
        for len in 0..=96usize {
            let base = vec![b'x'; len];
            assert_eq!(find_lf_fast(&base), None, "no-lf len={len}");
            assert_eq!(find_lf_swar(&base), None, "no-lf swar len={len}");
            for pos in 0..len {
                let mut buf = base.clone();
                buf[pos] = b'\n';
                if pos + 7 < len {
                    buf[pos + 7] = b'\n';
                }
                let expected = buf.iter().position(|&b| b == b'\n');
                assert_eq!(find_lf_fast(&buf), expected, "fast len={len} pos={pos}");
                assert_eq!(find_lf_swar(&buf), expected, "swar len={len} pos={pos}");
            }
        }
    }

    #[test]
    fn artifact_validate_utf8_char_matches_std_str_from_utf8() {
        // Test every lead byte 0x80..=0xFF across 1-, 2-, 3-, and 4-byte shapes.
        let sample_conts: &[u8] = &[0x00, 0x7F, 0x80, 0x8F, 0x90, 0x9F, 0xA0, 0xBF, 0xC0];
        for lead in 0x80u8..=0xFFu8 {
            // 1-byte truncated
            let s1 = [lead];
            assert_eq!(a_validate_utf8_char(&s1, 0), None);
            // 2-byte
            for &c1 in sample_conts {
                let s2 = [lead, c1];
                let expected = std::str::from_utf8(&s2).ok().map(|_| 2);
                assert_eq!(
                    a_validate_utf8_char(&s2, 0),
                    expected,
                    "2-byte {:02X} {:02X}",
                    lead,
                    c1
                );
            }
            // 3-byte
            for &c1 in sample_conts {
                for &c2 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                    let s3 = [lead, c1, c2];
                    let std_ok = match std::str::from_utf8(&s3) {
                        Ok(s) => s.chars().next().map(|ch| ch.len_utf8()),
                        Err(e) => {
                            if e.valid_up_to() > 0 {
                                Some(e.valid_up_to())
                            } else {
                                None
                            }
                        }
                    };
                    assert_eq!(
                        a_validate_utf8_char(&s3, 0),
                        std_ok,
                        "3-byte {:02X} {:02X} {:02X}",
                        lead,
                        c1,
                        c2
                    );
                }
            }
            // 4-byte
            if (0xF0..=0xF5).contains(&lead) {
                for &c1 in sample_conts {
                    for &c2 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                        for &c3 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                            let s4 = [lead, c1, c2, c3];
                            let expected = std::str::from_utf8(&s4).ok().map(|_| 4);
                            assert_eq!(
                                a_validate_utf8_char(&s4, 0),
                                expected,
                                "4-byte {:02X} {:02X} {:02X} {:02X}",
                                lead,
                                c1,
                                c2,
                                c3
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn artifact_scan_str_strict_utf8_matches_p_scan_str_plus_utf8() {
        let check = |raw: &[u8]| {
            let expected = p_scan_str_strict(raw, 0).and_then(|(end, esc)| {
                std::str::from_utf8(&raw[..end]).ok().map(|_| (end, esc))
            });
            assert_eq!(
                a_scan_str_strict_utf8(raw, 0),
                expected,
                "fast mismatch for {:?}",
                raw
            );
            assert_eq!(
                a_scan_str_strict_utf8_swar(raw, 0),
                expected,
                "swar mismatch for {:?}",
                raw
            );
        };

        // Sweep plain ASCII lengths 0..=80 across 16B/32B SIMD and 8B SWAR boundaries.
        for len in 0..=80usize {
            let mut v = Vec::with_capacity(len + 6);
            v.push(b'"');
            v.extend(std::iter::repeat(b'a').take(len));
            v.push(b'"');
            v.extend_from_slice(b",\"x\"");
            check(&v);
        }

        // Valid and invalid escapes across offsets 0..=40.
        for pad in [0usize, 1, 7, 14, 15, 16, 17, 30, 31, 32, 33, 40] {
            for esc in [
                b"\\\"".as_slice(),
                b"\\\\",
                b"\\/",
                b"\\b",
                b"\\f",
                b"\\n",
                b"\\r",
                b"\\t",
                b"\\u0041",
                b"\\uD83D\\uDE00",
                b"\\x",
                b"\\u123",
                b"\\u123g",
                b"\\",
            ] {
                let mut v = vec![b'"'];
                v.extend(std::iter::repeat(b'z').take(pad));
                v.extend_from_slice(esc);
                v.extend_from_slice(b"tail\"");
                check(&v);
            }

            // Unescaped control bytes and valid/invalid UTF-8 at every alignment boundary.
            for payload in [
                &[0x00u8][..],
                &[0x0B],
                &[0x0C],
                &[0x1F],
                &[0x80],
                &[0xC0, 0x80],
                &[0xED, 0xA0, 0x80],
                &[0xF4, 0x90, 0x80, 0x80],
                &[0xE4, 0xB8], // truncated 3-byte UTF-8 before quote
                "é".as_bytes(),
                "中".as_bytes(),
                "🚀".as_bytes(),
            ] {
                let mut v = vec![b'"'];
                v.extend(std::iter::repeat(b'k').take(pad));
                v.extend_from_slice(payload);
                v.extend_from_slice(b"end\"");
                check(&v);
            }
        }

        // Unterminated strings of various lengths.
        for len in [0usize, 1, 8, 16, 32, 48] {
            let mut v = vec![b'"'];
            v.extend(std::iter::repeat(b'q').take(len));
            check(&v);
        }
    }

    #[test]
    fn artifact_skip_val_strict_utf8_matches_p_skip_val_and_depth_limit() {
        let check = |raw: &[u8]| {
            let expected = p_skip_val_strict(raw, 0)
                .and_then(|end| std::str::from_utf8(&raw[..end]).ok().map(|_| end));
            assert_eq!(
                a_skip_val_strict_utf8(raw, 0),
                expected,
                "skip_val mismatch for {:?}",
                raw
            );
        };

        for sample in [
            br#"{}"#.as_slice(),
            br#"[]"#,
            br#"{"a":"b","c":123,"d":-0.5e+2,"e":true,"f":false,"g":null,"h":[1,{"k":"v"}]}"#,
            br#" { "a" : [ 1 , 2 , { "nested" : "ok" } ] } "#,
            br#"{"files":{"/a/b.ts":{"hash":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}}"#,
            br#"{"a":1,}"#,
            br#"[1,]"#,
            br#"{"a":01}"#,
            br#"{"a":1.}"#,
            br#"{"a":1e+}"#,
            br#"{"a":tru}"#,
            br#"{"a":fals}"#,
            br#"{"a":nul}"#,
            br#"{"a":1"b":2}"#,
            b"\x0c{\"a\":1}",
            b"{\"a\":\x0b1}",
            b"{\"a\":\"ok\x00bad\"}",
            b"{\"a\":{\"b\":[\"bad\xffutf8\"]}}",
            "{\"emoji\":\"🚀\",\"cjk\":\"中文\"}".as_bytes(),
        ] {
            check(sample);
        }

        // Exact nesting depth limit 256 (matching p_skip_val_strict_with_stack).
        for depth in [255usize, 256, 257] {
            let nested_arr = format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
            check(nested_arr.as_bytes());
            let nested_empty = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
            check(nested_empty.as_bytes());
            let nested_obj = format!(
                "{}1{}",
                "{\"a\":".repeat(depth),
                "}".repeat(depth)
            );
            check(nested_obj.as_bytes());
        }
    }

    #[test]
    fn artifact_exact_64k_line_too_large_matches_chunked_js_reader() {
        fn simulate_js_64k(
            line_file_start: u64,
            line_len: u64,
            has_nl: bool,
            max_line_bytes: usize,
        ) -> Option<usize> {
            const CHUNK: u64 = 64 * 1024;
            let nl_off = line_file_start + line_len;
            let file_end = if has_nl { nl_off + 1 } else { nl_off };
            let mut pos = (line_file_start / CHUNK) * CHUNK;
            let mut pending: u64 = 0;
            while pos < file_end {
                let chunk_end = (pos + CHUNK).min(file_end);
                let seg_start = pos.max(line_file_start);
                if has_nl && nl_off >= seg_start && nl_off < chunk_end {
                    let total = pending + (nl_off - seg_start);
                    if total > max_line_bytes as u64 {
                        return Some(total as usize);
                    }
                    return None;
                }
                pending += chunk_end - seg_start;
                if pending > max_line_bytes as u64 {
                    return Some(pending as usize);
                }
                pos = chunk_end;
            }
            None
        }

        for &start in &[0u64, 1, 10, 65535, 65536, 65537, 131071] {
            for &max_b in &[10usize, 100, 65525, 65535, 65536, 65537, 100_000, 200_000] {
                for &len in &[
                    (max_b as u64) + 1,
                    (max_b as u64) + 100,
                    65535,
                    65536,
                    65537,
                    131072,
                    262144,
                    300_000,
                ] {
                    if len <= max_b as u64 {
                        continue;
                    }
                    for &has_nl in &[true, false] {
                        let expected = simulate_js_64k(start, len, has_nl, max_b).unwrap();
                        let got = exact_64k_line_too_large_measured(start, start + len, max_b);
                        assert_eq!(
                            got, expected,
                            "start={start} max={max_b} len={len} has_nl={has_nl}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn artifact_parse_physical_line_handles_edge_cases_and_unknown_keys() {
        let sid = "11111111-1111-1111-1111-111111111111";
        let sid_u16 = a_utf16_len(sid);
        let mut extra = Vec::new();
        let mut arena = ArtifactRecordArena::new();

        // 1. Blank lines (ASCII and JS Unicode whitespace).
        assert!(matches!(
            parse_artifact_physical_line(b"   \t  ", sid, sid_u16, true, &mut extra, &mut arena),
            ParsedArtifactLine::Blank
        ));
        assert!(matches!(
            parse_artifact_physical_line(
                "\u{FEFF}\u{3000}".as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Blank
        ));

        // 2. Leading/trailing form-feed 0x0C around JSON object must fall back (RFC 8259).
        let valid_obj = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\",\"cwd\":\"/p\",\"version\":\"1\"}}"
        );
        let with_ff = format!("\x0c{valid_obj}");
        assert!(matches!(
            parse_artifact_physical_line(
                with_ff.as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 3. Reversed key order (subtype before type, heavy payload before metadata) + >16 unknown keys.
        let mut unknown_kvs = String::new();
        for k in 0..20 {
            unknown_kvs.push_str(&format!("\"x{k}\":{k},"));
        }
        let reordered = format!(
            "{{{unknown_kvs}\"systemPayload\":{{\"a\":[1,2]}},\"subtype\":\"session_artifact_event\",\"type\":\"system\",\"timestamp\":\"2026-12-01T00:00:00.000Z\",\"sessionId\":\"{sid}\",\"parentUuid\":\"u0\",\"uuid\":\"a1\"}}"
        );
        match parse_artifact_physical_line(
            reordered.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert_eq!(rec.uuid.slice(&arena.bytes), "a1");
                assert_eq!(rec.parent_uuid.opt_slice(&arena.bytes), Some("u0"));
                assert!(rec.role == ArtifactRecordRole::Artifact);
                assert!(rec.raw_artifact.is_some());
            }
            _ => panic!("expected Artifact record for reordered line with 20 unknown keys"),
        }

        // 4. Duplicate unknown key (>16 unknown keys HashSet path) must fall back.
        let dup_unknown = format!(
            "{{{unknown_kvs}\"x19\":99,\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                dup_unknown.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 5. Duplicate known key, escaped key, truncated tail, invalid UTF-8 in payload, null cwd on first vs non-first.
        let null_cwd = format!(
            "{{\"uuid\":\"u2\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"user\",\"cwd\":null,\"version\":null}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                null_cwd.as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));
        assert!(matches!(
            parse_artifact_physical_line(
                null_cwd.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Record(_, None)
        ));

        let dup_known = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\",\"type\":\"assistant\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                dup_known.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        let truncated = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"executionId\":\"58"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                truncated.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        let mut bad_utf8_payload = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"tool_result\",\"toolCallResult\":\""
        )
        .into_bytes();
        bad_utf8_payload.extend_from_slice(&[0xFF, 0xFE, b'"', b'}']);
        assert!(matches!(
            parse_artifact_physical_line(
                &bad_utf8_payload,
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 6. Unicode-escaped subtype and lone surrogate rejection.
        let esc_sub = format!(
            "{{\"uuid\":\"a2\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_\\u0065vent\"}}"
        );
        match parse_artifact_physical_line(
            esc_sub.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert!(rec.role == ArtifactRecordRole::Artifact);
            }
            _ => panic!("expected escaped artifact subtype to parse"),
        }
        let lone_surr_uuid = format!(
            "{{\"uuid\":\"\\uD800\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                lone_surr_uuid.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));
    }

    #[test]
    fn artifact_finalize_handles_linear_dup_cycle_and_pre_root_collision() {
        let make_arena = |items: &[(&str, Option<&str>, ArtifactRecordRole, Option<&str>)]| {
            let mut arena = ArtifactRecordArena::new();
            for &(u, p, role, raw) in items {
                let uuid = arena.push_str(u).unwrap();
                let parent_uuid = match p {
                    Some(ps) => arena.push_str(ps).unwrap(),
                    None => ArenaStr::NONE,
                };
                arena.records.push(ArtifactLeanRecord {
                    uuid,
                    parent_uuid,
                    role,
                    retained_delta: 256,
                    raw_artifact: raw.map(|s| s.as_bytes().to_vec()),
                });
            }
            arena
        };

        // 1. Linear chain without artifacts.
        let linear = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "a1",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
        ]);
        match finalize_artifact_records(linear, None) {
            FileArtifactOutcome::Ok {
                artifact_parent_uuid,
                artifact_records,
                ..
            } => {
                assert_eq!(artifact_parent_uuid.as_deref(), Some("a1"));
                assert!(artifact_records.is_empty());
            }
            _ => panic!("expected Ok for linear chain"),
        }

        // 2. Duplicate conversation UUID forming cycle (u2 appears after u1 pointing to u1, then earlier u1 points to u2).
        let dup_cycle = make_arena(&[
            (
                "u1",
                Some("u2"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "u2",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "u2",
                None,
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
        ]);
        assert!(matches!(
            finalize_artifact_records(dup_cycle, None),
            FileArtifactOutcome::Fallback
        ));

        // 3. Rewound branch excludes rewound artifact and keeps active artifact.
        let rewound = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "a1",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "art-rewound",
                Some("a1"),
                ArtifactRecordRole::Artifact,
                Some("{\"rewound\":true}"),
            ),
            (
                "a2",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "art-active",
                Some("a2"),
                ArtifactRecordRole::Artifact,
                Some("{\"active\":true}"),
            ),
        ]);
        match finalize_artifact_records(rewound, None) {
            FileArtifactOutcome::Ok {
                artifact_parent_uuid,
                artifact_records,
                ..
            } => {
                assert_eq!(artifact_parent_uuid.as_deref(), Some("a2"));
                assert_eq!(artifact_records, vec![b"{\"active\":true}".to_vec()]);
            }
            _ => panic!("expected Ok with only active artifact"),
        }

        // 4. Artifact colliding with active conversation UUID must fall back.
        let collision = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "u1",
                Some("u1"),
                ArtifactRecordRole::Artifact,
                Some("{\"bad\":true}"),
            ),
        ]);
        assert!(matches!(
            finalize_artifact_records(collision, None),
            FileArtifactOutcome::Fallback
        ));
    }

    #[test]
    fn artifact_utf16_len_validated_utf8_and_trim_match_str() {
        for sample in [
            "",
            "plain ascii",
            " \t {\"a\":\"hello\"} \t ",
            "éñü",
            "中文测试",
            "🚀🎉𐐷",
            "mix-é-中-🚀-end",
            " \t {\"title\":\"🚀中文é\"} \t ",
        ] {
            assert_eq!(
                a_utf16_len_validated_utf8(sample.as_bytes()),
                a_utf16_len(sample),
                "utf16 len mismatch for {:?}",
                sample
            );
            assert_eq!(
                a_trim_json_ws(sample.as_bytes()),
                sample
                    .trim_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n'))
                    .as_bytes(),
                "trim mismatch for {:?}",
                sample
            );
        }

        // Artifact record with invalid UTF-8 (overlong / lone surrogate / 0xFF) inside its
        // payload must still fail closed on the single fused scan without a second from_utf8 pass.
        let sid = "11111111-1111-1111-1111-111111111111";
        let sid_u16 = a_utf16_len(sid);
        let mut extra = Vec::new();
        let mut arena = ArtifactRecordArena::new();
        for bad_bytes in [
            &[0xC0u8, 0x80][..],
            &[0xE0, 0x9F, 0x80],
            &[0xED, 0xA0, 0x80],
            &[0xFF],
        ] {
            let mut line = format!(
                "{{\"uuid\":\"art-bad\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_event\",\"systemPayload\":{{\"blob\":\""
            )
            .into_bytes();
            line.extend_from_slice(bad_bytes);
            line.extend_from_slice(b"\"}}");
            assert!(matches!(
                parse_artifact_physical_line(
                    &line,
                    sid,
                    sid_u16,
                    false,
                    &mut extra,
                    &mut arena
                ),
                ParsedArtifactLine::Fallback
            ));
        }

        // Valid multi-byte UTF-8 artifact line preserves exact bytes and UTF-16 retained_delta.
        let valid_art = format!(
            "  {{\"uuid\":\"art-ok\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_event\",\"systemPayload\":{{\"title\":\"🚀中文é\"}}}}  "
        );
        match parse_artifact_physical_line(
            valid_art.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert_eq!(
                    rec.retained_delta,
                    256 + a_utf16_len(&valid_art) * 2
                );
                assert_eq!(
                    rec.raw_artifact.as_deref(),
                    Some(valid_art.trim().as_bytes())
                );
            }
            _ => panic!("expected valid multi-byte artifact record"),
        }
    }

    #[test]
    fn canonicalize_prompt_timestamp_handles_utc_offsets_and_bounds() {
        let expect_valid = |input: &str, expected: &str| match canonicalize_prompt_timestamp(input) {
            PromptTimestampResult::Valid(got) => assert_eq!(got.as_ref(), expected, "input={input}"),
            PromptTimestampResult::Fallback => panic!("expected Valid for {input}"),
        };
        expect_valid("2026-12-09T02:00:00.123Z", "2026-12-09T02:00:00.123Z");
        expect_valid("2026-12-09T02:00:00Z", "2026-12-09T02:00:00.000Z");
        expect_valid("2026-12-09T02:00:00.5Z", "2026-12-09T02:00:00.500Z");
        expect_valid("2026-12-09T02:00:00.05Z", "2026-12-09T02:00:00.050Z");
        expect_valid("2026-12-09T10:00:00+08:00", "2026-12-09T02:00:00.000Z");
        expect_valid("2024-02-29T23:59:59.999+08:00", "2024-02-29T15:59:59.999Z");
        expect_valid("2024-03-01T01:00:00+02:00", "2024-02-29T23:00:00.000Z");
        expect_valid("1970-01-01T00:00:00Z", "1970-01-01T00:00:00.000Z");
        expect_valid("9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z");

        for fb in [
            "1970-01-01T00:00:00+01:00",
            "9999-12-31T23:59:59-01:00",
            "2026-12-09T02:00:00.123456Z",
            "2026-02-29T00:00:00Z",
            "not-a-date",
            "",
        ] {
            assert!(
                matches!(canonicalize_prompt_timestamp(fb), PromptTimestampResult::Fallback),
                "expected Fallback for {fb}"
            );
        }
    }

    #[test]
    fn prompt_uuid_bloom_and_base64_match_spec() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(select_prompt_bloom_byte_length(0), Some(256));
        assert_eq!(select_prompt_bloom_byte_length(205), Some(512));
        assert_eq!(select_prompt_bloom_byte_length(120_000), Some(131_072));
        assert_eq!(select_prompt_bloom_byte_length(120_001), None);
        let uuids = ["u1", "u2", "emoji-🚀"];
        let bloom = build_prompt_uuid_bloom(uuids.iter().copied(), uuids.len()).unwrap();
        assert_eq!(bloom.hashes, 7);
        assert_eq!(bloom.count, 3);
        // 256 bytes -> ceil(256/3)*4 = 344 base64 chars
        assert_eq!(bloom.bits.len(), 344);
    }

    #[test]
    fn parse_prompt_time_physical_line_filters_match_ts() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let mut stack = Vec::new();

        // Standard user prompt with offset normalizes to UTC ISO-8601.
        match parse_prompt_time_physical_line(
            br#"{"uuid":"u1","parentUuid":null,"sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/ws","type":"user","timestamp":"2026-12-09T10:00:00+08:00"}"#,
            sid,
            true,
            &mut stack,
        ) {
            ParsedPromptLine::Record(rec, fo) => {
                assert_eq!(rec.last_user_prompt_at.as_deref(), Some("2026-12-09T02:00:00.000Z"));
                assert_ne!(rec.flags & PROMPT_FLAG_CONVERSATION, 0);
                assert_eq!(fo.unwrap().cwd.as_deref(), Some("/ws"));
            }
            _ => panic!("expected Record"),
        }

        // forkedFrom / agentId present even with null excludes prompt timestamp.
        for extra in [
            r#","forkedFrom":null"#,
            r#","agentId":null"#,
            r#","isSidechain":true"#,
            r#","provenance":"cron""#,
            r#","provenance":null"#,
            r#","subtype":"cron""#,
        ] {
            let line = format!(
                r#"{{"uuid":"u2","parentUuid":"u1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"{extra}}}"#
            );
            match parse_prompt_time_physical_line(line.as_bytes(), sid, false, &mut stack) {
                ParsedPromptLine::Record(rec, _) => {
                    assert_eq!(rec.last_user_prompt_at, None, "must exclude for {extra}");
                }
                _ => panic!("expected Record for {extra}"),
            }
        }

        // Allowed subtypes, real_user provenance, and isSidechain:false keep prompt timestamp.
        for extra in [
            r#","isSidechain":false"#,
            r#","provenance":"real_user""#,
            r#","subtype":"mid_turn_user_message""#,
            r#","subtype":"realtime_message""#,
            r#","subtype":"agent_mention""#,
            r#","subtype":null"#,
        ] {
            let line = format!(
                r#"{{"uuid":"u3","parentUuid":"u1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"{extra}}}"#
            );
            match parse_prompt_time_physical_line(line.as_bytes(), sid, false, &mut stack) {
                ParsedPromptLine::Record(rec, _) => {
                    assert_eq!(
                        rec.last_user_prompt_at.as_deref(),
                        Some("2026-12-09T02:00:00.000Z"),
                        "must include for {extra}"
                    );
                }
                _ => panic!("expected Record for {extra}"),
            }
        }

        // Non-envelope valid JSON skips; lone surrogate falls back.
        assert!(matches!(
            parse_prompt_time_physical_line(br#"{"foo":123}"#, sid, false, &mut stack),
            ParsedPromptLine::Skip
        ));
        assert!(matches!(
            parse_prompt_time_physical_line(
                br#"{"uuid":"\uD800","parentUuid":null,"sessionId":"11111111-1111-4111-8111-111111111111","type":"user"}"#,
                sid,
                false,
                &mut stack
            ),
            ParsedPromptLine::Fallback
        ));
    }

    #[test]
    fn scan_one_prompt_time_file_handles_rewind_reanchor_and_duplicate_uuid() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-prompt-time-unit-{}.jsonl",
            std::process::id()
        ));
        let sid = "22222222-2222-4222-8222-222222222222";
        let content = [
            format!(r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","cwd":"/proj","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}}"#),
            format!(r#"{{"uuid":"a1","parentUuid":"u1","sessionId":"{sid}","type":"assistant","timestamp":"2026-12-09T01:00:05.000Z"}}"#),
            format!(r#"{{"uuid":"u2","parentUuid":"a1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"}}"#),
            // Duplicate uuid u1 later with newer timestamp must NOT overwrite first-wins node!
            format!(r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","type":"user","timestamp":"2026-12-09T09:00:00.000Z"}}"#),
            // Rewind back to a1 (drops u2), then trailing custom_title re-anchor.
            format!(r#"{{"uuid":"a2","parentUuid":"a1","sessionId":"{sid}","type":"assistant"}}"#),
            format!(r#"{{"uuid":"t1","parentUuid":"a2","sessionId":"{sid}","type":"system","subtype":"custom_title"}}"#),
        ]
        .join("\n")
            + "\n";
        fs::write(&tmp, &content).unwrap();
        let req = PromptTimeScanRequest {
            key: "k1".to_string(),
            path: tmp.to_str().unwrap().to_string(),
            expected_session_id: sid.to_string(),
            expected_size: content.len() as u64,
            expected_dev: None,
            expected_ino: None,
        };
        let stop = AtomicBool::new(false);
        let outcome = scan_one_prompt_time_file(
            &req,
            DEFAULT_MAX_LINE_BYTES,
            DEFAULT_MAX_INDEX_BYTES,
            1,
            &stop,
            None,
        );
        let _ = fs::remove_file(&tmp);
        match outcome {
            FilePromptTimeOutcome::Ok {
                last_user_prompt_at,
                leaf_uuid,
                anchor_leaf_uuid,
                first_owner,
                prefix_sha256,
                prefix_uuid_bloom,
                ..
            } => {
                assert_eq!(last_user_prompt_at.as_deref(), Some("2026-12-09T01:00:00.000Z"));
                assert_eq!(leaf_uuid, "a2");
                assert_eq!(anchor_leaf_uuid.as_deref(), Some("t1"));
                assert_eq!(first_owner.session_id, sid);
                assert_eq!(first_owner.cwd.as_deref(), Some("/proj"));
                let mut h = Sha256::new();
                h.update(content.as_bytes());
                assert_eq!(prefix_sha256, hex_encode(&h.finalize()));
                assert_eq!(prefix_uuid_bloom.unwrap().count, 5);
            }
            _ => panic!("expected Ok"),
        }
    }
}
