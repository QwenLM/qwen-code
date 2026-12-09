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
    is_js_whitespace, p_parse_object_members_with_stack, p_scan_number_strict, p_skip_ws,
    trim_ascii, write_json_str, write_opt_json_str, JsonParser,
};
use crate::platform::{file_stamp, open_regular_nofollow, SafeOpen};
#[cfg(unix)]
use crate::platform::{file_dev_ino, pread_at_unix};

pub(crate) const DEFAULT_MAX_RETAINED_BYTES: usize = 128 * 1024 * 1024;
const ARTIFACT_READ_BUF_SIZE: usize = 256 * 1024;
const ARTIFACT_JS_STREAM_CHUNK_BYTES: u64 = 64 * 1024;
#[cfg(unix)]
const ARTIFACT_SINGLE_FILE_MT_MIN_BYTES: u64 = 4 * 1024 * 1024;

// ---------- Cold session artifact library scanner (`scan-artifacts`) ----------

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline(always)]
fn zero_byte_mask(x: u64) -> u64 {
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080
}

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline]
fn find_lf_swar(b: &[u8]) -> Option<usize> {
    const LF_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A;
    let len = b.len();
    let mut i = 0usize;
    while i + 8 <= len {
        let chunk = u64::from_le_bytes([
            b[i],
            b[i + 1],
            b[i + 2],
            b[i + 3],
            b[i + 4],
            b[i + 5],
            b[i + 6],
            b[i + 7],
        ]);
        let hit = zero_byte_mask(chunk ^ LF_MASK);
        if hit != 0 {
            return Some(i + (hit.trailing_zeros() >> 3) as usize);
        }
        i += 8;
    }
    while i < len {
        if b[i] == b'\n' {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline(always)]
fn find_lf_fast(b: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        let ptr = b.as_ptr();
        let nl = _mm_set1_epi8(b'\n' as i8);
        let mut i = 0usize;
        while i + 32 <= len {
            let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let v1 = _mm_loadu_si128(ptr.add(i + 16) as *const __m128i);
            let m0 = _mm_movemask_epi8(_mm_cmpeq_epi8(v0, nl)) as u32;
            let m1 = _mm_movemask_epi8(_mm_cmpeq_epi8(v1, nl)) as u32;
            let m = m0 | (m1 << 16);
            if m != 0 {
                return Some(i + m.trailing_zeros() as usize);
            }
            i += 32;
        }
        while i + 16 <= len {
            let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let m0 = _mm_movemask_epi8(_mm_cmpeq_epi8(v0, nl)) as u32;
            if m0 != 0 {
                return Some(i + m0.trailing_zeros() as usize);
            }
            i += 16;
        }
        while i < len {
            if *ptr.add(i) == b'\n' {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    unsafe {
        use std::arch::aarch64::*;
        let len = b.len();
        let ptr = b.as_ptr();
        let nl = vdupq_n_u8(b'\n');
        let mut i = 0usize;
        while i + 16 <= len {
            let v = vld1q_u8(ptr.add(i));
            let eq = vceqq_u8(v, nl);
            if vmaxvq_u8(eq) != 0 {
                let mask = vget_lane_u64(
                    vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(eq), 4)),
                    0,
                );
                return Some(i + (mask.trailing_zeros() >> 2) as usize);
            }
            i += 16;
        }
        while i < len {
            if *ptr.add(i) == b'\n' {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    )))]
    {
        find_lf_swar(b)
    }
}

// Strict RFC 3629 multi-byte UTF-8 validator for a single lead byte >= 0x80.
#[inline(never)]
fn a_validate_utf8_char(b: &[u8], i: usize) -> Option<usize> {
    let c0 = b[i];
    if c0 < 0xC2 {
        return None;
    }
    if c0 < 0xE0 {
        if i + 1 < b.len() && (b[i + 1] & 0xC0) == 0x80 {
            return Some(i + 2);
        }
        return None;
    }
    if c0 < 0xF0 {
        if i + 2 >= b.len() {
            return None;
        }
        let c1 = b[i + 1];
        let c2 = b[i + 2];
        if (c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 {
            return None;
        }
        if (c0 == 0xE0 && c1 < 0xA0) || (c0 == 0xED && c1 >= 0xA0) {
            return None;
        }
        return Some(i + 3);
    }
    if c0 <= 0xF4 {
        if i + 3 >= b.len() {
            return None;
        }
        let c1 = b[i + 1];
        let c2 = b[i + 2];
        let c3 = b[i + 3];
        if (c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 || (c3 & 0xC0) != 0x80 {
            return None;
        }
        if (c0 == 0xF0 && c1 < 0x90) || (c0 == 0xF4 && c1 >= 0x90) {
            return None;
        }
        return Some(i + 4);
    }
    None
}

#[inline(always)]
fn a_advance_escape(b: &[u8], backslash_idx: usize) -> Option<usize> {
    let i = backslash_idx + 1;
    let len = b.len();
    if i >= len {
        return None;
    }
    match b[i] {
        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Some(i + 1),
        b'u' => {
            if i + 4 >= len {
                return None;
            }
            if !b[i + 1].is_ascii_hexdigit()
                || !b[i + 2].is_ascii_hexdigit()
                || !b[i + 3].is_ascii_hexdigit()
                || !b[i + 4].is_ascii_hexdigit()
            {
                return None;
            }
            Some(i + 5)
        }
        _ => None,
    }
}

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline]
fn a_scan_str_strict_utf8_swar(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    const QUOTE_MASK: u64 = 0x2222_2222_2222_2222;
    const SLASH_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const CTRL_MASK: u64 = 0xE0E0_E0E0_E0E0_E0E0;
    const HIGH_BIT_MASK: u64 = 0x8080_8080_8080_8080;

    let len = b.len();
    if i >= len || b[i] != b'"' {
        return None;
    }
    i += 1;
    let mut has_escape = false;
    while i + 8 <= len {
        let chunk = u64::from_le_bytes([
            b[i],
            b[i + 1],
            b[i + 2],
            b[i + 3],
            b[i + 4],
            b[i + 5],
            b[i + 6],
            b[i + 7],
        ]);
        let hit = zero_byte_mask(chunk ^ QUOTE_MASK)
            | zero_byte_mask(chunk ^ SLASH_MASK)
            | zero_byte_mask(chunk & CTRL_MASK)
            | (chunk & HIGH_BIT_MASK);
        if hit == 0 {
            i += 8;
            continue;
        }
        i += (hit.trailing_zeros() >> 3) as usize;
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i = a_advance_escape(b, i)?;
            continue;
        }
        if c >= 0x80 {
            i = a_validate_utf8_char(b, i)?;
            continue;
        }
        return None;
    }
    while i < len {
        let c = b[i];
        if c == b'"' {
            return Some((i + 1, has_escape));
        }
        if c == b'\\' {
            has_escape = true;
            i = a_advance_escape(b, i)?;
            continue;
        }
        if c < 0x20 {
            return None;
        }
        if c >= 0x80 {
            i = a_validate_utf8_char(b, i)?;
            continue;
        }
        i += 1;
    }
    None
}

// Cold continuation for JSON strings that span beyond the first 16 bytes,
// contain escapes, or contain non-ASCII UTF-8 bytes.
#[cfg(target_arch = "x86_64")]
#[inline(never)]
fn a_scan_str_strict_utf8_slow_x64(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        let mut has_escape = false;
        let ptr = b.as_ptr();
        let v_quote = _mm_set1_epi8(b'"' as i8);
        let v_slash = _mm_set1_epi8(b'\\' as i8);
        let v_space = _mm_set1_epi8(0x20);
        while i + 16 <= len {
            let v = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(_mm_cmpeq_epi8(v, v_quote), _mm_cmpeq_epi8(v, v_slash)),
                _mm_cmplt_epi8(v, v_space),
            )) as u32;
            if m == 0 {
                i += 16;
                while i + 32 <= len {
                    let v0 = _mm_loadu_si128(ptr.add(i) as *const __m128i);
                    let v1 = _mm_loadu_si128(ptr.add(i + 16) as *const __m128i);
                    let m0 = _mm_movemask_epi8(_mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(v0, v_quote), _mm_cmpeq_epi8(v0, v_slash)),
                        _mm_cmplt_epi8(v0, v_space),
                    )) as u32;
                    if m0 != 0 {
                        i += m0.trailing_zeros() as usize;
                        break;
                    }
                    let m1 = _mm_movemask_epi8(_mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(v1, v_quote), _mm_cmpeq_epi8(v1, v_slash)),
                        _mm_cmplt_epi8(v1, v_space),
                    )) as u32;
                    if m1 != 0 {
                        i += 16 + m1.trailing_zeros() as usize;
                        break;
                    }
                    i += 32;
                }
                if i + 16 > len {
                    break;
                }
                let c = *ptr.add(i);
                if c == b'"' {
                    return Some((i + 1, has_escape));
                }
                if c != b'\\' && (0x20..0x80).contains(&c) {
                    continue;
                }
            } else {
                i += m.trailing_zeros() as usize;
            }
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            return None;
        }
        while i < len {
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c < 0x20 {
                return None;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            i += 1;
        }
        None
    }
}

