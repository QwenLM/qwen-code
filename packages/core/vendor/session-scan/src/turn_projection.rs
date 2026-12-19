// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Native compact turn-projection reducer (`--collapse-turn-projection`).
//
// Executes the linear + metadata-reanchor turn/hook state machine inside Rust
// in a single pass alongside chunked SHA-256 hashing. Pass-through records
// (non-hook `ui_telemetry`, `tool_result`, `custom_title`, `session_source`,
// `attribution_snapshot`, superseded `assistant` turns, ignored `user`
// subtypes, etc.) are validated, chain-checked, and folded into the projection
// UUID Bloom in Rust without serializing them over stdout.
//
// Any fail-closed condition (malformed JSON, foreign session, managed header,
// fork, side_task, non-empty telemetry tombstones, duplicate UUID, Bloom hit,
// or non-linear branch/rewind) cancels parallel workers immediately and emits
// `{"version":1,"status":"fallback"}` so TypeScript falls back to the
// authoritative dense index builder with 100% semantic parity.

use std::collections::{HashMap, HashSet};
use std::fs::File;
#[cfg(not(unix))]
use std::io::Read;
use std::io::{self, BufRead, BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::atomic::AtomicUsize;
#[cfg(unix)]
use std::sync::{Arc, Mutex};

use crate::json::{
    a_decode_json_str, a_decode_json_str_cow_known, a_parse_u64_val, is_js_whitespace,
    p_parse_object_members_with_stack, p_skip_val_strict_with_stack, p_skip_ws,
    parse_strict_iso8601_ms, trim_js_line_bytes, write_json_str, BorrowedOrOwnedStr,
};
#[cfg(unix)]
use crate::platform::pread_at_unix;
use crate::platform::{open_regular_nofollow, read_chunk_exact_or_eof, SafeOpen};
use crate::prompt_time::{base64_encode, hash_uuid_32};
#[cfg(unix)]
use crate::prune::split_block_lines_on_64k_grid;
use crate::prune::{
    p_long_json_str_clearly_non_blank, prune_compact_turn_line, write_prune_hash_trailer,
    PruneError, PRUNE_READ_BUF_SIZE,
};
use crate::sha256::{is_valid_prefix_chunk_size, ChunkHashAccumulator, Sha256};
#[cfg(unix)]
use crate::thread_pool::parallel_workers;

const PROJECTION_UUID_BLOOM_MIN_BYTES: usize = 1024;
const PROJECTION_UUID_BLOOM_MAX_BYTES: usize = 2 * 1024 * 1024;
const PROJECTION_UUID_BLOOM_MAX_ITEMS: usize = 1_000_000;
const PROJECTION_UUID_BLOOM_HASHES: u8 = 14;

const TURN_RESULT_TEXT_MAX_CHARS: usize = 32_768;
const TURN_RESULT_ERROR_MESSAGE_MAX_CHARS: usize = 4_096;
const TURN_RESULT_ERROR_CODE_MAX_CHARS: usize = 256;
const TURN_RESULT_IDENTIFIER_MAX_CHARS: usize = 256;

const MAX_UNVERIFIED_START_TIME_CANDIDATES: usize = 16;

pub(crate) struct CollapseTurnProjectionOptions<'a> {
    pub(crate) start_offset: u64,
    pub(crate) end_offset: u64,
    pub(crate) max_line_bytes: usize,
    pub(crate) threads: usize,
    pub(crate) emit_hash: bool,
    pub(crate) chunk_only: bool,
    pub(crate) chunk_size: u64,
    pub(crate) initial_linear_midstate: Option<&'a str>,
    pub(crate) initial_tail_midstate: Option<&'a str>,
    pub(crate) expected_session_id: &'a str,
    pub(crate) initial_state_stdin: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct InitialTurnProjectionState {
    pub(crate) base_leaf: String,
    pub(crate) anchor_leaf: Option<String>,
    pub(crate) anchor_depth: usize,
    pub(crate) base_replay_length: usize,
    pub(crate) replay_length: usize,
    pub(crate) physical_record_count: usize,
    pub(crate) has_raw_start_time: bool,
    pub(crate) bloom_bytes: Vec<u8>,
    pub(crate) bloom_hashes: u8,
    pub(crate) bloom_count: usize,
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum RecordType {
    User,
    Assistant,
    ToolResult,
    System,
}

enum ParsedRecordKind {
    NonConversation,
    MetadataReanchor,
    PassThrough,
    UserCandidate(Vec<u8>),
    Assistant {
        is_preview_candidate: bool,
        is_realtime: bool,
        turn_result_prompt_id: Option<Box<str>>,
    },
    TurnResult(Box<str>),
    HookLifecycle(Box<str>),
}

struct ParsedRecord {
    offset: u64,
    length: usize,
    uuid: Box<str>,
    parent_uuid: Option<Box<str>>,
    timestamp: Option<Box<str>>,
    kind: ParsedRecordKind,
}

enum ParsedTurnLine {
    Skip,
    FailClosed,
    Record(ParsedRecord),
}

enum CollapsedEvent {
    User {
        offset: u64,
        length: usize,
        sequence: usize,
        position: usize,
        json: Vec<u8>,
    },
    Assistant {
        offset: u64,
        length: usize,
        sequence: usize,
        uuid: Box<str>,
        is_realtime: bool,
    },
    TurnResult(Box<str>),
}

enum ReducedBloom {
    Full {
        bits_b64: String,
        hashes: u8,
        count: usize,
    },
    DeltaBits {
        bits_b64: String,
        hashes: u8,
        count: usize,
    },
}

struct ReducedProjection {
    start_time_candidates: Vec<String>,
    base_leaf: String,
    anchor_leaf: Option<String>,
    anchor_depth: usize,
    base_replay_length: usize,
    replay_length: usize,
    physical_record_count: usize,
    delta_physical_count: usize,
    events: Vec<CollapsedEvent>,
    hooks: Vec<(Box<str>, String)>,
    bloom: Option<ReducedBloom>,
}

fn is_valid_projection_bloom_byte_length(len: usize) -> bool {
    len >= PROJECTION_UUID_BLOOM_MIN_BYTES
        && len <= PROJECTION_UUID_BLOOM_MAX_BYTES
        && (len & (len - 1)) == 0
}

fn select_projection_bloom_byte_length(expected_items: usize) -> Option<usize> {
    if expected_items > PROJECTION_UUID_BLOOM_MAX_ITEMS {
        return None;
    }
    let target_items = expected_items
        .saturating_mul(2)
        .max(expected_items.saturating_add(4096))
        .min(PROJECTION_UUID_BLOOM_MAX_ITEMS);
    // Exact integer equivalent of Math.ceil(target_items * 2.5).
    let target_bytes = (target_items.saturating_mul(5).saturating_add(1)) / 2;
    let mut bytes = PROJECTION_UUID_BLOOM_MIN_BYTES;
    while bytes < target_bytes && bytes < PROJECTION_UUID_BLOOM_MAX_BYTES {
        bytes <<= 1;
    }
    Some(bytes)
}

#[inline]
fn bloom_may_contain(bytes: &[u8], hashes: u8, uuid: &str) -> bool {
    let mask = ((bytes.len() << 3) - 1) as u32;
    let h1 = hash_uuid_32(uuid, 0x811c_9dc5);
    let h2 = hash_uuid_32(uuid, 0x9e37_79b1) | 1;
    for i in 0..(hashes as u32) {
        let bit = (h1.wrapping_add(i.wrapping_mul(h2)) & mask) as usize;
        if (bytes[bit >> 3] & (1u8 << (bit & 7))) == 0 {
            return false;
        }
    }
    true
}

#[inline]
fn bloom_add_uuid(bytes: &mut [u8], hashes: u8, uuid: &str) {
    let mask = ((bytes.len() << 3) - 1) as u32;
    let h1 = hash_uuid_32(uuid, 0x811c_9dc5);
    let h2 = hash_uuid_32(uuid, 0x9e37_79b1) | 1;
    for i in 0..(hashes as u32) {
        let bit = (h1.wrapping_add(i.wrapping_mul(h2)) & mask) as usize;
        bytes[bit >> 3] |= 1u8 << (bit & 7);
    }
}

#[inline]
fn bloom_collect_new_bits(base_bytes: &mut [u8], hashes: u8, uuid: &str, out: &mut Vec<u32>) {
    let mask = ((base_bytes.len() << 3) - 1) as u32;
    let h1 = hash_uuid_32(uuid, 0x811c_9dc5);
    let h2 = hash_uuid_32(uuid, 0x9e37_79b1) | 1;
    for i in 0..(hashes as u32) {
        let bit = h1.wrapping_add(i.wrapping_mul(h2)) & mask;
        let idx = bit as usize;
        if (base_bytes[idx >> 3] & (1u8 << (idx & 7))) == 0 {
            base_bytes[idx >> 3] |= 1u8 << (idx & 7);
            if out.len() * 3 < base_bytes.len() {
                out.push(bit);
            }
        }
    }
}

fn base64_decode_strict(input: &str) -> Option<Vec<u8>> {
    let b = input.as_bytes();
    if b.len() % 4 != 0 {
        return None;
    }
    if b.is_empty() {
        return Some(Vec::new());
    }
    let val = |c: u8| -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((b.len() / 4) * 3);
    let chunks = b.len() / 4;
    for ci in 0..chunks {
        let base = ci * 4;
        let is_last = ci + 1 == chunks;
        let c0 = b[base];
        let c1 = b[base + 1];
        let c2 = b[base + 2];
        let c3 = b[base + 3];
        let v0 = val(c0)?;
        let v1 = val(c1)?;
        if c2 == b'=' {
            if !is_last || c3 != b'=' || (v1 & 0x0f) != 0 {
                return None;
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else if c3 == b'=' {
            if !is_last {
                return None;
            }
            let v2 = val(c2)?;
            if (v2 & 0x03) != 0 {
                return None;
            }
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
        } else {
            let v2 = val(c2)?;
            let v3 = val(c3)?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
            out.push((v2 << 6) | v3);
        }
    }
    Some(out)
}

#[inline]
fn encode_varint_u64(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let mut byte = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
            out.push(byte);
        } else {
            out.push(byte);
            break;
        }
    }
}

#[inline]
fn hex_nibble_lower(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

/// Parses a strictly lowercase canonical hyphenated UUID (`8-4-4-4-12`) into
/// 16 raw bytes so round-tripping through lowercase hex is byte-for-byte exact.
fn parse_canonical_lowercase_uuid(s: &str) -> Option<[u8; 16]> {
    let b = s.as_bytes();
    if b.len() != 36 || b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return None;
    }
    let mut out = [0u8; 16];
    let mut bi = 0usize;
    let mut oi = 0usize;
    while oi < 16 {
        if matches!(bi, 8 | 13 | 18 | 23) {
            bi += 1;
        }
        let hi = hex_nibble_lower(b[bi])?;
        let lo = hex_nibble_lower(b[bi + 1])?;
        out[oi] = (hi << 4) | lo;
        bi += 2;
        oi += 1;
    }
    Some(out)
}

fn encode_hook_group_packed(records: &[(Box<str>, u64, usize, usize)]) -> String {
    let mut raw = Vec::with_capacity(records.len() * 22);
    let mut prev_offset = 0u64;
    let mut prev_seq = 0u64;
    let mut first = true;
    for (uuid, offset, length, sequence) in records {
        if let Some(uuid_bytes) = parse_canonical_lowercase_uuid(uuid) {
            raw.push(0u8);
            raw.extend_from_slice(&uuid_bytes);
        } else {
            raw.push(1u8);
            let ub = uuid.as_bytes();
            encode_varint_u64(ub.len() as u64, &mut raw);
            raw.extend_from_slice(ub);
        }
        let seq_u64 = *sequence as u64;
        let delta_off = if first {
            *offset
        } else {
            *offset - prev_offset
        };
        let delta_seq = if first { seq_u64 } else { seq_u64 - prev_seq };
        encode_varint_u64(delta_off, &mut raw);
        encode_varint_u64(*length as u64, &mut raw);
        encode_varint_u64(delta_seq, &mut raw);
        prev_offset = *offset;
        prev_seq = seq_u64;
        first = false;
    }
    base64_encode(&raw)
}

fn encode_bloom_delta_bits(sorted_bits: &[u32]) -> String {
    let mut raw = Vec::with_capacity(sorted_bits.len() * 2);
    let mut prev = 0u64;
    let mut first = true;
    for &bit in sorted_bits {
        let b = bit as u64;
        let delta = if first { b } else { b - prev };
        encode_varint_u64(delta, &mut raw);
        prev = b;
        first = false;
    }
    base64_encode(&raw)
}

fn parse_initial_state_json(line: &[u8]) -> io::Result<InitialTurnProjectionState> {
    let invalid = |msg: &str| io::Error::new(io::ErrorKind::InvalidInput, msg);
    let mut members: Vec<(&[u8], &[u8])> = Vec::with_capacity(12);
    let mut stack: Vec<bool> = Vec::new();
    p_parse_object_members_with_stack(line, &mut members, &mut stack)
        .ok_or_else(|| invalid("invalid initial state JSON"))?;

    let mut version: Option<u64> = None;
    let mut base_leaf: Option<String> = None;
    let mut anchor_leaf: Option<Option<String>> = None;
    let mut anchor_depth: Option<u64> = None;
    let mut base_replay_length: Option<u64> = None;
    let mut replay_length: Option<u64> = None;
    let mut physical_record_count: Option<u64> = None;
    let mut has_raw_start_time: Option<bool> = None;
    let mut bloom_raw: Option<&[u8]> = None;

    for &(k, v) in &members {
        match k {
            b"version" => version = a_parse_u64_val(v),
            b"baseLeaf" => base_leaf = a_decode_json_str(v),
            b"anchorLeaf" => {
                if v == b"null" {
                    anchor_leaf = Some(None);
                } else {
                    let s = a_decode_json_str(v)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| invalid("invalid anchorLeaf"))?;
                    anchor_leaf = Some(Some(s));
                }
            }
            b"anchorDepth" => anchor_depth = a_parse_u64_val(v),
            b"baseReplayLength" => base_replay_length = a_parse_u64_val(v),
            b"replayLength" => replay_length = a_parse_u64_val(v),
            b"physicalRecordCount" => physical_record_count = a_parse_u64_val(v),
            b"hasRawStartTime" => match v {
                b"true" => has_raw_start_time = Some(true),
                b"false" => has_raw_start_time = Some(false),
                _ => return Err(invalid("invalid hasRawStartTime")),
            },
            b"bloom" => bloom_raw = Some(v),
            _ => return Err(invalid("unexpected initial state field")),
        }
    }

    if version != Some(1) {
        return Err(invalid("unsupported initial state version"));
    }
    let base_leaf = base_leaf.ok_or_else(|| invalid("missing baseLeaf"))?;
    let anchor_leaf = anchor_leaf.ok_or_else(|| invalid("missing anchorLeaf"))?;
    let anchor_depth = anchor_depth
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| invalid("missing anchorDepth"))?;
    let base_replay_length = base_replay_length
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| invalid("missing baseReplayLength"))?;
    let replay_length = replay_length
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| invalid("missing replayLength"))?;
    let physical_record_count = physical_record_count
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| invalid("missing physicalRecordCount"))?;
    let has_raw_start_time =
        has_raw_start_time.ok_or_else(|| invalid("missing hasRawStartTime"))?;
    let bloom_obj = bloom_raw.ok_or_else(|| invalid("missing bloom"))?;

    let mut bloom_members: Vec<(&[u8], &[u8])> = Vec::with_capacity(4);
    p_parse_object_members_with_stack(bloom_obj, &mut bloom_members, &mut stack)
        .ok_or_else(|| invalid("invalid bloom object"))?;
    let mut bits_str: Option<String> = None;
    let mut hashes: Option<u64> = None;
    let mut count: Option<u64> = None;
    for &(k, v) in &bloom_members {
        match k {
            b"bits" => bits_str = a_decode_json_str(v),
            b"hashes" => hashes = a_parse_u64_val(v),
            b"count" => count = a_parse_u64_val(v),
            _ => return Err(invalid("unexpected bloom field")),
        }
    }
    let bits_str = bits_str
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("missing bloom bits"))?;
    let bloom_bytes =
        base64_decode_strict(&bits_str).ok_or_else(|| invalid("invalid bloom base64"))?;
    if !is_valid_projection_bloom_byte_length(bloom_bytes.len()) {
        return Err(invalid("invalid bloom byte length"));
    }
    let bloom_hashes = hashes
        .filter(|&h| (1..=32).contains(&h))
        .map(|h| h as u8)
        .ok_or_else(|| invalid("invalid bloom hashes"))?;
    let bloom_count = count
        .and_then(|c| usize::try_from(c).ok())
        .filter(|&c| {
            c <= PROJECTION_UUID_BLOOM_MAX_ITEMS
                && c.saturating_mul(12) <= bloom_bytes.len().saturating_mul(8)
        })
        .ok_or_else(|| invalid("invalid bloom count"))?;

    Ok(InitialTurnProjectionState {
        base_leaf,
        anchor_leaf,
        anchor_depth,
        base_replay_length,
        replay_length,
        physical_record_count,
        has_raw_start_time,
        bloom_bytes,
        bloom_hashes,
        bloom_count,
    })
}

