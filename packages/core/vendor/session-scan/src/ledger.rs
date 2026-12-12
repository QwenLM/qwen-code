// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
#[cfg(unix)]
use std::io::{Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
#[cfg(unix)]
use std::thread;

use crate::json::{
    contains_bytes_anchored, find_line_break, has_duplicate_or_valid_tail,
    has_trailing_after_first_object, has_unicode_line_sep, trim_js_line_bytes, write_json_f64,
    write_json_str, JsonParser,
};
use crate::platform::open_nonblock_following_symlinks;
#[cfg(unix)]
use crate::platform::{find_next_newline_at, pread_at_unix};

const MAX_LEDGER_LINE_BYTES: usize = 16 * 1024 * 1024;
const USAGE_READ_BUF_SIZE: usize = 256 * 1024;

const MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS: usize = 10_000;
#[cfg(unix)]
const TOKEN_LEDGER_PARALLEL_MIN_BYTES: u64 = 1024 * 1024;


// ---------- Token usage monthly ledger aggregation ----------

// Must stay aligned with `SCHEMA_VERSION` in `packages/core/src/services/tokenUsageService.ts`.
const LEDGER_SCHEMA_VERSION: f64 = 1.0;

struct LedgerParsedRow {
    execution_id: Option<String>,
    local_date: String,
    session_id: String,
    model: String,
    auth_type: String,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
    api_duration_ms: f64,
    #[cfg(unix)]
    needs_sequential_resum: bool,
}

#[derive(Default)]
struct LedgerBucket {
    requests: f64,
    input_tokens: f64,
    output_tokens: f64,
    cached_tokens: f64,
    thoughts_tokens: f64,
    total_tokens: f64,
    api_duration_ms: f64,
    session_ids: HashSet<String>,
    has_unidentified: bool,
    unidentified_session_ids: HashSet<String>,
}

#[derive(Default)]
struct LedgerDayEntry {
    model_order: Vec<String>,
    models: HashMap<String, LedgerBucket>,
}

#[derive(Default)]
struct LedgerChunkAccum {
    dropped: usize,
    valid_count: usize,
    #[cfg(unix)]
    needs_sequential_resum: bool,
    incomplete_evidence: bool,
    day_order: Vec<String>,
    days: HashMap<String, LedgerDayEntry>,
    execution_records: Vec<String>,
    latest_day: Option<String>,
    latest_day_count: usize,
    latest_day_records: Option<Vec<String>>,
    latest_day_unflushed: usize,
}

#[cfg(unix)]
#[inline]
fn is_exact_non_neg_safe_int(v: f64) -> bool {
    v >= 0.0 && v.fract() == 0.0 && v <= 9_007_199_254_740_991.0
}

fn output_includes_thoughts(auth_type: &str) -> bool {
    matches!(
        auth_type,
        "openai" | "openai-responses" | "qwen-oauth" | "qwen-subscription"
    )
}

fn normalized_output_tokens(rec: &LedgerParsedRow) -> f64 {
    if output_includes_thoughts(&rec.auth_type) {
        rec.output_tokens
    } else {
        rec.output_tokens + rec.thoughts_tokens
    }
}

struct SharedLedgerBudgets {
    valid_count: AtomicUsize,
    day_counts: Mutex<BTreeMap<String, usize>>,
}

impl SharedLedgerBudgets {
    fn new() -> Self {
        Self {
            valid_count: AtomicUsize::new(0),
            day_counts: Mutex::new(BTreeMap::new()),
        }
    }

    fn flush_day_count(&self, day: &str, delta: usize) -> usize {
        let mut map = self.day_counts.lock().unwrap();
        let entry = map.entry(day.to_string()).or_insert(0);
        *entry += delta;
        *entry
    }
}

impl LedgerChunkAccum {
    fn add_record(
        &mut self,
        rec: LedgerParsedRow,
        raw_trimmed: &[u8],
        shared: &SharedLedgerBudgets,
    ) {
        self.valid_count += 1;
        #[cfg(unix)]
        if rec.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }

        let day_entry = if let Some(entry) = self.days.get_mut(rec.local_date.as_str()) {
            entry
        } else {
            self.day_order.push(rec.local_date.clone());
            self.days.entry(rec.local_date.clone()).or_default()
        };
        let bucket = if let Some(b) = day_entry.models.get_mut(rec.model.as_str()) {
            b
        } else {
            day_entry.model_order.push(rec.model.clone());
            day_entry.models.entry(rec.model.clone()).or_default()
        };
        let norm_out = normalized_output_tokens(&rec);
        bucket.requests += 1.0;
        bucket.input_tokens += rec.input_tokens;
        bucket.output_tokens += norm_out;
        bucket.cached_tokens += rec.cached_tokens;
        bucket.thoughts_tokens += rec.thoughts_tokens;
        let component_total = rec.input_tokens + norm_out;
        bucket.total_tokens += if component_total != 0.0 {
            component_total
        } else {
            rec.total_tokens
        };
        bucket.api_duration_ms += rec.api_duration_ms;

        if !rec.session_id.is_empty() && !bucket.session_ids.contains(rec.session_id.as_str()) {
            bucket.session_ids.insert(rec.session_id.clone());
        }
        let has_exec_id = rec
            .execution_id
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if !has_exec_id {
            bucket.has_unidentified = true;
            if !rec.session_id.is_empty()
                && !bucket
                    .unidentified_session_ids
                    .contains(rec.session_id.as_str())
            {
                bucket
                    .unidentified_session_ids
                    .insert(rec.session_id.clone());
            }
        }

        let mut raw_owned: Option<String> = None;

        // Latest-day evidence retention (up to MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS).
        let is_newer_day = match self.latest_day.as_deref() {
            None => true,
            Some(prev) => rec.local_date.as_str() > prev,
        };
        if is_newer_day {
            if let (Some(prev_day), true) = (
                self.latest_day.as_deref(),
                self.latest_day_unflushed > 0,
            ) {
                shared.flush_day_count(prev_day, self.latest_day_unflushed);
            }
            self.latest_day = Some(rec.local_date.clone());
            self.latest_day_count = 1;
            self.latest_day_unflushed = 1;
            let raw_str = std::str::from_utf8(raw_trimmed).unwrap().to_string();
            raw_owned = Some(raw_str.clone());
            self.latest_day_records = Some(vec![raw_str]);
        } else if self.latest_day.as_deref() == Some(rec.local_date.as_str()) {
            self.latest_day_count += 1;
            self.latest_day_unflushed += 1;
            if self.latest_day_records.is_some() {
                let mut exceeded =
                    self.latest_day_count > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS;
                if !exceeded && self.latest_day_unflushed >= 256 {
                    let global_day =
                        shared.flush_day_count(&rec.local_date, self.latest_day_unflushed);
                    self.latest_day_unflushed = 0;
                    if global_day > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
                        exceeded = true;
                    }
                }
                if exceeded {
                    self.latest_day_records = None;
                } else if let Some(ref mut rows) = self.latest_day_records {
                    let raw_str = std::str::from_utf8(raw_trimmed).unwrap().to_string();
                    raw_owned = Some(raw_str.clone());
                    rows.push(raw_str);
                }
            }
        }

        // Shared execution-evidence budget across all chunks so parallel runs
        // drop retained records as soon as the global 10,000 cap is crossed.
        let global_valid = shared.valid_count.fetch_add(1, Ordering::Relaxed) + 1;
        if global_valid > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
            if !self.incomplete_evidence {
                self.incomplete_evidence = true;
                self.execution_records.clear();
                self.execution_records.shrink_to_fit();
            }
        } else if !self.incomplete_evidence && has_exec_id {
            let raw_str = match raw_owned {
                Some(s) => s,
                None => std::str::from_utf8(raw_trimmed).unwrap().to_string(),
            };
            self.execution_records.push(raw_str);
        }
    }

    #[cfg(unix)]
    fn merge_from(&mut self, mut other: LedgerChunkAccum) {
        self.dropped += other.dropped;
        if other.needs_sequential_resum {
            self.needs_sequential_resum = true;
        }
        let combined_valid = self.valid_count + other.valid_count;
        for day in other.day_order {
            let Some(mut src_day) = other.days.remove(&day) else {
                continue;
            };
            let Some(dst_day) = self.days.get_mut(&day) else {
                self.day_order.push(day.clone());
                self.days.insert(day, src_day);
                continue;
            };
            for model in src_day.model_order {
                let Some(src) = src_day.models.remove(&model) else {
                    continue;
                };
                let Some(dst) = dst_day.models.get_mut(&model) else {
                    dst_day.model_order.push(model.clone());
                    dst_day.models.insert(model, src);
                    continue;
                };
                dst.requests += src.requests;
                dst.input_tokens += src.input_tokens;
                dst.output_tokens += src.output_tokens;
                dst.cached_tokens += src.cached_tokens;
                dst.thoughts_tokens += src.thoughts_tokens;
                dst.total_tokens += src.total_tokens;
                dst.api_duration_ms += src.api_duration_ms;
                for sid in src.session_ids {
                    dst.session_ids.insert(sid);
                }
                if src.has_unidentified {
                    dst.has_unidentified = true;
                }
                for sid in src.unidentified_session_ids {
                    dst.unidentified_session_ids.insert(sid);
                }
            }
        }

        if let Some(other_day) = other.latest_day {
            match self.latest_day.as_deref() {
                None => {
                    self.latest_day = Some(other_day);
                    self.latest_day_count = other.latest_day_count;
                    self.latest_day_records = other.latest_day_records;
                }
                Some(self_day) if other_day.as_str() > self_day => {
                    self.latest_day = Some(other_day);
                    self.latest_day_count = other.latest_day_count;
                    self.latest_day_records = other.latest_day_records;
                }
                Some(self_day) if other_day.as_str() == self_day => {
                    self.latest_day_count += other.latest_day_count;
                    if self.latest_day_count > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS {
                        self.latest_day_records = None;
                    } else if let (Some(dst_rows), Some(src_rows)) =
                        (&mut self.latest_day_records, other.latest_day_records)
                    {
                        dst_rows.extend(src_rows);
                    } else {
                        self.latest_day_records = None;
                    }
                }
                _ => {}
            }
        }

        self.valid_count = combined_valid;
        if self.incomplete_evidence
            || other.incomplete_evidence
            || combined_valid > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS
        {
            self.incomplete_evidence = true;
            self.execution_records.clear();
        } else {
            self.execution_records.extend(other.execution_records);
        }
    }
}


