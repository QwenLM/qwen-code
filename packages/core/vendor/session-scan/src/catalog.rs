// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use crate::json::{is_js_whitespace, trim_ascii, write_json_str, write_opt_json_str, JsonParser};
use crate::platform::{
    file_stamp, is_session_file_name, open_regular_nofollow, read_exact_at, system_time_to_ms,
    SafeOpen,
};
use crate::thread_pool::parallel_workers;

const LITE_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_CATALOG_HEAD_BYTES: usize = 1024 * 1024;

const MAX_PROMPT_SCAN_LINES: usize = 10;
pub(crate) const DEFAULT_MAX_FILES: usize = 10_000;
const PROMPT_CODE_POINT_CAP: usize = 201;
// The dual-track catalog contract caps serialized output independently of read buffering.
const MAX_ANNOTATED_PROMPT_BYTES: usize = 64 * 1024;
const MAX_TOTAL_ANNOTATED_BYTES: usize = 16 * 1024 * 1024;

const SIDECAR_BIT_PR: u8 = 1 << 0;
const SIDECAR_BIT_WORKTREE: u8 = 1 << 1;
const SIDECAR_BIT_ARTIFACTS: u8 = 1 << 2;
const SIDECAR_BIT_GOAL: u8 = 1 << 3;
const SIDECAR_BIT_LEDGER: u8 = 1 << 4;

fn insert_sidecar_bit(masks: &mut HashMap<String, u8>, stem: &str, bit: u8) {
    if stem.is_empty() {
        return;
    }
    let key = stem.to_ascii_lowercase();
    *masks.entry(key).or_insert(0) |= bit;
}

fn strip_trailing_ts_pid(prefix: &str) -> Option<&str> {
    let (rest, pid) = prefix.rsplit_once('.')?;
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (stem, ts) = rest.rsplit_once('.')?;
    if stem.is_empty() || ts.is_empty() || !ts.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(stem)
}

/// Records row-sidecar presence from an already-enumerated `chats/` filename.
/// Returns `true` when `name` is one of the 5 tracked sidecar classes so the
/// caller can skip transcript-filename checks.
fn record_sidecar_filename(name: &str, masks: &mut HashMap<String, u8>) -> bool {
    if let Some(stem) = name.strip_suffix(".pr.json") {
        insert_sidecar_bit(masks, stem, SIDECAR_BIT_PR);
        return true;
    }
    if let Some(stem) = name.strip_suffix(".worktree.json") {
        insert_sidecar_bit(masks, stem, SIDECAR_BIT_WORKTREE);
        return true;
    }
    if let Some(pos) = name.find(".worktree-snapshot.") {
        let prefix = &name[..pos];
        if !prefix.is_empty() {
            insert_sidecar_bit(masks, prefix, SIDECAR_BIT_WORKTREE);
            if let Some(stripped) = strip_trailing_ts_pid(prefix) {
                insert_sidecar_bit(masks, stripped, SIDECAR_BIT_WORKTREE);
            }
            if let Some(dot) = prefix.find('.') {
                insert_sidecar_bit(masks, &prefix[..dot], SIDECAR_BIT_WORKTREE);
            }
        }
        return true;
    }
    if let Some(stem) = name.strip_suffix(".artifacts.json") {
        insert_sidecar_bit(masks, stem, SIDECAR_BIT_ARTIFACTS);
        return true;
    }
    if let Some(stem) = name.strip_suffix(".goal.json") {
        insert_sidecar_bit(masks, stem, SIDECAR_BIT_GOAL);
        return true;
    }
    if let Some(stem) = name.strip_suffix(".ledger.jsonl") {
        insert_sidecar_bit(masks, stem, SIDECAR_BIT_LEDGER);
        return true;
    }
    false
}

struct CarriageBudget {
    limit: usize,
    used: usize,
}

impl Default for CarriageBudget {
    fn default() -> Self {
        Self::with_limit(MAX_TOTAL_ANNOTATED_BYTES)
    }
}

impl CarriageBudget {
    fn with_limit(limit: usize) -> Self {
        Self { limit, used: 0 }
    }

    fn reserve(&mut self, bytes: usize) -> bool {
        let Some(total) = self
            .used
            .checked_add(bytes)
            .filter(|total| *total <= self.limit)
        else {
            return false;
        };
        self.used = total;
        true
    }
}

/// Mirrors the escaping table in `write_json_str`, excluding surrounding quotes.
/// `promptInputAnnotations` is emitted verbatim so its raw length is already exact.
fn json_escaped_len(s: &str) -> usize {
    s.bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1f => 6,
            _ => 1,
        })
        .sum()
}

// ---------- Transcript record parsing ----------

