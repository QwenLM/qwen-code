// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::{
    is_js_whitespace, p_parse_object_members_with_stack, trim_ascii, write_json_str,
    write_opt_json_str, JsonParser,
};
use crate::platform::{file_stamp, open_regular_nofollow, SafeOpen};
#[cfg(unix)]
use crate::platform::{file_dev_ino, pread_at_unix};

pub(crate) const DEFAULT_MAX_RETAINED_BYTES: usize = 128 * 1024 * 1024;
const ARTIFACT_READ_BUF_SIZE: usize = 64 * 1024;
#[cfg(unix)]
const ARTIFACT_SINGLE_FILE_MT_MIN_BYTES: u64 = 4 * 1024 * 1024;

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

pub(crate) enum ArtifactScanError {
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
    mut worker_guard: Option<&mut BatchWorkerGuard<'_>>,
) -> Result<(Vec<ArtifactLeanRecord>, Option<ArtifactFirstMeta>), FileArtifactOutcome> {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return Err(FileArtifactOutcome::Fallback);
    }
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

    let selected_mask: Vec<bool> = records
        .iter()
        .map(|rec| {
            rec.role == ArtifactRecordRole::Artifact && selected_uuids.contains(rec.uuid.as_ref())
        })
        .collect();
    let selected_count = selected_uuids.len();
    drop(selected_uuids);
    drop(included_side_uuids);
    drop(active_uuids);
    drop(active_set);
    drop(first_by_uuid);

    let mut artifact_records: Vec<String> = Vec::with_capacity(selected_count);
    for (rec, keep) in records.into_iter().zip(selected_mask) {
        if keep {
            if let Some(raw) = rec.raw_artifact {
                artifact_records.push(raw);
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
    worker_guard: Option<&mut BatchWorkerGuard<'_>>,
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
                worker_guard,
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
            worker_guard,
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
        worker_guard,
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

pub(crate) fn cmd_scan_artifacts(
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
                // Keep the shared-budget reservation alive through finalize,
                // stdout flush, and outcome drop so concurrent writers cannot
                // multiply live RSS while waiting on stdout backpressure.
                let mut worker_guard = BatchWorkerGuard::enter(budget_ref);
                let outcome = scan_one_artifact_file(
                    req,
                    max_line_bytes,
                    max_retained_bytes,
                    1,
                    stop_ref,
                    Some(&mut worker_guard),
                );
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                if matches!(outcome, FileArtifactOutcome::Deferred) {
                    drop(outcome);
                    drop(worker_guard);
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
                drop(guard);
                drop(outcome);
                drop(worker_guard);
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
