// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

//! Subcommands: `search-sessions-text` and `build-search-text`
//!
//! Content search over a compact per-session projection of the searchable
//! `user`/`assistant` text. Real transcripts are ~99.5% tool results, telemetry
//! and snapshots, so a cold search reads gigabytes to match megabytes. The
//! projection keeps only the folded searchable text plus the exact source line
//! offset/length, so an unchanged transcript is searched without reading a
//! single raw byte. TypeScript still re-reads and confirms every reported line
//! against the real transcript, so the projection is a coarse filter only.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::json::trim_js_line_bytes;
use crate::platform::{
    create_new_nofollow, file_dev_ino, file_stamp, open_regular_nofollow, read_chunk_exact_or_eof,
    FileStamp, SafeOpen,
};
use crate::search::{
    emit_search_file_result, enumerate_search_candidates, fold_search_record_text,
    line_has_complete_top_level_object, normalize_search_query, parse_search_record,
    scan_one_search_file, search_worker_count, try_fast_skip_non_searchable, FileSearchResult,
    ParseSearchErr, QueryPrefilter, SearchOutState, SearchWorkerScratch, MAX_SEARCH_LINE_BYTES,
};
#[cfg(unix)]
use crate::search::{
    probe_large_search_file, run_tail_chunk_task, tick_search_progress, LargeProbeOutcome,
    ProbeQueue, TailChunkTask,
};
use crate::sha256::Sha256;
use crate::thread_pool::parallel_workers;

const MAGIC: &[u8; 4] = b"QST1";
/// Skip marker written for transcripts that cannot be projected (e.g. folded
/// text exceeds `MAX_PROJECTION_BYTES`, owner exceeds `MAX_OWNER_BYTES`, or an
/// unprojectable line). `parse_header` rejects this magic so search ALWAYS
/// falls through to the raw scan (zero false negatives), while `build-search-text`
/// skips unchanged markers without re-reading or spending budget.
const MAGIC_SKIP: &[u8; 4] = b"QSS1";
const VERSION: u32 = 1;
const SUFFIX: &str = ".qst";
const READ_BUF: usize = 256 * 1024;
/// A projection larger than this is not cached; the raw scan stays correct.
const MAX_PROJECTION_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PROJECTION_ENTRIES: u32 = 2_000_000;
const MAX_OWNER_BYTES: u32 = 64 * 1024;
/// magic, version, dev, ino, size, mtime secs, mtime nanos, prefix sha256.
const HEADER_BYTES: usize = 4 + 4 + 8 + 8 + 8 + 8 + 8 + 32;
/// Skip marker layout: magic(4) + version(4) + dev(8) + ino(8) + size(8) +
/// mtime_secs(8) + mtime_nanos(8) + sha256(32).
const SKIP_MARKER_BODY_BYTES: usize = 4 + 4 + 8 + 8 + 8 + 8 + 8;
const SKIP_MARKER_TOTAL_BYTES: usize = SKIP_MARKER_BODY_BYTES + 32;
/// Trailer SHA-256 size appended to both projections and skip markers.
const TRAILER_BYTES: u64 = 32;
/// Per-entry serialized overhead: offset(8) + length(4) + text_len(4).
const ENTRY_OVERHEAD_BYTES: u64 = 16;

pub(crate) struct TextCacheOptions {
    pub(crate) dir: PathBuf,
    pub(crate) max_raw_files: usize,
}

struct Entry {
    offset: u64,
    length: u32,
    text: String,
}

struct Projection {
    stamp: FileStamp,
    dev: u64,
    ino: u64,
    prefix_sha256: [u8; 32],
    session_id: String,
    cwd: String,
    entries: Vec<Entry>,
}

struct Scratch {
    read_buf: Vec<u8>,
    line_buf: Vec<u8>,
    folded: String,
}

impl Scratch {
    fn new() -> Self {
        Self {
            read_buf: vec![0u8; READ_BUF],
            line_buf: Vec::with_capacity(64 * 1024),
            folded: String::with_capacity(64 * 1024),
        }
    }
}

fn cache_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{}{}", name.trim_end_matches(".jsonl"), SUFFIX))
}

// ---------- Serialization ----------

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_u64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    put_u32(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}

fn digest(body: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(body);
    h.finalize()
}

fn serialized_base_bytes(session_id_len: usize, cwd_len: usize) -> u64 {
    // HEADER_BYTES + sid_len(4) + sid + cwd_len(4) + cwd + entry_count(4) + trailer(32)
    (HEADER_BYTES as u64) + 12 + (session_id_len as u64) + (cwd_len as u64) + TRAILER_BYTES
}

fn serialize(p: &Projection) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_BYTES + 1024);
    out.extend_from_slice(MAGIC);
    put_u32(&mut out, VERSION);
    put_u64(&mut out, p.dev);
    put_u64(&mut out, p.ino);
    put_u64(&mut out, p.stamp.size);
    put_u64(&mut out, p.stamp.mtime_secs as u64);
    put_u64(&mut out, p.stamp.mtime_nanos as u64);
    out.extend_from_slice(&p.prefix_sha256);
    put_str(&mut out, &p.session_id);
    put_str(&mut out, &p.cwd);
    put_u32(&mut out, p.entries.len() as u32);
    for e in &p.entries {
        put_u64(&mut out, e.offset);
        put_u32(&mut out, e.length);
        put_str(&mut out, &e.text);
    }
    let sum = digest(&out);
    out.extend_from_slice(&sum);
    out
}

fn serialize_skip_marker(dev: u64, ino: u64, stamp: &FileStamp) -> Vec<u8> {
    let mut out = Vec::with_capacity(SKIP_MARKER_TOTAL_BYTES);
    out.extend_from_slice(MAGIC_SKIP);
    put_u32(&mut out, VERSION);
    put_u64(&mut out, dev);
    put_u64(&mut out, ino);
    put_u64(&mut out, stamp.size);
    put_u64(&mut out, stamp.mtime_secs as u64);
    put_u64(&mut out, stamp.mtime_nanos as u64);
    let sum = digest(&out);
    out.extend_from_slice(&sum);
    out
}

struct Cursor<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.i.checked_add(n)?;
        let s = self.b.get(self.i..end)?;
        self.i = end;
        Some(s)
    }

    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }
}

/// Parsed sidecar header. The entries region stays borrowed so a search that
/// hits early never allocates a String per record.
struct Header<'a> {
    dev: u64,
    ino: u64,
    stamp: FileStamp,
    prefix_sha256: [u8; 32],
    session_id: &'a str,
    cwd: &'a str,
    count: u32,
    entries_start: usize,
    body_len: usize,
}

fn parse_header(raw: &[u8]) -> Option<Header<'_>> {
    if raw.len() < HEADER_BYTES + 12 + 32 {
        return None;
    }
    let (body, trailer) = raw.split_at(raw.len() - 32);
    if digest(body) != trailer {
        return None;
    }
    let mut c = Cursor { b: body, i: 0 };
    if c.take(4)? != MAGIC || c.u32()? != VERSION {
        return None;
    }
    let dev = c.u64()?;
    let ino = c.u64()?;
    let size = c.u64()?;
    let mtime_secs = c.u64()? as i64;
    let mtime_nanos = c.u64()? as i64;
    let prefix_sha256: [u8; 32] = c.take(32)?.try_into().ok()?;
    let sid_len = c.u32()?;
    if sid_len > MAX_OWNER_BYTES {
        return None;
    }
    let session_id = std::str::from_utf8(c.take(sid_len as usize)?).ok()?;
    let cwd_len = c.u32()?;
    if cwd_len > MAX_OWNER_BYTES {
        return None;
    }
    let cwd = std::str::from_utf8(c.take(cwd_len as usize)?).ok()?;
    let count = c.u32()?;
    if count > MAX_PROJECTION_ENTRIES {
        return None;
    }
    Some(Header {
        dev,
        ino,
        stamp: FileStamp {
            size,
            mtime_secs,
            mtime_nanos,
            ctime_secs: 0,
            ctime_nanos: 0,
        },
        prefix_sha256,
        session_id,
        cwd,
        count,
        entries_start: c.i,
        body_len: body.len(),
    })
}

/// Checks whether `raw` is a valid `QSS1` skip marker matching the exact
/// transcript identity. Never accepted by `parse_header`.
fn matches_skip_marker(raw: &[u8], dev: u64, ino: u64, stamp: &FileStamp) -> bool {
    if raw.len() != SKIP_MARKER_TOTAL_BYTES {
        return false;
    }
    let (body, trailer) = raw.split_at(SKIP_MARKER_BODY_BYTES);
    if digest(body) != trailer {
        return false;
    }
    let mut c = Cursor { b: body, i: 0 };
    let (Some(magic), Some(ver), Some(d), Some(i), Some(size), Some(ms), Some(mn)) = (
        c.take(4),
        c.u32(),
        c.u64(),
        c.u64(),
        c.u64(),
        c.u64(),
        c.u64(),
    ) else {
        return false;
    };
    magic == MAGIC_SKIP
        && ver == VERSION
        && d == dev
        && i == ino
        && size == stamp.size
        && (ms as i64) == stamp.mtime_secs
        && (mn as i64) == stamp.mtime_nanos
}

fn identity_matches(h: &Header<'_>, dev: u64, ino: u64, stamp: &FileStamp) -> bool {
    h.dev == dev
        && h.ino == ino
        && h.stamp.size == stamp.size
        && h.stamp.mtime_secs == stamp.mtime_secs
        && h.stamp.mtime_nanos == stamp.mtime_nanos
}

/// One borrowed entry: exact source offset/length plus the folded text bytes.
struct BorrowedEntry<'a> {
    offset: u64,
    length: u32,
    text: &'a [u8],
}

struct EntryIter<'a> {
    c: Cursor<'a>,
    remaining: u32,
    size: u64,
}

