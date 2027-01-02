// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::io::{self, BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use crate::json::{
    contains_bytes_anchored, has_duplicate_or_valid_tail, write_json_str, JsonParser,
};
use crate::platform::{open_regular_nofollow, SafeOpen};
use crate::thread_pool::parallel_workers;

const PR_CMD_READ_BUF_SIZE: usize = 64 * 1024;
const MAX_PR_CMD_LINE_BYTES: usize = 4 * 1024 * 1024;
// Mirror of `PR_COMMAND_MAX_LENGTH` in `packages/core/src/services/pr-command-scanner.ts`
// (consumed by `session-pr-backfill.ts`); update together and rebuild binaries if raised.
const PR_COMMAND_MAX_UTF16_LEN: usize = 16 * 1024;
const PR_REVIEW_MARKER: &[u8] = b"/review";
const PR_VERIFY_MARKER: &[u8] = b"/verify-pr";
const PR_AUTOFIX_MARKER: &[u8] = b"/autofix-pr";
const PR_CMD_TAIL_OVERLAP: usize = if PR_AUTOFIX_MARKER.len() > PR_REVIEW_MARKER.len()
    && PR_AUTOFIX_MARKER.len() > PR_VERIFY_MARKER.len()
{
    PR_AUTOFIX_MARKER.len()
} else if PR_REVIEW_MARKER.len() > PR_VERIFY_MARKER.len() {
    PR_REVIEW_MARKER.len()
} else {
    PR_VERIFY_MARKER.len()
};

enum PrCommandFileResult {
    Ok { idx: usize, prompts: Vec<String> },
    Skip { idx: usize },
    Fallback { idx: usize },
}

#[inline]
fn contains_pr_command_marker(haystack: &[u8]) -> bool {
    contains_bytes_anchored(haystack, PR_REVIEW_MARKER, 1)
        || contains_bytes_anchored(haystack, PR_VERIFY_MARKER, 1)
        || contains_bytes_anchored(haystack, PR_AUTOFIX_MARKER, 1)
}

fn parse_json_is_js_truthy(p: &mut JsonParser<'_>, depth: usize) -> Result<bool, ()> {
    p.skip_ws();
    match p.peek().ok_or(())? {
        b'n' => {
            p.skip_value(depth)?;
            Ok(false)
        }
        b'f' => {
            p.skip_value(depth)?;
            Ok(false)
        }
        b't' => {
            p.skip_value(depth)?;
            Ok(true)
        }
        b'"' => {
            let s = p.parse_string()?;
            Ok(!s.is_empty())
        }
        b'-' | b'0'..=b'9' => {
            let n = p.parse_number_f64()?;
            Ok(n != 0.0 && !n.is_nan())
        }
        b'{' | b'[' => {
            p.skip_value(depth)?;
            Ok(true)
        }
        _ => Err(()),
    }
}

fn parse_pr_system_payload(p: &mut JsonParser<'_>) -> Result<(bool, Option<String>), ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok((false, None));
    }
    p.i += 1;
    let mut is_invocation = false;
    let mut raw_command: Option<String> = None;
    let mut seen_mask: u8 = 0;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok((is_invocation, raw_command));
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "phase" => {
                if seen_mask & 1 != 0 {
                    return Err(());
                }
                seen_mask |= 1;
                if p.peek() == Some(b'"') {
                    is_invocation = p.parse_string()? == "invocation";
                } else {
                    p.skip_value(2)?;
                }
            }
            "rawCommand" => {
                if seen_mask & 2 != 0 {
                    return Err(());
                }
                seen_mask |= 2;
                if p.peek() == Some(b'"') {
                    raw_command = Some(p.parse_string()?);
                } else {
                    p.skip_value(2)?;
                }
            }
            _ => {
                p.skip_value(2)?;
            }
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok((is_invocation, raw_command));
            }
            _ => return Err(()),
        }
    }
}

