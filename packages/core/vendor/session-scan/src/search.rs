// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

#[cfg(unix)]
use std::cmp::Reverse;
use std::collections::BTreeMap;
#[cfg(unix)]
use std::collections::BinaryHeap;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
#[cfg(unix)]
use std::sync::{Arc, Condvar};
#[cfg(unix)]
use std::time::Duration;
use std::time::Instant;

use crate::json::{
    contains_bytes_anchored, find_line_break, find_quote_or_backslash, has_zero_byte,
    is_js_whitespace, scan_string_token, trim_js_line_bytes, write_json_str, Depth1, Depth1Step,
    JsonParser, SearchTextValue,
};
#[cfg(unix)]
use crate::platform::pread_at_unix;
use crate::platform::{
    file_dev_ino, is_session_file_name, open_regular_nofollow, system_time_to_ms, SafeOpen,
};
use crate::thread_pool::parallel_workers;

// ---------- Subcommand: search-sessions ----------

const SEARCH_READ_BUF_SIZE: usize = 256 * 1024;
pub(crate) const MAX_SEARCH_LINE_BYTES: usize = 64 * 1024 * 1024;
const PREFILTER_MAX_NEEDLE_BYTES: usize = 64;
pub(crate) const SEARCH_PARALLEL_FILE_MIN_BYTES: u64 = 8 * 1024 * 1024;
#[cfg(unix)]
const SEARCH_PROBE_BYTES: u64 = 2 * 1024 * 1024;
#[cfg(unix)]
const SEARCH_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Minimum spacing between `progress` lines. A cold-cache scan of a multi-GB
/// chats dir emits no `match`/`fallback` at all, so without these the caller's
/// inactivity watchdog cannot tell "still reading" from "wedged".
const SEARCH_PROGRESS_INTERVAL_MS: u128 = 200;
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

pub(crate) fn normalize_search_query(raw: &str) -> String {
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

#[inline(always)]
fn eq_byte_mask_u64(w: u64, splat: u64) -> u64 {
    let x = w ^ splat;
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080
}

#[inline(always)]
fn find_last_line_break(b: &[u8]) -> Option<usize> {
    const LF_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A;
    const CR_MASK: u64 = 0x0D0D_0D0D_0D0D_0D0D;
    let mut i = b.len();
    while i >= 8 {
        let s = i - 8;
        let chunk = u64::from_ne_bytes([
            b[s],
            b[s + 1],
            b[s + 2],
            b[s + 3],
            b[s + 4],
            b[s + 5],
            b[s + 6],
            b[s + 7],
        ]);
        if has_zero_byte(chunk ^ LF_MASK) || has_zero_byte(chunk ^ CR_MASK) {
            break;
        }
        i = s;
    }
    while i > 0 {
        i -= 1;
        let c = b[i];
        if c == b'\n' || c == b'\r' {
            return Some(i);
        }
    }
    None
}

// ---------- Sound Byte-Level Prefilter (Zero False Negatives) ----------

/// Exhaustively verified across all 1,114,112 Unicode code points against V8
/// `toLowerCase()` + `ς → σ`: no distinct code point folds into these ranges,
/// and no non-`\u` JSON escape can synthesize printable ASCII outside `"`, `\`, `/`.
#[inline]
fn is_safe_prefilter_char(c: char) -> bool {
    if c.is_ascii() {
        let b = c as u8;
        return (0x21..=0x7E).contains(&b) && b != b'"' && b != b'\\' && b != b'/';
    }
    let cp = c as u32;
    matches!(
        cp,
        0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7A3
            | 0x1F300..=0x1FAFF
    )
}

#[inline]
fn prefilter_byte_rarity(b: u8) -> usize {
    if b >= 0x80 {
        return 100;
    }
    match b {
        b'e' | b't' | b'a' | b'o' | b'i' | b'n' | b's' | b'r' => 10,
        b'u' | b'c' | b'l' | b'd' | b'h' => 22,
        b'a'..=b'z' => 42,
        _ => 65,
    }
}

#[inline(always)]
fn matches_needle_at(hay: &[u8], start: usize, needle: &[u8], is_alpha: &[bool]) -> bool {
    let nlen = needle.len();
    if start + nlen > hay.len() {
        return false;
    }
    let slice = &hay[start..start + nlen];
    for j in 0..nlen {
        let b = slice[j];
        let want = needle[j];
        if is_alpha[j] {
            if (b | 0x20) != want {
                return false;
            }
        } else if b != want {
            return false;
        }
    }
    true
}

fn prefilter_may_match_scalar(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    has_i: bool,
    has_k: bool,
) -> bool {
    let len = hay.len();
    let nlen = needle.len();
    let n0 = needle[0];
    let n0_alpha = is_alpha[0];
    let mut i = 0usize;
    while i < len {
        let b = hay[i];
        if b == b'\\' && i + 1 < len && hay[i + 1] == b'u' {
            return true;
        }
        if has_i && b == 0xC4 && i + 1 < len && hay[i + 1] == 0xB0 {
            return true;
        }
        if has_k && b == 0xE2 && i + 2 < len && hay[i + 1] == 0x84 && hay[i + 2] == 0xAA {
            return true;
        }
        let head_ok = if n0_alpha { (b | 0x20) == n0 } else { b == n0 };
        if head_ok && i + nlen <= len && matches_needle_at(hay, i, needle, is_alpha) {
            return true;
        }
        i += 1;
    }
    false
}

fn prefilter_may_match_swar(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    anchor0: usize,
    has_i: bool,
    has_k: bool,
) -> bool {
    let len = hay.len();
    let nlen = needle.len();
    if len < 8 {
        return prefilter_may_match_scalar(hay, needle, is_alpha, has_i, has_k);
    }

    const BS_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const U_MASK: u64 = 0x7575_7575_7575_7575;
    const OR20: u64 = 0x2020_2020_2020_2020;
    const C4_MASK: u64 = 0xC4C4_C4C4_C4C4_C4C4;
    const B0_MASK: u64 = 0xB0B0_B0B0_B0B0_B0B0;
    const E2_MASK: u64 = 0xE2E2_E2E2_E2E2_E2E2;
    const B84_MASK: u64 = 0x8484_8484_8484_8484;

    let a0_splat = u64::from_le_bytes([needle[anchor0]; 8]);
    let a0_alpha = is_alpha[anchor0];
    let has_pair = nlen >= 2;
    let a1_splat = if has_pair {
        u64::from_le_bytes([needle[anchor0 + 1]; 8])
    } else {
        0
    };
    let a1_alpha = if has_pair {
        is_alpha[anchor0 + 1]
    } else {
        false
    };

    let mut prev_bs = false;
    let mut prev_a0 = false;
    let mut prev_c4 = false;
    let mut prev_e2 = false;
    let mut i = 0usize;

    while i + 8 <= len {
        let w = u64::from_le_bytes([
            hay[i],
            hay[i + 1],
            hay[i + 2],
            hay[i + 3],
            hay[i + 4],
            hay[i + 5],
            hay[i + 6],
            hay[i + 7],
        ]);

        let m_bs = eq_byte_mask_u64(w, BS_MASK);
        let m_u = eq_byte_mask_u64(w, U_MASK);
        if ((m_bs << 8) | if prev_bs { 0x80 } else { 0 }) & m_u != 0 {
            return true;
        }
        prev_bs = (m_bs >> 56) != 0;

        if has_i {
            let m_c4 = eq_byte_mask_u64(w, C4_MASK);
            let m_b0 = eq_byte_mask_u64(w, B0_MASK);
            if ((m_c4 << 8) | if prev_c4 { 0x80 } else { 0 }) & m_b0 != 0 {
                return true;
            }
            prev_c4 = (m_c4 >> 56) != 0;
        }

        if has_k {
            let m_e2 = eq_byte_mask_u64(w, E2_MASK);
            let m_84 = eq_byte_mask_u64(w, B84_MASK);
            let mut mk = ((m_e2 << 8) | if prev_e2 { 0x80 } else { 0 }) & m_84;
            prev_e2 = (m_e2 >> 56) != 0;
            while mk != 0 {
                let lane = (mk.trailing_zeros() / 8) as usize;
                let pos84 = i + lane;
                if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                    return true;
                }
                mk &= mk - 1;
            }
        }

        let w0 = if a0_alpha { w | OR20 } else { w };
        let m0 = eq_byte_mask_u64(w0, a0_splat);
        if !has_pair {
            if m0 != 0 {
                return true;
            }
        } else {
            let w1 = if a1_alpha { w | OR20 } else { w };
            let m1 = eq_byte_mask_u64(w1, a1_splat);
            let mut mp = ((m0 << 8) | if prev_a0 { 0x80 } else { 0 }) & m1;
            prev_a0 = (m0 >> 56) != 0;
            while mp != 0 {
                let lane = (mp.trailing_zeros() / 8) as usize;
                let pos1 = i + lane;
                if pos1 >= anchor0 + 1 {
                    let cand = pos1 - (anchor0 + 1);
                    if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                        return true;
                    }
                }
                mp &= mp - 1;
            }
        }

        i += 8;
    }

    let overlap = nlen.max(3) - 1;
    let tail_start = i.saturating_sub(overlap);
    prefilter_may_match_scalar(&hay[tail_start..], needle, is_alpha, has_i, has_k)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn prefilter_may_match_avx2(
    hay: &[u8],
    needle: &[u8],
    is_alpha: &[bool],
    anchor0: usize,
    has_i: bool,
    has_k: bool,
) -> bool {
    use std::arch::x86_64::*;

    let len = hay.len();
    let nlen = needle.len();
    if len < 32 {
        return prefilter_may_match_swar(hay, needle, is_alpha, anchor0, has_i, has_k);
    }

    let v_bs = _mm256_set1_epi8(b'\\' as i8);
    let v_u = _mm256_set1_epi8(b'u' as i8);
    let v_20 = _mm256_set1_epi8(0x20);
    let v_zero = _mm256_setzero_si256();
    let v_a0 = _mm256_set1_epi8(needle[anchor0] as i8);
    let v_or0 = if is_alpha[anchor0] { v_20 } else { v_zero };

    let mut i = 0usize;
    if nlen >= 2 && !has_i && !has_k {
        let v_a1 = _mm256_set1_epi8(needle[anchor0 + 1] as i8);
        let v_or1 = if is_alpha[anchor0 + 1] { v_20 } else { v_zero };
        let mut prev_bs = 0u32;
        let mut prev_a0 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            let m1 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or1), v_a1)) as u32;
            let mut mp = ((m0 << 1) | prev_a0) & m1;
            prev_a0 = m0 >> 31;

            if (m_bsu | mp) != 0 {
                if m_bsu != 0 {
                    return true;
                }
                while mp != 0 {
                    let tz = mp.trailing_zeros() as usize;
                    let pos1 = i + tz;
                    if pos1 >= anchor0 + 1 {
                        let cand = pos1 - (anchor0 + 1);
                        if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                            return true;
                        }
                    }
                    mp &= mp - 1;
                }
            }
            i += 32;
        }
    } else if nlen >= 2 {
        let v_a1 = _mm256_set1_epi8(needle[anchor0 + 1] as i8);
        let v_or1 = if is_alpha[anchor0 + 1] { v_20 } else { v_zero };
        let v_c4 = _mm256_set1_epi8(0xC4u8 as i8);
        let v_b0 = _mm256_set1_epi8(0xB0u8 as i8);
        let v_e2 = _mm256_set1_epi8(0xE2u8 as i8);
        let v_84 = _mm256_set1_epi8(0x84u8 as i8);
        let mut prev_bs = 0u32;
        let mut prev_a0 = 0u32;
        let mut prev_c4 = 0u32;
        let mut prev_e2 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m_i = if has_i {
                let m_c4 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_c4)) as u32;
                let m_b0 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_b0)) as u32;
                let r = ((m_c4 << 1) | prev_c4) & m_b0;
                prev_c4 = m_c4 >> 31;
                r
            } else {
                0
            };

            let mut mk = if has_k {
                let m_e2 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_e2)) as u32;
                let m_84 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_84)) as u32;
                let r = ((m_e2 << 1) | prev_e2) & m_84;
                prev_e2 = m_e2 >> 31;
                r
            } else {
                0
            };

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            let m1 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or1), v_a1)) as u32;
            let mut mp = ((m0 << 1) | prev_a0) & m1;
            prev_a0 = m0 >> 31;

            if (m_bsu | m_i | mk | mp) != 0 {
                if (m_bsu | m_i) != 0 {
                    return true;
                }
                while mk != 0 {
                    let tz = mk.trailing_zeros() as usize;
                    let pos84 = i + tz;
                    if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                        return true;
                    }
                    mk &= mk - 1;
                }
                while mp != 0 {
                    let tz = mp.trailing_zeros() as usize;
                    let pos1 = i + tz;
                    if pos1 >= anchor0 + 1 {
                        let cand = pos1 - (anchor0 + 1);
                        if cand + nlen <= len && matches_needle_at(hay, cand, needle, is_alpha) {
                            return true;
                        }
                    }
                    mp &= mp - 1;
                }
            }
            i += 32;
        }
    } else {
        let v_c4 = _mm256_set1_epi8(0xC4u8 as i8);
        let v_b0 = _mm256_set1_epi8(0xB0u8 as i8);
        let v_e2 = _mm256_set1_epi8(0xE2u8 as i8);
        let v_84 = _mm256_set1_epi8(0x84u8 as i8);
        let mut prev_bs = 0u32;
        let mut prev_c4 = 0u32;
        let mut prev_e2 = 0u32;

        while i + 32 <= len {
            let chunk = _mm256_loadu_si256(hay.as_ptr().add(i) as *const __m256i);
            let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
            let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
            let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
            prev_bs = m_bs >> 31;

            let m0 =
                _mm256_movemask_epi8(_mm256_cmpeq_epi8(_mm256_or_si256(chunk, v_or0), v_a0)) as u32;
            if (m_bsu | m0) != 0 {
                return true;
            }
            if has_i {
                let m_c4 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_c4)) as u32;
                let m_b0 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_b0)) as u32;
                if (((m_c4 << 1) | prev_c4) & m_b0) != 0 {
                    return true;
                }
                prev_c4 = m_c4 >> 31;
            }
            if has_k {
                let m_e2 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_e2)) as u32;
                let m_84 = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_84)) as u32;
                let mut mk = ((m_e2 << 1) | prev_e2) & m_84;
                prev_e2 = m_e2 >> 31;
                while mk != 0 {
                    let tz = mk.trailing_zeros() as usize;
                    let pos84 = i + tz;
                    if pos84 + 1 < len && hay[pos84 + 1] == 0xAA {
                        return true;
                    }
                    mk &= mk - 1;
                }
            }
            i += 32;
        }
    }

    let overlap = nlen.max(3) - 1;
    let tail_start = i.saturating_sub(overlap);
    prefilter_may_match_scalar(&hay[tail_start..], needle, is_alpha, has_i, has_k)
}

