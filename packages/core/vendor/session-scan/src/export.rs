// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

use crate::json::{
    p_emit_kv, p_parse_object_members_with_stack, p_skip_ws, parse_strict_iso8601_ms,
    write_json_str, write_opt_json_str, JsonParser,
};
use crate::platform::{file_stamp, open_regular_nofollow, SafeOpen};

// ============================================================================
// Streaming session export projection (project-export)
// ============================================================================

const EXPORT_READ_BUF_SIZE: usize = 256 * 1024;
pub(crate) const EXPORT_MAX_LINE_BYTES_DEFAULT: usize = 64 * 1024 * 1024;

#[derive(Debug)]
pub(crate) enum ProjectExportError {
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

pub(crate) struct ProjectExportOptions<'a> {
    pub(crate) expected_session_id: Option<&'a str>,
    pub(crate) expected_size: Option<u64>,
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) expected_dev: Option<u64>,
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) expected_ino: Option<u64>,
    pub(crate) max_bytes: Option<u64>,
    pub(crate) max_line_bytes: usize,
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
            | "startup_context"
            | "context_reminder"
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
            | "session_automatic_memory"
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

pub(crate) fn cmd_project_export(
    target: &str,
    opts: &ProjectExportOptions<'_>,
) -> Result<(), ProjectExportError> {
    let stdout = io::stdout();
    let mut writer = BufWriter::with_capacity(64 * 1024, stdout.lock());
    run_project_export(target, opts, &mut writer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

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
}