fn parse_pr_user_first_part(p: &mut JsonParser<'_>) -> Result<Option<String>, ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(3)?;
        return Ok(None);
    }
    p.i += 1;
    let mut text: Option<String> = None;
    let mut has_truthy_fn_resp = false;
    let mut seen_mask: u8 = 0;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(None);
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        match key.as_str() {
            "text" => {
                if seen_mask & 1 != 0 {
                    return Err(());
                }
                seen_mask |= 1;
                if p.peek() == Some(b'"') {
                    text = Some(p.parse_string()?);
                } else {
                    p.skip_value(4)?;
                }
            }
            "functionResponse" => {
                if seen_mask & 2 != 0 {
                    return Err(());
                }
                seen_mask |= 2;
                has_truthy_fn_resp = parse_json_is_js_truthy(p, 4)?;
            }
            _ => {
                p.skip_value(4)?;
            }
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.i += 1,
            Some(b'}') => {
                p.i += 1;
                return Ok(if has_truthy_fn_resp { None } else { text });
            }
            _ => return Err(()),
        }
    }
}

fn parse_pr_user_message(p: &mut JsonParser<'_>) -> Result<Option<String>, ()> {
    p.skip_ws();
    if p.peek() != Some(b'{') {
        p.skip_value(1)?;
        return Ok(None);
    }
    p.i += 1;
    let mut first_text: Option<String> = None;
    let mut seen_parts = false;

    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        return Ok(first_text);
    }

    loop {
        p.skip_ws();
        let key = p.parse_key()?;
        p.expect_byte(b':')?;
        p.skip_ws();
        if key == "parts" {
            if seen_parts {
                return Err(());
            }
            seen_parts = true;
            if p.peek() == Some(b'[') {
                p.i += 1;
                p.skip_ws();
                if p.peek() == Some(b']') {
                    p.i += 1;
                } else {
                    first_text = parse_pr_user_first_part(p)?;
                    loop {
                        p.skip_ws();
                        match p.peek() {
                            Some(b',') => {
                                p.i += 1;
                                p.skip_value(3)?;
                            }
                            Some(b']') => {
                                p.i += 1;
                                break;
                            }
                            _ => return Err(()),
                        }
                    }
                }
            } else if p.peek() == Some(b'{') {
                // JS `parts?.[0]` also reads property `"0"` on a JSON object;
                // escalate to JS fallback rather than silently dropping it.
                return Err(());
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
                return Ok(first_text);
            }
            _ => return Err(()),
        }
    }
}