impl<'a> EntryIter<'a> {
    fn new(raw: &'a [u8], h: &Header<'_>) -> Self {
        Self {
            c: Cursor {
                b: &raw[..h.body_len],
                i: h.entries_start,
            },
            remaining: h.count,
            size: h.stamp.size,
        }
    }
}

impl<'a> Iterator for EntryIter<'a> {
    type Item = BorrowedEntry<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.remaining == 0 {
            return None;
        }
        self.remaining -= 1;
        let offset = self.c.u64()?;
        let length = self.c.u32()?;
        let n = self.c.u32()?;
        if n > MAX_SEARCH_LINE_BYTES as u32 {
            return None;
        }
        let text = self.c.take(n as usize)?;
        if length == 0 || offset.saturating_add(length as u64) > self.size {
            return None;
        }
        Some(BorrowedEntry {
            offset,
            length,
            text,
        })
    }
}

/// First entry whose folded text contains the folded query. Byte slices are
/// validated as UTF-8 per entry, so no String is allocated for the whole file.
/// Fails closed (`Err(())`) on any framing, bounds, UTF-8, or trailing-byte
/// defect so a malformed sidecar falls through to the raw scan instead of
/// silently returning `NoMatch`.
fn find_in_entries(
    raw: &[u8],
    h: &Header<'_>,
    folded_query: &str,
) -> Result<Option<(u64, u32)>, ()> {
    let mut iter = EntryIter::new(raw, h);
    let mut seen = 0u32;
    for e in iter.by_ref() {
        seen += 1;
        let text = std::str::from_utf8(e.text).map_err(|_| ())?;
        if text.contains(folded_query) {
            return Ok(Some((e.offset, e.length)));
        }
    }
    if seen != h.count || iter.c.i != h.body_len {
        return Err(());
    }
    Ok(None)
}

fn validate_entries_framing(raw: &[u8], h: &Header<'_>) -> bool {
    let mut iter = EntryIter::new(raw, h);
    let mut seen = 0u32;
    for e in iter.by_ref() {
        seen += 1;
        if std::str::from_utf8(e.text).is_err() {
            return false;
        }
    }
    seen == h.count && iter.c.i == h.body_len
}

fn materialize_entries(raw: &[u8], h: &Header<'_>) -> Option<(Vec<Entry>, usize)> {
    let mut entries = Vec::with_capacity(h.count.min(4096) as usize);
    let mut iter = EntryIter::new(raw, h);
    for e in iter.by_ref() {
        entries.push(Entry {
            offset: e.offset,
            length: e.length,
            text: std::str::from_utf8(e.text).ok()?.to_owned(),
        });
    }
    if entries.len() != h.count as usize {
        return None;
    }
    Some((entries, iter.c.i))
}

fn load_sidecar(dir: &Path, name: &str) -> Option<Vec<u8>> {
    let (mut file, meta) = match open_regular_nofollow(&cache_path(dir, name)) {
        SafeOpen::Opened(f, m) => (f, m),
        _ => return None,
    };
    if meta.len() > MAX_PROJECTION_BYTES + 4096 {
        return None;
    }
    let mut raw = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut raw).ok()?;
    Some(raw)
}

// ---------- Atomic, symlink-safe cache writes ----------

static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);

fn write_atomic_bytes(dir: &Path, name: &str, bytes: &[u8]) -> bool {
    let final_path = cache_path(dir, name);
    let tmp_path = dir.join(format!(
        ".{}-{}-{}.tmp",
        name.trim_end_matches(".jsonl"),
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = match create_new_nofollow(&tmp_path) {
        Some(f) => f,
        None => return false,
    };
    let written = file.write_all(bytes).and_then(|()| file.sync_all()).is_ok();
    drop(file);
    if !written || fs::rename(&tmp_path, &final_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    true
}

fn write_projection(dir: &Path, name: &str, p: &Projection) -> bool {
    if p.session_id.len() > MAX_OWNER_BYTES as usize
        || p.cwd.len() > MAX_OWNER_BYTES as usize
        || p.entries.len() > MAX_PROJECTION_ENTRIES as usize
    {
        return false;
    }
    let bytes = serialize(p);
    if bytes.len() as u64 > MAX_PROJECTION_BYTES {
        return false;
    }
    write_atomic_bytes(dir, name, &bytes)
}

fn write_skip_marker(dir: &Path, name: &str, dev: u64, ino: u64, stamp: &FileStamp) -> bool {
    let bytes = serialize_skip_marker(dev, ino, stamp);
    write_atomic_bytes(dir, name, &bytes)
}

// ---------- Raw prefix hashing (append verification) ----------

/// Hashes `[0, end)` and keeps the live hasher so the appended tail can extend
/// it without a second pass over the prefix.
fn hash_prefix(file: &mut File, end: u64, buf: &mut [u8]) -> Option<Sha256> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut h = Sha256::new();
    let mut pos = 0u64;
    while pos < end {
        let want = (end - pos).min(buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut buf[..want]).ok()?;
        if n != want {
            return None;
        }
        h.update(&buf[..n]);
        pos += n as u64;
    }
    Some(h)
}

fn ends_with_line_break(file: &mut File, size: u64) -> bool {
    if size == 0 {
        return false;
    }
    let mut last = [0u8; 1];
    file.seek(SeekFrom::Start(size - 1)).is_ok()
        && read_chunk_exact_or_eof(file, &mut last)
            .map(|n| n == 1)
            .unwrap_or(false)
        && (last[0] == b'\n' || last[0] == b'\r')
}

// ---------- Extraction ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExtractErr {
    /// Deterministic structural or cap refusal (glued line, depth limit, >64 MiB
    /// line, owner > MAX_OWNER_BYTES, or projection > MAX_PROJECTION_BYTES /
    /// MAX_PROJECTION_ENTRIES). Eligible for a durable `QSS1` skip marker.
    Unprojectable,
    /// Transient I/O error or short read while the file moved concurrently. Do
    /// not write a skip marker; retry on a later build.
    Io,
}

/// Appends the folded searchable text of one physical line and reports whether
/// it matches, enforcing the projection's byte, entry, and owner caps as lines
/// arrive so an oversized transcript aborts immediately instead of spiking RAM.
#[allow(clippy::too_many_arguments)]
fn extract_line(
    line_bytes: &[u8],
    line_offset: u64,
    folded_query: &str,
    use_avx2: bool,
    first_found: &mut bool,
    first_sid: &mut Option<String>,
    first_cwd: &mut Option<String>,
    folded: &mut String,
    entries: &mut Vec<Entry>,
    projected_bytes: &mut u64,
) -> Result<bool, ExtractErr> {
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return Ok(false);
    };
    if *first_found && try_fast_skip_non_searchable(trimmed, use_avx2) {
        return Ok(false);
    }
    let rec = match parse_search_record(trimmed) {
        Ok(rec) => rec,
        Err(ParseSearchErr::DepthLimit) => return Err(ExtractErr::Unprojectable),
        Err(ParseSearchErr::Malformed) => {
            if *first_found && !line_has_complete_top_level_object(trimmed) {
                return Ok(false);
            }
            return Err(ExtractErr::Unprojectable);
        }
    };
    if !*first_found {
        let (Some(sid), Some(cwd)) = (rec.session_id.clone(), rec.cwd.clone()) else {
            return Err(ExtractErr::Unprojectable);
        };
        if sid.len() > MAX_OWNER_BYTES as usize || cwd.len() > MAX_OWNER_BYTES as usize {
            return Err(ExtractErr::Unprojectable);
        }
        let base = serialized_base_bytes(sid.len(), cwd.len());
        if base > MAX_PROJECTION_BYTES {
            return Err(ExtractErr::Unprojectable);
        }
        *projected_bytes = base;
        *first_sid = Some(sid);
        *first_cwd = Some(cwd);
        *first_found = true;
    }
    if !fold_search_record_text(&rec, folded).map_err(|()| ExtractErr::Unprojectable)? {
        return Ok(false);
    }
    if entries.len() >= MAX_PROJECTION_ENTRIES as usize {
        return Err(ExtractErr::Unprojectable);
    }
    let next_bytes = projected_bytes
        .saturating_add(ENTRY_OVERHEAD_BYTES)
        .saturating_add(folded.len() as u64);
    if next_bytes > MAX_PROJECTION_BYTES {
        return Err(ExtractErr::Unprojectable);
    }
    *projected_bytes = next_bytes;
    let matched = folded.contains(folded_query);
    entries.push(Entry {
        offset: line_offset,
        length: line_bytes.len() as u32,
        text: folded.clone(),
    });
    Ok(matched)
}

