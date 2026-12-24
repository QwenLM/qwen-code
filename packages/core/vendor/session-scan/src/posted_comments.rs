// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::json::has_zero_byte;
use crate::platform::open_nonblock_following_symlinks;

const POSTED_READ_BUF_SIZE: usize = 256 * 1024;

const POSTED_MARKER_CALL: &[u8] = b"functionCall";
const POSTED_MARKER_RESPONSE: &[u8] = b"functionResponse";
const POSTED_MARKER_UNICODE: &[u8] = b"\\u";

const MASK_LOWER_F: u64 = 0x6666_6666_6666_6666;
const MASK_BACKSLASH: u64 = 0x5c5c_5c5c_5c5c_5c5c;

#[derive(Debug)]
pub(crate) enum PostedCommentsError {
    Io(io::Error),
}

impl From<io::Error> for PostedCommentsError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

/// Byte-exact mirror of the JS prefilter markers: `functionCall`,
/// `functionResponse`, and the `\u` escape hatch. All three are ASCII and
/// cannot occur inside a multi-byte UTF-8 sequence.
#[inline]
fn push_marker_at(hay: &[u8], pos: usize, out: &mut Vec<usize>) {
    match hay[pos] {
        b'f' => {
            let rest = &hay[pos..];
            if rest.starts_with(POSTED_MARKER_CALL) || rest.starts_with(POSTED_MARKER_RESPONSE) {
                out.push(pos);
            }
        }
        b'\\' if hay[pos..].starts_with(POSTED_MARKER_UNICODE) => out.push(pos),
        _ => {}
    }
}

#[cfg(target_arch = "x86_64")]
fn scan_chunk(hay: &[u8], newlines: &mut Vec<usize>, markers: &mut Vec<usize>) {
    newlines.clear();
    markers.clear();
    // x86_64 guarantees SSE2; the intrinsic calls are safe on every x86_64 target.
    unsafe {
        use std::arch::x86_64::*;
        let len = hay.len();
        let ptr = hay.as_ptr();
        let nl_vec = _mm_set1_epi8(b'\n' as i8);
        let f_vec = _mm_set1_epi8(b'f' as i8);
        let bs_vec = _mm_set1_epi8(b'\\' as i8);
        let mut i = 0usize;
        while i + 16 <= len {
            let v = _mm_loadu_si128(ptr.add(i) as *const __m128i);
            let mut nl_mask = _mm_movemask_epi8(_mm_cmpeq_epi8(v, nl_vec)) as u32;
            let f_mask = _mm_movemask_epi8(_mm_cmpeq_epi8(v, f_vec)) as u32;
            let bs_mask = _mm_movemask_epi8(_mm_cmpeq_epi8(v, bs_vec)) as u32;
            while nl_mask != 0 {
                let bit = nl_mask.trailing_zeros() as usize;
                newlines.push(i + bit);
                nl_mask &= nl_mask - 1;
            }
            let mut hit_mask = f_mask | bs_mask;
            while hit_mask != 0 {
                let bit = hit_mask.trailing_zeros() as usize;
                push_marker_at(hay, i + bit, markers);
                hit_mask &= hit_mask - 1;
            }
            i += 16;
        }
        while i < len {
            if hay[i] == b'\n' {
                newlines.push(i);
            } else if hay[i] == b'f' || hay[i] == b'\\' {
                push_marker_at(hay, i, markers);
            }
            i += 1;
        }
    }
}

#[cfg(not(target_arch = "x86_64"))]
fn scan_chunk(hay: &[u8], newlines: &mut Vec<usize>, markers: &mut Vec<usize>) {
    newlines.clear();
    markers.clear();
    for (pos, &byte) in hay.iter().enumerate() {
        if byte == b'\n' {
            newlines.push(pos);
        } else if byte == b'f' || byte == b'\\' {
            push_marker_at(hay, pos, markers);
        }
    }
}