// Strict RFC 8259 JSON string scanner fused with RFC 3629 UTF-8 validation.
// Returns `Some((end_after_closing_quote, has_escape))` iff `b[i..end]` is a
// valid JSON string AND valid UTF-8.
#[inline(always)]
fn a_scan_str_strict_utf8(b: &[u8], mut i: usize) -> Option<(usize, bool)> {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        use std::arch::x86_64::*;
        let len = b.len();
        if i >= len || b[i] != b'"' {
            return None;
        }
        i += 1;
        if i + 16 <= len {
            let ptr = b.as_ptr();
            let v = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            // Signed `< 0x20` catches BOTH control bytes [0x00..=0x1F] AND non-ASCII [0x80..=0xFF].
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(
                    _mm_cmpeq_epi8(v, _mm_set1_epi8(b'"' as i8)),
                    _mm_cmpeq_epi8(v, _mm_set1_epi8(b'\\' as i8)),
                ),
                _mm_cmplt_epi8(v, _mm_set1_epi8(0x20)),
            )) as u32;
            if m != 0 {
                let off = m.trailing_zeros() as usize;
                let idx = i + off;
                if *ptr.add(idx) == b'"' {
                    return Some((idx + 1, false));
                }
                return a_scan_str_strict_utf8_slow_x64(b, idx);
            }
            return a_scan_str_strict_utf8_slow_x64(b, i + 16);
        }
        a_scan_str_strict_utf8_slow_x64(b, i)
    }

    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    unsafe {
        use std::arch::aarch64::*;
        let len = b.len();
        if i >= len || b[i] != b'"' {
            return None;
        }
        i += 1;
        let mut has_escape = false;
        let ptr = b.as_ptr();
        let v_quote = vdupq_n_u8(b'"');
        let v_slash = vdupq_n_u8(b'\\');
        let v_space = vdupq_n_u8(0x20);
        let v_high = vdupq_n_u8(0x80);
        while i + 16 <= len {
            let v = vld1q_u8(ptr.add(i));
            let hit = vorrq_u8(
                vorrq_u8(vceqq_u8(v, v_quote), vceqq_u8(v, v_slash)),
                vorrq_u8(vcltq_u8(v, v_space), vcgeq_u8(v, v_high)),
            );
            if vmaxvq_u8(hit) == 0 {
                i += 16;
                continue;
            }
            let mask = vget_lane_u64(
                vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(hit), 4)),
                0,
            );
            i += (mask.trailing_zeros() >> 2) as usize;
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            return None;
        }
        while i < len {
            let c = *ptr.add(i);
            if c == b'"' {
                return Some((i + 1, has_escape));
            }
            if c == b'\\' {
                has_escape = true;
                i = a_advance_escape(b, i)?;
                continue;
            }
            if c < 0x20 {
                return None;
            }
            if c >= 0x80 {
                i = a_validate_utf8_char(b, i)?;
                continue;
            }
            i += 1;
        }
        None
    }

    #[cfg(not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    )))]
    {
        let _ = &mut i;
        a_scan_str_strict_utf8_swar(b, i)
    }
}

// Strict iterative RFC 8259 JSON value validator fused with UTF-8 validation.
// Uses a stack-allocated 256-bit container stack and compact-JSON fast paths.
#[inline]
fn a_skip_val_strict_utf8(b: &[u8], mut i: usize) -> Option<usize> {
    let len = b.len();
    let mut stack = [0u64; 4]; // bit = 1 for object, 0 for array
    let mut depth: usize = 0;
    let mut in_obj = false;

    'val: loop {
        if i >= len {
            return None;
        }
        let mut c = b[i];
        if c <= b' ' {
            i = p_skip_ws(b, i);
            if i >= len {
                return None;
            }
            c = b[i];
        }
        match c {
            b'"' => {
                let (end, _) = a_scan_str_strict_utf8(b, i)?;
                i = end;
            }
            b'{' => {
                if depth >= 256 {
                    return None;
                }
                i += 1;
                if i < len && b[i] <= b' ' {
                    i = p_skip_ws(b, i);
                }
                if i >= len {
                    return None;
                }
                if b[i] == b'}' {
                    i += 1;
                } else {
                    stack[depth >> 6] |= 1u64 << (depth & 63);
                    depth += 1;
                    in_obj = true;
                    let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                    i = ke;
                    if i < len && b[i] == b':' {
                        i += 1;
                    } else {
                        i = p_skip_ws(b, i);
                        if i >= len || b[i] != b':' {
                            return None;
                        }
                        i += 1;
                    }
                    if i < len && b[i] == b'"' {
                        let (ve, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ve;
                    } else {
                        continue 'val;
                    }
                }
            }
            b'[' => {
                if depth >= 256 {
                    return None;
                }
                i += 1;
                if i < len && b[i] <= b' ' {
                    i = p_skip_ws(b, i);
                }
                if i >= len {
                    return None;
                }
                if b[i] == b']' {
                    i += 1;
                } else {
                    stack[depth >> 6] &= !(1u64 << (depth & 63));
                    depth += 1;
                    in_obj = false;
                    continue 'val;
                }
            }
            b'0'..=b'9' | b'-' => {
                i = p_scan_number_strict(b, i)?;
            }
            b't' => {
                if b.get(i..i + 4) == Some(b"true") {
                    i += 4;
                } else {
                    return None;
                }
            }
            b'f' => {
                if b.get(i..i + 5) == Some(b"false") {
                    i += 5;
                } else {
                    return None;
                }
            }
            b'n' => {
                if b.get(i..i + 4) == Some(b"null") {
                    i += 4;
                } else {
                    return None;
                }
            }
            _ => return None,
        }

        loop {
            if depth == 0 {
                return Some(i);
            }
            if i >= len {
                return None;
            }
            let mut ch = b[i];
            if ch <= b' ' {
                i = p_skip_ws(b, i);
                if i >= len {
                    return None;
                }
                ch = b[i];
            }
            if in_obj {
                if ch == b',' {
                    i += 1;
                    if i < len && b[i] == b'"' {
                        let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ke;
                    } else {
                        i = p_skip_ws(b, i);
                        let (ke, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ke;
                    }
                    if i < len && b[i] == b':' {
                        i += 1;
                    } else {
                        i = p_skip_ws(b, i);
                        if i >= len || b[i] != b':' {
                            return None;
                        }
                        i += 1;
                    }
                    if i < len && b[i] == b'"' {
                        let (ve, _) = a_scan_str_strict_utf8(b, i)?;
                        i = ve;
                        continue;
                    }
                    continue 'val;
                } else if ch == b'}' {
                    depth -= 1;
                    i += 1;
                    if depth > 0 {
                        let top = depth - 1;
                        in_obj = (stack[top >> 6] >> (top & 63)) & 1 != 0;
                    }
                } else {
                    return None;
                }
            } else if ch == b',' {
                i += 1;
                continue 'val;
            } else if ch == b']' {
                depth -= 1;
                i += 1;
                if depth > 0 {
                    let top = depth - 1;
                    in_obj = (stack[top >> 6] >> (top & 63)) & 1 != 0;
                }
            } else {
                return None;
            }
        }
    }
}

// Reproduces the exact `measuredBytes` reported by Node's 64 KiB chunked
// `fs.createReadStream` reader when a physical line exceeds `max_line_bytes`,
// allowing larger OS read buffers without changing error semantics.
#[inline]
fn first_exceed_64k_boundary(line_file_start: u64, max_line_bytes: usize) -> u64 {
    let threshold = line_file_start.saturating_add(max_line_bytes as u64);
    (threshold / ARTIFACT_JS_STREAM_CHUNK_BYTES)
        .saturating_add(1)
        .saturating_mul(ARTIFACT_JS_STREAM_CHUNK_BYTES)
}

#[inline]
fn exact_64k_line_too_large_measured(
    line_file_start: u64,
    observed_end_off: u64,
    max_line_bytes: usize,
) -> usize {
    let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
    let trigger_off = observed_end_off.min(first_boundary);
    (trigger_off.saturating_sub(line_file_start)) as usize
}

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

#[derive(Clone, Copy)]
struct ArenaStr {
    offset: u32,
    len: u32,
}

impl ArenaStr {
    const NONE: Self = Self { offset: 0, len: 0 };

    #[inline(always)]
    fn slice(self, buf: &str) -> &str {
        let start = self.offset as usize;
        &buf[start..start + self.len as usize]
    }

    #[inline(always)]
    fn opt_slice(self, buf: &str) -> Option<&str> {
        if self.len == 0 {
            None
        } else {
            Some(self.slice(buf))
        }
    }
}

struct ArtifactLeanRecord {
    uuid: ArenaStr,
    parent_uuid: ArenaStr, // len == 0 encodes None (empty parentUuid always falls back)
    role: ArtifactRecordRole,
    retained_delta: usize,
    raw_artifact: Option<Vec<u8>>,
}

struct ArtifactRecordArena {
    bytes: String,
    records: Vec<ArtifactLeanRecord>,
}

impl ArtifactRecordArena {
    fn new() -> Self {
        Self {
            bytes: String::new(),
            records: Vec::new(),
        }
    }

    #[inline]
    fn push_str(&mut self, s: &str) -> Option<ArenaStr> {
        let offset = u32::try_from(self.bytes.len()).ok()?;
        let len = u32::try_from(s.len()).ok()?;
        offset.checked_add(len)?;
        self.bytes.push_str(s);
        Some(ArenaStr { offset, len })
    }
}

struct ArtifactScanScratch {
    read_buf: Vec<u8>,
    pending: Vec<u8>,
    extra_keys: Vec<(usize, usize)>,
}

impl ArtifactScanScratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; ARTIFACT_READ_BUF_SIZE],
            pending: Vec::new(),
            extra_keys: Vec::new(),
        }
    }

    fn reset_for_next_file(&mut self) {
        self.pending.clear();
        if self.pending.capacity() > ARTIFACT_READ_BUF_SIZE {
            self.pending.shrink_to(ARTIFACT_READ_BUF_SIZE);
        }
        self.extra_keys.clear();
    }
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
        artifact_records: Vec<Vec<u8>>,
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
    arena: ArtifactRecordArena,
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
    pending_local: usize,
    batch_quantum: usize,
}