fn parse_initial_state_from_reader<R: BufRead>(
    mut reader: R,
) -> io::Result<InitialTurnProjectionState> {
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "missing initial state on stdin",
        ));
    }
    parse_initial_state_json(trimmed.as_bytes())
}

fn read_initial_state_from_stdin() -> io::Result<InitialTurnProjectionState> {
    let stdin = io::stdin();
    parse_initial_state_from_reader(stdin.lock())
}

#[inline]
fn is_non_conversation_system_subtype(subtype: Option<&str>) -> bool {
    matches!(
        subtype,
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
    )
}

#[inline]
fn is_ignored_user_subtype(subtype: Option<&str>) -> bool {
    matches!(
        subtype,
        Some(
            "goal_runtime"
                | "notification"
                | "mid_turn_user_message"
                | "agent_mention"
                | "agent_message"
        )
    )
}

#[inline]
fn parse_json_finite_f64(raw: &[u8]) -> Option<f64> {
    if !matches!(raw.first(), Some(b'-' | b'0'..=b'9')) {
        return None;
    }
    std::str::from_utf8(raw)
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

/// Counts exact UTF-16 code units of a validated JSON string literal without
/// allocating, matching JS `String.prototype.length` even for lone surrogates.
fn json_str_utf16_len(raw: &[u8]) -> Option<usize> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    let inner = &raw[1..raw.len() - 1];
    std::str::from_utf8(inner).ok()?;
    let mut i = 0usize;
    let mut units = 0usize;
    while i < inner.len() {
        let c = inner[i];
        if c == b'\\' {
            if i + 1 < inner.len() && inner[i + 1] == b'u' {
                units += 1;
                i += 6;
            } else {
                units += 1;
                i += 2;
            }
        } else if c < 0x80 {
            units += 1;
            i += 1;
        } else if c < 0xE0 {
            units += 1;
            i += 2;
        } else if c < 0xF0 {
            units += 1;
            i += 3;
        } else {
            units += 2;
            i += 4;
        }
    }
    Some(units)
}

/// Checks whether a JSON array contains at least one non-empty string element,
/// mirroring `readDeletedTelemetryIds(record, field)?.length > 0`.
fn deleted_telemetry_array_has_non_empty_id(val: &[u8], stack: &mut Vec<bool>) -> Result<bool, ()> {
    if val.first() != Some(&b'[') {
        return Ok(false);
    }
    let mut i = p_skip_ws(val, 1);
    if i >= val.len() {
        return Err(());
    }
    if val[i] == b']' {
        return Ok(false);
    }
    loop {
        let ve = p_skip_val_strict_with_stack(val, i, stack).ok_or(())?;
        let elem = &val[i..ve];
        if elem.first() == Some(&b'"') {
            let len = json_str_utf16_len(elem).ok_or(())?;
            if len > 0 {
                return Ok(true);
            }
        }
        i = p_skip_ws(val, ve);
        if i >= val.len() {
            return Err(());
        }
        match val[i] {
            b',' => i = p_skip_ws(val, i + 1),
            b']' => return Ok(false),
            _ => return Err(()),
        }
    }
}

#[inline]
fn decode_json_str_cow<'a>(raw: &'a [u8]) -> Option<BorrowedOrOwnedStr<'a>> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    let has_esc = raw[1..raw.len() - 1].contains(&b'\\');
    a_decode_json_str_cow_known(raw, has_esc)
}

fn session_source_is_side_task<'a>(
    sp_val: &'a [u8],
    sub_members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> Result<bool, ()> {
    if sp_val.first() != Some(&b'{') {
        return Ok(false);
    }
    p_parse_object_members_with_stack(sp_val, sub_members, stack).ok_or(())?;
    for &(k, v) in sub_members.iter() {
        if k == b"sourceType" {
            if v.first() != Some(&b'"') {
                return Ok(false);
            }
            let decoded = decode_json_str_cow(v).ok_or(())?;
            return Ok(decoded.as_str() == "side_task");
        }
    }
    Ok(false)
}

fn is_assistant_preview_candidate<'a>(
    msg_val: &'a [u8],
    sub_members: &mut Vec<(&'a [u8], &'a [u8])>,
    part_members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> Result<bool, ()> {
    if msg_val.first() != Some(&b'{') {
        return Ok(false);
    }
    p_parse_object_members_with_stack(msg_val, sub_members, stack).ok_or(())?;
    let Some(parts_val) = sub_members
        .iter()
        .find(|(k, _)| *k == b"parts")
        .map(|(_, v)| *v)
    else {
        return Ok(false);
    };
    if parts_val.first() != Some(&b'[') {
        return Ok(false);
    }
    let mut i = p_skip_ws(parts_val, 1);
    if i >= parts_val.len() {
        return Err(());
    }
    if parts_val[i] == b']' {
        return Ok(false);
    }
    loop {
        let ve = p_skip_val_strict_with_stack(parts_val, i, stack).ok_or(())?;
        let part = &parts_val[i..ve];
        if part.first() == Some(&b'{') {
            p_parse_object_members_with_stack(part, part_members, stack).ok_or(())?;
            let mut is_thought = false;
            let mut text_val: Option<&[u8]> = None;
            for &(pk, pv) in part_members.iter() {
                if pk == b"thought" && pv == b"true" {
                    is_thought = true;
                    break;
                }
                if pk == b"text" && pv.first() == Some(&b'"') {
                    text_val = Some(pv);
                }
            }
            if !is_thought {
                if let Some(tv) = text_val {
                    if p_long_json_str_clearly_non_blank(tv) {
                        return Ok(true);
                    }
                    match a_decode_json_str(tv) {
                        Some(s) => {
                            if s.chars().any(|c| !is_js_whitespace(c)) {
                                return Ok(true);
                            }
                        }
                        None => {
                            // A lone surrogate inside a valid JSON string is non-whitespace in JS.
                            return Ok(true);
                        }
                    }
                }
            }
        }
        i = p_skip_ws(parts_val, ve);
        if i >= parts_val.len() {
            return Err(());
        }
        match parts_val[i] {
            b',' => i = p_skip_ws(parts_val, i + 1),
            b']' => return Ok(false),
            _ => return Err(()),
        }
    }
}

enum ValidationOutcome<T> {
    Valid(T),
    Invalid,
    Ambiguous,
}

/// Returns `Some(true)` if valid, `Some(false)` if invalid, `None` if ambiguous (invalid UTF-8).
#[inline]
fn check_tr_str_len(v: &[u8], min: usize, max: usize) -> Option<bool> {
    if v.first() != Some(&b'"') {
        return Some(false);
    }
    let len = json_str_utf16_len(v)?;
    Some(len >= min && len <= max)
}