fn contains_posted_marker(hay: &[u8]) -> bool {
    let len = hay.len();
    let mut i = 0usize;
    while i + 8 <= len {
        let word = u64::from_ne_bytes([
            hay[i],
            hay[i + 1],
            hay[i + 2],
            hay[i + 3],
            hay[i + 4],
            hay[i + 5],
            hay[i + 6],
            hay[i + 7],
        ]);
        if has_zero_byte(word ^ MASK_LOWER_F) || has_zero_byte(word ^ MASK_BACKSLASH) {
            let end = i + 8;
            let mut j = i;
            while j < end {
                match hay[j] {
                    b'f' => {
                        let rest = &hay[j..];
                        if rest.starts_with(POSTED_MARKER_CALL)
                            || rest.starts_with(POSTED_MARKER_RESPONSE)
                        {
                            return true;
                        }
                    }
                    b'\\' if hay[j..].starts_with(POSTED_MARKER_UNICODE) => return true,
                    _ => {}
                }
                j += 1;
            }
        }
        i += 8;
    }
    while i < len {
        match hay[i] {
            b'f' => {
                let rest = &hay[i..];
                if rest.starts_with(POSTED_MARKER_CALL) || rest.starts_with(POSTED_MARKER_RESPONSE)
                {
                    return true;
                }
            }
            b'\\' if hay[i..].starts_with(POSTED_MARKER_UNICODE) => return true,
            _ => {}
        }
        i += 1;
    }
    false
}

fn write_line_frame<W: Write>(w: &mut W, line: &[u8], scratch: &mut Vec<u8>) -> io::Result<()> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let text = String::from_utf8_lossy(line);
    let bytes = text.as_bytes();
    scratch.clear();
    scratch.extend_from_slice(b"{\"type\":\"line\",\"text\":\"");
    let mut run_start = 0usize;
    for (idx, &b) in bytes.iter().enumerate() {
        let escape: Option<[u8; 2]> = match b {
            b'"' => Some([b'\\', b'"']),
            b'\\' => Some([b'\\', b'\\']),
            0x08 => Some([b'\\', b'b']),
            0x0c => Some([b'\\', b'f']),
            b'\n' => Some([b'\\', b'n']),
            b'\r' => Some([b'\\', b'r']),
            b'\t' => Some([b'\\', b't']),
            0..=0x1f => {
                scratch.extend_from_slice(&bytes[run_start..idx]);
                scratch.extend_from_slice(b"\\u00");
                scratch.push(HEX[(b >> 4) as usize]);
                scratch.push(HEX[(b & 0xf) as usize]);
                run_start = idx + 1;
                continue;
            }
            _ => None,
        };
        if let Some(esc) = escape {
            scratch.extend_from_slice(&bytes[run_start..idx]);
            scratch.extend_from_slice(&esc);
            run_start = idx + 1;
        }
    }
    scratch.extend_from_slice(&bytes[run_start..]);
    scratch.extend_from_slice(b"\"}\n");
    w.write_all(scratch)
}

pub(crate) fn cmd_scan_posted_comments(
    file_path: &str,
    offset: u64,
    max_line_bytes: usize,
) -> Result<(), PostedCommentsError> {
    let cancel = AtomicBool::new(false);
    cmd_scan_posted_comments_to(
        file_path,
        offset,
        max_line_bytes,
        &mut io::stdout(),
        &cancel,
    )
}

