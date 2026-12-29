// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::{
    contains_bytes_anchored, find_line_break, find_quote_backslash_or_e2, has_unicode_line_sep,
    parse_strict_iso8601_ms, scan_string_token, trim_js_line_bytes, write_json_f64, Depth1,
    Depth1Step, JsonParser,
};
use crate::platform::{
    file_dev_ino, file_stamp, open_regular_nofollow, FileStamp, SafeOpen, USAGE_READ_BUF_SIZE,
};
#[cfg(not(unix))]
use crate::platform::system_time_to_ms;
#[cfg(unix)]
use crate::platform::{find_lf_fast, pread_at_unix};
#[cfg(unix)]
use crate::sha256::{hex_encode, Sha256};
use crate::thread_pool::{is_global_pool_active, parallel_workers};

pub(crate) enum UsageScanError {
    Usage(String),
    Io(io::Error),
}

impl From<io::Error> for UsageScanError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

// ---------- Usage replay & token ledger aggregation ----------

const MAX_USAGE_LINE_BYTES: usize = 128 * 1024 * 1024;

#[cfg(unix)]
const USAGE_SINGLE_FILE_MT_MIN_BYTES: u64 = 16 * 1024 * 1024;
#[cfg(unix)]
const USAGE_MT_BOUNDARY_PROBE_BYTES: usize = 1024 * 1024;
const MAX_TRACKED_EXECUTION_IDS: usize = 10_000;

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

/// Applies the depth-1 fork pre-check shared by every row shape. Returns true
/// when JS drops the row entirely; an ambiguous check must still be a single
/// well-formed JSON object before the row can stay on the native path.
fn fork_row_is_dropped(trimmed: &[u8]) -> Result<bool, ()> {
    match line_fork_check(trimmed) {
        ForkCheck::Forked => Ok(true),
        ForkCheck::Fallback => {
            let mut parser = JsonParser::new(trimmed);
            parser.skip_value(0)?;
            parser.ensure_eof()?;
            Ok(false)
        }
        ForkCheck::Clean => Ok(false),
    }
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

fn utf16_len_lossy_exceeds(bytes: &[u8], limit: usize) -> bool {
    if bytes.len() <= limit {
        return false;
    }
    let mut units = 0usize;
    for chunk in bytes.utf8_chunks() {
        for ch in chunk.valid().chars() {
            units += ch.len_utf16();
            if units > limit {
                return true;
            }
        }
        if !chunk.invalid().is_empty() {
            units += 1;
            if units > limit {
                return true;
            }
        }
    }
    false
}

/// Returns true when JS `retainTranscriptRows`'s `JSON.parse` + `Object.hasOwn`
/// + `JSON.stringify` round-trip (used for `<= 64 KiB` UTF-16 lines carrying a
/// nested `"forkedFrom"`) cannot alter fork filtering, `ui_telemetry` detection,
/// or first-match `extractJsonStringField(line, 'timestamp')`.
fn nested_fork_restringify_safe(trimmed: &[u8], top_timestamp: Option<&str>) -> bool {
    if trimmed.len() > FORK_PARSE_UTF8_BOUND {
        return true;
    }
    if utf16_len_lossy_exceeds(trimmed, 64 * 1024) {
        return true;
    }
    // `\uXXXX` escapes can unescape into `forkedFrom`, `ui_telemetry`, or `timestamp`.
    if contains_bytes_anchored(trimmed, b"\\u", 1) {
        return false;
    }
    let needle = b"\"timestamp\"";
    let mut count = 0usize;
    let mut pos = 0usize;
    while pos + needle.len() <= trimmed.len() {
        let Some(rel) = trimmed[pos..]
            .windows(needle.len())
            .position(|w| w == needle)
        else {
            break;
        };
        count += 1;
        if count >= 2 {
            // Multiple `"timestamp"` occurrences can reorder under integer-key
            // hoisting (`"0"`) or drop under duplicate-key shadowing.
            return false;
        }
        pos += rel + needle.len();
    }
    count == 0 || top_timestamp.is_some()
}

fn trim_json_ws(bytes: &[u8]) -> &[u8] {
    let mut start = 0usize;
    let mut end = bytes.len();
    while start < end && matches!(bytes[start], b' ' | b'\t' | b'\r' | b'\n') {
        start += 1;
    }
    while end > start && matches!(bytes[end - 1], b' ' | b'\t' | b'\r' | b'\n') {
        end -= 1;
    }
    &bytes[start..end]
}

/// Mirrors `parseLineTolerantWithIntegrity` + `_recoverObjectsFromLine`'s object
/// framing closely enough to keep a malformed physical line out of the raw path
/// whenever JS can recover an object from it. A valid non-object JSON array
/// (using RFC 8259 whitespace only, matching `JSON.parse`) returns `Ok(None)`
/// because JS drops valid non-object JSON without object recovery. Returns
/// `Err(())` if any candidate hits the parser depth limit (V8 `JSON.parse`
/// accepts deeper nesting, so the caller must fail closed).
fn last_recoverable_json_object(line: &[u8]) -> Result<Option<&[u8]>, ()> {
    let json_trimmed = trim_json_ws(line);
    if json_trimmed.starts_with(b"[") {
        let mut parser = JsonParser::new(json_trimmed);
        if parser.skip_value(0).is_ok() && parser.ensure_eof().is_ok() {
            return Ok(None);
        }
        if parser.hit_depth_limit {
            return Err(());
        }
    }
    let mut depth = 0i32;
    let mut start = None;
    let mut last = None;
    let mut i = 0usize;
    while i < line.len() {
        match line[i] {
            b'"' => {
                let Some(token) = scan_string_token(line, i) else {
                    break;
                };
                i = token.next;
                continue;
            }
            b'{' => {
                if depth == 0 {
                    start = Some(i);
                }
                depth += 1;
            }
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    if let Some(start) = start.take() {
                        let fragment = &line[start..=i];
                        let mut parser = JsonParser::new(fragment);
                        if parser.skip_value(0).is_ok() && parser.ensure_eof().is_ok() {
                            last = Some(fragment);
                        } else if parser.hit_depth_limit {
                            return Err(());
                        }
                    }
                } else if depth < 0 {
                    depth = 0;
                    start = None;
                }
            }
            _ => {}
        }
        i += 1;
    }
    Ok(last)
}

/// Raw depth-1 timestamp extraction for an unrecoverable trailing line whose
/// UTF-16 length exceeds JS's 64 KiB JSON.parse threshold.
fn raw_last_top_level_timestamp(line: &[u8]) -> Result<Option<String>, ()> {
    let mut depth = 0i32;
    let mut last = None;
    let mut i = 0usize;
    while i < line.len() {
        match line[i] {
            b'"' => {
                if depth == 1 && line[i..].starts_with(b"\"timestamp\"") {
                    let mut j = i + b"\"timestamp\"".len();
                    // JS skips spaces/tabs (only) on both sides of the colon.
                    while j < line.len() && matches!(line[j], b' ' | b'\t') {
                        j += 1;
                    }
                    if j < line.len() && line[j] == b':' {
                        j += 1;
                        while j < line.len() && matches!(line[j], b' ' | b'\t') {
                            j += 1;
                        }
                        if j < line.len() && line[j] == b'"' {
                            if let Some(val_tok) = scan_string_token(line, j) {
                                // Match JS `extractLastTopLevelTimestamp` +
                                // `unescapeJsonString`: accept any closed
                                // raw quote span (including raw control chars
                                // or bad escapes) and fall back to raw text.
                                let raw = &line[val_tok.token_start..val_tok.next];
                                let value = if val_tok.has_escape {
                                    match JsonParser::new(raw).parse_string() {
                                        Ok(value) => value,
                                        // JS can decode lone surrogates and replacement characters
                                        // that Rust cannot represent or parse from the raw bytes.
                                        Err(_) if JsonParser::new(raw).skip_string().is_ok() => {
                                            return Err(())
                                        }
                                        Err(_) => String::from_utf8_lossy(&raw[1..raw.len() - 1])
                                            .into_owned(),
                                    }
                                } else {
                                    String::from_utf8_lossy(&raw[1..raw.len() - 1]).into_owned()
                                };
                                last = Some(value);
                                i = val_tok.next;
                                continue;
                            }
                        }
                    }
                }
                let Some(token) = scan_string_token(line, i) else {
                    break;
                };
                i = token.next;
                continue;
            }
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    Ok(last)
}

fn recovered_object_timestamp(fragment: &[u8]) -> Result<Option<String>, ()> {
    match scan_usage_line_fast(fragment, false)? {
        FastUsageLine::NonTelemetry { top_timestamp, .. } => Ok(top_timestamp),
        FastUsageLine::NeedsTelemetry => {
            Ok(parse_usage_telemetry_line(fragment, false)?.top_timestamp)
        }
        FastUsageLine::Forked => Err(()),
    }
}

fn parse_malformed_usage_line(
    raw_line: &[u8],
    trimmed: &[u8],
    recovered_tail: Option<&[u8]>,
) -> Result<ParsedUsageLine, ()> {
    // JS checks `lastLine.length <= MAX_TRAILING_PARSE_CHARS` on the untrimmed
    // readline segment (`raw_line`), before `.trim()`.
    let over_js_parse_limit = utf16_len_lossy_exceeds(raw_line, 64 * 1024);
    let top_timestamp = if over_js_parse_limit {
        raw_last_top_level_timestamp(trimmed)?
    } else {
        recovered_tail
            .map(recovered_object_timestamp)
            .transpose()?
            .flatten()
    };
    Ok(ParsedUsageLine {
        top_timestamp,
        row_ts_differs: true,
        ui_event: None,
    })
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

/// Scans a host-delimited row for a top-level timestamp and fork marker.
/// Escaped keys and potential telemetry require the full field parser.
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
                    return Ok(FastUsageLine::NeedsTelemetry);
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
                        return Ok(FastUsageLine::NeedsTelemetry);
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
                        if raw_val.contains(&b'\\') {
                            return Ok(FastUsageLine::NeedsTelemetry);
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
    #[cfg_attr(not(unix), allow(dead_code))]
    float_input_abs: f64,
    #[cfg_attr(not(unix), allow(dead_code))]
    float_inputs_fractional: bool,
}

impl FileUsageAccum {
    fn observe_time(&mut self, t: i64) {
        self.max_observed_time = Some(match self.max_observed_time {
            Some(prev) => prev.max(t),
            None => t,
        });
    }

    /// Tracks the raw numbers fed into the f64 counters. Adding per-partition
    /// partial sums is only bit-identical to the sequential (and JavaScript)
    /// left-to-right order while every input is an integer and the total
    /// magnitude stays inside the exactly-representable integer range.
    fn note_float_inputs(&mut self, values: &[f64]) {
        for v in values {
            if v.fract() != 0.0 {
                self.float_inputs_fractional = true;
            }
            self.float_input_abs += v.abs();
        }
    }

    #[cfg(unix)]
    fn merge_is_exact(&self) -> bool {
        !self.float_inputs_fractional && self.float_input_abs < 9_007_199_254_740_992.0
    }

    #[cfg(unix)]
    fn merge_from(&mut self, mut other: FileUsageAccum) -> Result<(), ()> {
        self.has_events |= other.has_events;
        self.has_unreadable_time |= other.has_unreadable_time;
        self.float_input_abs += other.float_input_abs;
        self.float_inputs_fractional |= other.float_inputs_fractional;
        if let Some(t) = other.max_observed_time {
            self.observe_time(t);
        }
        if let Some(t) = other.first_event_time {
            self.first_event_time = Some(self.first_event_time.map_or(t, |p| p.min(t)));
        }
        if let Some(t) = other.latest_event_time {
            self.latest_event_time = Some(self.latest_event_time.map_or(t, |p| p.max(t)));
        }
        for name in other.model_order {
            let src = other
                .models
                .remove(&name)
                .expect("model order must cover counters");
            let dst = match self.models.entry(name.clone()) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    self.model_order.push(name);
                    entry.insert(Default::default())
                }
            };
            dst.requests += src.requests;
            dst.errors += src.errors;
            dst.input_tokens += src.input_tokens;
            dst.output_tokens += src.output_tokens;
            dst.cached_tokens += src.cached_tokens;
            dst.thoughts_tokens += src.thoughts_tokens;
            dst.total_tokens += src.total_tokens;
            dst.total_latency_ms += src.total_latency_ms;
            dst.error_latency_ms += src.error_latency_ms;
        }
        self.tool_total_calls += other.tool_total_calls;
        self.tool_total_success += other.tool_total_success;
        self.tool_total_fail += other.tool_total_fail;
        for name in other.tool_order {
            let src = other
                .tools_by_name
                .remove(&name)
                .expect("tool order must cover counters");
            let dst = match self.tools_by_name.entry(name.clone()) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    self.tool_order.push(name);
                    entry.insert(Default::default())
                }
            };
            dst.count += src.count;
            dst.success += src.success;
            dst.fail += src.fail;
            dst.total_duration_ms += src.total_duration_ms;
        }
        self.lines_added += other.lines_added;
        self.lines_removed += other.lines_removed;
        self.seen_exec_id_events += other.seen_exec_id_events;
        if self.seen_exec_id_events > MAX_TRACKED_EXECUTION_IDS {
            return Err(());
        }
        if self.post_run_api_events.len() + other.post_run_api_events.len()
            > MAX_POST_RUN_API_EVENTS
        {
            return Err(());
        }
        self.post_run_api_events.extend(other.post_run_api_events);
        self.exec_ids_overflowed |= other.exec_ids_overflowed;
        if !self.exec_ids_overflowed {
            for id in other.request_execution_ids {
                if !self.request_execution_ids.contains(&id)
                    && self.request_execution_ids.len() >= MAX_TRACKED_EXECUTION_IDS
                {
                    self.exec_ids_overflowed = true;
                    break;
                }
                self.request_execution_ids.insert(id);
            }
        }
        if !self.exec_ids_overflowed {
            for id in other.successful_request_execution_ids {
                if !self.successful_request_execution_ids.contains(&id)
                    && self.successful_request_execution_ids.len() >= MAX_TRACKED_EXECUTION_IDS
                {
                    self.exec_ids_overflowed = true;
                    break;
                }
                self.successful_request_execution_ids.insert(id);
            }
        }
        if self.exec_ids_overflowed {
            self.request_execution_ids.clear();
            self.successful_request_execution_ids.clear();
        }
        Ok(())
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
/// `scan_usage_line_fast`). Fork filtering belongs to the raw row pre-check,
/// not the decoded key walk.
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
    let mut is_ui_telemetry_subtype = false;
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
            "forkedFrom" => p.skip_value(1)?,
            "type" => {
                if p.peek() == Some(b'"') {
                    is_system_type = p.parse_str_cow()?.as_ref() == "system";
                } else {
                    is_system_type = false;
                    p.skip_value(1)?;
                }
            }
            "subtype" => {
                if p.peek() == Some(b'"') {
                    is_ui_telemetry_subtype = p.parse_str_cow()?.as_ref() == "ui_telemetry";
                } else {
                    is_ui_telemetry_subtype = false;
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
    dev: Option<u64>,
    ino: Option<u64>,
    ctime_ns: Option<i128>,
}

#[derive(Clone, Debug)]
struct UsageResumeMeta {
    prefix_fingerprint: Option<String>,
    scanned_size: u64,
    dev: u64,
    ino: u64,
    mtime_secs: i64,
    mtime_nanos: i64,
    float_input_abs: u64,
}

#[derive(Clone, Debug)]
#[cfg_attr(not(unix), allow(dead_code))]
struct IncrementalUsageBase {
    cached_size: u64,
    dev: u64,
    ino: u64,
    prefix_fingerprint: String,
    omit_exec_ids: bool,
    float_input_abs: f64,
    seen_exec_id_events: usize,
}

/// Per-file scan mode and optional inputs. Named fields keep the two adjacent
/// exec-id booleans and the readline flag from being swapped positionally, which
/// would compile cleanly and silently change scan semantics.
struct UsageScanRequest<'a> {
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&'a HashSet<String>>,
    expected_meta: Option<&'a UsageFileMeta>,
    incremental_base: Option<&'a IncrementalUsageBase>,
    readline_unicode_separators: bool,
}

enum UsageFileResult {
    Ok {
        idx: usize,
        header: UsageHeader,
        end_timestamp: Option<String>,
        last_ts_fallback: Option<String>,
        #[cfg_attr(not(unix), allow(dead_code))]
        has_rows: bool,
        accum: FileUsageAccum,
        omit_exec_ids: bool,
        resume_meta: Option<UsageResumeMeta>,
    },
    #[cfg_attr(not(unix), allow(dead_code))]
    Delta {
        idx: usize,
        end_timestamp: Option<String>,
        last_ts_fallback: Option<String>,
        has_rows: bool,
        accum: FileUsageAccum,
        omit_exec_ids: bool,
        resume_meta: UsageResumeMeta,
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
            accum.note_float_inputs(&[duration_ms, input, output, cached, thoughts, total]);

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
            // The same duration feeds both the total and the error latency sum.
            accum.note_float_inputs(&[duration_ms, duration_ms]);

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
            accum.note_float_inputs(&[
                duration_ms,
                ev.model_added_lines.unwrap_or(0.0),
                ev.model_removed_lines.unwrap_or(0.0),
            ]);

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

#[derive(Clone, Copy)]
#[cfg_attr(not(unix), allow(dead_code))]
struct UsageFileRange {
    start: u64,
    end: u64,
    is_first: bool,
}

enum UsageReadSource<'a> {
    Whole(&'a File),
    #[cfg(unix)]
    Range {
        file: &'a File,
        pos: u64,
        end: u64,
    },
}

impl Read for UsageReadSource<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            UsageReadSource::Whole(file) => {
                let mut handle = *file;
                handle.read(buf)
            }
            #[cfg(unix)]
            UsageReadSource::Range { file, pos, end } => {
                if *pos >= *end {
                    return Ok(0);
                }
                let to_read = ((*end - *pos) as usize).min(buf.len());
                let n = pread_at_unix(file, *pos, &mut buf[..to_read])?;
                if n == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "usage partition ended before its planned range",
                    ));
                }
                *pos += n as u64;
                Ok(n)
            }
        }
    }
}

