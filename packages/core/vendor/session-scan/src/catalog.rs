// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;
use std::fs;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::thread;

use crate::json::{trim_ascii, write_json_str, write_opt_json_str, JsonParser};
use crate::platform::{
    file_stamp, is_session_file_name, open_regular_nofollow, read_exact_at, system_time_to_ms,
    SafeOpen,
};

const LITE_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_CATALOG_HEAD_BYTES: usize = 1024 * 1024;

const MAX_PROMPT_SCAN_LINES: usize = 10;
pub(crate) const DEFAULT_MAX_FILES: usize = 10_000;
const PROMPT_CODE_POINT_CAP: usize = 201;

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

pub(crate) fn cmd_scan_catalog(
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

pub(crate) fn cmd_scan_project_ids(dir: &str, threads: usize, max_files: usize) -> io::Result<()> {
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