pub(crate) fn cmd_scan_posted_comments_to<W: Write>(
    file_path: &str,
    offset: u64,
    max_line_bytes: usize,
    sink: &mut W,
    cancel: &AtomicBool,
) -> Result<(), PostedCommentsError> {
    let mut file = open_nonblock_following_symlinks(Path::new(file_path))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(PostedCommentsError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "scan-posted-comments requires a regular file",
        )));
    }
    let file_len = meta.len();

    sink.write_all(b"{\"version\":1,\"type\":\"header\"}\n")?;
    if offset >= file_len {
        writeln!(sink, "{{\"type\":\"done\",\"consumed\":0}}")?;
        sink.flush()?;
        return Ok(());
    }
    file.seek(SeekFrom::Start(offset))?;

    let mut state = ScanState::new();
    let mut remaining = file_len - offset;
    let mut read_buf = vec![0u8; POSTED_READ_BUF_SIZE];
    while remaining > 0 {
        if cancel.load(Ordering::Relaxed) {
            return Err(
                io::Error::new(io::ErrorKind::BrokenPipe, "worker request cancelled").into(),
            );
        }
        let to_read = remaining.min(read_buf.len() as u64) as usize;
        let n = match file.read(&mut read_buf[..to_read]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        remaining -= n as u64;
        state.process_chunk(&read_buf[..n], sink, max_line_bytes)?;
    }
    state.finish(sink)?;
    Ok(())
}

struct ScanState {
    consumed: u64,
    line_buf: Vec<u8>,
    line_bytes: usize,
    discarding: bool,
    newline_positions: Vec<usize>,
    marker_positions: Vec<usize>,
    frame_buf: Vec<u8>,
}

impl ScanState {
    fn new() -> Self {
        Self {
            consumed: 0,
            line_buf: Vec::new(),
            line_bytes: 0,
            discarding: false,
            newline_positions: Vec::new(),
            marker_positions: Vec::new(),
            frame_buf: Vec::new(),
        }
    }

