// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::{
    find_line_break, find_quote_or_backslash, is_js_whitespace, trim_js_line_bytes,
    write_json_str, JsonParser,
};
use crate::platform::{
    file_dev_ino, is_session_file_name, open_regular_nofollow, system_time_to_ms, SafeOpen,
};

// ---------- Subcommand: search-sessions ----------

const SEARCH_READ_BUF_SIZE: usize = 256 * 1024;
const MAX_SEARCH_LINE_BYTES: usize = 64 * 1024 * 1024;
const USER_PROMPT_SUBMIT_CONTEXT_OPEN: &str = "<qwen:user-prompt-submit-context>";
const USER_PROMPT_SUBMIT_CONTEXT_CLOSE: &str = "</qwen:user-prompt-submit-context>";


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

pub(crate) fn cmd_search_sessions(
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