/// Single-pass check returning `true` iff `tail` contains `\u`, OR contains BOTH
/// `"type"` and (`"user"` or `"assistant"`). Used to skip `verify_disqualified_tail`
/// on ~98% of non-searchable `system:*` and `tool_result` lines in one memory pass.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn tail_may_override_or_glue_avx2(tail: &[u8]) -> bool {
    use std::arch::x86_64::*;

    let len = tail.len();
    let v_bs = _mm256_set1_epi8(b'\\' as i8);
    let v_u = _mm256_set1_epi8(b'u' as i8);
    let v_a = _mm256_set1_epi8(b'a' as i8);
    let v_s = _mm256_set1_epi8(b's' as i8);
    let v_t = _mm256_set1_epi8(b't' as i8);
    let v_y = _mm256_set1_epi8(b'y' as i8);

    let mut prev_bs = 0u32;
    let mut prev_ua = 0u32;
    let mut prev_t = 0u32;
    let mut saw_ua = false;
    let mut saw_type = false;
    let mut i = 0usize;

    while i + 32 <= len {
        let chunk = _mm256_loadu_si256(tail.as_ptr().add(i) as *const __m256i);
        let m_bs = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_bs)) as u32;
        let m_u = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_u)) as u32;
        let m_bsu = ((m_bs << 1) | prev_bs) & m_u;
        prev_bs = m_bs >> 31;

        let m_ua = if saw_ua {
            0
        } else {
            let m_a = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_a)) as u32;
            let m_s = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_s)) as u32;
            let m_u_or_a = m_u | m_a;
            let r = ((m_u_or_a << 1) | prev_ua) & m_s;
            prev_ua = m_u_or_a >> 31;
            r
        };

        let m_ty = if saw_type {
            0
        } else {
            let m_t = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_t)) as u32;
            let m_y = _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, v_y)) as u32;
            let r = ((m_t << 1) | prev_t) & m_y;
            prev_t = m_t >> 31;
            r
        };

        if (m_bsu | m_ua | m_ty) != 0 {
            if m_bsu != 0 {
                return true;
            }
            let mut m = m_ua;
            while m != 0 {
                let pos_s = i + m.trailing_zeros() as usize;
                if pos_s >= 2 {
                    let cand = pos_s - 2;
                    if (cand + 6 <= len && &tail[cand..cand + 6] == b"\"user\"")
                        || (cand + 11 <= len && &tail[cand..cand + 11] == b"\"assistant\"")
                    {
                        saw_ua = true;
                        if saw_type {
                            return true;
                        }
                        break;
                    }
                }
                m &= m - 1;
            }
            let mut mt = m_ty;
            while mt != 0 {
                let pos_y = i + mt.trailing_zeros() as usize;
                if pos_y >= 2 {
                    let cand = pos_y - 2;
                    if cand + 6 <= len && &tail[cand..cand + 6] == b"\"type\"" {
                        saw_type = true;
                        if saw_ua {
                            return true;
                        }
                        break;
                    }
                }
                mt &= mt - 1;
            }
        }
        i += 32;
    }

    let rem = &tail[i.saturating_sub(10)..];
    if contains_bytes_anchored(rem, b"\\u", 0) {
        return true;
    }
    if !saw_ua
        && (contains_bytes_anchored(rem, b"\"user\"", 1)
            || contains_bytes_anchored(rem, b"\"assistant\"", 1))
    {
        saw_ua = true;
    }
    if !saw_type && contains_bytes_anchored(rem, b"\"type\"", 1) {
        saw_type = true;
    }
    saw_ua && saw_type
}

fn tail_may_override_or_glue_swar(tail: &[u8]) -> bool {
    let len = tail.len();
    const BS_MASK: u64 = 0x5C5C_5C5C_5C5C_5C5C;
    const U_MASK: u64 = 0x7575_7575_7575_7575;
    const A_MASK: u64 = 0x6161_6161_6161_6161;
    const S_MASK: u64 = 0x7373_7373_7373_7373;
    const T_MASK: u64 = 0x7474_7474_7474_7474;
    const Y_MASK: u64 = 0x7979_7979_7979_7979;

    let mut prev_bs = false;
    let mut prev_ua = false;
    let mut prev_t = false;
    let mut saw_ua = false;
    let mut saw_type = false;
    let mut i = 0usize;

    while i + 8 <= len {
        let w = u64::from_le_bytes([
            tail[i],
            tail[i + 1],
            tail[i + 2],
            tail[i + 3],
            tail[i + 4],
            tail[i + 5],
            tail[i + 6],
            tail[i + 7],
        ]);
        let m_bs = eq_byte_mask_u64(w, BS_MASK);
        let m_u = eq_byte_mask_u64(w, U_MASK);
        if ((m_bs << 8) | if prev_bs { 0x80 } else { 0 }) & m_u != 0 {
            return true;
        }
        prev_bs = (m_bs >> 56) != 0;

        if !saw_ua {
            let m_u_or_a = m_u | eq_byte_mask_u64(w, A_MASK);
            let m_s = eq_byte_mask_u64(w, S_MASK);
            let mut m = ((m_u_or_a << 8) | if prev_ua { 0x80 } else { 0 }) & m_s;
            prev_ua = (m_u_or_a >> 56) != 0;
            while m != 0 {
                let pos_s = i + (m.trailing_zeros() / 8) as usize;
                if pos_s >= 2 {
                    let cand = pos_s - 2;
                    if (cand + 6 <= len && &tail[cand..cand + 6] == b"\"user\"")
                        || (cand + 11 <= len && &tail[cand..cand + 11] == b"\"assistant\"")
                    {
                        saw_ua = true;
                        if saw_type {
                            return true;
                        }
                        break;
                    }
                }
                m &= m - 1;
            }
        }

        if !saw_type {
            let m_t = eq_byte_mask_u64(w, T_MASK);
            let m_y = eq_byte_mask_u64(w, Y_MASK);
            let mut mt = ((m_t << 8) | if prev_t { 0x80 } else { 0 }) & m_y;
            prev_t = (m_t >> 56) != 0;
            while mt != 0 {
                let pos_y = i + (mt.trailing_zeros() / 8) as usize;
                if pos_y >= 2 {
                    let cand = pos_y - 2;
                    if cand + 6 <= len && &tail[cand..cand + 6] == b"\"type\"" {
                        saw_type = true;
                        if saw_ua {
                            return true;
                        }
                        break;
                    }
                }
                mt &= mt - 1;
            }
        }
        i += 8;
    }

    let rem = &tail[i.saturating_sub(10)..];
    if contains_bytes_anchored(rem, b"\\u", 0) {
        return true;
    }
    if !saw_ua
        && (contains_bytes_anchored(rem, b"\"user\"", 1)
            || contains_bytes_anchored(rem, b"\"assistant\"", 1))
    {
        saw_ua = true;
    }
    if !saw_type && contains_bytes_anchored(rem, b"\"type\"", 1) {
        saw_type = true;
    }
    saw_ua && saw_type
}

#[inline]
fn tail_may_override_or_glue(tail: &[u8], use_avx2: bool) -> bool {
    if tail.len() < 2 {
        return false;
    }
    #[cfg(target_arch = "x86_64")]
    if use_avx2 && tail.len() >= 32 {
        return unsafe { tail_may_override_or_glue_avx2(tail) };
    }
    #[cfg(not(target_arch = "x86_64"))]
    let _ = use_avx2;
    tail_may_override_or_glue_swar(tail)
}

pub(crate) enum QueryPrefilter {
    None {
        use_avx2: bool,
    },
    Needle {
        bytes: Vec<u8>,
        is_alpha: Vec<bool>,
        anchor0: usize,
        has_i: bool,
        has_k: bool,
        use_avx2: bool,
    },
}

impl QueryPrefilter {
    pub(crate) fn from_folded_query(folded_query: &str) -> Self {
        #[cfg(target_arch = "x86_64")]
        let use_avx2 = std::is_x86_feature_detected!("avx2");
        #[cfg(not(target_arch = "x86_64"))]
        let use_avx2 = false;

        let mut best_bytes: Vec<u8> = Vec::new();
        let mut best_score: usize = 0;

        let mut cur_bytes: Vec<u8> = Vec::new();
        let consider = |run: &[u8], best_bytes: &mut Vec<u8>, best_score: &mut usize| {
            if run.is_empty() {
                return;
            }
            let pair_bonus = if run.len() >= 2 {
                let mut best_pair = 0usize;
                for k in 0..run.len() - 1 {
                    let r = prefilter_byte_rarity(run[k]) + prefilter_byte_rarity(run[k + 1]);
                    if r > best_pair {
                        best_pair = r;
                    }
                }
                1000 + best_pair
            } else {
                prefilter_byte_rarity(run[0])
            };
            let score = pair_bonus + run.len().min(12) * 12;
            if score > *best_score {
                *best_score = score;
                best_bytes.clear();
                best_bytes.extend_from_slice(run);
            }
        };

        for token in folded_query.split(' ') {
            cur_bytes.clear();
            let mut ch_buf = [0u8; 4];
            for c in token.chars() {
                if is_safe_prefilter_char(c) {
                    let enc = c.encode_utf8(&mut ch_buf).as_bytes();
                    if cur_bytes.len() + enc.len() > PREFILTER_MAX_NEEDLE_BYTES {
                        consider(&cur_bytes, &mut best_bytes, &mut best_score);
                        cur_bytes.clear();
                    }
                    cur_bytes.extend_from_slice(enc);
                } else {
                    consider(&cur_bytes, &mut best_bytes, &mut best_score);
                    cur_bytes.clear();
                }
            }
            consider(&cur_bytes, &mut best_bytes, &mut best_score);
        }

        if best_bytes.is_empty() {
            return QueryPrefilter::None { use_avx2 };
        }

        let is_alpha: Vec<bool> = best_bytes.iter().map(|&b| b.is_ascii_lowercase()).collect();
        let has_i = best_bytes.contains(&b'i');
        let has_k = best_bytes.contains(&b'k');
        let mut anchor0 = 0usize;
        if best_bytes.len() >= 2 {
            let mut best_pair = 0usize;
            for k in 0..best_bytes.len() - 1 {
                let r =
                    prefilter_byte_rarity(best_bytes[k]) + prefilter_byte_rarity(best_bytes[k + 1]);
                if r > best_pair {
                    best_pair = r;
                    anchor0 = k;
                }
            }
        }

        QueryPrefilter::Needle {
            bytes: best_bytes,
            is_alpha,
            anchor0,
            has_i,
            has_k,
            use_avx2,
        }
    }

