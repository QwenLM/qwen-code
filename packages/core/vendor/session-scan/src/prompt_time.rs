// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};
use std::fs;
use std::fs::File;
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::{
    BorrowedOrOwnedStr, a_decode_json_str, a_decode_json_str_cow_known, a_parse_u64_val, a_utf16_len, is_js_whitespace, p_parse_object_members_with_stack, parse_strict_iso8601_ms, trim_ascii, write_json_str, write_opt_json_str,
};
use crate::platform::{
    BatchMemoryBudget, BatchWorkerGuard, FileStamp, SafeOpen, file_stamp, open_regular_nofollow,
};
#[cfg(unix)]
use crate::platform::{file_dev_ino, find_next_newline_bounded, pread_at_unix};
use crate::sha256::{
    Sha256, hex_encode,
};

// ============================================================================
// scan-prompt-time: fast dual-track last-user-prompt-time & prefix SHA-256
// ============================================================================

pub(crate) const DEFAULT_MAX_INDEX_BYTES: usize = 512 * 1024 * 1024;
const PROMPT_TIME_READ_BUF_SIZE: usize = 64 * 1024;
#[cfg(unix)]
const PROMPT_TIME_SHA_READ_BUF_SIZE: usize = 256 * 1024;
#[cfg(unix)]
const PROMPT_TIME_SINGLE_FILE_MT_MIN_BYTES: u64 = 4 * 1024 * 1024;
// Exact byte constants matching packages/core/src/services/session-prompt-time-scanner.ts:
// INDEX_ENTRY_BASE_BYTES (256) + INDEX_CONTAINER_BASE_BYTES * 2 (128) = 384.
// Kept in lockstep by the cross-language estimatedBytes assertion in
// session-prompt-time-scanner.test.ts (compareDualTrack).
const PROMPT_TIME_BASE_ESTIMATE_OVERHEAD: usize = 256 + 64 * 2;
// INDEX_ENTRY_BASE_BYTES (256) + INDEX_HINT_BASE_BYTES * 2 (128) + INDEX_MAP_ENTRY_BYTES (48) = 432.
const PROMPT_TIME_NODE_ESTIMATE_OVERHEAD: usize = 256 + 64 * 2 + 48;
const PROMPT_UUID_BLOOM_MIN_BYTES: usize = 256;
const PROMPT_UUID_BLOOM_MAX_BYTES: usize = 131_072;
const PROMPT_UUID_BLOOM_DEFAULT_HASHES: usize = 7;
const PROMPT_UUID_BLOOM_MAX_ITEMS: usize = 120_000;
// 9999-12-31T23:59:59.999Z in Unix milliseconds.
const MAX_4DIGIT_UTC_YEAR_MS: i64 = 253_402_300_799_999;

const PROMPT_FLAG_CONVERSATION: u8 = 1 << 0;
const PROMPT_FLAG_METADATA_REANCHOR: u8 = 1 << 1;
const PROMPT_FLAG_MANAGED_HEADER: u8 = 1 << 2;
const PROMPT_FLAG_SESSION_MISMATCH: u8 = 1 << 3;

struct PromptTimeScanRequest {
    key: String,
    path: String,
    expected_session_id: String,
    expected_size: u64,
    expected_dev: Option<u64>,
    expected_ino: Option<u64>,
}

struct PromptFirstOwner {
    session_id: String,
    cwd: Option<String>,
}

struct PromptLeanRecord {
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    flags: u8,
    last_user_prompt_at: Option<Box<str>>,
    node_estimate_bytes: usize,
}

struct PromptScanNode {
    parent_uuid: Option<Box<str>>,
    conversation: bool,
    metadata_reanchor: bool,
    last_user_prompt_at: Option<Box<str>>,
}

struct PromptUuidBloomEncoded {
    bits: String,
    hashes: usize,
    count: usize,
}

enum ParsedPromptLine {
    Blank,
    Skip,
    Record(PromptLeanRecord, Option<PromptFirstOwner>),
    Fallback,
}

pub(crate) enum PromptTimeScanError {
    Usage(String),
    Io(io::Error),
}

enum FilePromptTimeOutcome {
    Ok {
        last_user_prompt_at: Option<String>,
        leaf_uuid: String,
        anchor_leaf_uuid: Option<String>,
        first_owner: PromptFirstOwner,
        prefix_sha256: String,
        prefix_uuid_bloom: Option<PromptUuidBloomEncoded>,
        estimated_bytes: usize,
    },
    Managed {
        leaf_uuid: String,
        first_owner: PromptFirstOwner,
        estimated_bytes: usize,
    },
    Empty {
        estimated_bytes: usize,
    },
    SessionMismatch {
        estimated_bytes: usize,
    },
    LineTooLarge {
        measured_bytes: usize,
        estimated_bytes: usize,
    },
    IndexTooLarge {
        measured_bytes: usize,
    },
    Changed,
    Fallback,
    Deferred,
}

pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push('=');
    }
    out
}

#[inline]
pub(crate) fn hash_uuid_32(uuid: &str, seed: u32) -> u32 {
    let mut h = seed;
    for unit in uuid.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h
}

fn select_prompt_bloom_byte_length(expected_items: usize) -> Option<usize> {
    if expected_items > PROMPT_UUID_BLOOM_MAX_ITEMS {
        return None;
    }
    // Exact integer equivalent of Math.ceil(expected_items * 1.25).
    let target_bytes = (expected_items.saturating_mul(5).saturating_add(3)) / 4;
    let mut bytes = PROMPT_UUID_BLOOM_MIN_BYTES;
    while bytes < target_bytes && bytes < PROMPT_UUID_BLOOM_MAX_BYTES {
        bytes <<= 1;
    }
    Some(bytes)
}

fn build_prompt_uuid_bloom<'a>(
    uuids: impl Iterator<Item = &'a str>,
    expected_items: usize,
) -> Option<PromptUuidBloomEncoded> {
    let byte_len = select_prompt_bloom_byte_length(expected_items)?;
    let mut buf = vec![0u8; byte_len];
    let mask = ((byte_len << 3) - 1) as u32;
    let mut count = 0usize;
    for uuid in uuids {
        let h1 = hash_uuid_32(uuid, 0x811c_9dc5);
        let h2 = hash_uuid_32(uuid, 0x9e37_79b1) | 1;
        for i in 0..(PROMPT_UUID_BLOOM_DEFAULT_HASHES as u32) {
            let bit = (h1.wrapping_add(i.wrapping_mul(h2)) & mask) as usize;
            buf[bit >> 3] |= 1u8 << (bit & 7);
        }
        count += 1;
    }
    if count > byte_len {
        return None;
    }
    Some(PromptUuidBloomEncoded {
        bits: base64_encode(&buf),
        hashes: PROMPT_UUID_BLOOM_DEFAULT_HASHES,
        count,
    })
}