/// Validates `isTurnResultRecordPayload` from `chatRecordingService.ts` and
/// returns the validated `promptId`.
fn validate_turn_result_payload<'a>(
    sp_val: &'a [u8],
    sub_members: &mut Vec<(&'a [u8], &'a [u8])>,
    err_members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> ValidationOutcome<Box<str>> {
    if sp_val.first() != Some(&b'{') {
        return ValidationOutcome::Invalid;
    }
    if p_parse_object_members_with_stack(sp_val, sub_members, stack).is_none() {
        return ValidationOutcome::Ambiguous;
    }
    let mut prompt_id_raw: Option<&[u8]> = None;
    let mut state_str: Option<String> = None;
    let mut ended_at_valid = false;
    let mut has_cancelled_at = false;
    let mut has_cancel_reason = false;
    let mut cancel_reason_is_user = false;
    let mut result_truncated: Option<bool> = None;
    let mut has_result_code = false;
    let mut result_code_is_truncated = false;
    let mut error_val: Option<&[u8]> = None;

    for &(k, v) in sub_members.iter() {
        match k {
            b"promptId" => match check_tr_str_len(v, 1, TURN_RESULT_IDENTIFIER_MAX_CHARS) {
                Some(true) => prompt_id_raw = Some(v),
                Some(false) => return ValidationOutcome::Invalid,
                None => return ValidationOutcome::Ambiguous,
            },
            b"state" => {
                if v.first() != Some(&b'"') {
                    return ValidationOutcome::Invalid;
                }
                let Some(s) = a_decode_json_str(v) else {
                    return ValidationOutcome::Invalid;
                };
                if !matches!(s.as_str(), "completed" | "cancelled" | "error") {
                    return ValidationOutcome::Invalid;
                }
                state_str = Some(s);
            }
            b"endedAt" => {
                if parse_json_finite_f64(v).is_none() {
                    return ValidationOutcome::Invalid;
                }
                ended_at_valid = true;
            }
            b"stopReason" | b"originatorClientId" => {
                match check_tr_str_len(v, 0, TURN_RESULT_IDENTIFIER_MAX_CHARS) {
                    Some(true) => {}
                    Some(false) => return ValidationOutcome::Invalid,
                    None => return ValidationOutcome::Ambiguous,
                }
            }
            b"startedAt" => {
                if parse_json_finite_f64(v).is_none() {
                    return ValidationOutcome::Invalid;
                }
            }
            b"cancelledAt" => {
                if parse_json_finite_f64(v).is_none() {
                    return ValidationOutcome::Invalid;
                }
                has_cancelled_at = true;
            }
            b"cancelReason" => {
                has_cancel_reason = true;
                if v.first() != Some(&b'"') {
                    return ValidationOutcome::Invalid;
                }
                cancel_reason_is_user = a_decode_json_str(v).as_deref() == Some("user");
            }
            b"promptText" | b"resultText" => {
                match check_tr_str_len(v, 0, TURN_RESULT_TEXT_MAX_CHARS) {
                    Some(true) => {}
                    Some(false) => return ValidationOutcome::Invalid,
                    None => return ValidationOutcome::Ambiguous,
                }
            }
            b"promptTextTruncated" => {
                if v != b"true" && v != b"false" {
                    return ValidationOutcome::Invalid;
                }
            }
            b"resultTruncated" => match v {
                b"true" => result_truncated = Some(true),
                b"false" => result_truncated = Some(false),
                _ => return ValidationOutcome::Invalid,
            },
            b"resultCode" => {
                has_result_code = true;
                if v.first() != Some(&b'"') {
                    return ValidationOutcome::Invalid;
                }
                result_code_is_truncated =
                    a_decode_json_str(v).as_deref() == Some("RESULT_TEXT_TRUNCATED");
            }
            b"error" => {
                error_val = Some(v);
            }
            _ => {}
        }
    }

    let (Some(pid_raw), Some(state)) = (prompt_id_raw, state_str.as_deref()) else {
        return ValidationOutcome::Invalid;
    };
    if !ended_at_valid {
        return ValidationOutcome::Invalid;
    }
    if has_cancel_reason && (!cancel_reason_is_user || state != "cancelled" || !has_cancelled_at) {
        return ValidationOutcome::Invalid;
    }
    if has_result_code && (!result_code_is_truncated || result_truncated != Some(true)) {
        return ValidationOutcome::Invalid;
    }
    match error_val {
        None => {
            if state == "error" {
                return ValidationOutcome::Invalid;
            }
        }
        Some(ev) => {
            if state != "error" || ev.first() != Some(&b'{') {
                return ValidationOutcome::Invalid;
            }
            if p_parse_object_members_with_stack(ev, err_members, stack).is_none() {
                return ValidationOutcome::Ambiguous;
            }
            let mut has_message = false;
            for &(ek, ev_v) in err_members.iter() {
                match ek {
                    b"message" => {
                        match check_tr_str_len(ev_v, 1, TURN_RESULT_ERROR_MESSAGE_MAX_CHARS) {
                            Some(true) => has_message = true,
                            Some(false) => return ValidationOutcome::Invalid,
                            None => return ValidationOutcome::Ambiguous,
                        }
                    }
                    b"code" => match check_tr_str_len(ev_v, 1, TURN_RESULT_ERROR_CODE_MAX_CHARS) {
                        Some(true) => {}
                        Some(false) => return ValidationOutcome::Invalid,
                        None => return ValidationOutcome::Ambiguous,
                    },
                    b"messageTruncated" | b"codeTruncated" => {
                        if ev_v != b"true" && ev_v != b"false" {
                            return ValidationOutcome::Invalid;
                        }
                    }
                    _ => {}
                }
            }
            if !has_message {
                return ValidationOutcome::Invalid;
            }
        }
    }

    match a_decode_json_str(pid_raw) {
        Some(pid) => ValidationOutcome::Valid(pid.into_boxed_str()),
        None => ValidationOutcome::Ambiguous,
    }
}

/// Validates `parseHookLifecycle(record.systemPayload?.uiEvent)` and checks
/// `hook.sessionId === expected_session_id`.
fn extract_hook_lifecycle_prompt_id<'a>(
    sp_val: &'a [u8],
    expected_session_id: &str,
    sub_members: &mut Vec<(&'a [u8], &'a [u8])>,
    ev_members: &mut Vec<(&'a [u8], &'a [u8])>,
    stack: &mut Vec<bool>,
) -> ValidationOutcome<Box<str>> {
    if sp_val.first() != Some(&b'{') {
        return ValidationOutcome::Invalid;
    }
    if p_parse_object_members_with_stack(sp_val, sub_members, stack).is_none() {
        return ValidationOutcome::Ambiguous;
    }
    let Some(ui_ev) = sub_members
        .iter()
        .find(|(k, _)| *k == b"uiEvent")
        .map(|(_, v)| *v)
    else {
        return ValidationOutcome::Invalid;
    };
    if ui_ev.first() != Some(&b'{') {
        return ValidationOutcome::Invalid;
    }
    if p_parse_object_members_with_stack(ui_ev, ev_members, stack).is_none() {
        return ValidationOutcome::Ambiguous;
    }

    let mut v_is_one = false;
    let mut kind_is_hook = false;
    let mut agent_id_is_null = false;
    let mut exec_id: Option<&[u8]> = None;
    let mut runtime_id: Option<&[u8]> = None;
    let mut session_id: Option<&[u8]> = None;
    let mut prompt_id: Option<&[u8]> = None;
    let mut event_name: Option<&[u8]> = None;
    let mut name: Option<&[u8]> = None;
    let mut hook_type: Option<&[u8]> = None;
    let mut source: Option<&[u8]> = None;
    let mut started_at: Option<f64> = None;
    let mut phase: Option<&[u8]> = None;
    let mut dispatched_at: Option<f64> = None;
    let mut dispatch_duration_ms: Option<f64> = None;
    let mut ended_at: Option<f64> = None;
    let mut duration_ms: Option<f64> = None;
    let mut outcome: Option<&[u8]> = None;
    let mut exit_code_raw: Option<&[u8]> = None;

    for &(k, v) in ev_members.iter() {
        match k {
            b"v" => v_is_one = parse_json_finite_f64(v) == Some(1.0),
            b"kind" => {
                if v == b"\"hook\"" {
                    kind_is_hook = true;
                } else if v.first() == Some(&b'"') && v.contains(&b'\\') {
                    kind_is_hook = a_decode_json_str(v).as_deref() == Some("hook");
                }
            }
            b"agentId" => agent_id_is_null = v == b"null",
            b"executionId" => exec_id = Some(v),
            b"runtimeId" => runtime_id = Some(v),
            b"sessionId" => session_id = Some(v),
            b"promptId" => prompt_id = Some(v),
            b"eventName" => event_name = Some(v),
            b"name" => name = Some(v),
            b"hookType" => hook_type = Some(v),
            b"source" => source = Some(v),
            b"startedAt" => started_at = parse_json_finite_f64(v).filter(|&n| n >= 0.0),
            b"phase" => phase = Some(v),
            b"dispatchedAt" => dispatched_at = parse_json_finite_f64(v).filter(|&n| n >= 0.0),
            b"dispatchDurationMs" => {
                dispatch_duration_ms = parse_json_finite_f64(v).filter(|&n| n >= 0.0);
            }
            b"endedAt" => ended_at = parse_json_finite_f64(v).filter(|&n| n >= 0.0),
            b"durationMs" => duration_ms = parse_json_finite_f64(v).filter(|&n| n >= 0.0),
            b"outcome" => outcome = Some(v),
            b"exitCode" => exit_code_raw = Some(v),
            _ => {}
        }
    }

    if !v_is_one || !kind_is_hook || !agent_id_is_null {
        return ValidationOutcome::Invalid;
    }

    let check_non_blank_str = |opt: Option<&'a [u8]>| -> ValidationOutcome<BorrowedOrOwnedStr<'a>> {
        let Some(raw) = opt else {
            return ValidationOutcome::Invalid;
        };
        if raw.first() != Some(&b'"') {
            return ValidationOutcome::Invalid;
        }
        let Some(s) = decode_json_str_cow(raw) else {
            return ValidationOutcome::Ambiguous;
        };
        if s.as_str().trim_matches(is_js_whitespace).is_empty() {
            return ValidationOutcome::Invalid;
        }
        ValidationOutcome::Valid(s)
    };

    for opt in [exec_id, runtime_id, event_name, name] {
        match check_non_blank_str(opt) {
            ValidationOutcome::Valid(_) => {}
            ValidationOutcome::Invalid => return ValidationOutcome::Invalid,
            ValidationOutcome::Ambiguous => return ValidationOutcome::Ambiguous,
        }
    }
    let hook_sid = match check_non_blank_str(session_id) {
        ValidationOutcome::Valid(s) => s,
        ValidationOutcome::Invalid => return ValidationOutcome::Invalid,
        ValidationOutcome::Ambiguous => return ValidationOutcome::Ambiguous,
    };
    let hook_pid = match check_non_blank_str(prompt_id) {
        ValidationOutcome::Valid(s) => s,
        ValidationOutcome::Invalid => return ValidationOutcome::Invalid,
        ValidationOutcome::Ambiguous => return ValidationOutcome::Ambiguous,
    };

    let Some(ht_str) = hook_type.and_then(decode_json_str_cow) else {
        return ValidationOutcome::Invalid;
    };
    if !matches!(ht_str.as_str(), "command" | "http" | "function" | "prompt") {
        return ValidationOutcome::Invalid;
    }
    let Some(src_str) = source.and_then(decode_json_str_cow) else {
        return ValidationOutcome::Invalid;
    };
    if !matches!(
        src_str.as_str(),
        "system" | "user" | "project" | "extensions" | "session" | "unknown"
    ) {
        return ValidationOutcome::Invalid;
    }
    let Some(started) = started_at else {
        return ValidationOutcome::Invalid;
    };
    let Some(phase_str) = phase.and_then(decode_json_str_cow) else {
        return ValidationOutcome::Invalid;
    };
    match phase_str.as_str() {
        "started" => {}
        "dispatched" => {
            let (Some(disp), Some(_)) = (dispatched_at, dispatch_duration_ms) else {
                return ValidationOutcome::Invalid;
            };
            if disp < started {
                return ValidationOutcome::Invalid;
            }
        }
        "ended" => {
            let (Some(ended), Some(_)) = (ended_at, duration_ms) else {
                return ValidationOutcome::Invalid;
            };
            if ended < started {
                return ValidationOutcome::Invalid;
            }
            let Some(out_str) = outcome.and_then(decode_json_str_cow) else {
                return ValidationOutcome::Invalid;
            };
            if !matches!(
                out_str.as_str(),
                "success" | "blocked" | "error" | "timeout" | "cancelled"
            ) {
                return ValidationOutcome::Invalid;
            }
            if let Some(ec_raw) = exit_code_raw {
                let Some(ec) = parse_json_finite_f64(ec_raw) else {
                    return ValidationOutcome::Invalid;
                };
                if ec.fract() != 0.0 || ec.abs() > 9_007_199_254_740_991.0 {
                    return ValidationOutcome::Invalid;
                }
            }
        }
        _ => return ValidationOutcome::Invalid,
    }

    if hook_sid.as_str() != expected_session_id {
        return ValidationOutcome::Invalid;
    }
    ValidationOutcome::Valid(hook_pid.as_str().to_owned().into_boxed_str())
}