impl<'a> BatchWorkerGuard<'a> {
    fn enter(budget: &'a BatchMemoryBudget<'a>, max_retained_bytes: usize) -> Self {
        budget.active_workers.fetch_add(1, Ordering::Relaxed);
        Self {
            budget,
            held_bytes: 0,
            pending_local: 0,
            batch_quantum: (max_retained_bytes / 32).clamp(1, 64 * 1024),
        }
    }

    #[inline(always)]
    fn try_reserve(&mut self, delta: usize, max_retained_bytes: usize) -> bool {
        self.pending_local = self.pending_local.saturating_add(delta);
        if self.pending_local < self.batch_quantum {
            return true;
        }
        self.flush_and_check(max_retained_bytes)
    }

    fn flush_and_check(&mut self, max_retained_bytes: usize) -> bool {
        let flush = self.pending_local;
        if flush == 0 {
            return true;
        }
        self.pending_local = 0;
        let prev = self
            .budget
            .global_retained
            .fetch_add(flush, Ordering::Relaxed);
        self.held_bytes = self.held_bytes.saturating_add(flush);
        let after = prev.saturating_add(flush);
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

#[inline]
fn a_decode_json_str_cow_known(raw: &[u8], has_escape: bool) -> Option<BorrowedOrOwnedStr<'_>> {
    if raw.len() < 2 || raw[0] != b'"' || raw[raw.len() - 1] != b'"' {
        return None;
    }
    if !has_escape {
        let s = std::str::from_utf8(&raw[1..raw.len() - 1]).ok()?;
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

// Computes the UTF-16 code-unit length of a byte slice already validated as
// RFC 3629 UTF-8 by the fused scanner, avoiding a second UTF-8 validation pass.
#[inline]
fn a_utf16_len_validated_utf8(b: &[u8]) -> usize {
    if b.is_ascii() {
        return b.len();
    }
    let mut u16_len = 0usize;
    for &byte in b {
        if (byte & 0xC0) != 0x80 {
            u16_len += 1 + usize::from(byte >= 0xF0);
        }
    }
    u16_len
}

#[inline]
fn a_trim_json_ws(mut b: &[u8]) -> &[u8] {
    while let Some(&first) = b.first() {
        if matches!(first, b' ' | b'\t' | b'\r' | b'\n') {
            b = &b[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = b.last() {
        if matches!(last, b' ' | b'\t' | b'\r' | b'\n') {
            b = &b[..b.len() - 1];
        } else {
            break;
        }
    }
    b
}

const ARTIFACT_KEY_UUID: u32 = 1 << 0;
const ARTIFACT_KEY_PARENT_UUID: u32 = 1 << 1;
const ARTIFACT_KEY_SESSION_ID: u32 = 1 << 2;
const ARTIFACT_KEY_TYPE: u32 = 1 << 3;
const ARTIFACT_KEY_SUBTYPE: u32 = 1 << 4;
const ARTIFACT_KEY_TIMESTAMP: u32 = 1 << 5;
const ARTIFACT_KEY_CWD: u32 = 1 << 6;
const ARTIFACT_KEY_VERSION: u32 = 1 << 7;
const ARTIFACT_KEY_PROVENANCE: u32 = 1 << 8;
const ARTIFACT_KEY_GIT_BRANCH: u32 = 1 << 9;
const ARTIFACT_KEY_SYSTEM_PAYLOAD: u32 = 1 << 10;
const ARTIFACT_KEY_MESSAGE: u32 = 1 << 11;
const ARTIFACT_KEY_TOOL_CALL_RESULT: u32 = 1 << 12;
const ARTIFACT_KEY_BACKGROUND_TURN: u32 = 1 << 13;
const ARTIFACT_KEY_MODEL: u32 = 1 << 14;
const ARTIFACT_KEY_USAGE_METADATA: u32 = 1 << 15;
const ARTIFACT_KEY_CONTEXT_WINDOW_SIZE: u32 = 1 << 16;
const ARTIFACT_KEY_PROMPT_ID: u32 = 1 << 17;
const ARTIFACT_KEY_EXECUTION_CONTEXT: u32 = 1 << 18;
const ARTIFACT_KEY_DAEMON_PROMPT_ID: u32 = 1 << 19;

#[inline(always)]
fn artifact_known_key_bit(key: &[u8]) -> u32 {
    match key.len() {
        3 => if key == b"cwd" { ARTIFACT_KEY_CWD } else { 0 },
        4 => match key {
            b"uuid" => ARTIFACT_KEY_UUID,
            b"type" => ARTIFACT_KEY_TYPE,
            _ => 0,
        },
        5 => if key == b"model" { ARTIFACT_KEY_MODEL } else { 0 },
        7 => match key {
            b"subtype" => ARTIFACT_KEY_SUBTYPE,
            b"version" => ARTIFACT_KEY_VERSION,
            b"message" => ARTIFACT_KEY_MESSAGE,
            _ => 0,
        },
        8 => if key == b"promptId" { ARTIFACT_KEY_PROMPT_ID } else { 0 },
        9 => match key {
            b"sessionId" => ARTIFACT_KEY_SESSION_ID,
            b"timestamp" => ARTIFACT_KEY_TIMESTAMP,
            b"gitBranch" => ARTIFACT_KEY_GIT_BRANCH,
            _ => 0,
        },
        10 => match key {
            b"parentUuid" => ARTIFACT_KEY_PARENT_UUID,
            b"provenance" => ARTIFACT_KEY_PROVENANCE,
            _ => 0,
        },
        13 => match key {
            b"systemPayload" => ARTIFACT_KEY_SYSTEM_PAYLOAD,
            b"usageMetadata" => ARTIFACT_KEY_USAGE_METADATA,
            _ => 0,
        },
        14 => match key {
            b"toolCallResult" => ARTIFACT_KEY_TOOL_CALL_RESULT,
            b"backgroundTurn" => ARTIFACT_KEY_BACKGROUND_TURN,
            b"daemonPromptId" => ARTIFACT_KEY_DAEMON_PROMPT_ID,
            _ => 0,
        },
        16 => if key == b"executionContext" { ARTIFACT_KEY_EXECUTION_CONTEXT } else { 0 },
        17 => if key == b"contextWindowSize" { ARTIFACT_KEY_CONTEXT_WINDOW_SIZE } else { 0 },
        _ => 0,
    }
}

fn parse_artifact_physical_line(
    trimmed_cr: &[u8],
    expected_session_id: &str,
    expected_session_id_u16: usize,
    capture_first_meta: bool,
    extra_keys: &mut Vec<(usize, usize)>,
    arena: &mut ArtifactRecordArena,
) -> ParsedArtifactLine {
    let ascii_trimmed = trim_ascii(trimmed_cr);
    if ascii_trimmed.is_empty() {
        return ParsedArtifactLine::Blank;
    }
    if !(ascii_trimmed[0] == b'{' && ascii_trimmed[ascii_trimmed.len() - 1] == b'}') {
        let Ok(line_str) = std::str::from_utf8(trimmed_cr) else {
            return ParsedArtifactLine::Fallback;
        };
        if line_str.trim_matches(is_js_whitespace).is_empty() {
            return ParsedArtifactLine::Blank;
        }
        return ParsedArtifactLine::Fallback;
    }

    let len = trimmed_cr.len();
    let mut i = if trimmed_cr[0] == b'{' {
        0
    } else {
        p_skip_ws(trimmed_cr, 0)
    };
    if i >= len || trimmed_cr[i] != b'{' {
        return ParsedArtifactLine::Fallback;
    }
    i += 1;
    if i < len && trimmed_cr[i] <= b' ' {
        i = p_skip_ws(trimmed_cr, i);
    }
    if i >= len || trimmed_cr[i] == b'}' {
        return ParsedArtifactLine::Fallback;
    }

    extra_keys.clear();
    let mut seen_known: u32 = 0;
    let mut seen_extra: Option<HashSet<&[u8]>> = None;

    let mut uuid_raw: Option<(&[u8], bool)> = None;
    let mut parent_raw: Option<Option<(&[u8], bool)>> = None;
    let mut has_valid_sid = false;
    let mut type_info: Option<(bool, usize)> = None; // (is_system, type_u16)
    let mut subtype_raw: Option<(&[u8], bool)> = None;
    let mut ts_raw: Option<(&[u8], bool)> = None;
    let mut cwd_raw: Option<(&[u8], bool)> = None;
    let mut version_raw: Option<(&[u8], bool)> = None;

    loop {
        let Some((ke, key_has_esc)) = a_scan_str_strict_utf8(trimmed_cr, i) else {
            return ParsedArtifactLine::Fallback;
        };
        if key_has_esc {
            return ParsedArtifactLine::Fallback;
        }
        let ks = i + 1;
        let ke_inner = ke - 1;
        let key = &trimmed_cr[ks..ke_inner];
        let known_bit = artifact_known_key_bit(key);
        if known_bit != 0 {
            if seen_known & known_bit != 0 {
                return ParsedArtifactLine::Fallback;
            }
            seen_known |= known_bit;
        } else if let Some(ref mut set) = seen_extra {
            if !set.insert(key) {
                return ParsedArtifactLine::Fallback;
            }
        } else if extra_keys.len() >= 16 {
            let mut set = HashSet::with_capacity(extra_keys.len() * 2);
            for &(es, ee) in extra_keys.iter() {
                set.insert(&trimmed_cr[es..ee]);
            }
            if !set.insert(key) {
                return ParsedArtifactLine::Fallback;
            }
            seen_extra = Some(set);
        } else {
            if extra_keys
                .iter()
                .any(|&(es, ee)| &trimmed_cr[es..ee] == key)
            {
                return ParsedArtifactLine::Fallback;
            }
            extra_keys.push((ks, ke_inner));
        }

        i = ke;
        if i < len && trimmed_cr[i] == b':' {
            i += 1;
        } else {
            i = p_skip_ws(trimmed_cr, i);
            if i >= len || trimmed_cr[i] != b':' {
                return ParsedArtifactLine::Fallback;
            }
            i += 1;
        }
        if i < len && trimmed_cr[i] <= b' ' {
            i = p_skip_ws(trimmed_cr, i);
        }
        if i >= len {
            return ParsedArtifactLine::Fallback;
        }
        let vs = i;

        let ve = match known_bit {
            ARTIFACT_KEY_UUID => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                if end - vs <= 2 {
                    return ParsedArtifactLine::Fallback;
                }
                uuid_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_PARENT_UUID => {
                if trimmed_cr[vs] == b'"' {
                    let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    if end - vs <= 2 {
                        return ParsedArtifactLine::Fallback;
                    }
                    parent_raw = Some(Some((&trimmed_cr[vs..end], has_esc)));
                    end
                } else if trimmed_cr.get(vs..vs + 4) == Some(b"null") {
                    parent_raw = Some(None);
                    vs + 4
                } else {
                    return ParsedArtifactLine::Fallback;
                }
            }
            ARTIFACT_KEY_SESSION_ID => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                if !has_esc {
                    if &trimmed_cr[vs + 1..end - 1] != expected_session_id.as_bytes() {
                        return ParsedArtifactLine::Fallback;
                    }
                } else {
                    let Some(decoded) = a_decode_json_str(&trimmed_cr[vs..end]) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    if decoded != expected_session_id {
                        return ParsedArtifactLine::Fallback;
                    }
                }
                has_valid_sid = true;
                end
            }
            ARTIFACT_KEY_TYPE => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                let info = if !has_esc {
                    match &trimmed_cr[vs + 1..end - 1] {
                        b"user" => (false, 4),
                        b"assistant" => (false, 9),
                        b"tool_result" => (false, 11),
                        b"system" => (true, 6),
                        _ => return ParsedArtifactLine::Fallback,
                    }
                } else {
                    let Some(decoded) = a_decode_json_str(&trimmed_cr[vs..end]) else {
                        return ParsedArtifactLine::Fallback;
                    };
                    match decoded.as_str() {
                        "user" => (false, 4),
                        "assistant" => (false, 9),
                        "tool_result" => (false, 11),
                        "system" => (true, 6),
                        _ => return ParsedArtifactLine::Fallback,
                    }
                };
                type_info = Some(info);
                end
            }
            ARTIFACT_KEY_SUBTYPE => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                subtype_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_TIMESTAMP => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                ts_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_CWD if capture_first_meta => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                cwd_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            ARTIFACT_KEY_VERSION if capture_first_meta => {
                let Some((end, has_esc)) = a_scan_str_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                version_raw = Some((&trimmed_cr[vs..end], has_esc));
                end
            }
            _ => {
                let Some(end) = a_skip_val_strict_utf8(trimmed_cr, vs) else {
                    return ParsedArtifactLine::Fallback;
                };
                end
            }
        };

        i = ve;
        if i < len && trimmed_cr[i] <= b' ' {
            i = p_skip_ws(trimmed_cr, i);
        }
        if i >= len {
            return ParsedArtifactLine::Fallback;
        }
        match trimmed_cr[i] {
            b',' => {
                i += 1;
                if i < len && trimmed_cr[i] <= b' ' {
                    i = p_skip_ws(trimmed_cr, i);
                }
            }
            b'}' => {
                if p_skip_ws(trimmed_cr, i + 1) != len {
                    return ParsedArtifactLine::Fallback;
                }
                break;
            }
            _ => return ParsedArtifactLine::Fallback,
        }
    }

    if !has_valid_sid {
        return ParsedArtifactLine::Fallback;
    }
    let Some((is_system, type_u16)) = type_info else {
        return ParsedArtifactLine::Fallback;
    };

    let Some((uuid_slice, uuid_esc)) = uuid_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let Some(uuid_cow) = a_decode_json_str_cow_known(uuid_slice, uuid_esc) else {
        return ParsedArtifactLine::Fallback;
    };
    let uuid_str = uuid_cow.as_str();
    if uuid_str.is_empty() {
        return ParsedArtifactLine::Fallback;
    }
    let uuid_u16 = a_utf16_len(uuid_str);

    let Some(parent_entry) = parent_raw else {
        return ParsedArtifactLine::Fallback;
    };
    let (parent_cow, parent_u16) = match parent_entry {
        None => (None, 0usize),
        Some((p_slice, p_esc)) => {
            let Some(p_cow) = a_decode_json_str_cow_known(p_slice, p_esc) else {
                return ParsedArtifactLine::Fallback;
            };
            let p_str = p_cow.as_str();
            if p_str.is_empty() {
                return ParsedArtifactLine::Fallback;
            }
            let u16_len = a_utf16_len(p_str);
            (Some(p_cow), u16_len)
        }
    };

    let (subtype_u16, role) = if let Some((sub_slice, sub_esc)) = subtype_raw {
        let Some(sub_cow) = a_decode_json_str_cow_known(sub_slice, sub_esc) else {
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

    let ts_u16 = if let Some((ts_slice, ts_esc)) = ts_raw {
        let Some(ts_cow) = a_decode_json_str_cow_known(ts_slice, ts_esc) else {
            return ParsedArtifactLine::Fallback;
        };
        a_utf16_len(ts_cow.as_str())
    } else {
        0usize
    };

    let first_meta = if capture_first_meta {
        let cwd = match cwd_raw {
            None => None,
            Some((v, has_esc)) => match a_decode_json_str_cow_known(v, has_esc) {
                Some(s) => Some(s.as_str().to_string()),
                None => return ParsedArtifactLine::Fallback,
            },
        };
        let version = match version_raw {
            None => None,
            Some((v, has_esc)) => match a_decode_json_str_cow_known(v, has_esc) {
                Some(s) => Some(s.as_str().to_string()),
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
        // Every byte of `trimmed_cr` has already been validated as strict RFC 3629 UTF-8
        // (ASCII structural tokens/whitespace + fused UTF-8 string scans above), so count
        // UTF-16 code units and trim JSON whitespace directly on bytes without re-validating.
        let delta = 256usize.saturating_add(
            a_utf16_len_validated_utf8(trimmed_cr).saturating_mul(2),
        );
        let clean = a_trim_json_ws(trimmed_cr).to_vec();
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

    let Some(uuid_arena) = arena.push_str(uuid_str) else {
        return ParsedArtifactLine::Fallback;
    };
    let parent_arena = match parent_cow {
        None => ArenaStr::NONE,
        Some(p_cow) => match arena.push_str(p_cow.as_str()) {
            Some(s) => s,
            None => return ParsedArtifactLine::Fallback,
        },
    };

    ParsedArtifactLine::Record(
        ArtifactLeanRecord {
            uuid: uuid_arena,
            parent_uuid: parent_arena,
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
    scratch: &mut ArtifactScanScratch,
) -> Result<(ArtifactRecordArena, Option<ArtifactFirstMeta>), FileArtifactOutcome> {
    if file.seek(SeekFrom::Start(0)).is_err() {
        return Err(FileArtifactOutcome::Fallback);
    }
    scratch.reset_for_next_file();
    let sid_u16 = a_utf16_len(expected_session_id);
    let mut arena = ArtifactRecordArena::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;
    let mut remaining = expected_size;
    let mut file_pos: u64 = 0;
    let mut line_file_start: u64 = 0;

    while remaining > 0 {
        if stop.load(Ordering::Relaxed) {
            return Err(FileArtifactOutcome::Fallback);
        }
        let to_read = (remaining as usize).min(ARTIFACT_READ_BUF_SIZE);
        let n = match file.read(&mut scratch.read_buf[..to_read]) {
            Ok(0) => return Err(FileArtifactOutcome::Changed),
            Ok(n) => n,
            Err(_) => return Err(FileArtifactOutcome::Fallback),
        };
        let chunk_file_start = file_pos;
        file_pos += n as u64;
        remaining -= n as u64;
        let chunk = &scratch.read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_nl;
            let nl_file_off = chunk_file_start + line_end as u64;
            let current = &chunk[line_start..line_end];
            let total_line_len = scratch.pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return Err(FileArtifactOutcome::LineTooLarge(
                    exact_64k_line_too_large_measured(line_file_start, nl_file_off, max_line_bytes),
                ));
            }
            let raw_line: &[u8] = if !scratch.pending.is_empty() {
                scratch.pending.extend_from_slice(current);
                &scratch.pending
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
                &mut scratch.extra_keys,
                &mut arena,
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
                    arena.records.push(rec);
                }
            }
            scratch.pending.clear();
            line_start = line_end + 1;
            line_file_start = nl_file_off + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = scratch.pending.len() + tail.len();
            if next_pending > max_line_bytes {
                let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
                if file_pos >= first_boundary || remaining == 0 {
                    return Err(FileArtifactOutcome::LineTooLarge(
                        exact_64k_line_too_large_measured(
                            line_file_start,
                            file_pos,
                            max_line_bytes,
                        ),
                    ));
                }
            }
            scratch.pending.extend_from_slice(tail);
        }
    }

    if !scratch.pending.is_empty() {
        let trimmed_cr = if scratch.pending.last() == Some(&b'\r') {
            &scratch.pending[..scratch.pending.len() - 1]
        } else {
            &scratch.pending
        };
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            first_meta.is_none(),
            &mut scratch.extra_keys,
            &mut arena,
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
                arena.records.push(rec);
            }
        }
    }

    if let Some(ref mut guard) = worker_guard {
        if !guard.flush_and_check(max_retained_bytes) {
            return Err(FileArtifactOutcome::Deferred);
        }
    }

    Ok((arena, first_meta))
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
        if let Some(rel) = find_lf_fast(&buf[..n]) {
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
    let mut scratch = ArtifactScanScratch::new();
    let mut arena = ArtifactRecordArena::new();
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut pos = part_start;
    let mut line_file_start = part_start;
    let shared_quantum = (max_retained_bytes / 32).clamp(1, 64 * 1024);
    let mut local_shared_pending: usize = 0;

    while pos < part_end {
        if stop.load(Ordering::Relaxed) {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::Fallback,
                truncated: false,
            };
        }
        if shared_retained.load(Ordering::Relaxed) > max_retained_bytes {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::None,
                truncated: true,
            };
        }
        let to_read = ((part_end - pos) as usize).min(ARTIFACT_READ_BUF_SIZE);
        let n = match pread_at_unix(file, pos, &mut scratch.read_buf[..to_read]) {
            Ok(0) => {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
            Ok(n) => n,
            Err(_) => {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::Fallback,
                    truncated: false,
                };
            }
        };
        let chunk_file_start = pos;
        pos += n as u64;
        let chunk = &scratch.read_buf[..n];
        let mut line_start = 0usize;
        while line_start < chunk.len() {
            let Some(rel_nl) = find_lf_fast(&chunk[line_start..]) else {
                break;
            };
            let line_end = line_start + rel_nl;
            let nl_file_off = chunk_file_start + line_end as u64;
            let current = &chunk[line_start..line_end];
            let total_line_len = scratch.pending.len() + current.len();
            if total_line_len > max_line_bytes {
                return ArtifactPartitionResult {
                    arena,
                    first_meta,
                    stop: ArtifactPartitionStop::LineTooLarge(
                        exact_64k_line_too_large_measured(
                            line_file_start,
                            nl_file_off,
                            max_line_bytes,
                        ),
                    ),
                    truncated: false,
                };
            }
            let raw_line: &[u8] = if !scratch.pending.is_empty() {
                scratch.pending.extend_from_slice(current);
                &scratch.pending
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
                &mut scratch.extra_keys,
                &mut arena,
            ) {
                ParsedArtifactLine::Blank => {}
                ParsedArtifactLine::Fallback => {
                    return ArtifactPartitionResult {
                        arena,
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
                    arena.records.push(rec);
                    local_shared_pending = local_shared_pending.saturating_add(delta);
                    if local_shared_pending >= shared_quantum {
                        let flush = local_shared_pending;
                        local_shared_pending = 0;
                        let prev_shared = shared_retained.fetch_add(flush, Ordering::Relaxed);
                        if prev_shared.saturating_add(flush) > max_retained_bytes {
                            // Global shared budget exceeded; stop immediately to cap RSS.
                            return ArtifactPartitionResult {
                                arena,
                                first_meta,
                                stop: ArtifactPartitionStop::None,
                                truncated: true,
                            };
                        }
                    }
                }
            }
            scratch.pending.clear();
            line_start = line_end + 1;
            line_file_start = nl_file_off + 1;
        }
        if line_start < chunk.len() {
            let tail = &chunk[line_start..];
            let next_pending = scratch.pending.len() + tail.len();
            if next_pending > max_line_bytes {
                let first_boundary = first_exceed_64k_boundary(line_file_start, max_line_bytes);
                if pos >= first_boundary || pos >= part_end {
                    return ArtifactPartitionResult {
                        arena,
                        first_meta,
                        stop: ArtifactPartitionStop::LineTooLarge(
                            exact_64k_line_too_large_measured(
                                line_file_start,
                                pos,
                                max_line_bytes,
                            ),
                        ),
                        truncated: false,
                    };
                }
            }
            scratch.pending.extend_from_slice(tail);
        }
    }

    if !scratch.pending.is_empty() {
        let trimmed_cr = if scratch.pending.last() == Some(&b'\r') {
            &scratch.pending[..scratch.pending.len() - 1]
        } else {
            &scratch.pending
        };
        match parse_artifact_physical_line(
            trimmed_cr,
            expected_session_id,
            sid_u16,
            is_first_partition && first_meta.is_none(),
            &mut scratch.extra_keys,
            &mut arena,
        ) {
            ParsedArtifactLine::Blank => {}
            ParsedArtifactLine::Fallback => {
                return ArtifactPartitionResult {
                    arena,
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
                arena.records.push(rec);
                local_shared_pending = local_shared_pending.saturating_add(delta);
            }
        }
    }

    if local_shared_pending > 0 {
        let prev_shared = shared_retained.fetch_add(local_shared_pending, Ordering::Relaxed);
        if prev_shared.saturating_add(local_shared_pending) > max_retained_bytes {
            return ArtifactPartitionResult {
                arena,
                first_meta,
                stop: ArtifactPartitionStop::None,
                truncated: true,
            };
        }
    }

    ArtifactPartitionResult {
        arena,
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
) -> Option<Result<(ArtifactRecordArena, Option<ArtifactFirstMeta>), FileArtifactOutcome>> {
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
        if first_part.arena.records.is_empty()
            && matches!(first_part.stop, ArtifactPartitionStop::None)
            && !first_part.truncated
        {
            return None;
        }
    }

    let mut total_records = 0usize;
    let mut total_bytes = 0usize;
    for pr in part_results.iter().flatten() {
        total_records += pr.arena.records.len();
        total_bytes = match total_bytes.checked_add(pr.arena.bytes.len()) {
            Some(v) if v <= u32::MAX as usize => v,
            _ => return Some(Err(FileArtifactOutcome::Fallback)),
        };
    }
    let mut merged = ArtifactRecordArena {
        bytes: String::with_capacity(total_bytes),
        records: Vec::with_capacity(total_records),
    };
    let mut first_meta: Option<ArtifactFirstMeta> = None;
    let mut retained_bytes: usize = 0;

    for (idx, opt_pr) in part_results.into_iter().enumerate() {
        let Some(pr) = opt_pr else {
            return Some(Err(FileArtifactOutcome::Fallback));
        };
        if idx == 0 {
            first_meta = pr.first_meta;
        }
        let base_off = merged.bytes.len() as u32;
        merged.bytes.push_str(&pr.arena.bytes);
        for mut rec in pr.arena.records {
            retained_bytes = retained_bytes.saturating_add(rec.retained_delta);
            if retained_bytes > max_retained_bytes {
                return Some(Err(FileArtifactOutcome::RetainedTooLarge(retained_bytes)));
            }
            rec.uuid.offset += base_off;
            if rec.parent_uuid.len != 0 {
                rec.parent_uuid.offset += base_off;
            }
            merged.records.push(rec);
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

    Some(Ok((merged, first_meta)))
}

fn finalize_artifact_records(
    arena: ArtifactRecordArena,
    first_meta: Option<ArtifactFirstMeta>,
) -> FileArtifactOutcome {
    let ArtifactRecordArena { bytes, records } = arena;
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
    let mut has_dup_conv_uuid = false;
    for (idx, rec) in records.iter().enumerate() {
        if rec.role.is_conversation() {
            match first_by_uuid.entry(rec.uuid.slice(&bytes)) {
                std::collections::hash_map::Entry::Vacant(e) => {
                    e.insert(idx);
                }
                std::collections::hash_map::Entry::Occupied(_) => {
                    has_dup_conv_uuid = true;
                }
            }
        }
    }

    // Walk active chain from leaf to root; any cycle or gap falls back to JS.
    // Because `first_by_uuid` maps each distinct conversation UUID to a unique
    // canonical record index, a `Vec<bool>` indexed by canonical index is
    // isomorphic to a `HashSet<&str>` without hashing twice.
    let mut is_active_idx = vec![false; records.len()];
    let mut cur_idx = if !has_dup_conv_uuid {
        leaf_idx
    } else {
        match first_by_uuid.get(records[leaf_idx].uuid.slice(&bytes)) {
            Some(&idx) => idx,
            None => return FileArtifactOutcome::Fallback,
        }
    };
    let first_active_canon_idx = loop {
        if is_active_idx[cur_idx] {
            return FileArtifactOutcome::Fallback;
        }
        is_active_idx[cur_idx] = true;
        let Some(parent) = records[cur_idx].parent_uuid.opt_slice(&bytes) else {
            break cur_idx;
        };
        let next_idx = if !has_dup_conv_uuid
            && cur_idx > 0
            && records[cur_idx - 1].role.is_conversation()
            && records[cur_idx - 1].uuid.slice(&bytes) == parent
        {
            cur_idx - 1
        } else {
            let Some(&pidx) = first_by_uuid.get(parent) else {
                return FileArtifactOutcome::Fallback;
            };
            pidx
        };
        cur_idx = next_idx;
    };

    let artifact_parent_uuid = Some(records[leaf_idx].uuid.slice(&bytes).to_string());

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

    let is_active_uuid = |u: &str| -> bool {
        first_by_uuid
            .get(u)
            .map_or(false, |&idx| is_active_idx[idx])
    };

    // Reject duplicate UUID collisions between active conversation records and artifact records.
    for rec in &records {
        if rec.role == ArtifactRecordRole::Artifact && is_active_uuid(rec.uuid.slice(&bytes)) {
            return FileArtifactOutcome::Fallback;
        }
    }

    // Mirror selectActiveSideArtifactRecordUuids exactly.
    let first_active_uuid = records[first_active_canon_idx].uuid.slice(&bytes);
    let first_active_index = records
        .iter()
        .position(|r| r.uuid.slice(&bytes) == first_active_uuid);

    let len = records.len();
    let mut next_active = vec![false; len];
    let mut next_blocking = vec![false; len];
    let mut has_next_active = false;
    let mut has_next_blocking = false;
    for idx in (0..len).rev() {
        next_active[idx] = has_next_active;
        next_blocking[idx] = has_next_blocking;
        let rec = &records[idx];
        if is_active_uuid(rec.uuid.slice(&bytes)) {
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
        let rec_uuid = rec.uuid.slice(&bytes);
        if is_active_uuid(rec_uuid) {
            previous_active_uuid = Some(rec_uuid);
            continue;
        }
        if rec.role != ArtifactRecordRole::Artifact {
            continue;
        }
        let is_in_active_segment =
            !next_blocking[idx] && (next_active[idx] || previous_active_uuid.is_some());
        if let Some(parent) = rec.parent_uuid.opt_slice(&bytes) {
            if (is_active_uuid(parent) || included_side_uuids.contains(parent))
                && is_in_active_segment
                && (previous_active_uuid == Some(parent) || included_side_uuids.contains(parent))
            {
                selected_uuids.insert(rec_uuid);
                included_side_uuids.insert(rec_uuid);
            }
        } else if first_active_index.map_or(false, |fai| idx < fai) && is_in_active_segment {
            selected_uuids.insert(rec_uuid);
            included_side_uuids.insert(rec_uuid);
        }
    }

    let mut artifact_records: Vec<Vec<u8>> = Vec::with_capacity(selected_uuids.len());
    for rec in records {
        if rec.role == ArtifactRecordRole::Artifact
            && selected_uuids.contains(rec.uuid.slice(&bytes))
        {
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
    scratch: &mut ArtifactScanScratch,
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
                scratch,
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
            scratch,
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
        scratch,
    );

    if matches!(scanned, Err(FileArtifactOutcome::Deferred)) {
        return FileArtifactOutcome::Deferred;
    }

    match file.metadata() {
        Ok(after_meta) if file_stamp(&after_meta) == before_stamp => {}
        _ => return FileArtifactOutcome::Changed,
    }

    match scanned {
        Ok((arena, first_meta)) => finalize_artifact_records(arena, first_meta),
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
                out.write_all(raw)?;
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
        let mut scratch = ArtifactScanScratch::new();
        let outcome = scan_one_artifact_file(
            req,
            max_line_bytes,
            max_retained_bytes,
            threads,
            &stop,
            None,
            &mut scratch,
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
            s.spawn(move || {
                let mut scratch = ArtifactScanScratch::new();
                loop {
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
                    let mut worker_guard =
                        BatchWorkerGuard::enter(budget_ref, max_retained_bytes);
                    let outcome = scan_one_artifact_file(
                        req,
                        max_line_bytes,
                        max_retained_bytes,
                        1,
                        stop_ref,
                        Some(&mut worker_guard),
                        &mut scratch,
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
                }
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
    let mut deferred_scratch = ArtifactScanScratch::new();
    for idx in deferred_indices {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let req = &requests[idx];
        let outcome = scan_one_artifact_file(
            req,
            max_line_bytes,
            max_retained_bytes,
            1,
            &stop,
            None,
            &mut deferred_scratch,
        );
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::{p_scan_str_strict, p_skip_val_strict};

    #[test]
    fn artifact_find_lf_fast_and_swar_match_std_position() {
        for len in 0..=96usize {
            let base = vec![b'x'; len];
            assert_eq!(find_lf_fast(&base), None, "no-lf len={len}");
            assert_eq!(find_lf_swar(&base), None, "no-lf swar len={len}");
            for pos in 0..len {
                let mut buf = base.clone();
                buf[pos] = b'\n';
                if pos + 7 < len {
                    buf[pos + 7] = b'\n';
                }
                let expected = buf.iter().position(|&b| b == b'\n');
                assert_eq!(find_lf_fast(&buf), expected, "fast len={len} pos={pos}");
                assert_eq!(find_lf_swar(&buf), expected, "swar len={len} pos={pos}");
            }
        }
    }

    #[test]
    fn artifact_validate_utf8_char_matches_std_str_from_utf8() {
        // Test every lead byte 0x80..=0xFF across 1-, 2-, 3-, and 4-byte shapes.
        let sample_conts: &[u8] = &[0x00, 0x7F, 0x80, 0x8F, 0x90, 0x9F, 0xA0, 0xBF, 0xC0];
        for lead in 0x80u8..=0xFFu8 {
            // 1-byte truncated
            let s1 = [lead];
            assert_eq!(a_validate_utf8_char(&s1, 0), None);
            // 2-byte
            for &c1 in sample_conts {
                let s2 = [lead, c1];
                let expected = std::str::from_utf8(&s2).ok().map(|_| 2);
                assert_eq!(
                    a_validate_utf8_char(&s2, 0),
                    expected,
                    "2-byte {:02X} {:02X}",
                    lead,
                    c1
                );
            }
            // 3-byte
            for &c1 in sample_conts {
                for &c2 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                    let s3 = [lead, c1, c2];
                    let std_ok = match std::str::from_utf8(&s3) {
                        Ok(s) => s.chars().next().map(|ch| ch.len_utf8()),
                        Err(e) => {
                            if e.valid_up_to() > 0 {
                                Some(e.valid_up_to())
                            } else {
                                None
                            }
                        }
                    };
                    assert_eq!(
                        a_validate_utf8_char(&s3, 0),
                        std_ok,
                        "3-byte {:02X} {:02X} {:02X}",
                        lead,
                        c1,
                        c2
                    );
                }
            }
            // 4-byte
            if (0xF0..=0xF5).contains(&lead) {
                for &c1 in sample_conts {
                    for &c2 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                        for &c3 in &[0x7Fu8, 0x80, 0xBF, 0xC0] {
                            let s4 = [lead, c1, c2, c3];
                            let expected = std::str::from_utf8(&s4).ok().map(|_| 4);
                            assert_eq!(
                                a_validate_utf8_char(&s4, 0),
                                expected,
                                "4-byte {:02X} {:02X} {:02X} {:02X}",
                                lead,
                                c1,
                                c2,
                                c3
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn artifact_scan_str_strict_utf8_matches_p_scan_str_plus_utf8() {
        let check = |raw: &[u8]| {
            let expected = p_scan_str_strict(raw, 0).and_then(|(end, esc)| {
                std::str::from_utf8(&raw[..end]).ok().map(|_| (end, esc))
            });
            assert_eq!(
                a_scan_str_strict_utf8(raw, 0),
                expected,
                "fast mismatch for {:?}",
                raw
            );
            assert_eq!(
                a_scan_str_strict_utf8_swar(raw, 0),
                expected,
                "swar mismatch for {:?}",
                raw
            );
        };

        // Sweep plain ASCII lengths 0..=80 across 16B/32B SIMD and 8B SWAR boundaries.
        for len in 0..=80usize {
            let mut v = Vec::with_capacity(len + 6);
            v.push(b'"');
            v.extend(std::iter::repeat(b'a').take(len));
            v.push(b'"');
            v.extend_from_slice(b",\"x\"");
            check(&v);
        }

        // Valid and invalid escapes across offsets 0..=40.
        for pad in [0usize, 1, 7, 14, 15, 16, 17, 30, 31, 32, 33, 40] {
            for esc in [
                b"\\\"".as_slice(),
                b"\\\\",
                b"\\/",
                b"\\b",
                b"\\f",
                b"\\n",
                b"\\r",
                b"\\t",
                b"\\u0041",
                b"\\uD83D\\uDE00",
                b"\\x",
                b"\\u123",
                b"\\u123g",
                b"\\",
            ] {
                let mut v = vec![b'"'];
                v.extend(std::iter::repeat(b'z').take(pad));
                v.extend_from_slice(esc);
                v.extend_from_slice(b"tail\"");
                check(&v);
            }

            // Unescaped control bytes and valid/invalid UTF-8 at every alignment boundary.
            for payload in [
                &[0x00u8][..],
                &[0x0B],
                &[0x0C],
                &[0x1F],
                &[0x80],
                &[0xC0, 0x80],
                &[0xED, 0xA0, 0x80],
                &[0xF4, 0x90, 0x80, 0x80],
                &[0xE4, 0xB8], // truncated 3-byte UTF-8 before quote
                "é".as_bytes(),
                "中".as_bytes(),
                "🚀".as_bytes(),
            ] {
                let mut v = vec![b'"'];
                v.extend(std::iter::repeat(b'k').take(pad));
                v.extend_from_slice(payload);
                v.extend_from_slice(b"end\"");
                check(&v);
            }
        }

        // Unterminated strings of various lengths.
        for len in [0usize, 1, 8, 16, 32, 48] {
            let mut v = vec![b'"'];
            v.extend(std::iter::repeat(b'q').take(len));
            check(&v);
        }
    }

    #[test]
    fn artifact_skip_val_strict_utf8_matches_p_skip_val_and_depth_limit() {
        let check = |raw: &[u8]| {
            let expected = p_skip_val_strict(raw, 0)
                .and_then(|end| std::str::from_utf8(&raw[..end]).ok().map(|_| end));
            assert_eq!(
                a_skip_val_strict_utf8(raw, 0),
                expected,
                "skip_val mismatch for {:?}",
                raw
            );
        };

        for sample in [
            br#"{}"#.as_slice(),
            br#"[]"#,
            br#"{"a":"b","c":123,"d":-0.5e+2,"e":true,"f":false,"g":null,"h":[1,{"k":"v"}]}"#,
            br#" { "a" : [ 1 , 2 , { "nested" : "ok" } ] } "#,
            br#"{"files":{"/a/b.ts":{"hash":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}}"#,
            br#"{"a":1,}"#,
            br#"[1,]"#,
            br#"{"a":01}"#,
            br#"{"a":1.}"#,
            br#"{"a":1e+}"#,
            br#"{"a":tru}"#,
            br#"{"a":fals}"#,
            br#"{"a":nul}"#,
            br#"{"a":1"b":2}"#,
            b"\x0c{\"a\":1}",
            b"{\"a\":\x0b1}",
            b"{\"a\":\"ok\x00bad\"}",
            b"{\"a\":{\"b\":[\"bad\xffutf8\"]}}",
            "{\"emoji\":\"🚀\",\"cjk\":\"中文\"}".as_bytes(),
        ] {
            check(sample);
        }

        // Exact nesting depth limit 256 (matching p_skip_val_strict_with_stack).
        for depth in [255usize, 256, 257] {
            let nested_arr = format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
            check(nested_arr.as_bytes());
            let nested_empty = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
            check(nested_empty.as_bytes());
            let nested_obj = format!(
                "{}1{}",
                "{\"a\":".repeat(depth),
                "}".repeat(depth)
            );
            check(nested_obj.as_bytes());
        }
    }

    #[test]
    fn artifact_exact_64k_line_too_large_matches_chunked_js_reader() {
        fn simulate_js_64k(
            line_file_start: u64,
            line_len: u64,
            has_nl: bool,
            max_line_bytes: usize,
        ) -> Option<usize> {
            const CHUNK: u64 = 64 * 1024;
            let nl_off = line_file_start + line_len;
            let file_end = if has_nl { nl_off + 1 } else { nl_off };
            let mut pos = (line_file_start / CHUNK) * CHUNK;
            let mut pending: u64 = 0;
            while pos < file_end {
                let chunk_end = (pos + CHUNK).min(file_end);
                let seg_start = pos.max(line_file_start);
                if has_nl && nl_off >= seg_start && nl_off < chunk_end {
                    let total = pending + (nl_off - seg_start);
                    if total > max_line_bytes as u64 {
                        return Some(total as usize);
                    }
                    return None;
                }
                pending += chunk_end - seg_start;
                if pending > max_line_bytes as u64 {
                    return Some(pending as usize);
                }
                pos = chunk_end;
            }
            None
        }

        for &start in &[0u64, 1, 10, 65535, 65536, 65537, 131071] {
            for &max_b in &[10usize, 100, 65525, 65535, 65536, 65537, 100_000, 200_000] {
                for &len in &[
                    (max_b as u64) + 1,
                    (max_b as u64) + 100,
                    65535,
                    65536,
                    65537,
                    131072,
                    262144,
                    300_000,
                ] {
                    if len <= max_b as u64 {
                        continue;
                    }
                    for &has_nl in &[true, false] {
                        let expected = simulate_js_64k(start, len, has_nl, max_b).unwrap();
                        let got = exact_64k_line_too_large_measured(start, start + len, max_b);
                        assert_eq!(
                            got, expected,
                            "start={start} max={max_b} len={len} has_nl={has_nl}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn artifact_parse_physical_line_handles_edge_cases_and_unknown_keys() {
        let sid = "11111111-1111-1111-1111-111111111111";
        let sid_u16 = a_utf16_len(sid);
        let mut extra = Vec::new();
        let mut arena = ArtifactRecordArena::new();

        // 1. Blank lines (ASCII and JS Unicode whitespace).
        assert!(matches!(
            parse_artifact_physical_line(b"   \t  ", sid, sid_u16, true, &mut extra, &mut arena),
            ParsedArtifactLine::Blank
        ));
        assert!(matches!(
            parse_artifact_physical_line(
                "\u{FEFF}\u{3000}".as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Blank
        ));

        // 2. Leading/trailing form-feed 0x0C around JSON object must fall back (RFC 8259).
        let valid_obj = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\",\"cwd\":\"/p\",\"version\":\"1\"}}"
        );
        let with_ff = format!("\x0c{valid_obj}");
        assert!(matches!(
            parse_artifact_physical_line(
                with_ff.as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 3. Reversed key order (subtype before type, heavy payload before metadata) + >16 unknown keys.
        let mut unknown_kvs = String::new();
        for k in 0..20 {
            unknown_kvs.push_str(&format!("\"x{k}\":{k},"));
        }
        let reordered = format!(
            "{{{unknown_kvs}\"systemPayload\":{{\"a\":[1,2]}},\"subtype\":\"session_artifact_event\",\"type\":\"system\",\"timestamp\":\"2026-12-01T00:00:00.000Z\",\"sessionId\":\"{sid}\",\"parentUuid\":\"u0\",\"uuid\":\"a1\"}}"
        );
        match parse_artifact_physical_line(
            reordered.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert_eq!(rec.uuid.slice(&arena.bytes), "a1");
                assert_eq!(rec.parent_uuid.opt_slice(&arena.bytes), Some("u0"));
                assert!(rec.role == ArtifactRecordRole::Artifact);
                assert!(rec.raw_artifact.is_some());
            }
            _ => panic!("expected Artifact record for reordered line with 20 unknown keys"),
        }

        // 4. Duplicate unknown key (>16 unknown keys HashSet path) must fall back.
        let dup_unknown = format!(
            "{{{unknown_kvs}\"x19\":99,\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                dup_unknown.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 5. Duplicate known key, escaped key, truncated tail, invalid UTF-8 in payload, null cwd on first vs non-first.
        let null_cwd = format!(
            "{{\"uuid\":\"u2\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"user\",\"cwd\":null,\"version\":null}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                null_cwd.as_bytes(),
                sid,
                sid_u16,
                true,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));
        assert!(matches!(
            parse_artifact_physical_line(
                null_cwd.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Record(_, None)
        ));

        let dup_known = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\",\"type\":\"assistant\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                dup_known.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        let truncated = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"ui_telemetry\",\"systemPayload\":{{\"executionId\":\"58"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                truncated.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        let mut bad_utf8_payload = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"tool_result\",\"toolCallResult\":\""
        )
        .into_bytes();
        bad_utf8_payload.extend_from_slice(&[0xFF, 0xFE, b'"', b'}']);
        assert!(matches!(
            parse_artifact_physical_line(
                &bad_utf8_payload,
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));

        // 6. Unicode-escaped subtype and lone surrogate rejection.
        let esc_sub = format!(
            "{{\"uuid\":\"a2\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_\\u0065vent\"}}"
        );
        match parse_artifact_physical_line(
            esc_sub.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert!(rec.role == ArtifactRecordRole::Artifact);
            }
            _ => panic!("expected escaped artifact subtype to parse"),
        }
        let lone_surr_uuid = format!(
            "{{\"uuid\":\"\\uD800\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"type\":\"user\"}}"
        );
        assert!(matches!(
            parse_artifact_physical_line(
                lone_surr_uuid.as_bytes(),
                sid,
                sid_u16,
                false,
                &mut extra,
                &mut arena
            ),
            ParsedArtifactLine::Fallback
        ));
    }

    #[test]
    fn artifact_finalize_handles_linear_dup_cycle_and_pre_root_collision() {
        let make_arena = |items: &[(&str, Option<&str>, ArtifactRecordRole, Option<&str>)]| {
            let mut arena = ArtifactRecordArena::new();
            for &(u, p, role, raw) in items {
                let uuid = arena.push_str(u).unwrap();
                let parent_uuid = match p {
                    Some(ps) => arena.push_str(ps).unwrap(),
                    None => ArenaStr::NONE,
                };
                arena.records.push(ArtifactLeanRecord {
                    uuid,
                    parent_uuid,
                    role,
                    retained_delta: 256,
                    raw_artifact: raw.map(|s| s.as_bytes().to_vec()),
                });
            }
            arena
        };

        // 1. Linear chain without artifacts.
        let linear = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "a1",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
        ]);
        match finalize_artifact_records(linear, None) {
            FileArtifactOutcome::Ok {
                artifact_parent_uuid,
                artifact_records,
                ..
            } => {
                assert_eq!(artifact_parent_uuid.as_deref(), Some("a1"));
                assert!(artifact_records.is_empty());
            }
            _ => panic!("expected Ok for linear chain"),
        }

        // 2. Duplicate conversation UUID forming cycle (u2 appears after u1 pointing to u1, then earlier u1 points to u2).
        let dup_cycle = make_arena(&[
            (
                "u1",
                Some("u2"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "u2",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "u2",
                None,
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
        ]);
        assert!(matches!(
            finalize_artifact_records(dup_cycle, None),
            FileArtifactOutcome::Fallback
        ));

        // 3. Rewound branch excludes rewound artifact and keeps active artifact.
        let rewound = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "a1",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "art-rewound",
                Some("a1"),
                ArtifactRecordRole::Artifact,
                Some("{\"rewound\":true}"),
            ),
            (
                "a2",
                Some("u1"),
                ArtifactRecordRole::ConversationNonSystem,
                None,
            ),
            (
                "art-active",
                Some("a2"),
                ArtifactRecordRole::Artifact,
                Some("{\"active\":true}"),
            ),
        ]);
        match finalize_artifact_records(rewound, None) {
            FileArtifactOutcome::Ok {
                artifact_parent_uuid,
                artifact_records,
                ..
            } => {
                assert_eq!(artifact_parent_uuid.as_deref(), Some("a2"));
                assert_eq!(artifact_records, vec![b"{\"active\":true}".to_vec()]);
            }
            _ => panic!("expected Ok with only active artifact"),
        }

        // 4. Artifact colliding with active conversation UUID must fall back.
        let collision = make_arena(&[
            ("u1", None, ArtifactRecordRole::ConversationNonSystem, None),
            (
                "u1",
                Some("u1"),
                ArtifactRecordRole::Artifact,
                Some("{\"bad\":true}"),
            ),
        ]);
        assert!(matches!(
            finalize_artifact_records(collision, None),
            FileArtifactOutcome::Fallback
        ));
    }

    #[test]
    fn artifact_utf16_len_validated_utf8_and_trim_match_str() {
        for sample in [
            "",
            "plain ascii",
            " \t {\"a\":\"hello\"} \t ",
            "éñü",
            "中文测试",
            "🚀🎉𐐷",
            "mix-é-中-🚀-end",
            " \t {\"title\":\"🚀中文é\"} \t ",
        ] {
            assert_eq!(
                a_utf16_len_validated_utf8(sample.as_bytes()),
                a_utf16_len(sample),
                "utf16 len mismatch for {:?}",
                sample
            );
            assert_eq!(
                a_trim_json_ws(sample.as_bytes()),
                sample
                    .trim_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n'))
                    .as_bytes(),
                "trim mismatch for {:?}",
                sample
            );
        }

        // Artifact record with invalid UTF-8 (overlong / lone surrogate / 0xFF) inside its
        // payload must still fail closed on the single fused scan without a second from_utf8 pass.
        let sid = "11111111-1111-1111-1111-111111111111";
        let sid_u16 = a_utf16_len(sid);
        let mut extra = Vec::new();
        let mut arena = ArtifactRecordArena::new();
        for bad_bytes in [
            &[0xC0u8, 0x80][..],
            &[0xE0, 0x9F, 0x80],
            &[0xED, 0xA0, 0x80],
            &[0xFF],
        ] {
            let mut line = format!(
                "{{\"uuid\":\"art-bad\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_event\",\"systemPayload\":{{\"blob\":\""
            )
            .into_bytes();
            line.extend_from_slice(bad_bytes);
            line.extend_from_slice(b"\"}}");
            assert!(matches!(
                parse_artifact_physical_line(
                    &line,
                    sid,
                    sid_u16,
                    false,
                    &mut extra,
                    &mut arena
                ),
                ParsedArtifactLine::Fallback
            ));
        }

        // Valid multi-byte UTF-8 artifact line preserves exact bytes and UTF-16 retained_delta.
        let valid_art = format!(
            "  {{\"uuid\":\"art-ok\",\"parentUuid\":\"u1\",\"sessionId\":\"{sid}\",\"type\":\"system\",\"subtype\":\"session_artifact_event\",\"systemPayload\":{{\"title\":\"🚀中文é\"}}}}  "
        );
        match parse_artifact_physical_line(
            valid_art.as_bytes(),
            sid,
            sid_u16,
            false,
            &mut extra,
            &mut arena,
        ) {
            ParsedArtifactLine::Record(rec, None) => {
                assert_eq!(
                    rec.retained_delta,
                    256 + a_utf16_len(&valid_art) * 2
                );
                assert_eq!(
                    rec.raw_artifact.as_deref(),
                    Some(valid_art.trim().as_bytes())
                );
            }
            _ => panic!("expected valid multi-byte artifact record"),
        }
    }
}