    #[inline]
    fn is_active(&self) -> bool {
        matches!(self, QueryPrefilter::Needle { .. })
    }

    #[inline]
    fn use_avx2(&self) -> bool {
        match self {
            QueryPrefilter::None { use_avx2 } | QueryPrefilter::Needle { use_avx2, .. } => {
                *use_avx2
            }
        }
    }

    #[inline]
    fn overlap_bytes(&self) -> usize {
        match self {
            QueryPrefilter::None { .. } => 0,
            QueryPrefilter::Needle { bytes, .. } => bytes.len().max(3) - 1,
        }
    }

    #[inline]
    fn may_match(&self, hay: &[u8]) -> bool {
        match self {
            QueryPrefilter::None { .. } => true,
            QueryPrefilter::Needle {
                bytes,
                is_alpha,
                anchor0,
                has_i,
                has_k,
                use_avx2,
            } => {
                if hay.is_empty() {
                    return false;
                }
                #[cfg(target_arch = "x86_64")]
                if *use_avx2 && hay.len() >= 32 {
                    return unsafe {
                        prefilter_may_match_avx2(hay, bytes, is_alpha, *anchor0, *has_i, *has_k)
                    };
                }
                #[cfg(not(target_arch = "x86_64"))]
                let _ = use_avx2;
                prefilter_may_match_swar(hay, bytes, is_alpha, *anchor0, *has_i, *has_k)
            }
        }
    }

    #[inline]
    fn boundary_may_match(&self, prefix: &[u8], suffix: &[u8]) -> bool {
        let overlap = self.overlap_bytes();
        if overlap == 0 {
            return true;
        }
        if prefix.is_empty() || suffix.is_empty() {
            return false;
        }
        let p_len = prefix.len().min(overlap);
        let s_len = suffix.len().min(overlap);
        let mut buf = [0u8; PREFILTER_MAX_NEEDLE_BYTES * 2];
        buf[..p_len].copy_from_slice(&prefix[prefix.len() - p_len..]);
        buf[p_len..p_len + s_len].copy_from_slice(&suffix[..s_len]);
        self.may_match(&buf[..p_len + s_len])
    }
}

/// Verifies that the remainder of a JSON object line (starting inside top-level
/// depth 1 right after a disqualifying `"type"` or `"subtype"` value) is a single
/// top-level object with no trailing glued objects and no duplicate/escaped
/// top-level `"type"` override.
fn verify_disqualified_tail(b: &[u8], start: usize) -> bool {
    let mut i = start;
    let len = b.len();
    let mut d = Depth1::new(false);

    while i < len {
        let c = b[i];
        if c == b'"' {
            let tok = match scan_string_token(b, i) {
                Some(t) => t,
                None => return false,
            };
            i = tok.next;
            if d.at_key() {
                d.expect_key = false;
                if tok.has_escape || tok.key(b) == b"type" {
                    return false;
                }
            }
            continue;
        }
        match d.step(c) {
            Depth1Step::Continue => i += 1,
            Depth1Step::Closed => {
                i += 1;
                return d.clean_close(i, len);
            }
            Depth1Step::Malformed => return false,
        }
    }
    false
}