enum LedgerLineOutcome {
    Valid(LedgerParsedRow),
    BeforeSince,
    InvalidRecord,
    SyntaxError,
    Fallback,
}

fn parse_token_usage_line(trimmed: &[u8], since: &str) -> LedgerLineOutcome {
    if trimmed.len() > MAX_LEDGER_LINE_BYTES {
        return LedgerLineOutcome::Fallback;
    }
    let mut p = JsonParser::new(trimmed);
    p.skip_ws();
    if p.peek() != Some(b'{') {
        if p.skip_value(0).is_ok() {
            if p.ensure_eof().is_ok() {
                // Matches `jsonl.parseLineTolerant`, which drops non-object JSON
                // primitives/arrays before `isTokenUsageRecord` counts `dropped`.
                return LedgerLineOutcome::SyntaxError;
            }
            return LedgerLineOutcome::Fallback;
        }
        // JS `recoverObjectsFromLine` recovers balanced top-level `{...}`
        // fragments starting at any `{` on the line; fall back whenever `{`,
        // `\u` escapes, or a JSON parser depth limit appear so we never silently
        // drop a recoverable row.
        if p.hit_depth_limit
            || contains_bytes_anchored(trimmed, b"{", 0)
            || contains_bytes_anchored(trimmed, b"\\u", 0)
        {
            return LedgerLineOutcome::Fallback;
        }
        return LedgerLineOutcome::SyntaxError;
    }

    p.i += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        p.i += 1;
        if p.ensure_eof().is_ok() {
            return LedgerLineOutcome::InvalidRecord;
        }
        return LedgerLineOutcome::Fallback;
    }

    let mut seen_mask: u32 = 0;
    let mut invalid = false;
    let mut schema_version: Option<i64> = None;
    let mut has_id = false;
    let mut execution_id: Option<String> = None;
    let mut has_timestamp = false;
    let mut local_date: Option<String> = None;
    let mut has_local_month = false;
    let mut session_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut auth_type: Option<String> = None;
    let mut has_source = false;
    let mut input_tokens: Option<f64> = None;
    let mut output_tokens: Option<f64> = None;
    let mut cached_tokens: Option<f64> = None;
    let mut thoughts_tokens: Option<f64> = None;
    let mut total_tokens: Option<f64> = None;
    let mut api_duration_ms: Option<f64> = None;

    let parse_res: Result<(), ()> = (|| {
        loop {
            let key = p.parse_key()?;
            p.expect_byte(b':')?;
            p.skip_ws();
            let bit: u32 = match key.as_str() {
                "schemaVersion" => 1 << 0,
                "id" => 1 << 1,
                "executionId" => 1 << 2,
                "timestamp" => 1 << 3,
                "localDate" => 1 << 4,
                "localMonth" => 1 << 5,
                "sessionId" => 1 << 6,
                "model" => 1 << 7,
                "authType" => 1 << 8,
                "source" => 1 << 9,
                "inputTokens" => 1 << 10,
                "outputTokens" => 1 << 11,
                "cachedTokens" => 1 << 12,
                "thoughtsTokens" => 1 << 13,
                "totalTokens" => 1 << 14,
                "apiDurationMs" => 1 << 15,
                _ => 0,
            };
            if bit != 0 {
                if (seen_mask & bit) != 0 {
                    // Duplicate critical key — delegate to JS.
                    return Err(());
                }
                seen_mask |= bit;
            }
            match key.as_str() {
                "schemaVersion" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        let v = p.parse_number_f64()?;
                        if v.fract() == 0.0 && v >= 1.0 && v <= LEDGER_SCHEMA_VERSION {
                            schema_version = Some(v as i64);
                        } else if v.fract() == 0.0 && v > LEDGER_SCHEMA_VERSION {
                            // Future schema version bump — fall back to TS rather than dropping.
                            return Err(());
                        } else {
                            invalid = true;
                        }
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "id" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_id = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "executionId" => {
                    if p.peek() == Some(b'"') {
                        execution_id = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "timestamp" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_timestamp = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "localDate" => {
                    if p.peek() == Some(b'"') {
                        local_date = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "localMonth" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_local_month = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "sessionId" => {
                    if p.peek() == Some(b'"') {
                        session_id = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "model" => {
                    if p.peek() == Some(b'"') {
                        model = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "authType" => {
                    if p.peek() == Some(b'"') {
                        auth_type = Some(p.parse_string()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "source" => {
                    if p.peek() == Some(b'"') {
                        p.skip_string()?;
                        has_source = true;
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "inputTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        input_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "outputTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        output_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "cachedTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        cached_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "thoughtsTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        thoughts_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "totalTokens" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        total_tokens = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
                }
                "apiDurationMs" => {
                    if matches!(p.peek(), Some(b'-' | b'0'..=b'9')) {
                        api_duration_ms = Some(p.parse_number_f64()?);
                    } else {
                        p.skip_value(1)?;
                        invalid = true;
                    }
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
        Ok(())
    })();

    if parse_res.is_err() {
        if p.hit_depth_limit
            || std::str::from_utf8(trimmed).is_err()
            || has_trailing_after_first_object(trimmed)
            || contains_bytes_anchored(trimmed, b"\\u", 0)
            || has_duplicate_or_valid_tail(trimmed)
        {
            return LedgerLineOutcome::Fallback;
        }
        return LedgerLineOutcome::SyntaxError;
    }

    if p.ensure_eof().is_err() {
        return LedgerLineOutcome::Fallback;
    }

    if invalid || !has_id || !has_timestamp || !has_local_month || !has_source {
        return LedgerLineOutcome::InvalidRecord;
    }

    let (
        Some(_sv),
        Some(local_date),
        Some(session_id),
        Some(model),
        Some(auth_type),
        Some(input_tokens),
        Some(output_tokens),
        Some(cached_tokens),
        Some(thoughts_tokens),
        Some(total_tokens),
        Some(api_duration_ms),
    ) = (
        schema_version,
        local_date,
        session_id,
        model,
        auth_type,
        input_tokens,
        output_tokens,
        cached_tokens,
        thoughts_tokens,
        total_tokens,
        api_duration_ms,
    )
    else {
        return LedgerLineOutcome::InvalidRecord;
    };

    if std::str::from_utf8(trimmed).is_err() {
        return LedgerLineOutcome::Fallback;
    }

    if !local_date.is_ascii() {
        return LedgerLineOutcome::Fallback;
    }
    if !since.is_empty() && local_date.as_str() < since {
        return LedgerLineOutcome::BeforeSince;
    }

    #[cfg(unix)]
    let needs_sequential_resum = !(is_exact_non_neg_safe_int(input_tokens)
        && is_exact_non_neg_safe_int(output_tokens)
        && is_exact_non_neg_safe_int(cached_tokens)
        && is_exact_non_neg_safe_int(thoughts_tokens)
        && is_exact_non_neg_safe_int(total_tokens)
        && is_exact_non_neg_safe_int(api_duration_ms));

    LedgerLineOutcome::Valid(LedgerParsedRow {
        execution_id,
        local_date,
        session_id,
        model,
        auth_type,
        input_tokens,
        output_tokens,
        cached_tokens,
        thoughts_tokens,
        total_tokens,
        api_duration_ms,
        #[cfg(unix)]
        needs_sequential_resum,
    })
}


fn process_ledger_line(
    line_bytes: &[u8],
    since: &str,
    accum: &mut LedgerChunkAccum,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> bool {
    if has_unicode_line_sep(line_bytes) {
        fallback_flag.store(true, Ordering::Relaxed);
        return false;
    }
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return true;
    };
    match parse_token_usage_line(trimmed, since) {
        LedgerLineOutcome::Valid(rec) => {
            accum.add_record(rec, trimmed, shared);
            true
        }
        LedgerLineOutcome::BeforeSince | LedgerLineOutcome::SyntaxError => true,
        LedgerLineOutcome::InvalidRecord => {
            accum.dropped += 1;
            true
        }
        LedgerLineOutcome::Fallback => {
            fallback_flag.store(true, Ordering::Relaxed);
            false
        }
    }
}

#[cfg(unix)]
fn scan_ledger_chunk_unix(
    file: &File,
    start: u64,
    end: u64,
    since: &str,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> io::Result<LedgerChunkAccum> {
    let mut accum = LedgerChunkAccum::default();
    let mut buf = vec![0u8; USAGE_READ_BUF_SIZE];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut pos = start;
    let mut pending_cr = false;

    while pos < end {
        if fallback_flag.load(Ordering::Relaxed) {
            return Ok(accum);
        }
        let to_read = (end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        pos += n as u64;

        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if buf[0] == b'\n' {
                i = 1;
            }
        }
        while i < n {
            let seg_start = i;
            i = find_line_break(&buf[..n], i);
            let term = if i < n { Some(buf[i]) } else { None };
            let seg = &buf[seg_start..i];
            if line_buf.len() + seg.len() > MAX_LEDGER_LINE_BYTES {
                fallback_flag.store(true, Ordering::Relaxed);
                return Ok(accum);
            }
            if let Some(t) = term {
                let slice = if line_buf.is_empty() {
                    seg
                } else {
                    line_buf.extend_from_slice(seg);
                    line_buf.as_slice()
                };
                if !process_ledger_line(slice, since, &mut accum, shared, fallback_flag) {
                    return Ok(accum);
                }
                line_buf.clear();
                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
            } else {
                line_buf.extend_from_slice(seg);
            }
        }
    }
    if !line_buf.is_empty() && !fallback_flag.load(Ordering::Relaxed) {
        let _ = process_ledger_line(&line_buf, since, &mut accum, shared, fallback_flag);
    }
    Ok(accum)
}

fn scan_ledger_streaming(
    file: &mut File,
    since: &str,
    shared: &SharedLedgerBudgets,
    fallback_flag: &AtomicBool,
) -> io::Result<LedgerChunkAccum> {
    let mut accum = LedgerChunkAccum::default();
    let mut buf = vec![0u8; USAGE_READ_BUF_SIZE];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut pending_cr = false;

    loop {
        if fallback_flag.load(Ordering::Relaxed) {
            return Ok(accum);
        }
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if buf[0] == b'\n' {
                i = 1;
            }
        }
        while i < n {
            let seg_start = i;
            i = find_line_break(&buf[..n], i);
            let term = if i < n { Some(buf[i]) } else { None };
            let seg = &buf[seg_start..i];
            if line_buf.len() + seg.len() > MAX_LEDGER_LINE_BYTES {
                fallback_flag.store(true, Ordering::Relaxed);
                return Ok(accum);
            }
            if let Some(t) = term {
                let slice = if line_buf.is_empty() {
                    seg
                } else {
                    line_buf.extend_from_slice(seg);
                    line_buf.as_slice()
                };
                if !process_ledger_line(slice, since, &mut accum, shared, fallback_flag) {
                    return Ok(accum);
                }
                line_buf.clear();
                let mut delim_len = 1usize;
                if t == b'\r' {
                    if i + 1 < n {
                        if buf[i + 1] == b'\n' {
                            delim_len = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim_len;
            } else {
                line_buf.extend_from_slice(seg);
            }
        }
    }
    if !line_buf.is_empty() && !fallback_flag.load(Ordering::Relaxed) {
        let _ = process_ledger_line(&line_buf, since, &mut accum, shared, fallback_flag);
    }
    Ok(accum)
}

pub(crate) fn cmd_aggregate_token_ledger(
    file_path: &str,
    since: &str,
    threads: usize,
) -> io::Result<()> {
    cmd_aggregate_token_ledger_to(file_path, since, threads, io::stdout())
}

pub(crate) fn cmd_aggregate_token_ledger_to<W: Write>(
    file_path: &str,
    since: &str,
    threads: usize,
    sink: W,
) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(64 * 1024, sink);
    if !since.is_ascii() {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }

    let mut file = open_nonblock_following_symlinks(Path::new(file_path))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }
    let file_size = meta.len();
    let fallback_flag = AtomicBool::new(false);

    let accum = if file_size == 0 {
        LedgerChunkAccum::default()
    } else {
        #[cfg(unix)]
        let parallel_accum: Option<io::Result<LedgerChunkAccum>> =
            if file_size >= TOKEN_LEDGER_PARALLEL_MIN_BYTES && threads > 1 {
                let worker_count = threads.clamp(2, 16);
                let mut bounds = vec![0u64];
                let step = file_size / (worker_count as u64);
                for k in 1..worker_count {
                    let target_pos = (k as u64) * step;
                    if target_pos <= *bounds.last().unwrap() {
                        continue;
                    }
                    if let Some(next_nl) = find_next_newline_at(&file, target_pos, file_size)? {
                        if next_nl < file_size && next_nl > *bounds.last().unwrap() {
                            bounds.push(next_nl);
                        }
                    }
                }
                bounds.push(file_size);
                if bounds.len() > 2 {
                    let chunk_count = bounds.len() - 1;
                    let shared = SharedLedgerBudgets::new();
                    let mut results: Vec<Option<io::Result<LedgerChunkAccum>>> =
                        (0..chunk_count).map(|_| None).collect();
                    let results_mutex: Vec<Mutex<Option<io::Result<LedgerChunkAccum>>>> =
                        results.drain(..).map(Mutex::new).collect();
                    thread::scope(|s| {
                        for ci in 0..chunk_count {
                            let f_ref = &file;
                            let start = bounds[ci];
                            let end = bounds[ci + 1];
                            let sh_ref = &shared;
                            let fb_ref = &fallback_flag;
                            let slot = &results_mutex[ci];
                            s.spawn(move || {
                                let r = scan_ledger_chunk_unix(
                                    f_ref, start, end, since, sh_ref, fb_ref,
                                );
                                *slot.lock().unwrap() = Some(r);
                            });
                        }
                    });
                    let mut merged = LedgerChunkAccum::default();
                    let mut io_err: Option<io::Error> = None;
                    for slot in results_mutex {
                        match slot.into_inner().unwrap() {
                            Some(Ok(part)) => merged.merge_from(part),
                            Some(Err(e)) => {
                                if io_err.is_none() {
                                    io_err = Some(e);
                                }
                            }
                            None => {}
                        }
                    }
                    let bucket_left_safe_int = merged.days.values().any(|day_entry| {
                        day_entry.models.values().any(|b| {
                            !(is_exact_non_neg_safe_int(b.requests)
                                && is_exact_non_neg_safe_int(b.input_tokens)
                                && is_exact_non_neg_safe_int(b.output_tokens)
                                && is_exact_non_neg_safe_int(b.cached_tokens)
                                && is_exact_non_neg_safe_int(b.thoughts_tokens)
                                && is_exact_non_neg_safe_int(b.total_tokens)
                                && is_exact_non_neg_safe_int(b.api_duration_ms))
                        })
                    });
                    match io_err {
                        Some(e) => Some(Err(e)),
                        None if (merged.needs_sequential_resum || bucket_left_safe_int)
                            && !fallback_flag.load(Ordering::Relaxed) =>
                        {
                            // Re-sum sequentially whenever any input is negative/fractional/>2^53-1
                            // or any merged sum leaves [0, 2^53-1], guaranteeing exact left-to-right
                            // IEEE-754 parity with single-threaded JS regardless of core count.
                            file.seek(SeekFrom::Start(0))?;
                            let seq_shared = SharedLedgerBudgets::new();
                            Some(scan_ledger_streaming(
                                &mut file,
                                since,
                                &seq_shared,
                                &fallback_flag,
                            ))
                        }
                        None => Some(Ok(merged)),
                    }
                } else {
                    None
                }
            } else {
                None
            };

        #[cfg(not(unix))]
        let parallel_accum: Option<io::Result<LedgerChunkAccum>> = {
            let _ = threads;
            None
        };

        match parallel_accum {
            Some(res) => res?,
            None => {
                let seq_shared = SharedLedgerBudgets::new();
                scan_ledger_streaming(&mut file, since, &seq_shared, &fallback_flag)?
            }
        }
    };

    let has_non_finite_bucket = accum.days.values().any(|day_entry| {
        day_entry.models.values().any(|b| {
            !(b.requests.is_finite()
                && b.input_tokens.is_finite()
                && b.output_tokens.is_finite()
                && b.cached_tokens.is_finite()
                && b.thoughts_tokens.is_finite()
                && b.total_tokens.is_finite()
                && b.api_duration_ms.is_finite())
        })
    });
    if fallback_flag.load(Ordering::Relaxed) || has_non_finite_bucket {
        out.write_all(b"{\"version\":1,\"status\":\"fallback\"}\n")?;
        out.flush()?;
        return Ok(());
    }

    write!(
        out,
        "{{\"version\":1,\"status\":\"ok\",\"dropped\":{},\"validCount\":{},\"incompleteEvidence\":{},\"days\":[",
        accum.dropped, accum.valid_count, accum.incomplete_evidence
    )?;
    for (di, day) in accum.day_order.iter().enumerate() {
        let day_entry = &accum.days[day];
        if di > 0 {
            out.write_all(b",")?;
        }
        out.write_all(b"[")?;
        write_json_str(&mut out, day)?;
        out.write_all(b",[")?;
        for (mi, model) in day_entry.model_order.iter().enumerate() {
            let b = &day_entry.models[model];
            if mi > 0 {
                out.write_all(b",")?;
            }
            out.write_all(b"[")?;
            write_json_str(&mut out, model)?;
            out.write_all(b",[")?;
            write_json_f64(&mut out, b.requests)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.input_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.output_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.cached_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.thoughts_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.total_tokens)?;
            out.write_all(b",")?;
            write_json_f64(&mut out, b.api_duration_ms)?;
            out.write_all(b"],[")?;
            let mut sids: Vec<&str> = b.session_ids.iter().map(|s| s.as_str()).collect();
            sids.sort_unstable();
            for (si, sid) in sids.iter().enumerate() {
                if si > 0 {
                    out.write_all(b",")?;
                }
                write_json_str(&mut out, sid)?;
            }
            if b.has_unidentified {
                out.write_all(b"],[")?;
                let mut usids: Vec<&str> = b
                    .unidentified_session_ids
                    .iter()
                    .map(|s| s.as_str())
                    .collect();
                usids.sort_unstable();
                for (ui, sid) in usids.iter().enumerate() {
                    if ui > 0 {
                        out.write_all(b",")?;
                    }
                    write_json_str(&mut out, sid)?;
                }
                out.write_all(b"]]")?;
            } else {
                out.write_all(b"],null]")?;
            }
        }
        out.write_all(b"]]")?;
    }
    out.write_all(b"],\"executionRecords\":[")?;
    if !accum.incomplete_evidence {
        for (ri, raw_rec) in accum.execution_records.iter().enumerate() {
            if ri > 0 {
                out.write_all(b",")?;
            }
            out.write_all(raw_rec.as_bytes())?;
        }
    }
    out.write_all(b"],\"latestDay\":")?;
    match &accum.latest_day {
        Some(day) => write_json_str(&mut out, day)?,
        None => out.write_all(b"null")?,
    }
    out.write_all(b",\"latestDayRecords\":")?;
    match &accum.latest_day_records {
        Some(rows) => {
            out.write_all(b"[")?;
            for (ri, raw_rec) in rows.iter().enumerate() {
                if ri > 0 {
                    out.write_all(b",")?;
                }
                out.write_all(raw_rec.as_bytes())?;
            }
            out.write_all(b"]")?;
        }
        None => out.write_all(b"null")?,
    }
    out.write_all(b"}\n")?;
    out.flush()?;
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_chunk_accum_get_mut_preserves_order_and_merges_cleanly() {
        let shared = SharedLedgerBudgets::new();
        let make_row = |day: &str, model: &str, sid: &str, tokens: f64| LedgerParsedRow {
            execution_id: Some("ex".to_string()),
            local_date: day.to_string(),
            session_id: sid.to_string(),
            model: model.to_string(),
            auth_type: "openai".to_string(),
            input_tokens: tokens,
            output_tokens: 0.0,
            cached_tokens: 0.0,
            thoughts_tokens: 0.0,
            total_tokens: tokens,
            api_duration_ms: 1.0,
            #[cfg(unix)]
            needs_sequential_resum: false,
        };

        let mut a = LedgerChunkAccum::default();
        a.add_record(make_row("2026-12-02", "z", "s1", 10.0), b"{}", &shared);
        a.add_record(make_row("2026-12-02", "a", "s1", 5.0), b"{}", &shared);
        // Repeat hit on existing day/model/session
        a.add_record(make_row("2026-12-02", "z", "s1", 7.0), b"{}", &shared);

        assert_eq!(a.day_order, vec!["2026-12-02"]);
        assert_eq!(a.days["2026-12-02"].model_order, vec!["z", "a"]);
        assert_eq!(a.days["2026-12-02"].models["z"].input_tokens, 17.0);
        assert_eq!(a.days["2026-12-02"].models["z"].requests, 2.0);
        assert_eq!(a.days["2026-12-02"].models["z"].session_ids.len(), 1);

        #[cfg(unix)]
        {
            let mut b = LedgerChunkAccum::default();
            // Existing day with both existing model ("a") and new model ("m"), plus new earlier day
            b.add_record(make_row("2026-12-02", "m", "s2", 3.0), b"{}", &shared);
            b.add_record(make_row("2026-12-02", "a", "s2", 4.0), b"{}", &shared);
            b.add_record(make_row("2026-12-01", "k", "s3", 9.0), b"{}", &shared);

            a.merge_from(b);
            assert_eq!(a.day_order, vec!["2026-12-02", "2026-12-01"]);
            assert_eq!(a.days["2026-12-02"].model_order, vec!["z", "a", "m"]);
            assert_eq!(a.days["2026-12-02"].models["a"].input_tokens, 9.0);
            assert_eq!(a.days["2026-12-02"].models["a"].session_ids.len(), 2);
            assert_eq!(a.days["2026-12-02"].models["m"].input_tokens, 3.0);
            assert_eq!(a.days["2026-12-01"].model_order, vec!["k"]);
            assert_eq!(a.days["2026-12-01"].models["k"].input_tokens, 9.0);
        }
    }

}