    fn process_chunk<W: Write>(
        &mut self,
        chunk: &[u8],
        sink: &mut W,
        max_line_bytes: usize,
    ) -> io::Result<()> {
        let n = chunk.len();
        scan_chunk(
            chunk,
            &mut self.newline_positions,
            &mut self.marker_positions,
        );
        let pending_bytes = self.line_bytes;
        let was_discarding = self.discarding;

        let Some(&first_nl) = self.newline_positions.first() else {
            self.line_bytes = pending_bytes.saturating_add(n);
            if !was_discarding {
                if self.line_bytes > max_line_bytes {
                    self.discarding = true;
                    self.line_buf.clear();
                } else {
                    self.line_buf.extend_from_slice(chunk);
                }
            }
            return Ok(());
        };
        let last_nl = *self.newline_positions.last().unwrap_or(&first_nl);
        let has_pending = pending_bytes > 0 || !self.line_buf.is_empty() || was_discarding;
        self.consumed = self
            .consumed
            .saturating_add(pending_bytes as u64 + last_nl as u64 + 1);

        if has_pending {
            let total = pending_bytes.saturating_add(first_nl);
            if !was_discarding && total <= max_line_bytes {
                let seg = &chunk[..first_nl];
                if self.line_buf.is_empty() {
                    if contains_posted_marker(seg) {
                        write_line_frame(sink, seg, &mut self.frame_buf)?;
                    }
                } else {
                    self.line_buf.extend_from_slice(seg);
                    if contains_posted_marker(&self.line_buf) {
                        write_line_frame(sink, &self.line_buf, &mut self.frame_buf)?;
                    }
                }
            }
        }
        self.line_buf.clear();

        let mut last_emitted: Option<usize> = None;
        let newline_count = self.newline_positions.len();
        for &marker_pos in &self.marker_positions {
            if marker_pos > last_nl {
                break;
            }
            if has_pending && marker_pos < first_nl {
                continue;
            }
            let mut lo = 0usize;
            let mut hi = newline_count;
            while lo < hi {
                let mid = (lo + hi) / 2;
                if self.newline_positions[mid] < marker_pos {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            if lo >= newline_count {
                break;
            }
            let line_end = self.newline_positions[lo];
            let line_start = if lo == 0 {
                0
            } else {
                self.newline_positions[lo - 1] + 1
            };
            if last_emitted == Some(line_start) {
                continue;
            }
            last_emitted = Some(line_start);
            if line_end - line_start <= max_line_bytes {
                write_line_frame(sink, &chunk[line_start..line_end], &mut self.frame_buf)?;
            }
        }

        let tail = &chunk[last_nl + 1..];
        self.line_bytes = tail.len();
        self.discarding = tail.len() > max_line_bytes;
        if !self.discarding && !tail.is_empty() {
            self.line_buf.extend_from_slice(tail);
        }
        Ok(())
    }

    fn finish<W: Write>(&self, sink: &mut W) -> io::Result<()> {
        writeln!(sink, "{{\"type\":\"done\",\"consumed\":{}}}", self.consumed)?;
        sink.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::AtomicUsize;

    static TEMP_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_path(name: &str) -> String {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir()
            .join(format!(
                "qwen-posted-comments-{}-{}-{}.jsonl",
                std::process::id(),
                name,
                seq
            ))
            .to_string_lossy()
            .into_owned()
    }

    fn scan_bytes(content: &[u8], offset: u64, max_line_bytes: usize) -> String {
        let path = temp_path("scan");
        fs::write(&path, content).unwrap();
        let mut out = Vec::new();
        let cancel = AtomicBool::new(false);
        cmd_scan_posted_comments_to(&path, offset, max_line_bytes, &mut out, &cancel).unwrap();
        let _ = fs::remove_file(&path);
        String::from_utf8(out).unwrap()
    }

    fn parse_output(raw: &str) -> (Vec<String>, u64) {
        let mut lines = Vec::new();
        let mut consumed = None;
        let mut saw_header = false;
        for frame in raw.lines() {
            if frame.starts_with("{\"version\":1,\"type\":\"header\"}") {
                assert!(!saw_header);
                saw_header = true;
            } else if frame.starts_with("{\"type\":\"line\",\"text\":") {
                let needle = "\"text\":";
                let idx = frame.find(needle).unwrap() + needle.len();
                let mut p = crate::json::JsonParser::new(&frame.as_bytes()[idx..]);
                lines.push(p.parse_string().unwrap());
            } else if frame.starts_with("{\"type\":\"done\",\"consumed\":") {
                let needle = "\"consumed\":";
                let idx = frame.find(needle).unwrap() + needle.len();
                let end = frame.find('}').unwrap();
                consumed = Some(frame[idx..end].parse::<u64>().unwrap());
            } else {
                panic!("unexpected frame: {frame}");
            }
        }
        assert!(saw_header);
        (lines, consumed.expect("done frame"))
    }

    #[test]
    fn emits_only_candidate_lines_and_counts_complete_bytes() {
        let content = concat!(
            "{\"type\":\"ui_telemetry\",\"note\":\"plain prose\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"parts\":[{\"functionCall\":{\"id\":\"a\"}}]}}\n",
            "{\"type\":\"user\",\"message\":{\"parts\":[{\"\\u0066unctionCall\":{\"id\":\"b\"}}]}}\n",
            "{\"type\":\"tool_result\",\"message\":{\"parts\":[{\"functionResponse\":{\"id\":\"a\"}}]}}\n",
            "{\"type\":\"ui_telemetry\",\"x\":1}\n"
        );
        let raw = scan_bytes(content.as_bytes(), 0, 32 * 1024 * 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, content.len() as u64);
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("functionCall"));
        assert!(lines[1].contains("\\u0066unctionCall"));
        assert!(lines[2].contains("functionResponse"));
    }

    #[test]
    fn ignores_trailing_partial_line_and_zeroes_empty_range() {
        let complete = "{\"functionCall\":1}\n";
        let partial = "{\"functionResponse\":2}";
        let content = format!("{complete}{partial}");
        let raw = scan_bytes(content.as_bytes(), 0, 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, complete.len() as u64);
        assert_eq!(lines, vec!["{\"functionCall\":1}".to_string()]);

        let raw_zero = scan_bytes(content.as_bytes(), content.len() as u64, 1024);
        let (lines_zero, consumed_zero) = parse_output(&raw_zero);
        assert_eq!(consumed_zero, 0);
        assert!(lines_zero.is_empty());

        let raw_past = scan_bytes(content.as_bytes(), content.len() as u64 + 99, 1024);
        let (lines_past, consumed_past) = parse_output(&raw_past);
        assert_eq!(consumed_past, 0);
        assert!(lines_past.is_empty());
    }

    #[test]
    fn skips_oversized_records_but_still_counts_and_continues() {
        let cap = 64usize;
        let no_marker = format!("{}\n", "a".repeat(cap));
        let oversized = format!(
            "{}\n",
            format!("{{\"functionCall\":\"{}\"}}", "x".repeat(cap))
        );
        let at_cap_base = "{\"functionCall\":1}";
        let at_cap = format!("{}{}\n", at_cap_base, "y".repeat(cap - at_cap_base.len()));
        assert_eq!(at_cap.trim_end_matches('\n').len(), cap);
        let after = "{\"functionResponse\":1}\n";
        let content = format!("{no_marker}{oversized}{at_cap}{after}");
        let raw = scan_bytes(content.as_bytes(), 0, cap);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, content.len() as u64);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("functionCall"));
        assert_eq!(lines[1], "{\"functionResponse\":1}");
    }