/// Sequential extraction of `[start, end)`. Line splitting, malformed-line
/// tolerance and the first-record ownership rule mirror `search.rs` so the
/// recorded offsets confirm against the real transcript. Every byte read is
/// folded into `hasher`, which yields the new prefix digest without a second
/// pass over the file.
#[allow(clippy::too_many_arguments)]
fn extract_range(
    file: &mut File,
    start: u64,
    end: u64,
    folded_query: &str,
    use_avx2: bool,
    first_found: &mut bool,
    first_sid: &mut Option<String>,
    first_cwd: &mut Option<String>,
    scratch: &mut Scratch,
    entries: &mut Vec<Entry>,
    projected_bytes: &mut u64,
    hasher: &mut Sha256,
) -> Result<Option<(u64, u32)>, ExtractErr> {
    file.seek(SeekFrom::Start(start))
        .map_err(|_| ExtractErr::Io)?;
    let mut file_pos = start;
    let mut line_start = start;
    let mut first_hit: Option<(u64, u32)> = None;
    scratch.line_buf.clear();

    loop {
        if file_pos >= end {
            break;
        }
        let want = (end - file_pos).min(scratch.read_buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut scratch.read_buf[..want])
            .map_err(|_| ExtractErr::Io)?;
        if n == 0 {
            return Err(ExtractErr::Io);
        }
        hasher.update(&scratch.read_buf[..n]);
        let mut i = 0usize;
        while i < n {
            let seg_start = i;
            while i < n && scratch.read_buf[i] != b'\n' && scratch.read_buf[i] != b'\r' {
                i += 1;
            }
            let seg = &scratch.read_buf[seg_start..i];
            if i < n {
                let term = scratch.read_buf[i];
                if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                    return Err(ExtractErr::Unprojectable);
                }
                let was_empty = scratch.line_buf.is_empty();
                let line_slice: &[u8] = if was_empty {
                    seg
                } else {
                    scratch.line_buf.extend_from_slice(seg);
                    scratch.line_buf.as_slice()
                };
                let offset = line_start;
                let len = line_slice.len() as u32;
                if extract_line(
                    line_slice,
                    offset,
                    folded_query,
                    use_avx2,
                    first_found,
                    first_sid,
                    first_cwd,
                    &mut scratch.folded,
                    entries,
                    projected_bytes,
                )? && first_hit.is_none()
                {
                    first_hit = Some((offset, len));
                }
                scratch.line_buf.clear();
                // Fast-skip LF inside the same buffer; a CRLF split across two
                // reads naturally leaves an empty slice at byte 0 of the next
                // chunk, which `trim_js_line_bytes` ignores with identical
                // byte offsets.
                let delim = if term == b'\r' && i + 1 < n && scratch.read_buf[i + 1] == b'\n' {
                    2
                } else {
                    1
                };
                i += delim;
                file_pos += (seg.len() + delim) as u64;
                line_start = file_pos;
            } else {
                if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                    return Err(ExtractErr::Unprojectable);
                }
                scratch.line_buf.extend_from_slice(seg);
                file_pos += seg.len() as u64;
            }
        }
    }

    if !scratch.line_buf.is_empty() && line_start < end {
        let offset = line_start;
        let len = scratch.line_buf.len() as u32;
        if extract_line(
            &scratch.line_buf,
            offset,
            folded_query,
            use_avx2,
            first_found,
            first_sid,
            first_cwd,
            &mut scratch.folded,
            entries,
            projected_bytes,
        )? && first_hit.is_none()
        {
            first_hit = Some((offset, len));
        }
    }
    Ok(first_hit)
}

// ---------- Per-file classification & build ----------

enum Loaded {
    /// Identity matches exactly (either a current projection or a current skip
    /// marker): nothing to read or write.
    Hit,
    /// Same inode, grown, boundary and prefix verified: reuse the entries and
    /// extend the live prefix hasher with the appended tail.
    Append(Projection, Sha256),
    Miss,
}

/// Fast sidecar-only check before any raw transcript byte is read or any build
/// byte budget is reserved. Returns `true` when the file already has a current
/// projection or skip marker for `(dev, ino, stamp)`.
fn sidecar_is_current(raw: Option<&[u8]>, dev: u64, ino: u64, stamp: &FileStamp) -> bool {
    let Some(raw) = raw else {
        return false;
    };
    if matches_skip_marker(raw, dev, ino, stamp) {
        return true;
    }
    parse_header(raw)
        .map(|h| identity_matches(&h, dev, ino, stamp) && validate_entries_framing(raw, &h))
        .unwrap_or(false)
}

fn classify(
    raw: Option<&[u8]>,
    file: &mut File,
    stamp: &FileStamp,
    dev: Option<u64>,
    ino: Option<u64>,
    scratch: &mut Scratch,
) -> Loaded {
    let Some(raw) = raw else {
        return Loaded::Miss;
    };
    let (Some(d), Some(i)) = (dev, ino) else {
        return Loaded::Miss;
    };
    if matches_skip_marker(raw, d, i, stamp) {
        return Loaded::Hit;
    }
    let Some(h) = parse_header(raw) else {
        return Loaded::Miss;
    };
    if h.dev != d || h.ino != i {
        return Loaded::Miss;
    }
    if h.stamp.size == stamp.size
        && h.stamp.mtime_secs == stamp.mtime_secs
        && h.stamp.mtime_nanos == stamp.mtime_nanos
    {
        return if validate_entries_framing(raw, &h) {
            Loaded::Hit
        } else {
            Loaded::Miss
        };
    }
    if h.stamp.size == 0 || stamp.size <= h.stamp.size {
        return Loaded::Miss;
    }
    if !ends_with_line_break(file, h.stamp.size) {
        return Loaded::Miss;
    }
    match hash_prefix(file, h.stamp.size, &mut scratch.read_buf) {
        Some(hasher) if hasher.clone().finalize() == h.prefix_sha256 => {
            let Some((entries, end)) = materialize_entries(raw, &h) else {
                return Loaded::Miss;
            };
            if end != h.body_len {
                return Loaded::Miss;
            }
            Loaded::Append(
                Projection {
                    stamp: h.stamp,
                    dev: h.dev,
                    ino: h.ino,
                    prefix_sha256: h.prefix_sha256,
                    session_id: h.session_id.to_owned(),
                    cwd: h.cwd.to_owned(),
                    entries,
                },
                hasher,
            )
        }
        _ => Loaded::Miss,
    }
}

