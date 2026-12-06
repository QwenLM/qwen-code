// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Zero-dependency Rust CLI helper for parallel session directory scanning.
// Invoked on the fast track by `SessionService.listSessions({ forCatalog: true })`
// and `SessionService.listAllProjectSessionIds()`; any unreadable, managed,
// malformed, or race-mutated file is marked `"fallback"` so TypeScript runs the
// authoritative legacy reader without semantic drift.

use std::collections::{BTreeMap, HashMap, HashSet};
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
const DEFAULT_MAX_RETAINED_BYTES: usize = 128 * 1024 * 1024;
const ARTIFACT_READ_BUF_SIZE: usize = 64 * 1024;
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

// ---------- Cold session artifact library scanner (`scan-artifacts`) ----------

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

struct ArtifactLeanRecord {
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    role: ArtifactRecordRole,
    retained_delta: usize,
    raw_artifact: Option<String>,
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
        artifact_records: Vec<String>,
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
    records: Vec<ArtifactLeanRecord>,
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
}

impl<'a> BatchWorkerGuard<'a> {
    fn enter(budget: &'a BatchMemoryBudget<'a>) -> Self {
        budget.active_workers.fetch_add(1, Ordering::Relaxed);
        Self {
            budget,
            held_bytes: 0,
        }
    }

