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
#[cfg(unix)]
use std::sync::mpsc;
use std::sync::Mutex;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const LITE_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_CATALOG_HEAD_BYTES: usize = 1024 * 1024;
const PRUNE_READ_BUF_SIZE: usize = 64 * 1024;
const PRUNE_CHUNK_FLUSH_BYTES: usize = 128 * 1024;
#[cfg(unix)]
const PRUNE_CHANNEL_BOUND: usize = 4;
const DEFAULT_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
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

// Strict RFC 8259 JSON string scanner. Returns `(end_index, has_escape)`.
fn p_scan_str_strict(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    if i >= b.len() || b[i] != b'"' {
        return None;
    }
    i += 1;
    let mut has_escape = false;
    while i < b.len() {
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i += 1;
            if i >= b.len() {
                return None;
            }
            match b[i] {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                b'u' => {
                    if i + 4 >= b.len() {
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

// Strict iterative JSON value validator (bounded depth to avoid stack overflow).
fn p_skip_val_strict(b: &[u8], start: usize) -> Option<usize> {
    let mut i = p_skip_ws(b, start);
    if i >= b.len() {
        return None;
    }
    // Stack entries: true = object, false = array.
    let mut stack: Vec<bool> = Vec::new();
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

// Parses a JSON object's direct members strictly, rejecting duplicate or escaped keys.
fn p_parse_object_members<'a>(
    obj: &'a [u8],
    members: &mut Vec<(&'a [u8], &'a [u8])>,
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
        let ve = p_skip_val_strict(obj, vs)?;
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

#[cfg(not(unix))]
fn prune_sequential_streaming<W: Write>(
    file: &mut File,
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    out_writer: &mut W,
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
        let n = file.read(&mut buf[..to_read])?;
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

fn cmd_prune_transcript(
    file_path: &str,
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    threads: usize,
) -> Result<(), PruneError> {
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
    let actual_end = end_offset.min(file_len);
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());

    if actual_end <= start_offset {
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":0,\"endsWithNewline\":false}}"
        )?;
        out.flush()?;
        return Ok(());
    }

    let expected_bytes = actual_end - start_offset;

    #[cfg(unix)]
    {
        let _ = &mut file;
        let mut last = [0u8; 1];
        let last_n = pread_at_unix(&file, actual_end - 1, &mut last)?;
        if last_n != 1 {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated before scan",
            )));
        }
        let ends_with_newline = last[0] == b'\n';
        let worker_count = if expected_bytes >= 1024 * 1024 && threads > 1 {
            threads.clamp(2, 8)
        } else {
            1
        };

        let mut bounds = Vec::with_capacity(worker_count + 1);
        bounds.push(start_offset);
        if worker_count > 1 {
            for t in 1..worker_count {
                let approx =
                    start_offset + (expected_bytes / worker_count as u64) * t as u64;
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

        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{}}}",
            expected_bytes, ends_with_newline
        )?;

        let file_ref = &file;
        if bounds.len() <= 2 {
            prune_partition_unix_with_sink(
                file_ref,
                start_offset,
                bounds[0],
                bounds[1],
                max_line_bytes,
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
                        start_offset,
                        ps,
                        pe,
                        max_line_bytes,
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
        prune_sequential_streaming(&mut file, start_offset, actual_end, max_line_bytes, &mut out)?;
        out.flush()?;
        Ok(())
    }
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

// ---------- Usage replay & token ledger aggregation ----------

const MAX_USAGE_LINE_BYTES: usize = 64 * 1024 * 1024;
const MAX_LEDGER_LINE_BYTES: usize = 16 * 1024 * 1024;
const USAGE_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_TRACKED_EXECUTION_IDS: usize = 10_000;
const MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS: usize = 10_000;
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
        match hay[pos..limit].iter().position(|&b| b == anchor) {
            Some(rel) => {
                let start = pos + rel - anchor_idx;
                if &hay[start..start + nlen] == needle {
                    return true;
                }
                pos = pos + rel + 1;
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
        match bytes[pos..len - 2].iter().position(|&b| b == 0xE2) {
            Some(rel) => {
                let idx = pos + rel;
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

/// Verifies a non-telemetry JSON object line in a single SWAR-accelerated pass
/// without building a DOM, rejecting glued objects (`}{`), `"forkedFrom"`,
/// escaped top-level keys, escaped `subtype` values, duplicate top-level
/// `"timestamp"`, or nested `"timestamp"` occurring before the top-level one.
fn scan_non_telemetry_usage_line(trimmed: &[u8]) -> Result<Option<String>, ()> {
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return Err(());
    }
    if contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 2) {
        return Err(());
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut brace_depth: usize = 1;
    let mut bracket_depth: usize = 0;
    let mut expect_key = true;
    let mut top_timestamp: Option<String> = None;

    while i < len {
        let c = trimmed[i];
        if c == b'"' {
            let token_start = i;
            let str_start = i + 1;
            i += 1;
            let mut has_escape = false;
            let mut closed = false;
            while i < len {
                i = find_quote_or_backslash(trimmed, i);
                if i >= len {
                    break;
                }
                if trimmed[i] == b'"' {
                    closed = true;
                    break;
                }
                has_escape = true;
                i += 2;
            }
            if !closed {
                return Err(());
            }
            let str_end = i;
            i += 1;

            if brace_depth == 1 && bracket_depth == 0 && expect_key {
                expect_key = false;
                if has_escape {
                    return Err(());
                }
                let key = &trimmed[str_start..str_end];
                if key == b"timestamp" {
                    if top_timestamp.is_some() {
                        return Err(());
                    }
                    if contains_bytes_anchored(&trimmed[..token_start], b"\"timestamp\"", 3) {
                        return Err(());
                    }
                    let mut p = JsonParser { b: trimmed, i };
                    p.expect_byte(b':')?;
                    p.skip_ws();
                    if p.peek() != Some(b'"') {
                        return Err(());
                    }
                    let val = p.parse_string()?;
                    top_timestamp = Some(val);
                    i = p.i;
                    continue;
                } else if key == b"subtype" {
                    let mut p = JsonParser { b: trimmed, i };
                    p.expect_byte(b':')?;
                    p.skip_ws();
                    if p.peek() == Some(b'"') {
                        let val_start = p.i;
                        p.skip_string()?;
                        if trimmed[val_start..p.i].contains(&b'\\') {
                            return Err(());
                        }
                        i = p.i;
                        continue;
                    }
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
                    if bracket_depth != 0 || i != len {
                        return Err(());
                    }
                    if top_timestamp.is_none()
                        && contains_bytes_anchored(trimmed, b"\"timestamp\"", 3)
                    {
                        return Err(());
                    }
                    return Ok(top_timestamp);
                }
            }
            b'[' => {
                bracket_depth += 1;
                i += 1;
            }
            b']' => {
                if bracket_depth == 0 {
                    return Err(());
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
    Err(())
}

struct UsageHeader {
    session_id: String,
    cwd: String,
    timestamp: Option<String>,
}

fn parse_usage_header_line(trimmed: &[u8]) -> Result<Option<UsageHeader>, ()> {
    if contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 2) {
        return Err(());
    }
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
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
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

fn parse_ui_event_object(p: &mut JsonParser<'_>) -> Result<Option<ParsedUiTelemetryEvent>, ()> {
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

    loop {
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        let bit: u32 = match key.as_str() {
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

        match key.as_str() {
            "event.name" => {
                if p.peek() == Some(b'"') {
                    ev.event_name = Some(p.parse_string()?);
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
                    ev.execution_id = Some(p.parse_string()?);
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
    Ok(Some(ev))
}

fn parse_usage_telemetry_line(
    trimmed: &[u8],
) -> Result<(Option<String>, Option<ParsedUiTelemetryEvent>), ()> {
    if contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 2) {
        return Err(());
    }
    let mut p = JsonParser::new(trimmed);
    p.expect_byte(b'{')?;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        p.ensure_eof()?;
        return Ok((None, None));
    }

    let mut rec_type: Option<String> = None;
    let mut seen_type = false;
    let mut subtype: Option<String> = None;
    let mut seen_subtype = false;
    let mut timestamp: Option<String> = None;
    let mut seen_timestamp = false;
    let mut ts_key_offset: usize = 0;
    let mut ui_event: Option<ParsedUiTelemetryEvent> = None;
    let mut seen_payload = false;

    loop {
        p.skip_ws();
        let key_start = p.i;
        let key = p.parse_key()?;
        let key_escaped = trimmed[key_start..p.i].contains(&b'\\');
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "forkedFrom" => return Err(()),
            "type" => {
                if seen_type || key_escaped {
                    return Err(());
                }
                seen_type = true;
                if p.peek() == Some(b'"') {
                    rec_type = Some(p.parse_string()?);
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
                    subtype = Some(p.parse_string()?);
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
                            let sk = p.parse_key()?;
                            p.expect_byte(b':')?;
                            p.skip_ws();
                            if sk == "uiEvent" {
                                if seen_ui_event {
                                    return Err(());
                                }
                                seen_ui_event = true;
                                ui_event = parse_ui_event_object(&mut p)?;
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

    if timestamp.is_some() {
        if contains_bytes_anchored(&trimmed[..ts_key_offset], b"\"timestamp\"", 3) {
            return Err(());
        }
    } else if contains_bytes_anchored(trimmed, b"\"timestamp\"", 3) {
        return Err(());
    }

    if rec_type.as_deref() == Some("system") && subtype.as_deref() == Some("ui_telemetry") {
        Ok((timestamp, ui_event))
    } else {
        Ok((timestamp, None))
    }
}

enum UsageFileResult {
    Ok {
        idx: usize,
        header: UsageHeader,
        end_timestamp: Option<String>,
        last_ts_fallback: Option<String>,
        accum: FileUsageAccum,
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

            accum.record_execution_id(ev.execution_id.as_deref(), true);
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

            accum.record_execution_id(ev.execution_id.as_deref(), false);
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
    stop: &AtomicBool,
    scratch: &mut UsageWorkerScratch,
) -> UsageFileResult {
    let mut file = match open_regular_nofollow(Path::new(path_str)) {
        SafeOpen::Opened(f, _) => f,
        SafeOpen::Skip => return UsageFileResult::Skip { idx },
        SafeOpen::Fallback => return UsageFileResult::Fallback { idx },
    };

    let mut header: Option<UsageHeader> = None;
    let mut accum = FileUsageAccum::default();
    let mut last_line_ts: Option<String> = None;
    let mut last_ts_fallback: Option<String> = None;
    let mut pending_cr = false;
    scratch.line_buf.clear();

    let process_line = |line_bytes: &[u8],
                        header: &mut Option<UsageHeader>,
                        accum: &mut FileUsageAccum,
                        last_line_ts: &mut Option<String>,
                        last_ts_fallback: &mut Option<String>|
     -> Result<bool, ()> {
        if has_unicode_line_sep(line_bytes) {
            return Err(());
        }
        let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
            return Ok(true);
        };

        let is_first = header.is_none();
        if is_first {
            match parse_usage_header_line(trimmed)? {
                Some(h) => *header = Some(h),
                None => return Ok(false),
            }
        }

        let has_telemetry = contains_bytes_anchored(trimmed, b"\"ui_telemetry\"", 3);
        let (ts_opt, ui_ev_opt) = if has_telemetry {
            parse_usage_telemetry_line(trimmed)?
        } else {
            (scan_non_telemetry_usage_line(trimmed)?, None)
        };

        let row_time = match ts_opt.as_deref() {
            Some(ts) => Some(parse_strict_iso8601_ms(ts).ok_or(())?),
            None => None,
        };
        match row_time {
            Some(t) => {
                accum.observe_time(t);
                *last_ts_fallback = ts_opt.clone();
            }
            None => {
                accum.has_unreadable_time = true;
            }
        }
        *last_line_ts = ts_opt;

        if let Some(ev) = ui_ev_opt {
            apply_ui_telemetry_event(accum, ev, row_time, after_ms)?;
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
            }
        }
        None => UsageFileResult::Empty { idx },
    }
}

fn write_usage_file_result<W: Write>(w: &mut W, res: &UsageFileResult) -> io::Result<()> {
    match res {
        UsageFileResult::Empty { idx } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{},\"status\":\"empty\"}}\n", idx)
        }
        UsageFileResult::Skip { idx } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{},\"status\":\"skip\"}}\n", idx)
        }
        UsageFileResult::Fallback { idx } => {
            write!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"fallback\"}}\n",
                idx
            )
        }
        UsageFileResult::Ok {
            idx,
            header,
            end_timestamp,
            last_ts_fallback,
            accum,
        } => {
            write!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"ok\",\"sessionId\":",
                idx
            )?;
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

            if !accum.exec_ids_overflowed && !accum.request_execution_ids.is_empty() {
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
            }
            if !accum.exec_ids_overflowed && !accum.successful_request_execution_ids.is_empty() {
                let mut ids: Vec<&str> = accum
                    .successful_request_execution_ids
                    .iter()
                    .map(|s| s.as_str())
                    .collect();
                ids.sort_unstable();
                w.write_all(b",\"successfulRequestExecutionIds\":[")?;
                for (ii, id) in ids.iter().enumerate() {
                    if ii > 0 {
                        w.write_all(b",")?;
                    }
                    write_json_str(w, id)?;
                }
                w.write_all(b"]")?;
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

fn cmd_summarize_usage(threads: usize, files_stdin: bool) -> io::Result<()> {
    if !files_stdin {
        eprintln!("summarize-usage requires --files-stdin");
        std::process::exit(2);
    }
    let mut stdin_buf = String::new();
    io::stdin().read_to_string(&mut stdin_buf)?;
    let mut inputs: Vec<(&str, Option<i64>)> = Vec::new();
    for line in stdin_buf
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter(|l| !l.is_empty())
    {
        match line.split_once('\t') {
            Some((p, after_str)) => {
                let Ok(after_val) = after_str.parse::<i64>() else {
                    eprintln!("invalid afterMs on stdin: {}", after_str);
                    std::process::exit(2);
                };
                inputs.push((p, Some(after_val)));
            }
            None => inputs.push((line, None)),
        }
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
                    let (path_str, after_ms) = inputs_ref[idx];
                    let res = scan_one_usage_file(idx, path_str, after_ms, stop_ref, &mut scratch);
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let mut guard = out_ref.lock().unwrap();
                    if let Err(e) = write_usage_file_result(&mut *guard, &res) {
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
struct LedgerChunkAccum {
    dropped: usize,
    valid_count: usize,
    needs_sequential_resum: bool,
    incomplete_evidence: bool,
    days: BTreeMap<String, BTreeMap<String, LedgerBucket>>,
    execution_records: Vec<String>,
    latest_day: Option<String>,
    latest_day_count: usize,
    latest_day_records: Option<Vec<String>>,
    latest_day_unflushed: usize,
}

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
        if rec.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }

        let by_model = self.days.entry(rec.local_date.clone()).or_default();
        let bucket = by_model.entry(rec.model.clone()).or_default();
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

        if !rec.session_id.is_empty() {
            bucket.session_ids.insert(rec.session_id.clone());
        }
        let has_exec_id = rec
            .execution_id
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if !has_exec_id {
            bucket.has_unidentified = true;
            if !rec.session_id.is_empty() {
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

    fn merge_from(&mut self, other: LedgerChunkAccum) {
        self.dropped += other.dropped;
        if other.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }
        let combined_valid = self.valid_count + other.valid_count;
        for (day, models) in other.days {
            let dst_models = self.days.entry(day).or_default();
            for (model, src) in models {
                let dst = dst_models.entry(model).or_default();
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
        // fragments starting at any `{` on the line; fall back whenever `{`
        // or `\u` escapes appear so we never silently drop a recoverable row.
        if contains_bytes_anchored(trimmed, b"{", 0)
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
        if has_trailing_after_first_object(trimmed)
            || contains_bytes_anchored(trimmed, b"\\u", 0)
            || seen_mask != 0 && has_duplicate_or_valid_tail(trimmed)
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
        needs_sequential_resum,
    })
}

/// Checks whether a line that failed object parsing is actually syntactically
/// valid JSON (e.g. failed only because of a duplicate key) so we fall back to
/// JS rather than dropping it as a syntax error.
fn has_duplicate_or_valid_tail(trimmed: &[u8]) -> bool {
    let mut p = JsonParser::new(trimmed);
    p.skip_value(0).is_ok()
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
                    let bucket_left_safe_int = merged.days.values().any(|models| {
                        models.values().any(|b| {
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
        let parallel_accum: Option<io::Result<LedgerChunkAccum>> = None;

        match parallel_accum {
            Some(res) => res?,
            None => {
                let seq_shared = SharedLedgerBudgets::new();
                scan_ledger_streaming(&mut file, since, &seq_shared, &fallback_flag)?
            }
        }
    };

    let has_non_finite_bucket = accum.days.values().any(|models| {
        models.values().any(|b| {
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
    for (di, (day, models)) in accum.days.iter().enumerate() {
        if di > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"[")?;
        write_json_str(&mut out, day)?;
        out.write_all(b",[")?;
        for (mi, (model, b)) in models.iter().enumerate() {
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
    if args.len() < 2 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|search-sessions|summarize-usage|aggregate-token-ledger|--source-sha256> [path] [options]");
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
    let mut query_stdin = false;
    let mut files_stdin = false;
    let mut since_date = String::new();

    if subcmd == "summarize-usage" {
        let mut i = 2usize;
        while i < args.len() {
            match args[i].as_str() {
                "--files-stdin" => {
                    files_stdin = true;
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
        if let Err(e) = cmd_summarize_usage(threads, files_stdin) {
            eprintln!("qwen-session-scan: {}", e);
            std::process::exit(1);
        }
        return;
    }

    if args.len() < 3 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|search-sessions|summarize-usage|aggregate-token-ledger|--source-sha256> [path] [options]");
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
            _ => {
                eprintln!("unknown option: {}", args[i]);
                std::process::exit(2);
            }
        }
        i += 1;
    }

    if subcmd == "prune-transcript" {
        match cmd_prune_transcript(target, start_offset, end_offset, max_line_bytes, threads) {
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

    let res = match subcmd {
        "scan-catalog" => {
            cmd_scan_catalog(target, threads, max_files, cursor_mtime, has_cursor_name)
        }
        "scan-project-ids" => cmd_scan_project_ids(target, threads, max_files),
        "search-sessions" => cmd_search_sessions(target, threads, max_files, query_stdin),
        "aggregate-token-ledger" => cmd_aggregate_token_ledger(target, &since_date, threads),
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