/// Mirrors `recoverObjectsFromLine` in `jsonl-utils.ts`: returns `false` only
/// when no balanced top-level `{...}` object exists in `b`, guaranteeing that
/// `jsonl.parseLineTolerant` yields `[]`.
pub(crate) fn line_has_complete_top_level_object(b: &[u8]) -> bool {
    let mut depth: isize = 0;
    let mut in_string = false;
    let mut escape = false;
    let mut start_set = false;
    let mut i = 0usize;
    let len = b.len();

    while i < len {
        if in_string {
            if escape {
                escape = false;
                i += 1;
                continue;
            }
            i = find_quote_or_backslash(b, i);
            if i >= len {
                break;
            }
            if b[i] == b'\\' {
                escape = true;
            } else {
                in_string = false;
            }
            i += 1;
            continue;
        }
        let c = b[i];
        match c {
            b'"' => in_string = true,
            b'{' => {
                if depth == 0 {
                    start_set = true;
                }
                depth += 1;
            }
            b'}' => {
                depth -= 1;
                if depth == 0 && start_set {
                    return true;
                } else if depth < 0 {
                    depth = 0;
                    start_set = false;
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Fast zero-allocation reject for non-searchable lines (`system`, `tool_result`,
/// or records with `subtype`), which account for ~96% of real transcript bytes.
/// Returns `true` only when the line cannot yield any searchable `user`/`assistant`
/// record under `jsonl.parseLineTolerant`.
pub(crate) fn try_fast_skip_non_searchable(trimmed: &[u8], use_avx2: bool) -> bool {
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
            let tail = &trimmed[p.i..];
            // A disqualified record can only yield a searchable user/assistant record
            // (via duplicate/escaped "type" override or a glued second object) if the
            // remaining bytes contain `\u` OR both `"type"` and `"user"`/`"assistant"`.
            if !tail_may_override_or_glue(tail, use_avx2) {
                return true;
            }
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
pub(crate) struct SearchRecord {
    pub(crate) session_id: Option<String>,
    pub(crate) cwd: Option<String>,
    rec_type: Option<String>,
    has_subtype: bool,
    system_payload_is_object: bool,
    system_payload_has_hook_context_str: bool,
    system_payload_display_text: Option<SearchTextValue>,
    total_parts: usize,
    text_parts: Vec<(usize, SearchTextValue)>,
}

pub(crate) enum ParseSearchErr {
    DepthLimit,
    Malformed,
}

fn parse_search_system_payload(
    p: &mut JsonParser<'_>,
) -> Result<(bool, bool, Option<SearchTextValue>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((false, false, None));
    }
    p.i += 1;
    let mut has_hook_context_str = false;
    let mut display_text: Option<SearchTextValue> = None;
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
                    display_text = Some(p.parse_search_text_value()?);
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
) -> Result<(usize, Vec<(usize, SearchTextValue)>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((0, Vec::new()));
    }
    p.i += 1;
    let mut total_parts = 0usize;
    let mut text_parts: Vec<(usize, SearchTextValue)> = Vec::new();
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
                            let mut part_text: Option<SearchTextValue> = None;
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
                                            part_text = Some(p.parse_search_text_value()?);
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

pub(crate) fn parse_search_record(line: &[u8]) -> Result<SearchRecord, ParseSearchErr> {
    let mut p = JsonParser::new(line);
    let res = (|| -> Result<SearchRecord, ()> {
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
    })();
    match res {
        Ok(rec) => Ok(rec),
        Err(()) => {
            if p.hit_depth_limit {
                Err(ParseSearchErr::DepthLimit)
            } else {
                Err(ParseSearchErr::Malformed)
            }
        }
    }
}

fn is_user_prompt_submit_context_part_value(val: &SearchTextValue) -> Result<bool, ()> {
    match val {
        SearchTextValue::Clean(s) => Ok(is_user_prompt_submit_context_part_text(s)),
        SearchTextValue::Segments(segs) => {
            if segs.first().is_some_and(|s| {
                s.trim_start_matches(is_js_whitespace)
                    .starts_with(USER_PROMPT_SUBMIT_CONTEXT_OPEN)
            }) {
                Err(())
            } else {
                Ok(false)
            }
        }
    }
}

fn fold_search_text_value_and_check(
    val: &SearchTextValue,
    folded_query: &str,
    folded_buf: &mut String,
    pending_space: &mut bool,
) -> bool {
    match val {
        SearchTextValue::Clean(s) => {
            fold_js_string_into(s, folded_buf, pending_space);
            false
        }
        SearchTextValue::Segments(segs) => {
            if segs.is_empty() {
                return false;
            }
            fold_js_string_into(&segs[0], folded_buf, pending_space);
            if !folded_buf.is_empty() && folded_buf.contains(folded_query) {
                return true;
            }
            for seg in &segs[1..segs.len() - 1] {
                folded_buf.clear();
                *pending_space = false;
                fold_js_string_into(seg, folded_buf, pending_space);
                if !folded_buf.is_empty() && folded_buf.contains(folded_query) {
                    return true;
                }
            }
            if segs.len() >= 2 {
                folded_buf.clear();
                *pending_space = false;
                fold_js_string_into(&segs[segs.len() - 1], folded_buf, pending_space);
            }
            false
        }
    }
}

/// The text a record contributes to content search, selected exactly once so
/// the matching fold and the projection fold can never drift apart.
pub(crate) enum SearchTextSelection<'a> {
    Display(&'a SearchTextValue),
    Parts {
        parts: &'a [(usize, SearchTextValue)],
        strip_last: bool,
    },
}

pub(crate) fn select_search_text(
    rec: &SearchRecord,
) -> Result<Option<SearchTextSelection<'_>>, ()> {
    if rec.has_subtype {
        return Ok(None);
    }
    let rec_type = match rec.rec_type.as_deref() {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return Ok(None),
    };

    if rec_type == "user" {
        let has_final_hook_context = if rec.total_parts > 1 {
            if let Some((idx, t)) = rec.text_parts.last() {
                if *idx == rec.total_parts - 1 {
                    is_user_prompt_submit_context_part_value(t)?
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };
        let is_user_prompt_payload = rec.system_payload_is_object
            && (rec.system_payload_has_hook_context_str || has_final_hook_context);
        if is_user_prompt_payload {
            if let Some(ref display_text) = rec.system_payload_display_text {
                return Ok(Some(SearchTextSelection::Display(display_text)));
            }
        }
        let strip_last = !rec.system_payload_is_object && has_final_hook_context;
        Ok(Some(SearchTextSelection::Parts {
            parts: &rec.text_parts,
            strip_last,
        }))
    } else {
        Ok(Some(SearchTextSelection::Parts {
            parts: &rec.text_parts,
            strip_last: false,
        }))
    }
}

fn search_record_matches(
    rec: &SearchRecord,
    folded_query: &str,
    folded_buf: &mut String,
) -> Result<bool, ()> {
    let Some(selection) = select_search_text(rec)? else {
        return Ok(false);
    };

    folded_buf.clear();
    let mut pending_space = false;

    match selection {
        SearchTextSelection::Display(display_text) => {
            if fold_search_text_value_and_check(
                display_text,
                folded_query,
                folded_buf,
                &mut pending_space,
            ) {
                return Ok(true);
            }
            Ok(!folded_buf.is_empty() && folded_buf.contains(folded_query))
        }
        SearchTextSelection::Parts { parts, strip_last } => {
            let parts_slice = if strip_last {
                &parts[..parts.len() - 1]
            } else {
                parts
            };
            for (idx, (_, t)) in parts_slice.iter().enumerate() {
                if idx > 0 && !folded_buf.is_empty() {
                    pending_space = true;
                }
                if fold_search_text_value_and_check(t, folded_query, folded_buf, &mut pending_space)
                {
                    return Ok(true);
                }
            }
            Ok(!folded_buf.is_empty() && folded_buf.contains(folded_query))
        }
    }
}

/// Folds the complete searchable text of a record into `out`, reporting whether
/// any text survived. Same selection and same fold as `search_record_matches`,
/// minus the per-segment early exits, so the projection is a superset filter:
/// it can over-report (TypeScript confirms against the raw line) but never
/// under-report. Lone-surrogate segment boundaries become a space, which cannot
/// hide a match because the native path only runs for surrogate-free queries.
pub(crate) fn fold_search_record_text(rec: &SearchRecord, out: &mut String) -> Result<bool, ()> {
    let Some(selection) = select_search_text(rec)? else {
        return Ok(false);
    };
    out.clear();
    let mut pending_space = false;
    match selection {
        SearchTextSelection::Display(value) => {
            fold_search_text_value_complete(value, out, &mut pending_space);
        }
        SearchTextSelection::Parts { parts, strip_last } => {
            let parts_slice = if strip_last {
                &parts[..parts.len() - 1]
            } else {
                parts
            };
            for (idx, (_, t)) in parts_slice.iter().enumerate() {
                if idx > 0 && !out.is_empty() {
                    pending_space = true;
                }
                fold_search_text_value_complete(t, out, &mut pending_space);
            }
        }
    }
    Ok(!out.is_empty())
}

fn fold_search_text_value_complete(
    val: &SearchTextValue,
    out: &mut String,
    pending_space: &mut bool,
) {
    match val {
        SearchTextValue::Clean(s) => fold_js_string_into(s, out, pending_space),
        SearchTextValue::Segments(segs) => {
            for (idx, seg) in segs.iter().enumerate() {
                if idx > 0 && !out.is_empty() {
                    *pending_space = true;
                }
                fold_js_string_into(seg, out, pending_space);
            }
        }
    }
}

pub(crate) enum FileSearchResult {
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

#[derive(Clone, Copy)]
enum RangeScanOutcome {
    NoMatch,
    Fallback,
    Match {
        line_offset: u64,
        line_length: usize,
    },
}

pub(crate) struct SearchWorkerScratch {
    read_buf: Vec<u8>,
    line_buf: Vec<u8>,
    overlap_tail: Vec<u8>,
    folded_buf: String,
}

impl SearchWorkerScratch {
    pub(crate) fn new() -> Self {
        Self {
            read_buf: vec![0u8; SEARCH_READ_BUF_SIZE],
            line_buf: Vec::with_capacity(64 * 1024),
            overlap_tail: Vec::with_capacity(PREFILTER_MAX_NEEDLE_BYTES),
            folded_buf: String::with_capacity(64 * 1024),
        }
    }
}

fn update_overlap_tail(overlap_tail: &mut Vec<u8>, src: &[u8], overlap: usize) {
    if overlap == 0 || src.is_empty() {
        return;
    }
    if src.len() >= overlap {
        overlap_tail.clear();
        overlap_tail.extend_from_slice(&src[src.len() - overlap..]);
    } else {
        overlap_tail.extend_from_slice(src);
        if overlap_tail.len() > overlap {
            let drop_n = overlap_tail.len() - overlap;
            overlap_tail.drain(..drop_n);
        }
    }
}

fn enter_discarding_long_line(
    line_buf: &mut Vec<u8>,
    overlap_tail: &mut Vec<u8>,
    seg: &[u8],
    overlap: usize,
) {
    overlap_tail.clear();
    if seg.len() >= overlap {
        overlap_tail.extend_from_slice(&seg[seg.len() - overlap..]);
    } else {
        let need = overlap - seg.len();
        let take_start = line_buf.len().saturating_sub(need);
        overlap_tail.extend_from_slice(&line_buf[take_start..]);
        overlap_tail.extend_from_slice(seg);
    }
    line_buf.clear();
}

fn outcome_to_file_result(
    outcome: RangeScanOutcome,
    name: String,
    session_id: String,
    cwd: String,
    file_size: u64,
    dev: Option<u64>,
    ino: Option<u64>,
) -> FileSearchResult {
    match outcome {
        RangeScanOutcome::NoMatch => FileSearchResult::NoMatch,
        RangeScanOutcome::Fallback => FileSearchResult::Fallback { name },
        RangeScanOutcome::Match {
            line_offset,
            line_length,
        } => FileSearchResult::Match {
            name,
            session_id,
            cwd,
            line_offset,
            line_length,
            file_size: file_size.max(line_offset.saturating_add(line_length as u64)),
            dev,
            ino,
        },
    }
}

enum RangeReader<'a> {
    Seq(&'a mut File),
    #[cfg(unix)]
    Pread(&'a File),
}

impl<'a> RangeReader<'a> {
    fn read_next(&mut self, offset: u64, buf: &mut [u8], read_limit: u64) -> io::Result<usize> {
        #[cfg(not(unix))]
        let _ = (offset, read_limit);
        match self {
            RangeReader::Seq(f) => loop {
                match f.read(buf) {
                    Ok(n) => return Ok(n),
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                }
            },
            #[cfg(unix)]
            RangeReader::Pread(f) => {
                if offset >= read_limit {
                    return Ok(0);
                }
                let to_read = (read_limit - offset).min(buf.len() as u64) as usize;
                let n = pread_at_unix(f, offset, &mut buf[..to_read])?;
                if n == 0 && offset < read_limit {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "file truncated during parallel search",
                    ));
                }
                Ok(n)
            }
        }
    }
}

fn process_search_line(
    line_bytes: &[u8],
    line_offset: u64,
    folded_query: &str,
    use_avx2: bool,
    first_record_found: &mut bool,
    first_session_id: &mut Option<String>,
    first_cwd: &mut Option<String>,
    folded_buf: &mut String,
) -> Result<Option<(u64, usize)>, ()> {
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return Ok(None);
    };
    if *first_record_found && try_fast_skip_non_searchable(trimmed, use_avx2) {
        return Ok(None);
    }
    let rec = match parse_search_record(trimmed) {
        Ok(rec) => rec,
        Err(ParseSearchErr::DepthLimit) => return Err(()),
        Err(ParseSearchErr::Malformed) => {
            if *first_record_found && !line_has_complete_top_level_object(trimmed) {
                return Ok(None);
            }
            return Err(());
        }
    };
    if !*first_record_found {
        let (Some(sid), Some(cwd)) = (rec.session_id.clone(), rec.cwd.clone()) else {
            return Err(());
        };
        *first_session_id = Some(sid);
        *first_cwd = Some(cwd);
        *first_record_found = true;
    }
    if search_record_matches(&rec, folded_query, folded_buf)? {
        return Ok(Some((line_offset, line_bytes.len())));
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
fn scan_search_range(
    reader: &mut RangeReader<'_>,
    range_start: u64,
    range_end: u64,
    read_limit: u64,
    folded_query: &str,
    prefilter: &QueryPrefilter,
    stop: &AtomicBool,
    cancel_chunk: Option<(&AtomicUsize, usize)>,
    first_record_found: &mut bool,
    first_session_id: &mut Option<String>,
    first_cwd: &mut Option<String>,
    scratch: &mut SearchWorkerScratch,
) -> RangeScanOutcome {
    let prefilter_active = prefilter.is_active();
    let overlap = prefilter.overlap_bytes();
    let use_avx2 = prefilter.use_avx2();

    let mut file_pos: u64 = range_start;
    let mut line_start: u64 = range_start;
    let mut pending_cr = false;
    let mut current_line_may_match = false;
    let mut discarding_long_line = false;
    scratch.line_buf.clear();
    scratch.overlap_tail.clear();

    let is_cancelled = || -> bool {
        if stop.load(Ordering::Relaxed) {
            return true;
        }
        if let Some((earliest, my_chunk)) = cancel_chunk {
            if earliest.load(Ordering::Relaxed) < my_chunk {
                return true;
            }
        }
        false
    };

    loop {
        if is_cancelled() || line_start >= range_end {
            return RangeScanOutcome::NoMatch;
        }
        let n = match reader.read_next(file_pos, &mut scratch.read_buf, read_limit) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return RangeScanOutcome::Fallback,
        };

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if scratch.read_buf[0] == b'\n' {
                file_pos += 1;
                line_start = file_pos;
                i = 1;
                if line_start >= range_end {
                    return RangeScanOutcome::NoMatch;
                }
            }
        }
        if i >= n {
            continue;
        }

        // Chunk-level prefilter fast-skip: once the first record header is
        // known, if neither the chunk nor the boundary spanning from the
        // pending line prefix can trigger the prefilter, skip directly to
        // the chunk's final line break without splitting interior lines.
        if *first_record_found && prefilter_active && !current_line_may_match {
            let chunk = &scratch.read_buf[i..n];
            let prefix_src: &[u8] = if discarding_long_line {
                &scratch.overlap_tail
            } else {
                &scratch.line_buf
            };
            let chunk_may_match =
                prefilter.may_match(chunk) || prefilter.boundary_may_match(prefix_src, chunk);
            if !chunk_may_match {
                let chunk_base = file_pos;
                if let Some(last_br) = find_last_line_break(chunk) {
                    discarding_long_line = false;
                    scratch.overlap_tail.clear();
                    scratch.line_buf.clear();
                    if chunk[last_br] == b'\r' && last_br + 1 == chunk.len() {
                        pending_cr = true;
                        file_pos = chunk_base + chunk.len() as u64;
                        line_start = file_pos;
                        if line_start >= range_end {
                            return RangeScanOutcome::NoMatch;
                        }
                    } else {
                        let next_start = chunk_base + (last_br + 1) as u64;
                        if next_start >= range_end {
                            return RangeScanOutcome::NoMatch;
                        }
                        scratch.line_buf.extend_from_slice(&chunk[last_br + 1..]);
                        line_start = next_start;
                        file_pos = chunk_base + chunk.len() as u64;
                    }
                } else {
                    if discarding_long_line {
                        update_overlap_tail(&mut scratch.overlap_tail, chunk, overlap);
                    } else if scratch.line_buf.len() + chunk.len() > MAX_SEARCH_LINE_BYTES {
                        enter_discarding_long_line(
                            &mut scratch.line_buf,
                            &mut scratch.overlap_tail,
                            chunk,
                            overlap,
                        );
                        discarding_long_line = true;
                    } else {
                        scratch.line_buf.extend_from_slice(chunk);
                    }
                    file_pos = chunk_base + chunk.len() as u64;
                }
                continue;
            }
        }

        while i < n {
            if is_cancelled() {
                return RangeScanOutcome::NoMatch;
            }
            let seg_start = i;
            i = find_line_break(&scratch.read_buf[..n], i);
            let term = if i < n {
                Some(scratch.read_buf[i])
            } else {
                None
            };
            let seg = &scratch.read_buf[seg_start..i];

            if let Some(t) = term {
                let mut just_found_first = false;
                if discarding_long_line {
                    if !seg.is_empty()
                        && (!prefilter_active
                            || prefilter.boundary_may_match(&scratch.overlap_tail, seg)
                            || prefilter.may_match(seg))
                    {
                        return RangeScanOutcome::Fallback;
                    }
                    discarding_long_line = false;
                    scratch.overlap_tail.clear();
                    current_line_may_match = false;
                } else {
                    let prev_empty = scratch.line_buf.is_empty();
                    let need_eval = !*first_record_found
                        || !prefilter_active
                        || current_line_may_match
                        || prefilter.may_match(seg)
                        || (!prev_empty && prefilter.boundary_may_match(&scratch.line_buf, seg));

                    if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                        if need_eval {
                            return RangeScanOutcome::Fallback;
                        }
                    } else if need_eval {
                        let was_found = *first_record_found;
                        let line_slice = if prev_empty {
                            seg
                        } else {
                            scratch.line_buf.extend_from_slice(seg);
                            scratch.line_buf.as_slice()
                        };
                        match process_search_line(
                            line_slice,
                            line_start,
                            folded_query,
                            use_avx2,
                            first_record_found,
                            first_session_id,
                            first_cwd,
                            &mut scratch.folded_buf,
                        ) {
                            Ok(Some((offset, len))) => {
                                return RangeScanOutcome::Match {
                                    line_offset: offset,
                                    line_length: len,
                                };
                            }
                            Ok(None) => {}
                            Err(()) => return RangeScanOutcome::Fallback,
                        }
                        just_found_first = !was_found && *first_record_found;
                    }
                    scratch.line_buf.clear();
                    current_line_may_match = false;
                }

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
                if line_start >= range_end {
                    return RangeScanOutcome::NoMatch;
                }

                // Immediately fast-skip the remainder of chunk 0 once line 0 is parsed.
                if just_found_first && prefilter_active && i < n {
                    let rem = &scratch.read_buf[i..n];
                    if !prefilter.may_match(rem) {
                        let rem_base = file_pos;
                        if let Some(last_br) = find_last_line_break(rem) {
                            if rem[last_br] == b'\r' && last_br + 1 == rem.len() {
                                pending_cr = true;
                                file_pos = rem_base + rem.len() as u64;
                                line_start = file_pos;
                                if line_start >= range_end {
                                    return RangeScanOutcome::NoMatch;
                                }
                            } else {
                                let next_start = rem_base + (last_br + 1) as u64;
                                if next_start >= range_end {
                                    return RangeScanOutcome::NoMatch;
                                }
                                scratch.line_buf.extend_from_slice(&rem[last_br + 1..]);
                                line_start = next_start;
                                file_pos = rem_base + rem.len() as u64;
                            }
                        } else {
                            scratch.line_buf.extend_from_slice(rem);
                            file_pos = rem_base + rem.len() as u64;
                        }
                        break;
                    }
                }
            } else {
                // End of current read buffer mid-line.
                if discarding_long_line {
                    if !prefilter_active
                        || prefilter.boundary_may_match(&scratch.overlap_tail, seg)
                        || prefilter.may_match(seg)
                    {
                        return RangeScanOutcome::Fallback;
                    }
                    update_overlap_tail(&mut scratch.overlap_tail, seg, overlap);
                } else {
                    if !current_line_may_match && prefilter_active {
                        current_line_may_match = prefilter.may_match(seg)
                            || (!scratch.line_buf.is_empty()
                                && prefilter.boundary_may_match(&scratch.line_buf, seg));
                    }
                    if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                        if !*first_record_found || !prefilter_active || current_line_may_match {
                            return RangeScanOutcome::Fallback;
                        }
                        enter_discarding_long_line(
                            &mut scratch.line_buf,
                            &mut scratch.overlap_tail,
                            seg,
                            overlap,
                        );
                        discarding_long_line = true;
                    } else {
                        scratch.line_buf.extend_from_slice(seg);
                    }
                }
                file_pos += seg.len() as u64;
            }
        }
    }

    // Flush trailing line without a final newline.
    if !discarding_long_line && !scratch.line_buf.is_empty() && line_start < range_end {
        let need_eval = !*first_record_found
            || !prefilter_active
            || current_line_may_match
            || prefilter.may_match(&scratch.line_buf);
        if need_eval {
            match process_search_line(
                &scratch.line_buf,
                line_start,
                folded_query,
                use_avx2,
                first_record_found,
                first_session_id,
                first_cwd,
                &mut scratch.folded_buf,
            ) {
                Ok(Some((offset, len))) => {
                    return RangeScanOutcome::Match {
                        line_offset: offset,
                        line_length: len,
                    };
                }
                Ok(None) => {}
                Err(()) => return RangeScanOutcome::Fallback,
            }
        }
    }

    RangeScanOutcome::NoMatch
}

pub(crate) fn scan_one_search_file(
    chats_dir: &Path,
    name: String,
    folded_query: &str,
    prefilter: &QueryPrefilter,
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
    let mut reader = RangeReader::Seq(&mut file);

    let outcome = scan_search_range(
        &mut reader,
        0,
        u64::MAX,
        u64::MAX,
        folded_query,
        prefilter,
        stop,
        None,
        &mut first_record_found,
        &mut first_session_id,
        &mut first_cwd,
        scratch,
    );
    outcome_to_file_result(
        outcome,
        name,
        first_session_id.unwrap_or_default(),
        first_cwd.unwrap_or_default(),
        file_size,
        dev,
        ino,
    )
}

/// Aligns a chunk's nominal start offset (`nom_start > 0`) to the exact start
/// byte offset of the first physical line whose start lies in `[nom_start, nom_end)`.
/// Handles `\n`, `\r\n`, and standalone `\r` across chunk boundaries identically to
/// sequential scanning.
#[cfg(unix)]
fn align_chunk_start_unix(
    file: &File,
    nom_start: u64,
    nom_end: u64,
    file_size: u64,
    buf: &mut [u8],
) -> io::Result<Option<u64>> {
    if nom_start == 0 {
        return Ok(Some(0));
    }
    if nom_start >= nom_end {
        return Ok(None);
    }
    let mut two = [0u8; 2];
    let n2 = pread_at_unix(file, nom_start - 1, &mut two)?;
    if n2 < 2 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "file truncated during chunk alignment",
        ));
    }
    if two[0] == b'\n' {
        return Ok(Some(nom_start));
    }
    if two[0] == b'\r' {
        if two[1] == b'\n' {
            let s = nom_start + 1;
            return Ok(if s < nom_end { Some(s) } else { None });
        }
        return Ok(Some(nom_start));
    }

    let mut pos = nom_start;
    while pos < nom_end {
        let to_read = (nom_end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during chunk alignment",
            ));
        }
        let br = find_line_break(&buf[..n], 0);
        if br < n {
            let br_pos = pos + br as u64;
            if buf[br] == b'\n' {
                let s = br_pos + 1;
                return Ok(if s < nom_end { Some(s) } else { None });
            }
            let next_is_lf = if br + 1 < n {
                buf[br + 1] == b'\n'
            } else if br_pos + 1 < file_size {
                let mut b1 = [0u8; 1];
                if pread_at_unix(file, br_pos + 1, &mut b1)? != 1 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "file truncated during chunk alignment",
                    ));
                }
                b1[0] == b'\n'
            } else {
                false
            };
            let s = br_pos + if next_is_lf { 2 } else { 1 };
            return Ok(if s < nom_end { Some(s) } else { None });
        }
        pos += n as u64;
    }
    Ok(None)
}