/// Extracts the candidate PR command prompt from a single JSONL line if and
/// only if `collectCommandPrNumbers` in TypeScript could accept it.
/// Returns `Ok(None)` when the line cannot match (including syntax-error lines
/// that JS `JSON.parse` ignores) and `Err(())` when the file must fall back
/// to JS streaming.
fn extract_pr_command_prompt(line: &[u8]) -> Result<Option<String>, ()> {
    if !contains_pr_command_marker(line) {
        return Ok(None);
    }
    if std::str::from_utf8(line).is_err() {
        return Err(());
    }
    let mut p = JsonParser::new(line);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        if p.skip_value(0).is_ok() && p.ensure_eof().is_ok() {
            return Ok(None);
        }
        if p.hit_depth_limit {
            return Err(());
        }
        return Ok(None);
    }

    let parse_res: Result<Option<String>, ()> = (|| {
        p.i += 1;
        let mut rec_type: u8 = 0; // 1 = system, 2 = user, 3 = other
        let mut is_slash_command = false;
        let mut sys_invocation = false;
        let mut sys_raw_command: Option<String> = None;
        let mut user_first_text: Option<String> = None;
        let mut seen_mask: u8 = 0;

        p.skip_ws();
        if p.peek() == Some(b'}') {
            p.i += 1;
        } else {
            loop {
                p.skip_ws();
                let key = p.parse_key()?;
                p.expect_byte(b':')?;
                p.skip_ws();
                match key.as_str() {
                    "type" => {
                        if seen_mask & 1 != 0 {
                            return Err(());
                        }
                        seen_mask |= 1;
                        if p.peek() == Some(b'"') {
                            rec_type = match p.parse_string()?.as_str() {
                                "system" => 1,
                                "user" => 2,
                                _ => 3,
                            };
                        } else {
                            p.skip_value(1)?;
                            rec_type = 3;
                        }
                    }
                    "subtype" => {
                        if seen_mask & 2 != 0 {
                            return Err(());
                        }
                        seen_mask |= 2;
                        if p.peek() == Some(b'"') {
                            is_slash_command = p.parse_string()? == "slash_command";
                        } else {
                            p.skip_value(1)?;
                        }
                    }
                    "systemPayload" => {
                        if seen_mask & 4 != 0 {
                            return Err(());
                        }
                        seen_mask |= 4;
                        let (inv, raw_cmd) = parse_pr_system_payload(&mut p)?;
                        sys_invocation = inv;
                        sys_raw_command = raw_cmd;
                    }
                    "message" => {
                        if seen_mask & 8 != 0 {
                            return Err(());
                        }
                        seen_mask |= 8;
                        user_first_text = parse_pr_user_message(&mut p)?;
                    }
                    _ => {
                        p.skip_value(1)?;
                    }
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
        p.ensure_eof()?;

        let prompt = if rec_type == 1 && is_slash_command && sys_invocation {
            sys_raw_command
        } else if rec_type == 2 {
            user_first_text
        } else {
            None
        };
        Ok(prompt)
    })();

    match parse_res {
        Ok(Some(prompt)) => {
            if prompt.encode_utf16().count() > PR_COMMAND_MAX_UTF16_LEN {
                return Ok(None);
            }
            let trimmed = prompt.trim_start_matches(|c: char| {
                (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}'
            });
            if trimmed.starts_with("/review")
                || trimmed.starts_with("/verify-pr")
                || trimmed.starts_with("/autofix-pr")
            {
                Ok(Some(prompt))
            } else {
                Ok(None)
            }
        }
        Ok(None) => Ok(None),
        Err(()) => {
            if p.hit_depth_limit
                || contains_bytes_anchored(line, b"\\u", 0)
                || has_duplicate_or_valid_tail(line)
            {
                Err(())
            } else {
                Ok(None)
            }
        }
    }
}

fn boundary_has_pr_marker(prefix: &[u8], seg: &[u8]) -> bool {
    if prefix.is_empty() || seg.is_empty() {
        return false;
    }
    let mut boundary = [0u8; PR_CMD_TAIL_OVERLAP * 2];
    let p_start = prefix.len().saturating_sub(PR_CMD_TAIL_OVERLAP);
    let p_len = prefix.len() - p_start;
    let c_len = seg.len().min(PR_CMD_TAIL_OVERLAP);
    boundary[..p_len].copy_from_slice(&prefix[p_start..]);
    boundary[p_len..p_len + c_len].copy_from_slice(&seg[..c_len]);
    contains_pr_command_marker(&boundary[..p_len + c_len])
}

fn scan_one_pr_command_file(
    idx: usize,
    path_str: &str,
    stop: &AtomicBool,
    read_buf: &mut [u8],
    line_buf: &mut Vec<u8>,
) -> PrCommandFileResult {
    if stop.load(Ordering::Relaxed) {
        return PrCommandFileResult::Skip { idx };
    }
    let mut file = match open_regular_nofollow(Path::new(path_str)) {
        SafeOpen::Opened(f, _) => f,
        SafeOpen::Skip => return PrCommandFileResult::Skip { idx },
        SafeOpen::Fallback => return PrCommandFileResult::Fallback { idx },
    };

    let mut prompts: Vec<String> = Vec::new();
    line_buf.clear();
    let mut line_has_marker = false;
    let mut discarding_long_line = false;
    let mut overlap_tail: Vec<u8> = Vec::with_capacity(PR_CMD_TAIL_OVERLAP * 2);

    loop {
        if stop.load(Ordering::Relaxed) {
            return PrCommandFileResult::Skip { idx };
        }
        let n = match file.read(read_buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return PrCommandFileResult::Fallback { idx },
        };
        let chunk = &read_buf[..n];
        // Fast skip: if neither this 64 KiB chunk nor the boundary spanning
        // from the pending line prefix contains `/review`, `/verify-pr`, or
        // `/autofix-pr` (and `line_has_marker` is false), no line ending
        // inside `chunk` can match — jump directly past its last `\n` in O(1)
        // with respect to `line_buf.len()`.
        let prefix_src: &[u8] = if discarding_long_line {
            &overlap_tail
        } else {
            line_buf.as_slice()
        };
        let chunk_may_match =
            contains_pr_command_marker(chunk) || boundary_has_pr_marker(prefix_src, chunk);
        if !chunk_may_match && (discarding_long_line || !line_has_marker) {
            if let Some(last_nl) = chunk.iter().rposition(|&b| b == b'\n') {
                discarding_long_line = false;
                overlap_tail.clear();
                line_buf.clear();
                line_has_marker = false;
                // `rem.len() <= PR_CMD_READ_BUF_SIZE (64 KiB) < MAX_PR_CMD_LINE_BYTES (4 MiB)`.
                line_buf.extend_from_slice(&chunk[last_nl + 1..]);
                continue;
            }
        }
        let mut start = 0usize;

        while start < n {
            if let Some(rel) = chunk[start..].iter().position(|&b| b == b'\n') {
                let seg = &chunk[start..start + rel];
                if discarding_long_line {
                    if !seg.is_empty()
                        && chunk_may_match
                        && (boundary_has_pr_marker(&overlap_tail, seg)
                            || contains_pr_command_marker(seg))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    discarding_long_line = false;
                    overlap_tail.clear();
                } else if line_buf.is_empty() {
                    if chunk_may_match {
                        match extract_pr_command_prompt(seg) {
                            Ok(Some(prompt)) => prompts.push(prompt),
                            Ok(None) => {}
                            Err(()) => return PrCommandFileResult::Fallback { idx },
                        }
                    }
                } else {
                    let matched = line_has_marker
                        || (chunk_may_match
                            && (contains_pr_command_marker(seg)
                                || boundary_has_pr_marker(line_buf, seg)));
                    if line_buf.len() + seg.len() > MAX_PR_CMD_LINE_BYTES {
                        if matched {
                            return PrCommandFileResult::Fallback { idx };
                        }
                        line_buf.clear();
                        line_has_marker = false;
                    } else {
                        if matched {
                            line_buf.extend_from_slice(seg);
                            match extract_pr_command_prompt(line_buf) {
                                Ok(Some(prompt)) => prompts.push(prompt),
                                Ok(None) => {}
                                Err(()) => return PrCommandFileResult::Fallback { idx },
                            }
                        }
                        line_buf.clear();
                        line_has_marker = false;
                    }
                }
                start += rel + 1;
            } else {
                let seg = &chunk[start..];
                if discarding_long_line {
                    if chunk_may_match
                        && (boundary_has_pr_marker(&overlap_tail, seg)
                            || contains_pr_command_marker(seg))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    if seg.len() >= PR_CMD_TAIL_OVERLAP {
                        overlap_tail.clear();
                        overlap_tail
                            .extend_from_slice(&seg[seg.len() - PR_CMD_TAIL_OVERLAP..]);
                    } else {
                        overlap_tail.extend_from_slice(seg);
                        if overlap_tail.len() > PR_CMD_TAIL_OVERLAP {
                            let drop_n = overlap_tail.len() - PR_CMD_TAIL_OVERLAP;
                            overlap_tail.drain(..drop_n);
                        }
                    }
                } else if line_buf.len() + seg.len() > MAX_PR_CMD_LINE_BYTES {
                    if line_has_marker
                        || (chunk_may_match
                            && (contains_pr_command_marker(seg)
                                || boundary_has_pr_marker(line_buf, seg)))
                    {
                        return PrCommandFileResult::Fallback { idx };
                    }
                    overlap_tail.clear();
                    if seg.len() >= PR_CMD_TAIL_OVERLAP {
                        overlap_tail
                            .extend_from_slice(&seg[seg.len() - PR_CMD_TAIL_OVERLAP..]);
                    } else {
                        let need = PR_CMD_TAIL_OVERLAP - seg.len();
                        let take_start = line_buf.len().saturating_sub(need);
                        overlap_tail.extend_from_slice(&line_buf[take_start..]);
                        overlap_tail.extend_from_slice(seg);
                    }
                    line_buf.clear();
                    line_has_marker = false;
                    discarding_long_line = true;
                } else {
                    if !line_has_marker
                        && chunk_may_match
                        && (contains_pr_command_marker(seg)
                            || boundary_has_pr_marker(line_buf, seg))
                    {
                        line_has_marker = true;
                    }
                    line_buf.extend_from_slice(seg);
                }
                break;
            }
        }
    }

    if !discarding_long_line && !line_buf.is_empty() && line_has_marker {
        match extract_pr_command_prompt(line_buf) {
            Ok(Some(prompt)) => prompts.push(prompt),
            Ok(None) => {}
            Err(()) => return PrCommandFileResult::Fallback { idx },
        }
    }
    PrCommandFileResult::Ok { idx, prompts }
}

fn write_pr_command_file_result<W: Write>(
    w: &mut W,
    res: &PrCommandFileResult,
) -> io::Result<()> {
    match res {
        PrCommandFileResult::Skip { idx } => {
            writeln!(w, "{{\"type\":\"file\",\"idx\":{},\"status\":\"skip\"}}", idx)
        }
        PrCommandFileResult::Fallback { idx } => {
            writeln!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"fallback\"}}",
                idx
            )
        }
        PrCommandFileResult::Ok { idx, prompts } => {
            write!(
                w,
                "{{\"type\":\"file\",\"idx\":{},\"status\":\"ok\",\"prompts\":[",
                idx
            )?;
            for (i, prompt) in prompts.iter().enumerate() {
                if i > 0 {
                    w.write_all(b",")?;
                }
                write_json_str(w, prompt)?;
            }
            w.write_all(b"]}\n")
        }
    }
}

fn emit_pr_command_file_result<W: Write>(
    w: &mut W,
    res: &PrCommandFileResult,
) -> io::Result<()> {
    write_pr_command_file_result(w, res)?;
    w.flush()
}

pub(crate) fn cmd_scan_pr_commands(threads: usize, files_stdin: bool) -> io::Result<()> {
    if !files_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "scan-pr-commands requires --files-stdin",
        ));
    }
    let mut stdin_raw = String::new();
    io::stdin().read_to_string(&mut stdin_raw)?;
    let stop = AtomicBool::new(false);
    cmd_scan_pr_commands_with_io(threads, files_stdin, &stdin_raw, io::stdout(), &stop)
}

