// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

//! Subcommand: search-sessions-text
//!
//! Content search over a compact per-session projection of the searchable
//! `user`/`assistant` text. Real transcripts are ~99.5% tool results, telemetry
//! and snapshots, so a cold search reads gigabytes to match megabytes. The
//! projection keeps only the folded searchable text plus the exact source line
//! offset/length, so an unchanged transcript is searched without reading a
//! single raw byte. TypeScript still re-reads and confirms every reported line
//! against the real transcript, so the projection is a coarse filter only.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::json::trim_js_line_bytes;
use crate::platform::{
    create_new_nofollow, file_dev_ino, file_stamp, is_session_file_name, open_regular_nofollow,
    read_chunk_exact_or_eof, system_time_to_ms, FileStamp, SafeOpen,
};
use crate::search::{
    emit_search_file_result, fold_search_record_text, line_has_complete_top_level_object,
    normalize_search_query, parse_search_record, scan_one_search_file,
    try_fast_skip_non_searchable, FileSearchResult, ParseSearchErr, QueryPrefilter,
    SearchWorkerScratch, MAX_SEARCH_LINE_BYTES,
};
use crate::sha256::Sha256;

const MAGIC: &[u8; 4] = b"QST1";
const VERSION: u32 = 1;
const SUFFIX: &str = ".qst";
const READ_BUF: usize = 256 * 1024;
/// A projection larger than this is not cached; the raw scan stays correct.
const MAX_PROJECTION_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PROJECTION_ENTRIES: u32 = 2_000_000;
const MAX_OWNER_BYTES: u32 = 64 * 1024;
/// magic, version, dev, ino, size, mtime secs, mtime nanos, prefix sha256.
const HEADER_BYTES: usize = 4 + 4 + 8 + 8 + 8 + 8 + 8 + 32;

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
fn find_in_entries(raw: &[u8], h: &Header<'_>, folded_query: &str) -> Option<(u64, u32)> {
    for e in EntryIter::new(raw, h) {
        if let Ok(text) = std::str::from_utf8(e.text) {
            if text.contains(folded_query) {
                return Some((e.offset, e.length));
            }
        }
    }
    None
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

fn write_projection(dir: &Path, name: &str, p: &Projection) -> bool {
    let bytes = serialize(p);
    if bytes.len() as u64 > MAX_PROJECTION_BYTES {
        return false;
    }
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
    let written = file.write_all(&bytes).and_then(|()| file.sync_all()).is_ok();
    drop(file);
    if !written || fs::rename(&tmp_path, &final_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    true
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

/// Appends the folded searchable text of one physical line and reports whether
/// it matches, so the caller keeps the first hit while still extracting the
/// rest of the file for the cache.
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
) -> Result<bool, ()> {
    let Some(trimmed) = trim_js_line_bytes(line_bytes) else {
        return Ok(false);
    };
    if *first_found && try_fast_skip_non_searchable(trimmed, use_avx2) {
        return Ok(false);
    }
    let rec = match parse_search_record(trimmed) {
        Ok(rec) => rec,
        Err(ParseSearchErr::DepthLimit) => return Err(()),
        Err(ParseSearchErr::Malformed) => {
            if *first_found && !line_has_complete_top_level_object(trimmed) {
                return Ok(false);
            }
            return Err(());
        }
    };
    if !*first_found {
        let (Some(sid), Some(cwd)) = (rec.session_id.clone(), rec.cwd.clone()) else {
            return Err(());
        };
        *first_sid = Some(sid);
        *first_cwd = Some(cwd);
        *first_found = true;
    }
    if !fold_search_record_text(&rec, folded)? {
        return Ok(false);
    }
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
    hasher: &mut Sha256,
) -> Result<Option<(u64, u32)>, ()> {
    file.seek(SeekFrom::Start(start)).map_err(|_| ())?;
    let mut file_pos = start;
    let mut line_start = start;
    let mut pending_cr = false;
    let mut first_hit: Option<(u64, u32)> = None;
    scratch.line_buf.clear();

    loop {
        if file_pos >= end {
            break;
        }
        let want = (end - file_pos).min(scratch.read_buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut scratch.read_buf[..want]).map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        hasher.update(&scratch.read_buf[..n]);
        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if scratch.read_buf[0] == b'\n' {
                file_pos += 1;
                line_start = file_pos;
                i = 1;
            }
        }
        while i < n {
            let seg_start = i;
            while i < n && scratch.read_buf[i] != b'\n' && scratch.read_buf[i] != b'\r' {
                i += 1;
            }
            let seg = &scratch.read_buf[seg_start..i];
            if i < n {
                let term = scratch.read_buf[i];
                if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                    return Err(());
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
                )? && first_hit.is_none()
                {
                    first_hit = Some((offset, len));
                }
                scratch.line_buf.clear();
                let mut delim = 1usize;
                if term == b'\r' {
                    if i + 1 < n {
                        if scratch.read_buf[i + 1] == b'\n' {
                            delim = 2;
                        }
                    } else {
                        pending_cr = true;
                    }
                }
                i += delim;
                file_pos += (seg.len() + delim) as u64;
                line_start = file_pos;
            } else {
                if scratch.line_buf.len() + seg.len() > MAX_SEARCH_LINE_BYTES {
                    return Err(());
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
        )? && first_hit.is_none()
        {
            first_hit = Some((offset, len));
        }
    }
    Ok(first_hit)
}

// ---------- Per-file search ----------

enum Loaded {
    /// Identity matches exactly: the projection is current, nothing to build.
    Hit,
    /// Same inode, grown, boundary and prefix verified: reuse the entries and
    /// extend the live prefix hasher with the appended tail.
    Append(Projection, Sha256),
    Miss,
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
    let Some(h) = parse_header(raw) else {
        return Loaded::Miss;
    };
    let (Some(d), Some(i)) = (dev, ino) else {
        return Loaded::Miss;
    };
    if h.dev != d || h.ino != i {
        return Loaded::Miss;
    }
    if h.stamp.size == stamp.size
        && h.stamp.mtime_secs == stamp.mtime_secs
        && h.stamp.mtime_nanos == stamp.mtime_nanos
    {
        return Loaded::Hit;
    }
    if h.stamp.size == 0 || stamp.size <= h.stamp.size {
        return Loaded::Miss;
    }
    if !ends_with_line_break(file, h.stamp.size) {
        return Loaded::Miss;
    }
    match hash_prefix(file, h.stamp.size, &mut scratch.read_buf) {
        Some(hasher) if hasher.clone().finalize() == h.prefix_sha256 => {
            let Some(entries) = materialize_entries(raw, &h).map(|(e, _)| e) else {
                return Loaded::Miss;
            };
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

fn take_raw_slot(budget: &AtomicUsize) -> bool {
    let mut current = budget.load(Ordering::Relaxed);
    loop {
        if current == 0 {
            return false;
        }
        match budget.compare_exchange_weak(
            current,
            current - 1,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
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
        match budget.compare_exchange_weak(
            current,
            next,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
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

/// Answers one file. A projection whose identity matches exactly is searched
/// without reading a raw byte; anything else is answered by the legacy matcher,
/// so a search never pays for projection construction. `build-search-text` owns
/// that work off the request path.
fn search_one_file(
    chats_dir: &Path,
    name: String,
    folded_query: &str,
    prefilter: &QueryPrefilter,
    cache: &TextCacheOptions,
    raw_budget: &AtomicUsize,
    stop: &AtomicBool,
) -> FileSearchResult {
    if stop.load(Ordering::Relaxed) {
        return FileSearchResult::NoMatch;
    }
    let (file, meta) = match open_regular_nofollow(&chats_dir.join(&name)) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => return FileSearchResult::NoMatch,
        SafeOpen::Fallback => return FileSearchResult::Fallback { name },
    };
    let stamp = file_stamp(&meta);
    if stamp.size == 0 {
        return FileSearchResult::NoMatch;
    }
    let (dev, ino) = file_dev_ino(&meta);
    drop(file);

    if let (Some(d), Some(i)) = (dev, ino) {
        if let Some(raw) = load_sidecar(&cache.dir, &name) {
            if let Some(h) = parse_header(&raw) {
                if h.dev == d
                    && h.ino == i
                    && h.stamp.size == stamp.size
                    && h.stamp.mtime_secs == stamp.mtime_secs
                    && h.stamp.mtime_nanos == stamp.mtime_nanos
                {
                    let hit = find_in_entries(&raw, &h, folded_query);
                    return finish(
                        hit,
                        name,
                        h.session_id.to_owned(),
                        h.cwd.to_owned(),
                        stamp.size,
                        dev,
                        ino,
                    );
                }
            }
        }
    }

    if !take_raw_slot(raw_budget) {
        return FileSearchResult::NoMatch;
    }
    scan_one_search_file(
        chats_dir,
        name,
        folded_query,
        prefilter,
        stop,
        &mut SearchWorkerScratch::new(),
    )
}

/// Builds or extends one projection. Returns `(raw bytes read, bytes parsed for
/// new entries)`: an append re-hashes the cached prefix but only parses the
/// tail, so the two numbers differ. `None` means no work or not projectable.
fn build_one_file(
    chats_dir: &Path,
    name: &str,
    cache_dir: &Path,
    use_avx2: bool,
    scratch: &mut Scratch,
) -> Option<(u64, u64)> {
    let (mut file, meta) = match open_regular_nofollow(&chats_dir.join(name)) {
        SafeOpen::Opened(f, m) => (f, m),
        _ => return None,
    };
    let stamp = file_stamp(&meta);
    if stamp.size == 0 {
        return None;
    }
    let (dev, ino) = file_dev_ino(&meta);
    let (Some(d), Some(i)) = (dev, ino) else {
        return None;
    };

    let sidecar = load_sidecar(cache_dir, name);
    let (mut entries, mut first_sid, mut first_cwd, start, mut hasher) =
        match classify(sidecar.as_deref(), &mut file, &stamp, dev, ino, scratch) {
            Loaded::Hit => return None,
            Loaded::Append(p, h) => {
                let start = p.stamp.size;
                (p.entries, Some(p.session_id), Some(p.cwd), start, h)
            }
            Loaded::Miss => (Vec::new(), None, None, 0, Sha256::new()),
        };

    let mut first_found = first_sid.is_some();
    // An empty query only builds; no hit is sought.
    if extract_range(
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
        &mut hasher,
    )
    .is_err()
    {
        // A line the projection cannot represent: leave no entry behind so the
        // legacy matcher keeps answering this file.
        return None;
    }
    if !first_found {
        return None;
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
    if !write_projection(cache_dir, name, &p) {
        return None;
    }
    Some((stamp.size, stamp.size - start))
}

// ---------- Subcommand ----------

/// Emits an empty result stream. The stdout lock must be released before the
/// worker pool starts: workers write through their own `io::stdout()` handle.
fn write_empty_stream() -> io::Result<()> {
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    out.write_all(b"{\"version\":1,\"type\":\"header\"}\n{\"type\":\"done\"}\n")?;
    out.flush()
}

/// Session files ordered exactly like `search-sessions`: mtime desc, name asc.
/// `None` means the chats directory does not exist.
fn enumerate_candidates(
    chats_dir: &Path,
    max_files: usize,
) -> io::Result<Option<Vec<(String, f64)>>> {
    let read_dir = match fs::read_dir(chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut candidates: Vec<(String, f64)> = Vec::new();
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
        candidates.push((name, system_time_to_ms(modified)));
    }
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let limit = max_files.max(1);
    if candidates.len() > limit {
        candidates.truncate(limit);
    }
    Ok(Some(candidates))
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
    let folded_query = normalize_search_query(&raw_query);

    let chats_dir = PathBuf::from(dir);
    let Some(candidates) = enumerate_candidates(&chats_dir, max_files)? else {
        return write_empty_stream();
    };
    if folded_query.is_empty() {
        return write_empty_stream();
    }
    let total = candidates.len();

    let out_state = Mutex::new((
        BufWriter::with_capacity(64 * 1024, io::stdout()),
        0usize,
        BTreeMap::<usize, FileSearchResult>::new(),
    ));
    {
        let mut guard = out_state.lock().unwrap();
        if let Err(e) = guard
            .0
            .write_all(b"{\"version\":1,\"type\":\"header\"}\n")
            .and_then(|()| guard.0.flush())
        {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(e);
        }
    }

    let prefilter = QueryPrefilter::from_folded_query(&folded_query);
    let stop = AtomicBool::new(false);
    let write_error: Mutex<Option<io::Error>> = Mutex::new(None);
    let raw_budget = AtomicUsize::new(cache.max_raw_files.max(1));
    let next_file = AtomicUsize::new(0);
    let worker_count = threads.max(1).min(total.max(1));

    thread::scope(|s| {
        for _ in 0..worker_count {
            let dir_ref = &chats_dir;
            let candidates_ref = &candidates;
            let query_ref = folded_query.as_str();
            let prefilter_ref = &prefilter;
            let cache_ref = &cache;
            let stop_ref = &stop;
            let out_ref = &out_state;
            let err_ref = &write_error;
            let budget_ref = &raw_budget;
            let next_ref = &next_file;
            s.spawn(move || loop {
                if stop_ref.load(Ordering::Relaxed) {
                    break;
                }
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let name = candidates_ref[idx].0.clone();
                let res = search_one_file(
                    dir_ref,
                    name,
                    query_ref,
                    prefilter_ref,
                    cache_ref,
                    budget_ref,
                    stop_ref,
                );
                emit_search_file_result(out_ref, stop_ref, err_ref, idx, res);
            });
        }
    });

    let mut guard = out_state.lock().unwrap();
    if let Err(e) = guard
        .0
        .write_all(b"{\"type\":\"done\"}\n")
        .and_then(|()| guard.0.flush())
    {
        if e.kind() != io::ErrorKind::BrokenPipe {
            return Err(e);
        }
    }
    if let Some(e) = write_error.lock().unwrap().take() {
        return Err(e);
    }
    Ok(())
}

/// Builds projections off the request path. Bounded by `max_files` candidates
/// and `max_bytes` of raw transcript read, so one invocation can never turn into
/// an unbounded disk walk. Emits one summary line.
pub(crate) fn cmd_build_search_text(
    dir: &str,
    threads: usize,
    max_files: usize,
    max_bytes: u64,
    cache_dir: PathBuf,
) -> io::Result<()> {
    let chats_dir = PathBuf::from(dir);
    let Some(candidates) = enumerate_candidates(&chats_dir, max_files)? else {
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        out.write_all(
            b"{\"version\":1,\"type\":\"done\",\"built\":0,\"bytes\":0,\"extracted\":0}\n",
        )?;
        return out.flush();
    };
    let total = candidates.len();
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2 = false;
    let budget = AtomicUsize::new(max_bytes.min(usize::MAX as u64) as usize);
    let built = AtomicUsize::new(0);
    let consumed = AtomicUsize::new(0);
    let extracted = AtomicUsize::new(0);
    let next_file = AtomicUsize::new(0);
    let worker_count = threads.max(1).min(total.max(1));

    thread::scope(|s| {
        for _ in 0..worker_count {
            let dir_ref = &chats_dir;
            let candidates_ref = &candidates;
            let cache_ref = &cache_dir;
            let budget_ref = &budget;
            let built_ref = &built;
            let consumed_ref = &consumed;
            let extracted_ref = &extracted;
            let next_ref = &next_file;
            s.spawn(move || {
                let mut scratch = Scratch::new();
                loop {
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= total {
                        break;
                    }
                    // Reserve the whole file before reading it: a file larger
                    // than the remaining budget is left for a later invocation.
                    let Ok(lmeta) = fs::symlink_metadata(dir_ref.join(&candidates_ref[idx].0))
                    else {
                        continue;
                    };
                    let size = lmeta.len() as usize;
                    if !reserve_bytes(budget_ref, size) {
                        continue;
                    }
                    if let Some((read, extracted)) = build_one_file(
                        dir_ref,
                        &candidates_ref[idx].0,
                        cache_ref,
                        use_avx2,
                        &mut scratch,
                    ) {
                        built_ref.fetch_add(1, Ordering::Relaxed);
                        consumed_ref.fetch_add(read as usize, Ordering::Relaxed);
                        extracted_ref.fetch_add(extracted as usize, Ordering::Relaxed);
                    }
                }
            });
        }
    });

    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    writeln!(
        out,
        "{{\"version\":1,\"type\":\"done\",\"built\":{},\"bytes\":{},\"extracted\":{}}}",
        built.load(Ordering::Relaxed),
        consumed.load(Ordering::Relaxed),
        extracted.load(Ordering::Relaxed)
    )?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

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
    ) -> (Vec<Entry>, Option<String>, Option<String>, Option<(u64, u32)>) {
        let dir = temp_dir("extract");
        let path = dir.join("t.jsonl");
        fs::write(&path, bytes).unwrap();
        let mut file = File::open(&path).unwrap();
        let mut scratch = Scratch::new();
        let mut entries = Vec::new();
        let mut first_found = false;
        let mut sid = None;
        let mut cwd = None;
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

    #[test]
    fn deserialize_rejects_entries_that_escape_the_snapshot() {
        let mut p = sample_projection();
        p.entries[0].offset = 4090;
        p.entries[0].length = 100;
        assert!(deserialize(&serialize(&p)).is_none());
        let mut zero = sample_projection();
        zero.entries[0].length = 0;
        assert!(deserialize(&serialize(&zero)).is_none());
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
        assert_eq!(hit, Some(((noise.len() + 1 + sub.len() + 1) as u64, real.len() as u32)));
    }

    #[test]
    fn classify_distinguishes_hit_append_truncate_and_inode_swap() {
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

        // A growth whose prefix was rewritten in place must rebuild, not append.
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

    fn kind_name(l: &Loaded) -> &'static str {
        match l {
            Loaded::Hit => "hit",
            Loaded::Append(..) => "append",
            Loaded::Miss => "miss",
        }
    }

    #[test]
    fn write_projection_replaces_a_planted_symlink_without_touching_its_target() {
        let dir = temp_dir("symlink");
        let target = dir.join("victim.jsonl");
        fs::write(&target, b"original transcript").unwrap();
        let name = "11111111-1111-4111-8111-111111111111.jsonl";
        let entry = cache_path(&dir, name);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &entry).unwrap();
        #[cfg(not(unix))]
        return;
        assert!(write_projection(&dir, name, &sample_projection()));
        assert_eq!(fs::read(&target).unwrap(), b"original transcript");
        assert!(fs::symlink_metadata(&entry).unwrap().file_type().is_file());
        assert!(deserialize(&fs::read(&entry).unwrap()).is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_projections_are_not_cached() {
        let dir = temp_dir("oversize");
        let mut p = sample_projection();
        p.entries[0].text = "x".repeat(MAX_PROJECTION_BYTES as usize + 1);
        assert!(!write_projection(&dir, "t.jsonl", &p));
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