#[cfg(unix)]
struct TailProgress {
    results: Vec<Option<RangeScanOutcome>>,
    emitted: bool,
}

#[cfg(unix)]
struct SharedLargeTail {
    name: String,
    file: File,
    file_size: u64,
    dev: Option<u64>,
    ino: Option<u64>,
    session_id: String,
    cwd: String,
    probe_end: u64,
    chunk_size: u64,
    earliest_hit_chunk: AtomicUsize,
    progress_mu: Mutex<TailProgress>,
}

#[cfg(unix)]
pub(crate) struct TailChunkTask {
    file_idx: usize,
    chunk_idx: usize,
    tail: Arc<SharedLargeTail>,
}

#[cfg(unix)]
pub(crate) enum LargeProbeOutcome {
    Immediate(FileSearchResult),
    Tail(Vec<TailChunkTask>),
}

/// Listing-time fan-out predicate, shared by pool sizing and slot claiming so
/// the two can never disagree about which files fan out. Deliberately separate
/// from `probe_large_search_file`'s post-open size re-check, which keeps a
/// single-threaded fallback for a file that shrank between listing and open.
pub(crate) fn fans_out(threads: usize, size: u64) -> bool {
    threads > 1 && size >= SEARCH_PARALLEL_FILE_MIN_BYTES
}

/// Worker-pool width for a search run. A run that will fan out needs the full
/// pool even when it has few files, because one large transcript is drained by
/// many workers; otherwise the pool never exceeds the file count. Both search
/// loops call this so pool width and slot granting share one decision.
pub(crate) fn search_worker_count<I: IntoIterator<Item = u64>>(
    threads: usize,
    total: usize,
    sizes: I,
) -> usize {
    if sizes.into_iter().any(|size| fans_out(threads, size)) {
        threads.max(1)
    } else {
        threads.max(1).min(total.max(1))
    }
}

/// Large-file fan-out bookkeeping shared by both search worker loops. Each loop
/// keeps its own task ordering and drain predicate, but the probe slot count and
/// the continuation heap live here so a fix to this protocol cannot land in only
/// one of the two copies.
#[cfg(unix)]
#[derive(Default)]
pub(crate) struct ProbeQueue {
    active_probes: usize,
    continuations: BinaryHeap<TailChunkTask>,
}

#[cfg(unix)]
impl ProbeQueue {
    pub(crate) fn pop_continuation(&mut self) -> Option<TailChunkTask> {
        self.continuations.pop()
    }

    /// Claims a probe slot when the file is large enough to fan out.
    pub(crate) fn claim_probe(&mut self, threads: usize, size: u64) -> bool {
        if fans_out(threads, size) {
            self.active_probes += 1;
            true
        } else {
            false
        }
    }

    /// Releases a probe slot; returns true when no probe is still running.
    pub(crate) fn finish_probe(&mut self) -> bool {
        self.active_probes -= 1;
        self.active_probes == 0
    }

    pub(crate) fn push_continuations(&mut self, tasks: Vec<TailChunkTask>) {
        for tc in tasks {
            self.continuations.push(tc);
        }
    }

    pub(crate) fn has_active_probes(&self) -> bool {
        self.active_probes > 0
    }

    pub(crate) fn continuations_is_empty(&self) -> bool {
        self.continuations.is_empty()
    }
}

/// Probes the first `SEARCH_PROBE_BYTES` of a large transcript and either
/// returns its final result immediately or hands back the `TailChunkTask`s to
/// fan out across the worker pool. Shared by `search-sessions` and the uncached
/// raw-scan arm of `search-sessions-text`.
#[cfg(unix)]
pub(crate) fn probe_large_search_file(
    dir: &Path,
    file_idx: usize,
    name: String,
    query: &str,
    prefilter: &QueryPrefilter,
    stop: &AtomicBool,
    scratch: &mut SearchWorkerScratch,
) -> LargeProbeOutcome {
    if stop.load(Ordering::Relaxed) {
        return LargeProbeOutcome::Immediate(FileSearchResult::NoMatch);
    }
    let file_path = dir.join(&name);
    match open_regular_nofollow(&file_path) {
        SafeOpen::Skip => LargeProbeOutcome::Immediate(FileSearchResult::NoMatch),
        SafeOpen::Fallback => LargeProbeOutcome::Immediate(FileSearchResult::Fallback { name }),
        SafeOpen::Opened(mut file, meta) => {
            let file_size = meta.len();
            if file_size == 0 {
                return LargeProbeOutcome::Immediate(FileSearchResult::NoMatch);
            }
            if file_size < SEARCH_PARALLEL_FILE_MIN_BYTES {
                let (dev, ino) = file_dev_ino(&meta);
                let mut first_sid = None;
                let mut first_cwd = None;
                let mut first_found = false;
                let mut reader = RangeReader::Seq(&mut file);
                let out = scan_search_range(
                    &mut reader,
                    0,
                    u64::MAX,
                    u64::MAX,
                    query,
                    prefilter,
                    stop,
                    None,
                    &mut first_found,
                    &mut first_sid,
                    &mut first_cwd,
                    scratch,
                );
                return LargeProbeOutcome::Immediate(outcome_to_file_result(
                    out,
                    name,
                    first_sid.unwrap_or_default(),
                    first_cwd.unwrap_or_default(),
                    file_size,
                    dev,
                    ino,
                ));
            }
            let (dev, ino) = file_dev_ino(&meta);
            let probe_end = SEARCH_PROBE_BYTES.min(file_size);
            let mut reader = RangeReader::Pread(&file);
            let mut first_found = false;
            let mut first_sid = None;
            let mut first_cwd = None;
            let probe_out = scan_search_range(
                &mut reader,
                0,
                probe_end,
                file_size,
                query,
                prefilter,
                stop,
                None,
                &mut first_found,
                &mut first_sid,
                &mut first_cwd,
                scratch,
            );
            match probe_out {
                RangeScanOutcome::Match { .. } | RangeScanOutcome::Fallback => {
                    LargeProbeOutcome::Immediate(outcome_to_file_result(
                        probe_out,
                        name,
                        first_sid.unwrap_or_default(),
                        first_cwd.unwrap_or_default(),
                        file_size,
                        dev,
                        ino,
                    ))
                }
                RangeScanOutcome::NoMatch => {
                    let rem = file_size - probe_end;
                    if rem == 0 || stop.load(Ordering::Relaxed) {
                        return LargeProbeOutcome::Immediate(FileSearchResult::NoMatch);
                    }
                    if first_found {
                        let num_chunks =
                            ((rem + SEARCH_CHUNK_BYTES - 1) / SEARCH_CHUNK_BYTES).max(1) as usize;
                        let chunk_size = ((rem + num_chunks as u64 - 1) / num_chunks as u64).max(1);
                        let tail = Arc::new(SharedLargeTail {
                            name,
                            file,
                            file_size,
                            dev,
                            ino,
                            session_id: first_sid.unwrap_or_default(),
                            cwd: first_cwd.unwrap_or_default(),
                            probe_end,
                            chunk_size,
                            earliest_hit_chunk: AtomicUsize::new(usize::MAX),
                            progress_mu: Mutex::new(TailProgress {
                                results: vec![None; num_chunks],
                                emitted: false,
                            }),
                        });
                        let tasks = (0..num_chunks)
                            .map(|chunk_idx| TailChunkTask {
                                file_idx,
                                chunk_idx,
                                tail: Arc::clone(&tail),
                            })
                            .collect();
                        LargeProbeOutcome::Tail(tasks)
                    } else {
                        // First 2 MiB contained only blank lines: finish sequentially so the
                        // first real record header is parsed before chunking.
                        let mut seq_reader = RangeReader::Pread(&file);
                        let seq_out = match align_chunk_start_unix(
                            &file,
                            probe_end,
                            file_size,
                            file_size,
                            &mut scratch.read_buf,
                        ) {
                            Err(_) => RangeScanOutcome::Fallback,
                            Ok(None) => RangeScanOutcome::NoMatch,
                            Ok(Some(aligned_start)) => scan_search_range(
                                &mut seq_reader,
                                aligned_start,
                                file_size,
                                file_size,
                                query,
                                prefilter,
                                stop,
                                None,
                                &mut first_found,
                                &mut first_sid,
                                &mut first_cwd,
                                scratch,
                            ),
                        };
                        LargeProbeOutcome::Immediate(outcome_to_file_result(
                            seq_out,
                            name,
                            first_sid.unwrap_or_default(),
                            first_cwd.unwrap_or_default(),
                            file_size,
                            dev,
                            ino,
                        ))
                    }
                }
            }
        }
    }
}