fn format_utc_iso8601_ms(ms: i64) -> String {
    let total_secs = ms / 1_000;
    let millis = (ms % 1_000) as u32;
    let days = total_secs / 86_400;
    let rem_secs = (total_secs % 86_400) as u32;
    let hour = rem_secs / 3_600;
    let minute = (rem_secs % 3_600) / 60;
    let second = rem_secs % 60;
    // Howard Hinnant civil_from_days (days since 1970-01-01, valid for ms >= 0).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

enum PromptTimestampResult {
    Valid(Box<str>),
    Fallback,
}

fn canonicalize_prompt_timestamp(ts_str: &str) -> PromptTimestampResult {
    let Some(ms) = parse_strict_iso8601_ms(ts_str) else {
        return PromptTimestampResult::Fallback;
    };
    if !(0..=MAX_4DIGIT_UTC_YEAR_MS).contains(&ms) {
        return PromptTimestampResult::Fallback;
    }
    let b = ts_str.as_bytes();
    if b.len() == 24 && b[19] == b'.' && b[23] == b'Z' {
        return PromptTimestampResult::Valid(ts_str.into());
    }
    PromptTimestampResult::Valid(format_utc_iso8601_ms(ms).into_boxed_str())
}

fn parse_prompt_time_request_line(line: &[u8]) -> Result<PromptTimeScanRequest, String> {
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

    Ok(PromptTimeScanRequest {
        key: key.ok_or("missing key")?,
        path: path.ok_or("missing path")?,
        expected_session_id: expected_session_id.ok_or("missing expectedSessionId")?,
        expected_size: expected_size.ok_or("missing expectedSize")?,
        expected_dev,
        expected_ino,
    })
}

// The prompt-time member walk has no precomputed escape flag, so derive it here
// and reuse the shared decoder (same semantics as the pre-refactor cow helper).
#[inline]
fn prompt_decode_json_str_cow(raw: &[u8]) -> Option<BorrowedOrOwnedStr<'_>> {
    a_decode_json_str_cow_known(raw, raw.contains(&b'\\'))
}

fn parse_prompt_time_physical_line(
    trimmed_cr: &[u8],
    expected_session_id: &str,
    capture_first_owner: bool,
    stack: &mut Vec<bool>,
) -> ParsedPromptLine {
    let Ok(line_str) = std::str::from_utf8(trimmed_cr) else {
        return ParsedPromptLine::Fallback;
    };
    let ascii_trimmed = trim_ascii(trimmed_cr);
    if ascii_trimmed.is_empty() {
        return ParsedPromptLine::Blank;
    }
    if !(ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}') {
        if line_str.trim_matches(is_js_whitespace).is_empty() {
            return ParsedPromptLine::Blank;
        }
        return ParsedPromptLine::Fallback;
    }

    let mut local_members: Vec<(&[u8], &[u8])> = Vec::with_capacity(16);
    if p_parse_object_members_with_stack(trimmed_cr, &mut local_members, stack).is_none() {
        return ParsedPromptLine::Fallback;
    }

    let mut uuid_raw: Option<&[u8]> = None;
    let mut parent_raw: Option<&[u8]> = None;
    let mut sid_raw: Option<&[u8]> = None;
    let mut type_raw: Option<&[u8]> = None;
    let mut subtype_raw: Option<&[u8]> = None;
    let mut cwd_raw: Option<&[u8]> = None;
    let mut ts_raw: Option<&[u8]> = None;
    let mut has_forked_from = false;
    let mut has_agent_id = false;
    let mut is_sidechain_true = false;
    let mut provenance_raw: Option<&[u8]> = None;

    for &(k, v) in &local_members {
        match k {
            b"uuid" => uuid_raw = Some(v),
            b"parentUuid" => parent_raw = Some(v),
            b"sessionId" => sid_raw = Some(v),
            b"type" => type_raw = Some(v),
            b"subtype" => subtype_raw = Some(v),
            b"cwd" if capture_first_owner => cwd_raw = Some(v),
            b"timestamp" => ts_raw = Some(v),
            b"forkedFrom" => has_forked_from = true,
            b"agentId" => has_agent_id = true,
            b"isSidechain" => is_sidechain_true = v == b"true",
            b"provenance" => provenance_raw = Some(v),
            _ => {}
        }
    }

    // Required identity fields matching parsePromptScanEnvelope:
    // non-string or empty string => skip line (valid JSON, non-envelope);
    // string decode error (lone surrogate) => fail-closed Fallback to JS.
    let Some(uuid_v) = uuid_raw else {
        return ParsedPromptLine::Skip;
    };
    if uuid_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(uuid_cow) = prompt_decode_json_str_cow(uuid_v) else {
        return ParsedPromptLine::Fallback;
    };
    let uuid_str = uuid_cow.as_str();
    if uuid_str.is_empty() {
        return ParsedPromptLine::Skip;
    }

    let Some(parent_v) = parent_raw else {
        return ParsedPromptLine::Skip;
    };
    let (parent_uuid, parent_u16): (Option<Box<str>>, usize) = if parent_v == b"null" {
        (None, 0)
    } else if parent_v.first() == Some(&b'"') {
        let Some(p_cow) = prompt_decode_json_str_cow(parent_v) else {
            return ParsedPromptLine::Fallback;
        };
        let p_str = p_cow.as_str();
        if p_str.is_empty() {
            return ParsedPromptLine::Fallback;
        }
        let u16_len = a_utf16_len(p_str);
        (Some(p_str.into()), u16_len)
    } else {
        return ParsedPromptLine::Skip;
    };

    let Some(sid_v) = sid_raw else {
        return ParsedPromptLine::Skip;
    };
    if sid_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(sid_cow) = prompt_decode_json_str_cow(sid_v) else {
        return ParsedPromptLine::Fallback;
    };
    let sid_str = sid_cow.as_str();
    if sid_str.is_empty() {
        return ParsedPromptLine::Skip;
    }

    let Some(type_v) = type_raw else {
        return ParsedPromptLine::Skip;
    };
    if type_v.first() != Some(&b'"') {
        return ParsedPromptLine::Skip;
    }
    let Some(type_cow) = prompt_decode_json_str_cow(type_v) else {
        return ParsedPromptLine::Fallback;
    };
    let type_str = type_cow.as_str();
    let is_user = type_str == "user";
    let is_system = type_str == "system";
    if !is_user && !is_system && type_str != "assistant" && type_str != "tool_result" {
        return ParsedPromptLine::Skip;
    }

    // Optional subtype: non-string becomes None (matching parsePromptScanEnvelope).
    let subtype_cow: Option<BorrowedOrOwnedStr<'_>> = match subtype_raw {
        Some(v) if v.first() == Some(&b'"') => match prompt_decode_json_str_cow(v) {
            Some(c) => Some(c),
            None => return ParsedPromptLine::Fallback,
        },
        _ => None,
    };
    let subtype_str = subtype_cow.as_ref().map(|c| c.as_str());

    let mut flags: u8 = 0;
    if sid_str != expected_session_id {
        flags |= PROMPT_FLAG_SESSION_MISMATCH;
    }
    if subtype_str == Some("managed_session_header_v1") {
        flags |= PROMPT_FLAG_MANAGED_HEADER;
    }
    let is_non_conversation_system = is_system
        && matches!(
            subtype_str,
            Some(
                "session_artifact_event"
                    | "session_artifact_snapshot"
                    | "session_sources_snapshot"
                    | "generated_ui_state"
                    | "managed_session_header_v1"
                    | "managed_session_event_v1"
                    | "managed_session_commit_v1"
                    | "managed_session_snapshot_base_v1"
            )
        );
    if !is_non_conversation_system {
        flags |= PROMPT_FLAG_CONVERSATION;
    }
    if is_system && matches!(subtype_str, Some("custom_title" | "session_source")) {
        flags |= PROMPT_FLAG_METADATA_REANCHOR;
    }

    // User prompt timestamp (matching userPromptTimestamp in last-user-prompt-time.ts).
    let mut last_user_prompt_at: Option<Box<str>> = None;
    let mut prompt_ts_u16: usize = 0;
    if is_user && !has_forked_from && !has_agent_id && !is_sidechain_true {
        let subtype_allowed = matches!(
            subtype_str,
            None | Some("mid_turn_user_message" | "realtime_message" | "agent_mention")
        );
        let provenance_allowed = match provenance_raw {
            None => true,
            Some(v) if v.first() == Some(&b'"') => match prompt_decode_json_str_cow(v) {
                Some(c) => c.as_str() == "real_user",
                None => return ParsedPromptLine::Fallback,
            },
            Some(_) => false,
        };
        if subtype_allowed && provenance_allowed {
            if let Some(ts_v) = ts_raw {
                if ts_v.first() == Some(&b'"') {
                    let Some(ts_cow) = prompt_decode_json_str_cow(ts_v) else {
                        return ParsedPromptLine::Fallback;
                    };
                    match canonicalize_prompt_timestamp(ts_cow.as_str()) {
                        PromptTimestampResult::Valid(iso) => {
                            prompt_ts_u16 = iso.len(); // canonical ISO-8601 is pure ASCII
                            last_user_prompt_at = Some(iso);
                        }
                        PromptTimestampResult::Fallback => {
                            return ParsedPromptLine::Fallback;
                        }
                    }
                }
            }
        }
    }

    let first_owner = if capture_first_owner {
        let cwd = match cwd_raw {
            Some(v) if v.first() == Some(&b'"') => match a_decode_json_str(v) {
                Some(s) => Some(s),
                None => return ParsedPromptLine::Fallback,
            },
            _ => None,
        };
        Some(PromptFirstOwner {
            session_id: sid_str.to_string(),
            cwd,
        })
    } else {
        None
    };

    let uuid_u16 = a_utf16_len(uuid_str);
    let node_estimate_bytes = PROMPT_TIME_NODE_ESTIMATE_OVERHEAD
        .saturating_add(uuid_u16.saturating_mul(4))
        .saturating_add(parent_u16.saturating_mul(2))
        .saturating_add(prompt_ts_u16.saturating_mul(2));

    ParsedPromptLine::Record(
        PromptLeanRecord {
            uuid: uuid_str.into(),
            parent_uuid,
            flags,
            last_user_prompt_at,
            node_estimate_bytes,
        },
        first_owner,
    )
}