pub(crate) fn cmd_scan_pr_commands_with_io<W: Write + Send>(
    threads: usize,
    files_stdin: bool,
    stdin_raw: &str,
    sink: W,
    stop: &AtomicBool,
) -> io::Result<()> {
    if !files_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "scan-pr-commands requires --files-stdin",
        ));
    }
    let files: Vec<String> = stdin_raw
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();

    let out = Mutex::new(BufWriter::with_capacity(64 * 1024, sink));
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    {
        let mut guard = out.lock().unwrap();
        if let Err(e) = guard
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    if !files.is_empty() {
        let next_idx = AtomicUsize::new(0);
        let write_err: Mutex<Option<io::Error>> = Mutex::new(None);
        let worker_count = threads.clamp(1, 32).min(files.len());
        let files_ref = &files;
        let next_ref = &next_idx;
        let stop_ref = stop;
        let out_ref = &out;
        let err_ref = &write_err;

        parallel_workers(worker_count, || {
            let mut read_buf = vec![0u8; PR_CMD_READ_BUF_SIZE];
            let mut line_buf: Vec<u8> = Vec::with_capacity(8 * 1024);
            loop {
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= files_ref.len() {
                    break;
                }
                let res = scan_one_pr_command_file(
                    idx,
                    &files_ref[idx],
                    stop_ref,
                    &mut read_buf,
                    &mut line_buf,
                );
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let mut guard = out_ref.lock().unwrap();
                if let Err(e) = emit_pr_command_file_result(&mut *guard, &res) {
                    stop_ref.store(true, Ordering::Relaxed);
                    let mut eg = err_ref.lock().unwrap();
                    if eg.is_none() {
                        *eg = Some(e);
                    }
                    break;
                }
            }
        });

        if let Some(e) = write_err.into_inner().unwrap() {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
    }

    let mut guard = out.lock().unwrap();
    if let Err(e) = guard
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.flush())
    {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::RecordingWriter;
    use std::fs;

    #[test]
    fn emit_pr_command_file_result_flushes_every_frame() {
        let mut recorder = RecordingWriter::new();
        let mut buffered = BufWriter::with_capacity(64 * 1024, &mut recorder);
        let fixtures = [
            PrCommandFileResult::Skip { idx: 0 },
            PrCommandFileResult::Fallback { idx: 1 },
            PrCommandFileResult::Ok {
                idx: 2,
                prompts: vec![
                    "/review 19321".to_string(),
                    "/verify-pr #42 \"quoted\" \\path\nline2".to_string(),
                ],
            },
        ];
        for res in &fixtures {
            emit_pr_command_file_result(&mut buffered, res).unwrap();
        }
        drop(buffered);

        assert_eq!(recorder.flushed_frames.len(), fixtures.len());
        assert_eq!(
            recorder.flushed_frames[0],
            "{\"type\":\"file\",\"idx\":0,\"status\":\"skip\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[1],
            "{\"type\":\"file\",\"idx\":1,\"status\":\"fallback\"}\n"
        );
        assert_eq!(
            recorder.flushed_frames[2],
            "{\"type\":\"file\",\"idx\":2,\"status\":\"ok\",\"prompts\":[\"/review 19321\",\"/verify-pr #42 \\\"quoted\\\" \\\\path\\nline2\"]}\n"
        );
    }

    #[test]
    fn extract_pr_command_prompt_handles_user_system_falsy_fn_resp_and_guards() {
        // system slash_command invocation + negative subtype/phase guards
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 123"}}"#
            ),
            Ok(Some("/review 123".to_string()))
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"other","systemPayload":{"phase":"invocation","rawCommand":"/review 123"}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"result","rawCommand":"/review 123"}}"#
            ),
            Ok(None)
        );
        // user parts[0] with BOM leading whitespace and all JS-falsy / JS-truthy functionResponse variants
        assert_eq!(
            extract_pr_command_prompt(
                "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"\u{feff} /verify-pr 99\",\"functionResponse\":null},{\"text\":\"/review 888\"}]}}".as_bytes()
            ),
            Ok(Some("\u{feff} /verify-pr 99".to_string()))
        );
        for falsy in ["null", "false", "0", "-0", "\"\""] {
            let line = format!(
                "{{\"type\":\"user\",\"message\":{{\"parts\":[{{\"functionResponse\":{falsy},\"text\":\"/review 555\"}}]}}}}"
            );
            assert_eq!(
                extract_pr_command_prompt(line.as_bytes()),
                Ok(Some("/review 555".to_string())),
                "falsy functionResponse={falsy} must keep prompt"
            );
        }
        for truthy in ["true", "1", "\"x\"", "[]", "{\"id\":\"1\"}"] {
            let line = format!(
                "{{\"type\":\"user\",\"message\":{{\"parts\":[{{\"functionResponse\":{truthy},\"text\":\"/review 555\"}}]}}}}"
            );
            assert_eq!(
                extract_pr_command_prompt(line.as_bytes()),
                Ok(None),
                "truthy functionResponse={truthy} must drop prompt"
            );
        }
        // assistant / tool prose quoting /review is skipped
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"assistant","message":{"parts":[{"text":"/review 123"}]}}"#
            ),
            Ok(None)
        );
        // truncated syntax error is skipped cleanly
        assert_eq!(
            extract_pr_command_prompt(br#"{"type":"user","message":{"parts":[{"text":"/review 123""#),
            Ok(None)
        );
        // U+0085 (NEL) is NOT JS \s and must NOT be stripped before /review
        assert_eq!(
            extract_pr_command_prompt(
                "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"\u{0085}/review 123\"}]}}".as_bytes()
            ),
            Ok(None)
        );
        // duplicate top-level & nested keys (including last-occurrence non-matching type) escalate to fallback
        for dup_line in [
            r#"{"type":"assistant","type":"user","message":{"parts":[{"text":"/review 123"}]}}"#,
            r#"{"type":"user","message":{"parts":[{"text":"/review 7","text":null}]}}"#,
            r#"{"type":"user","message":{"parts":[{"text":"/review 7"}],"parts":null}}"#,
            r#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 7","rawCommand":null}}"#,
            r#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","phase":null,"rawCommand":"/review 7"}}"#,
        ] {
            assert_eq!(
                extract_pr_command_prompt(dup_line.as_bytes()),
                Err(()),
                "duplicate key line must escalate to fallback: {dup_line}"
            );
        }
        // message.parts object with "0" key escalates to fail-closed fallback (JS parts?.[0])
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":{"0":{"text":"/review 122"}}}}"#
            ),
            Err(())
        );
        // trailing commas at every object level are rejected as invalid JSON (Ok(None), matching JSON.parse)
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123"}]},}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123"}],}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"/review 123",}]}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 123",}}"#
            ),
            Ok(None)
        );
    }

    #[test]
    fn extract_pr_command_prompt_accepts_autofix_commands() {
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/autofix-pr 77"}}"#
            ),
            Ok(Some("/autofix-pr 77".to_string()))
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"  /autofix-pr resume 88"}]}}"#
            ),
            Ok(Some("  /autofix-pr resume 88".to_string()))
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"assistant","message":{"parts":[{"text":"/autofix-pr 99"}]}}"#
            ),
            Ok(None)
        );
        assert_eq!(
            extract_pr_command_prompt(
                br#"{"type":"user","message":{"parts":[{"text":"run /autofix-pr 99 now"}]}}"#
            ),
            Ok(None)
        );
        assert!(contains_pr_command_marker(b"prefix /autofix-pr 77"));
        assert!(boundary_has_pr_marker(b"prefix /auto", b"fix-pr 77"));
        assert!(!boundary_has_pr_marker(b"prefix /auto", b"xfix-pr 77"));
    }

    #[test]
    fn scan_one_pr_command_file_flushes_unterminated_eof_record() {
        let tmp = std::env::temp_dir().join(format!(
            "qwen-pr-cmd-eof-test-{}.jsonl",
            std::process::id()
        ));
        let content = concat!(
            "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"/review 4001\"}]}}\n",
            "{\"type\":\"system\",\"subtype\":\"slash_command\",\"systemPayload\":{\"phase\":\"invocation\",\"rawCommand\":\"/verify-pr 4002\"}}\n",
            "{\"type\":\"user\",\"message\":{\"parts\":[{\"text\":\"/autofix-pr resume 4003\"}]}}"
        );
        fs::write(&tmp, content).unwrap();
        let stop = AtomicBool::new(false);
        let mut read_buf = vec![0u8; PR_CMD_READ_BUF_SIZE];
        let mut line_buf = Vec::new();
        let res = scan_one_pr_command_file(0, tmp.to_str().unwrap(), &stop, &mut read_buf, &mut line_buf);
        let _ = fs::remove_file(&tmp);
        match res {
            PrCommandFileResult::Ok { idx, prompts } => {
                assert_eq!(idx, 0);
                assert_eq!(
                    prompts,
                    vec![
                        "/review 4001".to_string(),
                        "/verify-pr 4002".to_string(),
                        "/autofix-pr resume 4003".to_string()
                    ]
                );
            }
            _ => panic!("expected Ok with unterminated EOF record"),
        }
    }
}