struct ParseScratch<'a> {
    members: Vec<(&'a [u8], &'a [u8])>,
    sub_members: Vec<(&'a [u8], &'a [u8])>,
    aux_members: Vec<(&'a [u8], &'a [u8])>,
    stack: Vec<bool>,
}

impl<'a> ParseScratch<'a> {
    fn new() -> Self {
        Self {
            members: Vec::with_capacity(24),
            sub_members: Vec::with_capacity(16),
            aux_members: Vec::with_capacity(16),
            stack: Vec::with_capacity(32),
        }
    }
}

fn parse_turn_physical_line<'a>(
    raw_before_lf: &'a [u8],
    line_offset: u64,
    max_line_bytes: usize,
    expected_session_id: &str,
    need_timestamp: &mut bool,
    scratch: &mut ParseScratch<'a>,
) -> Result<ParsedTurnLine, PruneError> {
    if raw_before_lf.len() > max_line_bytes {
        return Err(PruneError::LineTooLarge(raw_before_lf.len()));
    }
    let line_no_cr = raw_before_lf.strip_suffix(b"\r").unwrap_or(raw_before_lf);
    let line_len = line_no_cr.len();
    let Some(trimmed) = trim_js_line_bytes(line_no_cr) else {
        return Ok(ParsedTurnLine::Skip);
    };
    if p_parse_object_members_with_stack(trimmed, &mut scratch.members, &mut scratch.stack)
        .is_none()
    {
        return Ok(ParsedTurnLine::FailClosed);
    }

    let mut uuid_raw: Option<&'a [u8]> = None;
    let mut parent_raw: Option<&'a [u8]> = None;
    let mut session_id_raw: Option<&'a [u8]> = None;
    let mut type_raw: Option<&'a [u8]> = None;
    let mut subtype_raw: Option<&'a [u8]> = None;
    let mut timestamp_raw: Option<&'a [u8]> = None;
    let mut message_raw: Option<&'a [u8]> = None;
    let mut system_payload_raw: Option<&'a [u8]> = None;
    let mut del_prompt_raw: Option<&'a [u8]> = None;
    let mut del_agent_raw: Option<&'a [u8]> = None;
    let mut has_forked_from = false;

    for &(k, v) in &scratch.members {
        match k {
            b"uuid" => uuid_raw = Some(v),
            b"parentUuid" => parent_raw = Some(v),
            b"sessionId" => session_id_raw = Some(v),
            b"type" => type_raw = Some(v),
            b"subtype" => subtype_raw = Some(v),
            b"timestamp" => timestamp_raw = Some(v),
            b"message" => message_raw = Some(v),
            b"systemPayload" => system_payload_raw = Some(v),
            b"forkedFrom" => has_forked_from = true,
            b"deletedTelemetryPromptIds" => del_prompt_raw = Some(v),
            b"deletedTelemetryAgentLaunchIds" => del_agent_raw = Some(v),
            _ => {}
        }
    }

    if has_forked_from {
        return Ok(ParsedTurnLine::FailClosed);
    }
    let Some(uuid_cow) = uuid_raw.and_then(decode_json_str_cow) else {
        return Ok(ParsedTurnLine::FailClosed);
    };
    if uuid_cow.as_str().is_empty() {
        return Ok(ParsedTurnLine::FailClosed);
    }
    let parent_uuid = match parent_raw {
        Some(b"null") => None,
        Some(v) => match decode_json_str_cow(v) {
            Some(s) => Some(s.as_str().to_owned().into_boxed_str()),
            None => return Ok(ParsedTurnLine::FailClosed),
        },
        None => return Ok(ParsedTurnLine::FailClosed),
    };
    let Some(sid_cow) = session_id_raw.and_then(decode_json_str_cow) else {
        return Ok(ParsedTurnLine::FailClosed);
    };
    if sid_cow.as_str() != expected_session_id {
        return Ok(ParsedTurnLine::FailClosed);
    }
    let Some(typ_cow) = type_raw.and_then(decode_json_str_cow) else {
        return Ok(ParsedTurnLine::FailClosed);
    };
    let record_type = match typ_cow.as_str() {
        "user" => RecordType::User,
        "assistant" => RecordType::Assistant,
        "tool_result" => RecordType::ToolResult,
        "system" => RecordType::System,
        _ => return Ok(ParsedTurnLine::FailClosed),
    };

    let subtype_cow = match subtype_raw {
        Some(v) if v.first() == Some(&b'"') => match decode_json_str_cow(v) {
            Some(s) => Some(s),
            None => return Ok(ParsedTurnLine::FailClosed),
        },
        _ => None,
    };
    let subtype = subtype_cow.as_ref().map(|s| s.as_str());

    if matches!(subtype, Some("managed_session_header_v1" | "rewind")) {
        return Ok(ParsedTurnLine::FailClosed);
    }

    if record_type == RecordType::System {
        if subtype == Some("session_source") {
            if let Some(sp) = system_payload_raw {
                match session_source_is_side_task(sp, &mut scratch.sub_members, &mut scratch.stack)
                {
                    Ok(true) | Err(()) => return Ok(ParsedTurnLine::FailClosed),
                    Ok(false) => {}
                }
            }
        }
        for del_raw in [del_prompt_raw, del_agent_raw].into_iter().flatten() {
            match deleted_telemetry_array_has_non_empty_id(del_raw, &mut scratch.stack) {
                Ok(true) | Err(()) => return Ok(ParsedTurnLine::FailClosed),
                Ok(false) => {}
            }
        }
    }

    let is_non_conv =
        record_type == RecordType::System && is_non_conversation_system_subtype(subtype);
    let timestamp = if !is_non_conv && *need_timestamp {
        match timestamp_raw {
            Some(v) if v.first() == Some(&b'"') => decode_json_str_cow(v).map(|s| {
                if parse_strict_iso8601_ms(s.as_str()).is_some() {
                    *need_timestamp = false;
                }
                s.as_str().to_owned().into_boxed_str()
            }),
            _ => None,
        }
    } else {
        None
    };

    let kind = if is_non_conv {
        ParsedRecordKind::NonConversation
    } else if record_type == RecordType::System
        && matches!(subtype, Some("custom_title" | "session_source"))
    {
        ParsedRecordKind::MetadataReanchor
    } else {
        match record_type {
            RecordType::User => {
                if is_ignored_user_subtype(subtype) {
                    ParsedRecordKind::PassThrough
                } else {
                    let mut user_json = Vec::with_capacity(trimmed.len().min(4096));
                    if !prune_compact_turn_line(trimmed, &mut user_json)
                        || std::str::from_utf8(&user_json).is_err()
                    {
                        return Ok(ParsedTurnLine::FailClosed);
                    }
                    ParsedRecordKind::UserCandidate(user_json)
                }
            }
            RecordType::Assistant => {
                let is_preview = match message_raw {
                    Some(mv) => match is_assistant_preview_candidate(
                        mv,
                        &mut scratch.sub_members,
                        &mut scratch.aux_members,
                        &mut scratch.stack,
                    ) {
                        Ok(b) => b,
                        Err(()) => return Ok(ParsedTurnLine::FailClosed),
                    },
                    None => false,
                };
                let turn_result_prompt_id = if subtype == Some("turn_result") {
                    match system_payload_raw {
                        Some(sp) => match validate_turn_result_payload(
                            sp,
                            &mut scratch.sub_members,
                            &mut scratch.aux_members,
                            &mut scratch.stack,
                        ) {
                            ValidationOutcome::Valid(pid) => Some(pid),
                            ValidationOutcome::Invalid => None,
                            ValidationOutcome::Ambiguous => {
                                return Ok(ParsedTurnLine::FailClosed);
                            }
                        },
                        None => None,
                    }
                } else {
                    None
                };
                ParsedRecordKind::Assistant {
                    is_preview_candidate: is_preview,
                    is_realtime: subtype == Some("realtime_message"),
                    turn_result_prompt_id,
                }
            }
            RecordType::System | RecordType::ToolResult => {
                if subtype == Some("turn_result") {
                    match system_payload_raw {
                        Some(sp) => match validate_turn_result_payload(
                            sp,
                            &mut scratch.sub_members,
                            &mut scratch.aux_members,
                            &mut scratch.stack,
                        ) {
                            ValidationOutcome::Valid(pid) => ParsedRecordKind::TurnResult(pid),
                            ValidationOutcome::Invalid => ParsedRecordKind::PassThrough,
                            ValidationOutcome::Ambiguous => {
                                return Ok(ParsedTurnLine::FailClosed);
                            }
                        },
                        None => ParsedRecordKind::PassThrough,
                    }
                } else if record_type == RecordType::System && subtype == Some("ui_telemetry") {
                    match system_payload_raw {
                        Some(sp) => match extract_hook_lifecycle_prompt_id(
                            sp,
                            expected_session_id,
                            &mut scratch.sub_members,
                            &mut scratch.aux_members,
                            &mut scratch.stack,
                        ) {
                            ValidationOutcome::Valid(pid) => ParsedRecordKind::HookLifecycle(pid),
                            ValidationOutcome::Invalid => ParsedRecordKind::PassThrough,
                            ValidationOutcome::Ambiguous => {
                                return Ok(ParsedTurnLine::FailClosed);
                            }
                        },
                        None => ParsedRecordKind::PassThrough,
                    }
                } else {
                    ParsedRecordKind::PassThrough
                }
            }
        }
    };

    Ok(ParsedTurnLine::Record(ParsedRecord {
        offset: line_offset,
        length: line_len,
        uuid: uuid_cow.as_str().to_owned().into_boxed_str(),
        parent_uuid,
        timestamp,
        kind,
    }))
}

struct TurnProjectionReducer {
    is_cold: bool,
    base_leaf: String,
    anchor_leaf: Option<String>,
    anchor_depth: usize,
    base_replay_length: usize,
    replay_length: usize,
    physical_record_count: usize,
    delta_physical_count: usize,
    retained_bytes: usize,
    has_raw_start_time: bool,
    start_time_resolved: bool,
    start_time_candidates: Vec<String>,
    delta_seen_uuids: HashSet<Box<str>>,
    base_bloom: Option<(Vec<u8>, u8, usize)>,
    new_bits: Vec<u32>,
    pending_prompt_assistant: Option<(u64, usize, usize, Box<str>)>,
    pending_realtime_assistant: Option<(u64, usize, usize, Box<str>)>,
    events: Vec<CollapsedEvent>,
    hook_order: Vec<Box<str>>,
    hook_groups: HashMap<Box<str>, Vec<(Box<str>, u64, usize, usize)>>,
}

