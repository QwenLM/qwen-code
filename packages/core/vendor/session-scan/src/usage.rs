// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::{
    contains_bytes_anchored, find_line_break, find_quote_or_backslash, has_unicode_line_sep,
    trim_js_line_bytes, write_json_f64, write_json_str, JsonParser,
};
use crate::platform::{open_regular_nofollow, SafeOpen};

// ---------- Usage replay & token ledger aggregation ----------

const MAX_USAGE_LINE_BYTES: usize = 64 * 1024 * 1024;

const USAGE_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_TRACKED_EXECUTION_IDS: usize = 10_000;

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
    if !contains_bytes_anchored(trimmed, b"\"forkedFrom\"", 2) {
        return ForkCheck::Clean;
    }
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return ForkCheck::Fallback;
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut brace_depth: usize = 1;
    let mut bracket_depth: usize = 0;
    let mut expect_key = true;
    let mut forked = false;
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
                return ForkCheck::Fallback;
            }
            let str_end = i;
            i += 1;
            if brace_depth == 1 && bracket_depth == 0 && expect_key {
                expect_key = false;
                if !has_escape && &trimmed[str_start..str_end] == b"forkedFrom" {
                    // Match JS hasTopLevelForkedFrom strictly: preceded by `{`
                    // or `,` (with optional spaces/tabs) and followed by `:`.
                    // A malformed >64 KiB line failing this check is kept by
                    // JS, so fall back rather than dropping it.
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
                        forked = true;
                    } else {
                        return ForkCheck::Fallback;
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
                        return ForkCheck::Fallback;
                    }
                    return if forked {
                        ForkCheck::Forked
                    } else {
                        ForkCheck::Fallback
                    };
                }
            }
            b'[' => {
                bracket_depth += 1;
                i += 1;
            }
            b']' => {
                if bracket_depth == 0 {
                    return ForkCheck::Fallback;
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

/// Verifies a non-telemetry JSON object line in a single SWAR-accelerated pass
/// without building a DOM, rejecting glued objects (`}{`), escaped top-level
/// keys, escaped `subtype` values, or duplicate top-level `"timestamp"`.
/// Returns the top-level `timestamp` (JSON.parse semantics, for the end
/// timestamp) plus `row_ts_differs`: whether a `"timestamp"` substring precedes
/// the top-level key (or exists with no top-level key), i.e. whether the JS
/// first-raw-match row time can differ and must be read via
/// `first_timestamp_field`. When false, the top-level value IS the first match,
/// so the common line skips the extra raw scan. Fork rows are already filtered
/// by `line_fork_check` in `scan_one_usage_file`.
fn scan_non_telemetry_usage_line(trimmed: &[u8]) -> Result<(Option<String>, bool), ()> {
    if trimmed.len() < 2 || trimmed[0] != b'{' || trimmed[trimmed.len() - 1] != b'}' {
        return Err(());
    }
    let len = trimmed.len();
    let mut i = 1usize;
    let mut brace_depth: usize = 1;
    let mut bracket_depth: usize = 0;
    let mut expect_key = true;
    let mut top_timestamp: Option<String> = None;
    let mut row_ts_differs = false;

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
                        if trimmed[val_start..p.i].contains(&b'\\') {
                            return Err(());
                        }
                        p.skip_ws();
                        if !matches!(p.peek(), Some(b',') | Some(b'}')) {
                            return Err(());
                        }
                        i = p.i;
                        continue;
                    }
                }
            } else if brace_depth == 1
                && bracket_depth == 0
                && !has_escape
                && &trimmed[str_start..str_end] == b"timestamp"
            {
                // Corrupt depth-1 `"timestamp":` appearing where no key is
                // expected (e.g. missing comma after a previous value): JS
                // `extractLastTopLevelTimestamp` still matches depth-1
                // `"timestamp":`, so fall back to preserve parity.
                let mut k = i;
                while k < len && matches!(trimmed[k], b' ' | b'\t') {
                    k += 1;
                }
                if k < len && trimmed[k] == b':' {
                    return Err(());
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
                    if top_timestamp.is_none() {
                        row_ts_differs = contains_bytes_anchored(trimmed, b"\"timestamp\"", 3);
                    } else if row_ts_differs && trimmed.len() <= 64 * 1024 * 3 {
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
                    return Ok((top_timestamp, row_ts_differs));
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

/// Returns the top-level `timestamp`, the parsed `uiEvent` (when this is a
/// `system/ui_telemetry` row), and `row_ts_differs` (see
/// `scan_non_telemetry_usage_line`). Fork rows are pre-filtered by
/// `line_fork_check`; an escaped top-level `forkedFrom` key still errs here.
fn parse_usage_telemetry_line(trimmed: &[u8]) -> Result<ParsedUsageLine, ()> {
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

    let row_ts_differs = if timestamp.is_some() {
        contains_bytes_anchored(&trimmed[..ts_key_offset], b"\"timestamp\"", 3)
    } else {
        contains_bytes_anchored(trimmed, b"\"timestamp\"", 3)
    };
    let is_ui_telemetry =
        rec_type.as_deref() == Some("system") && subtype.as_deref() == Some("ui_telemetry");
    Ok(ParsedUsageLine {
        top_timestamp: timestamp,
        row_ts_differs,
        ui_event: if is_ui_telemetry { ui_event } else { None },
    })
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

        // JS retainTranscriptRows drops a row only when `forkedFrom` is a raw
        // top-level key; skip exactly that row and keep scanning the file.
        match line_fork_check(trimmed) {
            ForkCheck::Forked => return Ok(true),
            ForkCheck::Fallback => return Err(()),
            ForkCheck::Clean => {}
        }

        let is_first = header.is_none();
        if is_first {
            match parse_usage_header_line(trimmed)? {
                Some(h) => *header = Some(h),
                None => return Ok(false),
            }
        }

        let has_telemetry = contains_bytes_anchored(trimmed, b"\"ui_telemetry\"", 3);
        // `parsed.top_timestamp` is the top-level timestamp (JSON.parse semantics)
        // used for the end timestamp. The row time is JS extractJsonStringField's
        // first raw match, which equals `top_timestamp` unless a nested
        // `"timestamp"` precedes the top-level key; only then is the extra raw
        // scan needed.
        let parsed = if has_telemetry {
            parse_usage_telemetry_line(trimmed)?
        } else {
            let (top_timestamp, row_ts_differs) = scan_non_telemetry_usage_line(trimmed)?;
            ParsedUsageLine {
                top_timestamp,
                row_ts_differs,
                ui_event: None,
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

fn emit_usage_file_result<W: Write>(w: &mut W, res: &UsageFileResult) -> io::Result<()> {
    write_usage_file_result(w, res)?;
    w.flush()
}

pub(crate) fn cmd_summarize_usage(threads: usize, files_stdin: bool) -> io::Result<()> {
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
                    if let Err(e) = emit_usage_file_result(&mut *guard, &res) {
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


#[cfg(test)]
mod tests {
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
                accum: FileUsageAccum::default(),
            },
        ];

        for res in &fixtures {
            emit_usage_file_result(&mut buffered, res).unwrap();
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
        // Common line: top-level ts is the first match -> row_ts_differs = false,
        // so the caller skips the extra raw scan.
        assert_eq!(
            scan_non_telemetry_usage_line(
                br#"{"type":"user","timestamp":"2026-01-01T00:00:00.000Z"}"#
            ),
            Ok((Some("2026-01-01T00:00:00.000Z".to_string()), false))
        );
        assert_eq!(
            scan_non_telemetry_usage_line(br#"{"type":"user"}"#),
            Ok((None, false))
        );
        // Nested-before-top: accepted; returns the TOP-LEVEL ts for the end
        // timestamp and flags that the raw row time differs.
        assert_eq!(
            scan_non_telemetry_usage_line(
                br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"timestamp":"2026-01-01T00:00:00.000Z"}"#
            ),
            Ok((Some("2026-01-01T00:00:00.000Z".to_string()), true))
        );
        // Nested-only (no top-level ts): accepted with None, raw row time differs.
        assert_eq!(
            scan_non_telemetry_usage_line(
                br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"}}"#
            ),
            Ok((None, true))
        );
        // Preserved fail-closed rejections.
        assert!(scan_non_telemetry_usage_line(
            br#"{"timestamp":"2026-01-01T00:00:00.000Z","timestamp":"2027-01-01T00:00:00.000Z"}"#
        )
        .is_err()); // duplicate top-level timestamp (JSON.parse last-wins divergence)
        assert!(scan_non_telemetry_usage_line(
            r#"{"timest\u0061mp":"2026-01-01T00:00:00.000Z"}"#.as_bytes()
        )
        .is_err()); // escaped top-level key
        assert!(scan_non_telemetry_usage_line(
            br#"{"timestamp":"2026-01-01T00:00:00.000Z"}{"type":"user"}"#
        )
        .is_err()); // glued objects
        // Corrupt <=64 KiB line with nested-before-top timestamp must fail closed
        // so JS parseLineTolerant decides endTs vs lastTsFallback.
        assert!(scan_non_telemetry_usage_line(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"timestamp":"2026-01-01T00:00:00.000Z",}"#
        )
        .is_err()); // trailing comma
        // Missing comma before depth-1 `"timestamp":` must fail closed to match
        // JS extractLastTopLevelTimestamp (including after `"subtype"` value).
        assert!(scan_non_telemetry_usage_line(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"} "timestamp":"2026-01-01T00:00:00.000Z"}"#
        )
        .is_err());
        assert!(scan_non_telemetry_usage_line(
            br#"{"payload":{"timestamp":"2020-01-01T00:00:00.000Z"},"subtype":"timestamp":"2026-01-01T00:00:00.000Z"}"#
        )
        .is_err());
        // Valid `"subtype":"timestamp",` (followed by `,`, not `:`) stays accepted.
        assert_eq!(
            scan_non_telemetry_usage_line(
                br#"{"subtype":"timestamp","timestamp":"2026-01-01T00:00:00.000Z"}"#
            ),
            Ok((Some("2026-01-01T00:00:00.000Z".to_string()), true))
        );
    }

}