#[derive(Default)]
struct SystemPayloadFields {
    parent_session_id: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    engine: Option<String>,
    has_author: bool,
    has_display_text: bool,
    display_text: Option<String>,
    input_annotations: Option<Vec<u8>>,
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
            "author" => {
                out.has_author = true;
                p.skip_value(2)?;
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
                let non_empty_array = annotations.starts_with(b"[")
                    && annotations[1..annotations.len() - 1]
                        .iter()
                        .any(|byte| !byte.is_ascii_whitespace());
                if non_empty_array {
                    std::str::from_utf8(annotations).map_err(|_| ())?;
                    out.input_annotations = Some(annotations.to_vec());
                } else {
                    out.input_annotations = None;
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

const MAX_RECENCY_BYTES: usize = 4096;

/// Mirrors `isRecencyTimestamp` in `packages/core/src/services/session-recency.ts`:
/// the exact `Date.parse` -> `toISOString` round trip for a 24-character UTC ISO
/// timestamp. Year `0000` is a proleptic-Gregorian leap year, so `0000-02-29` is
/// deliberately accepted.
fn is_recency_timestamp(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 24
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'.'
        || b[23] != b'Z'
    {
        return false;
    }
    let digit = |index: usize| b[index].is_ascii_digit();
    if !(0..24)
        .filter(|index| ![4, 7, 10, 13, 16, 19, 23].contains(index))
        .all(digit)
    {
        return false;
    }
    let number = |start: usize, len: usize| {
        b[start..start + len]
            .iter()
            .fold(0u32, |value, byte| value * 10 + u32::from(byte - b'0'))
    };
    let year = number(0, 4);
    let month = number(5, 2);
    let day = number(8, 2);
    let hour = number(11, 2);
    let minute = number(14, 2);
    let second = number(17, 2);
    if month == 0 || month > 12 || day == 0 || hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = [
        31,
        if leap { 29 } else { 28 },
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
    day <= days[(month - 1) as usize]
}

fn is_json_number_one(raw: &[u8]) -> bool {
    matches!(raw.first(), Some(b'-' | b'0'..=b'9'))
        && std::str::from_utf8(raw)
            .ok()
            .and_then(|s| s.parse::<f64>().ok())
            == Some(1.0)
}

/// Skips one JSON value without `JsonParser::skip_value`'s 256-level depth cap,
/// matching `JSON.parse`'s unbounded nesting within the sidecar's 4 KiB limit.
fn skip_json_value_iterative(p: &mut JsonParser<'_>) -> Result<(), ()> {
    let mut stack: Vec<u8> = Vec::new();
    'value: loop {
        p.skip_ws();
        match p.peek() {
            Some(b'"') => p.skip_string()?,
            Some(b'-' | b'0'..=b'9') => p.skip_number()?,
            Some(b't') if p.b[p.i..].starts_with(b"true") => p.i += 4,
            Some(b'f') if p.b[p.i..].starts_with(b"false") => p.i += 5,
            Some(b'n') if p.b[p.i..].starts_with(b"null") => p.i += 4,
            Some(b'[') => {
                p.i += 1;
                p.skip_ws();
                if p.peek() == Some(b']') {
                    p.i += 1;
                } else {
                    stack.push(b']');
                    continue 'value;
                }
            }
            Some(b'{') => {
                p.i += 1;
                p.skip_ws();
                if p.peek() == Some(b'}') {
                    p.i += 1;
                } else {
                    p.skip_string()?;
                    p.expect_byte(b':')?;
                    stack.push(b'}');
                    continue 'value;
                }
            }
            _ => return Err(()),
        }
        while let Some(&close) = stack.last() {
            p.skip_ws();
            match p.peek() {
                Some(b',') => {
                    p.i += 1;
                    if close == b'}' {
                        p.skip_string()?;
                        p.expect_byte(b':')?;
                    }
                    continue 'value;
                }
                Some(c) if c == close => {
                    p.i += 1;
                    stack.pop();
                }
                _ => return Err(()),
            }
        }
        return Ok(());
    }
}

fn parse_recency_key(p: &mut JsonParser<'_>) -> Result<Option<String>, ()> {
    p.skip_ws();
    let start = p.i;
    match p.parse_key() {
        Ok(key) => Ok(Some(key)),
        Err(()) => {
            p.i = start;
            p.skip_string()?;
            Ok(None)
        }
    }
}

fn read_recency_sidecar(path: &Path) -> Option<String> {
    let (file, meta) = match open_regular_nofollow(path) {
        SafeOpen::Opened(file, meta) => (file, meta),
        SafeOpen::Skip | SafeOpen::Fallback => return None,
    };
    if meta.len() > MAX_RECENCY_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((MAX_RECENCY_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_RECENCY_BYTES {
        return None;
    }
    let mut p = JsonParser::new(&bytes);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        return None;
    }
    p.i += 1;
    let mut version_ok = false;
    let mut recency_at: Option<String> = None;
    let mut turn_id_valid = true;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        return None;
    }
    loop {
        let key = parse_recency_key(&mut p).ok()?;
        p.expect_byte(b':').ok()?;
        p.skip_ws();
        match key.as_deref() {
            Some("version") => {
                let start = p.i;
                skip_json_value_iterative(&mut p).ok()?;
                version_ok = is_json_number_one(trim_ascii(&bytes[start..p.i]));
            }
            Some("recencyAt") => {
                if p.peek() == Some(b'"') {
                    let start = p.i;
                    match p.parse_string() {
                        Ok(s) => recency_at = Some(s),
                        Err(()) => {
                            p.i = start;
                            p.skip_string().ok()?;
                            recency_at = None;
                        }
                    }
                } else {
                    recency_at = None;
                    skip_json_value_iterative(&mut p).ok()?;
                }
            }
            Some("turnId") => {
                if p.peek() == Some(b'"') {
                    p.skip_string().ok()?;
                    turn_id_valid = true;
                } else {
                    turn_id_valid = false;
                    skip_json_value_iterative(&mut p).ok()?;
                }
            }
            _ => skip_json_value_iterative(&mut p).ok()?,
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
    let recency_at = recency_at?;
    (version_ok && turn_id_valid && is_recency_timestamp(&recency_at)).then_some(recency_at)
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
    prompt_input_annotations: Option<Vec<u8>>,
    recency_at: Option<String>,
    parent_session_id: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    custom_title: Option<String>,
    title_source: Option<String>,
    sidecar_display_name: Option<String>,
    sidecar_source: Option<String>,
    sidecar_mask: Option<u8>,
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
            prompt_input_annotations: None,
            recency_at: None,
            parent_session_id: None,
            source_type: None,
            source_id: None,
            custom_title: None,
            title_source: None,
            sidecar_display_name: None,
            sidecar_source: None,
            sidecar_mask: None,
        }
    }
}

fn extract_first_prompt(records: &[ParsedRecord]) -> Result<(Option<String>, Option<Vec<u8>>), ()> {
    for rec in records {
        if rec.rec_type.as_deref() != Some("user") || rec.has_subtype {
            continue;
        }
        if rec.system_payload.has_display_text {
            if let Some(ref dt) = rec.system_payload.display_text {
                if !dt.is_empty() {
                    if let Some(annotations) = &rec.system_payload.input_annotations {
                        // One oversized annotated head must not push the whole directory
                        // past the TypeScript scanner's aggregate stdout maxBuffer, which
                        // would demote every entry to the JavaScript reader.
                        if json_escaped_len(dt) + annotations.len() > MAX_ANNOTATED_PROMPT_BYTES {
                            return Err(());
                        }
                        // A whitespace-only annotated prompt can project to "" in
                        // TypeScript, which advances to a later user record or title
                        // sidecar; fall back so the JS authority decides.
                        if dt.chars().all(|c| c.is_whitespace() || c == '\u{FEFF}') {
                            return Err(());
                        }
                        return Ok((Some(dt.clone()), Some(annotations.clone())));
                    }
                    return Ok((
                        Some(cap_prompt_code_points(dt, PROMPT_CODE_POINT_CAP)),
                        None,
                    ));
                }
            }
            continue;
        }
        if rec.part_text_non_string {
            return Err(());
        }
        if let Some(ref txt) = rec.first_part_text {
            if !txt.is_empty() {
                return Ok((
                    Some(cap_prompt_code_points(txt, PROMPT_CODE_POINT_CAP)),
                    None,
                ));
            }
        }
    }
    Ok((None, None))
}

fn first_human_mention(records: &[ParsedRecord]) -> Option<String> {
    records.iter().find_map(|rec| {
        if rec.rec_type.as_deref() != Some("user")
            || rec.subtype.as_deref() != Some("agent_mention")
            || rec.system_payload.has_author
        {
            return None;
        }
        let text = rec
            .system_payload
            .display_text
            .as_deref()?
            .trim_matches(is_js_whitespace);
        (!text.is_empty()).then(|| cap_prompt_code_points(text, PROMPT_CODE_POINT_CAP))
    })
}

struct HeadMetadata {
    prompt_text: Option<String>,
    prompt_input_annotations: Option<Vec<u8>>,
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
    let (prompt_text, prompt_input_annotations) = extract_first_prompt(records)?;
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
        prompt_input_annotations,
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
    recency_sidecars: &HashSet<String>,
    sidecar_masks: &HashMap<String, u8>,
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
        mut prompt_text,
        prompt_input_annotations,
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

    let safe_sidecar_id = !session_id.is_empty()
        && !session_id.contains('/')
        && !session_id.contains('\\')
        && !session_id.contains("..")
        && !session_id.contains('\0');
    let sidecar_mask = if safe_sidecar_id {
        Some(
            sidecar_masks
                .get(&session_id.to_ascii_lowercase())
                .copied()
                .unwrap_or(0),
        )
    } else {
        None
    };
    let recency_at = if safe_sidecar_id {
        let sidecar_name = format!("{}.recency.json", session_id);
        if recency_sidecars.contains(&sidecar_name) {
            read_recency_sidecar(&chats_dir.join(sidecar_name))
        } else {
            None
        }
    } else {
        None
    };

    // Only read `<sessionId>.title.json` when prompt or customTitle is missing AND
    // the file exists in our directory listing (avoids ENOENT syscalls).
    let (sidecar_display_name, sidecar_source) =
        if (prompt_text.is_none() || custom_title.is_none()) && safe_sidecar_id {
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
    if prompt_text.is_none() && sidecar_source.as_deref() != Some("prompt") {
        prompt_text = first_human_mention(&records);
    }

    CatalogEntry {
        name,
        mtime_ms,
        status: "ok",
        session_id: Some(session_id),
        cwd: Some(cwd),
        start_time: Some(start_time),
        git_branch,
        prompt_text,
        prompt_input_annotations,
        recency_at,
        parent_session_id: parent_session_id.filter(|s| !s.is_empty()),
        source_type,
        source_id,
        custom_title,
        title_source,
        sidecar_display_name,
        sidecar_source,
        sidecar_mask,
    }
}

fn charge_carriage_budget(entry: &mut CatalogEntry, budget: &mut CarriageBudget) {
    if let (Some(text), Some(annotations)) = (&entry.prompt_text, &entry.prompt_input_annotations) {
        let bytes = json_escaped_len(text) + annotations.len();
        if !budget.reserve(bytes) {
            *entry = CatalogEntry::status_only(entry.name.clone(), entry.mtime_ms, "fallback");
        }
    }
}

fn scan_catalog_entries(
    chats_dir: &Path,
    candidates: Vec<(String, f64)>,
    threads: usize,
    title_sidecars: &HashSet<String>,
    recency_sidecars: &HashSet<String>,
    sidecar_masks: &HashMap<String, u8>,
) -> Vec<CatalogEntry> {
    let total = candidates.len();
    let worker_count = threads.max(1).min(total.max(1));
    let chunk_size = (total + worker_count - 1) / worker_count;

    let chunks: Vec<&[(String, f64)]> = candidates.chunks(chunk_size.max(1)).collect();
    let num_chunks = chunks.len();
    let results: Vec<Mutex<Option<Vec<CatalogEntry>>>> =
        (0..num_chunks).map(|_| Mutex::new(None)).collect();
    let next_chunk = AtomicUsize::new(0);

    parallel_workers(worker_count, || {
        let mut buf = Vec::with_capacity(LITE_READ_BUF_SIZE * 2);
        loop {
            let ci = next_chunk.fetch_add(1, Ordering::Relaxed);
            if ci >= num_chunks {
                break;
            }
            let chunk = chunks[ci];
            let mut local = Vec::with_capacity(chunk.len());
            for (name, mtime_ms) in chunk {
                local.push(scan_one_catalog_entry(
                    chats_dir,
                    name.clone(),
                    *mtime_ms,
                    title_sidecars,
                    recency_sidecars,
                    sidecar_masks,
                    &mut buf,
                ));
            }
            *results[ci].lock().unwrap_or_else(|e| e.into_inner()) = Some(local);
        }
    });

    let mut entries: Vec<CatalogEntry> = Vec::with_capacity(total);
    for slot in results {
        if let Some(local) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
            entries.extend(local);
        }
    }
    entries
}

fn catalog_wave_size(total: usize, threads: usize) -> usize {
    let workers = threads.max(1).min(total.max(1));
    // Keep a full wave parallel, but never stage more than one budget before charging.
    let wave_limit = MAX_TOTAL_ANNOTATED_BYTES / MAX_ANNOTATED_PROMPT_BYTES;
    total.div_ceil(workers).max(workers).min(wave_limit)
}

fn scan_catalog_ordered(
    chats_dir: &Path,
    candidates: Vec<(String, f64)>,
    threads: usize,
    title_sidecars: &HashSet<String>,
    recency_sidecars: &HashSet<String>,
    sidecar_masks: &HashMap<String, u8>,
    carriage_budget: &mut CarriageBudget,
) -> Vec<CatalogEntry> {
    let total = candidates.len();
    let mut entries = Vec::with_capacity(total);
    for chunk in candidates.chunks(catalog_wave_size(total, threads)) {
        let mut chunk_entries = scan_catalog_entries(
            chats_dir,
            chunk.to_vec(),
            threads,
            title_sidecars,
            recency_sidecars,
            sidecar_masks,
        );
        for entry in &mut chunk_entries {
            charge_carriage_budget(entry, carriage_budget);
        }
        entries.extend(chunk_entries);
    }
    entries
}

fn scan_catalog_to_writer<W: Write>(
    dir: &str,
    threads: usize,
    max_files: usize,
    cursor_mtime: Option<f64>,
    has_cursor_name: bool,
    out: &mut W,
) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let mut title_sidecars: HashSet<String> = HashSet::new();
    let mut recency_sidecars: HashSet<String> = HashSet::new();
    let mut sidecar_masks: HashMap<String, u8> = HashMap::new();
    let mut candidates: Vec<(String, f64)> = Vec::new();

    let read_dir = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            writeln!(out, "{{\"version\":1,\"truncated\":false,\"entries\":[]}}")?;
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
        if name.ends_with(".recency.json") {
            recency_sidecars.insert(name);
            continue;
        }
        if record_sidecar_filename(&name, &mut sidecar_masks) {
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

    let entries = scan_catalog_ordered(
        &chats_dir,
        candidates,
        threads,
        &title_sidecars,
        &recency_sidecars,
        &sidecar_masks,
        &mut CarriageBudget::default(),
    );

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
        write_json_str(out, &e.name)?;
        write!(out, ",\"mtimeMs\":{},\"status\":\"{}\"", e.mtime_ms, e.status)?;
        if e.status == "ok" {
            out.write_all(b",\"sessionId\":")?;
            write_opt_json_str(out, e.session_id.as_deref())?;
            out.write_all(b",\"cwd\":")?;
            write_opt_json_str(out, e.cwd.as_deref())?;
            out.write_all(b",\"startTime\":")?;
            write_opt_json_str(out, e.start_time.as_deref())?;
            if let Some(ref gb) = e.git_branch {
                out.write_all(b",\"gitBranch\":")?;
                write_json_str(out, gb)?;
            }
            if let Some(ref pt) = e.prompt_text {
                out.write_all(b",\"promptText\":")?;
                write_json_str(out, pt)?;
            }
            if let Some(ref annotations) = e.prompt_input_annotations {
                out.write_all(b",\"promptInputAnnotations\":")?;
                out.write_all(annotations)?;
            }
            if let Some(ref recency_at) = e.recency_at {
                out.write_all(b",\"recencyAt\":")?;
                write_json_str(out, recency_at)?;
            }
            if let Some(ref pid) = e.parent_session_id {
                out.write_all(b",\"parentSessionId\":")?;
                write_json_str(out, pid)?;
            }
            if let Some(ref st) = e.source_type {
                out.write_all(b",\"sourceType\":")?;
                write_json_str(out, st)?;
            }
            if let Some(ref sid) = e.source_id {
                out.write_all(b",\"sourceId\":")?;
                write_json_str(out, sid)?;
            }
            if let Some(ref ct) = e.custom_title {
                out.write_all(b",\"customTitle\":")?;
                write_json_str(out, ct)?;
            }
            if let Some(ref ts) = e.title_source {
                out.write_all(b",\"titleSource\":")?;
                write_json_str(out, ts)?;
            }
            if let (Some(ref dn), Some(ref sc)) = (&e.sidecar_display_name, &e.sidecar_source) {
                out.write_all(b",\"titleSidecar\":{\"displayName\":")?;
                write_json_str(out, dn)?;
                out.write_all(b",\"source\":")?;
                write_json_str(out, sc)?;
                out.write_all(b"}")?;
            }
            if let Some(mask) = e.sidecar_mask {
                write!(out, ",\"sidecarMask\":{}", mask)?;
            }
        }
        out.write_all(b"}")?;
    }
    out.write_all(b"]}\n")
}

pub(crate) fn cmd_scan_catalog_to<W: Write>(
    dir: &str,
    threads: usize,
    max_files: usize,
    cursor_mtime: Option<f64>,
    has_cursor_name: bool,
    sink: W,
) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(256 * 1024, sink);
    scan_catalog_to_writer(
        dir,
        threads,
        max_files,
        cursor_mtime,
        has_cursor_name,
        &mut out,
    )?;
    out.flush()
}

pub(crate) fn cmd_scan_catalog(
    dir: &str,
    threads: usize,
    max_files: usize,
    cursor_mtime: Option<f64>,
    has_cursor_name: bool,
) -> io::Result<()> {
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());
    scan_catalog_to_writer(
        dir,
        threads,
        max_files,
        cursor_mtime,
        has_cursor_name,
        &mut out,
    )?;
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

pub(crate) fn cmd_scan_project_ids(dir: &str, threads: usize, max_files: usize) -> io::Result<()> {
    let stdout = io::stdout();
    cmd_scan_project_ids_to(dir, threads, max_files, stdout.lock())
}

pub(crate) fn cmd_scan_project_ids_to<W: Write>(
    dir: &str,
    threads: usize,
    max_files: usize,
    sink: W,
) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let read_dir = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let mut out = sink;
            out.write_all(b"{\"version\":1,\"entries\":[]}\n")?;
            return out.flush();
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