    #[test]
    fn finds_markers_straddling_read_buffers_and_starts_from_offset() {
        // A marker split across the 256 KiB read buffer boundary must still be
        // found, and lines before the offset must not be emitted or consumed.
        let marker = "functionResponse";
        let prefix = "{\"type\":\"ui_telemetry\",\"pad\":\"";
        let pad_len = POSTED_READ_BUF_SIZE - prefix.len() - 5;
        let line = format!("{prefix}{}{}\"}}\n", "a".repeat(pad_len), marker);
        let line_bytes = line.as_bytes();
        let marker_pos = line.find(marker).unwrap();
        assert_eq!(marker_pos, POSTED_READ_BUF_SIZE - 5);
        let first_gibberish = "not-json-functionCall\n";
        let content = format!("{first_gibberish}{line}");
        let offset = first_gibberish.len() as u64;
        let raw = scan_bytes(content.as_bytes(), offset, 32 * 1024 * 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, line_bytes.len() as u64);
        assert_eq!(lines, vec![line.trim_end_matches('\n').to_string()]);
    }

    #[test]
    fn replaces_invalid_utf8_like_buffer_tostring() {
        let mut line = b"{\"functionCall\":\"".to_vec();
        line.extend_from_slice(&[0xff, 0xfe, 0xe4, 0xb8]); // invalid + truncated
        line.extend_from_slice(b"\"}\n");
        let raw = scan_bytes(&line, 0, 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, line.len() as u64);
        assert_eq!(lines.len(), 1);
        // Same maximal-subpart replacement as Buffer#toString('utf8').
        assert_eq!(lines[0], "{\"functionCall\":\"\u{fffd}\u{fffd}\u{fffd}\"}");
    }

    #[test]
    fn emits_a_line_once_even_with_multiple_markers() {
        let content = "{\"functionCall\":1,\"functionResponse\":2,\"x\":\"\\u0066\"}\n";
        let raw = scan_bytes(content.as_bytes(), 0, 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, content.len() as u64);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], content.trim_end_matches('\n'));
    }

    #[test]
    fn empty_file_writes_header_and_zero_consumed() {
        let raw = scan_bytes(b"", 0, 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, 0);
        assert!(lines.is_empty());
    }

    #[test]
    fn closing_newline_line_is_emitted_with_crlf_carriage_return() {
        let content = "{\"functionCall\":1}\r\n";
        let raw = scan_bytes(content.as_bytes(), 0, 1024);
        let (lines, consumed) = parse_output(&raw);
        assert_eq!(consumed, content.len() as u64);
        assert_eq!(lines, vec!["{\"functionCall\":1}\r".to_string()]);
    }
}
