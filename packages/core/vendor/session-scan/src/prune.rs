// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs::File;
#[cfg(not(unix))]
use std::io::Read;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::atomic::AtomicUsize;
#[cfg(unix)]
use std::sync::{Arc, Mutex};

use crate::json::{
    p_emit_kv, p_parse_object_members, p_skip_val_strict, p_skip_ws,
};
use crate::platform::{open_regular_nofollow, read_chunk_exact_or_eof, SafeOpen};
#[cfg(unix)]
use crate::platform::{find_next_newline_at, pread_at_unix};
use crate::sha256::{
    compute_chunk_root, encode_chunk_hashes_hex, hex_encode, is_valid_prefix_chunk_size,
    ChunkHashAccumulator, Sha256,
};
#[cfg(unix)]
use crate::thread_pool::parallel_workers;

pub(crate) const PRUNE_READ_BUF_SIZE: usize = 64 * 1024;
const PRUNE_CHUNK_FLUSH_BYTES: usize = 128 * 1024;

pub(crate) const DEFAULT_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;

pub(crate) const EXIT_CODE_LINE_TOO_LARGE: i32 = 3;

// ---------- Multi-threaded JSONL transcript pruner (`prune-transcript`) ----------
//
// Strictly validates JSON syntax of skipped subtrees so malformed records inside
// pruned fields are never hidden from TypeScript's `SessionExecutionEngineAccumulator`.
// Any malformed line, multi-JSON line, duplicate/escaped key, or unrecognized
// structure is emitted verbatim.

#[derive(Debug)]
pub(crate) enum PruneError {
    Io(io::Error),
    LineTooLarge(usize),
}