    fn try_reserve(&mut self, delta: usize, max_retained_bytes: usize) -> bool {
        let prev = self
            .budget
            .global_retained
            .fetch_add(delta, Ordering::Relaxed);
        self.held_bytes += delta;
        let after = prev.saturating_add(delta);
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

fn a_decode_json_str_cow(raw: &[u8]) -> Option<BorrowedOrOwnedStr<'_>> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    let inner = &raw[1..raw.len() - 1];
    if !inner.contains(&b'\\') {
        let s = std::str::from_utf8(inner).ok()?;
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

fn parse_artifact_physical_line(
    trimmed_cr: &[u8],
    expected_session_id: &str,
    expected_session_id_u16: usize,
    capture_first_meta: bool,
    stack: &mut Vec<bool>,
) -> ParsedArtifactLine {
    let Ok(line_str) = std::str::from_utf8(trimmed_cr) else {
        return ParsedArtifactLine::Fallback;
    };
    let ascii_trimmed = trim_ascii(trimmed_cr);
    if ascii_trimmed.is_empty() {
        return ParsedArtifactLine::Blank;
    }
    if !(ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}') {
        if line_str.trim_matches(is_js_whitespace).is_empty() {
            return ParsedArtifactLine::Blank;
        }
        return ParsedArtifactLine::Fallback;
    }

    let mut local_members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
    if p_parse_object_members_with_stack(trimmed_cr, &mut local_members, stack).is_none() {
        return ParsedArtifactLine::Fallback;
    }

    let mut uuid_raw: Option<&[u8]> = None;
    let mut parent_raw: Option<&[u8]> = None;
    let mut sid_raw: Option<&[u8]> = None;
    let mut type_raw: Option<&[u8]> = None;
    let mut subtype_raw: Option<&[u8]> = None;
    let mut ts_raw: Option<&[u8]> = None;
    let mut cwd_raw: Option<&[u8]> = None;
    let mut version_raw: Option<&[u8]> = None;

    for &(k, v) in &local_members {
        match k {
            b"uuid" => uuid_raw = Some(v),
            b"parentUuid" => parent_raw = Some(v),
            b"sessionId" => sid_raw = Some(v),
            b"type" => type_raw = Some(v),
            b"subtype" => subtype_raw = Some(v),
            b"timestamp" => ts_raw = Some(v),
            b"cwd" if capture_first_meta => cwd_raw = Some(v),
            b"version" if capture_first_meta => version_raw = Some(v),
            _ => {}
        }
    }

    // Validate sessionId strictly matches expected_session_id.
    let Some(sid_v) = sid_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let Some(sid_cow) = a_decode_json_str_cow(sid_v) else {
        return ParsedArtifactLine::Fallback;
    };
    if sid_cow.as_str() != expected_session_id {
        return ParsedArtifactLine::Fallback;
    }

    // Validate uuid (non-empty string).
    let Some(uuid_v) = uuid_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let Some(uuid_cow) = a_decode_json_str_cow(uuid_v) else {
        return ParsedArtifactLine::Fallback;
    };
    let uuid_str = uuid_cow.as_str();
    if uuid_str.is_empty() {
        return ParsedArtifactLine::Fallback;
    }
    let uuid_u16 = a_utf16_len(uuid_str);

    // Validate parentUuid (null or non-empty string; empty string falls back to JS).
    let Some(parent_v) = parent_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let (parent_uuid, parent_u16): (Option<Box<str>>, usize) = if parent_v == b"null" {
        (None, 0)
    } else {
        let Some(p_cow) = a_decode_json_str_cow(parent_v) else {
            return ParsedArtifactLine::Fallback;
        };
        let p_str = p_cow.as_str();
        if p_str.is_empty() {
            return ParsedArtifactLine::Fallback;
        }
        let u16_len = a_utf16_len(p_str);
        (Some(p_str.into()), u16_len)
    };

    // Validate type against the 4 known TranscriptRecordType values.
    let Some(type_v) = type_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let Some(type_cow) = a_decode_json_str_cow(type_v) else {
        return ParsedArtifactLine::Fallback;
    };
    let type_str = type_cow.as_str();
    let is_system = match type_str {
        "user" | "assistant" | "tool_result" => false,
        "system" => true,
        _ => return ParsedArtifactLine::Fallback,
    };
    let type_u16 = type_str.len(); // all 4 valid types are pure ASCII

    // Validate optional subtype (if present, must be a string).
    let (subtype_u16, role) = if let Some(sub_v) = subtype_raw {
        let Some(sub_cow) = a_decode_json_str_cow(sub_v) else {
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

    // Validate optional timestamp (if present, must be a string).
    let ts_u16 = if let Some(ts_v) = ts_raw {
        let Some(ts_cow) = a_decode_json_str_cow(ts_v) else {
            return ParsedArtifactLine::Fallback;
        };
        a_utf16_len(ts_cow.as_str())
    } else {
        0usize
    };

    // Capture firstRecordMeta on the first record in the file/partition.
    let first_meta = if capture_first_meta {
        let cwd = match cwd_raw {
            None => None,
            Some(v) => match a_decode_json_str(v) {
                Some(s) => Some(s),
                None => return ParsedArtifactLine::Fallback,
            },
        };
        let version = match version_raw {
            None => None,
            Some(v) => match a_decode_json_str(v) {
                Some(s) => Some(s),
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
        let delta = 256usize.saturating_add(a_utf16_len(line_str).saturating_mul(2));
        let clean = line_str
            .trim_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n'))
            .to_string();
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

    ParsedArtifactLine::Record(
        ArtifactLeanRecord {
            uuid: uuid_str.into(),
            parent_uuid,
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
    batch_budget: Option<&BatchMemoryBudget<'_>>,
) -> Result<(Vec<ArtifactLeanRecord>, Option<ArtifactFirstMeta>), FileArtifactOutcome> {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return Err(FileArtifactOutcome::Fallback);
    }
    let mut worker_guard = batch_budget.map(BatchWorkerGuard::enter);
    let sid_u16 = a_utf16_len(expected_session_id);
    let mut buf = vec![0u8; ARTIFACT_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut records: Vec<ArtifactLeanRecord> = Vec::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;
    let mut remaining = expected_size;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while remaining > 0 {
        if stop.load(Ordering::Relaxed) {
            return Err(FileArtifactOutcome::Fallback);
        }
        let to_read = (remaining as usize).min(ARTIFACT_READ_BUF_SIZE);
        let n = match file.read(&mut buf[..to_read]) {
            Ok(0) => return Err(FileArtifactOutcome::Changed),
            Ok(n) => n,
            Err(_) => return Err(FileArtifactOutcome::Fallback),
        };
        remaining -= n as u64;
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
                return Err(FileArtifactOutcome::LineTooLarge(total_line_len));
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
            match parse_artifact_physical_line(
                trimmed_cr,
                expected_session_id,
                sid_u16,
                first_meta.is_none(),
                &mut stack,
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
                    records.push(rec);
                }
            }
            pending.clear();
            line_start = line_end + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = pending.len() + tail.len();
            if next_pending > max_line_bytes {
                return Err(FileArtifactOutcome::LineTooLarge(next_pending));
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
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            first_meta.is_none(),
            &mut stack,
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
                records.push(rec);
            }
        }
    }

    Ok((records, first_meta))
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
        if let Some(rel) = buf[..n].iter().position(|&b| b == b'\n') {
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
    let mut buf = vec![0u8; ARTIFACT_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut records: Vec<ArtifactLeanRecord> = Vec::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut pos = part_start;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while pos < part_end {
        if stop.load(Ordering::Relaxed) {
            return ArtifactPartitionResult {
                records,
                first_meta,
                stop: ArtifactPartitionStop::Fallback,
                truncated: false,
            };
        }
        if shared_retained.load(Ordering::Relaxed) > max_retained_bytes {
            return ArtifactPartitionResult {
                records,
                first_meta,
                stop: ArtifactPartitionStop::None,
                truncated: true,
            };
        }
        // Align chunk reads to the global 64 KiB grid so cross-chunk max_line_bytes
        // reports match sequential streaming byte-for-byte.
        let chunk_rem = ARTIFACT_READ_BUF_SIZE - (pos as usize % ARTIFACT_READ_BUF_SIZE);
        let to_read = ((part_end - pos) as usize).min(chunk_rem);
        let n = match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => {
                return ArtifactPartitionResult {
                    records,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
            Ok(n) => n,
            Err(_) => {
                return ArtifactPartitionResult {
                    records,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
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
                return ArtifactPartitionResult {
                    records,
                    first_meta,
                    stop: ArtifactPartitionStop::LineTooLarge(total_line_len),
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
            match parse_artifact_physical_line(
                trimmed_cr,
                expected_session_id,
                sid_u16,
                is_first_partition && first_meta.is_none(),
                &mut stack,
            ) {
                ParsedArtifactLine::Blank => {}
                ParsedArtifactLine::Fallback => {
                    return ArtifactPartitionResult {
                        records,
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
                    let prev_shared = shared_retained.fetch_add(delta, Ordering::Relaxed);
                    records.push(rec);
                    if prev_shared.saturating_add(delta) > max_retained_bytes {
                        // Global shared budget exceeded; stop immediately to cap RSS.
                        return ArtifactPartitionResult {
                            records,
                            first_meta,
                            stop: ArtifactPartitionStop::None,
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
                return ArtifactPartitionResult {
                    records,
                    first_meta,
                    stop: ArtifactPartitionStop::LineTooLarge(next_pending),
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
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            is_first_partition && first_meta.is_none(),
            &mut stack,
        ) {
            ParsedArtifactLine::Blank => {}
            ParsedArtifactLine::Fallback => {
                return ArtifactPartitionResult {
                    records,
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
                let prev_shared = shared_retained.fetch_add(delta, Ordering::Relaxed);
                records.push(rec);
                if prev_shared.saturating_add(delta) > max_retained_bytes {
                    return ArtifactPartitionResult {
                        records,
                        first_meta,
                        stop: ArtifactPartitionStop::None,
                        truncated: true,
                    };
                }
            }
        }
    }

    ArtifactPartitionResult {
        records,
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
) -> Option<Result<(Vec<ArtifactLeanRecord>, Option<ArtifactFirstMeta>), FileArtifactOutcome>> {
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
        if first_part.records.is_empty()
            && matches!(first_part.stop, ArtifactPartitionStop::None)
            && !first_part.truncated
        {
            return None;
        }
    }

    let mut total_records = 0usize;
    for pr in part_results.iter().flatten() {
        total_records += pr.records.len();
    }
    let mut all_records = Vec::with_capacity(total_records);
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;

    for (idx, opt_pr) in part_results.into_iter().enumerate() {
        let Some(pr) = opt_pr else {
            return Some(Err(FileArtifactOutcome::Fallback));
        };
        if idx == 0 {
            first_meta = pr.first_meta;
        }
        for rec in pr.records {
            retained_bytes = retained_bytes.saturating_add(rec.retained_delta);
            if retained_bytes > max_retained_bytes {
                return Some(Err(FileArtifactOutcome::RetainedTooLarge(retained_bytes)));
            }
            all_records.push(rec);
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

    Some(Ok((all_records, first_meta)))
}

fn finalize_artifact_records(
    records: Vec<ArtifactLeanRecord>,
    first_meta: Option<ArtifactFirstMeta>,
) -> FileArtifactOutcome {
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
    for (idx, rec) in records.iter().enumerate() {
        if rec.role.is_conversation() {
            first_by_uuid.entry(rec.uuid.as_ref()).or_insert(idx);
        }
    }

    // Walk active chain from leaf to root; any cycle or gap falls back to JS.
    let mut active_set: HashSet<&str> = HashSet::with_capacity(records.len());
    let mut active_uuids: Vec<&str> = Vec::with_capacity(records.len());
    let mut cur: &str = records[leaf_idx].uuid.as_ref();
    loop {
        if !active_set.insert(cur) {
            return FileArtifactOutcome::Fallback;
        }
        let Some(&idx) = first_by_uuid.get(cur) else {
            break;
        };
        active_uuids.push(cur);
        let Some(parent) = records[idx].parent_uuid.as_deref() else {
            break;
        };
        if !first_by_uuid.contains_key(parent) {
            return FileArtifactOutcome::Fallback;
        }
        cur = parent;
    }
    active_uuids.reverse();

    if active_uuids.is_empty() && !side_records_only {
        return FileArtifactOutcome::Fallback;
    }

    let artifact_parent_uuid = active_uuids.last().map(|s| (*s).to_string());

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

    // Reject duplicate UUID collisions between active conversation records and artifact records.
    for rec in &records {
        if rec.role == ArtifactRecordRole::Artifact && active_set.contains(rec.uuid.as_ref()) {
            return FileArtifactOutcome::Fallback;
        }
    }

    // Mirror selectActiveSideArtifactRecordUuids exactly.
    let first_active_index = active_uuids
        .first()
        .and_then(|first_u| records.iter().position(|r| r.uuid.as_ref() == *first_u));

    let len = records.len();
    let mut next_active = vec![false; len];
    let mut next_blocking = vec![false; len];
    let mut has_next_active = false;
    let mut has_next_blocking = false;
    for idx in (0..len).rev() {
        next_active[idx] = has_next_active;
        next_blocking[idx] = has_next_blocking;
        let rec = &records[idx];
        if active_set.contains(rec.uuid.as_ref()) {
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
        if active_set.contains(rec.uuid.as_ref()) {
            previous_active_uuid = Some(rec.uuid.as_ref());
            continue;
        }
        if rec.role != ArtifactRecordRole::Artifact {
            continue;
        }
        let is_in_active_segment =
            !next_blocking[idx] && (next_active[idx] || previous_active_uuid.is_some());
        if let Some(parent) = rec.parent_uuid.as_deref() {
            if (active_set.contains(parent) || included_side_uuids.contains(parent))
                && is_in_active_segment
                && (previous_active_uuid == Some(parent) || included_side_uuids.contains(parent))
            {
                selected_uuids.insert(rec.uuid.as_ref());
                included_side_uuids.insert(rec.uuid.as_ref());
            }
        } else if first_active_index.map_or(false, |fai| idx < fai) && is_in_active_segment {
            selected_uuids.insert(rec.uuid.as_ref());
            included_side_uuids.insert(rec.uuid.as_ref());
        }
    }

    let mut artifact_records: Vec<String> = Vec::with_capacity(selected_uuids.len());
    for rec in &records {
        if rec.role == ArtifactRecordRole::Artifact && selected_uuids.contains(rec.uuid.as_ref()) {
            if let Some(ref raw) = rec.raw_artifact {
                artifact_records.push(raw.clone());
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
    batch_budget: Option<&BatchMemoryBudget<'_>>,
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
                batch_budget,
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
            batch_budget,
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
        batch_budget,
    );

    if matches!(scanned, Err(FileArtifactOutcome::Deferred)) {
        return FileArtifactOutcome::Deferred;
    }

    match file.metadata() {
        Ok(after_meta) if file_stamp(&after_meta) == before_stamp => {}
        _ => return FileArtifactOutcome::Changed,
    }

    match scanned {
        Ok((records, first_meta)) => finalize_artifact_records(records, first_meta),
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
                out.write_all(raw.as_bytes())?;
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
        let outcome = scan_one_artifact_file(
            req,
            max_line_bytes,
            max_retained_bytes,
            threads,
            &stop,
            None,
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
            s.spawn(move || loop {
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let req = &reqs_ref[idx];
                let outcome = scan_one_artifact_file(
                    req,
                    max_line_bytes,
                    max_retained_bytes,
                    1,
                    stop_ref,
                    Some(budget_ref),
                );
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                if matches!(outcome, FileArtifactOutcome::Deferred) {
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
    for idx in deferred_indices {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let req = &requests[idx];
        let outcome =
            scan_one_artifact_file(req, max_line_bytes, max_retained_bytes, 1, &stop, None);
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

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("--source-sha256") {
        println!("{}", SOURCE_SHA256);
        return;
    }
    if args.len() < 3 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|search-sessions|scan-artifacts|--source-sha256> [path] [options]");
        std::process::exit(2);
    }

    let subcmd = args[1].as_str();
    let target = args[2].as_str();
    let mut threads = default_threads();
    let mut max_files = DEFAULT_MAX_FILES;
    let mut cursor_mtime: Option<f64> = None;
    let mut has_cursor_name = false;
    let mut start_offset: u64 = 0;
    let mut end_offset: u64 = u64::MAX;
    let mut max_line_bytes: usize = DEFAULT_MAX_LINE_BYTES;
    let mut max_retained_bytes: usize = DEFAULT_MAX_RETAINED_BYTES;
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
            "--max-retained-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_retained_bytes = v;
                }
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

    let res = match subcmd {
        "scan-catalog" => {
            cmd_scan_catalog(target, threads, max_files, cursor_mtime, has_cursor_name)
        }
        "scan-project-ids" => cmd_scan_project_ids(target, threads, max_files),
        "search-sessions" => cmd_search_sessions(target, threads, max_files, query_stdin),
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