#[cfg(unix)]
struct InlinePrefixHash {
    hasher: Sha256,
    last_byte: Option<u8>,
}

#[allow(clippy::too_many_arguments)]
fn scan_usage_file_source(
    idx: usize,
    file: &File,
    range: Option<UsageFileRange>,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&HashSet<String>>,
    stop: &AtomicBool,
    cancel: Option<&AtomicBool>,
    scratch: &mut UsageWorkerScratch,
    readline_unicode_separators: bool,
    reject_forked_rows: bool,
    bytes_read_out: Option<&mut u64>,
    #[cfg(unix)] mut inline_hash: Option<&mut InlinePrefixHash>,
) -> UsageFileResult {
    let mut source = match range {
        Some(range) => {
            #[cfg(unix)]
            {
                UsageReadSource::Range {
                    file,
                    pos: range.start,
                    end: range.end,
                }
            }
            #[cfg(not(unix))]
            {
                let _ = range;
                UsageReadSource::Whole(file)
            }
        }
        None => UsageReadSource::Whole(file),
    };
    let mut header: Option<UsageHeader> = if range.is_some_and(|r| !r.is_first) {
        Some(UsageHeader {
            session_id: String::new(),
            cwd: String::new(),
            timestamp: None,
        })
    } else {
        None
    };
    let mut collect_exec_ids = !omit_exec_ids_default || force_keep_exec_ids;
    let mut accum = FileUsageAccum::default();
    let mut last_line_ts: Option<String> = None;
    let mut last_ts_fallback: Option<String> = None;
    let mut has_rows = false;
    let mut pending_cr = false;
    let mut bytes_read = 0u64;
    scratch.line_buf.clear();

    let mut process_line = |line_bytes: &[u8],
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
            match trim_js_line_bytes(line_bytes) {
                Some(t) => t,
                None => return Ok(true),
            }
        };

        let has_raw_forked = contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 7);
        if has_raw_forked && fork_row_is_dropped(trimmed)? {
            if reject_forked_rows {
                return Err(());
            }
            return Ok(true);
        }

        let is_first = header.is_none();
        let parsed = if is_first {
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
                        let mut parsed = parse_usage_telemetry_line(trimmed, need_execution_id)?;
                        parsed.ui_event = None;
                        parsed
                    }
                    FastUsageLine::Forked => {
                        if reject_forked_rows {
                            return Err(());
                        }
                        return Ok(true);
                    }
                }
            }
        } else {
            let check_top_forked = has_raw_forked && trimmed.len() > FORK_PARSE_UTF8_BOUND;
            match scan_usage_line_fast(trimmed, check_top_forked) {
                Err(()) => {
                    if has_raw_forked {
                        return Err(());
                    }
                    let recovered_tail = last_recoverable_json_object(line_bytes)?;
                    if recovered_tail.is_some()
                        && contains_bytes_anchored(trimmed, b"\"ui_telemetry\"", 3)
                    {
                        return Err(());
                    }
                    parse_malformed_usage_line(line_bytes, trimmed, recovered_tail)?
                }
                Ok(FastUsageLine::Forked) => {
                    if reject_forked_rows {
                        return Err(());
                    }
                    return Ok(true);
                }
                Ok(FastUsageLine::NonTelemetry {
                    top_timestamp,
                    row_ts_differs,
                }) => ParsedUsageLine {
                    top_timestamp,
                    row_ts_differs,
                    ui_event: None,
                },
                Ok(FastUsageLine::NeedsTelemetry) => {
                    let need_execution_id = *collect_exec_ids || after_ms.is_some();
                    let mut parsed = match parse_usage_telemetry_line(trimmed, need_execution_id) {
                        Ok(parsed) => parsed,
                        Err(()) => {
                            if has_raw_forked || last_recoverable_json_object(line_bytes)?.is_some()
                            {
                                return Err(());
                            }
                            parse_malformed_usage_line(line_bytes, trimmed, None)?
                        }
                    };
                    if !contains_bytes_anchored(trimmed, b"\"ui_telemetry\"", 3) {
                        parsed.ui_event = None;
                    }
                    parsed
                }
            }
        };

        if has_raw_forked && !nested_fork_restringify_safe(trimmed, parsed.top_timestamp.as_deref())
        {
            return Err(());
        }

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
        has_rows = true;
        *last_line_ts = parsed.top_timestamp;

        if let Some(ev) = parsed.ui_event {
            apply_ui_telemetry_event(accum, ev, row_time, after_ms, *collect_exec_ids)?;
        }
        Ok(true)
    };

    let mut process_node_line = |line_bytes: &[u8],
                                 header: &mut Option<UsageHeader>,
                                 collect_exec_ids: &mut bool,
                                 accum: &mut FileUsageAccum,
                                 last_line_ts: &mut Option<String>,
                                 last_ts_fallback: &mut Option<String>|
     -> Result<bool, ()> {
        if !readline_unicode_separators || !has_unicode_line_sep(line_bytes) {
            return process_line(
                line_bytes,
                header,
                collect_exec_ids,
                accum,
                last_line_ts,
                last_ts_fallback,
            );
        }
        let mut start = 0usize;
        let mut i = 0usize;
        while i + 2 < line_bytes.len() {
            if line_bytes[i] == 0xE2
                && line_bytes[i + 1] == 0x80
                && (line_bytes[i + 2] == 0xA8 || line_bytes[i + 2] == 0xA9)
            {
                if !process_line(
                    &line_bytes[start..i],
                    header,
                    collect_exec_ids,
                    accum,
                    last_line_ts,
                    last_ts_fallback,
                )? {
                    return Ok(false);
                }
                i += 3;
                start = i;
            } else {
                i += 1;
            }
        }
        process_line(
            &line_bytes[start..],
            header,
            collect_exec_ids,
            accum,
            last_line_ts,
            last_ts_fallback,
        )
    };

    loop {
        if stop.load(Ordering::Relaxed)
            || (header.is_some() && cancel.is_some_and(|c| c.load(Ordering::Relaxed)))
        {
            return UsageFileResult::Fallback { idx };
        }
        let n = match source.read(&mut scratch.read_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return UsageFileResult::Fallback { idx },
        };
        bytes_read = bytes_read.saturating_add(n as u64);
        #[cfg(unix)]
        if let Some(h) = inline_hash.as_deref_mut() {
            h.hasher.update(&scratch.read_buf[..n]);
            h.last_byte = Some(scratch.read_buf[n - 1]);
        }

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
            let term = if i < n {
                Some(scratch.read_buf[i])
            } else {
                None
            };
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
                match process_node_line(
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
        match process_node_line(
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

    if let Some(out) = bytes_read_out {
        *out = bytes_read;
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
                has_rows,
                accum,
                omit_exec_ids: !collect_exec_ids,
                resume_meta: None,
            }
        }
        None => UsageFileResult::Empty { idx },
    }
}

#[cfg(unix)]
fn merge_usage_partitions(
    idx: usize,
    partitions: Vec<Option<UsageFileResult>>,
    collect_exec_ids: bool,
) -> UsageFileResult {
    let mut header = None;
    let mut end_timestamp: Option<Option<String>> = None;
    let mut last_ts_fallback = None;
    let mut accum = FileUsageAccum::default();
    for (part_idx, partition) in partitions.into_iter().enumerate() {
        let Some(partition) = partition else {
            return UsageFileResult::Fallback { idx };
        };
        match partition {
            UsageFileResult::Ok {
                header: part_header,
                end_timestamp: part_end,
                last_ts_fallback: part_fallback,
                has_rows,
                accum: part_accum,
                ..
            } => {
                if part_idx == 0 {
                    header = Some(part_header);
                }
                if has_rows {
                    end_timestamp = Some(part_end);
                }
                if part_fallback.is_some() {
                    last_ts_fallback = part_fallback;
                }
                if accum.merge_from(part_accum).is_err() || !accum.all_counters_finite() {
                    return UsageFileResult::Fallback { idx };
                }
            }
            UsageFileResult::Empty { .. } => return UsageFileResult::Empty { idx },
            UsageFileResult::Skip { .. } => return UsageFileResult::Skip { idx },
            UsageFileResult::Fallback { .. } | UsageFileResult::Delta { .. } => {
                return UsageFileResult::Fallback { idx };
            }
        }
    }
    match header {
        Some(header) => UsageFileResult::Ok {
            idx,
            header,
            has_rows: end_timestamp.is_some(),
            end_timestamp: end_timestamp.flatten(),
            last_ts_fallback,
            accum,
            omit_exec_ids: !collect_exec_ids,
            resume_meta: None,
        },
        None => UsageFileResult::Empty { idx },
    }
}

#[cfg(unix)]
fn usage_next_newline_bounded(file: &File, offset: u64, file_size: u64) -> io::Result<Option<u64>> {
    let limit = offset
        .saturating_add(USAGE_MT_BOUNDARY_PROBE_BYTES as u64)
        .min(file_size);
    let mut pos = offset;
    let mut buf = [0u8; 16 * 1024];
    while pos < limit {
        let to_read = ((limit - pos) as usize).min(buf.len());
        let n = match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => return Ok(None),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if let Some(rel) = find_lf_fast(&buf[..n]) {
            return Ok(Some(pos + rel as u64));
        }
        pos += n as u64;
    }
    Ok(None)
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn scan_usage_file_mt_unix(
    idx: usize,
    file: &File,
    expected_size: u64,
    threads: usize,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&HashSet<String>>,
    stop: &AtomicBool,
    readline_unicode_separators: bool,
) -> Option<UsageFileResult> {
    // Persistent worker mode reuses the shared compute pool instead of one scoped
    // thread per partition. The choice is made here rather than inside the seam so
    // the injectable-seam refusal witness stays independent of ambient pool state.
    if is_global_pool_active() {
        return scan_usage_file_mt_unix_pooled(
            idx,
            file,
            expected_size,
            threads,
            after_ms,
            omit_exec_ids_default,
            force_keep_exec_ids,
            keep_exec_id_sessions,
            stop,
            readline_unicode_separators,
        );
    }
    scan_usage_file_mt_unix_with(
        idx,
        file,
        expected_size,
        threads,
        after_ms,
        omit_exec_ids_default,
        force_keep_exec_ids,
        keep_exec_id_sessions,
        stop,
        readline_unicode_separators,
        |scope, worker| thread::Builder::new().spawn_scoped(scope, worker),
    )
}

// Both executors share the boundary probe so they cannot drift on where a
// partition starts.
#[cfg(unix)]
fn usage_partition_boundaries(
    file: &File,
    expected_size: u64,
    threads: usize,
) -> Option<Vec<u64>> {
    let num_parts = threads.clamp(2, 8);
    let mut boundaries = Vec::with_capacity(num_parts + 1);
    boundaries.push(0);
    for part in 1..num_parts {
        let raw = (expected_size / num_parts as u64) * part as u64;
        if raw <= *boundaries.last().unwrap() {
            continue;
        }
        match usage_next_newline_bounded(file, raw, expected_size) {
            Ok(Some(newline)) if newline + 1 < expected_size => {
                let next = newline + 1;
                if next > *boundaries.last().unwrap() {
                    boundaries.push(next);
                }
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => return None,
        }
    }
    boundaries.push(expected_size);
    if boundaries.len() - 1 < 2 {
        return None;
    }
    Some(boundaries)
}

// Merging is shared for the same reason: partial sums must fail closed
// identically whichever executor produced them.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn finish_usage_partitions(
    idx: usize,
    results: Vec<Option<UsageFileResult>>,
    expected_omit_exec_ids: bool,
    keep_exec_ids: bool,
    spawn_failed: bool,
    need_rescan: &AtomicBool,
    saw_real_fallback: &AtomicBool,
) -> Option<UsageFileResult> {
    if spawn_failed
        || need_rescan.load(Ordering::Relaxed)
        || matches!(results.first(), Some(Some(UsageFileResult::Empty { .. })))
    {
        return None;
    }
    if saw_real_fallback.load(Ordering::Relaxed) {
        return Some(UsageFileResult::Fallback { idx });
    }
    let Some(Some(UsageFileResult::Ok {
        omit_exec_ids: part0_omit_exec_ids,
        ..
    })) = results.first()
    else {
        return None;
    };
    if *part0_omit_exec_ids != expected_omit_exec_ids {
        // Partition 0's header sessionId matched `keep_exec_id_sessions` even
        // though the filename did not, so later partitions ran without
        // collecting execution IDs. Rescan sequentially for full parity.
        return None;
    }
    // f64 addition is not associative. With fractional inputs, or when the
    // combined magnitude across partitions reaches 2^53, merging per-partition
    // partial sums drifts from the sequential/JavaScript left-to-right order,
    // so rescan this file sequentially rather than merge partial sums.
    let mut total_float_input_abs = 0.0_f64;
    for result in &results {
        if let Some(UsageFileResult::Ok { accum, .. }) = result {
            if !accum.merge_is_exact() {
                return None;
            }
            total_float_input_abs += accum.float_input_abs;
        }
    }
    if !(total_float_input_abs < 9_007_199_254_740_992.0) {
        return None;
    }
    Some(merge_usage_partitions(idx, results, keep_exec_ids))
}

// Each partition builds its own closure here, so no caller can name the worker
// type; the seam takes them boxed to stay injectable for refusal tests.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn scan_usage_file_mt_unix_with<S>(
    idx: usize,
    file: &File,
    expected_size: u64,
    threads: usize,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&HashSet<String>>,
    stop: &AtomicBool,
    readline_unicode_separators: bool,
    mut spawn: S,
) -> Option<UsageFileResult>
where
    S: for<'scope, 'env> FnMut(
        &'scope thread::Scope<'scope, 'env>,
        Box<dyn FnOnce() -> UsageFileResult + Send + 'scope>,
    )
        -> io::Result<thread::ScopedJoinHandle<'scope, UsageFileResult>>,
{
    let boundaries = usage_partition_boundaries(file, expected_size, threads)?;
    let part_count = boundaries.len() - 1;
    let expected_omit_exec_ids = omit_exec_ids_default && !force_keep_exec_ids;
    let cancel_file = AtomicBool::new(false);
    let need_rescan = AtomicBool::new(false);
    let saw_real_fallback = AtomicBool::new(false);
    let mut spawn_failed = false;
    let mut results: Vec<Option<UsageFileResult>> = (0..part_count).map(|_| None).collect();
    thread::scope(|scope| {
        let mut workers = Vec::with_capacity(part_count);
        for part in 0..part_count {
            let cancel_ref = &cancel_file;
            let need_rescan_ref = &need_rescan;
            let saw_real_fallback_ref = &saw_real_fallback;
            let range = UsageFileRange {
                start: boundaries[part],
                end: boundaries[part + 1],
                is_first: part == 0,
            };
            let spawned = spawn(
                scope,
                Box::new(move || {
                    let mut scratch = UsageWorkerScratch::new();
                    let result = scan_usage_file_source(
                        idx,
                        file,
                        Some(range),
                        after_ms,
                        omit_exec_ids_default,
                        force_keep_exec_ids,
                        keep_exec_id_sessions,
                        stop,
                        Some(cancel_ref),
                        &mut scratch,
                        readline_unicode_separators,
                        false,
                        None,
                        None,
                    );
                    match &result {
                        UsageFileResult::Ok {
                            accum,
                            omit_exec_ids,
                            ..
                        } => {
                            if !accum.merge_is_exact()
                                || (part == 0 && *omit_exec_ids != expected_omit_exec_ids)
                            {
                                need_rescan_ref.store(true, Ordering::Relaxed);
                                cancel_ref.store(true, Ordering::Release);
                            }
                        }
                        UsageFileResult::Fallback { .. } | UsageFileResult::Delta { .. } => {
                            if !cancel_ref.load(Ordering::Acquire) {
                                saw_real_fallback_ref.store(true, Ordering::Relaxed);
                                cancel_ref.store(true, Ordering::Release);
                            }
                        }
                        UsageFileResult::Empty { .. } | UsageFileResult::Skip { .. } => {
                            need_rescan_ref.store(true, Ordering::Relaxed);
                            cancel_ref.store(true, Ordering::Release);
                        }
                    }
                    result
                }),
            );
            match spawned {
                Ok(worker) => workers.push(worker),
                Err(_) => {
                    cancel_file.store(true, Ordering::Release);
                    spawn_failed = true;
                    break;
                }
            }
        }
        // Scope completion alone can precede thread teardown. Join before reusing slots.
        for (slot, worker) in results.iter_mut().zip(workers) {
            *slot = worker.join().ok();
            if slot.is_none() {
                need_rescan.store(true, Ordering::Relaxed);
            }
        }
    });
    finish_usage_partitions(
        idx,
        results,
        expected_omit_exec_ids,
        !omit_exec_ids_default || force_keep_exec_ids,
        spawn_failed,
        &need_rescan,
        &saw_real_fallback,
    )
}