/// Reserves a whole file's byte cost before reading it, so the build budget is
/// never overshot by a partially-read large transcript.
fn reserve_bytes(budget: &AtomicUsize, size: usize) -> bool {
    let mut current = budget.load(Ordering::Relaxed);
    loop {
        let Some(next) = current.checked_sub(size) else {
            return false;
        };
        match budget.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
}

fn finish(
    hit: Option<(u64, u32)>,
    name: String,
    session_id: String,
    cwd: String,
    file_size: u64,
    dev: Option<u64>,
    ino: Option<u64>,
) -> FileSearchResult {
    match hit {
        None => FileSearchResult::NoMatch,
        Some((line_offset, line_length)) => FileSearchResult::Match {
            name,
            session_id,
            cwd,
            line_offset,
            line_length: line_length as usize,
            file_size: file_size.max(line_offset.saturating_add(line_length as u64)),
            dev,
            ino,
        },
    }
}

enum ClassifySearchOutcome {
    /// Answered without reading any raw transcript byte (cache hit, empty file,
    /// skipped non-regular file, or open fallback). Consumes zero raw slots.
    Resolved(FileSearchResult),
    /// Sidecar missing, stale, corrupt, or a `QSS1` skip marker: needs a raw
    /// scan if a raw slot is available in mtime-desc candidate order.
    NeedsRaw,
}

/// Checks whether one candidate can be answered purely from its projection.
/// Performs no write and reads zero raw transcript bytes.
fn classify_search_file(
    chats_dir: &Path,
    name: String,
    folded_query: &str,
    cache_dir: &Path,
) -> ClassifySearchOutcome {
    let (file, meta) = match open_regular_nofollow(&chats_dir.join(&name)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => return ClassifySearchOutcome::Resolved(FileSearchResult::NoMatch),
        SafeOpen::Fallback => {
            return ClassifySearchOutcome::Resolved(FileSearchResult::Fallback { name });
        }
    };
    let stamp = file_stamp(&meta);
    if stamp.size == 0 {
        return ClassifySearchOutcome::Resolved(FileSearchResult::NoMatch);
    }
    let (dev, ino) = file_dev_ino(&meta);
    drop(file);

    if let (Some(d), Some(i)) = (dev, ino) {
        if let Some(raw) = load_sidecar(cache_dir, &name) {
            if let Some(h) = parse_header(&raw) {
                if identity_matches(&h, d, i, &stamp) {
                    if let Ok(hit) = find_in_entries(&raw, &h, folded_query) {
                        return ClassifySearchOutcome::Resolved(finish(
                            hit,
                            name,
                            h.session_id.to_owned(),
                            h.cwd.to_owned(),
                            stamp.size,
                            dev,
                            ino,
                        ));
                    }
                }
            }
        }
    }
    ClassifySearchOutcome::NeedsRaw
}

enum BuildOutcome {
    Built { read: u64, extracted: u64 },
    Oversize,
    Skipped,
}

/// Builds or extends one projection.
///
/// The file is opened once with `open_regular_nofollow` and checked for an
/// already-current projection (or `QSS1` skip marker) *before* reserving any
/// byte budget, so already-warmed newest sessions consume zero budget and later
/// invocations continue where the previous budget stopped. Budget is reserved
/// from the opened descriptor's `fstat` size (whole-file, covering prefix
/// re-hash plus tail on append) before reading any transcript byte.
#[allow(clippy::too_many_arguments)]
fn build_one_file(
    chats_dir: &Path,
    name: &str,
    cache_dir: &Path,
    max_bytes: u64,
    budget: &AtomicUsize,
    use_avx2: bool,
    scratch: &mut Scratch,
) -> BuildOutcome {
    let (mut file, meta) = match open_regular_nofollow(&chats_dir.join(name)) {
        SafeOpen::Opened(f, m) => (f, m),
        _ => return BuildOutcome::Skipped,
    };
    let stamp = file_stamp(&meta);
    if stamp.size == 0 {
        return BuildOutcome::Skipped;
    }
    let (dev, ino) = file_dev_ino(&meta);
    let (Some(d), Some(i)) = (dev, ino) else {
        return BuildOutcome::Skipped;
    };

    let sidecar = load_sidecar(cache_dir, name);
    if sidecar_is_current(sidecar.as_deref(), d, i, &stamp) {
        return BuildOutcome::Skipped;
    }

    // A single transcript larger than the entire invocation budget can never
    // fit in any later invocation with the same budget; report it explicitly
    // rather than silently dropping it as a remaining-budget miss.
    if stamp.size > max_bytes {
        return BuildOutcome::Oversize;
    }
    let Ok(reserve_len) = usize::try_from(stamp.size) else {
        return BuildOutcome::Oversize;
    };
    if !reserve_bytes(budget, reserve_len) {
        return BuildOutcome::Skipped;
    }

    let (mut entries, mut first_sid, mut first_cwd, start, mut projected_bytes, mut hasher) =
        match classify(sidecar.as_deref(), &mut file, &stamp, dev, ino, scratch) {
            Loaded::Hit => return BuildOutcome::Skipped,
            Loaded::Append(p, h) => {
                let start = p.stamp.size;
                let existing_bytes: u64 = serialized_base_bytes(p.session_id.len(), p.cwd.len())
                    .saturating_add(
                        p.entries
                            .iter()
                            .map(|e| ENTRY_OVERHEAD_BYTES + e.text.len() as u64)
                            .sum::<u64>(),
                    );
                (
                    p.entries,
                    Some(p.session_id),
                    Some(p.cwd),
                    start,
                    existing_bytes,
                    h,
                )
            }
            Loaded::Miss => (Vec::new(), None, None, 0, 0, Sha256::new()),
        };

    let mut first_found = first_sid.is_some();
    // An empty query only builds; no hit is sought.
    match extract_range(
        &mut file,
        start,
        stamp.size,
        "",
        use_avx2,
        &mut first_found,
        &mut first_sid,
        &mut first_cwd,
        scratch,
        &mut entries,
        &mut projected_bytes,
        &mut hasher,
    ) {
        Ok(_) => {}
        Err(ExtractErr::Unprojectable) => {
            // Persist a skip marker so subsequent builds do not re-read this
            // unchanged transcript. `parse_header` refuses `QSS1`, so searches
            // keep answering this file via the authoritative raw matcher.
            let _ = write_skip_marker(cache_dir, name, d, i, &stamp);
            return BuildOutcome::Skipped;
        }
        Err(ExtractErr::Io) => return BuildOutcome::Skipped,
    }
    if !first_found {
        let _ = write_skip_marker(cache_dir, name, d, i, &stamp);
        return BuildOutcome::Skipped;
    }

    let p = Projection {
        stamp,
        dev: d,
        ino: i,
        prefix_sha256: hasher.finalize(),
        session_id: first_sid.unwrap_or_default(),
        cwd: first_cwd.unwrap_or_default(),
        entries,
    };
    // Caps (MAX_PROJECTION_BYTES / MAX_PROJECTION_ENTRIES / MAX_OWNER_BYTES)
    // were already enforced in `extract_line`; a write failure here is a
    // transient disk/temp error, so do NOT write a `QSS1` skip marker.
    if !write_projection(cache_dir, name, &p) {
        return BuildOutcome::Skipped;
    }
    BuildOutcome::Built {
        read: stamp.size,
        extracted: stamp.size - start,
    }
}

// ---------- Subcommands ----------

/// Emits an empty result stream.
fn write_empty_stream<W: Write>(sink: W) -> io::Result<()> {
    let mut out = BufWriter::new(sink);
    out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
    out.flush()
}

/// Core parallel search engine over `candidates`, shared between the CLI
/// subcommand and unit tests.
///
/// Raw-scan slots are assigned strictly in mtime-desc candidate order through
/// `classify_watermark` so scheduling never decides which uncached sessions get
/// scanned. Cache hits consume zero raw slots, each worker reuses one
/// `SearchWorkerScratch`, and on Unix uncached files at or above
/// `SEARCH_PARALLEL_FILE_MIN_BYTES` fan out across the worker pool via
/// `probe_large_search_file` / `run_tail_chunk_task` just like `search-sessions`.
fn run_search_sessions_text_inner(
    chats_dir: &Path,
    candidates: &[(String, f64, u64)],
    folded_query: &str,
    threads: usize,
    cache: &TextCacheOptions,
    emit: &(dyn Fn(usize, FileSearchResult) + Sync),
    tick: &(dyn Fn() + Sync),
    stop: &AtomicBool,
    local_stop: Option<&AtomicBool>,
) {
    // The callback is only useful inside the unix chunk loop, so explicitly
    // mark the parameter consumed rather than dropping it on other targets.
    let _ = tick;
    let is_stopped = || {
        stop.load(Ordering::Relaxed)
            || local_stop.is_some_and(|s| s.load(Ordering::Relaxed))
    };
    let total = candidates.len();
    if total == 0 {
        return;
    }

    let prefilter = QueryPrefilter::from_folded_query(folded_query);
    let max_raw_files = cache.max_raw_files.max(1);

    #[cfg(unix)]
    let worker_count = search_worker_count(threads, total, candidates.iter().map(|(_, _, sz)| *sz));
    #[cfg(not(unix))]
    let worker_count = search_worker_count(threads, total, std::iter::empty());

    struct TextSearchQueue {
        next_classify: usize,
        active_classify: usize,
        classify_watermark: usize,
        classified: BTreeMap<usize, ClassifySearchOutcome>,
        raw_slots_used: usize,
        raw_ready: BTreeSet<usize>,
        #[cfg(unix)]
        probes: ProbeQueue,
    }

    impl TextSearchQueue {
        /// Advances `classify_watermark` across the contiguous classified
        /// prefix, assigning raw slots in exact candidate order and collecting
        /// any immediately resolved results (cache hits or budget-skipped
        /// misses) for emission outside the queue lock.
        fn drain_watermark(&mut self, max_raw_files: usize) -> Vec<(usize, FileSearchResult)> {
            let mut ready_emit = Vec::new();
            while let Some(outcome) = self.classified.remove(&self.classify_watermark) {
                let idx = self.classify_watermark;
                self.classify_watermark += 1;
                match outcome {
                    ClassifySearchOutcome::Resolved(res) => ready_emit.push((idx, res)),
                    ClassifySearchOutcome::NeedsRaw => {
                        if self.raw_slots_used < max_raw_files {
                            self.raw_slots_used += 1;
                            self.raw_ready.insert(idx);
                        } else {
                            ready_emit.push((idx, FileSearchResult::NoMatch));
                        }
                    }
                }
            }
            ready_emit
        }

        fn is_drained(&self, total: usize) -> bool {
            #[cfg(unix)]
            let probes_idle =
                !self.probes.has_active_probes() && self.probes.continuations_is_empty();
            #[cfg(not(unix))]
            let probes_idle = true;
            self.next_classify >= total
                && self.active_classify == 0
                && self.raw_ready.is_empty()
                && probes_idle
        }
    }

    enum Task {
        #[cfg(unix)]
        TailChunk(TailChunkTask),
        #[cfg(unix)]
        LargeProbe(usize),
        WholeRaw(usize),
        Classify(usize),
    }

    let queue_mu = Mutex::new(TextSearchQueue {
        next_classify: 0,
        active_classify: 0,
        classify_watermark: 0,
        classified: BTreeMap::new(),
        raw_slots_used: 0,
        raw_ready: BTreeSet::new(),
        #[cfg(unix)]
        probes: ProbeQueue::default(),
    });
    let queue_cv = Condvar::new();

    parallel_workers(worker_count, || {
        let dir_ref = chats_dir;
        let candidates_ref = candidates;
        let query_ref = folded_query;
        let prefilter_ref = &prefilter;
        let cache_dir_ref = cache.dir.as_path();
        let queue_mu_ref = &queue_mu;
        let queue_cv_ref = &queue_cv;
        let stop_ref = stop;
        let mut scratch = SearchWorkerScratch::new();
        loop {
            let task = {
                let mut q = queue_mu_ref.lock().unwrap();
                loop {
                    if is_stopped() {
                        break None;
                    }
                    #[cfg(unix)]
                    if let Some(tc) = q.probes.pop_continuation() {
                        break Some(Task::TailChunk(tc));
                    }
                    if let Some(&file_idx) = q.raw_ready.iter().next() {
                        q.raw_ready.remove(&file_idx);
                        #[cfg(unix)]
                        if q.probes.claim_probe(threads, candidates_ref[file_idx].2) {
                            break Some(Task::LargeProbe(file_idx));
                        }
                        break Some(Task::WholeRaw(file_idx));
                    }
                    if q.next_classify < total {
                        let idx = q.next_classify;
                        q.next_classify += 1;
                        q.active_classify += 1;
                        break Some(Task::Classify(idx));
                    }
                    if q.is_drained(total) {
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
                Task::Classify(file_idx) => {
                    let name = candidates_ref[file_idx].0.clone();
                    let outcome = if is_stopped() {
                        ClassifySearchOutcome::Resolved(FileSearchResult::NoMatch)
                    } else {
                        classify_search_file(dir_ref, name, query_ref, cache_dir_ref)
                    };
                    let ready_emit = {
                        let mut q = queue_mu_ref.lock().unwrap();
                        q.active_classify -= 1;
                        q.classified.insert(file_idx, outcome);
                        let emit_list = q.drain_watermark(max_raw_files);
                        if !q.raw_ready.is_empty() || q.is_drained(total) {
                            queue_cv_ref.notify_all();
                        }
                        emit_list
                    };
                    for (idx, res) in ready_emit {
                        emit(idx, res);
                    }
                }
                Task::WholeRaw(file_idx) => {
                    let name = candidates_ref[file_idx].0.clone();
                    let res = scan_one_search_file(
                        dir_ref,
                        name,
                        query_ref,
                        prefilter_ref,
                        stop_ref,
                        &mut scratch,
                    );
                    emit(file_idx, res);
                }
                #[cfg(unix)]
                Task::LargeProbe(file_idx) => {
                    let name = candidates_ref[file_idx].0.clone();
                    let outcome = probe_large_search_file(
                        dir_ref,
                        file_idx,
                        name,
                        query_ref,
                        prefilter_ref,
                        stop_ref,
                        &mut scratch,
                    );
                    let immediate_res = match outcome {
                        LargeProbeOutcome::Immediate(res) => {
                            let mut q = queue_mu_ref.lock().unwrap();
                            q.probes.finish_probe();
                            if q.is_drained(total) {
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
                        emit(file_idx, res);
                    }
                }
                #[cfg(unix)]
                Task::TailChunk(tc) => {
                    if let Some((file_idx, res)) = run_tail_chunk_task(
                        tc,
                        query_ref,
                        prefilter_ref,
                        stop_ref,
                        &mut scratch,
                    ) {
                        emit(file_idx, res);
                    } else {
                        // Mirror search.rs: a multi-GB transcript
                        // consuming tail chunks while every other
                        // candidate completed still has to heartbeat.
                        tick();
                    }
                }
            }

            if is_stopped() {
                let _q = queue_mu_ref.lock().unwrap();
                queue_cv_ref.notify_all();
                break;
            }
        }
    });
}

pub(crate) fn cmd_search_sessions_text_with_io<W: Write + Send>(
    dir: &str,
    threads: usize,
    max_files: usize,
    query_stdin: bool,
    cache: TextCacheOptions,
    raw_query: &str,
    sink: W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    if !query_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "search-sessions-text requires --query-stdin",
        ));
    }
    let folded_query = normalize_search_query(raw_query);

    let chats_dir = PathBuf::from(dir);
    let Some(candidates) = enumerate_search_candidates(&chats_dir, max_files)? else {
        return write_empty_stream(sink);
    };
    if folded_query.is_empty() {
        return write_empty_stream(sink);
    }

    let out_state = Mutex::new(SearchOutState {
        out: BufWriter::with_capacity(64 * 1024, sink),
        next_emit: 0,
        pending: BTreeMap::new(),
        scanned: 0,
        total: candidates.len(),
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

    let local_stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);

    run_search_sessions_text_inner(
        &chats_dir,
        &candidates,
        &folded_query,
        threads,
        &cache,
        &|idx, res| {
            if !cancel.load(Ordering::Relaxed) {
                emit_search_file_result(&out_state, &local_stop, &write_error, idx, res);
            }
        },
        &|| {
            #[cfg(unix)]
            if !cancel.load(Ordering::Relaxed) {
                tick_search_progress(&out_state, &local_stop, &write_error);
            }
        },
        cancel,
        Some(&local_stop),
    );

    if let Some(e) = write_error.lock().unwrap().take() {
        return Err(e);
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
        if e.kind() != io::ErrorKind::BrokenPipe {
            return Err(e);
        }
    }
    Ok(())
}

pub(crate) fn cmd_search_sessions_text(
    dir: &str,
    threads: usize,
    max_files: usize,
    query_stdin: bool,
    cache: TextCacheOptions,
) -> io::Result<()> {
    if !query_stdin {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "search-sessions-text requires --query-stdin",
        ));
    }
    let mut raw_query = String::new();
    io::stdin().read_to_string(&mut raw_query)?;
    let cancel = AtomicBool::new(false);
    cmd_search_sessions_text_with_io(
        dir,
        threads,
        max_files,
        query_stdin,
        cache,
        &raw_query,
        io::stdout(),
        &cancel,
    )
}

#[derive(Debug, PartialEq, Eq)]
struct BuildSummary {
    built: usize,
    bytes: usize,
    extracted: usize,
    oversize: usize,
}

fn run_build_search_text(
    chats_dir: &Path,
    candidates: &[(String, f64, u64)],
    threads: usize,
    max_bytes: u64,
    cache_dir: &Path,
) -> BuildSummary {
    let total = candidates.len();
    if total == 0 {
        return BuildSummary {
            built: 0,
            bytes: 0,
            extracted: 0,
            oversize: 0,
        };
    }

    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2 = false;

    let budget = AtomicUsize::new(max_bytes.min(usize::MAX as u64) as usize);
    let built = AtomicUsize::new(0);
    let consumed = AtomicUsize::new(0);
    let extracted = AtomicUsize::new(0);
    let oversize = AtomicUsize::new(0);
    let next_file = AtomicUsize::new(0);
    let worker_count = threads.max(1).min(total.max(1));

    parallel_workers(worker_count, || {
        let mut scratch = Scratch::new();
        loop {
            let idx = next_file.fetch_add(1, Ordering::Relaxed);
            if idx >= total {
                break;
            }
            match build_one_file(
                chats_dir,
                &candidates[idx].0,
                cache_dir,
                max_bytes,
                &budget,
                use_avx2,
                &mut scratch,
            ) {
                BuildOutcome::Built {
                    read,
                    extracted: ext,
                } => {
                    built.fetch_add(1, Ordering::Relaxed);
                    consumed.fetch_add(read as usize, Ordering::Relaxed);
                    extracted.fetch_add(ext as usize, Ordering::Relaxed);
                }
                BuildOutcome::Oversize => {
                    oversize.fetch_add(1, Ordering::Relaxed);
                }
                BuildOutcome::Skipped => {}
            }
        }
    });

    BuildSummary {
        built: built.load(Ordering::Relaxed),
        bytes: consumed.load(Ordering::Relaxed),
        extracted: extracted.load(Ordering::Relaxed),
        oversize: oversize.load(Ordering::Relaxed),
    }
}

/// Builds projections off the request path. Bounded by `max_files` candidates
/// and `max_bytes` of raw transcript read across uncached/updated files; already
/// current projections (and current `QSS1` skip markers) consume zero budget so
/// later invocations continue where the previous budget stopped. A single
/// transcript larger than `max_bytes` cannot fit in any invocation with that
/// budget and is counted in `oversize`.
pub(crate) fn cmd_build_search_text(
    dir: &str,
    threads: usize,
    max_files: usize,
    max_bytes: u64,
    cache_dir: PathBuf,
) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let Some(candidates) = enumerate_search_candidates(&chats_dir, max_files)? else {
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        out.write_all(
            b"{\"version\":1,\"type\":\"done\",\"built\":0,\"bytes\":0,\"extracted\":0,\"oversize\":0}\n",
        )?;
        return out.flush();
    };
    let summary = run_build_search_text(&chats_dir, &candidates, threads, max_bytes, &cache_dir);
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    writeln!(
        out,
        "{{\"version\":1,\"type\":\"done\",\"built\":{},\"bytes\":{},\"extracted\":{},\"oversize\":{}}}",
        summary.built, summary.bytes, summary.extracted, summary.oversize
    )?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn run_search_sessions_text(
        chats_dir: &Path,
        candidates: &[(String, f64, u64)],
        folded_query: &str,
        threads: usize,
        cache: &TextCacheOptions,
        emit: &(dyn Fn(usize, FileSearchResult) + Sync),
        tick: &(dyn Fn() + Sync),
        stop: &AtomicBool,
    ) {
        run_search_sessions_text_inner(
            chats_dir,
            candidates,
            folded_query,
            threads,
            cache,
            emit,
            tick,
            stop,
            None,
        );
    }

    /// Full owned decode, used only to assert the round trip and the rejection
    /// arms; production searches the borrowed entries instead.
    fn deserialize(raw: &[u8]) -> Option<Projection> {
        let h = parse_header(raw)?;
        let (entries, end) = materialize_entries(raw, &h)?;
        if end != h.body_len {
            return None;
        }
        Some(Projection {
            stamp: h.stamp,
            dev: h.dev,
            ino: h.ino,
            prefix_sha256: h.prefix_sha256,
            session_id: h.session_id.to_owned(),
            cwd: h.cwd.to_owned(),
            entries,
        })
    }

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qst-{}-{}-{}",
            tag,
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn sid(n: usize) -> String {
        format!("{n:08x}-1111-4111-8111-111111111111")
    }

    fn sample_projection() -> Projection {
        Projection {
            stamp: FileStamp {
                size: 4096,
                mtime_secs: 1_700_000_000,
                mtime_nanos: 123_456_789,
                ctime_secs: 0,
                ctime_nanos: 0,
            },
            dev: 42,
            ino: 99,
            prefix_sha256: [7u8; 32],
            session_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            cwd: "/proj".to_owned(),
            entries: vec![
                Entry {
                    offset: 0,
                    length: 120,
                    text: "hello world".to_owned(),
                },
                Entry {
                    offset: 121,
                    length: 200,
                    text: "中文 σς".to_owned(),
                },
            ],
        }
    }

    fn extract(
        bytes: &[u8],
        query: &str,
    ) -> (
        Vec<Entry>,
        Option<String>,
        Option<String>,
        Option<(u64, u32)>,
    ) {
        let dir = temp_dir("extract");
        let path = dir.join("t.jsonl");
        fs::write(&path, bytes).unwrap();
        let mut file = File::open(&path).unwrap();
        let mut scratch = Scratch::new();
        let mut entries = Vec::new();
        let mut first_found = false;
        let mut sid = None;
        let mut cwd = None;
        let mut projected_bytes = 0u64;
        let mut hasher = Sha256::new();
        let hit = extract_range(
            &mut file,
            0,
            bytes.len() as u64,
            query,
            false,
            &mut first_found,
            &mut sid,
            &mut cwd,
            &mut scratch,
            &mut entries,
            &mut projected_bytes,
            &mut hasher,
        )
        .expect("extraction succeeds");
        assert_eq!(hasher.finalize(), digest(bytes));
        let _ = fs::remove_dir_all(&dir);
        (entries, sid, cwd, hit)
    }

    fn record(sid: &str, kind: &str, text: &str) -> String {
        format!(
            "{{\"sessionId\":\"{}\",\"cwd\":\"/proj\",\"type\":\"{}\",\"message\":{{\"role\":\"{}\",\"parts\":[{{\"text\":{}}}]}}}}",
            sid,
            kind,
            kind,
            serde_json_string(text)
        )
    }

    fn serde_json_string(s: &str) -> String {
        let mut out = String::from("\"");
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            }
        }
        out.push('"');
        out
    }

    #[test]
    fn projection_round_trips_and_rejects_any_corruption() {
        let p = sample_projection();
        let bytes = serialize(&p);
        let back = deserialize(&bytes).expect("round trip");
        assert_eq!(back.dev, p.dev);
        assert_eq!(back.ino, p.ino);
        assert_eq!(back.stamp.size, p.stamp.size);
        assert_eq!(back.stamp.mtime_secs, p.stamp.mtime_secs);
        assert_eq!(back.stamp.mtime_nanos, p.stamp.mtime_nanos);
        assert_eq!(back.prefix_sha256, p.prefix_sha256);
        assert_eq!(back.session_id, p.session_id);
        assert_eq!(back.cwd, p.cwd);
        assert_eq!(back.entries.len(), 2);
        assert_eq!(back.entries[1].text, "中文 σς");
        assert_eq!(back.entries[1].offset, 121);

        // Every single-byte flip anywhere in the file must be rejected: the
        // trailer digest covers the header, the offsets and the text alike.
        for i in 0..bytes.len() {
            let mut bad = bytes.clone();
            bad[i] ^= 0x01;
            assert!(deserialize(&bad).is_none(), "byte {i} flip accepted");
        }
        for cut in 0..bytes.len() {
            assert!(deserialize(&bytes[..cut]).is_none(), "cut {cut} accepted");
        }
        let mut extra = bytes.clone();
        extra.push(0);
        assert!(deserialize(&extra).is_none());
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn deserialize_rejects_entries_that_escape_the_snapshot() {
        let mut p = sample_projection();
        p.entries[0].offset = 4090;
        p.entries[0].length = 100;
        assert!(deserialize(&serialize(&p)).is_none());
        let mut zero = sample_projection();
        zero.entries[0].length = 0;
        assert!(deserialize(&serialize(&zero)).is_none());

        // Even with a valid SHA-256 trailer, `find_in_entries` and
        // `sidecar_is_current` must fail closed (Err / false) on bad framing
        // or trailing bytes so search falls back to raw scan instead of NoMatch.
        let bad_bytes = serialize(&zero);
        let h = parse_header(&bad_bytes).expect("header parses");
        assert!(find_in_entries(&bad_bytes, &h, "absent").is_err());
        assert!(!sidecar_is_current(
            Some(&bad_bytes),
            zero.dev,
            zero.ino,
            &zero.stamp
        ));

        let good = sample_projection();
        let mut with_trailing = serialize(&good);
        let body_end = with_trailing.len() - 32;
        with_trailing.truncate(body_end);
        with_trailing.push(0xAA);
        let re_signed_digest = digest(&with_trailing);
        with_trailing.extend_from_slice(&re_signed_digest);
        let h2 = parse_header(&with_trailing).expect("header parses");
        assert!(find_in_entries(&with_trailing, &h2, "absent").is_err());
        assert!(!sidecar_is_current(
            Some(&with_trailing),
            good.dev,
            good.ino,
            &good.stamp
        ));

        // End-to-end healing: a valid-SHA-256 sidecar with trailing garbage
        // bytes must be rebuilt (healed) by `run_build_search_text`, not
        // skipped as `Loaded::Hit`.
        let dir = temp_dir("heal-framing");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();
        let id = sid(88);
        let name = format!("{id}.jsonl");
        let body = format!("{}\n", record(&id, "user", "healed framing needle"));
        fs::write(chats.join(&name), &body).unwrap();
        let candidates = enumerate_search_candidates(&chats, 10).unwrap().unwrap();
        assert_eq!(
            run_build_search_text(&chats, &candidates, 1, 1024 * 1024, &cache).built,
            1
        );
        let sidecar_path = cache_path(&cache, &name);
        let mut corrupt = fs::read(&sidecar_path).unwrap();
        let trim_end = corrupt.len() - 32;
        corrupt.truncate(trim_end);
        corrupt.push(0xAA);
        let sum = digest(&corrupt);
        corrupt.extend_from_slice(&sum);
        fs::write(&sidecar_path, &corrupt).unwrap();
        assert_eq!(
            run_build_search_text(&chats, &candidates, 1, 1024 * 1024, &cache).built,
            1
        );
        let healed = fs::read(&sidecar_path).unwrap();
        let hh = parse_header(&healed).expect("healed header parses");
        assert!(validate_entries_framing(&healed, &hh));
        assert_eq!(
            run_build_search_text(&chats, &candidates, 1, 1024 * 1024, &cache).built,
            0
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_records_exact_offsets_for_lf_crlf_cr_and_unterminated_tail() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let a = record(sid, "user", "alpha needle");
        let b = record(sid, "assistant", "beta");
        let c = record(sid, "user", "gamma needle");
        for (sep, tail) in [("\n", "\n"), ("\r\n", "\r\n"), ("\r", "\r"), ("\n", "")] {
            let body = format!("{a}{sep}{b}{sep}{c}{tail}");
            let bytes = body.as_bytes();
            let (entries, esid, ecwd, hit) = extract(bytes, "needle");
            assert_eq!(esid.as_deref(), Some(sid));
            assert_eq!(ecwd.as_deref(), Some("/proj"));
            assert_eq!(entries.len(), 3, "sep={sep:?}");
            let mut pos = 0usize;
            for (i, line) in [a.as_str(), b.as_str(), c.as_str()].iter().enumerate() {
                assert_eq!(entries[i].offset, pos as u64, "sep={sep:?} line={i}");
                assert_eq!(entries[i].length, line.len() as u32, "sep={sep:?} line={i}");
                assert_eq!(&bytes[pos..pos + line.len()], line.as_bytes());
                pos += line.len() + sep.len();
            }
            assert_eq!(hit, Some((0, a.len() as u32)), "sep={sep:?}");
            assert_eq!(entries[0].text, "alpha needle");
            assert_eq!(entries[2].text, "gamma needle");
        }
    }

    #[test]
    fn extract_handles_records_spanning_read_buffers_and_crlf_on_boundary() {
        let sid = "11111111-1111-4111-8111-111111111111";
        // Part 1: position the first line so its `\r` lands at READ_BUF - 1
        // and its `\n` lands at byte 0 of the next read (`pending_cr` arm).
        let template = record(sid, "user", "pad ");
        let pad_len = (READ_BUF - 1) - template.len();
        let line1 = record(sid, "user", &format!("pad {}", "a".repeat(pad_len)));
        assert_eq!(line1.len(), READ_BUF - 1);

        // Part 2: a record spanning more than two full READ_BUF chunks (>520 KiB)
        // exercises `line_buf` multi-chunk accumulation.
        let big_payload = format!("start {} end", "b".repeat(READ_BUF * 2 + 1234));
        let line2 = record(sid, "assistant", &big_payload);
        assert!(line2.len() > READ_BUF * 2);

        let line3 = record(sid, "user", "after big needle");
        let body = format!("{line1}\r\n{line2}\n{line3}\n");
        let bytes = body.as_bytes();
        assert_eq!(bytes[READ_BUF - 1], b'\r');
        assert_eq!(bytes[READ_BUF], b'\n');

        let (entries, _, _, hit) = extract(bytes, "after big needle");
        assert_eq!(entries.len(), 3);

        let off1 = 0usize;
        let off2 = line1.len() + 2; // exact READ_BUF + 1
        assert_eq!(off2, READ_BUF + 1);
        let off3 = off2 + line2.len() + 1;

        assert_eq!(entries[0].offset, off1 as u64);
        assert_eq!(entries[0].length, line1.len() as u32);
        assert_eq!(&bytes[off1..off1 + line1.len()], line1.as_bytes());

        assert_eq!(entries[1].offset, off2 as u64);
        assert_eq!(entries[1].length, line2.len() as u32);
        assert_eq!(&bytes[off2..off2 + line2.len()], line2.as_bytes());
        assert!(entries[1].text.starts_with("start b"));
        assert!(entries[1].text.ends_with("b end"));

        assert_eq!(entries[2].offset, off3 as u64);
        assert_eq!(entries[2].length, line3.len() as u32);
        assert_eq!(&bytes[off3..off3 + line3.len()], line3.as_bytes());
        assert_eq!(entries[2].text, "after big needle");
        assert_eq!(hit, Some((off3 as u64, line3.len() as u32)));
    }

    #[test]
    fn extract_keeps_the_first_hit_but_still_projects_the_whole_file() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let a = record(sid, "user", "needle first");
        let b = record(sid, "assistant", "needle second");
        let body = format!("{a}\n{b}\n");
        let (entries, _, _, hit) = extract(body.as_bytes(), "needle");
        assert_eq!(entries.len(), 2);
        assert_eq!(hit, Some((0, a.len() as u32)));
    }

    #[test]
    fn extract_skips_non_searchable_and_subtype_records() {
        let sid = "11111111-1111-4111-8111-111111111111";
        let noise = format!(
            "{{\"sessionId\":\"{sid}\",\"cwd\":\"/proj\",\"type\":\"tool_result\",\"message\":{{\"parts\":[{{\"text\":\"needle noise\"}}]}}}}"
        );
        let sub = format!(
            "{{\"sessionId\":\"{sid}\",\"cwd\":\"/proj\",\"type\":\"user\",\"subtype\":\"slash_command\",\"message\":{{\"parts\":[{{\"text\":\"needle sub\"}}]}}}}"
        );
        let real = record(sid, "assistant", "needle real");
        let body = format!("{noise}\n{sub}\n{real}\n");
        let (entries, _, _, hit) = extract(body.as_bytes(), "needle");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].text, "needle real");
        assert_eq!(
            hit,
            Some(((noise.len() + 1 + sub.len() + 1) as u64, real.len() as u32))
        );
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn classify_distinguishes_hit_append_truncate_boundary_and_inode_swap() {
        let dir = temp_dir("classify");
        let path = dir.join("t.jsonl");
        let sid = "11111111-1111-4111-8111-111111111111";
        let head = format!("{}\n", record(sid, "user", "head needle"));
        fs::write(&path, &head).unwrap();
        let mut file = File::open(&path).unwrap();
        let meta = file.metadata().unwrap();
        let stamp = file_stamp(&meta);
        let (dev, ino) = file_dev_ino(&meta);
        let mut scratch = Scratch::new();
        let base = Projection {
            stamp,
            dev: dev.unwrap(),
            ino: ino.unwrap(),
            prefix_sha256: digest(head.as_bytes()),
            session_id: sid.to_owned(),
            cwd: "/proj".to_owned(),
            entries: vec![Entry {
                offset: 0,
                length: head.len() as u32 - 1,
                text: "head needle".to_owned(),
            }],
        };
        let base_bytes = serialize(&base);
        let cached = Some(base_bytes.as_slice());

        assert!(matches!(
            classify(cached, &mut file, &stamp, dev, ino, &mut scratch),
            Loaded::Hit
        ));

        // Append: same inode, grown, boundary is a line break, prefix intact.
        let tail = format!("{}\n", record(sid, "assistant", "tail needle"));
        let mut grown = head.clone();
        grown.push_str(&tail);
        fs::write(&path, &grown).unwrap();
        let meta = file.metadata().unwrap();
        let grown_stamp = file_stamp(&meta);
        match classify(cached, &mut file, &grown_stamp, dev, ino, &mut scratch) {
            Loaded::Append(p, h) => {
                assert_eq!(p.stamp.size, stamp.size);
                assert_eq!(h.clone().finalize(), digest(head.as_bytes()));
            }
            other => panic!("expected append, got {}", kind_name(&other)),
        }

        // Mid-line boundary guard: cached snapshot did not end on `\n`/`\r`,
        // so growth must rebuild even when the prefix bytes match exactly.
        let no_nl = record(sid, "user", "unterminated");
        fs::write(&path, &no_nl).unwrap();
        let no_nl_meta = file.metadata().unwrap();
        let no_nl_stamp = file_stamp(&no_nl_meta);
        let (ndev, nino) = file_dev_ino(&no_nl_meta);
        let no_nl_proj = Projection {
            stamp: no_nl_stamp,
            dev: ndev.unwrap(),
            ino: nino.unwrap(),
            prefix_sha256: digest(no_nl.as_bytes()),
            session_id: sid.to_owned(),
            cwd: "/proj".to_owned(),
            entries: vec![Entry {
                offset: 0,
                length: no_nl.len() as u32,
                text: "unterminated".to_owned(),
            }],
        };
        let no_nl_bytes = serialize(&no_nl_proj);
        fs::write(&path, format!("{no_nl}\n{tail}")).unwrap();
        let grown_no_nl = file_stamp(&file.metadata().unwrap());
        assert!(matches!(
            classify(
                Some(no_nl_bytes.as_slice()),
                &mut file,
                &grown_no_nl,
                ndev,
                nino,
                &mut scratch
            ),
            Loaded::Miss
        ));

        // Truncation: smaller than the snapshot must rebuild.
        fs::write(&path, "short").unwrap();
        let meta = file.metadata().unwrap();
        let small_stamp = file_stamp(&meta);
        assert!(matches!(
            classify(cached, &mut file, &small_stamp, dev, ino, &mut scratch),
            Loaded::Miss
        ));

        // In-place rewrite that keeps the length but changes the prefix must
        // rebuild even though dev/ino still match.
        let mut rewritten = head.clone();
        rewritten.replace_range(0..4, "XXXX");
        assert_eq!(rewritten.len(), head.len());
        fs::write(&path, &rewritten).unwrap();
        let meta = file.metadata().unwrap();
        let same_size_stamp = file_stamp(&meta);
        assert!(matches!(
            classify(cached, &mut file, &same_size_stamp, dev, ino, &mut scratch),
            Loaded::Miss
        ));

        // Inode swap with identical bytes must rebuild.
        assert!(matches!(
            classify(
                cached,
                &mut file,
                &stamp,
                dev,
                ino.map(|v| v + 1),
                &mut scratch
            ),
            Loaded::Miss
        ));

        // A growth whose prefix was rewritten in place (keeping the line break
        // at cachedSize - 1!) must rebuild, not append.
        let mut forged = head.clone();
        forged.replace_range(0..4, "XXXX");
        forged.push_str(&tail);
        fs::write(&path, &forged).unwrap();
        let meta = file.metadata().unwrap();
        let forged_stamp = file_stamp(&meta);
        assert!(matches!(
            classify(cached, &mut file, &forged_stamp, dev, ino, &mut scratch),
            Loaded::Miss
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn kind_name(l: &Loaded) -> &'static str {
        match l {
            Loaded::Hit => "hit",
            Loaded::Append(..) => "append",
            Loaded::Miss => "miss",
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_projection_replaces_a_planted_symlink_without_touching_its_target() {
        let dir = temp_dir("symlink");
        let target = dir.join("victim.jsonl");
        fs::write(&target, b"original transcript").unwrap();
        let name = "11111111-1111-4111-8111-111111111111.jsonl";
        let entry = cache_path(&dir, name);
        std::os::unix::fs::symlink(&target, &entry).unwrap();
        assert!(write_projection(&dir, name, &sample_projection()));
        assert_eq!(fs::read(&target).unwrap(), b"original transcript");
        assert!(fs::symlink_metadata(&entry).unwrap().file_type().is_file());
        assert!(deserialize(&fs::read(&entry).unwrap()).is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn create_new_nofollow_refuses_existing_file_and_planted_temp_symlink() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("nofollow");
        let existing = dir.join("existing.tmp");
        fs::write(&existing, b"keep-me").unwrap();
        assert!(create_new_nofollow(&existing).is_none());
        assert_eq!(fs::read(&existing).unwrap(), b"keep-me");

        // Live symlink target must never be overwritten or truncated.
        let victim = dir.join("victim.jsonl");
        fs::write(&victim, b"untouched").unwrap();
        let link = dir.join("planted.tmp");
        std::os::unix::fs::symlink(&victim, &link).unwrap();
        assert!(create_new_nofollow(&link).is_none());
        assert_eq!(fs::read(&victim).unwrap(), b"untouched");

        // Dangling symlink must be refused without creating its target.
        let missing_target = dir.join("never-created.jsonl");
        let dangling = dir.join("dangling.tmp");
        std::os::unix::fs::symlink(&missing_target, &dangling).unwrap();
        assert!(create_new_nofollow(&dangling).is_none());
        assert!(!missing_target.exists());

        // Positive control: a fresh path succeeds and is created mode 0600.
        let fresh = dir.join("fresh.tmp");
        let mut f = create_new_nofollow(&fresh).expect("fresh path succeeds");
        f.write_all(b"ok").unwrap();
        drop(f);
        let mode = fs::symlink_metadata(&fresh).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(fs::read(&fresh).unwrap(), b"ok");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_projections_and_oversized_owners_are_not_cached() {
        let dir = temp_dir("oversize");
        let mut p = sample_projection();
        p.entries[0].text = "x".repeat(MAX_PROJECTION_BYTES as usize + 1);
        assert!(!write_projection(&dir, "t.jsonl", &p));

        // Owner strings over MAX_OWNER_BYTES would be rejected by parse_header
        // on read, so write_projection must refuse them up front.
        let mut big_owner = sample_projection();
        big_owner.cwd = "a".repeat(MAX_OWNER_BYTES as usize + 1);
        assert!(!write_projection(&dir, "t.jsonl", &big_owner));
        let mut big_sid = sample_projection();
        big_sid.session_id = "s".repeat(MAX_OWNER_BYTES as usize + 1);
        assert!(!write_projection(&dir, "t.jsonl", &big_sid));

        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_sidecar_refuses_entries_above_the_size_cap() {
        let dir = temp_dir("sidecar-cap");
        let name = "t.jsonl";
        let path = cache_path(&dir, name);

        // A planted sidecar is untrusted input: the cap must refuse it before
        // any byte is read, so it cannot force a large allocation. Exactly at
        // the cap is still read, which keeps the guard from over-refusing.
        let f = fs::File::create(&path).unwrap();
        f.set_len(MAX_PROJECTION_BYTES + 4096).unwrap();
        drop(f);
        assert_eq!(
            load_sidecar(&dir, name).map(|b| b.len() as u64),
            Some(MAX_PROJECTION_BYTES + 4096)
        );

        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_len(MAX_PROJECTION_BYTES + 4097).unwrap();
        drop(f);
        assert!(load_sidecar(&dir, name).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn build_budget_skips_already_current_files_and_continues_on_next_run() {
        let dir = temp_dir("budget-resume");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();

        let mut file_size = 0u64;
        for i in 0..6 {
            let id = sid(i + 1);
            let p = chats.join(format!("{id}.jsonl"));
            let body = format!("{}\n", record(&id, "user", &format!("session {i:02} body")));
            fs::write(&p, &body).unwrap();
            file_size = body.len() as u64;
        }
        let candidates = enumerate_search_candidates(&chats, 100).unwrap().unwrap();
        assert_eq!(candidates.len(), 6);

        // Budget fits exactly one file per run: 6 consecutive runs must build
        // 1 file each, and the 7th must build 0 without reading anything.
        for run in 0..6 {
            let s = run_build_search_text(&chats, &candidates, 4, file_size, &cache);
            assert_eq!(s.built, 1, "run {run} should continue and build 1 file");
            assert_eq!(s.bytes, file_size as usize);
            assert_eq!(s.oversize, 0);
        }
        let idle = run_build_search_text(&chats, &candidates, 4, file_size, &cache);
        assert_eq!(
            idle,
            BuildSummary {
                built: 0,
                bytes: 0,
                extracted: 0,
                oversize: 0,
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn build_reports_single_file_exceeding_budget_as_oversize_without_blocking_sibling() {
        let dir = temp_dir("budget-oversize");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();

        let big_id = sid(1);
        let small_id = sid(2);
        let big_body = format!("{}\n", record(&big_id, "user", &"x".repeat(4000)));
        let small_body = format!("{}\n", record(&small_id, "user", "small ok"));
        fs::write(chats.join(format!("{big_id}.jsonl")), &big_body).unwrap();
        fs::write(chats.join(format!("{small_id}.jsonl")), &small_body).unwrap();

        let candidates = enumerate_search_candidates(&chats, 100).unwrap().unwrap();
        let budget = big_body.len() as u64 - 1;
        let s = run_build_search_text(&chats, &candidates, 2, budget, &cache);
        assert_eq!(s.oversize, 1);
        assert_eq!(s.built, 1);
        assert_eq!(s.bytes, small_body.len());

        let _ = fs::remove_dir_all(&dir);
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn unprojectable_transcript_writes_skip_marker_that_never_hides_matches() {
        let dir = temp_dir("skip-marker");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();

        // Glued JSON objects make the file unprojectable while the first line
        // is still searchable via the raw fallback matcher.
        let id = sid(1);
        let name = format!("{id}.jsonl");
        let body = format!(
            "{}\n{}{}\n",
            record(&id, "user", "visible skip-marker needle"),
            record(&id, "user", "glued a"),
            record(&id, "user", "glued b"),
        );
        fs::write(chats.join(&name), &body).unwrap();
        let candidates = enumerate_search_candidates(&chats, 10).unwrap().unwrap();

        let s1 = run_build_search_text(&chats, &candidates, 1, 1024 * 1024, &cache);
        assert_eq!(s1.built, 0);
        let marker = fs::read(cache_path(&cache, &name)).expect("QSS1 skip marker written");
        assert_eq!(&marker[..4], MAGIC_SKIP);
        // `parse_header` must reject QSS1 so search never answers NoMatch from it.
        assert!(parse_header(&marker).is_none());

        // Second build must skip before touching budget or reading bytes.
        let s2 = run_build_search_text(&chats, &candidates, 1, 1, &cache);
        assert_eq!(
            s2.oversize, 0,
            "QSS1 skip must happen before size/budget checks"
        );
        assert_eq!(s2.built, 0);
        assert_eq!(s2.bytes, 0);

        // Search must still find the needle via the raw scan path.
        let hits = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        run_search_sessions_text(
            &chats,
            &candidates,
            "skip-marker needle",
            2,
            &TextCacheOptions {
                dir: cache.clone(),
                max_raw_files: 10,
            },
            &|_idx, res| {
                if let FileSearchResult::Match { session_id, .. } = res {
                    hits.lock().unwrap().push(session_id);
                }
            },
            &|| {},
            &stop,
        );
        assert_eq!(*hits.lock().unwrap(), vec![id]);

        let _ = fs::remove_dir_all(&dir);
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn oversized_folded_projection_aborts_early_writes_skip_marker_and_still_matches() {
        let dir = temp_dir("oversize-proj");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();

        let id = sid(77);
        let name = format!("{id}.jsonl");
        // 35 x 512 KiB searchable records => ~17.5 MiB folded text (> 16 MiB cap),
        // with the target needle on the very last line past the 16 MiB mark.
        let chunk = "q".repeat(512 * 1024);
        let mut body = String::with_capacity(19 * 1024 * 1024);
        for _ in 0..34 {
            body.push_str(&record(&id, "user", &chunk));
            body.push('\n');
        }
        body.push_str(&record(&id, "assistant", "tail past 16mb needle"));
        body.push('\n');
        let file_size = body.len() as u64;
        fs::write(chats.join(&name), &body).unwrap();
        let candidates = enumerate_search_candidates(&chats, 10).unwrap().unwrap();

        let s1 = run_build_search_text(&chats, &candidates, 1, file_size + 1024, &cache);
        assert_eq!(s1.built, 0);
        let marker = fs::read(cache_path(&cache, &name)).expect("QSS1 skip marker written");
        assert_eq!(&marker[..4], MAGIC_SKIP);
        assert_eq!(marker.len(), SKIP_MARKER_TOTAL_BYTES);

        // Second build must skip the unchanged oversized transcript with 0 bytes.
        let s2 = run_build_search_text(&chats, &candidates, 1, file_size + 1024, &cache);
        assert_eq!(s2.built, 0);
        assert_eq!(s2.bytes, 0);
        assert_eq!(s2.extracted, 0);

        // Search must still find the needle past 16 MiB via raw fallback scan.
        let hits = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        run_search_sessions_text(
            &chats,
            &candidates,
            "tail past 16mb needle",
            2,
            &TextCacheOptions {
                dir: cache.clone(),
                max_raw_files: 10,
            },
            &|_idx, res| {
                if let FileSearchResult::Match { session_id, .. } = res {
                    hits.lock().unwrap().push(session_id);
                }
            },
            &|| {},
            &stop,
        );
        assert_eq!(*hits.lock().unwrap(), vec![id]);

        let _ = fs::remove_dir_all(&dir);
    }

    // The search-text cache and probe machinery is Unix-only in production.
    #[cfg(unix)]
    #[test]
    fn raw_slots_are_assigned_in_strict_candidate_order_under_parallel_workers() {
        let dir = temp_dir("raw-slot-order");
        let chats = dir.join("chats");
        let cache = dir.join("cache");
        fs::create_dir_all(&chats).unwrap();
        fs::create_dir_all(&cache).unwrap();

        let total = 24usize;
        let max_raw = 6usize;
        let target_rank = max_raw - 1;
        let cutoff_rank = max_raw;
        let mut candidates = Vec::with_capacity(total);
        for i in 0..total {
            let id = sid(100 + i);
            let name = format!("{id}.jsonl");
            let text = if i == target_rank {
                "ordered raw-slot needle"
            } else if i == cutoff_rank {
                "beyond raw-slot cutoff"
            } else {
                "ordinary filler text"
            };
            // Vary filler sizes slightly so threads finish open/stat out of order.
            let pad = "p".repeat((total - i) * 512);
            let body = format!("{}\n", record(&id, "user", &format!("{text} {pad}")));
            fs::write(chats.join(&name), &body).unwrap();
            candidates.push((name, (total - i) as f64 * 1000.0, body.len() as u64));
        }

        // Run 20 times with 8 worker threads: every single run must scan rank
        // `target_rank` (inside newest `max_raw`) and find the needle.
        for run in 0..20 {
            let matched = Mutex::new(Vec::new());
            let stop = AtomicBool::new(false);
            run_search_sessions_text(
                &chats,
                &candidates,
                "ordered raw-slot needle",
                8,
                &TextCacheOptions {
                    dir: cache.clone(),
                    max_raw_files: max_raw,
                },
                &|idx, res| {
                    if let FileSearchResult::Match { session_id, .. } = res {
                        matched.lock().unwrap().push((idx, session_id));
                    }
                },
                &|| {},
                &stop,
            );
            assert_eq!(
                *matched.lock().unwrap(),
                vec![(target_rank, sid(100 + target_rank))],
                "run {run} missed target rank {target_rank}"
            );
        }

        // Exact truncation boundary: rank `max_raw` (first miss past the
        // budget) must be skipped and return NoMatch.
        let past_cutoff = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        run_search_sessions_text(
            &chats,
            &candidates,
            "beyond raw-slot cutoff",
            8,
            &TextCacheOptions {
                dir: cache.clone(),
                max_raw_files: max_raw,
            },
            &|idx, res| {
                if let FileSearchResult::Match { session_id, .. } = res {
                    past_cutoff.lock().unwrap().push((idx, session_id));
                }
            },
            &|| {},
            &stop,
        );
        assert!(
            past_cutoff.lock().unwrap().is_empty(),
            "miss at rank {cutoff_rank} should not be raw-scanned beyond max_raw={max_raw}"
        );

        // Now cache ranks 0..target_rank (making them Hits that consume zero
        // raw slots) and put a second needle at rank `target_rank + max_raw`
        // (11): it must now be reached within the `max_raw` uncached slots.
        let cached_prefix = &candidates[..target_rank];
        let s = run_build_search_text(&chats, cached_prefix, 4, 10 * 1024 * 1024, &cache);
        assert_eq!(s.built, target_rank);

        let deeper_rank = target_rank + max_raw - 1; // 5 + 6 - 1 = 10 -> 6th uncached miss
        let deeper_id = sid(100 + deeper_rank);
        let deeper_body = format!("{}\n", record(&deeper_id, "user", "deeper uncached needle"));
        fs::write(chats.join(format!("{deeper_id}.jsonl")), &deeper_body).unwrap();
        let matched = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        run_search_sessions_text(
            &chats,
            &candidates,
            "deeper uncached needle",
            8,
            &TextCacheOptions {
                dir: cache.clone(),
                max_raw_files: max_raw,
            },
            &|idx, res| {
                if let FileSearchResult::Match { session_id, .. } = res {
                    matched.lock().unwrap().push((idx, session_id));
                }
            },
            &|| {},
            &stop,
        );
        assert_eq!(*matched.lock().unwrap(), vec![(deeper_rank, deeper_id)]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn probe_immediate_arm_of_text_loop_returns_a_probe_region_match() {
        let chats = temp_dir("text-probe-arm");
        let cache = temp_dir("text-probe-arm-cache");
        let id = sid(777);
        let name = format!("{id}.jsonl");
        // Needle lands within SEARCH_PROBE_BYTES (2 MiB), while the file clears
        // SEARCH_PARALLEL_FILE_MIN_BYTES (8 MiB): this is the exact shape that
        // reaches LargeProbeOutcome::Immediate.
        let filler = "z".repeat(200_000);
        let mut body = format!("{}\n", record(&id, "user", "probe immediate needle"));
        for _ in 0..55 {
            body.push_str(&record(&id, "assistant", &filler));
            body.push('\n');
        }
        assert!(body.len() as u64 > 8 * 1024 * 1024);
        fs::write(chats.join(&name), &body).unwrap();
        let size = fs::metadata(chats.join(&name)).unwrap().len();
        let candidates = vec![(name, 1.0, size)];
        let matched = Mutex::new(0usize);
        let stop = AtomicBool::new(false);
        run_search_sessions_text(
            &chats,
            &candidates,
            "probe immediate needle",
            4,
            &TextCacheOptions {
                dir: cache.clone(),
                max_raw_files: 8,
            },
            &|idx, res| {
                assert_eq!(idx, 0);
                if matches!(res, FileSearchResult::Match { .. }) {
                    *matched.lock().unwrap() += 1;
                }
            },
            &|| {},
            &stop,
        );
        assert_eq!(*matched.lock().unwrap(), 1);

        let _ = fs::remove_dir_all(&chats);
        let _ = fs::remove_dir_all(&cache);
    }
}