impl From<io::Error> for PruneError {
    fn from(e: io::Error) -> Self {
        PruneError::Io(e)
    }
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
pub(crate) fn p_long_json_str_clearly_non_blank(val: &[u8]) -> bool {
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

fn p_prune_part(
    part: &[u8],
    record_type: &[u8],
    compact_turn: bool,
    out: &mut Vec<u8>,
) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(part, &mut members)?;
    let start_out = out.len();
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if compact_turn
            && !((record_type == b"assistant" && matches!(k, b"text" | b"thought"))
                || (record_type == b"user" && matches!(k, b"text" | b"inlineData")))
        {
            continue;
        }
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

fn p_prune_message(
    msg: &[u8],
    record_type: &[u8],
    compact_turn: bool,
    out: &mut Vec<u8>,
) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(msg, &mut members)?;
    let start_out = out.len();
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if compact_turn && k != b"parts" {
            continue;
        }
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
                        if p_prune_part(part, record_type, compact_turn, out).is_none() {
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
                    if p_prune_message(v, typ, false, out).is_some() {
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

fn p_prune_selected_members(
    obj: &[u8],
    allowed: &[&[u8]],
    out: &mut Vec<u8>,
) -> Option<()> {
    let mut members = Vec::new();
    p_parse_object_members(obj, &mut members)?;
    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        if allowed.contains(&k) {
            p_emit_kv(out, &mut first, k, v);
        }
    }
    out.push(b'}');
    Some(())
}

pub(crate) fn prune_compact_turn_line(line: &[u8], out: &mut Vec<u8>) -> bool {
    let mut members = Vec::new();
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

    out.push(b'{');
    let mut first = true;
    for &(k, v) in &members {
        match k {
            b"uuid"
            | b"parentUuid"
            | b"sessionId"
            | b"type"
            | b"subtype"
            | b"timestamp"
            | b"daemonPromptId"
            | b"promptId"
            | b"forkedFrom"
            | b"deletedTelemetryPromptIds"
            | b"deletedTelemetryAgentLaunchIds" => p_emit_kv(out, &mut first, k, v),
            b"message" if matches!(typ, b"user" | b"assistant") => {
                if v.first() == Some(&b'{') {
                    let save = out.len();
                    if !first {
                        out.push(b',');
                    }
                    out.extend_from_slice(b"\"message\":");
                    if p_prune_message(v, typ, true, out).is_some() {
                        first = false;
                    } else {
                        out.truncate(save);
                        return false;
                    }
                } else {
                    p_emit_kv(out, &mut first, k, v);
                }
            }
            b"systemPayload" => match (typ, subtype) {
                (_, b"turn_result") => p_emit_kv(out, &mut first, k, v),
                (b"system", b"ui_telemetry") => {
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
                (b"system", b"file_history_snapshot") => {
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
                (b"system", b"session_source") => {
                    if v.first() == Some(&b'{') {
                        let save = out.len();
                        if !first {
                            out.push(b',');
                        }
                        out.extend_from_slice(b"\"systemPayload\":");
                        if p_prune_selected_members(v, &[b"sourceType"], out).is_some() {
                            first = false;
                        } else {
                            out.truncate(save);
                            return false;
                        }
                    }
                }
                (b"user", _) => {
                    if v.first() == Some(&b'{') {
                        let save = out.len();
                        if !first {
                            out.push(b',');
                        }
                        out.extend_from_slice(b"\"systemPayload\":");
                        if p_prune_selected_members(
                            v,
                            &[b"displayText", b"hookContext", b"attachmentReferences"],
                            out,
                        )
                        .is_some()
                        {
                            first = false;
                        } else {
                            out.truncate(save);
                            return false;
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    out.push(b'}');
    true
}

fn take_pruned_output(out: &mut Vec<u8>, batch_open: &mut bool) -> Vec<u8> {
    if *batch_open {
        out.extend_from_slice(b"]\n");
        *batch_open = false;
    }
    std::mem::replace(out, Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES))
}

fn emit_pruned_physical_line(
    raw_before_lf: &[u8],
    line_offset: u64,
    max_line_bytes: usize,
    out: &mut Vec<u8>,
    compact_turn: bool,
    batch_open: &mut bool,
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
    if compact_turn {
        if *batch_open {
            out.push(b',');
        } else {
            out.extend_from_slice(b"0\t0\t[");
            *batch_open = true;
        }
        let _ = write!(out, "[{},{},", line_offset, line_no_cr.len());
        let before = out.len();
        if !prune_compact_turn_line(trimmed, out) {
            out.truncate(before);
            out.extend_from_slice(b"null");
        }
        out.push(b']');
    } else {
        let _ = write!(out, "{}\t{}\t", line_offset, line_no_cr.len());
        let before = out.len();
        if !prune_transcript_line(trimmed, out) {
            out.truncate(before);
            out.extend_from_slice(trimmed);
        }
        out.push(b'\n');
    }
    Ok(())
}


#[cfg(unix)]
fn prune_partition_unix_with_sink<F>(
    file: &File,
    scan_start: u64,
    p_start: u64,
    p_end: u64,
    max_line_bytes: usize,
    compact_turn: bool,
    cancel: &AtomicBool,
    mut sink: F,
) -> Result<(), PruneError>
where
    F: FnMut(Vec<u8>) -> Result<bool, PruneError>,
{
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    let mut batch_open = false;
    let mut buf = vec![0u8; PRUNE_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset = p_start;
    let mut pos = p_start;
    let mut bytes_read: u64 = 0;

    while pos < p_end {
        if cancel.load(Ordering::Relaxed) {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "prune-transcript cancelled",
            )));
        }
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
                        compact_turn,
                        &mut batch_open,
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
                        compact_turn,
                        &mut batch_open,
                    )?;
                    pending.clear();
                }
                if out.len() >= PRUNE_CHUNK_FLUSH_BYTES {
                    let flushed = take_pruned_output(&mut out, &mut batch_open);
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
        emit_pruned_physical_line(
            &pending,
            pending_offset,
            max_line_bytes,
            &mut out,
            compact_turn,
            &mut batch_open,
        )?;
    }
    if !out.is_empty() {
        let finished = take_pruned_output(&mut out, &mut batch_open);
        let _ = sink(finished)?;
    }
    Ok(())
}


fn write_prune_header<W: Write>(
    out: &mut W,
    bytes_read: u64,
    ends_with_newline: bool,
    compact_turn: bool,
) -> io::Result<()> {
    if compact_turn {
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{},\"projection\":\"compact-turn-v1\"}}",
            bytes_read, ends_with_newline
        )
    } else {
        writeln!(
            out,
            "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{}}}",
            bytes_read, ends_with_newline
        )
    }
}

pub(crate) fn write_prune_hash_trailer<W: Write>(
    out: &mut W,
    linear: Option<&Sha256>,
    chunk_size: u64,
    delta_full_chunks: &[[u8; 32]],
    tail_hasher: &Sha256,
    include_chunk_root: bool,
    total_prefix_size: u64,
    snapshot_stable: bool,
) -> io::Result<()> {
    let linear_fields = match linear {
        Some(hasher) => format!(
            "\"sha256\":\"{}\",\"linearMidstate\":\"{}\",",
            hex_encode(&hasher.clone().finalize()),
            hasher.export_midstate()
        ),
        None => "\"linearOmitted\":true,".to_string(),
    };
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
            "#hash\t{{\"version\":1,{}\"chunkSize\":{},\"deltaFullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"chunkRoot\":\"{}\",\"snapshotStable\":{}}}",
            linear_fields, chunk_size, delta_hex, tail_mid, root_hex, snapshot_stable
        )
    } else {
        writeln!(
            out,
            "#hash\t{{\"version\":1,{}\"chunkSize\":{},\"deltaFullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"snapshotStable\":{}}}",
            linear_fields, chunk_size, delta_hex, tail_mid, snapshot_stable
        )
    }
}

fn prune_sequential_streaming<W: Write>(
    file: &mut File,
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    compact_turn: bool,
    out_writer: &mut W,
    mut hash_ctx: Option<(Option<&mut Sha256>, &mut ChunkHashAccumulator)>,
    cancel: &AtomicBool,
) -> Result<(), PruneError> {
    file.seek(SeekFrom::Start(start_offset))?;
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    let mut batch_open = false;
    let mut buf = vec![0u8; PRUNE_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset = start_offset;
    let mut pos = start_offset;
    let mut bytes_read: u64 = 0;

    while pos < end_offset {
        if cancel.load(Ordering::Relaxed) {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "prune-transcript cancelled",
            )));
        }
        let to_read = (end_offset - pos).min(buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        bytes_read += n as u64;
        let chunk = &buf[..n];
        if let Some((ref mut linear, ref mut chunks)) = hash_ctx {
            if let Some(hasher) = linear {
                hasher.update(chunk);
            }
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
                        compact_turn,
                        &mut batch_open,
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
                        compact_turn,
                        &mut batch_open,
                    )?;
                    pending.clear();
                }
                if out.len() >= PRUNE_CHUNK_FLUSH_BYTES {
                    let flushed = take_pruned_output(&mut out, &mut batch_open);
                    out_writer.write_all(&flushed)?;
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
        emit_pruned_physical_line(
            &pending,
            pending_offset,
            max_line_bytes,
            &mut out,
            compact_turn,
            &mut batch_open,
        )?;
    }
    if !out.is_empty() {
        let finished = take_pruned_output(&mut out, &mut batch_open);
        out_writer.write_all(&finished)?;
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
    compact_turn: bool,
) -> Result<PruneHashOutput, PruneError> {
    let mut out = Vec::with_capacity(PRUNE_CHUNK_FLUSH_BYTES);
    let mut batch_open = false;
    if let Some((offset, line)) = task.carry_line {
        emit_pruned_physical_line(
            &line,
            offset,
            max_line_bytes,
            &mut out,
            compact_turn,
            &mut batch_open,
        )?;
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
                    compact_turn,
                    &mut batch_open,
                )?;
                cursor = nl + 1;
            } else {
                break;
            }
        }
    }
    if let Some((offset, line)) = task.final_tail {
        emit_pruned_physical_line(
            &line,
            offset,
            max_line_bytes,
            &mut out,
            compact_turn,
            &mut batch_open,
        )?;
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
        pruned: take_pruned_output(&mut out, &mut batch_open),
        full_chunk,
        tail_midstate,
    })
}

