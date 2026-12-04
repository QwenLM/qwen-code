// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Zero-dependency Rust CLI helper for parallel session directory scanning.
// Invoked on the fast track by `SessionService.listSessions({ forCatalog: true })`
// and `SessionService.listAllProjectSessionIds()`; any unreadable, managed,
// malformed, or race-mutated file is marked `"fallback"` so TypeScript runs the
// authoritative legacy reader without semantic drift.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const LITE_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_PROMPT_SCAN_LINES: usize = 10;
const DEFAULT_MAX_FILES: usize = 10_000;
const PROMPT_CODE_POINT_CAP: usize = 201;
const SOURCE_SHA256: &str = match option_env!("QWEN_SESSION_SCAN_SOURCE_SHA256") {
    Some(v) => v,
    None => "unknown",
};

// Platform-specific O_NOFOLLOW | O_NONBLOCK constants (verified against OS headers).
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const OPEN_SAFE_FLAGS: i32 = 0x20000 | 0x800; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const OPEN_SAFE_FLAGS: i32 = 0x8000 | 0x800; // O_NOFOLLOW (0o100000 on arm64) | O_NONBLOCK

#[cfg(target_os = "macos")]
const OPEN_SAFE_FLAGS: i32 = 0x0100 | 0x0004; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(
    unix,
    not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        target_os = "macos"
    ))
))]
const OPEN_SAFE_FLAGS: i32 = 0;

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
}