/// Runs one `TailChunkTask` and returns `(file_idx, FileSearchResult)` when this
/// chunk resolves the file. Drops the `Arc<SharedLargeTail>` before returning so
/// the file descriptor closes immediately once the last chunk finishes.
#[cfg(unix)]
pub(crate) fn run_tail_chunk_task(
    tc: TailChunkTask,
    query: &str,
    prefilter: &QueryPrefilter,
    stop: &AtomicBool,
    scratch: &mut SearchWorkerScratch,
) -> Option<(usize, FileSearchResult)> {
    let TailChunkTask {
        file_idx,
        chunk_idx,
        tail,
    } = tc;
    let outcome = if tail.earliest_hit_chunk.load(Ordering::Relaxed) < chunk_idx {
        RangeScanOutcome::NoMatch
    } else {
        let nom_start = tail.probe_end + (chunk_idx as u64) * tail.chunk_size;
        let nom_end =
            (tail.probe_end + ((chunk_idx as u64 + 1) * tail.chunk_size)).min(tail.file_size);
        let out = if nom_start >= tail.file_size {
            RangeScanOutcome::NoMatch
        } else {
            match align_chunk_start_unix(
                &tail.file,
                nom_start,
                nom_end,
                tail.file_size,
                &mut scratch.read_buf,
            ) {
                Err(_) => RangeScanOutcome::Fallback,
                Ok(None) => RangeScanOutcome::NoMatch,
                Ok(Some(aligned_start)) => {
                    let mut reader = RangeReader::Pread(&tail.file);
                    let mut first_found = true;
                    let mut sid = None;
                    let mut cwd = None;
                    scan_search_range(
                        &mut reader,
                        aligned_start,
                        nom_end,
                        tail.file_size,
                        query,
                        prefilter,
                        stop,
                        Some((&tail.earliest_hit_chunk, chunk_idx)),
                        &mut first_found,
                        &mut sid,
                        &mut cwd,
                        scratch,
                    )
                }
            }
        };
        if !matches!(out, RangeScanOutcome::NoMatch) {
            tail.earliest_hit_chunk
                .fetch_min(chunk_idx, Ordering::Relaxed);
        }
        out
    };

    let to_emit = {
        let mut pg = tail.progress_mu.lock().unwrap();
        pg.results[chunk_idx] = Some(outcome);
        if pg.emitted {
            None
        } else {
            let mut resolved: Option<RangeScanOutcome> = None;
            let mut all_done = true;
            for slot in &pg.results {
                match slot {
                    None => {
                        all_done = false;
                        break;
                    }
                    Some(RangeScanOutcome::NoMatch) => {}
                    Some(hit_or_fb) => {
                        resolved = Some(*hit_or_fb);
                        break;
                    }
                }
            }
            if let Some(r_out) = resolved {
                pg.emitted = true;
                Some(outcome_to_file_result(
                    r_out,
                    tail.name.clone(),
                    tail.session_id.clone(),
                    tail.cwd.clone(),
                    tail.file_size,
                    tail.dev,
                    tail.ino,
                ))
            } else if all_done {
                pg.emitted = true;
                Some(FileSearchResult::NoMatch)
            } else {
                None
            }
        }
    };

    drop(tail);
    to_emit.map(|res| (file_idx, res))
}

#[cfg(unix)]
impl PartialEq for TailChunkTask {
    fn eq(&self, other: &Self) -> bool {
        self.file_idx == other.file_idx && self.chunk_idx == other.chunk_idx
    }
}

#[cfg(unix)]
impl Eq for TailChunkTask {}

#[cfg(unix)]
impl PartialOrd for TailChunkTask {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[cfg(unix)]
impl Ord for TailChunkTask {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        Reverse((self.file_idx, self.chunk_idx)).cmp(&Reverse((other.file_idx, other.chunk_idx)))
    }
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

/// Ordered stdout drain plus the throttled progress heartbeat. `scanned` counts
/// files whose result is known (including `NoMatch`), which is not the same as
/// `next_emit`: a large file probed first holds the ordered drain back while
/// every other file has already finished.
pub(crate) struct SearchOutState<W: Write> {
    pub(crate) out: BufWriter<W>,
    pub(crate) next_emit: usize,
    pub(crate) pending: BTreeMap<usize, FileSearchResult>,
    pub(crate) scanned: usize,
    pub(crate) total: usize,
    pub(crate) last_progress: Instant,
}

impl<W: Write> SearchOutState<W> {
    fn fail(&mut self, stop: &AtomicBool, write_error: &Mutex<Option<io::Error>>, e: io::Error) {
        stop.store(true, Ordering::Relaxed);
        if e.kind() != io::ErrorKind::BrokenPipe {
            let mut eg = write_error.lock().unwrap();
            if eg.is_none() {
                *eg = Some(e);
            }
        }
    }

    fn tick_progress(&mut self, stop: &AtomicBool, write_error: &Mutex<Option<io::Error>>) -> bool {
        if stop.load(Ordering::Relaxed)
            || self.last_progress.elapsed().as_millis() < SEARCH_PROGRESS_INTERVAL_MS
        {
            return false;
        }
        self.last_progress = Instant::now();
        let line = format!(
            "{{\"type\":\"progress\",\"scannedFiles\":{},\"totalFiles\":{}}}\n",
            self.scanned, self.total
        );
        if let Err(e) = self
            .out
            .write_all(line.as_bytes())
            .and_then(|()| self.out.flush())
        {
            self.fail(stop, write_error, e);
        }
        true
    }
}

// Only the unix tail-chunk path needs a heartbeat between file completions;
// the sequential not(unix) path ticks inside emit_search_file_result.
#[cfg(unix)]
pub(crate) fn tick_search_progress<W: Write>(
    out_state: &Mutex<SearchOutState<W>>,
    stop: &AtomicBool,
    write_error: &Mutex<Option<io::Error>>,
) {
    if stop.load(Ordering::Relaxed) {
        return;
    }
    out_state.lock().unwrap().tick_progress(stop, write_error);
}

pub(crate) fn emit_search_file_result<W: Write>(
    out_state: &Mutex<SearchOutState<W>>,
    stop: &AtomicBool,
    write_error: &Mutex<Option<io::Error>>,
    file_idx: usize,
    res: FileSearchResult,
) {
    if stop.load(Ordering::Relaxed) {
        return;
    }
    let mut guard = out_state.lock().unwrap();
    guard.scanned += 1;
    guard.pending.insert(file_idx, res);
    let mut emitted_any = false;
    while let Some(ready) = {
        let next_emit = guard.next_emit;
        guard.pending.remove(&next_emit)
    } {
        guard.next_emit += 1;
        let is_visible = !matches!(ready, FileSearchResult::NoMatch);
        if is_visible {
            emitted_any = true;
        }
        if let Err(e) = write_search_result_line(&mut guard.out, &ready) {
            guard.fail(stop, write_error, e);
            break;
        }
    }
    if emitted_any && !stop.load(Ordering::Relaxed) {
        if let Err(e) = guard.out.flush() {
            guard.fail(stop, write_error, e);
        }
    }
    guard.tick_progress(stop, write_error);
}

/// Enumerates regular session JSONL files under `chats_dir` in mtime-desc,
/// name-asc order, capped at `max_files.max(1)`. Returns `Ok(None)` when
/// `chats_dir` does not exist. Shared by `search-sessions`,
/// `search-sessions-text`, and `build-search-text` so selection never drifts.
pub(crate) fn enumerate_search_candidates(
    chats_dir: &Path,
    max_files: usize,
) -> io::Result<Option<Vec<(String, f64, u64)>>> {
    let read_dir = match fs::read_dir(chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut candidates: Vec<(String, f64, u64)> = Vec::new();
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
        candidates.push((name, system_time_to_ms(modified), lmeta.len()));
    }
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let limit = max_files.max(1);
    if candidates.len() > limit {
        candidates.truncate(limit);
    }
    Ok(Some(candidates))
}

pub(crate) fn cmd_search_sessions_with_io<W: Write + Send>(
    dir: &str,
    threads: usize,
    max_files: usize,
    query_stdin: bool,
    raw_query: &str,
    sink: W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    if !query_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "search-sessions requires --query-stdin",
        ));
    }

    let folded_query = normalize_search_query(raw_query);

    let chats_dir = PathBuf::from(dir);
    let Some(candidates) = enumerate_search_candidates(&chats_dir, max_files)? else {
        let mut out = BufWriter::new(sink);
        out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
        return out.flush();
    };

    if folded_query.is_empty() {
        let mut out = BufWriter::new(sink);
        out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
        return out.flush();
    }

    let total = candidates.len();
    let out_state = Mutex::new(SearchOutState {
        out: BufWriter::with_capacity(64 * 1024, sink),
        next_emit: 0,
        pending: BTreeMap::new(),
        scanned: 0,
        total,
        last_progress: Instant::now(),
    });

    {
        let mut guard = out_state.lock().unwrap();
        if let Err(e) = guard
            .out
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.out.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let prefilter = QueryPrefilter::from_folded_query(&folded_query);
    let local_stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);

    #[cfg(unix)]
    {
        struct SearchQueueState {
            next_file: usize,
            probes: ProbeQueue,
        }

        enum DequeuedTask {
            WholeFile(usize),
            LargeProbe(usize),
            TailChunk(TailChunkTask),
        }

        let worker_count =
            search_worker_count(threads, total, candidates.iter().map(|(_, _, sz)| *sz));

        let queue_mu = Mutex::new(SearchQueueState {
            next_file: 0,
            probes: ProbeQueue::default(),
        });
        let queue_cv = Condvar::new();

        parallel_workers(worker_count, || {
            let dir_ref = &chats_dir;
            let candidates_ref = &candidates;
            let query_ref = folded_query.as_str();
            let prefilter_ref = &prefilter;
            let queue_mu_ref = &queue_mu;
            let queue_cv_ref = &queue_cv;
            let local_stop_ref = &local_stop;
            let out_ref = &out_state;
            let err_ref = &write_error;
            let mut scratch = SearchWorkerScratch::new();
            loop {
                let task = {
                    let mut q = queue_mu_ref.lock().unwrap();
                    loop {
                        if cancel.load(Ordering::Relaxed)
                            || local_stop_ref.load(Ordering::Relaxed)
                        {
                            break None;
                        }
                        if let Some(tc) = q.probes.pop_continuation() {
                            break Some(DequeuedTask::TailChunk(tc));
                        }
                        if q.next_file < total {
                            let file_idx = q.next_file;
                            q.next_file += 1;
                            if q.probes.claim_probe(threads, candidates_ref[file_idx].2) {
                                break Some(DequeuedTask::LargeProbe(file_idx));
                            }
                            break Some(DequeuedTask::WholeFile(file_idx));
                        }
                        if !q.probes.has_active_probes() {
                            break None;
                        }
                        let (guard, _) = queue_cv_ref
                            .wait_timeout(q, Duration::from_millis(20))
                            .unwrap();
                        q = guard;
                    }
                };

                let Some(task) = task else {
                    break;
                };

                match task {
                    DequeuedTask::WholeFile(file_idx) => {
                        let name = candidates_ref[file_idx].0.clone();
                        let res = scan_one_search_file(
                            dir_ref,
                            name,
                            query_ref,
                            prefilter_ref,
                            cancel,
                            &mut scratch,
                        );
                        if !cancel.load(Ordering::Relaxed) {
                            emit_search_file_result(
                                out_ref,
                                local_stop_ref,
                                err_ref,
                                file_idx,
                                res,
                            );
                        }
                    }
                    DequeuedTask::LargeProbe(file_idx) => {
                        let name = candidates_ref[file_idx].0.clone();
                        let outcome = probe_large_search_file(
                            dir_ref,
                            file_idx,
                            name,
                            query_ref,
                            prefilter_ref,
                            cancel,
                            &mut scratch,
                        );
                        let immediate_res = match outcome {
                            LargeProbeOutcome::Immediate(res) => {
                                let mut q = queue_mu_ref.lock().unwrap();
                                let probes_idle = q.probes.finish_probe();
                                if probes_idle
                                    && q.next_file >= total
                                    && q.probes.continuations_is_empty()
                                {
                                    queue_cv_ref.notify_all();
                                }
                                Some(res)
                            }
                            LargeProbeOutcome::Tail(tasks) => {
                                let mut q = queue_mu_ref.lock().unwrap();
                                q.probes.finish_probe();
                                q.probes.push_continuations(tasks);
                                queue_cv_ref.notify_all();
                                None
                            }
                        };
                        if let Some(res) = immediate_res {
                            if !cancel.load(Ordering::Relaxed) {
                                emit_search_file_result(
                                    out_ref,
                                    local_stop_ref,
                                    err_ref,
                                    file_idx,
                                    res,
                                );
                            }
                        }
                    }
                    DequeuedTask::TailChunk(tc) => {
                        if let Some((file_idx, res)) = run_tail_chunk_task(
                            tc,
                            query_ref,
                            prefilter_ref,
                            cancel,
                            &mut scratch,
                        ) {
                            if !cancel.load(Ordering::Relaxed) {
                                emit_search_file_result(
                                    out_ref,
                                    local_stop_ref,
                                    err_ref,
                                    file_idx,
                                    res,
                                );
                            }
                        } else if !cancel.load(Ordering::Relaxed) {
                            // A single multi-GB file can hold the only
                            // unfinished slot for minutes; its chunks
                            // still have to heartbeat the caller.
                            tick_search_progress(out_ref, local_stop_ref, err_ref);
                        }
                    }
                }

                if cancel.load(Ordering::Relaxed) || local_stop_ref.load(Ordering::Relaxed) {
                    let _q = queue_mu_ref.lock().unwrap();
                    queue_cv_ref.notify_all();
                    break;
                }
            }
        });
    }

    #[cfg(not(unix))]
    {
        let next_idx = AtomicUsize::new(0);
        let worker_count = search_worker_count(threads, total, std::iter::empty());

        parallel_workers(worker_count, || {
            let mut scratch = SearchWorkerScratch::new();
            loop {
                if cancel.load(Ordering::Relaxed) || local_stop.load(Ordering::Relaxed) {
                    break;
                }
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let name = candidates[idx].0.clone();
                let res = scan_one_search_file(
                    &chats_dir,
                    name,
                    folded_query.as_str(),
                    &prefilter,
                    cancel,
                    &mut scratch,
                );
                if !cancel.load(Ordering::Relaxed) {
                    emit_search_file_result(&out_state, &local_stop, &write_error, idx, res);
                }
            }
        });
    }

    if let Some(err) = write_error.into_inner().unwrap() {
        return Err(err);
    }
    if cancel.load(Ordering::Relaxed) || local_stop.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut guard = out_state.lock().unwrap();
    if let Err(e) = guard
        .out
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.out.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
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
    let cancel = AtomicBool::new(false);
    cmd_search_sessions_with_io(
        dir,
        threads,
        max_files,
        query_stdin,
        &raw_query,
        io::stdout(),
        &cancel,
    )
}