impl TurnProjectionReducer {
    fn new(initial: Option<InitialTurnProjectionState>) -> Self {
        match initial {
            Some(init) => Self {
                is_cold: false,
                base_leaf: init.base_leaf,
                anchor_leaf: init.anchor_leaf,
                anchor_depth: init.anchor_depth,
                base_replay_length: init.base_replay_length,
                replay_length: init.replay_length,
                physical_record_count: init.physical_record_count,
                delta_physical_count: 0,
                retained_bytes: 0,
                has_raw_start_time: init.has_raw_start_time,
                start_time_resolved: init.has_raw_start_time,
                start_time_candidates: Vec::new(),
                delta_seen_uuids: HashSet::new(),
                new_bits: Vec::new(),
                base_bloom: Some((init.bloom_bytes, init.bloom_hashes, init.bloom_count)),
                pending_prompt_assistant: None,
                pending_realtime_assistant: None,
                events: Vec::new(),
                hook_order: Vec::new(),
                hook_groups: HashMap::new(),
            },
            None => Self {
                is_cold: true,
                base_leaf: String::new(),
                anchor_leaf: None,
                anchor_depth: 0,
                base_replay_length: 0,
                replay_length: 0,
                physical_record_count: 0,
                delta_physical_count: 0,
                retained_bytes: 0,
                has_raw_start_time: false,
                start_time_resolved: false,
                start_time_candidates: Vec::new(),
                delta_seen_uuids: HashSet::new(),
                new_bits: Vec::new(),
                base_bloom: None,
                pending_prompt_assistant: None,
                pending_realtime_assistant: None,
                events: Vec::new(),
                hook_order: Vec::new(),
                hook_groups: HashMap::new(),
            },
        }
    }

    #[inline]
    fn record_start_time_candidate(&mut self, ts: Option<Box<str>>) -> bool {
        if self.has_raw_start_time || self.start_time_resolved {
            return true;
        }
        let Some(ts) = ts else {
            return true;
        };
        if parse_strict_iso8601_ms(&ts).is_some() {
            self.start_time_candidates.push(ts.into_string());
            self.start_time_resolved = true;
            return true;
        }
        if self.start_time_candidates.len() >= MAX_UNVERIFIED_START_TIME_CANDIDATES {
            return false;
        }
        self.start_time_candidates.push(ts.into_string());
        true
    }

    #[inline]
    fn flush_prompt_assistant(&mut self) {
        if let Some((offset, length, sequence, uuid)) = self.pending_prompt_assistant.take() {
            self.events.push(CollapsedEvent::Assistant {
                offset,
                length,
                sequence,
                uuid,
                is_realtime: false,
            });
        }
    }

    #[inline]
    fn flush_all_assistants(&mut self) {
        self.flush_prompt_assistant();
        if let Some((offset, length, sequence, uuid)) = self.pending_realtime_assistant.take() {
            self.events.push(CollapsedEvent::Assistant {
                offset,
                length,
                sequence,
                uuid,
                is_realtime: true,
            });
        }
    }

    fn apply(&mut self, line: ParsedTurnLine) -> bool {
        let rec = match line {
            ParsedTurnLine::Skip => return true,
            ParsedTurnLine::FailClosed => return false,
            ParsedTurnLine::Record(r) => r,
        };

        // Unlike v1's streaming batches the reducer holds a whole projection until EOF.
        self.retained_bytes += 64
            + rec.uuid.len() * 2
            + rec.timestamp.as_ref().map_or(0, |s| s.len())
            + match &rec.kind {
                ParsedRecordKind::UserCandidate(json) => json.len(),
                ParsedRecordKind::HookLifecycle(pid) => pid.len() * 2,
                ParsedRecordKind::TurnResult(pid) => pid.len(),
                _ => 0,
            };
        if self.retained_bytes > 64 * 1024 * 1024 {
            return false;
        }
        if let Some((ref mut bytes, hashes, _)) = self.base_bloom {
            if bloom_may_contain(bytes, hashes, &rec.uuid) {
                return false;
            }
            bloom_collect_new_bits(bytes, hashes, &rec.uuid, &mut self.new_bits);
        } else if !self.delta_seen_uuids.insert(rec.uuid.clone()) {
            return false;
        }

        let sequence = self.physical_record_count;
        self.physical_record_count += 1;
        self.delta_physical_count += 1;

        match rec.kind {
            ParsedRecordKind::NonConversation => true,
            ParsedRecordKind::MetadataReanchor => {
                if rec.parent_uuid.as_deref() == Some(self.base_leaf.as_str())
                    || (self.is_cold
                        && self.replay_length == 0
                        && self.base_leaf.is_empty()
                        && rec.parent_uuid.is_none())
                {
                    self.anchor_leaf = Some(rec.uuid.into_string());
                    self.anchor_depth = 1;
                    self.replay_length = self.base_replay_length + 1;
                } else if self
                    .anchor_leaf
                    .as_deref()
                    .is_some_and(|a| rec.parent_uuid.as_deref() == Some(a))
                {
                    self.anchor_leaf = Some(rec.uuid.into_string());
                    self.anchor_depth += 1;
                    self.replay_length = self.base_replay_length + self.anchor_depth;
                } else {
                    return false;
                }
                self.record_start_time_candidate(rec.timestamp)
            }
            kind => {
                let position = if self.is_cold
                    && self.replay_length == 0
                    && self.base_leaf.is_empty()
                    && rec.parent_uuid.is_none()
                {
                    0
                } else if rec.parent_uuid.as_deref() == Some(self.base_leaf.as_str()) {
                    self.base_replay_length
                } else if self
                    .anchor_leaf
                    .as_deref()
                    .is_some_and(|a| rec.parent_uuid.as_deref() == Some(a))
                {
                    self.replay_length
                } else {
                    return false;
                };

                self.base_replay_length = position + 1;
                self.replay_length = self.base_replay_length;
                self.base_leaf.clear();
                self.base_leaf.push_str(&rec.uuid);
                self.anchor_leaf = None;
                self.anchor_depth = 0;

                if !self.record_start_time_candidate(rec.timestamp) {
                    return false;
                }

                match kind {
                    ParsedRecordKind::PassThrough => {}
                    ParsedRecordKind::HookLifecycle(prompt_id) => {
                        if let Some(list) = self.hook_groups.get_mut(&prompt_id) {
                            list.push((rec.uuid, rec.offset, rec.length, sequence));
                        } else {
                            self.hook_order.push(prompt_id.clone());
                            self.hook_groups.insert(
                                prompt_id,
                                vec![(rec.uuid, rec.offset, rec.length, sequence)],
                            );
                        }
                    }
                    ParsedRecordKind::Assistant {
                        is_preview_candidate,
                        is_realtime,
                        turn_result_prompt_id,
                    } => {
                        if is_preview_candidate {
                            let entry = (rec.offset, rec.length, sequence, rec.uuid);
                            if is_realtime {
                                self.pending_realtime_assistant = Some(entry);
                            } else {
                                self.pending_prompt_assistant = Some(entry);
                            }
                        }
                        if let Some(tr_pid) = turn_result_prompt_id {
                            self.flush_prompt_assistant();
                            self.events.push(CollapsedEvent::TurnResult(tr_pid));
                        }
                    }
                    ParsedRecordKind::TurnResult(prompt_id) => {
                        self.flush_prompt_assistant();
                        self.events.push(CollapsedEvent::TurnResult(prompt_id));
                    }
                    ParsedRecordKind::UserCandidate(json) => {
                        self.flush_all_assistants();
                        self.events.push(CollapsedEvent::User {
                            offset: rec.offset,
                            length: rec.length,
                            sequence,
                            position,
                            json,
                        });
                    }
                    ParsedRecordKind::NonConversation | ParsedRecordKind::MetadataReanchor => {
                        unreachable!()
                    }
                }
                true
            }
        }
    }

    fn finish(mut self, ends_with_newline: bool) -> Option<ReducedProjection> {
        self.flush_all_assistants();
        if self.is_cold && self.replay_length == 0 {
            return None;
        }

        let bloom = if !ends_with_newline {
            None
        } else if let Some((base_bytes, hashes, base_count)) = self.base_bloom {
            let count = base_count.saturating_add(self.delta_physical_count);
            if count > PROJECTION_UUID_BLOOM_MAX_ITEMS || count * 12 > base_bytes.len() * 8 {
                None
            } else if self.new_bits.len() * 3 < base_bytes.len() {
                self.new_bits.sort_unstable();
                Some(ReducedBloom::DeltaBits {
                    bits_b64: encode_bloom_delta_bits(&self.new_bits),
                    hashes,
                    count,
                })
            } else {
                Some(ReducedBloom::Full {
                    bits_b64: base64_encode(&base_bytes),
                    hashes,
                    count,
                })
            }
        } else {
            let count = self.delta_seen_uuids.len();
            select_projection_bloom_byte_length(count).and_then(|byte_len| {
                if count > PROJECTION_UUID_BLOOM_MAX_ITEMS
                    || count.saturating_mul(12) > byte_len.saturating_mul(8)
                {
                    return None;
                }
                let mut buf = vec![0u8; byte_len];
                for uuid in &self.delta_seen_uuids {
                    bloom_add_uuid(&mut buf, PROJECTION_UUID_BLOOM_HASHES, uuid);
                }
                Some(ReducedBloom::Full {
                    bits_b64: base64_encode(&buf),
                    hashes: PROJECTION_UUID_BLOOM_HASHES,
                    count,
                })
            })
        };

        let mut hooks = Vec::with_capacity(self.hook_order.len());
        for pid in self.hook_order {
            if let Some(records) = self.hook_groups.remove(&pid) {
                let packed = encode_hook_group_packed(&records);
                hooks.push((pid, packed));
            }
        }

        Some(ReducedProjection {
            start_time_candidates: self.start_time_candidates,
            base_leaf: self.base_leaf,
            anchor_leaf: self.anchor_leaf,
            anchor_depth: self.anchor_depth,
            base_replay_length: self.base_replay_length,
            replay_length: self.replay_length,
            physical_record_count: self.physical_record_count,
            delta_physical_count: self.delta_physical_count,
            events: self.events,
            hooks,
            bloom,
        })
    }
}

fn write_collapsed_header<W: Write>(
    out: &mut W,
    bytes_read: u64,
    ends_with_newline: bool,
) -> io::Result<()> {
    writeln!(
        out,
        "{{\"version\":1,\"bytesRead\":{},\"endsWithNewline\":{},\"projection\":\"compact-turn-v2\"}}",
        bytes_read, ends_with_newline
    )
}

fn write_collapsed_fallback<W: Write>(out: &mut W) -> io::Result<()> {
    writeln!(out, "#proj\t{{\"version\":1,\"status\":\"fallback\"}}")
}

fn write_collapsed_projection<W: Write>(out: &mut W, proj: &ReducedProjection) -> io::Result<()> {
    out.write_all(b"#proj\t{\"version\":1,\"status\":\"ok\",\"startTimeCandidates\":[")?;
    for (i, ts) in proj.start_time_candidates.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        write_json_str(out, ts)?;
    }
    out.write_all(b"],\"baseLeaf\":")?;
    write_json_str(out, &proj.base_leaf)?;
    out.write_all(b",\"anchorLeaf\":")?;
    match proj.anchor_leaf.as_deref() {
        Some(a) => write_json_str(out, a)?,
        None => out.write_all(b"null")?,
    }
    write!(
        out,
        ",\"anchorDepth\":{},\"baseReplayLength\":{},\"replayLength\":{},\"physicalRecordCount\":{},\"deltaPhysicalCount\":{},\"events\":[",
        proj.anchor_depth,
        proj.base_replay_length,
        proj.replay_length,
        proj.physical_record_count,
        proj.delta_physical_count
    )?;
    for (i, ev) in proj.events.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        match ev {
            CollapsedEvent::User {
                offset,
                length,
                sequence,
                position,
                json,
            } => {
                write!(
                    out,
                    "[\"u\",{},{},{},{},",
                    offset, length, sequence, position
                )?;
                out.write_all(json)?;
                out.write_all(b"]")?;
            }
            CollapsedEvent::Assistant {
                offset,
                length,
                sequence,
                uuid,
                is_realtime,
            } => {
                write!(out, "[\"a\",{},{},{},", offset, length, sequence)?;
                write_json_str(out, uuid)?;
                write!(out, ",{}]", if *is_realtime { 1 } else { 0 })?;
            }
            CollapsedEvent::TurnResult(prompt_id) => {
                out.write_all(b"[\"tr\",")?;
                write_json_str(out, prompt_id)?;
                out.write_all(b"]")?;
            }
        }
    }
    out.write_all(b"],\"hooks\":[")?;
    for (i, (pid, packed)) in proj.hooks.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"[")?;
        write_json_str(out, pid)?;
        out.write_all(b",")?;
        write_json_str(out, packed)?;
        out.write_all(b"]")?;
    }
    out.write_all(b"],\"bloom\":")?;
    match &proj.bloom {
        None => out.write_all(b"null")?,
        Some(ReducedBloom::Full {
            bits_b64,
            hashes,
            count,
        }) => {
            write!(
                out,
                "{{\"mode\":\"full\",\"bits\":\"{}\",\"hashes\":{},\"count\":{}}}",
                bits_b64, hashes, count
            )?;
        }
        Some(ReducedBloom::DeltaBits {
            bits_b64,
            hashes,
            count,
        }) => {
            write!(
                out,
                "{{\"mode\":\"delta_bits\",\"bits\":\"{}\",\"hashes\":{},\"count\":{}}}",
                bits_b64, hashes, count
            )?;
        }
    }
    out.write_all(b"}\n")
}