fn prompt_time_base_estimate_bytes(path: &str) -> usize {
    PROMPT_TIME_BASE_ESTIMATE_OVERHEAD.saturating_add(a_utf16_len(path).saturating_mul(2))
}

fn finalize_prompt_time_from_state(
    nodes: HashMap<Box<str>, PromptScanNode>,
    leaf_uuid: Option<String>,
    first_owner: Option<PromptFirstOwner>,
    has_managed_header: bool,
    session_id_mismatch: bool,
    sha256_hex: Option<String>,
    estimated_bytes: usize,
) -> FilePromptTimeOutcome {
    if session_id_mismatch {
        return FilePromptTimeOutcome::SessionMismatch { estimated_bytes };
    }
    let (Some(leaf_uuid), Some(first_owner)) = (leaf_uuid, first_owner) else {
        return FilePromptTimeOutcome::Empty { estimated_bytes };
    };
    if has_managed_header {
        return FilePromptTimeOutcome::Managed {
            leaf_uuid,
            first_owner,
            estimated_bytes,
        };
    }
    let Some(prefix_sha256) = sha256_hex else {
        return FilePromptTimeOutcome::Fallback;
    };

    // Walk active chain from leafUuid to find newest user prompt timestamp.
    let mut last_user_prompt_at: Option<String> = None;
    {
        let mut visited: HashSet<&str> = HashSet::new();
        let mut current: Option<&str> = Some(leaf_uuid.as_str());
        while let Some(curr) = current {
            if !visited.insert(curr) {
                break;
            }
            let Some(node) = nodes.get(curr) else {
                break;
            };
            if !node.conversation {
                break;
            }
            if let Some(ref ts) = node.last_user_prompt_at {
                last_user_prompt_at = Some(ts.to_string());
                break;
            }
            current = node.parent_uuid.as_deref();
        }
    }

    // Resolve sidecar leaf across trailing custom_title / session_source re-anchors.
    let (resolved_leaf, anchor_leaf) = {
        let mut base_leaf = leaf_uuid.as_str();
        let mut seen: HashSet<&str> = HashSet::new();
        while seen.insert(base_leaf) {
            let Some(node) = nodes.get(base_leaf) else {
                break;
            };
            if !node.metadata_reanchor {
                break;
            }
            let Some(parent) = node.parent_uuid.as_deref() else {
                break;
            };
            let Some(parent_node) = nodes.get(parent) else {
                break;
            };
            if !parent_node.conversation {
                break;
            }
            base_leaf = parent;
        }
        if base_leaf != leaf_uuid.as_str() {
            (base_leaf.to_string(), Some(leaf_uuid))
        } else {
            (leaf_uuid, None)
        }
    };

    let prefix_uuid_bloom =
        build_prompt_uuid_bloom(nodes.keys().map(|k| k.as_ref()), nodes.len());

    FilePromptTimeOutcome::Ok {
        last_user_prompt_at,
        leaf_uuid: resolved_leaf,
        anchor_leaf_uuid: anchor_leaf,
        first_owner,
        prefix_sha256,
        prefix_uuid_bloom,
        estimated_bytes,
    }
}