// Persistent-pool executor: the caller drives the partition queue itself, so a
// saturated pool still completes every partition without spawning OS threads.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn scan_usage_file_mt_unix_pooled(
    idx: usize,
    file: &File,
    expected_size: u64,
    threads: usize,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    keep_exec_id_sessions: Option<&HashSet<String>>,
    stop: &AtomicBool,
    readline_unicode_separators: bool,
) -> Option<UsageFileResult> {
    let boundaries = usage_partition_boundaries(file, expected_size, threads)?;
    let part_count = boundaries.len() - 1;
    let expected_omit_exec_ids = omit_exec_ids_default && !force_keep_exec_ids;
    let cancel_file = AtomicBool::new(false);
    let need_rescan = AtomicBool::new(false);
    let saw_real_fallback = AtomicBool::new(false);
    let mut results: Vec<Option<UsageFileResult>> = (0..part_count).map(|_| None).collect();
    let slots: Vec<Mutex<Option<UsageFileResult>>> =
        (0..part_count).map(|_| Mutex::new(None)).collect();
    let next_part = AtomicUsize::new(0);
    parallel_workers(part_count, || {
        let mut scratch = UsageWorkerScratch::new();
        loop {
            if cancel_file.load(Ordering::Acquire) || stop.load(Ordering::Relaxed) {
                break;
            }
            let part = next_part.fetch_add(1, Ordering::Relaxed);
            if part >= part_count {
                break;
            }
            let range = UsageFileRange {
                start: boundaries[part],
                end: boundaries[part + 1],
                is_first: part == 0,
            };
            let result = scan_usage_file_source(
                idx,
                file,
                Some(range),
                after_ms,
                omit_exec_ids_default,
                force_keep_exec_ids,
                keep_exec_id_sessions,
                stop,
                Some(&cancel_file),
                &mut scratch,
                readline_unicode_separators,
                false,
                None,
                None,
            );
            match &result {
                UsageFileResult::Ok {
                    accum,
                    omit_exec_ids,
                    ..
                } => {
                    if !accum.merge_is_exact()
                        || (part == 0 && *omit_exec_ids != expected_omit_exec_ids)
                    {
                        need_rescan.store(true, Ordering::Relaxed);
                        cancel_file.store(true, Ordering::Release);
                    }
                }
                UsageFileResult::Fallback { .. } | UsageFileResult::Delta { .. } => {
                    if !cancel_file.load(Ordering::Acquire) {
                        saw_real_fallback.store(true, Ordering::Relaxed);
                        cancel_file.store(true, Ordering::Release);
                    }
                }
                UsageFileResult::Empty { .. } | UsageFileResult::Skip { .. } => {
                    need_rescan.store(true, Ordering::Relaxed);
                    cancel_file.store(true, Ordering::Release);
                }
            }
            *slots[part].lock().unwrap_or_else(|e| e.into_inner()) = Some(result);
        }
    });
    for (dst, slot) in results.iter_mut().zip(slots) {
        *dst = slot.into_inner().unwrap_or_else(|e| e.into_inner());
        if dst.is_none() && !saw_real_fallback.load(Ordering::Relaxed) {
            need_rescan.store(true, Ordering::Relaxed);
        }
    }
    finish_usage_partitions(
        idx,
        results,
        expected_omit_exec_ids,
        !omit_exec_ids_default || force_keep_exec_ids,
        false,
        &need_rescan,
        &saw_real_fallback,
    )
}

#[cfg(unix)]
fn change_time_ns(meta: &fs::Metadata) -> i128 {
    use std::os::unix::fs::MetadataExt;
    i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec())
}

#[cfg(unix)]
fn same_file_snapshot(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    let sa = file_stamp(a);
    let sb = file_stamp(b);
    let (da, ia) = file_dev_ino(a);
    let (db, ib) = file_dev_ino(b);
    change_time_ns(a) == change_time_ns(b)
        && sa.size == sb.size
        && sa.mtime_secs == sb.mtime_secs
        && sa.mtime_nanos == sb.mtime_nanos
        && da.is_some()
        && da == db
        && ia.is_some()
        && ia == ib
}

#[cfg(unix)]
fn same_meta_snapshot(meta: &fs::Metadata, expected: &UsageFileMeta) -> bool {
    let stamp = file_stamp(meta);
    let (dev, ino) = file_dev_ino(meta);
    Some(change_time_ns(meta)) == expected.ctime_ns
        && stamp.size == expected.size
        && stamp.mtime_secs == expected.mtime_secs
        && stamp.mtime_nanos == expected.mtime_nanos
        && dev.is_some()
        && dev == expected.dev
        && ino.is_some()
        && ino == expected.ino
}

// Sampling misses rewrites followed by growth. Retain the hash state so the
// next checkpoint extends the verified prefix without a second prefix read.
#[cfg(unix)]
fn hash_usage_through(file: &File, mut hash: Sha256, end: u64, buf: &mut [u8]) -> Option<Sha256> {
    let mut last = None;
    while hash.total_len < end {
        let len = (end - hash.total_len).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, hash.total_len, &mut buf[..len]).ok()?;
        if n == 0 {
            return None;
        }
        hash.update(&buf[..n]);
        last = Some(buf[n - 1]);
    }
    (last == Some(b'\n')).then_some(hash)
}

#[cfg(unix)]
fn usage_prefix_fingerprint_unix(file: &File, prefix_size: u64) -> Option<String> {
    let mut buf = vec![0; USAGE_READ_BUF_SIZE];
    Some(hex_encode(
        &hash_usage_through(file, Sha256::new(), prefix_size, &mut buf)?.finalize(),
    ))
}

#[cfg(unix)]
fn attach_usage_resume_meta_unix(
    file: &File,
    fmeta_before: &fs::Metadata,
    expected_meta: Option<&UsageFileMeta>,
    scanned_size: u64,
    after_ms: Option<i64>,
    prehashed: Option<InlinePrefixHash>,
    result: &mut UsageFileResult,
) {
    if after_ms.is_some() || scanned_size == 0 {
        return;
    }
    let UsageFileResult::Ok {
        accum, resume_meta, ..
    } = result
    else {
        return;
    };
    if !accum.merge_is_exact() {
        return;
    }
    let Ok(fmeta_after) = file.metadata() else {
        return;
    };
    if !same_file_snapshot(fmeta_before, &fmeta_after) || fmeta_after.len() != scanned_size {
        return;
    }
    if let Some(expected) = expected_meta {
        if !same_meta_snapshot(&fmeta_after, expected) {
            return;
        }
    }
    let (fp, fmeta_final) = if let Some(h) = prehashed {
        if h.hasher.total_len != scanned_size || h.last_byte != Some(b'\n') {
            return;
        }
        (hex_encode(&h.hasher.finalize()), fmeta_after)
    } else {
        let Some(fp) = usage_prefix_fingerprint_unix(file, scanned_size) else {
            return;
        };
        let Ok(fmeta_final) = file.metadata() else {
            return;
        };
        if !same_file_snapshot(fmeta_before, &fmeta_final) {
            return;
        }
        (fp, fmeta_final)
    };
    let (Some(dev), Some(ino)) = file_dev_ino(&fmeta_final) else {
        return;
    };
    let stamp = file_stamp(&fmeta_final);
    *resume_meta = Some(UsageResumeMeta {
        prefix_fingerprint: Some(fp),
        scanned_size,
        dev,
        ino,
        mtime_secs: stamp.mtime_secs,
        mtime_nanos: stamp.mtime_nanos,
        float_input_abs: accum.float_input_abs as u64,
    });
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn try_scan_usage_file_incremental_unix(
    idx: usize,
    file: &File,
    fmeta_before: &fs::Metadata,
    expected_meta: Option<&UsageFileMeta>,
    inc: &IncrementalUsageBase,
    after_ms: Option<i64>,
    omit_exec_ids_default: bool,
    force_keep_exec_ids: bool,
    stop: &AtomicBool,
    scratch: &mut UsageWorkerScratch,
    readline_unicode_separators: bool,
) -> Option<UsageFileResult> {
    if after_ms.is_some() || inc.cached_size == 0 {
        return None;
    }
    let effective_omit = omit_exec_ids_default && !force_keep_exec_ids;
    if effective_omit != inc.omit_exec_ids {
        return None;
    }
    let (Some(dev), Some(ino)) = file_dev_ino(fmeta_before) else {
        return None;
    };
    if dev != inc.dev || ino != inc.ino {
        return None;
    }
    let end_size = fmeta_before.len();
    if end_size <= inc.cached_size {
        return None;
    }
    if let Some(expected) = expected_meta {
        if !same_meta_snapshot(fmeta_before, expected) {
            return None;
        }
    }
    let prefix = hash_usage_through(file, Sha256::new(), inc.cached_size, &mut scratch.read_buf)?;
    if hex_encode(&prefix.clone().finalize()) != inc.prefix_fingerprint {
        return None;
    }

    let range = UsageFileRange {
        start: inc.cached_size,
        end: end_size,
        is_first: false,
    };
    let mut tail_hash = InlinePrefixHash {
        hasher: prefix,
        last_byte: None,
    };
    let UsageFileResult::Ok {
        end_timestamp,
        last_ts_fallback,
        has_rows,
        accum,
        omit_exec_ids,
        ..
    } = scan_usage_file_source(
        idx,
        file,
        Some(range),
        None,
        omit_exec_ids_default,
        force_keep_exec_ids,
        None,
        stop,
        None,
        scratch,
        readline_unicode_separators,
        true,
        None,
        Some(&mut tail_hash),
    )
    else {
        return None;
    };

    if omit_exec_ids != effective_omit || !accum.merge_is_exact() || !accum.all_counters_finite() {
        return None;
    }
    let combined_float_abs = inc.float_input_abs + accum.float_input_abs;
    if !(combined_float_abs < 9_007_199_254_740_992.0) {
        return None;
    }
    if effective_omit
        && inc
            .seen_exec_id_events
            .saturating_add(accum.seen_exec_id_events)
            > MAX_TRACKED_EXECUTION_IDS
    {
        return None;
    }

    let fmeta_after = file.metadata().ok()?;
    if !same_file_snapshot(fmeta_before, &fmeta_after) {
        return None;
    }
    if tail_hash.hasher.total_len != end_size || tail_hash.last_byte != Some(b'\n') {
        return None;
    }
    let new_fp = Some(hex_encode(&tail_hash.hasher.finalize()));
    let stamp = file_stamp(&fmeta_after);
    Some(UsageFileResult::Delta {
        idx,
        end_timestamp,
        last_ts_fallback,
        has_rows,
        resume_meta: UsageResumeMeta {
            prefix_fingerprint: new_fp,
            scanned_size: end_size,
            dev,
            ino,
            mtime_secs: stamp.mtime_secs,
            mtime_nanos: stamp.mtime_nanos,
            float_input_abs: accum.float_input_abs as u64,
        },
        accum,
        omit_exec_ids,
    })
}

fn scan_one_usage_file_with_base(
    idx: usize,
    path_str: &str,
    request: &UsageScanRequest<'_>,
    stop: &AtomicBool,
    scratch: &mut UsageWorkerScratch,
    partition_slots: &AtomicUsize,
) -> UsageFileResult {
    let &UsageScanRequest {
        after_ms,
        omit_exec_ids_default,
        force_keep_exec_ids,
        keep_exec_id_sessions,
        expected_meta,
        incremental_base,
        readline_unicode_separators,
    } = request;
    let (file, fmeta_before) = match open_regular_nofollow(Path::new(path_str)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => return UsageFileResult::Skip { idx },
        SafeOpen::Fallback => return UsageFileResult::Fallback { idx },
    };
    #[cfg(unix)]
    if let Some(inc) = incremental_base {
        if let Some(delta) = try_scan_usage_file_incremental_unix(
            idx,
            &file,
            &fmeta_before,
            expected_meta,
            inc,
            after_ms,
            omit_exec_ids_default,
            force_keep_exec_ids,
            stop,
            scratch,
            readline_unicode_separators,
        ) {
            return delta;
        }
    }
    #[cfg(not(unix))]
    let _ = (&fmeta_before, expected_meta, incremental_base);

    #[cfg(unix)]
    let available = partition_slots.load(Ordering::Relaxed);
    #[cfg(unix)]
    if available >= 2 {
        let expected_size = fmeta_before.len();
        if expected_size >= USAGE_SINGLE_FILE_MT_MIN_BYTES {
            // Never wait for another file: use sequential I/O when the batch is busy.
            let reserved = available.min(8);
            if partition_slots
                .compare_exchange(
                    available,
                    available - reserved,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                )
                .is_ok()
            {
                let result = scan_usage_file_mt_unix(
                    idx,
                    &file,
                    expected_size,
                    reserved,
                    after_ms,
                    omit_exec_ids_default,
                    force_keep_exec_ids,
                    keep_exec_id_sessions,
                    stop,
                    readline_unicode_separators,
                );
                partition_slots.fetch_add(reserved, Ordering::Relaxed);
                if let Some(mut result) = result {
                    attach_usage_resume_meta_unix(
                        &file,
                        &fmeta_before,
                        expected_meta,
                        expected_size,
                        after_ms,
                        None,
                        &mut result,
                    );
                    return result;
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = partition_slots;
    let mut bytes_read = 0u64;
    #[cfg(unix)]
    let mut inline_hash = (after_ms.is_none()
        && fmeta_before.len() > 0
        && expected_meta.is_none_or(|expected| same_meta_snapshot(&fmeta_before, expected)))
    .then(|| InlinePrefixHash {
        hasher: Sha256::new(),
        last_byte: None,
    });
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut result = scan_usage_file_source(
        idx,
        &file,
        None,
        after_ms,
        omit_exec_ids_default,
        force_keep_exec_ids,
        keep_exec_id_sessions,
        stop,
        None,
        scratch,
        readline_unicode_separators,
        false,
        Some(&mut bytes_read),
        #[cfg(unix)]
        inline_hash.as_mut(),
    );
    #[cfg(unix)]
    attach_usage_resume_meta_unix(
        &file,
        &fmeta_before,
        expected_meta,
        bytes_read,
        after_ms,
        inline_hash,
        &mut result,
    );
    #[cfg(not(unix))]
    let _ = bytes_read;
    result
}

// Node readline may split a response frame even inside a quoted JSON string.
fn write_json_str<W: Write>(w: &mut W, value: &str) -> io::Result<()> {
    if !has_unicode_line_sep(value.as_bytes()) {
        return crate::json::write_json_str(w, value);
    }
    let mut encoded = Vec::new();
    crate::json::write_json_str(&mut encoded, value)?;
    let mut start = 0;
    for (i, bytes) in encoded.windows(3).enumerate() {
        if matches!(bytes, [0xe2, 0x80, 0xa8 | 0xa9]) {
            w.write_all(&encoded[start..i])?;
            w.write_all(if bytes[2] == 0xa8 {
                b"\\u2028"
            } else {
                b"\\u2029"
            })?;
            start = i + 3;
        }
    }
    w.write_all(&encoded[start..])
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
    write!(w, ",\"ms\":{},\"mn\":{}", meta.mtime_secs, meta.mtime_nanos)?;
    if let Some(ns) = meta.ctime_ns {
        write!(w, ",\"ctimeNs\":\"{}\"", ns)?;
    }
    if let (Some(dev), Some(ino)) = (meta.dev, meta.ino) {
        write!(w, ",\"dev\":\"{}\",\"ino\":\"{}\"", dev, ino)?;
    }
    Ok(())
}

fn write_usage_resume_meta_fields<W: Write>(
    w: &mut W,
    resume: &UsageResumeMeta,
    is_delta: bool,
) -> io::Result<()> {
    if is_delta {
        write!(w, ",\"deltaFloatAbs\":{}", resume.float_input_abs)?;
    } else {
        write!(w, ",\"floatAbs\":{}", resume.float_input_abs)?;
    }
    if let Some(fp) = &resume.prefix_fingerprint {
        w.write_all(b",\"prefixFp\":")?;
        write_json_str(w, fp)?;
        write!(
            w,
            ",\"fpSize\":{},\"fpDev\":\"{}\",\"fpIno\":\"{}\",\"fpMs\":{},\"fpMn\":{}",
            resume.scanned_size, resume.dev, resume.ino, resume.mtime_secs, resume.mtime_nanos
        )?;
    }
    Ok(())
}

fn write_usage_accum_fields<W: Write>(
    w: &mut W,
    end_timestamp: &Option<String>,
    last_ts_fallback: &Option<String>,
    accum: &FileUsageAccum,
    omit_exec_ids: bool,
) -> io::Result<()> {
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

    if omit_exec_ids {
        w.write_all(b",\"executionIdsOmitted\":true")?;
        if accum.seen_exec_id_events > 0 {
            w.write_all(b",\"hasRequestExecutionIds\":true")?;
            write!(w, ",\"seenExecIdEvents\":{}", accum.seen_exec_id_events)?;
        }
    } else if accum.exec_ids_overflowed {
        w.write_all(b",\"execIdsOverflowed\":true")?;
    } else if !accum.request_execution_ids.is_empty() {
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
    Ok(())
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
            has_rows: _,
            accum,
            omit_exec_ids,
            resume_meta,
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
            write_usage_accum_fields(w, end_timestamp, last_ts_fallback, accum, *omit_exec_ids)?;
            if let Some(resume) = resume_meta {
                write_usage_resume_meta_fields(w, resume, false)?;
            }
            w.write_all(b"}\n")
        }
        UsageFileResult::Delta {
            idx,
            end_timestamp,
            last_ts_fallback,
            has_rows,
            accum,
            omit_exec_ids,
            resume_meta,
        } => {
            write!(w, "{{\"type\":\"file\",\"idx\":{}", idx)?;
            if let Some(m) = meta {
                write_usage_meta_fields(w, m)?;
            }
            write!(w, ",\"status\":\"delta\",\"hasRows\":{}", has_rows)?;
            write_usage_accum_fields(w, end_timestamp, last_ts_fallback, accum, *omit_exec_ids)?;
            write_usage_resume_meta_fields(w, resume_meta, true)?;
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
    dev: Option<u64>,
    ino: Option<u64>,
    ctime_ns: Option<i128>,
}

#[derive(Default)]
struct UsageDiscoveryManifest {
    selected_sessions: HashSet<String>,
    keep_exec_id_sessions: HashSet<String>,
    deferred_sessions: HashSet<String>,
    exempt_paths: HashSet<String>,
    after_ms_by_path: HashMap<String, i64>,
    cached_fingerprints: HashMap<String, CachedFingerprint>,
    incremental_bases: HashMap<String, IncrementalUsageBase>,
}

fn parse_incremental_base_fields(
    cached_size_str: &str,
    dev_str: &str,
    ino_str: &str,
    fp_str: &str,
    omit_exec_ids: bool,
    float_abs_str: &str,
    seen_exec_str: &str,
) -> Result<IncrementalUsageBase, &'static str> {
    let cached_size = cached_size_str
        .parse::<u64>()
        .map_err(|_| "invalid cachedSize in incremental base")?;
    if cached_size == 0 {
        return Err("cachedSize must be > 0 in incremental base");
    }
    let dev = dev_str
        .parse::<u64>()
        .map_err(|_| "invalid dev in incremental base")?;
    let ino = ino_str
        .parse::<u64>()
        .map_err(|_| "invalid ino in incremental base")?;
    if fp_str.len() != 64 || !fp_str.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid prefixFingerprint in incremental base");
    }
    let float_abs_u64 = float_abs_str
        .parse::<u64>()
        .map_err(|_| "invalid floatInputAbs in incremental base")?;
    if float_abs_u64 >= 9_007_199_254_740_992 {
        return Err("floatInputAbs out of safe integer range in incremental base");
    }
    let seen_exec_id_events = seen_exec_str
        .parse::<usize>()
        .map_err(|_| "invalid seenExecIdEvents in incremental base")?;
    if seen_exec_id_events > MAX_TRACKED_EXECUTION_IDS {
        return Err("seenExecIdEvents exceeds limit in incremental base");
    }
    Ok(IncrementalUsageBase {
        cached_size,
        dev,
        ino,
        prefix_fingerprint: fp_str.to_ascii_lowercase(),
        omit_exec_ids,
        float_input_abs: float_abs_u64 as f64,
        seen_exec_id_events,
    })
}

fn parse_usage_discovery_manifest_checked(stdin_buf: &str) -> Result<UsageDiscoveryManifest, String> {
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
                    return Err("invalid A manifest row".to_string());
                };
                let Ok(after_val) = after_str.parse::<i64>() else {
                    return Err(format!("invalid afterMs in manifest: {}", after_str));
                };
                manifest.after_ms_by_path.insert(p.to_string(), after_val);
            }
            "C" => {
                let (Some(p), Some(size_str), Some(t1)) =
                    (parts.next(), parts.next(), parts.next())
                else {
                    return Err("invalid C manifest row".to_string());
                };
                let Ok(size) = size_str.parse::<u64>() else {
                    return Err(format!("invalid size in manifest: {}", size_str));
                };
                let mtime = match parts.next() {
                    Some(t2) if !t2.is_empty() => {
                        let (Ok(secs), Ok(nanos)) = (t1.parse::<i64>(), t2.parse::<i64>()) else {
                            return Err("invalid exact mtime in manifest".to_string());
                        };
                        CachedMtime::Exact { secs, nanos }
                    }
                    _ => {
                        let Ok(ms) = t1.parse::<f64>() else {
                            return Err(format!("invalid mtimeMs in manifest: {}", t1));
                        };
                        if !ms.is_finite() {
                            return Err(format!("non-finite mtimeMs in manifest: {}", t1));
                        }
                        CachedMtime::Ms(ms)
                    }
                };
                let (dev, ino) = match (parts.next(), parts.next()) {
                    (Some(d), Some(i)) if !d.is_empty() && !i.is_empty() => {
                        let (Ok(dv), Ok(iv)) = (d.parse::<u64>(), i.parse::<u64>()) else {
                            return Err("invalid dev/ino in C manifest row".to_string());
                        };
                        (Some(dv), Some(iv))
                    }
                    (None, None) | (Some(""), None) | (Some(""), Some("")) => (None, None),
                    _ => {
                        return Err("invalid dev/ino pair in C manifest row".to_string());
                    }
                };
                manifest.cached_fingerprints.insert(
                    p.to_string(),
                    CachedFingerprint {
                        ctime_ns: match parts.next() {
                            None | Some("") => None,
                            Some(ns) => match ns.parse::<i128>() {
                                Ok(v) => Some(v),
                                Err(_) => {
                                    return Err(format!("invalid ctimeNs in C manifest row: {}", ns));
                                }
                            },
                        },
                        size,
                        mtime,
                        dev,
                        ino,
                    },
                );
            }
            "I" => {
                let (
                    Some(p),
                    Some(cached_size_str),
                    Some(dev_str),
                    Some(ino_str),
                    Some(fp_str),
                    Some(omit_str),
                    Some(float_abs_str),
                    Some(seen_exec_str),
                ) = (
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                )
                else {
                    return Err("invalid I manifest row".to_string());
                };
                let omit_exec_ids = match omit_str {
                    "0" => false,
                    "1" => true,
                    other => {
                        return Err(format!("invalid omitExecIds in I manifest row: {}", other));
                    }
                };
                match parse_incremental_base_fields(
                    cached_size_str,
                    dev_str,
                    ino_str,
                    fp_str,
                    omit_exec_ids,
                    float_abs_str,
                    seen_exec_str,
                ) {
                    Ok(base) => {
                        manifest.incremental_bases.insert(p.to_string(), base);
                    }
                    Err(msg) => {
                        return Err(format!("{}: {}", msg, p));
                    }
                }
            }
            _ => {
                return Err(format!("unknown manifest tag: {}", tag));
            }
        }
    }
    Ok(manifest)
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

// Each worker drains a shared atomic queue. On refusal the caller finishes the
// unclaimed work alongside any started workers and stops launching outer workers
// for this phase.
fn run_usage_worker_pool_with<'env, F, S>(worker_count: usize, worker: F, mut spawn: S)
where
    F: FnOnce() + Copy + Send + 'env,
    S: for<'scope> FnMut(
        &'scope thread::Scope<'scope, 'env>,
        F,
    ) -> io::Result<thread::ScopedJoinHandle<'scope, ()>>,
{
    thread::scope(|scope| {
        for _ in 0..worker_count {
            if spawn(scope, worker).is_err() {
                worker();
                break;
            }
        }
    });
}