#[cfg(test)]
mod tests {
    fn progress_state(total: usize) -> SearchOutState<io::Stdout> {
        SearchOutState {
            out: BufWriter::with_capacity(64, io::stdout()),
            next_emit: 0,
            pending: BTreeMap::new(),
            scanned: 0,
            total,
            last_progress: Instant::now(),
        }
    }

    #[test]
    fn progress_is_throttled_until_the_interval_elapses() {
        let stop = AtomicBool::new(false);
        let err = Mutex::new(None);
        let mut state = progress_state(7);
        assert!(!state.tick_progress(&stop, &err));
        state.last_progress = Instant::now()
            - std::time::Duration::from_millis(SEARCH_PROGRESS_INTERVAL_MS as u64 + 1);
        assert!(state.tick_progress(&stop, &err));
        // Emitting resets the window, so an immediate second tick is silent.
        assert!(!state.tick_progress(&stop, &err));
        assert!(err.lock().unwrap().is_none());
    }

    #[test]
    fn progress_stops_once_the_stream_is_stopped() {
        let stop = AtomicBool::new(true);
        let err = Mutex::new(None);
        let mut state = progress_state(3);
        state.last_progress = Instant::now() - std::time::Duration::from_secs(60);
        assert!(!state.tick_progress(&stop, &err));
    }