impl<'a> JsonParser<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, i: 0 }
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
        self.skip_ws();
        if self.peek() != Some(b'"') {
            return Err(());
        }
        self.i += 1;
        let start = self.i;
        // Fast path: no backslash before closing quote.
        let mut scan = start;
        while scan < self.b.len() {
            let c = self.b[scan];
            if c == b'"' {
                let s = std::str::from_utf8(&self.b[start..scan]).map_err(|_| ())?;
                self.i = scan + 1;
                return Ok(s.to_string());
            }
            if c == b'\\' {
                break;
            }
            if c < 0x20 {
                return Err(());
            }
            scan += 1;
        }
        if scan >= self.b.len() {
            return Err(());
        }

        let mut out = String::with_capacity(scan - start + 16);
        let prefix = std::str::from_utf8(&self.b[start..scan]).map_err(|_| ())?;
        out.push_str(prefix);
        self.i = scan;

        while self.i < self.b.len() {
            let c = self.b[self.i];
            if c == b'"' {
                self.i += 1;
                return Ok(out);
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
                            // High surrogate: must be followed by \uXXXX low surrogate.
                            if self.i + 2 > self.b.len()
                                || self.b[self.i] != b'\\'
                                || self.b[self.i + 1] != b'u'
                            {
                                return Err(());
                            }
                            self.i += 2;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err(());
                            }
                            let cp =
                                0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            let ch = char::from_u32(cp).ok_or(())?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            // Lone low surrogate -> fall back to JS.
                            return Err(());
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
                // Copy run of plain UTF-8 bytes up to next quote, backslash, or control byte.
                let run_start = self.i;
                while self.i < self.b.len() {
                    let b = self.b[self.i];
                    if b == b'"' || b == b'\\' || b < 0x20 {
                        break;
                    }
                    self.i += 1;
                }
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
            } else if c < 0x20 {
                return Err(());
            } else {
                self.i += 1;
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
        let mut p = JsonParser { b: line, i };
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
    for line in buf[..head_records_end].split(|&c| c == b'\n' || c == b'\r') {
        let trimmed = trim_ascii(line);
        if trimmed.is_empty() {
            continue;
        }
        let Ok(rec) = parse_record_line(trimmed) else {
            return CatalogEntry::status_only(name, mtime_ms, "fallback");
        };
        if records.is_empty() && is_managed_first_record(&rec) {
            return CatalogEntry::status_only(name, mtime_ms, "fallback");
        }
        records.push(rec);
        if records.len() >= MAX_PROMPT_SCAN_LINES {
            break;
        }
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

    let Ok(prompt_text) = extract_first_prompt(&records) else {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    };

    let mut parent_session_id: Option<String> = None;
    let mut raw_source_type: Option<String> = None;
    let mut source_id: Option<String> = None;
    let mut saw_session_source = false;

    for rec in &records {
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

    let mut source_type = raw_source_type.filter(|s| !s.is_empty());

    // Early-complete check (eliminates ~87% memory_catalog_snapshot fallbacks):
    // When the 64 KiB head window holds < 10 complete lines of a > 64 KiB file,
    // stay on the fast path if both a non-empty first user prompt and a non-empty
    // session_source.sourceType were already resolved.
    if !head_complete
        && records.len() < MAX_PROMPT_SCAN_LINES
        && (prompt_text.is_none() || source_type.is_none())
    {
        return CatalogEntry::status_only(name, mtime_ms, "fallback");
    }

    // Prepare head-title slice before possibly overwriting `buf` with tail.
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

// ---------- Subcommand: search-sessions ----------

const SEARCH_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_SEARCH_LINE_BYTES: usize = 64 * 1024 * 1024;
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

/// Verifies that the remainder of a JSON object line (starting inside top-level
/// depth 1 right after a disqualifying `"type"` or `"subtype"` value) is a single
/// top-level object with no trailing glued objects and no duplicate/escaped
/// top-level `"type"` override.
fn verify_disqualified_tail(b: &[u8], start: usize) -> bool {
    let mut i = start;
    let len = b.len();
    let mut brace_depth: usize = 1;
    let mut bracket_depth: usize = 0;
    let mut expect_key = false;

    while i < len {
        let c = b[i];
        if c == b'"' {
            let str_start = i + 1;
            i += 1;
            let mut has_escape = false;
            let mut closed = false;
            while i < len {
                i = find_quote_or_backslash(b, i);
                if i >= len {
                    break;
                }
                if b[i] == b'"' {
                    closed = true;
                    break;
                }
                has_escape = true;
                i += 2;
            }
            if !closed {
                return false;
            }
            let str_end = i;
            i += 1;
            if brace_depth == 1 && bracket_depth == 0 && expect_key {
                expect_key = false;
                if has_escape || &b[str_start..str_end] == b"type" {
                    return false;
                }
            }
            continue;
        }
        match c {
            b'{' => {
                brace_depth += 1;
                i += 1;
            }
            b'}' => {
                brace_depth -= 1;
                i += 1;
                if brace_depth == 0 {
                    return bracket_depth == 0 && i == len;
                }
            }
            b'[' => {
                bracket_depth += 1;
                i += 1;
            }
            b']' => {
                if bracket_depth == 0 {
                    return false;
                }
                bracket_depth -= 1;
                i += 1;
            }
            b',' if brace_depth == 1 && bracket_depth == 0 => {
                expect_key = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    false
}

/// Fast zero-allocation reject for non-searchable lines (`system`, `tool_result`,
/// or records with `subtype`), which account for ~95% of real transcript bytes.
/// Returns `true` only when the line is provably a single non-searchable object.
fn try_fast_skip_non_searchable(trimmed: &[u8]) -> bool {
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

#[derive(Default)]
struct SearchRecord {
    session_id: Option<String>,
    cwd: Option<String>,
    rec_type: Option<String>,
    has_subtype: bool,
    system_payload_is_object: bool,
    system_payload_has_hook_context_str: bool,
    system_payload_display_text: Option<String>,
    total_parts: usize,
    text_parts: Vec<(usize, String)>,
}

fn parse_search_system_payload(
    p: &mut JsonParser<'_>,
) -> Result<(bool, bool, Option<String>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((false, false, None));
    }
    p.i += 1;
    let mut has_hook_context_str = false;
    let mut display_text: Option<String> = None;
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
                    display_text = Some(p.parse_string()?);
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
) -> Result<(usize, Vec<(usize, String)>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((0, Vec::new()));
    }
    p.i += 1;
    let mut total_parts = 0usize;
    let mut text_parts: Vec<(usize, String)> = Vec::new();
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
                            let mut part_text: Option<String> = None;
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
                                            part_text = Some(p.parse_string()?);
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

fn parse_search_record(line: &[u8]) -> Result<SearchRecord, ()> {
    let mut p = JsonParser::new(line);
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
}

fn search_record_matches(rec: &SearchRecord, folded_query: &str, folded_buf: &mut String) -> bool {
    if rec.has_subtype {
        return false;
    }
    let rec_type = match rec.rec_type.as_deref() {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return false,
    };

    folded_buf.clear();
    let mut pending_space = false;

    if rec_type == "user" {
        let has_final_hook_context = rec.total_parts > 1
            && rec.text_parts.last().is_some_and(|(idx, t)| {
                *idx == rec.total_parts - 1 && is_user_prompt_submit_context_part_text(t)
            });
        let is_user_prompt_payload = rec.system_payload_is_object
            && (rec.system_payload_has_hook_context_str || has_final_hook_context);
        if is_user_prompt_payload {
            if let Some(ref display_text) = rec.system_payload_display_text {
                fold_js_string_into(display_text, folded_buf, &mut pending_space);
                return !folded_buf.is_empty() && folded_buf.contains(folded_query);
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
            fold_js_string_into(t, folded_buf, &mut pending_space);
        }
    } else {
        for (idx, (_, t)) in rec.text_parts.iter().enumerate() {
            if idx > 0 && !folded_buf.is_empty() {
                pending_space = true;
            }
            fold_js_string_into(t, folded_buf, &mut pending_space);
        }
    }

    !folded_buf.is_empty() && folded_buf.contains(folded_query)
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
    folded_buf: String,
}

impl SearchWorkerScratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; SEARCH_READ_BUF_SIZE],
            line_buf: Vec::with_capacity(64 * 1024),
            folded_buf: String::with_capacity(64 * 1024),
        }
    }
}

fn scan_one_search_file(
    chats_dir: &Path,
    name: String,
    folded_query: &str,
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

    let mut file_pos: u64 = 0;
    let mut line_start: u64 = 0;
    let mut pending_cr = false;
    scratch.line_buf.clear();

    let process_line = |line_bytes: &[u8],
                        line_offset: u64,
                        first_record_found: &mut bool,
                        first_session_id: &mut Option<String>,
                        first_cwd: &mut Option<String>,
                        folded_buf: &mut String|
     -> Result<Option<(u64, usize)>, ()> {
        let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
            return Ok(None);
        };
        if *first_record_found && try_fast_skip_non_searchable(trimmed) {
            return Ok(None);
        }
        let rec = parse_search_record(trimmed)?;
        if !*first_record_found {
            let (Some(sid), Some(cwd)) = (rec.session_id.clone(), rec.cwd.clone()) else {
                return Err(());
            };
            *first_session_id = Some(sid);
            *first_cwd = Some(cwd);
            *first_record_found = true;
        }
        if search_record_matches(&rec, folded_query, folded_buf) {
            return Ok(Some((line_offset, line_bytes.len())));
        }
        Ok(None)
    };

    loop {
        if stop.load(Ordering::Relaxed) {
            return FileSearchResult::NoMatch;
        }
        let n = match file.read(&mut scratch.read_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return FileSearchResult::Fallback { name },
        };

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if scratch.read_buf[0] == b'\n' {
                file_pos += 1;
                line_start = file_pos;
                i = 1;
            }
        }

        while i < n {
            if stop.load(Ordering::Relaxed) {
                return FileSearchResult::NoMatch;
            }
            let seg_start = i;
            i = find_line_break(&scratch.read_buf[..n], i);
            let term = if i < n { Some(scratch.read_buf[i]) } else { None };
            let seg = &scratch.read_buf[seg_start..i];
            if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                return FileSearchResult::Fallback { name };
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
                    line_start,
                    &mut first_record_found,
                    &mut first_session_id,
                    &mut first_cwd,
                    &mut scratch.folded_buf,
                ) {
                    Ok(Some((offset, len))) => {
                        return FileSearchResult::Match {
                            name,
                            session_id: first_session_id.unwrap_or_default(),
                            cwd: first_cwd.unwrap_or_default(),
                            line_offset: offset,
                            line_length: len,
                            file_size: file_size.max(offset.saturating_add(len as u64)),
                            dev,
                            ino,
                        };
                    }
                    Ok(None) => {}
                    Err(()) => return FileSearchResult::Fallback { name },
                }
                scratch.line_buf.clear();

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
            } else {
                scratch.line_buf.extend_from_slice(seg);
                file_pos += seg.len() as u64;
            }
        }
    }

    // Flush trailing line without a final newline.
    if !scratch.line_buf.is_empty() {
        match process_line(
            &scratch.line_buf,
            line_start,
            &mut first_record_found,
            &mut first_session_id,
            &mut first_cwd,
            &mut scratch.folded_buf,
        ) {
            Ok(Some((offset, len))) => {
                return FileSearchResult::Match {
                    name,
                    session_id: first_session_id.unwrap_or_default(),
                    cwd: first_cwd.unwrap_or_default(),
                    line_offset: offset,
                    line_length: len,
                    file_size: file_size.max(offset.saturating_add(len as u64)),
                    dev,
                    ino,
                };
            }
            Ok(None) => {}
            Err(()) => return FileSearchResult::Fallback { name },
        }
    }

    FileSearchResult::NoMatch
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

    let mut candidates: Vec<(String, f64)> = Vec::new();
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
        candidates.push((name, system_time_to_ms(modified)));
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

    let total = candidates.len();
    let next_idx = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let worker_count = threads.max(1).min(total.max(1));

    thread::scope(|s| {
        for _ in 0..worker_count {
            let dir_ref = &chats_dir;
            let candidates_ref = &candidates;
            let query_ref = folded_query.as_str();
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
                    let res = scan_one_search_file(dir_ref, name, query_ref, stop_ref, &mut scratch);
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let mut guard = out_ref.lock().unwrap();
                    guard.2.insert(idx, res);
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
                    if emitted_any && !stop_ref.load(Ordering::Relaxed) {
                        if let Err(e) = guard.0.flush() {
                            stop_ref.store(true, Ordering::Relaxed);
                            if e.kind() != io::ErrorKind::BrokenPipe {
                                let mut eg = err_ref.lock().unwrap();
                                if eg.is_none() {
                                    *eg = Some(e);
                                }
                            }
                        }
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

fn default_threads() -> usize {
    thread::available_parallelism()
        .map(|n| n.get().clamp(2, 16))
        .unwrap_or(4)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("--source-sha256") {
        println!("{}", SOURCE_SHA256);
        return;
    }
    if args.len() < 3 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|search-sessions|--source-sha256> [chats_dir] [options]");
        std::process::exit(2);
    }

    let subcmd = args[1].as_str();
    let dir = args[2].as_str();
    let mut threads = default_threads();
    let mut max_files = DEFAULT_MAX_FILES;
    let mut cursor_mtime: Option<f64> = None;
    let mut has_cursor_name = false;
    let mut query_stdin = false;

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
            "--query-stdin" => {
                query_stdin = true;
            }
            _ => {
                eprintln!("unknown option: {}", args[i]);
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let res = match subcmd {
        "scan-catalog" => {
            cmd_scan_catalog(dir, threads, max_files, cursor_mtime, has_cursor_name)
        }
        "scan-project-ids" => cmd_scan_project_ids(dir, threads, max_files),
        "search-sessions" => cmd_search_sessions(dir, threads, max_files, query_stdin),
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