fn scan_prompt_time_range_sequential(
    file: &mut File,
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    stop: &AtomicBool,
    mut worker_guard: Option<&mut BatchWorkerGuard<'_>>,
) -> FilePromptTimeOutcome {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return FilePromptTimeOutcome::Fallback;
    }
    let mut buf = vec![0u8; PROMPT_TIME_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut nodes: HashMap<Box<str>, PromptScanNode> = HashMap::new();
    let mut leaf_uuid: Option<String> = None;
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut has_managed_header = false;
    let mut session_id_mismatch = false;
    let mut estimated_bytes = prompt_time_base_estimate_bytes(&req.path);
    let mut hasher = Sha256::new();
    let mut remaining = req.expected_size;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while remaining > 0 {
        if stop.load(Ordering::Relaxed) {
            return FilePromptTimeOutcome::Fallback;
        }
        let to_read = (remaining as usize).min(PROMPT_TIME_READ_BUF_SIZE);
        let n = match file.read(&mut buf[..to_read]) {
            Ok(0) => return FilePromptTimeOutcome::Changed,
            Ok(n) => n,
            Err(_) => return FilePromptTimeOutcome::Fallback,
        };
        remaining -= n as u64;
        let chunk = &buf[..n];
        hasher.update(chunk);

        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = chunk[line_start..].iter().position(|&b| b == b'\n') else {
                break;
            };
            let line_end = line_start + rel_nl;
            let current = &chunk[line_start..line_end];
            let total_line_len = pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes: total_line_len,
                    estimated_bytes,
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
            match parse_prompt_time_physical_line(
                trimmed_cr,
                &req.expected_session_id,
                first_owner.is_none(),
                &mut stack,
            ) {
                ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
                ParsedPromptLine::Fallback => return FilePromptTimeOutcome::Fallback,
                ParsedPromptLine::Record(rec, fo) => {
                    if first_owner.is_none() {
                        first_owner = fo;
                    }
                    if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                        session_id_mismatch = true;
                    }
                    if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                        has_managed_header = true;
                    }
                    let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
                    if conversation {
                        leaf_uuid = Some(rec.uuid.to_string());
                    }
                    if !nodes.contains_key(&rec.uuid) {
                        let delta = rec.node_estimate_bytes;
                        estimated_bytes = estimated_bytes.saturating_add(delta);
                        if estimated_bytes > max_index_bytes {
                            return FilePromptTimeOutcome::IndexTooLarge {
                                measured_bytes: estimated_bytes,
                            };
                        }
                        if let Some(ref mut guard) = worker_guard {
                            if !guard.try_reserve(delta, max_index_bytes) {
                                return FilePromptTimeOutcome::Deferred;
                            }
                        }
                        nodes.insert(
                            rec.uuid,
                            PromptScanNode {
                                parent_uuid: rec.parent_uuid,
                                conversation,
                                metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                                last_user_prompt_at: rec.last_user_prompt_at,
                            },
                        );
                    } else if estimated_bytes > max_index_bytes {
                        return FilePromptTimeOutcome::IndexTooLarge {
                            measured_bytes: estimated_bytes,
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
                return FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes: next_pending,
                    estimated_bytes,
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
        match parse_prompt_time_physical_line(
            trimmed_cr,
            &req.expected_session_id,
            first_owner.is_none(),
            &mut stack,
        ) {
            ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
            ParsedPromptLine::Fallback => return FilePromptTimeOutcome::Fallback,
            ParsedPromptLine::Record(rec, fo) => {
                if first_owner.is_none() {
                    first_owner = fo;
                }
                if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                    session_id_mismatch = true;
                }
                if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                    has_managed_header = true;
                }
                let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
                if conversation {
                    leaf_uuid = Some(rec.uuid.to_string());
                }
                if !nodes.contains_key(&rec.uuid) {
                    let delta = rec.node_estimate_bytes;
                    estimated_bytes = estimated_bytes.saturating_add(delta);
                    if estimated_bytes > max_index_bytes {
                        return FilePromptTimeOutcome::IndexTooLarge {
                            measured_bytes: estimated_bytes,
                        };
                    }
                    if let Some(ref mut guard) = worker_guard {
                        if !guard.try_reserve(delta, max_index_bytes) {
                            return FilePromptTimeOutcome::Deferred;
                        }
                    }
                    nodes.insert(
                        rec.uuid,
                        PromptScanNode {
                            parent_uuid: rec.parent_uuid,
                            conversation,
                            metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                            last_user_prompt_at: rec.last_user_prompt_at,
                        },
                    );
                } else if estimated_bytes > max_index_bytes {
                    return FilePromptTimeOutcome::IndexTooLarge {
                        measured_bytes: estimated_bytes,
                    };
                }
            }
        }
    }

    let sha256_hex = if has_managed_header || session_id_mismatch || leaf_uuid.is_none() {
        None
    } else {
        Some(hex_encode(&hasher.finalize()))
    };
    finalize_prompt_time_from_state(
        nodes,
        leaf_uuid,
        first_owner,
        has_managed_header,
        session_id_mismatch,
        sha256_hex,
        estimated_bytes,
    )
}

#[cfg(unix)]
enum PromptPartitionStop {
    None,
    LineTooLarge(usize),
    Changed,
    Fallback,
}

#[cfg(unix)]
struct PromptPartitionResult {
    records: Vec<PromptLeanRecord>,
    first_owner: Option<PromptFirstOwner>,
    stop: PromptPartitionStop,
    truncated: bool,
}