#[cfg(unix)]
enum ChunkHashRole {
    Skip,
    FullFresh,
    FromTail {
        initial: Sha256,
        completes_chunk: bool,
    },
    PartialTailFresh,
}

#[cfg(unix)]
struct TurnChunkTask {
    raw: Arc<Vec<u8>>,
    carry_line: Option<(u64, Vec<u8>)>,
    inner_start: usize,
    inner_end: usize,
    block_file_offset: u64,
    final_tail: Option<(u64, Vec<u8>)>,
    chunk_role: ChunkHashRole,
}

#[cfg(unix)]
struct TurnChunkOutput {
    lines: Vec<ParsedTurnLine>,
    full_chunk: Option<[u8; 32]>,
    tail_midstate: Option<Sha256>,
}

#[cfg(unix)]
fn execute_turn_chunk_task(
    task: TurnChunkTask,
    max_line_bytes: usize,
    expected_session_id: &str,
) -> Result<TurnChunkOutput, PruneError> {
    let mut lines: Vec<ParsedTurnLine> = Vec::with_capacity(128);
    let mut need_timestamp = true;
    if let Some((offset, line)) = task.carry_line {
        let mut carry_scratch = ParseScratch::new();
        let parsed = parse_turn_physical_line(
            &line,
            offset,
            max_line_bytes,
            expected_session_id,
            &mut need_timestamp,
            &mut carry_scratch,
        )?;
        let stop = matches!(parsed, ParsedTurnLine::FailClosed);
        lines.push(parsed);
        if stop {
            return Ok(TurnChunkOutput {
                lines,
                full_chunk: None,
                tail_midstate: None,
            });
        }
    }
    if task.inner_start < task.inner_end {
        let slice = &task.raw[task.inner_start..task.inner_end];
        let mut scratch = ParseScratch::new();
        let mut cursor = 0usize;
        while cursor < slice.len() {
            if let Some(nl_rel) = slice[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let line_offset = task.block_file_offset + (task.inner_start + cursor) as u64;
                let parsed = parse_turn_physical_line(
                    &slice[cursor..nl],
                    line_offset,
                    max_line_bytes,
                    expected_session_id,
                    &mut need_timestamp,
                    &mut scratch,
                )?;
                let stop = matches!(parsed, ParsedTurnLine::FailClosed);
                lines.push(parsed);
                if stop {
                    return Ok(TurnChunkOutput {
                        lines,
                        full_chunk: None,
                        tail_midstate: None,
                    });
                }
                cursor = nl + 1;
            } else {
                break;
            }
        }
    }
    if let Some((offset, line)) = task.final_tail {
        let mut tail_scratch = ParseScratch::new();
        let parsed = parse_turn_physical_line(
            &line,
            offset,
            max_line_bytes,
            expected_session_id,
            &mut need_timestamp,
            &mut tail_scratch,
        )?;
        lines.push(parsed);
    }

    let (full_chunk, tail_midstate) = match task.chunk_role {
        ChunkHashRole::Skip => (None, None),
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

    Ok(TurnChunkOutput {
        lines,
        full_chunk,
        tail_midstate,
    })
}

#[cfg(unix)]
enum ParallelReduceOutcome {
    Fallback,
    Complete {
        linear: Option<Sha256>,
        delta_full_chunks: Vec<[u8; 32]>,
        final_tail: Sha256,
    },
}

#[cfg(unix)]
fn run_parallel_turn_projection(
    file: &File,
    start_offset: u64,
    actual_end: u64,
    max_line_bytes: usize,
    expected_session_id: &str,
    worker_count: usize,
    emit_hash: bool,
    chunk_size: u64,
    initial_linear: Option<Sha256>,
    initial_tail: Sha256,
    reducer: &mut TurnProjectionReducer,
    cancel: &AtomicBool,
) -> Result<ParallelReduceOutcome, PruneError> {
    let max_wave_blocks = worker_count
        .clamp(2, 8)
        .min(((8 * 1024 * 1024u64) / chunk_size).max(1) as usize)
        .max(1);
    let compute_linear = emit_hash && initial_linear.is_some();
    let linear_mu: Mutex<Option<Sha256>> = Mutex::new(if compute_linear {
        initial_linear
    } else {
        None
    });
    let mut delta_full_chunks: Vec<[u8; 32]> = Vec::new();
    let mut final_tail_hasher = Sha256::new();

    let mut pos = start_offset;
    let mut carry: Vec<u8> = Vec::new();
    let mut carry_offset = start_offset;
    let mut carry_active = false;
    let align_to_file_chunks =
        emit_hash && (initial_tail.total_len > 0 || start_offset % chunk_size == 0);
    let mut first_tail_opt = Some(initial_tail);

    while pos < actual_end {
        if cancel.load(Ordering::Relaxed) {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "turn projection cancelled",
            )));
        }
        let mut wave_tasks: Vec<Mutex<Option<TurnChunkTask>>> =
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

            let chunk_role = if !emit_hash {
                ChunkHashRole::Skip
            } else if let Some(initial) = first_tail_opt.take() {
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
            wave_tasks.push(Mutex::new(Some(TurnChunkTask {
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
            let results: Vec<Mutex<Option<Result<TurnChunkOutput, PruneError>>>> =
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
                    let res = execute_turn_chunk_task(task, max_line_bytes, expected_session_id);
                    *results[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                }
            });

            if cancel.load(Ordering::Relaxed) {
                return Err(PruneError::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "turn projection cancelled",
                )));
            }

            for slot in results {
                let block_out = slot
                    .into_inner()
                    .unwrap_or_else(|e| e.into_inner())
                    .ok_or_else(|| {
                        PruneError::Io(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "turn projection worker terminated unexpectedly",
                        ))
                    })??;
                for parsed in block_out.lines {
                    if !reducer.apply(parsed) {
                        return Ok(ParallelReduceOutcome::Fallback);
                    }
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
        Some(linear_mu.into_inner().ok().flatten().ok_or_else(|| {
            PruneError::Io(io::Error::new(
                io::ErrorKind::Other,
                "linear SHA-256 worker did not produce a digest",
            ))
        })?)
    } else {
        None
    };
    Ok(ParallelReduceOutcome::Complete {
        linear,
        delta_full_chunks,
        final_tail: final_tail_hasher,
    })
}