    #[test]
    fn out_of_order_completions_count_towards_scanned_before_they_drain() {
        let stop = AtomicBool::new(false);
        let err = Mutex::new(None);
        let state = Mutex::new(progress_state(3));
        // File 2 finishes first: it counts as scanned but cannot drain past 0.
        emit_search_file_result(&state, &stop, &err, 2, FileSearchResult::NoMatch);
        {
            let guard = state.lock().unwrap();
            assert_eq!(guard.scanned, 1);
            assert_eq!(guard.next_emit, 0);
            assert_eq!(guard.pending.len(), 1);
        }
        emit_search_file_result(&state, &stop, &err, 0, FileSearchResult::NoMatch);
        emit_search_file_result(&state, &stop, &err, 1, FileSearchResult::NoMatch);
        let guard = state.lock().unwrap();
        assert_eq!(guard.scanned, 3);
        assert_eq!(guard.next_emit, 3);
        assert!(guard.pending.is_empty());
        assert!(err.lock().unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn probe_queue_claims_only_large_files_with_multiple_threads() {
        let mut q = ProbeQueue::default();
        assert!(!q.has_active_probes());
        assert!(q.continuations_is_empty());

        // Exactly at the threshold with more than one thread claims a slot;
        // one byte below it, or a single thread, must not.
        assert!(!q.claim_probe(2, SEARCH_PARALLEL_FILE_MIN_BYTES - 1));
        assert!(!q.claim_probe(1, SEARCH_PARALLEL_FILE_MIN_BYTES));
        assert!(!q.has_active_probes());
        assert!(q.claim_probe(2, SEARCH_PARALLEL_FILE_MIN_BYTES));
        assert!(q.has_active_probes());
        assert!(q.claim_probe(2, SEARCH_PARALLEL_FILE_MIN_BYTES * 2));

        // finish_probe reports idle only once the last slot is released.
        assert!(!q.finish_probe());
        assert!(q.has_active_probes());
        assert!(q.finish_probe());
        assert!(!q.has_active_probes());

        // Slot claiming must consult the same listing-time predicate that sizes
        // the worker pool, or the two can disagree about which files fan out.
        for (threads, size) in [
            (1, SEARCH_PARALLEL_FILE_MIN_BYTES),
            (2, SEARCH_PARALLEL_FILE_MIN_BYTES - 1),
            (2, SEARCH_PARALLEL_FILE_MIN_BYTES),
            (4, SEARCH_PARALLEL_FILE_MIN_BYTES * 3),
        ] {
            let mut pq = ProbeQueue::default();
            assert_eq!(pq.claim_probe(threads, size), fans_out(threads, size));
        }
    }

    #[test]
    fn worker_pool_widens_for_a_fan_out_run_and_otherwise_caps_at_file_count() {
        let big = SEARCH_PARALLEL_FILE_MIN_BYTES;
        // No fan-out: the pool never exceeds the number of files.
        assert_eq!(search_worker_count(8, 3, [big - 1; 3]), 3);
        assert_eq!(search_worker_count(8, 0, []), 1);
        // A single file at the threshold widens the pool to the full thread
        // count, because that one transcript is drained by many workers.
        assert_eq!(search_worker_count(8, 1, [big]), 8);
        assert_eq!(search_worker_count(8, 2, [0, big * 2]), 8);
        // A single thread never fans out, so the file-count cap still applies.
        assert_eq!(search_worker_count(1, 1, [big]), 1);
        assert_eq!(search_worker_count(0, 4, [big]), 1);
    }

    #[test]
    fn depth1_rejects_bracket_open_at_root_close_tail() {
        assert!(!verify_disqualified_tail(br#""x":[1}"#, 4));
    }

    #[test]
    fn depth1_rejects_stray_close_bracket_tail() {
        assert!(!verify_disqualified_tail(br#""a"]:[}"#, 3));
    }

    #[test]
    fn depth1_rejects_stray_close_bracket_without_reopen_tail() {
        assert!(!verify_disqualified_tail(br#""a"]:1}"#, 3));
    }

    #[test]
    fn shared_string_scan_skips_the_escaped_byte_tail() {
        assert!(!verify_disqualified_tail(br#""subtype":"x","a\"b":1}"#, 13));
        // An escaped top-level key is rejected even when it is not `type`.
        assert!(!verify_disqualified_tail(
            br#""subtype":"x","a\u0062":1}"#,
            13
        ));
    }

    #[test]
    fn shared_scan_callers_pin_none_mapping_and_key_consumption_tail() {
        assert!(!verify_disqualified_tail(br#""subtype":"x","x":"y}"#, 13));
        assert!(verify_disqualified_tail(
            br#""subtype":"x","k":"type"}"#,
            13
        ));
    }

    #[test]
    fn disqualified_tail_accepts_clean_and_rejects_glued() {
        // The caller's own close wiring, not just the shared predicate: a clean
        // tail must be accepted (this is the ~95% fast path the function exists
        // for), a glued tail must be rejected so JS keeps the second record, and
        // a duplicate top-level `type` must be rejected as an override.
        // Offsets start right after the disqualified `"subtype":"x"` value.
        assert!(verify_disqualified_tail(
            br#""subtype":"x","message":{"a":1}}"#,
            13
        ));
        assert!(!verify_disqualified_tail(
            br#""subtype":"x"}{"type":"user"}"#,
            13
        ));
        assert!(!verify_disqualified_tail(
            br#""subtype":"x","type":"user"}"#,
            13
        ));
        // The walk starts right after a value, so `expect_key` must begin false.
        // On a malformed missing-comma tail the next string is therefore not a
        // key and the duplicate-`type` check does not fire. This pins the
        // behaviour the refactor preserves, not a claim that accepting such a
        // tail is desirable; changing it is a separate question.
        assert!(verify_disqualified_tail(
            br#""subtype":"x" "type":"user"}"#,
            13
        ));
    }

    use super::*;

    #[test]
    fn query_prefilter_unicode_invariants_and_simd_swar_scalar_parity() {
        // 1. Exhaustive Unicode invariant check across all valid Rust scalar values.
        for cp in 0u32..=0x10FFFF {
            let Some(ch) = char::from_u32(cp) else {
                continue;
            };
            let folded: String = ch
                .to_lowercase()
                .map(|c| if c == 'ς' { 'σ' } else { c })
                .collect();
            let mut orig_buf = [0u8; 4];
            let orig = ch.encode_utf8(&mut orig_buf);
            if folded.as_str() == &*orig {
                continue;
            }
            // Skip standard ASCII A..Z -> a..z.
            if ch.is_ascii_uppercase()
                && folded.len() == 1
                && folded.as_bytes()[0] == (ch as u8) + 32
            {
                continue;
            }
            for fc in folded.chars() {
                if is_safe_prefilter_char(fc) {
                    assert!(
                        (ch == '\u{0130}' && fc == 'i') || (ch == '\u{212A}' && fc == 'k'),
                        "unexpected non-standard case-fold collision: U+{cp:04X} -> '{fc}' (U+{:04X})",
                        fc as u32
                    );
                }
            }
        }

        // 2. Parity across AVX2, SWAR, and scalar at every byte offset 0..80.
        let queries = [
            "a",
            "9",
            "i",
            "k",
            "verify-pr",
            "check",
            "fix issue",
            "过载诊断",
            "🚀",
        ];
        for q in queries {
            let folded = normalize_search_query(q);
            let pf = QueryPrefilter::from_folded_query(&folded);
            let QueryPrefilter::Needle {
                ref bytes,
                ref is_alpha,
                anchor0,
                has_i,
                has_k,
                ..
            } = pf
            else {
                panic!("expected Needle prefilter for query {q}");
            };

            let triggers: Vec<Vec<u8>> = {
                let mut v = vec![
                    bytes.clone(),
                    bytes
                        .iter()
                        .enumerate()
                        .map(|(j, &b)| {
                            if is_alpha[j] {
                                b.to_ascii_uppercase()
                            } else {
                                b
                            }
                        })
                        .collect(),
                    b"\\u".to_vec(),
                ];
                let expected_has_i = bytes.contains(&b'i');
                let expected_has_k = bytes.contains(&b'k');
                assert_eq!(has_i, expected_has_i, "has_i mismatch for query {q}");
                assert_eq!(has_k, expected_has_k, "has_k mismatch for query {q}");
                if expected_has_i {
                    v.push(vec![0xC4, 0xB0]); // İ
                }
                if expected_has_k {
                    v.push(vec![0xE2, 0x84, 0xAA]); // K
                }
                v
            };

            // Negative control (no trigger at all).
            let neg = vec![b' '; 96];
            assert!(!prefilter_may_match_scalar(
                &neg, bytes, is_alpha, has_i, has_k
            ));
            assert!(!prefilter_may_match_swar(
                &neg, bytes, is_alpha, anchor0, has_i, has_k
            ));
            #[cfg(target_arch = "x86_64")]
            if std::is_x86_feature_detected!("avx2") {
                assert!(!unsafe {
                    prefilter_may_match_avx2(&neg, bytes, is_alpha, anchor0, has_i, has_k)
                });
            }

            // Positive placement across 8-byte SWAR & 32-byte AVX2 boundaries.
            for trig in &triggers {
                for off in 0..=80usize {
                    let mut hay = vec![b' '; 96];
                    hay[off..off + trig.len()].copy_from_slice(trig);
                    assert!(
                        prefilter_may_match_scalar(&hay, bytes, is_alpha, has_i, has_k),
                        "scalar miss for q={q} off={off}"
                    );
                    assert!(
                        prefilter_may_match_swar(&hay, bytes, is_alpha, anchor0, has_i, has_k),
                        "swar miss for q={q} off={off}"
                    );
                    #[cfg(target_arch = "x86_64")]
                    if std::is_x86_feature_detected!("avx2") {
                        assert!(
                            unsafe {
                                prefilter_may_match_avx2(
                                    &hay, bytes, is_alpha, anchor0, has_i, has_k,
                                )
                            },
                            "avx2 miss for q={q} off={off}"
                        );
                    }
                }
                // Boundary split test for every split point inside trig.
                for split in 1..trig.len() {
                    let mut pfx = vec![b' '; 40];
                    pfx.extend_from_slice(&trig[..split]);
                    let mut sfx = trig[split..].to_vec();
                    sfx.extend_from_slice(&[b' '; 40]);
                    assert!(
                        pf.boundary_may_match(&pfx, &sfx),
                        "boundary_may_match miss for q={q} split={split}"
                    );
                }
            }
        }

        // Case-foldable non-ASCII query falls back cleanly to QueryPrefilter::None.
        assert!(
            !QueryPrefilter::from_folded_query(&normalize_search_query("οδυσσευς")).is_active()
        );
    }

    #[test]
    fn tail_may_override_or_glue_simd_swar_parity() {
        let cases: &[(&[u8], bool)] = &[
            (br#","subtype":"attribution_snapshot","systemPayload":{"type":"attribution-snapshot"}}"#, false),
            (br#","message":{"role":"user","parts":[{"functionResponse":{"name":"read"}}]}}"#, false),
            (br#","x":"esc \u0075ser"}"#, true),
            (br#","type":"user"}"#, true),
            (br#","type":"assistant"}"#, true),
            (br#","role":"user","type":"nested"}"#, true),
            (br#","type":"nested","role":"assistant"}"#, true),
        ];
        for (base, expected) in cases {
            for pad in 0..=40usize {
                let mut tail = vec![b' '; pad];
                tail.extend_from_slice(base);
                tail.extend_from_slice(&[b' '; 40]);
                assert_eq!(
                    tail_may_override_or_glue_swar(&tail),
                    *expected,
                    "swar mismatch pad={pad} base={}",
                    String::from_utf8_lossy(base)
                );
                #[cfg(target_arch = "x86_64")]
                if std::is_x86_feature_detected!("avx2") {
                    assert_eq!(
                        unsafe { tail_may_override_or_glue_avx2(&tail) },
                        *expected,
                        "avx2 mismatch pad={pad} base={}",
                        String::from_utf8_lossy(base)
                    );
                }
            }
        }
    }

    #[test]
    fn parse_search_text_value_lone_surrogates_and_truncated_line_check() {
        let mut folded_buf = String::new();
        let line = br#"{"type":"assistant","sessionId":"s1","cwd":"/tmp","message":{"parts":[{"text":"pre\uD800\u0061fter\uDC00\uD83D\uDE80tail"}]}}"#;
        let rec = parse_search_record(line).ok().unwrap();
        assert!(search_record_matches(&rec, "pre", &mut folded_buf).unwrap());
        assert!(search_record_matches(&rec, "after", &mut folded_buf).unwrap());
        assert!(search_record_matches(&rec, "🚀tail", &mut folded_buf).unwrap());
        assert!(!search_record_matches(&rec, "preafter", &mut folded_buf).unwrap());
        assert!(!search_record_matches(&rec, "after🚀", &mut folded_buf).unwrap());

        // Lone surrogate inside a user hook-context part escalates to Err(()) fallback.
        let hook_line = br#"{"type":"user","sessionId":"s1","cwd":"/tmp","message":{"parts":[{"text":"hi"},{"text":"<qwen:user-prompt-submit-context>\nbody\uD800\n</qwen:user-prompt-submit-context>"}]}}"#;
        let hook_rec = parse_search_record(hook_line).ok().unwrap();
        assert!(search_record_matches(&hook_rec, "hi", &mut folded_buf).is_err());

        // Truncated vs complete/glued line detection.
        assert!(!line_has_complete_top_level_object(
            br#"{"uuid":"1","text":"unterminated"#
        ));
        assert!(!line_has_complete_top_level_object(br#"{"a":{"b":1}"#));
        assert!(!line_has_complete_top_level_object(br#""just a string""#));
        assert!(!line_has_complete_top_level_object(br#"[1, 2, 3]"#));
        assert!(line_has_complete_top_level_object(br#"{"a":1}{"b":2}"#));
        assert!(line_has_complete_top_level_object(
            br#"}GARBAGE{"type":"user"}"#
        ));
        assert!(!line_has_complete_top_level_object(br#"{"a":"}"#));
        assert!(line_has_complete_top_level_object(br#"{"a":"}"}"#));
    }

    #[cfg(unix)]
    #[test]
    fn align_chunk_start_unix_partitions_lf_crlf_cr_and_giant_lines_exactly() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-search-align-test-{}.jsonl",
            std::process::id()
        ));
        // Mix of \n, \r\n, standalone \r, blank lines, a giant line spanning >2 chunks, and no final newline.
        let data = format!(
            "line0\nline1\r\nline2\rline3\r\n{}\nline5\r\n\nline7",
            "x".repeat(220)
        );
        fs::write(&tmp, data.as_bytes()).unwrap();
        let file = File::open(&tmp).unwrap();
        let file_size = data.len() as u64;
        let _ = fs::remove_file(&tmp);

        // Compute authoritative sequential line starts.
        let mut expected_starts: Vec<u64> = Vec::new();
        {
            let b = data.as_bytes();
            let mut pos = 0usize;
            while pos < b.len() {
                expected_starts.push(pos as u64);
                let br = find_line_break(b, pos);
                if br >= b.len() {
                    break;
                }
                pos = if b[br] == b'\r' && br + 1 < b.len() && b[br + 1] == b'\n' {
                    br + 2
                } else {
                    br + 1
                };
            }
        }

        // Test every chunk size from 3 bytes up to 64 bytes (stress-testing split \r\n and multi-chunk lines).
        let mut scratch_buf = vec![0u8; 32];
        for chunk_size in 3u64..=64u64 {
            let mut visited: Vec<u64> = Vec::new();
            let num_chunks = (file_size + chunk_size - 1) / chunk_size;
            for c in 0..num_chunks {
                let nom_start = c * chunk_size;
                let nom_end = ((c + 1) * chunk_size).min(file_size);
                let aligned =
                    align_chunk_start_unix(&file, nom_start, nom_end, file_size, &mut scratch_buf)
                        .unwrap();
                let Some(mut pos) = aligned else {
                    continue;
                };
                let b = data.as_bytes();
                while pos < nom_end {
                    visited.push(pos);
                    let br = find_line_break(b, pos as usize);
                    if br >= b.len() {
                        break;
                    }
                    pos = if b[br] == b'\r' && br + 1 < b.len() && b[br + 1] == b'\n' {
                        (br + 2) as u64
                    } else {
                        (br + 1) as u64
                    };
                }
            }
            assert_eq!(
                visited, expected_starts,
                "partition mismatch at chunk_size={chunk_size}"
            );
        }
    }

    /// The projection fold must be a superset of the matching fold: anything
    /// `search_record_matches` reports has to survive in the cached text, or a
    /// warm search would silently lose hits the raw scan finds.
    #[test]
    fn projection_fold_never_loses_a_match_the_raw_fold_reports() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let user = |payload: &str| {
            format!("{{\"sessionId\":\"{sid}\",\"cwd\":\"/p\",\"type\":\"user\",{payload}}}")
        };
        let assistant = |payload: &str| {
            format!("{{\"sessionId\":\"{sid}\",\"cwd\":\"/p\",\"type\":\"assistant\",{payload}}}")
        };
        let parts = |texts: &[&str]| {
            let inner: Vec<String> = texts
                .iter()
                .map(|t| format!("{{\"text\":\"{t}\"}}"))
                .collect();
            format!(
                "\"message\":{{\"role\":\"user\",\"parts\":[{}]}}",
                inner.join(",")
            )
        };
        let hook =
            "<qwen:user-prompt-submit-context>\\nhook body\\n</qwen:user-prompt-submit-context>";
        let corpus = vec![
            user(&parts(&["hello world"])),
            user(&parts(&["  a  b  ", "c\\td"])),
            user(&parts(&["中文搜索", "ΣΤΟς"])),
            user(&parts(&["first", hook])),
            user(&format!(
                "{} ,\"systemPayload\":{{\"hookContext\":\"x\",\"displayText\":\"shown \\u4e2d\\u6587\"}}",
                parts(&["hidden"])
            )),
            user(&format!(
                "{} ,\"systemPayload\":{{\"displayText\":\"\"}}",
                parts(&["fallback text"])
            )),
            user(&parts(&["quote \\\" inside", "back\\\\slash"])),
            user(&parts(&["lone \\ud800 surrogate", "tail \\udfff end"])),
            user(&parts(&["İstanbul", "Kelvin \\u212a"])),
            assistant(&parts(&["assistant reply", "second part"])),
            assistant(&parts(&["", "only second"])),
            format!("{{\"sessionId\":\"{sid}\",\"cwd\":\"/p\",\"type\":\"user\",\"subtype\":\"x\",{}}}", parts(&["sub"])),
            format!("{{\"sessionId\":\"{sid}\",\"cwd\":\"/p\",\"type\":\"tool_result\",{}}}", parts(&["tool"])),
        ];
        let queries = [
            "hello",
            "world",
            "a b",
            "b c",
            "c d",
            "中文搜索",
            "στος",
            "σ",
            "first",
            "hook body",
            "shown 中文",
            "hidden",
            "fallback text",
            "quote \" inside",
            "back\\slash",
            "surrogate",
            "tail",
            "istanbul",
            "kelvin k",
            "assistant reply",
            "reply second",
            "second part",
            "only second",
            "sub",
            "tool",
            "zzz-absent",
        ];
        let mut checked = 0usize;
        let mut matched = 0usize;
        let mut hitting_queries = std::collections::BTreeSet::new();
        for line in &corpus {
            let rec = parse_search_record(line.as_bytes())
                .ok()
                .expect("fixture parses");
            for raw_query in queries {
                let folded_query = normalize_search_query(raw_query);
                if folded_query.is_empty() {
                    continue;
                }
                let mut buf = String::new();
                let raw_hit =
                    search_record_matches(&rec, &folded_query, &mut buf).expect("fold ok");
                let mut projected = String::new();
                let has_text =
                    fold_search_record_text(&rec, &mut projected).expect("projection fold ok");
                checked += 1;
                if raw_hit {
                    matched += 1;
                    hitting_queries.insert(raw_query);
                    assert!(
                        has_text && projected.contains(&folded_query),
                        "projection lost a match: query={raw_query:?} line={line} projected={projected:?}"
                    );
                }
            }
        }
        // Guard against a vacuous pass: the corpus must actually produce hits,
        // span diverse query shapes, and exercise the inter-part separator.
        assert!(checked >= 300, "checked={checked}");
        assert!(matched >= 17, "matched={matched}");
        assert!(hitting_queries.len() >= 14, "queries={hitting_queries:?}");
        assert!(
            hitting_queries.contains("b c") && hitting_queries.contains("reply second"),
            "cross-part queries must hit: {hitting_queries:?}"
        );
    }
}