#[cfg(unix)]
pub(crate) fn split_block_lines_on_64k_grid(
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
    compact_turn: bool,
    worker_count: usize,
    chunk_size: u64,
    initial_linear: Option<Sha256>,
    initial_tail: Sha256,
    out: &mut W,
    cancel: &AtomicBool,
) -> Result<(Option<Sha256>, Vec<[u8; 32]>, Sha256), PruneError> {
    let max_wave_blocks = worker_count
        .clamp(2, 8)
        .min(((8 * 1024 * 1024u64) / chunk_size).max(1) as usize)
        .max(1);
    let compute_linear = initial_linear.is_some();
    let linear_mu: Mutex<Option<Sha256>> = Mutex::new(initial_linear);
    let mut delta_full_chunks: Vec<[u8; 32]> = Vec::new();
    let mut final_tail_hasher = Sha256::new();

    let mut pos = start_offset;
    let mut carry: Vec<u8> = Vec::new();
    let mut carry_offset = start_offset;
    let mut carry_active = false;
    let align_to_file_chunks = initial_tail.total_len > 0 || start_offset % chunk_size == 0;
    let mut first_tail_opt = Some(initial_tail);

    while pos < actual_end {
        if cancel.load(Ordering::Relaxed) {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "prune-transcript cancelled",
            )));
        }
        let mut wave_tasks: Vec<Mutex<Option<PruneHashTask>>> =
            Vec::with_capacity(max_wave_blocks);
        let mut wave_raws: Vec<Arc<Vec<u8>>> = if compute_linear {
            Vec::with_capacity(max_wave_blocks)
        } else {
            Vec::new()
        };
        let mut wave_read_err: Option<PruneError> = None;

        while pos < actual_end && wave_tasks.len() < max_wave_blocks {
            let offset_in_chunk = if align_to_file_chunks {
                pos % chunk_size
            } else {
                (pos - start_offset) % chunk_size
            };
            let until_chunk_end = chunk_size - offset_in_chunk;
            let to_read = (actual_end - pos).min(until_chunk_end) as usize;
            let mut buf = vec![0u8; to_read];
            let n = match pread_at_unix(file, pos, &mut buf) {
                Ok(n) => n,
                Err(e) => {
                    wave_read_err = Some(PruneError::Io(e));
                    break;
                }
            };
            if n != to_read {
                wave_read_err = Some(PruneError::Io(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during scan",
                )));
                break;
            }
            let is_last_block = pos + n as u64 == actual_end;
            let (carry_line, inner_start, inner_end, final_tail) = match split_block_lines_on_64k_grid(
                &buf,
                start_offset,
                pos,
                is_last_block,
                max_line_bytes,
                &mut carry,
                &mut carry_offset,
                &mut carry_active,
            ) {
                Ok(v) => v,
                Err(err) => {
                    wave_read_err = Some(err);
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
            if compute_linear {
                wave_raws.push(Arc::clone(&raw_arc));
            }
            wave_tasks.push(Mutex::new(Some(PruneHashTask {
                raw: raw_arc,
                carry_line,
                inner_start,
                inner_end,
                block_file_offset: pos,
                final_tail,
                chunk_role,
            })));
            pos += n as u64;
        }

        let task_count = wave_tasks.len();
        if task_count > 0 {
            let results: Vec<Mutex<Option<Result<PruneHashOutput, PruneError>>>> =
                (0..task_count).map(|_| Mutex::new(None)).collect();
            let extra_linear = usize::from(compute_linear);
            let total_jobs = task_count + extra_linear;
            let next_job = AtomicUsize::new(0);
            let wave_workers = (worker_count + extra_linear).min(total_jobs);

            parallel_workers(wave_workers, || loop {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let j = next_job.fetch_add(1, Ordering::Relaxed);
                if j >= total_jobs {
                    break;
                }
                if compute_linear && j == 0 {
                    let mut guard = linear_mu.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref mut hasher) = *guard {
                        for block in &wave_raws {
                            if cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            hasher.update(block);
                        }
                    }
                } else {
                    let idx = j - extra_linear;
                    let Some(task) = wave_tasks[idx]
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take()
                    else {
                        continue;
                    };
                    let res = execute_prune_hash_task(task, max_line_bytes, compact_turn);
                    *results[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                }
            });

            if cancel.load(Ordering::Relaxed) {
                return Err(PruneError::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "prune-transcript cancelled",
                )));
            }

            for slot in results {
                let block_out = slot
                    .into_inner()
                    .unwrap_or_else(|e| e.into_inner())
                    .ok_or_else(|| {
                        PruneError::Io(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "prune worker terminated unexpectedly",
                        ))
                    })??;
                if !block_out.pruned.is_empty() {
                    out.write_all(&block_out.pruned)?;
                }
                if let Some(digest) = block_out.full_chunk {
                    delta_full_chunks.push(digest);
                    final_tail_hasher = Sha256::new();
                } else if let Some(tail) = block_out.tail_midstate {
                    final_tail_hasher = tail;
                }
            }
        }

        if let Some(err) = wave_read_err {
            return Err(err);
        }
    }

    let linear = if compute_linear {
        Some(
            linear_mu
                .into_inner()
                .ok()
                .flatten()
                .ok_or_else(|| {
                    PruneError::Io(io::Error::new(
                        io::ErrorKind::Other,
                        "linear SHA-256 worker did not produce a digest",
                    ))
                })?,
        )
    } else {
        None
    };
    Ok((linear, delta_full_chunks, final_tail_hasher))
}