fn run_sequential_turn_projection(
    file: &mut File,
    start_offset: u64,
    end_offset: u64,
    max_line_bytes: usize,
    expected_session_id: &str,
    reducer: &mut TurnProjectionReducer,
    mut hash_ctx: Option<(Option<&mut Sha256>, &mut ChunkHashAccumulator)>,
    cancel: &AtomicBool,
) -> Result<bool, PruneError> {
    file.seek(SeekFrom::Start(start_offset))?;
    let mut buf = vec![0u8; PRUNE_READ_BUF_SIZE];
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_offset = start_offset;
    let mut pos = start_offset;
    let mut bytes_read: u64 = 0;
    let mut need_timestamp = !reducer.has_raw_start_time && !reducer.start_time_resolved;

    while pos < end_offset {
        if cancel.load(Ordering::Relaxed) {
            return Err(PruneError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "turn projection cancelled",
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
        let mut chunk_scratch = ParseScratch::new();
        let mut cursor = 0usize;
        while cursor < chunk.len() {
            if let Some(nl_rel) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let nl = cursor + nl_rel;
                let piece = &chunk[cursor..nl];
                let parsed = if pending.is_empty() {
                    parse_turn_physical_line(
                        piece,
                        pos + cursor as u64,
                        max_line_bytes,
                        expected_session_id,
                        &mut need_timestamp,
                        &mut chunk_scratch,
                    )?
                } else {
                    if pending.len() + piece.len() > max_line_bytes {
                        return Err(PruneError::LineTooLarge(pending.len() + piece.len()));
                    }
                    pending.extend_from_slice(piece);
                    let mut pending_scratch = ParseScratch::new();
                    let res = parse_turn_physical_line(
                        &pending,
                        pending_offset,
                        max_line_bytes,
                        expected_session_id,
                        &mut need_timestamp,
                        &mut pending_scratch,
                    )?;
                    pending.clear();
                    res
                };
                if !reducer.apply(parsed) {
                    return Ok(false);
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
        let mut pending_scratch = ParseScratch::new();
        let parsed = parse_turn_physical_line(
            &pending,
            pending_offset,
            max_line_bytes,
            expected_session_id,
            &mut need_timestamp,
            &mut pending_scratch,
        )?;
        if !reducer.apply(parsed) {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn cmd_collapse_turn_projection(
    file_path: &str,
    opts: CollapseTurnProjectionOptions<'_>,
) -> Result<(), PruneError> {
    let initial_state = if opts.initial_state_stdin {
        Some(read_initial_state_from_stdin()?)
    } else {
        None
    };
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(256 * 1024, stdout.lock());
    let cancel = AtomicBool::new(false);
    cmd_collapse_turn_projection_with_io_and_state(file_path, opts, initial_state, &mut out, &cancel)
}

pub(crate) fn cmd_collapse_turn_projection_with_io<W: Write>(
    file_path: &str,
    opts: CollapseTurnProjectionOptions<'_>,
    stdin_bytes: &[u8],
    out: &mut W,
    cancel: &AtomicBool,
) -> Result<(), PruneError> {
    let initial_state = if opts.initial_state_stdin {
        Some(parse_initial_state_from_reader(stdin_bytes)?)
    } else {
        None
    };
    cmd_collapse_turn_projection_with_io_and_state(file_path, opts, initial_state, out, cancel)
}

fn cmd_collapse_turn_projection_with_io_and_state<W: Write>(
    file_path: &str,
    opts: CollapseTurnProjectionOptions<'_>,
    initial_state: Option<InitialTurnProjectionState>,
    out: &mut W,
    cancel: &AtomicBool,
) -> Result<(), PruneError> {
    if opts.expected_session_id.is_empty() {
        return Err(PruneError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "missing expected session id",
        )));
    }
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

    let mut reducer = TurnProjectionReducer::new(initial_state);

    if actual_end <= opts.start_offset {
        write_collapsed_header(out, 0, false)?;
        let Some(proj) = reducer.finish(false) else {
            write_collapsed_fallback(out)?;
            out.flush()?;
            return Ok(());
        };
        write_collapsed_projection(out, &proj)?;
        if opts.emit_hash {
            let stable = check_snapshot_stable(&file);
            write_prune_hash_trailer(
                out,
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

    let ends_with_newline = {
        let mut last = [0u8; 1];
        #[cfg(unix)]
        {
            let last_n = pread_at_unix(&file, actual_end - 1, &mut last)?;
            if last_n != 1 {
                return Err(PruneError::Io(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated before scan",
                )));
            }
        }
        #[cfg(not(unix))]
        {
            file.seek(SeekFrom::Start(actual_end - 1))?;
            file.read_exact(&mut last)?;
        }
        last[0] == b'\n'
    };

    write_collapsed_header(out, expected_bytes, ends_with_newline)?;

    #[cfg(unix)]
    let can_parallel = expected_bytes >= 1024 * 1024
        && opts.threads > 1
        && opts.chunk_size >= 64 * 1024
        && opts.chunk_size <= 4 * 1024 * 1024;
    #[cfg(not(unix))]
    let can_parallel = {
        let _ = opts.threads;
        false
    };

    if can_parallel {
        #[cfg(unix)]
        {
            let worker_count = opts.threads.clamp(2, 8);
            match run_parallel_turn_projection(
                &file,
                opts.start_offset,
                actual_end,
                opts.max_line_bytes,
                opts.expected_session_id,
                worker_count,
                opts.emit_hash,
                opts.chunk_size,
                initial_linear,
                initial_tail,
                &mut reducer,
                cancel,
            )? {
                ParallelReduceOutcome::Fallback => {
                    write_collapsed_fallback(out)?;
                    out.flush()?;
                    return Ok(());
                }
                ParallelReduceOutcome::Complete {
                    linear,
                    delta_full_chunks,
                    final_tail,
                } => {
                    let Some(proj) = reducer.finish(ends_with_newline) else {
                        write_collapsed_fallback(out)?;
                        out.flush()?;
                        return Ok(());
                    };
                    write_collapsed_projection(out, &proj)?;
                    if opts.emit_hash {
                        let stable = check_snapshot_stable(&file);
                        write_prune_hash_trailer(
                            out,
                            linear.as_ref(),
                            opts.chunk_size,
                            &delta_full_chunks,
                            &final_tail,
                            include_chunk_root,
                            actual_end,
                            stable,
                        )?;
                    }
                    out.flush()?;
                    return Ok(());
                }
            }
        }
    }

    let mut linear = initial_linear;
    let mut chunks = ChunkHashAccumulator::new(opts.chunk_size, initial_tail);
    let ok = if opts.emit_hash {
        run_sequential_turn_projection(
            &mut file,
            opts.start_offset,
            actual_end,
            opts.max_line_bytes,
            opts.expected_session_id,
            &mut reducer,
            Some((linear.as_mut(), &mut chunks)),
            cancel,
        )?
    } else {
        run_sequential_turn_projection(
            &mut file,
            opts.start_offset,
            actual_end,
            opts.max_line_bytes,
            opts.expected_session_id,
            &mut reducer,
            None,
            cancel,
        )?
    };
    if !ok {
        write_collapsed_fallback(out)?;
        out.flush()?;
        return Ok(());
    }
    let Some(proj) = reducer.finish(ends_with_newline) else {
        write_collapsed_fallback(out)?;
        out.flush()?;
        return Ok(());
    };
    write_collapsed_projection(out, &proj)?;
    if opts.emit_hash {
        let stable = check_snapshot_stable(&file);
        write_prune_hash_trailer(
            out,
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
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    fn cmd_collapse_turn_projection_with_writer<W: Write>(
        file_path: &str,
        opts: CollapseTurnProjectionOptions<'_>,
        initial_state: Option<InitialTurnProjectionState>,
        out: &mut W,
    ) -> Result<(), PruneError> {
        let cancel = AtomicBool::new(false);
        cmd_collapse_turn_projection_with_io_and_state(file_path, opts, initial_state, out, &cancel)
    }

    const SID: &str = "11111111-2222-4333-8444-555555555555";
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    fn write_tmp_file(name: &str, content: &[u8]) -> std::path::PathBuf {
        let n = TMP_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let p = std::env::temp_dir().join(format!(
            "qwen-turn-proj-test-{}-{}-{}.jsonl",
            std::process::id(),
            n,
            name
        ));
        fs::write(&p, content).unwrap();
        p
    }

    fn run_on_bytes(
        name: &str,
        content: &[u8],
        threads: usize,
        initial: Option<InitialTurnProjectionState>,
    ) -> Result<String, PruneError> {
        let p = write_tmp_file(name, content);
        let mut out = Vec::new();
        let res = cmd_collapse_turn_projection_with_writer(
            p.to_str().unwrap(),
            CollapseTurnProjectionOptions {
                start_offset: 0,
                end_offset: content.len() as u64,
                max_line_bytes: 32 * 1024 * 1024,
                threads,
                emit_hash: true,
                chunk_only: true,
                chunk_size: 1024 * 1024,
                initial_linear_midstate: None,
                initial_tail_midstate: None,
                expected_session_id: SID,
                initial_state_stdin: false,
            },
            initial,
            &mut out,
        );
        let _ = fs::remove_file(&p);
        res.map(|()| String::from_utf8(out).unwrap())
    }

    fn rec_user(uuid: &str, parent: Option<&str>, text: &str) -> String {
        let p = match parent {
            Some(s) => format!("\"{}\"", s),
            None => "null".to_string(),
        };
        format!(
            "{{\"uuid\":\"{}\",\"parentUuid\":{},\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:00.000Z\",\"type\":\"user\",\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"{}\"}}]}}}}\n",
            uuid, p, SID, text
        )
    }

    fn rec_assistant(uuid: &str, parent: &str, text: &str, thought: bool) -> String {
        format!(
            "{{\"uuid\":\"{}\",\"parentUuid\":\"{}\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.000Z\",\"type\":\"assistant\",\"message\":{{\"role\":\"model\",\"parts\":[{{\"text\":\"{}\",\"thought\":{}}}]}}}}\n",
            uuid, parent, SID, text, thought
        )
    }

    fn rec_ui_telemetry(uuid: &str, parent: &str) -> String {
        format!(
            "{{\"uuid\":\"{}\",\"parentUuid\":\"{}\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:02.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"tool_call\",\"prompt_id\":\"p1\"}}}}}}\n",
            uuid, parent, SID
        )
    }

    fn rec_hook(uuid: &str, parent: &str, prompt_id: &str, phase: &str) -> String {
        let phase_tail = if phase == "ended" {
            ",\"endedAt\":1700000000100,\"durationMs\":100,\"outcome\":\"success\",\"exitCode\":0"
        } else {
            ""
        };
        format!(
            "{{\"uuid\":\"{}\",\"parentUuid\":\"{}\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:02.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"uiEvent\":{{\"event.name\":\"hook_lifecycle\",\"v\":1,\"kind\":\"hook\",\"executionId\":\"exec-1\",\"runtimeId\":\"rt-1\",\"sessionId\":\"{}\",\"promptId\":\"{}\",\"agentId\":null,\"eventName\":\"PreToolUse\",\"hookType\":\"command\",\"source\":\"user\",\"name\":\"cmd\",\"startedAt\":1700000000000,\"phase\":\"{}\"{}}}}}}}\n",
            uuid, parent, SID, SID, prompt_id, phase, phase_tail
        )
    }

    #[test]
    fn collapses_linear_passthrough_chain_and_keeps_final_assistant() {
        let mut body = String::new();
        body.push_str(&rec_user("u1", None, "hello"));
        let mut prev = "u1".to_string();
        for i in 0..50 {
            let id = format!("t{}", i);
            body.push_str(&rec_ui_telemetry(&id, &prev));
            prev = id;
        }
        body.push_str(&rec_assistant("a1", &prev, "first reply", false));
        body.push_str(&rec_assistant("a2", "a1", "thought only", true));
        body.push_str(&rec_assistant("a3", "a2", "final reply", false));
        // Metadata re-anchor pair sharing baseLeaf a3
        body.push_str(&format!(
            "{{\"uuid\":\"ct1\",\"parentUuid\":\"a3\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:03.000Z\",\"type\":\"system\",\"subtype\":\"custom_title\",\"systemPayload\":{{\"title\":\"T\"}}}}\n",
            SID
        ));
        body.push_str(&format!(
            "{{\"uuid\":\"ss1\",\"parentUuid\":\"a3\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:03.000Z\",\"type\":\"system\",\"subtype\":\"session_source\",\"systemPayload\":{{\"sourceType\":\"cli\"}}}}\n",
            SID
        ));
        body.push_str(&rec_ui_telemetry("t_end", "a3"));

        let out = run_on_bytes("linear-collapse", body.as_bytes(), 1, None).unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("\"projection\":\"compact-turn-v2\""));
        assert!(lines[1].starts_with("#proj\t"));
        assert!(lines[1].contains("\"status\":\"ok\""));
        assert!(lines[1].contains("\"baseLeaf\":\"t_end\""));
        assert!(lines[1].contains("\"physicalRecordCount\":57"));
        // 57 physical minus 2 overwritten re-anchors = 55 replay records
        assert!(lines[1].contains("\"replayLength\":55"));
        // Only u1 and final assistant a3 should appear in events (a1 superseded, a2 thought-only, 51 ui_telemetry + 2 re-anchors collapsed)
        assert!(lines[1].contains("\"uuid\":\"u1\""));
        assert!(lines[1].contains("[\"a\","));
        assert!(lines[1].contains("\"a3\",0]"));
        assert!(!lines[1].contains("\"a1\""));
        assert!(!lines[1].contains("\"a2\""));
        assert!(!lines[1].contains("\"t0\""));
        assert!(!lines[1].contains("\"t49\""));
        assert!(lines[2].starts_with("#hash\t"));
    }

    #[test]
    fn fails_closed_on_fork_branching_off_ui_telemetry_node() {
        let mut body = String::new();
        body.push_str(&rec_user("u1", None, "hello"));
        body.push_str(&rec_ui_telemetry("t1", "u1"));
        body.push_str(&rec_ui_telemetry("t2", "t1"));
        // Branch back onto collapsed ui_telemetry node t1!
        body.push_str(&rec_user("u2", Some("t1"), "branched"));

        let out = run_on_bytes("fork-on-telemetry", body.as_bytes(), 1, None).unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1], "#proj\t{\"version\":1,\"status\":\"fallback\"}");
    }

    #[test]
    fn fails_closed_on_managed_fork_sidetask_deleted_and_duplicate() {
        let cases: &[(&str, String)] = &[
            (
                "managed",
                format!(
                    "{{\"uuid\":\"m1\",\"parentUuid\":null,\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:00.000Z\",\"type\":\"system\",\"subtype\":\"managed_session_header_v1\"}}\n",
                    SID
                ),
            ),
            (
                "forked",
                format!(
                    "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:00.000Z\",\"type\":\"user\",\"forkedFrom\":null,\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"hi\"}}]}}}}\n",
                    SID
                ),
            ),
            (
                "side_task",
                format!(
                    "{}{{\"uuid\":\"s1\",\"parentUuid\":\"u1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.000Z\",\"type\":\"system\",\"subtype\":\"session_source\",\"systemPayload\":{{\"sourceType\":\"side_task\"}}}}\n",
                    rec_user("u1", None, "hi"),
                    SID
                ),
            ),
            (
                "deleted_telemetry",
                format!(
                    "{}{{\"uuid\":\"d1\",\"parentUuid\":\"u1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"deletedTelemetryPromptIds\":[\"p1\"]}}\n",
                    rec_user("u1", None, "hi"),
                    SID
                ),
            ),
            (
                "duplicate_uuid",
                format!(
                    "{}{}{}",
                    rec_user("u1", None, "hi"),
                    rec_ui_telemetry("t1", "u1"),
                    rec_ui_telemetry("t1", "t1")
                ),
            ),
        ];
        for (name, body) in cases {
            let out = run_on_bytes(name, body.as_bytes(), 1, None).unwrap();
            let lines: Vec<&str> = out.lines().collect();
            assert_eq!(
                lines[1], "#proj\t{\"version\":1,\"status\":\"fallback\"}",
                "case {} should fail closed",
                name
            );
        }
    }

    #[test]
    fn allows_empty_deleted_telemetry_arrays() {
        let body = format!(
            "{}{{\"uuid\":\"d1\",\"parentUuid\":\"u1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.000Z\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"deletedTelemetryPromptIds\":[],\"deletedTelemetryAgentLaunchIds\":[]}}\n",
            rec_user("u1", None, "hi"),
            SID
        );
        let out = run_on_bytes("empty-del", body.as_bytes(), 1, None).unwrap();
        assert!(out.contains("\"status\":\"ok\""));
    }

    #[test]
    fn packs_hook_lifecycle_records_and_matches_parallel_vs_sequential() {
        let mut body = String::new();
        body.push_str(&rec_user("u1", None, "prompt"));
        let mut prev = "u1".to_string();
        // Push past 1 MiB so parallel worker path activates at threads=4.
        let pad = "x".repeat(2048);
        for i in 0..600 {
            let id = format!("00000000-0000-4000-8000-{:012x}", i + 1);
            if i % 10 == 0 {
                body.push_str(&rec_hook(&id, &prev, "p-1", "started"));
            } else if i % 10 == 1 {
                body.push_str(&rec_hook(&id, &prev, "p-1", "ended"));
            } else {
                body.push_str(&format!(
                    "{{\"uuid\":\"{}\",\"parentUuid\":\"{}\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:02.000Z\",\"type\":\"tool_result\",\"toolCallResult\":\"{}\"}}\n",
                    id, prev, SID, pad
                ));
            }
            prev = id;
        }
        assert!(body.len() > 1024 * 1024);

        let seq = run_on_bytes("par-vs-seq-1", body.as_bytes(), 1, None).unwrap();
        let par = run_on_bytes("par-vs-seq-4", body.as_bytes(), 4, None).unwrap();
        assert_eq!(seq, par);
        assert!(seq.contains("\"hooks\":[[\"p-1\","));
        assert!(seq.contains("\"physicalRecordCount\":601"));
    }

    #[test]
    fn base64_roundtrip_and_canonical_uuid_pack() {
        let sample = b"hello world 1234567890!";
        let enc = base64_encode(sample);
        assert_eq!(
            base64_decode_strict(&enc).as_deref(),
            Some(sample.as_slice())
        );
        assert!(base64_decode_strict("abc").is_none());
        assert!(base64_decode_strict("AA=A").is_none());

        let uuid = "93c5c8fc-4d26-46ce-a7d9-4e388c665d50";
        let packed = parse_canonical_lowercase_uuid(uuid).unwrap();
        assert_eq!(packed[0], 0x93);
        assert_eq!(packed[15], 0x50);
        // Uppercase must fall back to verbatim tag 1 so exact casing is preserved.
        assert!(parse_canonical_lowercase_uuid("93C5C8FC-4D26-46CE-A7D9-4E388C665D50").is_none());
        assert!(parse_canonical_lowercase_uuid("custom-id").is_none());
    }

    #[test]
    fn json_str_utf16_len_handles_ascii_utf8_surrogates_and_escapes() {
        assert_eq!(json_str_utf16_len(b"\"\""), Some(0));
        assert_eq!(json_str_utf16_len(b"\"abc\\n\\t\""), Some(5));
        assert_eq!(json_str_utf16_len("\"中\"".as_bytes()), Some(1));
        assert_eq!(json_str_utf16_len("\"😀\"".as_bytes()), Some(2));
        assert_eq!(json_str_utf16_len(b"\"\\uD83D\\uDE00\""), Some(2));
        assert_eq!(json_str_utf16_len(b"\"\\uD800\""), Some(1));
    }

    #[test]
    fn incremental_extension_accepts_collapsed_parent_and_rejects_bloom_duplicate() {
        // Base ended on collapsed ui_telemetry node `t_leaf` with 3 physical records.
        let byte_len = select_projection_bloom_byte_length(3).unwrap();
        let mut bloom = vec![0u8; byte_len];
        for id in ["u1", "a1", "t_leaf"] {
            bloom_add_uuid(&mut bloom, PROJECTION_UUID_BLOOM_HASHES, id);
        }
        let init = InitialTurnProjectionState {
            base_leaf: "t_leaf".to_string(),
            anchor_leaf: None,
            anchor_depth: 0,
            base_replay_length: 3,
            replay_length: 3,
            physical_record_count: 3,
            has_raw_start_time: true,
            bloom_bytes: bloom.clone(),
            bloom_hashes: PROJECTION_UUID_BLOOM_HASHES,
            bloom_count: 3,
        };

        // 1) Valid incremental append referencing collapsed `t_leaf` as parentUuid.
        let mut delta = String::new();
        delta.push_str(&rec_user("u2", Some("t_leaf"), "follow up"));
        delta.push_str(&rec_ui_telemetry("t_next", "u2"));
        delta.push_str(&rec_assistant("a2", "t_next", "done", false));

        let out = run_on_bytes("incr-ok", delta.as_bytes(), 1, Some(init.clone())).unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[1].contains("\"status\":\"ok\""));
        assert!(lines[1].contains("\"baseLeaf\":\"a2\""));
        assert!(lines[1].contains("\"physicalRecordCount\":6"));
        assert!(lines[1].contains("\"deltaPhysicalCount\":3"));
        assert!(lines[1].contains("\"replayLength\":6"));
        assert!(lines[1].contains("\"mode\":\"delta_bits\""));
        assert!(lines[1].contains("\"count\":6"));

        let repeated = format!(
            "{}{}",
            rec_ui_telemetry("fresh", "t_leaf"),
            rec_ui_telemetry("fresh", "fresh")
        );
        let out = run_on_bytes("incr-repeat", repeated.as_bytes(), 1, Some(init.clone())).unwrap();
        assert!(out.contains("\"status\":\"fallback\""));

        // 2) Incremental append reusing a UUID from the base Bloom fails closed.
        let dup_delta = rec_ui_telemetry("a1", "t_leaf");
        let dup_out = run_on_bytes("incr-dup", dup_delta.as_bytes(), 1, Some(init)).unwrap();
        let dup_lines: Vec<&str> = dup_out.lines().collect();
        assert_eq!(dup_lines.len(), 2);
        assert_eq!(
            dup_lines[1],
            "#proj\t{\"version\":1,\"status\":\"fallback\"}"
        );
    }

    #[test]
    fn incremental_extension_handles_persisted_anchor_chain() {
        let byte_len = select_projection_bloom_byte_length(2).unwrap();
        let mut bloom = vec![0u8; byte_len];
        for id in ["u1", "ct1"] {
            bloom_add_uuid(&mut bloom, PROJECTION_UUID_BLOOM_HASHES, id);
        }
        let init = InitialTurnProjectionState {
            base_leaf: "u1".to_string(),
            anchor_leaf: Some("ct1".to_string()),
            anchor_depth: 1,
            base_replay_length: 1,
            replay_length: 2,
            physical_record_count: 2,
            has_raw_start_time: true,
            bloom_bytes: bloom,
            bloom_hashes: PROJECTION_UUID_BLOOM_HASHES,
            bloom_count: 2,
        };
        // Child referencing pre-anchor base leaf `u1` replaces the anchor cleanly.
        let delta = rec_assistant("a1", "u1", "reanchored reply", false);
        let out = run_on_bytes("incr-anchor", delta.as_bytes(), 1, Some(init)).unwrap();
        assert!(out.contains("\"status\":\"ok\""));
        assert!(out.contains("\"baseLeaf\":\"a1\""));
        assert!(out.contains("\"anchorLeaf\":null"));
        assert!(out.contains("\"replayLength\":2"));
        assert!(out.contains("\"physicalRecordCount\":3"));
    }

    #[test]
    fn validates_turn_result_realtime_assistants_ignored_users_and_non_conv() {
        let mut body = String::new();
        body.push_str(&rec_user("u1", None, "prompt 1"));
        // Non-conversation artifact record with arbitrary parentUuid does not break chain or advance replayLength
        body.push_str(&format!(
            "{{\"uuid\":\"art1\",\"parentUuid\":\"unrelated\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:00.500Z\",\"type\":\"system\",\"subtype\":\"session_artifact_event\"}}\n",
            SID
        ));
        // Ignored user/notification collapses to zero events
        body.push_str(&format!(
            "{{\"uuid\":\"n1\",\"parentUuid\":\"u1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.000Z\",\"type\":\"user\",\"subtype\":\"notification\",\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"bg done\"}}]}}}}\n",
            SID
        ));
        body.push_str(&rec_assistant("a1", "n1", "prompt reply", false));
        // Realtime assistant kept independently of prompt assistant
        body.push_str(&format!(
            "{{\"uuid\":\"ra1\",\"parentUuid\":\"a1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:01.500Z\",\"type\":\"assistant\",\"subtype\":\"realtime_message\",\"message\":{{\"role\":\"model\",\"parts\":[{{\"text\":\"rt reply\"}}]}}}}\n",
            SID
        ));
        // Invalid turn_result (state=error missing error object) is ignored as pass-through
        body.push_str(&format!(
            "{{\"uuid\":\"tr_bad\",\"parentUuid\":\"ra1\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:02.000Z\",\"type\":\"system\",\"subtype\":\"turn_result\",\"systemPayload\":{{\"promptId\":\"bad\",\"state\":\"error\",\"endedAt\":100}}}}\n",
            SID
        ));
        // Valid turn_result flushes prompt assistant a1 and emits ["tr","p1"]
        body.push_str(&format!(
            "{{\"uuid\":\"tr_ok\",\"parentUuid\":\"tr_bad\",\"sessionId\":\"{}\",\"timestamp\":\"2026-12-06T00:00:02.500Z\",\"type\":\"system\",\"subtype\":\"turn_result\",\"systemPayload\":{{\"promptId\":\"p1\",\"state\":\"completed\",\"endedAt\":200,\"resultText\":\"huge text\"}}}}\n",
            SID
        ));

        let out = run_on_bytes("mixed-types", body.as_bytes(), 1, None).unwrap();
        let proj_line = out.lines().nth(1).unwrap();
        assert!(proj_line.contains("\"status\":\"ok\""));
        assert!(proj_line.contains("\"physicalRecordCount\":7"));
        assert!(proj_line.contains("\"replayLength\":6"));
        assert!(!proj_line.contains("\"n1\""));
        assert!(!proj_line.contains("\"tr_bad\""));
        assert!(proj_line.contains("\"a1\",0]"));
        assert!(proj_line.contains("[\"tr\",\"p1\"]"));
        assert!(proj_line.contains("\"ra1\",1]"));
        assert!(!proj_line.contains("huge text"));
    }

    #[test]
    fn omits_bloom_without_trailing_newline_and_enforces_max_line_bytes() {
        let mut no_nl = rec_user("u1", None, "hello");
        no_nl.pop(); // strip trailing '\n'
        let out = run_on_bytes("no-nl", no_nl.as_bytes(), 1, None).unwrap();
        assert!(out
            .lines()
            .next()
            .unwrap()
            .contains("\"endsWithNewline\":false"));
        assert!(out.lines().nth(1).unwrap().contains("\"bloom\":null"));

        let huge = rec_user("u1", None, &"a".repeat(2048));
        let p = write_tmp_file("line-too-large", huge.as_bytes());
        let mut buf = Vec::new();
        let err = cmd_collapse_turn_projection_with_writer(
            p.to_str().unwrap(),
            CollapseTurnProjectionOptions {
                start_offset: 0,
                end_offset: huge.len() as u64,
                max_line_bytes: 512,
                threads: 1,
                emit_hash: false,
                chunk_only: false,
                chunk_size: 1024 * 1024,
                initial_linear_midstate: None,
                initial_tail_midstate: None,
                expected_session_id: SID,
                initial_state_stdin: false,
            },
            None,
            &mut buf,
        );
        let _ = fs::remove_file(&p);
        match err {
            Err(PruneError::LineTooLarge(measured)) => assert!(measured > 512),
            other => panic!("expected LineTooLarge, got {:?}", other),
        }
    }

    #[test]
    fn parses_initial_state_json_strictly() {
        let byte_len = select_projection_bloom_byte_length(2).unwrap();
        let bloom = vec![0u8; byte_len];
        let valid = format!(
            "{{\"version\":1,\"baseLeaf\":\"u1\",\"anchorLeaf\":null,\"anchorDepth\":0,\"baseReplayLength\":1,\"replayLength\":1,\"physicalRecordCount\":1,\"hasRawStartTime\":true,\"bloom\":{{\"bits\":\"{}\",\"hashes\":14,\"count\":1}}}}",
            base64_encode(&bloom)
        );
        let parsed = parse_initial_state_json(valid.as_bytes()).unwrap();
        assert_eq!(parsed.base_leaf, "u1");
        assert_eq!(parsed.bloom_bytes.len(), byte_len);

        let bad_ver = valid.replace("\"version\":1", "\"version\":2");
        assert!(parse_initial_state_json(bad_ver.as_bytes()).is_err());

        let bad_b64 = valid.replace(&base64_encode(&bloom), "not-base64!");
        assert!(parse_initial_state_json(bad_b64.as_bytes()).is_err());
    }
}