fn run_usage_worker_pool<'env, F>(worker_count: usize, worker: F)
where
    F: Fn() + Copy + Send + Sync + 'env,
{
    if is_global_pool_active() {
        parallel_workers(worker_count, worker);
    } else {
        run_usage_worker_pool_with(worker_count, worker, |scope, worker| {
            thread::Builder::new().spawn_scoped(scope, worker)
        });
    }
}

fn cmd_summarize_usage_projects_dir_with_io<W: Write + Send>(
    projects_dir: &str,
    since_ms: Option<f64>,
    omit_execution_ids: bool,
    manifest_stdin: bool,
    threads: usize,
    readline_unicode_separators: bool,
    stdin_str: &str,
    sink: W,
    cancel: &AtomicBool,
) -> Result<(), UsageScanError> {
    let manifest = if manifest_stdin {
        parse_usage_discovery_manifest_checked(stdin_str).map_err(UsageScanError::Usage)?
    } else {
        UsageDiscoveryManifest::default()
    };

    if cancel.load(Ordering::Relaxed) {
        return Ok(());
    }

    let proj_entries = fs::read_dir(projects_dir)?;
    let mut proj_dirs: Vec<PathBuf> = Vec::new();
    for entry_res in proj_entries {
        let entry = entry_res?;
        proj_dirs.push(entry.path());
    }
    proj_dirs.sort_unstable_by(|a, b| a.file_name().cmp(&b.file_name()));

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, sink));
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(UsageScanError::Io(e));
        }
    }

    let dir_count = proj_dirs.len();
    let dir_results: Vec<Mutex<Option<DiscoveredChatsDir>>> =
        (0..dir_count).map(|_| Mutex::new(None)).collect();
    let next_dir = AtomicUsize::new(0);
    let disc_workers = threads.max(1).min(dir_count.max(1));

    let proj_dirs_ref = &proj_dirs;
    let dir_results_ref = &dir_results;
    let next_dir_ref = &next_dir;
    let selected_ref = &manifest.selected_sessions;
    run_usage_worker_pool(disc_workers, move || loop {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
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
            let is_regular_entry = ent.file_type().map(|ft| ft.is_file()).unwrap_or(false);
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
                                #[cfg(unix)]
                                ctime_ns: Some(change_time_ns(&meta)),
                                #[cfg(not(unix))]
                                ctime_ns: None,
                                dev: file_dev_ino(&meta).0,
                                ino: file_dev_ino(&meta).1,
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

    if cancel.load(Ordering::Relaxed) {
        return Ok(());
    }

    // Flatten in deterministic directory order and count paths per sessionId so
    // duplicate-session transcripts keep execution IDs automatically.
    let mut flat_entries: Vec<DiscoveredRawEntry> = Vec::new();
    let mut dir_errors: Vec<(String, String)> = Vec::new();
    let mut session_path_counts: HashMap<String, usize> = HashMap::new();
    for slot in dir_results {
        match slot.into_inner().unwrap() {
            Some(DiscoveredChatsDir::NonUtf8) => {
                return Err(UsageScanError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "non-utf8 path under projectsDir",
                )));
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
                        write!(
                            guard,
                            ",\"reg\":{},\"st\":\"stat_err\",\"err\":",
                            is_regular_entry
                        )?;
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
                            let id_match = match (fp.dev, fp.ino) {
                                (Some(d), Some(i)) => meta.dev == Some(d) && meta.ino == Some(i),
                                _ => true,
                            };
                            if fp.size == meta.size
                                && mtime_match
                                && id_match
                                && (fp.ctime_ns.is_none() || fp.ctime_ns == meta.ctime_ns)
                            {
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
            write!(
                guard,
                "{{\"type\":\"plan\",\"discovered\":{},\"toScan\":{}}}\n",
                total_discovered,
                scan_tasks.len()
            )?;
            guard.flush()
        })();
        if let Err(e) = emit_discovery_res {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(UsageScanError::Io(e));
        }
    }

    let task_count = scan_tasks.len();
    let next_task = AtomicUsize::new(0);
    let local_stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let scan_workers = threads.max(1).min(task_count.max(1));
    let partition_slots = &AtomicUsize::new(threads);

    if task_count > 0 {
        let tasks_ref = &scan_tasks;
        let next_ref = &next_task;
        let local_stop_ref = &local_stop;
        let out_ref = &out;
        let err_ref = &write_error;
        let keep_ref = &manifest.keep_exec_id_sessions;
        let inc_ref = &manifest.incremental_bases;
        run_usage_worker_pool(scan_workers, move || {
            let mut scratch = UsageWorkerScratch::new();
            loop {
                if cancel.load(Ordering::Relaxed) || local_stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let ti = next_ref.fetch_add(1, Ordering::Relaxed);
                if ti >= task_count {
                    break;
                }
                let task = &tasks_ref[ti];
                let res = scan_one_usage_file_with_base(
                    task.idx,
                    &task.meta.path,
                    &UsageScanRequest {
                        after_ms: task.after_ms,
                        omit_exec_ids_default: omit_execution_ids,
                        force_keep_exec_ids: task.force_keep_exec_ids,
                        keep_exec_id_sessions: Some(keep_ref),
                        expected_meta: Some(&task.meta),
                        incremental_base: inc_ref.get(&task.meta.path),
                        readline_unicode_separators,
                    },
                    cancel,
                    &mut scratch,
                    partition_slots,
                );
                if cancel.load(Ordering::Relaxed) || local_stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let mut guard = out_ref.lock().unwrap();
                if let Err(e) = emit_usage_file_result(&mut *guard, &res, Some(&task.meta)) {
                    local_stop_ref.store(true, Ordering::Relaxed);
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

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(UsageScanError::Io(err));
    }
    if cancel.load(Ordering::Relaxed) || local_stop.load(Ordering::Relaxed) {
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
        return Err(UsageScanError::Io(e));
    }
    Ok(())
}

pub(crate) fn cmd_summarize_usage_with_io<W: Write + Send>(
    threads: usize,
    files_stdin: bool,
    projects_dir: Option<&str>,
    since_ms: Option<f64>,
    omit_execution_ids: bool,
    manifest_stdin: bool,
    readline_unicode_separators: bool,
    stdin_buf: &str,
    sink: W,
    cancel: &AtomicBool,
) -> Result<(), UsageScanError> {
    if let Some(dir) = projects_dir {
        if files_stdin {
            return Err(UsageScanError::Usage(
                "summarize-usage cannot combine --projects-dir with --files-stdin".to_string(),
            ));
        }
        return cmd_summarize_usage_projects_dir_with_io(
            dir,
            since_ms,
            omit_execution_ids,
            manifest_stdin,
            threads,
            readline_unicode_separators,
            stdin_buf,
            sink,
            cancel,
        );
    }
    if !files_stdin {
        return Err(UsageScanError::Usage(
            "summarize-usage requires --files-stdin or --projects-dir".to_string(),
        ));
    }
    let mut inputs: Vec<(&str, Option<i64>, bool, Option<IncrementalUsageBase>)> = Vec::new();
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
                    return Err(UsageScanError::Usage(format!(
                        "invalid afterMs on stdin: {}",
                        after_str
                    )));
                };
                Some(after_val)
            }
        };
        let force_keep_ids = match parts.next() {
            None | Some("") => false,
            Some("k") => true,
            Some(other) => {
                return Err(UsageScanError::Usage(format!(
                    "invalid file flag on stdin: {}",
                    other
                )));
            }
        };
        let incremental_base = match parts.next() {
            None | Some("") => None,
            Some(cached_size_str) => {
                let (
                    Some(dev_str),
                    Some(ino_str),
                    Some(fp_str),
                    Some(float_abs_str),
                    Some(seen_exec_str),
                ) = (
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                    parts.next(),
                )
                else {
                    return Err(UsageScanError::Usage(format!(
                        "invalid incremental columns on stdin: {}",
                        p
                    )));
                };
                match parse_incremental_base_fields(
                    cached_size_str,
                    dev_str,
                    ino_str,
                    fp_str,
                    omit_execution_ids && !force_keep_ids,
                    float_abs_str,
                    seen_exec_str,
                ) {
                    Ok(base) => Some(base),
                    Err(msg) => {
                        return Err(UsageScanError::Usage(format!("{}: {}", msg, p)));
                    }
                }
            }
        };
        inputs.push((p, after_ms, force_keep_ids, incremental_base));
    }

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, sink));
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(UsageScanError::Io(e));
        }
    }

    let total = inputs.len();
    let next_idx = AtomicUsize::new(0);
    let local_stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let worker_count = threads.max(1).min(total.max(1));
    let partition_slots = &AtomicUsize::new(threads);

    let inputs_ref = &inputs;
    let next_ref = &next_idx;
    let local_stop_ref = &local_stop;
    let out_ref = &out;
    let err_ref = &write_error;
    run_usage_worker_pool(worker_count, move || {
        let mut scratch = UsageWorkerScratch::new();
        loop {
            if cancel.load(Ordering::Relaxed) || local_stop_ref.load(Ordering::Relaxed) {
                break;
            }
            let idx = next_ref.fetch_add(1, Ordering::Relaxed);
            if idx >= total {
                break;
            }
            let (path_str, after_ms, force_keep_ids, ref inc_base) = inputs_ref[idx];
            let res = scan_one_usage_file_with_base(
                idx,
                path_str,
                &UsageScanRequest {
                    after_ms,
                    omit_exec_ids_default: omit_execution_ids,
                    force_keep_exec_ids: force_keep_ids,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: inc_base.as_ref(),
                    readline_unicode_separators,
                },
                cancel,
                &mut scratch,
                partition_slots,
            );
            if cancel.load(Ordering::Relaxed) || local_stop_ref.load(Ordering::Relaxed) {
                break;
            }
            let mut guard = out_ref.lock().unwrap();
            if let Err(e) = emit_usage_file_result(&mut *guard, &res, None) {
                local_stop_ref.store(true, Ordering::Relaxed);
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

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(UsageScanError::Io(err));
    }
    if cancel.load(Ordering::Relaxed) || local_stop.load(Ordering::Relaxed) {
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
        return Err(UsageScanError::Io(e));
    }
    Ok(())
}

pub(crate) fn cmd_summarize_usage(
    threads: usize,
    files_stdin: bool,
    projects_dir: Option<&str>,
    since_ms: Option<f64>,
    omit_execution_ids: bool,
    manifest_stdin: bool,
    readline_unicode_separators: bool,
) -> io::Result<()> {
    let mut stdin_buf = String::new();
    let needs_stdin = (projects_dir.is_some() && manifest_stdin) || (projects_dir.is_none() && files_stdin);
    if needs_stdin {
        io::stdin().read_to_string(&mut stdin_buf)?;
    }
    let cancel = AtomicBool::new(false);
    match cmd_summarize_usage_with_io(
        threads,
        files_stdin,
        projects_dir,
        since_ms,
        omit_execution_ids,
        manifest_stdin,
        readline_unicode_separators,
        &stdin_buf,
        io::stdout(),
        &cancel,
    ) {
        Ok(()) => Ok(()),
        Err(UsageScanError::Usage(msg)) => {
            eprintln!("{}", msg);
            std::process::exit(2);
        }
        Err(UsageScanError::Io(e)) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    fn parse_usage_discovery_manifest(stdin_buf: &str) -> super::UsageDiscoveryManifest {
        super::parse_usage_discovery_manifest_checked(stdin_buf).expect("valid test manifest")
    }

    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn scan_one_usage_file(
        idx: usize,
        path_str: &str,
        after_ms: Option<i64>,
        omit_exec_ids_default: bool,
        force_keep_exec_ids: bool,
        keep_exec_id_sessions: Option<&HashSet<String>>,
        stop: &AtomicBool,
        scratch: &mut UsageWorkerScratch,
        readline_unicode_separators: bool,
        partition_slots: &AtomicUsize,
    ) -> UsageFileResult {
        scan_one_usage_file_with_base(
            idx,
            path_str,
            &UsageScanRequest {
                after_ms,
                omit_exec_ids_default,
                force_keep_exec_ids,
                keep_exec_id_sessions,
                expected_meta: None,
                incremental_base: None,
                readline_unicode_separators,
            },
            stop,
            scratch,
            partition_slots,
        )
    }

    #[test]
    fn depth1_rejects_bracket_open_at_root_close_usage() {
        // `clean_close` must require bracket == 0: a root object closed while a
        // bracket is still open is malformed, and JS falls back on it.
        assert!(scan_usage_line_fast(br#"{"a":[1}"#, false).is_err());
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a":[1}"#),
            ForkCheck::Fallback
        ));
    }

    #[test]
    fn depth1_rejects_stray_close_bracket_usage() {
        // A `]` with no bracket open must bail rather than underflow the depth.
        // The fork fixture keeps the key's framing valid and re-opens a bracket
        // afterwards, so a wrapping decrement would land back at zero and pass
        // `clean_close` — only the stray-`]` guard rejects this line.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a"]:[1}"#),
            ForkCheck::Fallback
        ));
        assert!(scan_usage_line_fast(br#"{"a"]:[}"#, false).is_err());
    }

    #[test]
    fn depth1_rejects_stray_close_bracket_without_reopen_usage() {
        // The fixtures above re-open a bracket, so `clean_close` rejects them
        // even when the stray-`]` bail is skipped instead of underflowing.
        // With no bracket left open the walk reaches a clean close, so only
        // the bail itself rejects these lines.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","a"]:1}"#),
            ForkCheck::Fallback
        ));
        assert!(scan_usage_line_fast(br#"{"a"]:1}"#, false).is_err());
    }

    #[test]
    fn shared_string_scan_skips_the_escaped_byte_usage() {
        // An escaped quote inside a value must not close the token: skipping
        // only the backslash would read it as the closing quote and desync
        // every later token on the line. Pinned through both callers of the
        // shared scan — since #19618 the usage walk has its own scan, so a
        // fixture routed only through it would leave the helper unpinned.
        assert!(matches!(
            line_fork_check(br#"{"text":"a\"b","forkedFrom":"p"}"#),
            ForkCheck::Forked
        ));
        assert_eq!(
            scan_usage_line_fast(br#"{"type":"user","text":"a\"b","timestamp":"t"}"#, false),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("t".to_string()),
                row_ts_differs: false,
            })
        );
    }

    #[test]
    fn shared_scan_callers_pin_none_mapping_and_key_consumption_usage() {
        // The two callers of the shared scan each wire two things the helper
        // cannot pin for them: what an unterminated string maps to, and the
        // key-consumption reset. Without these a `None => Forked` / `None =>
        // true` mapping, or a dropped reset, keeps the whole suite green.
        assert!(matches!(
            line_fork_check(br#"{"forkedFrom":"p","x":"y}"#),
            ForkCheck::Fallback
        ));
        // A value that spells a key must not be read as one: the reset is what
        // disarms key position after the preceding key was consumed.
        assert!(matches!(
            line_fork_check(br#"{"text":"forkedFrom","forkedFrom":"p"}"#),
            ForkCheck::Forked
        ));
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
        assert!(scan_usage_line_fast(br#"{"a":["x","y"] "timestamp":"t"}"#, false).is_err());
    }

    use super::*;
    use crate::test_support::RecordingWriter;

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
                has_rows: true,
                accum: FileUsageAccum::default(),
                omit_exec_ids: false,
                resume_meta: None,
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
            recorder.flushed_frames[3]
                .starts_with("{\"type\":\"file\",\"idx\":3,\"status\":\"ok\"")
                && recorder.flushed_frames[3].ends_with('\n')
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
            ts(
                r#"{"text":"\"timestamp\":\"2020\"","timestamp":"2026-01-01T00:00:00.000Z"}"#
                    .as_bytes()
            ),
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
        // Node 22 retains raw separators inside the JSON line; the source
        // scanner dispatches split lines as a separate host-version concern.
        assert_eq!(
            scan("{\"text\":\"a\u{2028}b\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}".as_bytes()),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: false,
            })
        );
        assert_eq!(
            scan("{\"text\":\"a\u{2029}b\",\"timestamp\":\"2026-01-01T00:00:00.000Z\"}".as_bytes()),
            Ok(FastUsageLine::NonTelemetry {
                top_timestamp: Some("2026-01-01T00:00:00.000Z".to_string()),
                row_ts_differs: false,
            })
        );
        // Preserved fail-closed rejections.
        assert!(scan(
            br#"{"timestamp":"2026-01-01T00:00:00.000Z","timestamp":"2027-01-01T00:00:00.000Z"}"#
        )
        .is_err()); // duplicate top-level timestamp (JSON.parse last-wins divergence)
        assert_eq!(
            scan(r#"{"timest\u0061mp":"2026-01-01T00:00:00.000Z"}"#.as_bytes()),
            Ok(FastUsageLine::NeedsTelemetry)
        ); // escaped keys require the full field parser
        assert!(scan(br#"{"timestamp":"2026-01-01T00:00:00.000Z"}{"type":"user"}"#).is_err()); // glued objects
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
                has_rows: true,
                accum,
                omit_exec_ids: omit,
                resume_meta: None,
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
    fn usage_strings_round_trip_without_readline_separators() {
        let value = "\\\"\u{2028}\u{2029}中文\\u2028";
        let mut out = Vec::new();
        write_json_str(&mut out, value).unwrap();
        assert!(!has_unicode_line_sep(&out));
        assert_eq!(JsonParser::new(&out).parse_string().unwrap(), value);
    }

    #[test]
    fn raw_large_tail_timestamp_matches_js_colon_spacing() {
        assert!(raw_last_top_level_timestamp(br#"{"timestamp":"a\ud800","#).is_err());
        let pad = "x".repeat(64 * 1024);
        // JS `extractLastTopLevelTimestamp` skips spaces/tabs on both sides of
        // the colon, so every one of these must capture the depth-1 value.
        for sep in ["", " ", "\t", " \t "] {
            let input =
                format!("{{\"timestamp\"{sep}:\"2026-12-01T10:00:00.000Z\",\"pad\":\"{pad}\",}}");
            assert_eq!(
                raw_last_top_level_timestamp(input.as_bytes())
                    .unwrap()
                    .as_deref(),
                Some("2026-12-01T10:00:00.000Z"),
                "separator {sep:?}"
            );
        }
        // No colon: JS does not capture.
        let missing = format!("{{\"timestamp\" \"2026-12-01T10:00:00.000Z\",\"pad\":\"{pad}\",}}");
        assert_eq!(raw_last_top_level_timestamp(missing.as_bytes()), Ok(None));
        // Depth-2 only: JS does not capture.
        let nested = format!(
            "{{\"payload\":{{\"timestamp\":\"2026-12-01T10:00:00.000Z\"}},\"pad\":\"{pad}\",}}"
        );
        assert_eq!(raw_last_top_level_timestamp(nested.as_bytes()), Ok(None));
    }

    #[cfg(unix)]
    fn usage_result_bytes(result: &UsageFileResult) -> Vec<u8> {
        let mut out = Vec::new();
        write_usage_file_result(&mut out, result, None).unwrap();
        out
    }

    #[cfg(unix)]
    #[test]
    fn large_single_file_mt_matches_sequential_output() {
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-mt-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut text = String::from(
            "{\"sessionId\":\"s-mt\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n",
        );
        for i in 0..6000 {
            let event_name = match i % 3 {
                0 => "qwen-code.api_response",
                1 => "qwen-code.api_error",
                _ => "qwen-code.tool_call",
            };
            let ts = format!("2026-12-01T10:00:{:02}.000Z", i % 60);
            text.push_str(&format!(
                "{{\"sessionId\":\"s-mt\",\"cwd\":\"/p\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"{event_name}\",\"event.timestamp\":\"{ts}\",\"execution_id\":\"id-{}\",\"model\":\"m-{}\",\"function_name\":\"tool-{}\",\"duration_ms\":10,\"success\":true,\"input_token_count\":10,\"output_token_count\":5,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":15}}}}}}\n",
                i % 40,
                i % 2,
                i % 3,
            ));
            text.push_str(&format!(
                "{{\"timestamp\":\"{ts}\",\"text\":\"a\u{2028}b\",\"payload\":\"{}\"}}\n",
                "x".repeat(2600)
            ));
        }
        text.push_str(
            "{\"sessionId\":\"s-mt\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:59:00.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"payload\":",
        );
        assert!(text.len() as u64 >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        fs::write(&path, text).unwrap();
        let stop = AtomicBool::new(false);
        let mut sequential_scratch = UsageWorkerScratch::new();
        let sequential = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            Some(0),
            false,
            false,
            None,
            &stop,
            &mut sequential_scratch,
            true,
            &AtomicUsize::new(1),
        );
        let file = File::open(&path).unwrap();
        let len = file.metadata().unwrap().len();
        let mt =
            scan_usage_file_mt_unix(0, &file, len, 4, Some(0), false, false, None, &stop, true)
                .expect("expected a parallel scan without sequential retry");
        let tools =
            scan_usage_file_mt_unix(0, &file, len, 4, None, false, false, None, &stop, true);
        fs::remove_file(&path).unwrap();
        for result in [&sequential, &mt] {
            let UsageFileResult::Ok { accum, .. } = result else {
                panic!("expected native summary");
            };
            assert!(accum.has_events);
            assert_eq!(
                accum.models.values().map(|m| m.requests).sum::<f64>(),
                4000.0
            );
            assert_eq!(accum.post_run_api_events.len(), 4000);
            assert_eq!(accum.request_execution_ids.len(), 40);
        }
        let Some(UsageFileResult::Ok { accum, .. }) = tools else {
            panic!("expected native tool summary");
        };
        assert_eq!(accum.tool_total_calls, 2000.0);
        assert_eq!(usage_result_bytes(&sequential), usage_result_bytes(&mt));
    }

    #[cfg(unix)]
    #[test]
    fn reverse_completion_preserves_partition_order_and_execution_cap() {
        let part = |idx: usize, start: usize, end: usize| {
            let mut accum = FileUsageAccum::default();
            for i in start..end {
                accum.record_execution_id(Some(&format!("id-{i}")), true);
            }
            for name in if idx == 0 {
                ["z-model", "a-model"]
            } else {
                ["b-model", "c-model"]
            } {
                accum.model_order.push(name.to_string());
                let entry = accum.models.entry(name.to_string()).or_default();
                entry.requests += 1.0;
            }
            for name in if idx == 0 {
                ["z-tool", "a-tool"]
            } else {
                ["b-tool", "c-tool"]
            } {
                accum.tool_order.push(name.to_string());
                let entry = accum.tools_by_name.entry(name.to_string()).or_default();
                entry.count += 1.0;
            }
            UsageFileResult::Ok {
                idx,
                header: UsageHeader {
                    session_id: format!("s-{idx}"),
                    cwd: "/p".to_string(),
                    timestamp: Some("2026-12-01T10:00:00.000Z".to_string()),
                },
                end_timestamp: Some(format!("2026-12-01T10:00:0{idx}.000Z")),
                last_ts_fallback: Some(format!("2026-12-01T10:00:0{idx}.000Z")),
                has_rows: true,
                accum,
                omit_exec_ids: false,
                resume_meta: None,
            }
        };
        let mut reverse = vec![None, None];
        reverse[1] = Some(part(1, 6000, 10_000));
        reverse[0] = Some(part(0, 0, 6000));
        match merge_usage_partitions(0, reverse, true) {
            UsageFileResult::Ok {
                header,
                accum,
                end_timestamp,
                ..
            } => {
                assert_eq!(header.session_id, "s-0");
                assert_eq!(end_timestamp.as_deref(), Some("2026-12-01T10:00:01.000Z"));
                assert_eq!(
                    accum.model_order,
                    [
                        "z-model".to_string(),
                        "a-model".to_string(),
                        "b-model".to_string(),
                        "c-model".to_string(),
                    ]
                );
                assert_eq!(
                    accum.tool_order,
                    [
                        "z-tool".to_string(),
                        "a-tool".to_string(),
                        "b-tool".to_string(),
                        "c-tool".to_string(),
                    ]
                );
                assert!(!accum.exec_ids_overflowed);
                assert_eq!(accum.request_execution_ids.len(), 10_000);
            }
            _ => panic!("expected a merged result"),
        }

        let mut overflow = vec![None, None];
        overflow[1] = Some(part(1, 6000, 10_001));
        overflow[0] = Some(part(0, 0, 6000));
        match merge_usage_partitions(0, overflow, true) {
            UsageFileResult::Ok { accum, .. } => {
                assert!(accum.exec_ids_overflowed);
                assert!(accum.request_execution_ids.is_empty());
                assert!(accum.successful_request_execution_ids.is_empty());
            }
            _ => panic!("expected an overflowed merged result"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_integral_bounded_float_inputs_are_merge_exact() {
        let mut accum = FileUsageAccum::default();
        accum.note_float_inputs(&[10.0, 5.0, 0.0]);
        assert!(accum.merge_is_exact());
        accum.note_float_inputs(&[0.1]);
        assert!(!accum.merge_is_exact());

        let mut huge = FileUsageAccum::default();
        huge.note_float_inputs(&[9_007_199_254_740_992.0]);
        assert!(!huge.merge_is_exact());
    }

    #[cfg(unix)]
    #[test]
    fn fractional_durations_scan_sequentially_so_chunks_cannot_drift() {
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-fractional-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut text = String::from(
            "{\"sessionId\":\"s-frac\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n",
        );
        let filler = "x".repeat(90_000);
        for i in 0..200 {
            let ts = format!("2026-12-01T10:00:{:02}.000Z", i % 60);
            text.push_str(&format!(
                "{{\"sessionId\":\"s-frac\",\"cwd\":\"/p\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"{ts}\",\"model\":\"m-frac\",\"duration_ms\":0.1,\"input_token_count\":1,\"output_token_count\":1,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":2}}}}}}\n"
            ));
            text.push_str(&format!(
                "{{\"timestamp\":\"{ts}\",\"type\":\"user\",\"payload\":\"{filler}\"}}\n"
            ));
        }
        assert!(text.len() as u64 >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        fs::write(&path, text).unwrap();
        let stop = AtomicBool::new(false);
        let mut seq_scratch = UsageWorkerScratch::new();
        let sequential = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut seq_scratch,
            false,
            &AtomicUsize::new(1),
        );
        let mut mt_scratch = UsageWorkerScratch::new();
        let chunked = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut mt_scratch,
            false,
            &AtomicUsize::new(4),
        );
        fs::remove_file(&path).unwrap();
        assert_eq!(
            usage_result_bytes(&sequential),
            usage_result_bytes(&chunked)
        );
    }

    #[cfg(unix)]
    #[test]
    fn mt_boundary_probe_rejects_when_no_newline_fits_the_window() {
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-boundary-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::write(&path, vec![b'x'; USAGE_MT_BOUNDARY_PROBE_BYTES + 1]).unwrap();
        let file = File::open(&path).unwrap();
        assert!(
            usage_next_newline_bounded(&file, 0, USAGE_MT_BOUNDARY_PROBE_BYTES as u64 + 1)
                .unwrap()
                .is_none()
        );
        fs::remove_file(&path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn cross_partition_sum_past_2_pow_53_rescans_sequentially() {
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-2pow53-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pad = format!(
            "{{\"timestamp\":\"2026-12-01T10:00:01.000Z\",\"type\":\"user\",\"p\":\"{}\"}}\n",
            "x".repeat(700_000)
        );
        let api = |ts: &str, total: u64| {
            format!(
                "{{\"sessionId\":\"s-big\",\"cwd\":\"/p\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"{ts}\",\"model\":\"m-big\",\"duration_ms\":10,\"input_token_count\":1,\"output_token_count\":1,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":{total}}}}}}}\n"
            )
        };
        let mut text = String::from(
            "{\"sessionId\":\"s-big\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n",
        );
        // Each partition alone is 5e15 + 1 (< 2^53, exact), but their combined
        // sum exceeds 2^53 and would round differently if merged per partition.
        text.push_str(&api("2026-12-01T10:00:01.000Z", 5_000_000_000_000_000));
        text.push_str(&api("2026-12-01T10:00:02.000Z", 1));
        for _ in 0..24 {
            text.push_str(&pad);
        }
        text.push_str(&api("2026-12-01T10:00:03.000Z", 5_000_000_000_000_000));
        text.push_str(&api("2026-12-01T10:00:04.000Z", 1));
        assert!(text.len() as u64 >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        fs::write(&path, text).unwrap();
        let stop = AtomicBool::new(false);
        let mut seq_scratch = UsageWorkerScratch::new();
        let seq = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut seq_scratch,
            false,
            &AtomicUsize::new(1),
        );
        let mut mt_scratch = UsageWorkerScratch::new();
        let mt = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut mt_scratch,
            false,
            &AtomicUsize::new(4),
        );
        fs::remove_file(&path).unwrap();
        assert_eq!(usage_result_bytes(&seq), usage_result_bytes(&mt));
    }

    #[cfg(unix)]
    #[test]
    fn renamed_large_file_matching_keep_exec_id_sessions_keeps_all_partitions() {
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-keep-exec-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pad = format!(
            "{{\"timestamp\":\"2026-12-01T10:00:01.000Z\",\"type\":\"user\",\"p\":\"{}\"}}\n",
            "x".repeat(700_000)
        );
        let api = |ts: &str, eid: &str| {
            format!(
                "{{\"sessionId\":\"real-sid\",\"cwd\":\"/p\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"{ts}\",\"execution_id\":\"{eid}\",\"model\":\"m\",\"duration_ms\":10,\"input_token_count\":10,\"output_token_count\":5,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":15}}}}}}\n"
            )
        };
        let mut text = String::from(
            "{\"sessionId\":\"real-sid\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n",
        );
        text.push_str(&api("2026-12-01T10:00:01.000Z", "exec-part0"));
        for _ in 0..24 {
            text.push_str(&pad);
        }
        text.push_str(&api("2026-12-01T10:00:02.000Z", "exec-partN"));
        assert!(text.len() as u64 >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        fs::write(&path, text).unwrap();
        let mut keep = HashSet::new();
        keep.insert("real-sid".to_string());
        let stop = AtomicBool::new(false);
        let mut seq_scratch = UsageWorkerScratch::new();
        let seq = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            true,
            false,
            Some(&keep),
            &stop,
            &mut seq_scratch,
            false,
            &AtomicUsize::new(1),
        );
        let mut mt_scratch = UsageWorkerScratch::new();
        let mt = scan_one_usage_file(
            0,
            path.to_str().unwrap(),
            None,
            true,
            false,
            Some(&keep),
            &stop,
            &mut mt_scratch,
            false,
            &AtomicUsize::new(4),
        );
        fs::remove_file(&path).unwrap();
        match &mt {
            UsageFileResult::Ok {
                omit_exec_ids,
                accum,
                ..
            } => {
                assert!(!omit_exec_ids);
                assert!(accum.request_execution_ids.contains("exec-part0"));
                assert!(accum.request_execution_ids.contains("exec-partN"));
            }
            _ => panic!("expected ok result keeping all partition execution IDs"),
        }
        assert_eq!(usage_result_bytes(&seq), usage_result_bytes(&mt));
    }

    #[test]
    fn last_recoverable_json_object_fails_closed_on_depth_limit() {
        let deep = format!(
            "{{\"deep\":{}0{},\"timestamp\":\"2026-12-01T10:00:01.000Z\"}}",
            "[".repeat(270),
            "]".repeat(270)
        );
        assert!(last_recoverable_json_object(deep.as_bytes()).is_err());
        assert_eq!(last_recoverable_json_object(b"{\"torn\":"), Ok(None));
        assert_eq!(
            last_recoverable_json_object(b"{\"a\":1}{\"b\":2}"),
            Ok(Some(&b"{\"b\":2}"[..]))
        );
        // Valid JSON arrays (even with ASCII JSON whitespace) return Ok(None)
        // like JS `parseLineTolerantWithIntegrity`, while malformed arrays or
        // arrays with non-JSON JS whitespace (BOM/NBSP) still recover objects.
        assert_eq!(
            last_recoverable_json_object(b"  [{\"a\":1},{\"b\":2}]  "),
            Ok(None)
        );
        assert_eq!(
            last_recoverable_json_object(b"[{\"a\":1},{\"b\":2}"),
            Ok(Some(&b"{\"b\":2}"[..]))
        );
        assert_eq!(
            last_recoverable_json_object("\u{FEFF}[{\"a\":1},{\"b\":2}]".as_bytes()),
            Ok(Some(&b"{\"b\":2}"[..]))
        );
        // Untrimmed length determines the 64 KiB JS parse threshold on malformed tails.
        let prefix =
            "{\"nested\":{\"timestamp\":\"2026-12-01T10:02:00.000Z\"},\"timestamp\":\"2026-12-01T10:05:00.000Z\",\"pad\":\"";
        let suffix = "\",";
        let trimmed = format!(
            "{prefix}{}{suffix}",
            "x".repeat(65_534 - prefix.len() - suffix.len())
        );
        let raw_padded = format!("          {trimmed}");
        assert!(trimmed.len() <= 64 * 1024 && raw_padded.len() > 64 * 1024);
        let parsed_padded =
            parse_malformed_usage_line(raw_padded.as_bytes(), trimmed.as_bytes(), None).unwrap();
        assert_eq!(
            parsed_padded.top_timestamp.as_deref(),
            Some("2026-12-01T10:05:00.000Z")
        );
        let parsed_unpadded =
            parse_malformed_usage_line(trimmed.as_bytes(), trimmed.as_bytes(), None).unwrap();
        assert_eq!(parsed_unpadded.top_timestamp, None);
    }

    #[test]
    fn nested_fork_restringify_guard_rejects_ambiguous_small_rows() {
        assert!(nested_fork_restringify_safe(
            br#"{"timestamp":"2026-12-01T10:00:01.000Z","nested":{"forkedFrom":"p"}}"#,
            Some("2026-12-01T10:00:01.000Z")
        ));
        assert!(!nested_fork_restringify_safe(
            br#"{"subtype":"ui\u005ftelemetry","nested":{"forkedFrom":"p"}}"#,
            None
        ));
        assert!(!nested_fork_restringify_safe(
            br#"{"timestamp":"2026-12-01T10:05:00.000Z","nested":{"forkedFrom":"p"},"0":{"timestamp":"2026-12-01T10:01:00.000Z"}}"#,
            Some("2026-12-01T10:05:00.000Z")
        ));
        assert!(!nested_fork_restringify_safe(
            br#"{"a":{"timestamp":"2026-12-01T10:01:00.000Z"},"a":1,"nested":{"forkedFrom":"p"}}"#,
            None
        ));
        let large = format!(
            "{{\"subtype\":\"ui\\u005ftelemetry\",\"nested\":{{\"forkedFrom\":\"p\"}},\"pad\":\"{}\"}}",
            "x".repeat(70_000)
        );
        assert!(nested_fork_restringify_safe(large.as_bytes(), None));
    }

    #[test]
    fn raw_large_tail_timestamp_overwrites_on_raw_control_or_bad_escape() {
        let pad = "x".repeat(64 * 1024);
        let tab_line = format!(
            "{{\"timestamp\":\"2026-12-01T10:10:00.000Z\",\"pad\":\"{pad}\",\"timestamp\":\"2026\tbad\","
        );
        assert_eq!(
            raw_last_top_level_timestamp(tab_line.as_bytes())
                .unwrap()
                .as_deref(),
            Some("2026\tbad")
        );
        let esc_line = format!(
            "{{\"timestamp\":\"2026-12-01T10:10:00.000Z\",\"pad\":\"{pad}\",\"timestamp\":\"2026\\x41bad\","
        );
        assert_eq!(
            raw_last_top_level_timestamp(esc_line.as_bytes())
                .unwrap()
                .as_deref(),
            Some("2026\\x41bad")
        );
        let valid_u =
            format!("{{\"pad\":\"{pad}\",\"timestamp\":\"2026-12-01T10:15:00.000\\u005A\",");
        assert_eq!(
            raw_last_top_level_timestamp(valid_u.as_bytes())
                .unwrap()
                .as_deref(),
            Some("2026-12-01T10:15:00.000Z")
        );
    }

    #[test]
    fn utf16_len_lossy_exceeds_matches_from_utf8_lossy() {
        let samples: &[&[u8]] = &[
            b"",
            b"ascii-12345",
            "café中文😀🚀".as_bytes(),
            &[0xFF, 0xFF, 0xFF, b'a', 0x80, 0xC0, 0xAF],
            &[
                0xE2, 0x80, b'x', 0xF0, 0x9F, 0x98, b'y', 0xF0, 0x9F, 0x98, 0x80,
            ],
        ];
        for sample in samples {
            let expected_units = String::from_utf8_lossy(sample).encode_utf16().count();
            for limit in [
                0,
                1,
                expected_units.saturating_sub(1),
                expected_units,
                expected_units + 1,
            ] {
                assert_eq!(
                    utf16_len_lossy_exceeds(sample, limit),
                    expected_units > limit,
                    "sample={sample:?} limit={limit} expected_units={expected_units}"
                );
            }
        }
        // Boundary around 64 KiB with invalid UTF-8 bytes (no 3x lossy expansion).
        let exact_invalid = vec![0xFFu8; 64 * 1024];
        assert!(!utf16_len_lossy_exceeds(&exact_invalid, 64 * 1024));
        let over_invalid = vec![0xFFu8; 64 * 1024 + 1];
        assert!(utf16_len_lossy_exceeds(&over_invalid, 64 * 1024));
        // 3-byte UTF-8 chars: > 64 KiB bytes yet <= 64 KiB UTF-16 code units.
        let bmp_3byte = "中".repeat(64 * 1024);
        assert!(bmp_3byte.len() > 64 * 1024);
        assert!(!utf16_len_lossy_exceeds(bmp_3byte.as_bytes(), 64 * 1024));
        let bmp_3byte_over = "中".repeat(64 * 1024 + 1);
        assert!(utf16_len_lossy_exceeds(
            bmp_3byte_over.as_bytes(),
            64 * 1024
        ));
        // 4-byte emoji: each char is 2 UTF-16 code units.
        let emoji_exact = "😀".repeat(32 * 1024);
        assert!(!utf16_len_lossy_exceeds(emoji_exact.as_bytes(), 64 * 1024));
        let emoji_over = "😀".repeat(32 * 1024 + 1);
        assert!(utf16_len_lossy_exceeds(emoji_over.as_bytes(), 64 * 1024));
    }

    #[cfg(unix)]
    #[test]
    fn mt_partition_early_cancel_handles_midfile_fallback_and_headerless_empty() {
        let dir = std::env::temp_dir().join(format!("qwen-usage-mt-cancel-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pad_line = format!(
            "{{\"type\":\"assistant\",\"timestamp\":\"2026-12-01T10:00:01.000Z\",\"pad\":\"{}\"}}\n",
            "x".repeat(4000)
        );
        let header_line =
            "{\"sessionId\":\"sess-mt-cancel\",\"cwd\":\"/tmp/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\"}\n";
        let fallback_line =
            "{\"subtype\":\"ui\\u005ftelemetry\",\"nested\":{\"forkedFrom\":\"p\"}}\n";

        // 1. Valid header + genuine fallback line in partition 1 -> direct Fallback without rescan.
        let fallback_path = dir.join("midfile-fallback.jsonl");
        {
            let mut f = File::create(&fallback_path).unwrap();
            f.write_all(header_line.as_bytes()).unwrap();
            for _ in 0..1200 {
                f.write_all(pad_line.as_bytes()).unwrap();
            }
            f.write_all(fallback_line.as_bytes()).unwrap();
            for _ in 0..3200 {
                f.write_all(pad_line.as_bytes()).unwrap();
            }
        }
        let f = File::open(&fallback_path).unwrap();
        let len = f.metadata().unwrap().len();
        assert!(len >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        let stop = AtomicBool::new(false);
        let mt_res = scan_usage_file_mt_unix(0, &f, len, 4, None, false, false, None, &stop, false);
        assert!(matches!(mt_res, Some(UsageFileResult::Fallback { idx: 0 })));

        // 2. Headerless line 1 + genuine fallback line in partition 1 -> part 0 still yields Empty.
        let headerless_path = dir.join("headerless-with-fallback.jsonl");
        {
            let mut f = File::create(&headerless_path).unwrap();
            f.write_all(b"{\"notHeader\":true}\n").unwrap();
            for _ in 0..1200 {
                f.write_all(pad_line.as_bytes()).unwrap();
            }
            f.write_all(fallback_line.as_bytes()).unwrap();
            for _ in 0..3200 {
                f.write_all(pad_line.as_bytes()).unwrap();
            }
        }
        let f2 = File::open(&headerless_path).unwrap();
        let len2 = f2.metadata().unwrap().len();
        assert!(len2 >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        let mt_res2 =
            scan_usage_file_mt_unix(0, &f2, len2, 4, None, false, false, None, &stop, false);
        assert!(mt_res2.is_none());
        let mut scratch = UsageWorkerScratch::new();
        let slots = AtomicUsize::new(12);
        let final_res = scan_one_usage_file(
            0,
            headerless_path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        assert_eq!(slots.load(Ordering::Relaxed), 12);
        assert!(matches!(final_res, UsageFileResult::Empty { idx: 0 }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn missing_partition_slot_falls_back_rather_than_merging_partial_counts() {
        let part = |calls: f64| UsageFileResult::Ok {
            idx: 0,
            header: UsageHeader {
                session_id: "sess-missing-slot".to_string(),
                cwd: "/tmp/p".to_string(),
                timestamp: Some("2026-12-01T10:00:00.000Z".to_string()),
            },
            end_timestamp: Some("2026-12-01T10:00:01.000Z".to_string()),
            last_ts_fallback: None,
            has_rows: true,
            accum: FileUsageAccum {
                tool_total_calls: calls,
                ..FileUsageAccum::default()
            },
            omit_exec_ids: true,
            resume_meta: None,
        };
        let complete = merge_usage_partitions(0, vec![Some(part(1.0)), Some(part(2.0))], false);
        let UsageFileResult::Ok { accum, .. } = complete else {
            panic!("complete partitions must merge into one ok result");
        };
        assert_eq!(accum.tool_total_calls, 3.0);
        for holes in [
            vec![Some(part(1.0)), None],
            vec![None, Some(part(2.0))],
            vec![Some(part(1.0)), None, Some(part(2.0))],
        ] {
            assert!(
                matches!(
                    merge_usage_partitions(0, holes, false),
                    UsageFileResult::Fallback { idx: 0 }
                ),
                "a partition that never ran must fall back, not merge partial counts"
            );
        }
    }

    #[cfg(unix)]
    struct TestUsageFile(PathBuf);

    #[cfg(unix)]
    impl Drop for TestUsageFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    // Writes a session larger than USAGE_SINGLE_FILE_MT_MIN_BYTES so the partition
    // pool is reachable, and returns a guard that removes it even on a panicking
    // assertion.
    #[cfg(unix)]
    fn padded_usage_session(
        label: &str,
        session: &str,
        requests: usize,
    ) -> (PathBuf, TestUsageFile) {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "qwen-usage-{label}-{}-{id}.jsonl",
            std::process::id()
        ));
        let mut text = format!(
            "{{\"sessionId\":\"{session}\",\"cwd\":\"/p\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}}\n"
        );
        for i in 0..requests {
            // One second per request so timestamps stay monotonic for the
            // oversized neighbouring fixtures (10k+ rows) that may adopt this
            // helper; wrapping at 60 would collapse distinct request times.
            let ts = format!(
                "2026-12-01T{:02}:{:02}:{:02}.000Z",
                10 + i / 3600,
                (i / 60) % 60,
                i % 60
            );
            text.push_str(&format!(
                "{{\"sessionId\":\"{session}\",\"cwd\":\"/p\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"{ts}\",\"model\":\"m-{session}\",\"duration_ms\":10,\"input_token_count\":10,\"output_token_count\":5,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":15}}}}}}\n"
            ));
        }
        let pad = format!(
            "{{\"timestamp\":\"2026-12-01T10:01:00.000Z\",\"text\":\"{}\"}}\n",
            "x".repeat(4000)
        );
        while (text.len() as u64) < USAGE_SINGLE_FILE_MT_MIN_BYTES + 8192 {
            text.push_str(&pad);
        }
        fs::write(&path, text).unwrap();
        let guard = TestUsageFile(path.clone());
        (path, guard)
    }

    #[test]
    #[cfg(unix)]
    fn partially_refused_partition_pool_requests_sequential_rescan() {
        use std::time::{Duration, Instant};

        let (path, _fixture) = padded_usage_session("part-refuse", "s-part", 40);
        let file = File::open(&path).unwrap();
        let len = file.metadata().unwrap().len();
        assert!(len >= USAGE_SINGLE_FILE_MT_MIN_BYTES);
        let stop = AtomicBool::new(false);

        let control =
            scan_usage_file_mt_unix(0, &file, len, 4, None, false, false, None, &stop, false);
        let Some(UsageFileResult::Ok { accum, .. }) = control else {
            panic!("unrefused partitions must merge into one ok result");
        };
        assert_eq!(accum.models.values().map(|m| m.requests).sum::<f64>(), 40.0);

        // Refuse the third spawn: partitions 0 and 1 really run, 2 and 3 never do.
        let attempts = std::cell::Cell::new(0usize);
        let refused = scan_usage_file_mt_unix_with(
            0,
            &file,
            len,
            4,
            None,
            false,
            false,
            None,
            &stop,
            false,
            |scope, worker| {
                let n = attempts.get();
                attempts.set(n + 1);
                if n >= 2 {
                    return Err(io::Error::from_raw_os_error(11));
                }
                let handle = thread::Builder::new().spawn_scoped(scope, worker)?;
                // Let the surviving partitions finish before the refusal lands, so the
                // pool sees [Ok, Ok, None, None] instead of cancelled Fallbacks. Without
                // this the cancel wins the race and `results.first()` masks the refusal.
                let deadline = Instant::now() + Duration::from_secs(30);
                while !handle.is_finished() {
                    assert!(
                        Instant::now() < deadline,
                        "partition worker did not finish in time"
                    );
                    thread::yield_now();
                }
                Ok(handle)
            },
        );
        assert_eq!(attempts.get(), 3);
        assert!(
            refused.is_none(),
            "a partially refused partition pool must request a sequential rescan"
        );
    }

    #[test]
    #[cfg(unix)]
    fn padded_usage_session_guard_removes_fixture_even_on_panic() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let (path, _fixture) = padded_usage_session("drop-panic", "s-drop", 1);
            tx.send(path.clone()).unwrap();
            assert!(path.exists());
            panic!("intentional panic to exercise the fixture drop guard");
        });
        let path = rx.recv().unwrap();
        assert!(
            handle.join().is_err(),
            "the worker thread must have panicked"
        );
        assert!(
            !path.exists(),
            "the drop guard must remove the fixture even when an assertion panics"
        );
    }

    #[test]
    #[cfg(unix)]
    fn non_finite_counters_fail_closed_in_sequential_merge_and_delta_paths() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "qwen-usage-nonfinite-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let stop = AtomicBool::new(false);
        let slots = AtomicUsize::new(1);
        let mut scratch = UsageWorkerScratch::new();

        let head = "{\"sessionId\":\"sess-nf\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n";
        let response = |tokens: &str, id: &str| {
            format!(
                "{{\"sessionId\":\"sess-nf\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:05.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-01T10:00:05.000Z\",\"execution_id\":\"{id}\",\"model\":\"qwen-a\",\"duration_ms\":100,\"input_token_count\":{tokens},\"output_token_count\":20,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":20}}}}}}\n"
            )
        };
        macro_rules! scan {
            ($path:expr) => {
                scan_one_usage_file(
                    0,
                    $path.to_str().unwrap(),
                    None,
                    false,
                    false,
                    None,
                    &stop,
                    &mut scratch,
                    false,
                    &slots,
                )
            };
        }

        // 1. Sequential scan: each counter is finite on its own, only their sum
        // overflows, so the finiteness guard is what refuses the file. The JSON
        // parser already rejects a literal that parses to infinity.
        let inf_path = dir.join("seq-inf.jsonl");
        fs::write(
            &inf_path,
            format!(
                "{head}{}{}",
                response("1e308", "req-1"),
                response("1e308", "req-2")
            ),
        )
        .unwrap();
        assert!(matches!(
            scan!(inf_path),
            UsageFileResult::Fallback { idx: 0 }
        ));
        // Control: the identical shape with small counters is accepted, so the
        // refusal above comes from the sum, not the fixture.
        let ok_path = dir.join("seq-finite.jsonl");
        fs::write(
            &ok_path,
            format!(
                "{head}{}{}",
                response("120", "req-1"),
                response("120", "req-2")
            ),
        )
        .unwrap();
        assert!(matches!(scan!(ok_path), UsageFileResult::Ok { .. }));

        // 2. Partition merge: every partition is individually finite, only the
        // combined sum overflows, so the merge-side guard is the one that fires.
        let part = |calls: f64| UsageFileResult::Ok {
            idx: 0,
            header: UsageHeader {
                session_id: "sess-nf".to_string(),
                cwd: "/proj".to_string(),
                timestamp: Some("2026-12-01T10:00:00.000Z".to_string()),
            },
            end_timestamp: Some("2026-12-01T10:00:01.000Z".to_string()),
            last_ts_fallback: None,
            has_rows: true,
            accum: FileUsageAccum {
                tool_total_calls: calls,
                ..FileUsageAccum::default()
            },
            omit_exec_ids: true,
            resume_meta: None,
        };
        let counters_finite = |r: UsageFileResult| match r {
            UsageFileResult::Ok { accum, .. } => accum.all_counters_finite(),
            _ => false,
        };
        assert!(counters_finite(part(1e308)));
        assert!(matches!(
            merge_usage_partitions(0, vec![Some(part(1e308))], false),
            UsageFileResult::Ok { .. }
        ));
        assert!(matches!(
            merge_usage_partitions(0, vec![Some(part(1e308)), Some(part(1.0))], false),
            UsageFileResult::Ok { .. }
        ));
        assert!(matches!(
            merge_usage_partitions(0, vec![Some(part(1e308)), Some(part(1e308))], false),
            UsageFileResult::Fallback { idx: 0 }
        ));

        // 3. Delta eligibility: a non-finite tail must never be reported as a
        // Delta. The ranged tail scan enforces finiteness first, so the delta
        // guard is a second belt; either way the caller gets the full-scan answer.
        let inc_path = dir.join("inc.jsonl");
        fs::write(&inc_path, format!("{head}{}", response("120", "req-1"))).unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(base_resume),
            ..
        } = scan!(inc_path)
        else {
            panic!("clean prefix must produce a resume checkpoint");
        };
        let inc_base = IncrementalUsageBase {
            cached_size: base_resume.scanned_size,
            dev: base_resume.dev,
            ino: base_resume.ino,
            prefix_fingerprint: base_resume.prefix_fingerprint.clone().unwrap(),
            omit_exec_ids: false,
            float_input_abs: base_resume.float_input_abs as f64,
            seen_exec_id_events: 0,
        };
        {
            let mut f = fs::OpenOptions::new().append(true).open(&inc_path).unwrap();
            f.write_all(
                format!(
                    "{}{}",
                    response("1e308", "req-2"),
                    response("1e308", "req-3")
                )
                .as_bytes(),
            )
            .unwrap();
        }
        let with_base = scan_one_usage_file_with_base(
            0,
            inc_path.to_str().unwrap(),
            &UsageScanRequest {
                after_ms: None,
                omit_exec_ids_default: false,
                force_keep_exec_ids: false,
                keep_exec_id_sessions: None,
                expected_meta: None,
                incremental_base: Some(&inc_base),
                readline_unicode_separators: false,
            },
            &stop,
            &mut scratch,
            &slots,
        );
        assert!(!matches!(with_base, UsageFileResult::Delta { .. }));
        assert_eq!(
            usage_result_bytes(&with_base),
            usage_result_bytes(&scan!(inc_path))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_worker_pool_drains_inline_on_total_and_partial_refusal() {
        use std::time::{Duration, Instant};

        let caller_tid = thread::current().id();

        // 1. Total refusal: stops after the first error and drains everything inline.
        let total_items = 16usize;
        let next = AtomicUsize::new(0);
        let hits: Vec<AtomicUsize> = (0..total_items).map(|_| AtomicUsize::new(0)).collect();
        let caller_count = AtomicUsize::new(0);
        let mut attempts = 0usize;
        run_usage_worker_pool_with(
            4,
            || loop {
                let idx = next.fetch_add(1, Ordering::Relaxed);
                if idx >= total_items {
                    break;
                }
                hits[idx].fetch_add(1, Ordering::Relaxed);
                if thread::current().id() == caller_tid {
                    caller_count.fetch_add(1, Ordering::Relaxed);
                }
            },
            |_scope, _worker| {
                attempts += 1;
                Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "simulated total refusal",
                ))
            },
        );
        assert_eq!(attempts, 1);
        assert_eq!(caller_count.load(Ordering::Relaxed), total_items);
        assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1));

        // 2. Partial refusal: two real OS workers start and claim work, the third
        // spawn is refused, the loop stops without a fourth attempt, and caller +
        // live workers drain the shared queue with every index claimed exactly once.
        let partial_items = 32usize;
        let next_p = AtomicUsize::new(0);
        let hits_p: Vec<AtomicUsize> = (0..partial_items).map(|_| AtomicUsize::new(0)).collect();
        let caller_p = AtomicUsize::new(0);
        let remote_p = AtomicUsize::new(0);
        let caller_ran = AtomicBool::new(false);
        let mut partial_attempts = 0usize;
        let deadline = Instant::now() + Duration::from_secs(5);
        run_usage_worker_pool_with(
            4,
            || loop {
                let idx = next_p.fetch_add(1, Ordering::Relaxed);
                if idx >= partial_items {
                    break;
                }
                hits_p[idx].fetch_add(1, Ordering::Relaxed);
                if thread::current().id() == caller_tid {
                    caller_p.fetch_add(1, Ordering::Relaxed);
                    caller_ran.store(true, Ordering::Release);
                } else {
                    remote_p.fetch_add(1, Ordering::Release);
                    while !caller_ran.load(Ordering::Acquire) && Instant::now() < deadline {
                        thread::yield_now();
                    }
                }
            },
            |scope, worker| {
                partial_attempts += 1;
                if partial_attempts <= 2 {
                    thread::Builder::new().spawn_scoped(scope, worker)
                } else {
                    while remote_p.load(Ordering::Acquire) < 2 && Instant::now() < deadline {
                        thread::yield_now();
                    }
                    Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "simulated partial refusal",
                    ))
                }
            },
        );
        assert_eq!(partial_attempts, 3);
        assert!(remote_p.load(Ordering::Relaxed) >= 2);
        assert!(caller_p.load(Ordering::Relaxed) >= 1);
        assert_eq!(
            remote_p.load(Ordering::Relaxed) + caller_p.load(Ordering::Relaxed),
            partial_items
        );
        assert!(hits_p.iter().all(|h| h.load(Ordering::Relaxed) == 1));

        // 3. Unrestricted pool: launches every requested worker and drains once.
        let normal_items = 12usize;
        let next_n = AtomicUsize::new(0);
        let hits_n: Vec<AtomicUsize> = (0..normal_items).map(|_| AtomicUsize::new(0)).collect();
        let mut normal_attempts = 0usize;
        let normal_caller_hits = AtomicUsize::new(0);
        run_usage_worker_pool_with(
            4,
            || loop {
                if thread::current().id() == caller_tid {
                    normal_caller_hits.fetch_add(1, Ordering::Relaxed);
                }
                let idx = next_n.fetch_add(1, Ordering::Relaxed);
                if idx >= normal_items {
                    break;
                }
                hits_n[idx].fetch_add(1, Ordering::Relaxed);
            },
            |scope, worker| {
                normal_attempts += 1;
                thread::Builder::new().spawn_scoped(scope, worker)
            },
        );
        assert_eq!(normal_attempts, 4);
        assert_eq!(normal_caller_hits.load(Ordering::Relaxed), 0);
        assert!(hits_n.iter().all(|h| h.load(Ordering::Relaxed) == 1));
    }

    #[test]
    fn parse_usage_discovery_manifest_parses_dev_ino_and_incremental_rows() {
        let fp = "0123456789abcdef".repeat(4);
        let manifest_text = format!(
            "C\t/p/a.jsonl\t4096\t1700000000\t123456789\t66306\t9876543210\n\
             C\t/p/b.jsonl\t2048\t1700000000123.5\t\t66306\t111\n\
             I\t/p/a.jsonl\t4096\t66306\t9876543210\t{fp}\t1\t5000\t42\n"
        );
        let m = parse_usage_discovery_manifest(&manifest_text);
        let fa = m.cached_fingerprints.get("/p/a.jsonl").unwrap();
        assert_eq!(fa.size, 4096);
        assert_eq!(fa.dev, Some(66306));
        assert_eq!(fa.ino, Some(9876543210));
        let fb = m.cached_fingerprints.get("/p/b.jsonl").unwrap();
        assert_eq!(fb.dev, Some(66306));
        assert_eq!(fb.ino, Some(111));
        assert!(matches!(fb.mtime, CachedMtime::Ms(ms) if (ms - 1700000000123.5).abs() < 1e-6));
        let inc = m.incremental_bases.get("/p/a.jsonl").unwrap();
        assert_eq!(inc.cached_size, 4096);
        assert_eq!(inc.dev, 66306);
        assert_eq!(inc.ino, 9876543210);
        assert_eq!(inc.prefix_fingerprint, fp);
        assert!(inc.omit_exec_ids);
        assert_eq!(inc.float_input_abs, 5000.0);
        assert_eq!(inc.seen_exec_id_events, 42);
    }

    #[cfg(unix)]
    #[test]
    fn usage_prefix_fingerprint_detects_head_mid_tail_and_non_newline_end() {
        let dir = std::env::temp_dir().join(format!(
            "qwen-usage-fp-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sample.jsonl");
        // Larger than USAGE_READ_BUF_SIZE and position-varying, so a hash that
        // re-reads a fixed offset instead of advancing cannot reproduce it.
        const LEN: usize = 300_000;
        let mut content: Vec<u8> = (0..LEN).map(|i| b'a' + (i % 26) as u8).collect();
        content[LEN - 1] = b'\n';
        fs::write(&file_path, &content).unwrap();
        let f = File::open(&file_path).unwrap();
        let base_fp = usage_prefix_fingerprint_unix(&f, LEN as u64).expect("clean newline prefix");
        assert_eq!(base_fp.len(), 64);

        // Non-newline ending returns None.
        let no_nl_path = dir.join("no-nl.jsonl");
        let mut no_nl = content.clone();
        no_nl[LEN - 1] = b'}';
        fs::write(&no_nl_path, &no_nl).unwrap();
        let f_no_nl = File::open(&no_nl_path).unwrap();
        assert!(usage_prefix_fingerprint_unix(&f_no_nl, LEN as u64).is_none());

        // Single-byte mutation in head, middle, or tail changes the digest.
        for (label, pos) in [
            ("head", 10usize),
            ("first-chunk-end", 262_130usize),
            ("second-chunk", 270_000usize),
            ("tail", LEN - 10),
        ] {
            let p = dir.join(format!("mut-{label}.jsonl"));
            let mut mutated = content.clone();
            mutated[pos] = b'z';
            fs::write(&p, &mut mutated).unwrap();
            let fm = File::open(&p).unwrap();
            let fp = usage_prefix_fingerprint_unix(&fm, LEN as u64).unwrap();
            assert_ne!(
                fp, base_fp,
                "{label} mutation must change prefix fingerprint"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn delta_checkpoint_feeds_a_second_delta_and_still_matches_a_full_scan() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "qwen-usage-dd-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("sess-dd.jsonl");
        let ps = p.to_str().unwrap();
        let head = "{\"sessionId\":\"sess-dd\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n";
        let ev = |id: &str, ts: &str, n: u32| {
            format!(
                "{{\"sessionId\":\"sess-dd\",\"cwd\":\"/proj\",\"timestamp\":\"{ts}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"{ts}\",\"execution_id\":\"{id}\",\"model\":\"qwen-a\",\"duration_ms\":10,\"input_token_count\":{n},\"output_token_count\":1,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":{}}}}}}}\n",
                n + 1
            )
        };
        fs::write(
            &p,
            format!("{head}{}", ev("d1", "2026-12-01T10:00:01.000Z", 10)),
        )
        .unwrap();
        let stop = AtomicBool::new(false);
        let slots = AtomicUsize::new(1);
        let mut scratch = UsageWorkerScratch::new();
        let mut float_abs = 0u64;
        let UsageFileResult::Ok {
            resume_meta: Some(mut meta),
            ..
        } = scan_one_usage_file(
            0,
            ps,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("clean prefix must yield a checkpoint");
        };
        float_abs += meta.float_input_abs;

        // Two consecutive appends, each resumed from the previous Delta's own
        // checkpoint: a broken hand-off would full-scan or undercount silently.
        for (id, ts, n) in [
            ("d2", "2026-12-01T10:00:02.000Z", 20u32),
            ("d3", "2026-12-01T10:00:03.000Z", 30u32),
        ] {
            let base = IncrementalUsageBase {
                cached_size: meta.scanned_size,
                dev: meta.dev,
                ino: meta.ino,
                prefix_fingerprint: meta.prefix_fingerprint.clone().unwrap(),
                omit_exec_ids: false,
                float_input_abs: float_abs as f64,
                seen_exec_id_events: 0,
            };
            {
                let mut f = fs::OpenOptions::new().append(true).open(&p).unwrap();
                f.write_all(ev(id, ts, n).as_bytes()).unwrap();
            }
            let UsageFileResult::Delta {
                resume_meta: d_meta,
                ..
            } = scan_one_usage_file_with_base(
                0,
                ps,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            )
            else {
                panic!("append {id} must resume from the previous delta checkpoint");
            };
            float_abs += d_meta.float_input_abs;
            meta = d_meta;
        }
        // Independent oracle: a plain full scan of the same bytes. Guessing the
        // float-abs total here would only pin this test's own arithmetic.
        let UsageFileResult::Ok {
            resume_meta: Some(full_meta),
            ..
        } = scan_one_usage_file(
            0,
            ps,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("full scan of the appended file must succeed");
        };
        assert_eq!(
            meta.scanned_size,
            fs::metadata(&p).unwrap().len(),
            "the last delta checkpoint must cover the whole file"
        );
        assert_eq!(meta.scanned_size, full_meta.scanned_size);
        assert_eq!(float_abs, full_meta.float_input_abs);
        assert_eq!(meta.prefix_fingerprint, full_meta.prefix_fingerprint);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn incremental_tail_scan_matches_full_scan_and_fails_closed_on_mutations() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "qwen-usage-inc-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sess-inc.jsonl");
        let path_str = file_path.to_str().unwrap();

        let prefix = concat!(
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:00.000Z\",\"type\":\"user\"}\n",
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:05.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-01T10:00:05.000Z\",\"execution_id\":\"req-1\",\"model\":\"qwen-a\",\"duration_ms\":100,\"input_token_count\":50,\"output_token_count\":20,\"cached_content_token_count\":10,\"thoughts_token_count\":5,\"total_token_count\":75}}}\n",
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:00:06.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.tool_call\",\"event.timestamp\":\"2026-12-01T10:00:06.000Z\",\"function_name\":\"read_file\",\"duration_ms\":12,\"success\":true,\"metadata\":{\"model_added_lines\":3,\"model_removed_lines\":1}}}}\n"
        );
        fs::write(&file_path, prefix).unwrap();

        let stop = AtomicBool::new(false);
        let slots = AtomicUsize::new(1);
        let mut scratch = UsageWorkerScratch::new();
        let base_res = scan_one_usage_file(
            0,
            path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        let UsageFileResult::Ok {
            header: base_header,
            end_timestamp: base_end,
            last_ts_fallback: base_fallback,
            accum: mut base_accum,
            resume_meta: Some(base_resume),
            ..
        } = base_res
        else {
            panic!("expected Ok with resume_meta");
        };
        let inc_base = IncrementalUsageBase {
            cached_size: base_resume.scanned_size,
            dev: base_resume.dev,
            ino: base_resume.ino,
            prefix_fingerprint: base_resume
                .prefix_fingerprint
                .clone()
                .expect("prefix fingerprint"),
            omit_exec_ids: false,
            float_input_abs: base_resume.float_input_abs as f64,
            seen_exec_id_events: base_accum.seen_exec_id_events,
        };

        // 1. Pure tail append -> Delta that merges identically to full scan.
        let tail = concat!(
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:01:00.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-01T10:01:00.000Z\",\"execution_id\":\"req-2\",\"model\":\"qwen-a\",\"duration_ms\":200,\"input_token_count\":80,\"output_token_count\":40,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":120}}}\n",
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:01:05.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.api_error\",\"event.timestamp\":\"2026-12-01T10:01:05.000Z\",\"execution_id\":\"req-3\",\"model\":\"qwen-b\",\"duration_ms\":50}}}\n",
            "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:01:09.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.tool_call\",\"event.timestamp\":\"2026-12-01T10:01:09.000Z\",\"function_name\":\"edit\",\"duration_ms\":30,\"success\":false,\"metadata\":{\"model_added_lines\":7,\"model_removed_lines\":2}}}}\n"
        );
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&file_path)
                .unwrap();
            f.write_all(tail.as_bytes()).unwrap();
        }
        let inc_res = scan_one_usage_file_with_base(
            0,
            path_str,
            &UsageScanRequest {
                after_ms: None,
                omit_exec_ids_default: false,
                force_keep_exec_ids: false,
                keep_exec_id_sessions: None,
                expected_meta: None,
                incremental_base: Some(&inc_base),
                readline_unicode_separators: false,
            },
            &stop,
            &mut scratch,
            &slots,
        );
        let UsageFileResult::Delta {
            end_timestamp: delta_end,
            last_ts_fallback: delta_fallback,
            has_rows: delta_has_rows,
            accum: delta_accum,
            resume_meta: delta_resume,
            ..
        } = inc_res
        else {
            panic!("expected Delta on pure tail append");
        };
        assert!(delta_has_rows);
        assert!(delta_resume.prefix_fingerprint.is_some());
        base_accum.merge_from(delta_accum).unwrap();
        let merged_res = UsageFileResult::Ok {
            idx: 0,
            header: base_header,
            end_timestamp: if delta_has_rows { delta_end } else { base_end },
            last_ts_fallback: delta_fallback.or(base_fallback),
            has_rows: true,
            accum: base_accum,
            omit_exec_ids: false,
            resume_meta: Some(UsageResumeMeta {
                float_input_abs: base_resume.float_input_abs + delta_resume.float_input_abs,
                ..delta_resume.clone()
            }),
        };
        let full_res = scan_one_usage_file(
            0,
            path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        assert_eq!(
            usage_result_bytes(&merged_res),
            usage_result_bytes(&full_res)
        );

        // 2. Fail-closed on top-level forkedFrom appended in tail -> full Ok scan.
        let forked_tail = "{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"forkedFrom\":\"other\",\"timestamp\":\"2026-12-01T10:02:00.000Z\",\"type\":\"user\"}\n";
        let inc_base2 = IncrementalUsageBase {
            cached_size: delta_resume.scanned_size,
            dev: delta_resume.dev,
            ino: delta_resume.ino,
            prefix_fingerprint: delta_resume.prefix_fingerprint.clone().unwrap(),
            omit_exec_ids: false,
            float_input_abs: (base_resume.float_input_abs + delta_resume.float_input_abs) as f64,
            seen_exec_id_events: 0,
        };
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&file_path)
                .unwrap();
            f.write_all(forked_tail.as_bytes()).unwrap();
        }
        let after_fork = scan_one_usage_file_with_base(
            0,
            path_str,
            &UsageScanRequest {
                after_ms: None,
                omit_exec_ids_default: false,
                force_keep_exec_ids: false,
                keep_exec_id_sessions: None,
                expected_meta: None,
                incremental_base: Some(&inc_base2),
                readline_unicode_separators: false,
            },
            &stop,
            &mut scratch,
            &slots,
        );
        assert!(matches!(after_fork, UsageFileResult::Ok { .. }));
        let full_after_fork = scan_one_usage_file(
            0,
            path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        assert_eq!(
            usage_result_bytes(&after_fork),
            usage_result_bytes(&full_after_fork)
        );

        // 3. Fail-closed on fractional float in tail -> full Ok scan.
        let frac_path = dir.join("sess-frac.jsonl");
        fs::write(&frac_path, prefix).unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(frac_resume),
            ..
        } = scan_one_usage_file(
            0,
            frac_path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("expected Ok");
        };
        let frac_base = IncrementalUsageBase {
            cached_size: frac_resume.scanned_size,
            dev: frac_resume.dev,
            ino: frac_resume.ino,
            prefix_fingerprint: frac_resume.prefix_fingerprint.unwrap(),
            omit_exec_ids: false,
            float_input_abs: frac_resume.float_input_abs as f64,
            seen_exec_id_events: 0,
        };
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&frac_path)
                .unwrap();
            f.write_all(b"{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:03:00.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-01T10:03:00.000Z\",\"execution_id\":\"req-f\",\"model\":\"qwen-a\",\"duration_ms\":0.1,\"input_token_count\":1,\"output_token_count\":1,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":2}}}\n").unwrap();
        }
        let frac_res = scan_one_usage_file_with_base(
            0,
            frac_path.to_str().unwrap(),
            &UsageScanRequest {
                after_ms: None,
                omit_exec_ids_default: false,
                force_keep_exec_ids: false,
                keep_exec_id_sessions: None,
                expected_meta: None,
                incremental_base: Some(&frac_base),
                readline_unicode_separators: false,
            },
            &stop,
            &mut scratch,
            &slots,
        );
        assert!(matches!(frac_res, UsageFileResult::Ok { .. }));

        // 4. Fail-closed on prefix rewrite (same inode, grew size, mutated prefix byte).
        let rewrite_path = dir.join("sess-rewrite.jsonl");
        fs::write(&rewrite_path, prefix).unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(rw_resume),
            ..
        } = scan_one_usage_file(
            0,
            rewrite_path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("expected Ok");
        };
        let rw_base = IncrementalUsageBase {
            cached_size: rw_resume.scanned_size,
            dev: rw_resume.dev,
            ino: rw_resume.ino,
            prefix_fingerprint: rw_resume.prefix_fingerprint.unwrap(),
            omit_exec_ids: false,
            float_input_abs: rw_resume.float_input_abs as f64,
            seen_exec_id_events: 0,
        };
        // Rewrite in place (same inode) with modified prefix + extra appended line.
        {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&rewrite_path)
                .unwrap();
            let modified_prefix =
                prefix.replace("\"input_token_count\":50", "\"input_token_count\":99");
            f.write_all(modified_prefix.as_bytes()).unwrap();
            f.write_all(tail.as_bytes()).unwrap();
        }
        let rw_res = scan_one_usage_file_with_base(
            0,
            rewrite_path.to_str().unwrap(),
            &UsageScanRequest {
                after_ms: None,
                omit_exec_ids_default: false,
                force_keep_exec_ids: false,
                keep_exec_id_sessions: None,
                expected_meta: None,
                incremental_base: Some(&rw_base),
                readline_unicode_separators: false,
            },
            &stop,
            &mut scratch,
            &slots,
        );
        assert!(matches!(rw_res, UsageFileResult::Ok { .. }));
        let full_rw = scan_one_usage_file(
            0,
            rewrite_path.to_str().unwrap(),
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        assert_eq!(usage_result_bytes(&rw_res), usage_result_bytes(&full_rw));

        // 5. Fail-closed on wrong inode, truncation, after_ms, mode mismatch,
        // seen_exec overflow. These run against a clean copy: the file used above
        // now carries a forkedFrom row, which alone forces a fallback and would
        // make every guard assertion here unfalsifiable.
        let clean_path = dir.join("sess-clean.jsonl");
        fs::write(&clean_path, format!("{prefix}{tail}")).unwrap();
        let clean_path_str = clean_path.to_str().unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(clean_resume),
            accum: clean_accum,
            ..
        } = scan_one_usage_file(
            0,
            clean_path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("expected Ok for the clean copy");
        };
        let clean_base = IncrementalUsageBase {
            cached_size: clean_resume.scanned_size,
            dev: clean_resume.dev,
            ino: clean_resume.ino,
            prefix_fingerprint: clean_resume.prefix_fingerprint.clone().unwrap(),
            omit_exec_ids: false,
            float_input_abs: clean_resume.float_input_abs as f64,
            seen_exec_id_events: clean_accum.seen_exec_id_events,
        };
        // Positive control: an untouched clean append must still produce a Delta,
        // so the Ok assertions below are attributable to the mutated guard.
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&clean_path)
                .unwrap();
            f.write_all(b"{\"sessionId\":\"sess-inc\",\"cwd\":\"/proj\",\"timestamp\":\"2026-12-01T10:05:00.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{\"uiEvent\":{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-01T10:05:00.000Z\",\"execution_id\":\"req-clean\",\"model\":\"qwen-a\",\"duration_ms\":10,\"input_token_count\":5,\"output_token_count\":5,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":10}}}\n").unwrap();
        }
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&clean_base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Delta { .. }
        ));

        // 5. Fail-closed on wrong inode, truncation, after_ms, mode mismatch, seen_exec overflow.
        let wrong_ino = IncrementalUsageBase {
            ino: clean_base.ino.wrapping_add(1),
            ..clean_base.clone()
        };
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&wrong_ino),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));
        let shrunk_base = IncrementalUsageBase {
            cached_size: fs::metadata(&file_path).unwrap().len() + 10,
            ..clean_base.clone()
        };
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&shrunk_base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: Some(0),
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&clean_base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));
        let mode_mismatch = IncrementalUsageBase {
            omit_exec_ids: true,
            ..clean_base.clone()
        };
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&mode_mismatch),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));
        // Overflow seen_exec_id_events in omit mode -> falls back to full scan (Ok here since total < 10k).
        let omit_path = dir.join("sess-omit.jsonl");
        fs::write(&omit_path, prefix).unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(omit_resume),
            ..
        } = scan_one_usage_file(
            0,
            omit_path.to_str().unwrap(),
            None,
            true,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("expected Ok");
        };
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&omit_path)
                .unwrap();
            f.write_all(tail.as_bytes()).unwrap();
        }
        let overflow_seen_base = IncrementalUsageBase {
            cached_size: omit_resume.scanned_size,
            dev: omit_resume.dev,
            ino: omit_resume.ino,
            prefix_fingerprint: omit_resume.prefix_fingerprint.unwrap(),
            omit_exec_ids: true,
            float_input_abs: omit_resume.float_input_abs as f64,
            seen_exec_id_events: MAX_TRACKED_EXECUTION_IDS,
        };
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                omit_path.to_str().unwrap(),
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: true,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&overflow_seen_base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));

        // 6. Fail-closed on combined float_input_abs >= 2^53.
        let huge_float_base = IncrementalUsageBase {
            float_input_abs: 9_007_199_254_740_991.0,
            ..clean_base
        };
        assert!(matches!(
            scan_one_usage_file_with_base(
                0,
                clean_path_str,
                &UsageScanRequest {
                    after_ms: None,
                    omit_exec_ids_default: false,
                    force_keep_exec_ids: false,
                    keep_exec_id_sessions: None,
                    expected_meta: None,
                    incremental_base: Some(&huge_float_base),
                    readline_unicode_separators: false,
                },
                &stop,
                &mut scratch,
                &slots,
            ),
            UsageFileResult::Ok { .. }
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn inline_prefix_hash_requires_trailing_newline_on_full_and_delta_scans() {
        let dir = std::env::temp_dir().join(format!("qwen-usage-inline-lf-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sess-lf.jsonl");
        let header = r#"{"sessionId":"s-lf","cwd":"/p","timestamp":"2026-01-01T00:00:00.000Z","type":"user"}"#;
        let api1 = r#"{"sessionId":"s-lf","cwd":"/p","timestamp":"2026-01-01T00:00:01.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{"event.name":"qwen-code.api_response","event.timestamp":"2026-01-01T00:00:01.000Z","execution_id":"e1","model":"m","duration_ms":5,"input_token_count":10,"output_token_count":2,"total_token_count":12,"cached_content_token_count":0,"thoughts_token_count":0}}}"#;
        let api2 = r#"{"sessionId":"s-lf","cwd":"/p","timestamp":"2026-01-01T00:00:02.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{"event.name":"qwen-code.api_response","event.timestamp":"2026-01-01T00:00:02.000Z","execution_id":"e2","model":"m","duration_ms":5,"input_token_count":20,"output_token_count":3,"total_token_count":23,"cached_content_token_count":0,"thoughts_token_count":0}}}"#;
        let stop = AtomicBool::new(false);
        let slots = AtomicUsize::new(0);
        let mut scratch = UsageWorkerScratch::new();
        let path_str = path.to_str().unwrap();

        // 1. Complete valid JSON line without a trailing LF must not emit a
        //    resume fingerprint on the sequential inline-hash path.
        let no_lf = format!("{header}\n{api1}");
        fs::write(&path, &no_lf).unwrap();
        let res_no_lf = scan_one_usage_file(
            0,
            path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        );
        assert!(matches!(
            res_no_lf,
            UsageFileResult::Ok {
                resume_meta: None,
                ..
            }
        ));

        // Positive control: adding the trailing LF emits the exact fingerprint
        // matching the standalone helper.
        let with_lf = format!("{no_lf}\n");
        fs::write(&path, &with_lf).unwrap();
        let UsageFileResult::Ok {
            resume_meta: Some(resume),
            ..
        } = scan_one_usage_file(
            0,
            path_str,
            None,
            false,
            false,
            None,
            &stop,
            &mut scratch,
            false,
            &slots,
        )
        else {
            panic!("expected Ok with resume_meta");
        };
        let fp = resume.prefix_fingerprint.clone().unwrap();
        let f = fs::File::open(&path).unwrap();
        assert_eq!(
            Some(fp.as_str()),
            usage_prefix_fingerprint_unix(&f, resume.scanned_size).as_deref()
        );

        // 2. Appending a valid JSON line without a trailing LF must refuse a
        //    delta (falls back to full Ok) rather than emitting a non-LF base.
        {
            let mut w = fs::OpenOptions::new().append(true).open(&path).unwrap();
            w.write_all(api2.as_bytes()).unwrap();
        }
        let base = IncrementalUsageBase {
            cached_size: resume.scanned_size,
            dev: resume.dev,
            ino: resume.ino,
            prefix_fingerprint: fp,
            omit_exec_ids: false,
            float_input_abs: resume.float_input_abs as f64,
            seen_exec_id_events: 0,
        };
        let req = UsageScanRequest {
            after_ms: None,
            omit_exec_ids_default: false,
            force_keep_exec_ids: false,
            keep_exec_id_sessions: None,
            expected_meta: None,
            incremental_base: Some(&base),
            readline_unicode_separators: false,
        };
        assert!(matches!(
            scan_one_usage_file_with_base(0, path_str, &req, &stop, &mut scratch, &slots),
            UsageFileResult::Ok {
                resume_meta: None,
                ..
            }
        ));

        // Positive control: terminating the appended line with LF yields a Delta
        // whose updated fingerprint matches the whole file.
        {
            let mut w = fs::OpenOptions::new().append(true).open(&path).unwrap();
            w.write_all(b"\n").unwrap();
        }
        let UsageFileResult::Delta { resume_meta, .. } =
            scan_one_usage_file_with_base(0, path_str, &req, &stop, &mut scratch, &slots)
        else {
            panic!("expected Delta after terminating appended line with LF");
        };
        let f2 = fs::File::open(&path).unwrap();
        assert_eq!(
            resume_meta.prefix_fingerprint.as_deref(),
            usage_prefix_fingerprint_unix(&f2, resume_meta.scanned_size).as_deref()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn projects_dir_emits_plan_frame_before_scan_results() {
        let dir = std::env::temp_dir().join(format!(
            "qwen-usage-plan-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let chats = dir.join("proj-a").join("chats");
        fs::create_dir_all(&chats).unwrap();
        let make_line = |sid: &str| {
            format!(
                "{{\"sessionId\":\"{sid}\",\"cwd\":\"/w\",\"uuid\":\"u1\",\"parentUuid\":null,\"timestamp\":\"2026-12-22T00:00:00.000Z\",\"type\":\"user\",\"message\":{{\"role\":\"user\",\"content\":\"hi\"}}}}\n\
                 {{\"sessionId\":\"{sid}\",\"cwd\":\"/w\",\"uuid\":\"u2\",\"parentUuid\":\"u1\",\"timestamp\":\"2026-12-22T00:00:01.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"qwen-code.api_response\",\"event.timestamp\":\"2026-12-22T00:00:01.000Z\",\"response_id\":\"{sid}-r1\",\"model\":\"qwen3\",\"duration_ms\":10,\"input_token_count\":10,\"output_token_count\":5,\"cached_content_token_count\":0,\"thoughts_token_count\":0,\"total_token_count\":15,\"prompt_id\":\"{sid}-p1\"}}}}}}\n"
            )
        };
        let p1 = chats.join("s1.jsonl");
        let p2 = chats.join("s2.jsonl");
        let p3 = chats.join("s3.jsonl");
        fs::write(&p1, make_line("s1")).unwrap();
        fs::write(&p2, make_line("s2")).unwrap();
        fs::write(&p3, make_line("s3")).unwrap();

        // Mark s1 as unchanged via its exact file fingerprint in manifest stdin.
        let m1 = fs::metadata(&p1).unwrap();
        let stamp1 = file_stamp(&m1);
        let (dev1, ino1) = file_dev_ino(&m1);
        let manifest = format!(
            "C\t{}\t{}\t{}\t{}\t{}\t{}\n",
            p1.to_str().unwrap(),
            m1.len(),
            stamp1.mtime_secs,
            stamp1.mtime_nanos,
            dev1.map_or(String::new(), |d| d.to_string()),
            ino1.map_or(String::new(), |i| i.to_string()),
        );

        let mut out = Vec::new();
        let stop = AtomicBool::new(false);
        assert!(
            cmd_summarize_usage_projects_dir_with_io(
                dir.to_str().unwrap(),
                None,
                false,
                true,
                1,
                false,
                &manifest,
                &mut out,
                &stop,
            )
            .is_ok()
        );

        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        let disc_pos = lines
            .iter()
            .position(|l| l.contains("\"type\":\"disc\""))
            .expect("expected disc frame for cached s1");
        let plan_pos = lines
            .iter()
            .position(|l| l == &"{\"type\":\"plan\",\"discovered\":3,\"toScan\":2}")
            .expect("expected plan frame with discovered=3, toScan=2");
        let first_file_pos = lines
            .iter()
            .position(|l| l.contains("\"type\":\"file\""))
            .expect("expected file frames for s2 and s3");
        let file_count = lines
            .iter()
            .filter(|l| l.contains("\"type\":\"file\""))
            .count();

        assert!(disc_pos < plan_pos, "plan must follow disc frames");
        assert!(plan_pos < first_file_pos, "plan must precede file frames");
        assert_eq!(file_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