    let chunks: Vec<&[String]> = names.chunks(chunk_size.max(1)).collect();
    let num_chunks = chunks.len();
    let results: Vec<Mutex<Option<Vec<ProjectIdEntry>>>> =
        (0..num_chunks).map(|_| Mutex::new(None)).collect();
    let next_chunk = AtomicUsize::new(0);

    parallel_workers(worker_count, || {
        let mut buf = Vec::with_capacity(LITE_READ_BUF_SIZE);
        loop {
            let ci = next_chunk.fetch_add(1, Ordering::Relaxed);
            if ci >= num_chunks {
                break;
            }
            let chunk = chunks[ci];
            let mut local = Vec::with_capacity(chunk.len());
            for name in chunk {
                local.push(scan_one_project_id(&chats_dir, name.clone(), &mut buf));
            }
            *results[ci].lock().unwrap_or_else(|e| e.into_inner()) = Some(local);
        }
    });

    let mut entries: Vec<ProjectIdEntry> = Vec::with_capacity(total);
    for slot in results {
        if let Some(local) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
            entries.extend(local);
        }
    }

    let mut out = BufWriter::with_capacity(128 * 1024, sink);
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "qwen-catalog-{label}-{}-{nanos}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn join(&self, name: impl AsRef<Path>) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn human_mention_labels_the_session_only_if_no_regular_prompt_is_found() {
        let dir = TestDir::new("mention-label");
        let name = "11111111-1111-4111-8111-111111111111.jsonl";
        let scan = || {
            scan_one_catalog_entry(
                &dir.0,
                name.into(),
                1.0,
                &HashSet::new(),
                &HashSet::new(),
                &HashMap::new(),
                &mut Vec::new(),
            )
        };
        let head = [
            r#"{"sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"system","subtype":"session_source","systemPayload":{"sourceType":"default"}}"#,
            r#"{"type":"user","subtype":"agent_mention","systemPayload":{"author":{"name":"Agent"},"displayText":"Agent request"}}"#,
            r#"{"type":"user","subtype":"agent_message","systemPayload":{"displayText":"Agent reply"}}"#,
            r#"{"type":"user","subtype":"agent_mention","message":{"parts":[{"text":"model envelope"}]}}"#,
            r#"{"type":"user","subtype":"agent_mention","systemPayload":{"displayText":" "}}"#,
            r#"{"type":"user","subtype":"agent_mention","systemPayload":{"displayText":"@reviewer Check this"}}"#,
            r#"{"type":"user","subtype":"agent_mention","systemPayload":{"displayText":"Later mention"}}"#,
        ]
        .join("\n");
        fs::write(dir.join(name), &head).unwrap();
        assert_eq!(scan().prompt_text.as_deref(), Some("@reviewer Check this"));

        let padding = "x".repeat(130 * 1024);
        let snapshot = format!(r#"{{"type":"system","padding":"{padding}"}}"#);
        let prompt = r#"{"type":"user","systemPayload":{"displayText":"Ordinary question"}}"#;
        fs::write(dir.join(name), format!("{head}\n{snapshot}\n{prompt}\n")).unwrap();
        assert_eq!(scan().prompt_text.as_deref(), Some("Ordinary question"));
    }

    #[test]
    fn human_mention_does_not_override_saved_regular_prompt() {
        let dir = TestDir::new("saved-prompt");
        let name = "11111111-1111-4111-8111-111111111111.jsonl";
        let sidecar_name = "11111111-1111-4111-8111-111111111111.title.json";
        let mention = r#"{"sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"user","subtype":"agent_mention","systemPayload":{"displayText":"@reviewer Check this"}}"#;
        let reply = r#"{"type":"user","subtype":"agent_message"}"#;
        let prompt = r#"{"type":"user","systemPayload":{"displayText":"Ordinary question"}}"#;
        let replies = format!("{reply}\n").repeat(9);
        fs::write(dir.join(name), format!("{mention}\n{replies}{prompt}\n")).unwrap();
        fs::write(
            dir.join(sidecar_name),
            r#"{"version":1,"displayName":"Ordinary question","source":"prompt"}"#,
        )
        .unwrap();

        let entry = scan_one_catalog_entry(
            &dir.0,
            name.into(),
            1.0,
            &HashSet::from([sidecar_name.into()]),
            &HashSet::new(),
            &HashMap::new(),
            &mut Vec::new(),
        );
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.prompt_text, None);
        assert_eq!(
            entry.sidecar_display_name.as_deref(),
            Some("Ordinary question")
        );
        assert_eq!(entry.sidecar_source.as_deref(), Some("prompt"));
    }

    #[test]
    fn annotated_prompt_keeps_raw_text_and_annotation_json() {
        let long = "🚀".repeat(250);
        let annotations = r#"[{"type":"reference","start":0,"end":2,"text":"🚀","reference":{"id":"launch"}}, null]"#;
        let line = format!(
            r#"{{"type":"user","systemPayload":{{"displayText":"{long}","inputAnnotations":{annotations}}}}}"#,
        );
        let records = vec![parse_record_line(line.as_bytes()).unwrap()];
        let (text, raw_annotations) = extract_first_prompt(&records).unwrap();
        assert_eq!(text, Some(long));
        assert_eq!(raw_annotations, Some(annotations.as_bytes().to_vec()));
    }

    #[test]
    fn empty_annotations_keep_the_existing_cap() {
        let long = "🚀".repeat(250);
        let line = format!(
            r#"{{"type":"user","systemPayload":{{"displayText":"{long}","inputAnnotations":[ ]}}}}"#,
        );
        let records = vec![parse_record_line(line.as_bytes()).unwrap()];
        let (text, raw_annotations) = extract_first_prompt(&records).unwrap();
        assert_eq!(text.unwrap().chars().count(), PROMPT_CODE_POINT_CAP);
        assert_eq!(raw_annotations, None);
    }

    #[test]
    fn catalog_success_carries_annotations_and_recency() {
        let dir = TestDir::new("annotated-entry");
        let session_id = "11111111-1111-4111-8111-111111111111";
        let name = format!("{session_id}.jsonl");
        let annotations = r#"[{"type":"reference","start":0,"end":4,"text":"raw prompt","reference":{"id":"raw"}}]"#;
        let line = format!(
            r#"{{"sessionId":"{session_id}","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"user","systemPayload":{{"displayText":"raw prompt","inputAnnotations":{annotations}}}}}"#,
        );
        fs::write(dir.join(&name), line).unwrap();
        let recency_at = "0001-02-03T04:05:06.007Z";
        fs::write(
            dir.join(format!("{session_id}.recency.json")),
            format!(r#"{{"version":1,"recencyAt":"{recency_at}","turnId":"turn-1"}}"#),
        )
        .unwrap();
        let titles = HashSet::new();
        let recencies = HashSet::from([format!("{session_id}.recency.json")]);
        let masks = HashMap::new();
        let entry = scan_one_catalog_entry(
            &dir.0,
            name,
            1.0,
            &titles,
            &recencies,
            &masks,
            &mut Vec::new(),
        );
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.prompt_text.as_deref(), Some("raw prompt"));
        assert_eq!(
            entry.prompt_input_annotations,
            Some(annotations.as_bytes().to_vec()),
        );
        assert_eq!(entry.recency_at.as_deref(), Some(recency_at));
    }

    #[test]
    fn recency_timestamp_matches_the_canonical_js_range() {
        for valid in [
            "0000-02-29T00:00:00.000Z",
            "1969-12-31T23:59:59.999Z",
            "2000-02-29T23:59:59.999Z",
            "9999-12-31T23:59:59.999Z",
        ] {
            assert!(is_recency_timestamp(valid), "{valid}");
        }
        for invalid in [
            "1900-02-29T00:00:00.000Z",
            "2026-02-29T00:00:00.000Z",
            "2026-00-01T00:00:00.000Z",
            "2026-13-01T00:00:00.000Z",
            "2026-01-00T00:00:00.000Z",
            "2026-01-32T00:00:00.000Z",
            "2026-01-01T24:00:00.000Z",
            "2026-01-01T00:60:00.000Z",
            "2026-01-01T00:00:60.000Z",
            "2026-01-01T00:00:00.000+00:00",
            "２０２６-01-01T00:00:00.000Z",
        ] {
            assert!(!is_recency_timestamp(invalid), "{invalid}");
        }
    }

    #[test]
    fn recency_reader_rejects_invalid_and_oversized_sidecars() {
        let dir = TestDir::new("invalid-recency");
        let path = dir.join("session.recency.json");
        for contents in [
            "not-json".to_string(),
            r#"{"version":2,"recencyAt":"2026-01-01T00:00:00.000Z"}"#.to_string(),
            r#"{"version":1,"recencyAt":"2026-02-30T00:00:00.000Z"}"#.to_string(),
            r#"{"version":1,"recencyAt":"2026-01-01T00:00:00.000Z","turnId":1}"#.to_string(),
            format!(
                r#"{{"version":1,"recencyAt":"2026-01-01T00:00:00.000Z"}}{}"#,
                " ".repeat(MAX_RECENCY_BYTES),
            ),
        ] {
            fs::write(&path, contents).unwrap();
            assert_eq!(read_recency_sidecar(&path), None);
        }
    }

    #[test]
    fn whitespace_only_annotated_prompt_falls_back() {
        let annotations = r#"[{"type":"reference","start":0,"end":3,"text":"   ","reference":{"id":"   "}}]"#;
        for ws in ["   ", "\u{00A0}\u{FEFF}"] {
            let line = format!(
                r#"{{"type":"user","systemPayload":{{"displayText":"{ws}","inputAnnotations":{annotations}}}}}"#,
            );
            let records = vec![parse_record_line(line.as_bytes()).unwrap()];
            assert!(extract_first_prompt(&records).is_err(), "{ws:?}");
        }
    }

    #[test]
    fn annotated_prompt_budget_falls_back_only_past_the_boundary() {
        let annotations =
            r#"[{"type":"reference","start":0,"end":1,"text":"a","reference":{"id":"a"}}]"#;
        let at_budget = "a".repeat(MAX_ANNOTATED_PROMPT_BYTES - annotations.len());
        let line = |text: &str| {
            format!(
                r#"{{"type":"user","systemPayload":{{"displayText":"{text}","inputAnnotations":{annotations}}}}}"#,
            )
        };
        let records = vec![parse_record_line(line(&at_budget).as_bytes()).unwrap()];
        let (text, raw_annotations) = extract_first_prompt(&records).unwrap();
        assert_eq!(text.as_deref(), Some(at_budget.as_str()));
        assert_eq!(raw_annotations, Some(annotations.as_bytes().to_vec()));
        let over_budget = format!("{at_budget}a");
        let records = vec![parse_record_line(line(&over_budget).as_bytes()).unwrap()];
        assert!(extract_first_prompt(&records).is_err());
    }

    #[test]
    fn annotated_prompt_budget_charges_json_escape_expansion() {
        let dense = "\\u0001".repeat(MAX_ANNOTATED_PROMPT_BYTES / 6);
        let line = format!(
            r#"{{"type":"user","systemPayload":{{"displayText":"{dense}","inputAnnotations":[null]}}}}"#,
        );
        assert!(MAX_ANNOTATED_PROMPT_BYTES / 6 + 6 <= MAX_ANNOTATED_PROMPT_BYTES);
        assert!(6 * (MAX_ANNOTATED_PROMPT_BYTES / 6) + 6 > MAX_ANNOTATED_PROMPT_BYTES);
        let records = vec![parse_record_line(line.as_bytes()).unwrap()];
        assert!(extract_first_prompt(&records).is_err());
    }

    #[test]
    fn annotated_carriage_budget_is_shared_across_reservations() {
        let mut budget = CarriageBudget::default();
        assert!(budget.reserve(MAX_TOTAL_ANNOTATED_BYTES / 2));
        assert!(budget.reserve(MAX_TOTAL_ANNOTATED_BYTES / 2));
        assert!(!budget.reserve(1));
    }

    #[test]
    fn catalog_waves_keep_workers_busy_and_bound_staged_payload() {
        assert_eq!(catalog_wave_size(0, 16), 1);
        for total in [5, 16, 32, 100, 256] {
            assert_eq!(catalog_wave_size(total, 16), total.min(16));
        }
        assert_eq!(catalog_wave_size(1024, 16), 64);
        assert_eq!(catalog_wave_size(100_000, 1), 256);
    }

    #[test]
    fn carriage_budget_is_deterministic_across_workers_and_runs() {
        let dir = TestDir::new("carriage-workers");
        let entry_bytes = 6 * 1000 + b"[null]".len();
        let mut candidates = Vec::new();
        for idx in 0..4 {
            let session_id = format!("{idx:08}-cccc-4ccc-8ccc-cccccccccccc");
            let name = format!("{session_id}.jsonl");
            let line = format!(
                r#"{{"sessionId":"{session_id}","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"user","systemPayload":{{"displayText":"{}","inputAnnotations":[null]}}}}"#,
                "\\u0001".repeat(1000)
            );
            fs::write(dir.join(&name), line).unwrap();
            candidates.push((name, idx as f64));
        }
        let expected: Vec<String> = candidates
            .iter()
            .take(3)
            .map(|(name, _)| name.clone())
            .collect();
        let titles = HashSet::new();
        let recencies = HashSet::new();
        let masks = HashMap::new();
        for threads in [1, 2, 4, 4, 2, 1] {
            let entries = scan_catalog_ordered(
                &dir.0,
                candidates.clone(),
                threads,
                &titles,
                &recencies,
                &masks,
                &mut CarriageBudget::with_limit(entry_bytes * 3),
            );
            let names: Vec<String> = entries
                .iter()
                .filter(|entry| entry.status == "ok")
                .map(|entry| entry.name.clone())
                .collect();
            assert_eq!(names, expected);
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| entry.status == "fallback")
                    .count(),
                1
            );
        }
        let entries = scan_catalog_ordered(
            &dir.0,
            candidates,
            2,
            &titles,
            &recencies,
            &masks,
            &mut CarriageBudget::default(),
        );
        assert_eq!(entries.iter().filter(|e| e.status == "ok").count(), 4);
    }

    #[test]
    fn exhausted_carriage_budget_falls_back_only_that_entry() {
        let dir = TestDir::new("carriage-budget");
        let session_id = "11111111-1111-4111-8111-111111111112";
        let name = format!("{session_id}.jsonl");
        let line = format!(
            r#"{{"sessionId":"{session_id}","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"user","systemPayload":{{"displayText":"raw prompt","inputAnnotations":[null]}}}}"#,
        );
        fs::write(dir.join(&name), line).unwrap();
        let titles = HashSet::new();
        let recencies = HashSet::new();
        let masks = HashMap::new();
        let mut fresh = CarriageBudget::default();
        let mut entry = scan_one_catalog_entry(
            &dir.0,
            name.clone(),
            1.0,
            &titles,
            &recencies,
            &masks,
            &mut Vec::new(),
        );
        charge_carriage_budget(&mut entry, &mut fresh);
        assert_eq!(entry.status, "ok");
        let mut exhausted = CarriageBudget::default();
        assert!(exhausted.reserve(MAX_TOTAL_ANNOTATED_BYTES));
        let mut entry = scan_one_catalog_entry(
            &dir.0,
            name,
            1.0,
            &titles,
            &recencies,
            &masks,
            &mut Vec::new(),
        );
        charge_carriage_budget(&mut entry, &mut exhausted);
        assert_eq!(entry.status, "fallback");

        // Both unannotated shapes must stay native once the budget is spent.
        for (id_suffix, text, annotations) in [
            ("113", "plain prompt", ""),
            ("114", "empty annotations", r#","inputAnnotations":[]"#),
        ] {
            let plain_id = format!("11111111-1111-4111-8111-111111111{id_suffix}");
            let plain_name = format!("{plain_id}.jsonl");
            let plain_line = format!(
                r#"{{"sessionId":"{plain_id}","cwd":"/work","timestamp":"2026-12-11T00:00:00.000Z","type":"user","systemPayload":{{"displayText":"{text}"{annotations}}}}}"#,
            );
            fs::write(dir.join(&plain_name), plain_line).unwrap();
            let mut plain = scan_one_catalog_entry(
                &dir.0,
                plain_name,
                1.0,
                &titles,
                &recencies,
                &masks,
                &mut Vec::new(),
            );
            assert!(plain.prompt_input_annotations.is_none());
            charge_carriage_budget(&mut plain, &mut exhausted);
            assert_eq!(plain.status, "ok");
            assert_eq!(plain.prompt_text.as_deref(), Some(text));
        }
    }

    #[test]
    fn invalid_utf8_in_input_annotations_falls_back() {
        let mut line = Vec::new();
        line.extend_from_slice(
            br#"{"type":"user","systemPayload":{"displayText":"hi","inputAnnotations":[{"label":""#,
        );
        line.extend_from_slice(&[0xff, 0xfe]);
        line.extend_from_slice(br#""}]}}"#);
        assert!(parse_record_line(&line).is_err());
    }

    #[test]
    fn recency_reader_matches_js_json_version_nesting_and_surrogates() {
        let dir = TestDir::new("recency-json-parity");
        let path = dir.join("session.recency.json");
        let ts = "2026-01-01T00:00:00.000Z";
        let deep = format!(
            r#"{{"version":1,"recencyAt":"{ts}","x":{}{}}}"#,
            "[".repeat(300),
            "]".repeat(300),
        );
        for valid in [
            format!(r#"{{"version":1.0,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1e0,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1.00E+0,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":0.1e1,"recencyAt":"{ts}"}}"#),
            deep,
            format!(r#"{{"version":1,"recencyAt":"{ts}","turnId":"\uD800"}}"#),
            format!(r#"{{"\uD800":1,"version":1,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1,"recencyAt":"\uD800","recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":2,"version":1,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","turnId":1,"turnId":"turn"}}"#),
        ] {
            fs::write(&path, &valid).unwrap();
            assert_eq!(read_recency_sidecar(&path).as_deref(), Some(ts), "{valid}");
        }
        for invalid in [
            format!(r#"{{"version":"1","recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":[1],"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","x":[1,]}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","x":{{"a":1,}}}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","x":[1}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","recencyAt":"\uD800"}}"#),
            format!(r#"{{"version":1,"version":2,"recencyAt":"{ts}"}}"#),
            format!(r#"{{"version":1,"recencyAt":"{ts}","turnId":"turn","turnId":1}}"#),
        ] {
            fs::write(&path, &invalid).unwrap();
            assert_eq!(read_recency_sidecar(&path), None, "{invalid}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn recency_reader_rejects_symlinks() {
        let dir = TestDir::new("symlink-recency");
        let target = dir.join("target.json");
        let link = dir.join("session.recency.json");
        fs::write(
            target,
            r#"{"version":1,"recencyAt":"2026-01-01T00:00:00.000Z"}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(dir.join("target.json"), link).unwrap();
        assert_eq!(
            read_recency_sidecar(&dir.join("session.recency.json")),
            None,
        );
    }

    #[test]
    fn sidecar_mask_maps_all_five_bits_snapshots_and_case_folding() {
        let dir = TestDir::new("sidecar-mask");
        let write_session = |file_stem: &str, declared_id: &str| {
            let line = format!(
                r#"{{"sessionId":"{declared_id}","cwd":"/work","timestamp":"2026-12-12T00:00:00.000Z","type":"user","message":{{"role":"user","parts":[{{"text":"hi"}}]}}}}"#
            );
            fs::write(dir.join(format!("{file_stem}.jsonl")), line + "\n").unwrap();
        };

        let s_none = "11111111-1111-4111-8111-111111111100";
        let s_pr = "11111111-1111-4111-8111-111111111101";
        let s_wt = "11111111-1111-4111-8111-111111111102";
        let s_wt_snap_plain = "11111111-1111-4111-8111-111111111103";
        let s_wt_snap_ts = "11111111-1111-4111-8111-111111111104";
        let s_art = "11111111-1111-4111-8111-111111111105";
        let s_goal = "11111111-1111-4111-8111-111111111106";
        let s_ledger = "11111111-1111-4111-8111-111111111107";
        let s_all = "11111111-1111-4111-8111-111111111108";
        let s_case = "11111111-1111-4111-8111-11111111110a";
        let s_unsafe_file = "11111111-1111-4111-8111-111111111109";

        for sid in [
            s_none,
            s_pr,
            s_wt,
            s_wt_snap_plain,
            s_wt_snap_ts,
            s_art,
            s_goal,
            s_ledger,
            s_all,
            s_case,
        ] {
            write_session(sid, sid);
        }
        write_session(s_unsafe_file, "../escape");

        // Unrelated sidecars should not set any of the 5 bits on s_none
        fs::write(dir.join(format!("{s_none}.title.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_none}.recency.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_none}.prompt-time.json")), "{}").unwrap();

        fs::write(dir.join(format!("{s_pr}.pr.json")), "[]").unwrap();
        fs::write(dir.join(format!("{s_wt}.worktree.json")), "{}").unwrap();
        fs::write(
            dir.join(format!("{s_wt_snap_plain}.worktree-snapshot.json")),
            "{}",
        )
        .unwrap();
        fs::write(
            dir.join(format!("{s_wt_snap_ts}.1700000000000.42.worktree-snapshot.tar.gz")),
            "",
        )
        .unwrap();
        fs::write(dir.join(format!("{s_art}.artifacts.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_goal}.goal.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_ledger}.ledger.jsonl")), "{}\n").unwrap();

        // All 5 classes
        fs::write(dir.join(format!("{s_all}.pr.json")), "[]").unwrap();
        fs::write(dir.join(format!("{s_all}.worktree.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_all}.artifacts.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_all}.goal.json")), "{}").unwrap();
        fs::write(dir.join(format!("{s_all}.ledger.jsonl")), "{}\n").unwrap();

        // Case-folded match: uppercase sidecar matches lowercase sessionId
        fs::write(
            dir.join(format!("{}.pr.json", s_case.to_ascii_uppercase())),
            "[]",
        )
        .unwrap();

        let mut buf = Vec::new();
        scan_catalog_to_writer(dir.0.to_str().unwrap(), 2, 100, None, false, &mut buf).unwrap();
        let json = String::from_utf8(buf).unwrap();

        let assert_mask = |file_stem: &str, expected: Option<u8>| {
            let needle = format!("\"name\":\"{file_stem}.jsonl\"");
            let start = json.find(&needle).unwrap_or_else(|| panic!("missing {file_stem}"));
            let rest = &json[start..];
            let end = rest.find("},{").unwrap_or(rest.len());
            let entry_slice = &rest[..end];
            match expected {
                Some(mask) => assert!(
                    entry_slice.contains(&format!("\"sidecarMask\":{mask}")),
                    "expected sidecarMask={mask} for {file_stem}, got {entry_slice}"
                ),
                None => assert!(
                    !entry_slice.contains("\"sidecarMask\""),
                    "expected omitted sidecarMask for {file_stem}, got {entry_slice}"
                ),
            }
        };

        assert_mask(s_none, Some(0));
        assert_mask(s_pr, Some(SIDECAR_BIT_PR));
        assert_mask(s_wt, Some(SIDECAR_BIT_WORKTREE));
        assert_mask(s_wt_snap_plain, Some(SIDECAR_BIT_WORKTREE));
        assert_mask(s_wt_snap_ts, Some(SIDECAR_BIT_WORKTREE));
        assert_mask(s_art, Some(SIDECAR_BIT_ARTIFACTS));
        assert_mask(s_goal, Some(SIDECAR_BIT_GOAL));
        assert_mask(s_ledger, Some(SIDECAR_BIT_LEDGER));
        assert_mask(s_all, Some(31));
        assert_mask(s_case, Some(SIDECAR_BIT_PR));
        assert_mask(s_unsafe_file, None);

        // Dotted sessionId with timestamped snapshot archive
        let mut dotted_masks = HashMap::new();
        assert!(record_sidecar_filename(
            "my.dotted.session.1700000000000.42.worktree-snapshot.tar.gz",
            &mut dotted_masks,
        ));
        assert_eq!(
            dotted_masks.get("my.dotted.session").copied(),
            Some(SIDECAR_BIT_WORKTREE)
        );
    }
}