#[cfg(unix)]
fn scan_prompt_time_partition_unix(
    file: &File,
    part_start: u64,
    part_end: u64,
    expected_session_id: &str,
    max_line_bytes: usize,
    max_index_bytes: usize,
    shared_estimated: &AtomicUsize,
    stop: &AtomicBool,
) -> PromptPartitionResult {
    let mut buf = vec![0u8; PROMPT_TIME_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut records: Vec<PromptLeanRecord> = Vec::new();
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut pos = part_start;
    let mut stack: Vec<bool> = Vec::with_capacity(32);

    while pos < part_end {
        if stop.load(Ordering::Relaxed) {
            return PromptPartitionResult {
                records,
                first_owner,
                stop: PromptPartitionStop::Fallback,
                truncated: false,
            };
        }
        if shared_estimated.load(Ordering::Relaxed) > max_index_bytes {
            return PromptPartitionResult {
                records,
                first_owner,
                stop: PromptPartitionStop::None,
                truncated: true,
            };
        }
        // Align reads to the global 64 KiB grid so cross-chunk max_line_bytes
        // measurements match sequential forEachLineInSnapshot byte-for-byte.
        let chunk_rem = PROMPT_TIME_READ_BUF_SIZE - (pos as usize % PROMPT_TIME_READ_BUF_SIZE);
        let to_read = ((part_end - pos) as usize).min(chunk_rem);
        let n = match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Changed,
                    truncated: false,
                };
            }
            Ok(n) => n,
            Err(_) => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Fallback,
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
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::LineTooLarge(total_line_len),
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
            match parse_prompt_time_physical_line(
                trimmed_cr,
                expected_session_id,
                first_owner.is_none(),
                &mut stack,
            ) {
                ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
                ParsedPromptLine::Fallback => {
                    return PromptPartitionResult {
                        records,
                        first_owner,
                        stop: PromptPartitionStop::Fallback,
                        truncated: false,
                    };
                }
                ParsedPromptLine::Record(rec, fo) => {
                    if first_owner.is_none() {
                        first_owner = fo;
                    }
                    let delta = rec.node_estimate_bytes;
                    let prev_shared = shared_estimated.fetch_add(delta, Ordering::Relaxed);
                    records.push(rec);
                    if prev_shared.saturating_add(delta) > max_index_bytes {
                        return PromptPartitionResult {
                            records,
                            first_owner,
                            stop: PromptPartitionStop::None,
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
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::LineTooLarge(next_pending),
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
        match parse_prompt_time_physical_line(
            trimmed_cr,
            expected_session_id,
            first_owner.is_none(),
            &mut stack,
        ) {
            ParsedPromptLine::Blank | ParsedPromptLine::Skip => {}
            ParsedPromptLine::Fallback => {
                return PromptPartitionResult {
                    records,
                    first_owner,
                    stop: PromptPartitionStop::Fallback,
                    truncated: false,
                };
            }
            ParsedPromptLine::Record(rec, fo) => {
                if first_owner.is_none() {
                    first_owner = fo;
                }
                let delta = rec.node_estimate_bytes;
                let prev_shared = shared_estimated.fetch_add(delta, Ordering::Relaxed);
                records.push(rec);
                if prev_shared.saturating_add(delta) > max_index_bytes {
                    return PromptPartitionResult {
                        records,
                        first_owner,
                        stop: PromptPartitionStop::None,
                        truncated: true,
                    };
                }
            }
        }
    }

    PromptPartitionResult {
        records,
        first_owner,
        stop: PromptPartitionStop::None,
        truncated: false,
    }
}

#[cfg(unix)]
enum Sha256PrefixOutcome {
    Done(String),
    Changed,
    Aborted,
    Error,
}

#[cfg(unix)]
fn sha256_file_prefix_unix(
    file: &File,
    expected_size: u64,
    stop: &AtomicBool,
    abort_hash: &AtomicBool,
) -> Sha256PrefixOutcome {
    let mut buf = vec![0u8; PROMPT_TIME_SHA_READ_BUF_SIZE];
    let mut hasher = Sha256::new();
    let mut pos: u64 = 0;
    while pos < expected_size {
        if stop.load(Ordering::Relaxed) || abort_hash.load(Ordering::Relaxed) {
            return Sha256PrefixOutcome::Aborted;
        }
        let to_read = ((expected_size - pos) as usize).min(buf.len());
        match pread_at_unix(file, pos, &mut buf[..to_read]) {
            Ok(0) => return Sha256PrefixOutcome::Changed,
            Ok(n) => {
                hasher.update(&buf[..n]);
                pos += n as u64;
            }
            Err(_) => return Sha256PrefixOutcome::Error,
        }
    }
    Sha256PrefixOutcome::Done(hex_encode(&hasher.finalize()))
}

#[cfg(unix)]
fn scan_prompt_time_single_file_mt_unix(
    file: &File,
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    threads: usize,
    stop: &AtomicBool,
) -> Option<FilePromptTimeOutcome> {
    // Cap JSON parser workers at 4 so they stay well ahead of the linear
    // SHA-256 thread without contending with it on memory bandwidth.
    let num_parts = threads.clamp(2, 4);
    let max_probe = (max_line_bytes as u64).saturating_add(PROMPT_TIME_READ_BUF_SIZE as u64);
    let mut boundaries: Vec<u64> = Vec::with_capacity(num_parts + 1);
    boundaries.push(0);
    for k in 1..num_parts {
        let raw = (req.expected_size / num_parts as u64) * k as u64;
        if raw <= *boundaries.last().unwrap() {
            continue;
        }
        match find_next_newline_bounded(file, raw, req.expected_size, max_probe) {
            Ok(Some(nl)) => {
                let next_start = nl + 1;
                if next_start < req.expected_size && next_start > *boundaries.last().unwrap() {
                    boundaries.push(next_start);
                }
            }
            Ok(None) | Err(_) => return None,
        }
    }
    boundaries.push(req.expected_size);
    let part_count = boundaries.len() - 1;
    if part_count < 2 {
        return None;
    }

    let base_estimate = prompt_time_base_estimate_bytes(&req.path);
    let shared_estimated = AtomicUsize::new(base_estimate);
    let abort_hash = AtomicBool::new(false);
    let mut part_results: Vec<Option<PromptPartitionResult>> =
        (0..part_count).map(|_| None).collect();
    let results_mutex = Mutex::new(&mut part_results);
    let sha_result: Mutex<Option<Sha256PrefixOutcome>> = Mutex::new(None);

    thread::scope(|s| {
        let sha_ref = &sha_result;
        let abort_ref = &abort_hash;
        s.spawn(move || {
            let outcome = sha256_file_prefix_unix(file, req.expected_size, stop, abort_ref);
            *sha_ref.lock().unwrap() = Some(outcome);
        });

        for p in 0..part_count {
            let p_start = boundaries[p];
            let p_end = boundaries[p + 1];
            let res_ref = &results_mutex;
            let shared_ref = &shared_estimated;
            s.spawn(move || {
                let res = scan_prompt_time_partition_unix(
                    file,
                    p_start,
                    p_end,
                    &req.expected_session_id,
                    max_line_bytes,
                    max_index_bytes,
                    shared_ref,
                    stop,
                );
                if !matches!(res.stop, PromptPartitionStop::None) || res.truncated {
                    abort_ref.store(true, Ordering::Relaxed);
                }
                let mut guard = res_ref.lock().unwrap();
                guard[p] = Some(res);
            });
        }
    });

    let mut total_records = 0usize;
    for pr in part_results.iter().flatten() {
        total_records += pr.records.len();
    }
    let mut nodes: HashMap<Box<str>, PromptScanNode> = HashMap::with_capacity(total_records);
    let mut leaf_uuid: Option<String> = None;
    let mut first_owner: Option<PromptFirstOwner> = None;
    let mut has_managed_header = false;
    let mut session_id_mismatch = false;
    let mut estimated_bytes = base_estimate;

    for opt_pr in part_results {
        let Some(pr) = opt_pr else {
            return Some(FilePromptTimeOutcome::Fallback);
        };
        if first_owner.is_none() {
            first_owner = pr.first_owner;
        }
        for rec in pr.records {
            if rec.flags & PROMPT_FLAG_SESSION_MISMATCH != 0 {
                session_id_mismatch = true;
            }
            if rec.flags & PROMPT_FLAG_MANAGED_HEADER != 0 {
                has_managed_header = true;
            }
            let conversation = rec.flags & PROMPT_FLAG_CONVERSATION != 0;
            if conversation {
                leaf_uuid = Some(rec.uuid.to_string());
            }
            if !nodes.contains_key(&rec.uuid) {
                estimated_bytes = estimated_bytes.saturating_add(rec.node_estimate_bytes);
                if estimated_bytes > max_index_bytes {
                    return Some(FilePromptTimeOutcome::IndexTooLarge {
                        measured_bytes: estimated_bytes,
                    });
                }
                nodes.insert(
                    rec.uuid,
                    PromptScanNode {
                        parent_uuid: rec.parent_uuid,
                        conversation,
                        metadata_reanchor: rec.flags & PROMPT_FLAG_METADATA_REANCHOR != 0,
                        last_user_prompt_at: rec.last_user_prompt_at,
                    },
                );
            } else if estimated_bytes > max_index_bytes {
                return Some(FilePromptTimeOutcome::IndexTooLarge {
                    measured_bytes: estimated_bytes,
                });
            }
        }
        match pr.stop {
            PromptPartitionStop::None => {}
            PromptPartitionStop::LineTooLarge(measured_bytes) => {
                return Some(FilePromptTimeOutcome::LineTooLarge {
                    measured_bytes,
                    estimated_bytes,
                });
            }
            PromptPartitionStop::Changed => {
                return Some(FilePromptTimeOutcome::Changed);
            }
            PromptPartitionStop::Fallback => {
                return Some(FilePromptTimeOutcome::Fallback);
            }
        }
        if pr.truncated {
            // Shared multi-partition budget stopped scanning early; drop all
            // partition buffers and fall back to sequential scan so exact
            // error ordering and measuredBytes match JS byte-for-byte.
            return None;
        }
    }

    let sha256_hex = if has_managed_header || session_id_mismatch || leaf_uuid.is_none() {
        None
    } else {
        match sha_result.into_inner().unwrap() {
            Some(Sha256PrefixOutcome::Done(hex)) => Some(hex),
            Some(Sha256PrefixOutcome::Changed) => return Some(FilePromptTimeOutcome::Changed),
            _ => return Some(FilePromptTimeOutcome::Fallback),
        }
    };

    Some(finalize_prompt_time_from_state(
        nodes,
        leaf_uuid,
        first_owner,
        has_managed_header,
        session_id_mismatch,
        sha256_hex,
        estimated_bytes,
    ))
}

fn prompt_time_snapshot_stable(
    before: &FileStamp,
    after_meta: &fs::Metadata,
    expected_size: u64,
) -> bool {
    let after_len = after_meta.len();
    if after_len < expected_size || after_len < before.size {
        return false;
    }
    if after_len == before.size {
        return file_stamp(after_meta) == *before;
    }
    // File grew append-only while scanning [0, expected_size), matching
    // JS hasSnapshotSignature(..., allowAppend = true).
    true
}

fn scan_one_prompt_time_file(
    req: &PromptTimeScanRequest,
    max_line_bytes: usize,
    max_index_bytes: usize,
    single_file_threads: usize,
    stop: &AtomicBool,
    worker_guard: Option<&mut BatchWorkerGuard<'_>>,
) -> FilePromptTimeOutcome {
    let (mut file, fmeta) = match open_regular_nofollow(Path::new(&req.path)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip | SafeOpen::Fallback => return FilePromptTimeOutcome::Fallback,
    };

    if fmeta.len() < req.expected_size {
        return FilePromptTimeOutcome::Changed;
    }
    #[cfg(unix)]
    {
        let (dev, ino) = file_dev_ino(&fmeta);
        if let Some(expected_dev) = req.expected_dev {
            if dev != Some(expected_dev) {
                return FilePromptTimeOutcome::Changed;
            }
        }
        if let Some(expected_ino) = req.expected_ino {
            if ino != Some(expected_ino) {
                return FilePromptTimeOutcome::Changed;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (&req.expected_dev, &req.expected_ino, single_file_threads);
    }

    if req.expected_size == 0 {
        return FilePromptTimeOutcome::Empty {
            estimated_bytes: prompt_time_base_estimate_bytes(&req.path),
        };
    }

    let before_stamp = file_stamp(&fmeta);

    #[cfg(unix)]
    let outcome = if single_file_threads > 1
        && req.expected_size >= PROMPT_TIME_SINGLE_FILE_MT_MIN_BYTES
    {
        match scan_prompt_time_single_file_mt_unix(
            &file,
            req,
            max_line_bytes,
            max_index_bytes,
            single_file_threads,
            stop,
        ) {
            Some(res) => res,
            None => scan_prompt_time_range_sequential(
                &mut file,
                req,
                max_line_bytes,
                max_index_bytes,
                stop,
                worker_guard,
            ),
        }
    } else {
        scan_prompt_time_range_sequential(
            &mut file,
            req,
            max_line_bytes,
            max_index_bytes,
            stop,
            worker_guard,
        )
    };

    #[cfg(not(unix))]
    let outcome = scan_prompt_time_range_sequential(
        &mut file,
        req,
        max_line_bytes,
        max_index_bytes,
        stop,
        worker_guard,
    );

    if matches!(outcome, FilePromptTimeOutcome::Deferred) {
        return FilePromptTimeOutcome::Deferred;
    }

    match file.metadata() {
        Ok(after_meta) if prompt_time_snapshot_stable(&before_stamp, &after_meta, req.expected_size) => {
            outcome
        }
        _ => FilePromptTimeOutcome::Changed,
    }
}

fn write_prompt_first_owner(out: &mut impl Write, owner: &PromptFirstOwner) -> io::Result<()> {
    out.write_all(b"{\"sessionId\":")?;
    write_json_str(out, &owner.session_id)?;
    if let Some(ref cwd) = owner.cwd {
        out.write_all(b",\"cwd\":")?;
        write_json_str(out, cwd)?;
    }
    out.write_all(b"}")
}

fn write_prompt_time_result_line(
    out: &mut impl Write,
    key: &str,
    outcome: &FilePromptTimeOutcome,
) -> io::Result<()> {
    out.write_all(b"{\"type\":\"result\",\"key\":")?;
    write_json_str(out, key)?;
    match outcome {
        FilePromptTimeOutcome::Ok {
            last_user_prompt_at,
            leaf_uuid,
            anchor_leaf_uuid,
            first_owner,
            prefix_sha256,
            prefix_uuid_bloom,
            estimated_bytes,
        } => {
            out.write_all(b",\"status\":\"ok\",\"lastUserPromptAt\":")?;
            write_opt_json_str(out, last_user_prompt_at.as_deref())?;
            out.write_all(b",\"leafUuid\":")?;
            write_json_str(out, leaf_uuid)?;
            if let Some(ref anchor) = anchor_leaf_uuid {
                out.write_all(b",\"anchorLeafUuid\":")?;
                write_json_str(out, anchor)?;
            }
            out.write_all(b",\"firstRecordOwner\":")?;
            write_prompt_first_owner(out, first_owner)?;
            out.write_all(b",\"prefixSha256\":")?;
            write_json_str(out, prefix_sha256)?;
            if let Some(ref bloom) = prefix_uuid_bloom {
                out.write_all(b",\"prefixUuidBloom\":{\"bits\":")?;
                write_json_str(out, &bloom.bits)?;
                write!(out, ",\"hashes\":{},\"count\":{}}}", bloom.hashes, bloom.count)?;
            }
            write!(out, ",\"estimatedBytes\":{}}}\n", estimated_bytes)?;
        }
        FilePromptTimeOutcome::Managed {
            leaf_uuid,
            first_owner,
            estimated_bytes,
        } => {
            out.write_all(b",\"status\":\"managed\",\"leafUuid\":")?;
            write_json_str(out, leaf_uuid)?;
            out.write_all(b",\"firstRecordOwner\":")?;
            write_prompt_first_owner(out, first_owner)?;
            write!(out, ",\"estimatedBytes\":{}}}\n", estimated_bytes)?;
        }
        FilePromptTimeOutcome::Empty { estimated_bytes } => {
            write!(
                out,
                ",\"status\":\"empty\",\"estimatedBytes\":{}}}\n",
                estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::SessionMismatch { estimated_bytes } => {
            write!(
                out,
                ",\"status\":\"session_mismatch\",\"estimatedBytes\":{}}}\n",
                estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::LineTooLarge {
            measured_bytes,
            estimated_bytes,
        } => {
            write!(
                out,
                ",\"status\":\"line_too_large\",\"measuredBytes\":{},\"estimatedBytes\":{}}}\n",
                measured_bytes, estimated_bytes
            )?;
        }
        FilePromptTimeOutcome::IndexTooLarge { measured_bytes } => {
            write!(
                out,
                ",\"status\":\"index_too_large\",\"measuredBytes\":{}}}\n",
                measured_bytes
            )?;
        }
        FilePromptTimeOutcome::Changed => {
            out.write_all(b",\"status\":\"changed\"}\n")?;
        }
        FilePromptTimeOutcome::Fallback | FilePromptTimeOutcome::Deferred => {
            out.write_all(b",\"status\":\"fallback\"}\n")?;
        }
    }
    Ok(())
}

pub(crate) fn cmd_scan_prompt_time(
    target: &str,
    threads: usize,
    max_line_bytes: usize,
    max_index_bytes: usize,
) -> Result<(), PromptTimeScanError> {
    if target != "-" {
        return Err(PromptTimeScanError::Usage(
            "scan-prompt-time requires '-' as target and reads NDJSON requests from stdin"
                .to_string(),
        ));
    }
    let mut stdin_bytes = Vec::new();
    io::stdin()
        .read_to_end(&mut stdin_bytes)
        .map_err(PromptTimeScanError::Io)?;
    let stop = AtomicBool::new(false);
    cmd_scan_prompt_time_with_io(
        target,
        threads,
        max_line_bytes,
        max_index_bytes,
        &stdin_bytes,
        io::stdout(),
        &stop,
    )
}

pub(crate) fn cmd_scan_prompt_time_with_io<W: Write + Send>(
    target: &str,
    threads: usize,
    max_line_bytes: usize,
    max_index_bytes: usize,
    stdin_bytes: &[u8],
    sink: W,
    stop: &AtomicBool,
) -> Result<(), PromptTimeScanError> {
    if target != "-" {
        return Err(PromptTimeScanError::Usage(
            "scan-prompt-time requires '-' as target and reads NDJSON requests from stdin"
                .to_string(),
        ));
    }

    let mut requests: Vec<PromptTimeScanRequest> = Vec::new();
    for raw_line in stdin_bytes.split(|&b| b == b'\n') {
        let trimmed = trim_ascii(raw_line);
        if trimmed.is_empty() {
            continue;
        }
        let req = parse_prompt_time_request_line(trimmed).map_err(PromptTimeScanError::Usage)?;
        requests.push(req);
    }

    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut writer = BufWriter::with_capacity(64 * 1024, sink);
    if let Err(e) = writer
        .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(PromptTimeScanError::Io(e));
    }

    if requests.is_empty() {
        if let Err(e) = writer
            .write_all(b"{\"type\":\"done\"}\n")
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
        return Ok(());
    }

    if requests.len() == 1 {
        let req = &requests[0];
        let outcome = scan_one_prompt_time_file(
            req,
            max_line_bytes,
            max_index_bytes,
            threads,
            stop,
            None,
        );
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        if let Err(e) = write_prompt_time_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.write_all(b"{\"type\":\"done\"}\n"))
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
        return Ok(());
    }

    // LPT (largest-file-first) scheduling minimizes tail latency on mixed batches.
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
            let stop_ref = stop;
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
                let mut worker_guard = BatchWorkerGuard::enter(budget_ref, max_index_bytes);
                let outcome = scan_one_prompt_time_file(
                    req,
                    max_line_bytes,
                    max_index_bytes,
                    1,
                    stop_ref,
                    Some(&mut worker_guard),
                );
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                if matches!(outcome, FilePromptTimeOutcome::Deferred) {
                    drop(outcome);
                    drop(worker_guard);
                    deferred_ref.lock().unwrap().push(idx);
                    continue;
                }
                let mut guard = out_ref.lock().unwrap();
                if let Err(e) = write_prompt_time_result_line(&mut *guard, &req.key, &outcome)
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
        return Err(PromptTimeScanError::Io(err));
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
            scan_one_prompt_time_file(req, max_line_bytes, max_index_bytes, 1, stop, None);
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        if let Err(e) = write_prompt_time_result_line(&mut writer, &req.key, &outcome)
            .and_then(|()| writer.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(PromptTimeScanError::Io(e));
        }
    }

    if let Err(e) = writer
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| writer.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(PromptTimeScanError::Io(e));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prune::DEFAULT_MAX_LINE_BYTES;
    use std::fs;

    #[test]
    fn canonicalize_prompt_timestamp_handles_utc_offsets_and_bounds() {
        let expect_valid = |input: &str, expected: &str| match canonicalize_prompt_timestamp(input) {
            PromptTimestampResult::Valid(got) => assert_eq!(got.as_ref(), expected, "input={input}"),
            PromptTimestampResult::Fallback => panic!("expected Valid for {input}"),
        };
        expect_valid("2026-12-09T02:00:00.123Z", "2026-12-09T02:00:00.123Z");
        expect_valid("2026-12-09T02:00:00Z", "2026-12-09T02:00:00.000Z");
        expect_valid("2026-12-09T02:00:00.5Z", "2026-12-09T02:00:00.500Z");
        expect_valid("2026-12-09T02:00:00.05Z", "2026-12-09T02:00:00.050Z");
        expect_valid("2026-12-09T10:00:00+08:00", "2026-12-09T02:00:00.000Z");
        expect_valid("2024-02-29T23:59:59.999+08:00", "2024-02-29T15:59:59.999Z");
        expect_valid("2024-03-01T01:00:00+02:00", "2024-02-29T23:00:00.000Z");
        expect_valid("1970-01-01T00:00:00Z", "1970-01-01T00:00:00.000Z");
        expect_valid("9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z");

        for fb in [
            "1970-01-01T00:00:00+01:00",
            "9999-12-31T23:59:59-01:00",
            "2026-12-09T02:00:00.123456Z",
            "2026-02-29T00:00:00Z",
            "not-a-date",
            "",
        ] {
            assert!(
                matches!(canonicalize_prompt_timestamp(fb), PromptTimestampResult::Fallback),
                "expected Fallback for {fb}"
            );
        }
    }

    #[test]
    fn prompt_uuid_bloom_and_base64_match_spec() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(select_prompt_bloom_byte_length(0), Some(256));
        assert_eq!(select_prompt_bloom_byte_length(205), Some(512));
        assert_eq!(select_prompt_bloom_byte_length(120_000), Some(131_072));
        assert_eq!(select_prompt_bloom_byte_length(120_001), None);
        let uuids = ["u1", "u2", "emoji-🚀"];
        let bloom = build_prompt_uuid_bloom(uuids.iter().copied(), uuids.len()).unwrap();
        assert_eq!(bloom.hashes, 7);
        assert_eq!(bloom.count, 3);
        // 256 bytes -> ceil(256/3)*4 = 344 base64 chars
        assert_eq!(bloom.bits.len(), 344);
    }

    #[test]
    fn parse_prompt_time_physical_line_filters_match_ts() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let mut stack = Vec::new();

        // Standard user prompt with offset normalizes to UTC ISO-8601.
        match parse_prompt_time_physical_line(
            br#"{"uuid":"u1","parentUuid":null,"sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/ws","type":"user","timestamp":"2026-12-09T10:00:00+08:00"}"#,
            sid,
            true,
            &mut stack,
        ) {
            ParsedPromptLine::Record(rec, fo) => {
                assert_eq!(rec.last_user_prompt_at.as_deref(), Some("2026-12-09T02:00:00.000Z"));
                assert_ne!(rec.flags & PROMPT_FLAG_CONVERSATION, 0);
                assert_eq!(fo.unwrap().cwd.as_deref(), Some("/ws"));
            }
            _ => panic!("expected Record"),
        }

        // forkedFrom / agentId present even with null excludes prompt timestamp.
        for extra in [
            r#","forkedFrom":null"#,
            r#","agentId":null"#,
            r#","isSidechain":true"#,
            r#","provenance":"cron""#,
            r#","provenance":null"#,
            r#","subtype":"cron""#,
        ] {
            let line = format!(
                r#"{{"uuid":"u2","parentUuid":"u1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"{extra}}}"#
            );
            match parse_prompt_time_physical_line(line.as_bytes(), sid, false, &mut stack) {
                ParsedPromptLine::Record(rec, _) => {
                    assert_eq!(rec.last_user_prompt_at, None, "must exclude for {extra}");
                }
                _ => panic!("expected Record for {extra}"),
            }
        }

        // Allowed subtypes, real_user provenance, and isSidechain:false keep prompt timestamp.
        for extra in [
            r#","isSidechain":false"#,
            r#","provenance":"real_user""#,
            r#","subtype":"mid_turn_user_message""#,
            r#","subtype":"realtime_message""#,
            r#","subtype":"agent_mention""#,
            r#","subtype":null"#,
        ] {
            let line = format!(
                r#"{{"uuid":"u3","parentUuid":"u1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"{extra}}}"#
            );
            match parse_prompt_time_physical_line(line.as_bytes(), sid, false, &mut stack) {
                ParsedPromptLine::Record(rec, _) => {
                    assert_eq!(
                        rec.last_user_prompt_at.as_deref(),
                        Some("2026-12-09T02:00:00.000Z"),
                        "must include for {extra}"
                    );
                }
                _ => panic!("expected Record for {extra}"),
            }
        }

        // Non-envelope valid JSON skips; lone surrogate falls back.
        assert!(matches!(
            parse_prompt_time_physical_line(br#"{"foo":123}"#, sid, false, &mut stack),
            ParsedPromptLine::Skip
        ));
        assert!(matches!(
            parse_prompt_time_physical_line(
                br#"{"uuid":"\uD800","parentUuid":null,"sessionId":"11111111-1111-4111-8111-111111111111","type":"user"}"#,
                sid,
                false,
                &mut stack
            ),
            ParsedPromptLine::Fallback
        ));
    }

    #[test]
    fn scan_one_prompt_time_file_handles_rewind_reanchor_and_duplicate_uuid() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-prompt-time-unit-{}.jsonl",
            std::process::id()
        ));
        let sid = "22222222-2222-4222-8222-222222222222";
        let content = [
            format!(r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","cwd":"/proj","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}}"#),
            format!(r#"{{"uuid":"a1","parentUuid":"u1","sessionId":"{sid}","type":"assistant","timestamp":"2026-12-09T01:00:05.000Z"}}"#),
            format!(r#"{{"uuid":"u2","parentUuid":"a1","sessionId":"{sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"}}"#),
            // Duplicate uuid u1 later with newer timestamp must NOT overwrite first-wins node!
            format!(r#"{{"uuid":"u1","parentUuid":null,"sessionId":"{sid}","type":"user","timestamp":"2026-12-09T09:00:00.000Z"}}"#),
            // Rewind back to a1 (drops u2), then trailing custom_title re-anchor.
            format!(r#"{{"uuid":"a2","parentUuid":"a1","sessionId":"{sid}","type":"assistant"}}"#),
            format!(r#"{{"uuid":"t1","parentUuid":"a2","sessionId":"{sid}","type":"system","subtype":"custom_title"}}"#),
        ]
        .join("\n")
            + "\n";
        fs::write(&tmp, &content).unwrap();
        let req = PromptTimeScanRequest {
            key: "k1".to_string(),
            path: tmp.to_str().unwrap().to_string(),
            expected_session_id: sid.to_string(),
            expected_size: content.len() as u64,
            expected_dev: None,
            expected_ino: None,
        };
        let stop = AtomicBool::new(false);
        let outcome = scan_one_prompt_time_file(
            &req,
            DEFAULT_MAX_LINE_BYTES,
            DEFAULT_MAX_INDEX_BYTES,
            1,
            &stop,
            None,
        );
        let _ = fs::remove_file(&tmp);
        match outcome {
            FilePromptTimeOutcome::Ok {
                last_user_prompt_at,
                leaf_uuid,
                anchor_leaf_uuid,
                first_owner,
                prefix_sha256,
                prefix_uuid_bloom,
                ..
            } => {
                assert_eq!(last_user_prompt_at.as_deref(), Some("2026-12-09T01:00:00.000Z"));
                assert_eq!(leaf_uuid, "a2");
                assert_eq!(anchor_leaf_uuid.as_deref(), Some("t1"));
                assert_eq!(first_owner.session_id, sid);
                assert_eq!(first_owner.cwd.as_deref(), Some("/proj"));
                let mut h = Sha256::new();
                h.update(content.as_bytes());
                assert_eq!(prefix_sha256, hex_encode(&h.finalize()));
                assert_eq!(prefix_uuid_bloom.unwrap().count, 5);
            }
            _ => panic!("expected Ok"),
        }
    }
}