pub(crate) struct PruneTranscriptOptions<'a> {
    pub(crate) start_offset: u64,
    pub(crate) end_offset: u64,
    pub(crate) max_line_bytes: usize,
    pub(crate) threads: usize,
    pub(crate) emit_hash: bool,
    pub(crate) chunk_only: bool,
    pub(crate) compact_turn: bool,
    pub(crate) chunk_size: u64,
    pub(crate) initial_linear_midstate: Option<&'a str>,
    pub(crate) initial_tail_midstate: Option<&'a str>,
}

pub(crate) fn cmd_prune_transcript(
    file_path: &str,
    opts: PruneTranscriptOptions<'_>,
) -> Result<(), PruneError> {
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());
    let cancel = AtomicBool::new(false);
    cmd_prune_transcript_with_io(file_path, opts, &mut out, &cancel)
}

pub(crate) fn cmd_prune_transcript_with_io<W: Write>(
    file_path: &str,
    opts: PruneTranscriptOptions<'_>,
    mut out: &mut W,
    cancel: &AtomicBool,
) -> Result<(), PruneError> {
    if (opts.emit_hash || opts.initial_tail_midstate.is_some())
        && !is_valid_prefix_chunk_size(opts.chunk_size)
    {
        return Err(PruneError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid chunk size",
        )));
    }

    let initial_linear = if opts.chunk_only {
        None
    } else if let Some(spec) = opts.initial_linear_midstate {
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
        Some(parsed)
    } else {
        Some(Sha256::new())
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
        write_prune_header(&mut out, 0, false, opts.compact_turn)?;
        if opts.emit_hash {
            let stable = check_snapshot_stable(&file);
            write_prune_hash_trailer(
                &mut out,
                initial_linear.as_ref(),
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
        write_prune_header(
            &mut out,
            expected_bytes,
            ends_with_newline,
            opts.compact_turn,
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
                    opts.compact_turn,
                    worker_count,
                    opts.chunk_size,
                    initial_linear,
                    initial_tail,
                    &mut out,
                    cancel,
                )?;
                let stable = check_snapshot_stable(&file);
                write_prune_hash_trailer(
                    &mut out,
                    linear.as_ref(),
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
                    opts.compact_turn,
                    &mut out,
                    Some((linear.as_mut(), &mut chunks)),
                    cancel,
                )?;
                let stable = check_snapshot_stable(&file);
                write_prune_hash_trailer(
                    &mut out,
                    linear.as_ref(),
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

        let file_ref = &file;
        if worker_count <= 1 {
            prune_partition_unix_with_sink(
                file_ref,
                opts.start_offset,
                opts.start_offset,
                actual_end,
                opts.max_line_bytes,
                opts.compact_turn,
                cancel,
                |chunk| {
                    out.write_all(&chunk)?;
                    Ok(true)
                },
            )?;
            out.flush()?;
            return Ok(());
        }

        const WAVE_TARGET_SLICE_BYTES: u64 = 512 * 1024;
        let mut wave_start = opts.start_offset;
        while wave_start < actual_end {
            if cancel.load(Ordering::Relaxed) {
                return Err(PruneError::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "prune-transcript cancelled",
                )));
            }
            let mut bounds = Vec::with_capacity(worker_count + 1);
            bounds.push(wave_start);
            let mut cur = wave_start;
            for _ in 0..worker_count {
                if cur >= actual_end {
                    break;
                }
                let probe = (cur + WAVE_TARGET_SLICE_BYTES).min(actual_end);
                if probe >= actual_end {
                    bounds.push(actual_end);
                    cur = actual_end;
                    break;
                }
                match find_next_newline_at(file_ref, probe, actual_end)? {
                    Some(split) if split > cur && split < actual_end => {
                        bounds.push(split);
                        cur = split;
                    }
                    _ => {
                        bounds.push(actual_end);
                        cur = actual_end;
                        break;
                    }
                }
            }

            let num_parts = bounds.len() - 1;
            if num_parts == 1 {
                prune_partition_unix_with_sink(
                    file_ref,
                    opts.start_offset,
                    bounds[0],
                    bounds[1],
                    opts.max_line_bytes,
                    opts.compact_turn,
                    cancel,
                    |chunk| {
                        out.write_all(&chunk)?;
                        Ok(true)
                    },
                )?;
            } else {
                let results: Vec<Mutex<Option<Result<Vec<u8>, PruneError>>>> =
                    (0..num_parts).map(|_| Mutex::new(None)).collect();
                let next_part = AtomicUsize::new(0);

                parallel_workers(num_parts, || loop {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let p = next_part.fetch_add(1, Ordering::Relaxed);
                    if p >= num_parts {
                        break;
                    }
                    let mut collected = Vec::new();
                    let res = prune_partition_unix_with_sink(
                        file_ref,
                        opts.start_offset,
                        bounds[p],
                        bounds[p + 1],
                        opts.max_line_bytes,
                        opts.compact_turn,
                        cancel,
                        |chunk| {
                            collected.extend_from_slice(&chunk);
                            Ok(true)
                        },
                    )
                    .map(|()| collected);
                    *results[p].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                });

                if cancel.load(Ordering::Relaxed) {
                    return Err(PruneError::Io(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "prune-transcript cancelled",
                    )));
                }

                for slot in results {
                    let bytes = slot
                        .into_inner()
                        .unwrap_or_else(|e| e.into_inner())
                        .ok_or_else(|| {
                            PruneError::Io(io::Error::new(
                                io::ErrorKind::BrokenPipe,
                                "prune worker terminated unexpectedly",
                            ))
                        })??;
                    if !bytes.is_empty() {
                        out.write_all(&bytes)?;
                    }
                }
            }

            wave_start = cur;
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
        write_prune_header(
            &mut out,
            expected_bytes,
            ends_with_newline,
            opts.compact_turn,
        )?;
        if opts.emit_hash {
            let mut linear = initial_linear;
            let mut chunks = ChunkHashAccumulator::new(opts.chunk_size, initial_tail);
            prune_sequential_streaming(
                &mut file,
                opts.start_offset,
                actual_end,
                opts.max_line_bytes,
                opts.compact_turn,
                &mut out,
                Some((linear.as_mut(), &mut chunks)),
                cancel,
            )?;
            let stable = check_snapshot_stable(&file);
            write_prune_hash_trailer(
                &mut out,
                linear.as_ref(),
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
                opts.compact_turn,
                &mut out,
                None,
                cancel,
            )?;
        }
        out.flush()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd_prune_transcript_with_writer<W: Write>(
        file_path: &str,
        opts: PruneTranscriptOptions<'_>,
        out: &mut W,
    ) -> Result<(), PruneError> {
        let cancel = AtomicBool::new(false);
        cmd_prune_transcript_with_io(file_path, opts, out, &cancel)
    }

    fn json_string_field(output: &[u8], key: &str) -> Option<String> {
        let text = std::str::from_utf8(output).ok()?;
        let marker = format!("\"{key}\":\"");
        let start = text.find(&marker)? + marker.len();
        text[start..]
            .find('"')
            .map(|end| text[start..start + end].to_string())
    }

    fn compact_items(output: &[u8]) -> String {
        std::str::from_utf8(output)
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("0\t0\t["))
            .map(|batch| batch[..batch.len() - 1].to_string())
            .collect::<Vec<_>>()
            .join(",")
    }

    fn legacy_record_frames(output: &[u8]) -> String {
        std::str::from_utf8(output)
            .unwrap()
            .lines()
            .filter(|line| {
                !line.starts_with("{\"version\"") && !line.starts_with("#hash\t")
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn run_prune(
        path: &str,
        threads: usize,
        chunk_only: bool,
        compact_turn: bool,
        max_line_bytes: usize,
    ) -> Result<Vec<u8>, PruneError> {
        let mut out = Vec::new();
        cmd_prune_transcript_with_writer(
            path,
            PruneTranscriptOptions {
                start_offset: 0,
                end_offset: u64::MAX,
                max_line_bytes,
                threads,
                emit_hash: true,
                chunk_only,
                compact_turn,
                chunk_size: 128 * 1024,
                initial_linear_midstate: None,
                initial_tail_midstate: None,
            },
            &mut out,
        )?;
        Ok(out)
    }

    #[test]
    fn compact_turn_gates_and_batch_boundaries_are_exact() {
        let turn_result = br#"{"uuid":"r","parentUuid":"a","sessionId":"s","type":"system","subtype":"turn_result","systemPayload":{"promptId":"p","state":"completed","endedAt":2,"resultText":"keep-all"},"usageMetadata":{"drop":true}}"#;
        let mut out = Vec::new();
        assert!(prune_compact_turn_line(turn_result, &mut out));
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"resultText\":\"keep-all\""));
        assert!(!text.contains("usageMetadata"));
        assert!(!prune_compact_turn_line(
            br#"{"uuid":"a","uuid":"b"}"#,
            &mut Vec::new()
        ));
        assert!(!prune_compact_turn_line(
            br#"{not-json"#,
            &mut Vec::new()
        ));

        // A user record carrying a system-named subtype must still retain its
        // user displayText/hookContext/attachmentReferences payload fields.
        let user_with_sys_subtype = br#"{"uuid":"u","parentUuid":null,"sessionId":"s","type":"user","subtype":"session_source","message":null,"systemPayload":{"displayText":"visible","hookContext":"ctx","attachmentReferences":[{"type":"resource","attachmentId":"a1","mimeType":"text/plain","size":3}],"sourceType":"ignored","extra":1}}"#;
        let mut out = Vec::new();
        assert!(prune_compact_turn_line(user_with_sys_subtype, &mut out));
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"message\":null"));
        assert!(text.contains("\"displayText\":\"visible\""));
        assert!(text.contains("\"hookContext\":\"ctx\""));
        assert!(text.contains("\"attachmentReferences\":["));
        assert!(!text.contains("\"sourceType\""));
        assert!(!text.contains("\"extra\""));

        // Non-system turn_result records still preserve full systemPayload.
        let user_turn_result = br#"{"uuid":"u2","parentUuid":"u","sessionId":"s","type":"assistant","subtype":"turn_result","systemPayload":{"promptId":"p2","state":"completed","endedAt":9}}"#;
        let mut out = Vec::new();
        assert!(prune_compact_turn_line(user_turn_result, &mut out));
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"promptId\":\"p2\""));
        assert!(text.contains("\"state\":\"completed\""));

        // Escaped key in user systemPayload fails closed instead of silently dropping displayText.
        let escaped_user_payload = br#"{"uuid":"u3","parentUuid":"u2","sessionId":"s","type":"user","systemPayload":{"\u0064isplayText":"x","hookContext":"c"}}"#;
        assert!(!prune_compact_turn_line(escaped_user_payload, &mut Vec::new()));

        let raw = b"{\"uuid\":\"\xe6\x96\x87\",\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"x\"}]}}\r";
        let mut out = Vec::new();
        let mut open = false;
        emit_pruned_physical_line(raw, 42, 1024, &mut out, true, &mut open).unwrap();
        let first = String::from_utf8(take_pruned_output(&mut out, &mut open)).unwrap();
        assert!(first.starts_with("0\t0\t[["));
        assert!(first.ends_with("]]\n"));
        assert!(first.contains(&format!("[42,{},", raw.len() - 1)));
        assert!(!open);
        emit_pruned_physical_line(b"\n", raw.len() as u64, 1024, &mut out, true, &mut open)
            .unwrap();
        assert!(take_pruned_output(&mut out, &mut open).is_empty());
    }

    #[test]
    fn production_chunk_only_and_compact_paths_preserve_legacy_and_chunk_hashes() {
        let path = std::env::temp_dir().join(format!(
            "qwen-prune-chunk-only-test-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut lines = Vec::new();
        for i in 0..65 {
            lines.push(format!(
                "{{\"uuid\":\"record-{i}\",\"parentUuid\":{},\"sessionId\":\"s\",\"type\":\"{}\",\"toolCallResult\":{{\"big\":\"{}\"}},\"message\":{{\"parts\":[{{\"text\":\"line-{i}\"}}]}}}}",
                if i == 0 {
                    "null".to_string()
                } else {
                    format!("\"record-{}\"", i - 1)
                },
                if i % 3 == 0 { "tool_result" } else { "user" },
                "x".repeat(if i == 12 { 80 * 1024 } else { 24 * 1024 })
            ));
        }
        std::fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
        let path_text = path.to_str().unwrap();
        let bytes = std::fs::metadata(&path).unwrap().len() as usize;
        assert!(bytes > 1024 * 1024);

        let legacy_1 = run_prune(path_text, 1, false, false, 32 * 1024 * 1024).unwrap();
        let legacy_4 = run_prune(path_text, 4, false, false, 32 * 1024 * 1024).unwrap();
        assert_eq!(legacy_1, legacy_4);

        let compact_1 = run_prune(path_text, 1, true, true, 32 * 1024 * 1024).unwrap();
        let compact_4 = run_prune(path_text, 4, true, true, 32 * 1024 * 1024).unwrap();
        assert_eq!(compact_items(&compact_1), compact_items(&compact_4));
        let compact_text = std::str::from_utf8(&compact_1).unwrap();
        assert!(compact_text.contains("\"projection\":\"compact-turn-v1\""));
        assert!(compact_text.contains("\"linearOmitted\":true"));
        assert!(!compact_text.contains("\"sha256\":"));
        assert!(!compact_text.contains("\"linearMidstate\":"));
        assert_eq!(
            json_string_field(&legacy_1, "chunkRoot"),
            json_string_field(&compact_1, "chunkRoot")
        );
        assert_eq!(
            json_string_field(&legacy_1, "deltaFullChunkHashes"),
            json_string_field(&compact_1, "deltaFullChunkHashes")
        );
        assert_eq!(
            json_string_field(&legacy_1, "tailMidstate"),
            json_string_field(&compact_1, "tailMidstate")
        );

        // Orthogonal shape: compact projection WITH the legacy linear hash.
        let compact_linear_1 = run_prune(path_text, 1, false, true, 32 * 1024 * 1024).unwrap();
        let compact_linear_4 = run_prune(path_text, 4, false, true, 32 * 1024 * 1024).unwrap();
        assert_eq!(compact_items(&compact_linear_1), compact_items(&compact_1));
        assert_eq!(compact_items(&compact_linear_4), compact_items(&compact_1));
        let compact_linear_text = std::str::from_utf8(&compact_linear_1).unwrap();
        assert!(compact_linear_text.contains("\"projection\":\"compact-turn-v1\""));
        assert!(!compact_linear_text.contains("\"linearOmitted\":true"));
        for output in [&compact_linear_1, &compact_linear_4] {
            assert_eq!(
                json_string_field(&legacy_1, "sha256"),
                json_string_field(output, "sha256")
            );
            assert_eq!(
                json_string_field(&legacy_1, "linearMidstate"),
                json_string_field(output, "linearMidstate")
            );
        }

        // Orthogonal shape: chunk-only hash WITHOUT compact projection.
        let chunk_legacy_1 = run_prune(path_text, 1, true, false, 32 * 1024 * 1024).unwrap();
        let chunk_legacy_4 = run_prune(path_text, 4, true, false, 32 * 1024 * 1024).unwrap();
        assert_eq!(chunk_legacy_1, chunk_legacy_4);
        assert_eq!(
            legacy_record_frames(&chunk_legacy_1),
            legacy_record_frames(&legacy_1)
        );
        let chunk_legacy_text = std::str::from_utf8(&chunk_legacy_1).unwrap();
        assert!(!chunk_legacy_text.contains("\"projection\":\"compact-turn-v1\""));
        assert!(chunk_legacy_text.contains("\"linearOmitted\":true"));
        assert!(!chunk_legacy_text.contains("\"sha256\":"));
        assert!(!chunk_legacy_text.contains("\"linearMidstate\":"));
        assert_eq!(
            json_string_field(&legacy_1, "chunkRoot"),
            json_string_field(&chunk_legacy_1, "chunkRoot")
        );
        assert_eq!(
            json_string_field(&legacy_1, "deltaFullChunkHashes"),
            json_string_field(&chunk_legacy_1, "deltaFullChunkHashes")
        );
        assert_eq!(
            json_string_field(&legacy_1, "tailMidstate"),
            json_string_field(&chunk_legacy_1, "tailMidstate")
        );

        let err_1 = run_prune(path_text, 1, true, true, 70 * 1024).unwrap_err();
        let err_4 = run_prune(path_text, 4, true, true, 70 * 1024).unwrap_err();
        match (err_1, err_4) {
            (PruneError::LineTooLarge(m1), PruneError::LineTooLarge(m4)) => {
                assert!(m1 > 70 * 1024);
                assert_eq!(m1, m4);
            }
            other => panic!("expected identical LineTooLarge errors, got {other:?}"),
        }

        let _ = std::fs::remove_file(path);
    }
}

