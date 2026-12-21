// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Zero-dependency bounded, containment-enforced recursive directory walker
// (`qwen-session-scan walk-contained`) for Managed Session GlobTool acceleration.
//
// Security & semantic invariants:
// 1. When `--containment-root` is given, traversal is bounded strictly within
//    `canonicalize(containment_root)`. If `canonicalize(search_dir)` escapes
//    that root, zero entries are emitted and no outside path is probed.
// 2. Directory symlinks are never followed into during traversal (`lstat` via
//    `symlink_metadata`). Only genuine directories are enqueued for recursion;
//    their paths are canonical by induction (the root is canonicalized once and
//    each child is a real directory joined onto a canonical parent), so a
//    `starts_with` prefix check against `canonical_root` preserves containment
//    without a per-child `canonicalize()`.
// 3. Regular files and symlink entries themselves (including outward symlinks
//    such as `session/peek` or venv `bin/python`) are emitted whenever their
//    parent directory's canonical path stays within `canonical_root`, carrying
//    the `lstat` `mtimeMs` directly so TypeScript avoids per-entry `lstat`.
// 4. Directory pruning for `.gitignore` / `.git/info/exclude` / root ignore
//    files is strictly sound (zero false-positive pruning): any rule with
//    character classes, escapes, tabs, non-ASCII, or unreadable/oversized
//    ignore files fails open so authoritative TypeScript `FileDiscoveryService`
//    filtering retains exact parity.

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::json::{write_json_f64, write_json_str};
use crate::platform::{open_regular_nofollow, SafeOpen};
use crate::thread_pool::parallel_workers;

const MAX_IGNORE_FILE_BYTES: u64 = 2 * 1024 * 1024;
const OUT_BUF_CAPACITY: usize = 64 * 1024;
const STREAM_FLUSH_THRESHOLD_BYTES: usize = 16 * 1024;
const IDLE_WAIT_POLL_MS: u64 = 10;

#[derive(Clone, Debug)]
pub(crate) struct WalkContainedArgs {
    pub(crate) search_dir: String,
    pub(crate) containment_root: Option<String>,
    pub(crate) project_root: Option<String>,
    pub(crate) respect_git_ignore: bool,
    pub(crate) ignore_files: Vec<String>,
    pub(crate) skip_dir_names: Vec<String>,
    pub(crate) max_depth: Option<usize>,
    pub(crate) max_entries: Option<usize>,
    pub(crate) threads: Option<usize>,
    pub(crate) fallback_on_dir_symlink: bool,
}

pub(crate) fn parse_walk_contained_args(args: &[String]) -> Result<WalkContainedArgs, String> {
    let mut search_dir: Option<String> = None;
    let mut containment_root: Option<String> = None;
    let mut project_root: Option<String> = None;
    let mut respect_git_ignore = false;
    let mut ignore_files: Vec<String> = Vec::new();
    let mut skip_dir_names: Vec<String> = Vec::new();
    let mut max_depth: Option<usize> = None;
    let mut max_entries: Option<usize> = None;
    let mut threads: Option<usize> = None;
    let mut fallback_on_dir_symlink = false;

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--search-dir" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() => search_dir = Some(v.clone()),
                    _ => return Err("missing value for --search-dir".to_string()),
                }
            }
            "--containment-root" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() => containment_root = Some(v.clone()),
                    _ => return Err("missing value for --containment-root".to_string()),
                }
            }
            "--project-root" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() => project_root = Some(v.clone()),
                    _ => return Err("missing value for --project-root".to_string()),
                }
            }
            "--respect-git-ignore" => {
                respect_git_ignore = true;
            }
            "--ignore-file" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() => ignore_files.push(v.clone()),
                    _ => return Err("missing value for --ignore-file".to_string()),
                }
            }
            "--skip-dir-name" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() && !v.contains('/') && !v.contains('\\') => {
                        skip_dir_names.push(v.clone());
                    }
                    _ => return Err("invalid value for --skip-dir-name".to_string()),
                }
            }
            "--max-depth" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => max_depth = Some(v),
                    None => return Err("invalid --max-depth".to_string()),
                }
            }
            "--max-entries" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => max_entries = Some(v),
                    None => return Err("invalid --max-entries".to_string()),
                }
            }
            "--threads" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => threads = Some(v.clamp(1, 32)),
                    None => return Err("invalid --threads".to_string()),
                }
            }
            "--fallback-on-dir-symlink" => {
                fallback_on_dir_symlink = true;
            }
            other => {
                if search_dir.is_none() && !other.starts_with('-') {
                    search_dir = Some(other.to_string());
                } else {
                    return Err(format!("unknown option: {}", other));
                }
            }
        }
        i += 1;
    }

    let Some(search_dir) = search_dir else {
        return Err("walk-contained requires --search-dir <path>".to_string());
    };
    if (respect_git_ignore || !ignore_files.is_empty()) && project_root.is_none() {
        return Err(
            "walk-contained requires --project-root when ignore pruning is enabled".to_string(),
        );
    }

    Ok(WalkContainedArgs {
        search_dir,
        containment_root,
        project_root,
        respect_git_ignore,
        ignore_files,
        skip_dir_names,
        max_depth,
        max_entries,
        threads,
        fallback_on_dir_symlink,
    })
}

// ---------- Sound conservative directory ignore pruning ----------

#[derive(Clone, Debug)]
enum DirIgnoreRule {
    UnanchoredSeg { negated: bool, pattern: String },
    AnchoredSegs { negated: bool, segs: Vec<String> },
    NegateAll,
}

#[derive(Clone, Debug)]
struct IgnoreLayer {
    base: String,
    rules: Vec<DirIgnoreRule>,
    parent: Option<Arc<IgnoreLayer>>,
}

fn parse_ignore_line(raw_line: &str) -> Option<DirIgnoreRule> {
    let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
    if line.trim().is_empty() || line.starts_with('#') {
        return None;
    }

    // Fail-open soundness guard: character classes (`[!a]` differs between
    // git and JS `ignore`), backslash escapes, tabs, or non-ASCII patterns
    // never prune positively and conservatively clear prior pruning when negated.
    let unsafe_syntax = !line.is_ascii()
        || line.contains('\\')
        || line.contains('[')
        || line.contains('\t');
    if unsafe_syntax {
        return if line.starts_with('!') && line.len() > 1 {
            Some(DirIgnoreRule::NegateAll)
        } else {
            None
        };
    }

    let trimmed = line.trim_end_matches(' ');
    if trimmed.is_empty() {
        return None;
    }

    let (negated, rest) = match trimmed.strip_prefix('!') {
        Some(r) => (true, r),
        None => (false, trimmed),
    };
    if rest.is_empty() {
        return None;
    }

    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() {
        return None;
    }

    let (leading_slash, body) = match rest.strip_prefix('/') {
        Some(r) => (true, r),
        None => (false, rest),
    };
    if body.is_empty() {
        return None;
    }

    let mut segs: Vec<String> = Vec::new();
    for seg in body.split('/') {
        if seg.is_empty() || (seg.contains("**") && seg != "**") {
            return if negated {
                Some(DirIgnoreRule::NegateAll)
            } else {
                None
            };
        }
        segs.push(seg.to_string());
    }

    let anchored = leading_slash || segs.len() > 1 || (segs.len() == 1 && segs[0] == "**");
    if !anchored {
        Some(DirIgnoreRule::UnanchoredSeg {
            negated,
            pattern: segs.pop().unwrap(),
        })
    } else {
        Some(DirIgnoreRule::AnchoredSegs { negated, segs })
    }
}

fn parse_ignore_content(content: &str) -> Vec<DirIgnoreRule> {
    let mut rules = Vec::new();
    for line in content.split('\n') {
        if let Some(rule) = parse_ignore_line(line) {
            rules.push(rule);
        }
    }
    rules
}

enum LoadedIgnoreFile {
    Missing,
    Rules(Vec<DirIgnoreRule>),
    OpaqueFallback,
}

fn load_ignore_file_safe(path: &Path) -> LoadedIgnoreFile {
    match open_regular_nofollow(path) {
        SafeOpen::Skip => {
            // Distinguish ENOENT from symlink / special file: if an entry exists
            // on disk at `.gitignore` (e.g. a symlink), fail open via NegateAll
            // so we never over-prune rules we refused to follow.
            if fs::symlink_metadata(path).is_ok() {
                LoadedIgnoreFile::OpaqueFallback
            } else {
                LoadedIgnoreFile::Missing
            }
        }
        SafeOpen::Fallback => LoadedIgnoreFile::OpaqueFallback,
        SafeOpen::Opened(file, meta) => {
            if meta.len() > MAX_IGNORE_FILE_BYTES {
                return LoadedIgnoreFile::OpaqueFallback;
            }
            let mut bytes = Vec::with_capacity(meta.len().min(64 * 1024) as usize);
            let mut limited = file.take(MAX_IGNORE_FILE_BYTES + 1);
            if limited.read_to_end(&mut bytes).is_err()
                || (bytes.len() as u64) > MAX_IGNORE_FILE_BYTES
            {
                return LoadedIgnoreFile::OpaqueFallback;
            }
            match String::from_utf8(bytes) {
                Ok(text) => LoadedIgnoreFile::Rules(parse_ignore_content(&text)),
                Err(_) => LoadedIgnoreFile::OpaqueFallback,
            }
        }
    }
}

/// ASCII case-insensitive single-segment wildcard match (`*` and `?`), linear-bounded.
fn wildcard_match_seg_ascii_ci(pattern: &[u8], text: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < text.len() {
        if pi < pattern.len()
            && (pattern[pi] == b'?' || pattern[pi].eq_ignore_ascii_case(&text[ti]))
        {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == b'*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == b'*' {
        pi += 1;
    }
    pi == pattern.len()
}

/// Matches an anchored gitignore segment pattern against `path_segs`.
/// A trailing `**` segment requires at least one path segment (matching `ignore@7`
/// where `foo/**` does not match `foo/` itself, while `**/foo` and `a/**/b`
/// match zero or more segments).
fn match_anchored_segs(pat_segs: &[String], path_segs: &[&str]) -> bool {
    let p_len = pat_segs.len();
    let s_len = path_segs.len();
    if p_len == 0 || s_len == 0 {
        return false;
    }

    let mut dp = vec![false; s_len + 1];
    dp[0] = true;

    for (pi, pat) in pat_segs.iter().enumerate() {
        let mut next = vec![false; s_len + 1];
        if pat == "**" {
            let is_last = pi + 1 == p_len;
            if is_last {
                // Must consume >= 1 segment.
                let mut seen = false;
                for si in 0..s_len {
                    if dp[si] {
                        seen = true;
                    }
                    if seen {
                        next[si + 1] = true;
                    }
                }
            } else {
                // May consume 0 or more segments.
                let mut seen = false;
                for si in 0..=s_len {
                    if dp[si] {
                        seen = true;
                    }
                    if seen {
                        next[si] = true;
                    }
                }
            }
        } else {
            let pat_bytes = pat.as_bytes();
            for si in 0..s_len {
                if dp[si] && wildcard_match_seg_ascii_ci(pat_bytes, path_segs[si].as_bytes()) {
                    next[si + 1] = true;
                }
            }
        }
        dp = next;
    }

    dp[s_len]
}

fn eval_ignore_chain(layer: &IgnoreLayer, rel_from_project: &str) -> bool {
    if rel_from_project.is_empty() || !rel_from_project.is_ascii() {
        return false;
    }

    // Collect root-to-leaf order so deeper `.gitignore` layers override parents.
    let mut stack: Vec<&IgnoreLayer> = Vec::new();
    let mut cursor: Option<&IgnoreLayer> = Some(layer);
    while let Some(node) = cursor {
        stack.push(node);
        cursor = node.parent.as_deref();
    }
    stack.reverse();

    let mut ignored = false;
    let mut seg_buf: Vec<&str> = Vec::new();

    for node in stack {
        if node.rules.is_empty() {
            continue;
        }
        let rel_local = if node.base.is_empty() {
            rel_from_project
        } else if let Some(stripped) = rel_from_project.strip_prefix(&node.base) {
            match stripped.strip_prefix('/') {
                Some(rest) if !rest.is_empty() => rest,
                _ => continue,
            }
        } else {
            continue;
        };

        let last_seg = rel_local.rsplit('/').next().unwrap_or(rel_local);
        seg_buf.clear();

        for rule in &node.rules {
            match rule {
                DirIgnoreRule::NegateAll => {
                    ignored = false;
                }
                DirIgnoreRule::UnanchoredSeg { negated, pattern } => {
                    if wildcard_match_seg_ascii_ci(pattern.as_bytes(), last_seg.as_bytes()) {
                        ignored = !*negated;
                    }
                }
                DirIgnoreRule::AnchoredSegs { negated, segs } => {
                    if seg_buf.is_empty() {
                        seg_buf.extend(rel_local.split('/'));
                    }
                    if match_anchored_segs(segs, &seg_buf) {
                        ignored = !*negated;
                    }
                }
            }
        }
    }

    ignored
}

fn should_prune_dir(
    rel_from_project: &str,
    git_chain: Option<&Arc<IgnoreLayer>>,
    root_chains: &[Arc<IgnoreLayer>],
) -> bool {
    if let Some(git) = git_chain {
        if eval_ignore_chain(git, rel_from_project) {
            return true;
        }
    }
    for chain in root_chains {
        if eval_ignore_chain(chain, rel_from_project) {
            return true;
        }
    }
    false
}

fn build_layer_from_file(
    base: String,
    file_path: &Path,
    parent: Option<Arc<IgnoreLayer>>,
) -> Option<Arc<IgnoreLayer>> {
    match load_ignore_file_safe(file_path) {
        LoadedIgnoreFile::Missing => parent,
        LoadedIgnoreFile::Rules(rules) => {
            if rules.is_empty() {
                parent
            } else {
                Some(Arc::new(IgnoreLayer {
                    base,
                    rules,
                    parent,
                }))
            }
        }
        LoadedIgnoreFile::OpaqueFallback => Some(Arc::new(IgnoreLayer {
            base,
            rules: vec![DirIgnoreRule::NegateAll],
            parent,
        })),
    }
}

// ---------- Path & metadata helpers ----------

fn is_within_canonical_root(candidate: &Path, canonical_root: &Path) -> bool {
    candidate.starts_with(canonical_root)
}

// NTFS junctions (`mklink /J`) and mount points report is_dir() == true and
// is_symlink() == false, so the "canonical parent + genuine child directory"
// induction behind the lexical prefix check does not hold for them: an outward
// junction would be traversed outside containment_root. Treat every reparse
// point like a directory symlink instead.
#[cfg(windows)]
fn is_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_meta: &fs::Metadata) -> bool {
    false
}

fn rel_posix_under(child: &Path, base: &Path) -> Option<String> {
    let rel = child.strip_prefix(base).ok()?;
    let mut out = String::new();
    for comp in rel.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(os) => {
                let s = os.to_str()?;
                if !out.is_empty() {
                    out.push('/');
                }
                out.push_str(s);
            }
            _ => return None,
        }
    }
    Some(out)
}

#[cfg(unix)]
fn metadata_mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    use std::os::unix::fs::MetadataExt;
    let ms = (meta.mtime() as f64) * 1000.0 + (meta.mtime_nsec() as f64) / 1_000_000.0;
    if ms.is_finite() {
        Some(ms)
    } else {
        None
    }
}

#[cfg(not(unix))]
fn metadata_mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    let ms = crate::platform::system_time_to_ms(meta.modified().ok()?);
    if ms.is_finite() {
        Some(ms)
    } else {
        None
    }
}

fn needs_json_entry_line(rel_path: &str) -> bool {
    rel_path.starts_with('[')
        || rel_path.starts_with('{')
        || rel_path
            .bytes()
            .any(|b| b == b'\t' || b == b'\n' || b == b'\r')
}

fn format_entry_line(buf: &mut Vec<u8>, rel_path: &str, mtime_ms: Option<f64>) {
    if needs_json_entry_line(rel_path) {
        buf.push(b'[');
        let _ = write_json_str(buf, rel_path);
        buf.push(b',');
        match mtime_ms {
            Some(v) if v.is_finite() => {
                let _ = write_json_f64(buf, v);
            }
            _ => {
                buf.extend_from_slice(b"null");
            }
        }
        buf.extend_from_slice(b"]\n");
        return;
    }
    buf.extend_from_slice(rel_path.as_bytes());
    buf.push(b'\t');
    if let Some(v) = mtime_ms {
        if v.is_finite() {
            let _ = write_json_f64(buf, v);
        }
    }
    buf.push(b'\n');
}

fn write_done_frame<W: Write>(
    out: &mut W,
    truncated: bool,
    emitted: usize,
    escaped: bool,
) -> io::Result<()> {
    if escaped {
        writeln!(
            out,
            "{{\"version\":1,\"kind\":\"done\",\"truncated\":{},\"emitted\":{},\"escaped\":true}}",
            truncated, emitted
        )?;
    } else {
        writeln!(
            out,
            "{{\"version\":1,\"kind\":\"done\",\"truncated\":{},\"emitted\":{}}}",
            truncated, emitted
        )?;
    }
    out.flush()
}

fn write_unsupported_frame<W: Write>(out: &mut W, reason: &str) -> io::Result<()> {
    out.write_all(b"{\"version\":1,\"kind\":\"unsupported\",\"reason\":")?;
    write_json_str(out, reason)?;
    out.write_all(b"}\n")?;
    out.flush()
}

// ---------- Parallel contained walker ----------

struct DirWorkItem {
    abs_dir: PathBuf,
    rel_from_search: String,
    rel_from_project: Option<String>,
    depth: usize,
    git_ignore: Option<Arc<IgnoreLayer>>,
}

struct WalkQueue {
    dirs: VecDeque<DirWorkItem>,
    active_workers: usize,
    done: bool,
}

struct OutState<W: Write> {
    writer: BufWriter<W>,
    emitted: usize,
    truncated: bool,
    bytes_since_flush: usize,
    broken_pipe: bool,
    io_error: Option<io::Error>,
}

struct WalkShared<'a, W: Write> {
    canonical_root: Option<PathBuf>,
    respect_git_ignore: bool,
    root_ignore_chains: Vec<Arc<IgnoreLayer>>,
    skip_dir_names: HashSet<String>,
    max_depth: Option<usize>,
    max_entries: Option<usize>,
    fallback_on_dir_symlink: bool,
    queue_lock: Mutex<WalkQueue>,
    queue_cv: Condvar,
    out_lock: Mutex<OutState<W>>,
    stop_flag: AtomicBool,
    non_utf8: AtomicBool,
    dir_symlink_unsupported: AtomicBool,
    cancel: &'a AtomicBool,
}

impl<W: Write> WalkShared<'_, W> {
    #[inline]
    fn should_stop(&self) -> bool {
        self.stop_flag.load(Ordering::Relaxed) || self.cancel.load(Ordering::Relaxed)
    }

    fn signal_stop(&self) {
        self.stop_flag.store(true, Ordering::Release);
        self.queue_cv.notify_all();
    }

    fn emit_batch(&self, buf: &[u8], line_end_offsets: &[usize]) {
        if line_end_offsets.is_empty() || self.should_stop() {
            return;
        }
        let mut out = self.out_lock.lock().unwrap_or_else(|e| e.into_inner());
        if out.broken_pipe || out.io_error.is_some() || self.should_stop() {
            return;
        }

        let mut take_count = line_end_offsets.len();
        let mut hit_cap = false;
        if let Some(limit) = self.max_entries {
            if out.emitted >= limit {
                out.truncated = true;
                drop(out);
                self.signal_stop();
                return;
            }
            let remaining = limit - out.emitted;
            if take_count > remaining {
                take_count = remaining;
                hit_cap = true;
            }
        }

        let slice = if take_count == 0 {
            &[][..]
        } else {
            &buf[..line_end_offsets[take_count - 1]]
        };

        if !slice.is_empty() {
            if let Err(err) = out.writer.write_all(slice) {
                if err.kind() == io::ErrorKind::BrokenPipe {
                    out.broken_pipe = true;
                } else {
                    out.io_error = Some(err);
                }
                drop(out);
                self.signal_stop();
                return;
            }
            out.emitted += take_count;
            out.bytes_since_flush += slice.len();
        }

        if hit_cap {
            out.truncated = true;
            let _ = out.writer.flush();
            drop(out);
            self.signal_stop();
            return;
        }

        if out.bytes_since_flush >= STREAM_FLUSH_THRESHOLD_BYTES {
            out.bytes_since_flush = 0;
            if let Err(err) = out.writer.flush() {
                if err.kind() == io::ErrorKind::BrokenPipe {
                    out.broken_pipe = true;
                } else {
                    out.io_error = Some(err);
                }
                drop(out);
                self.signal_stop();
            }
        }
    }
}

fn initialize_ignore_chains(
    canonical_project_root: &Path,
    rel_search_from_project: &str,
    respect_git_ignore: bool,
    ignore_files: &[String],
) -> Result<(Option<Arc<IgnoreLayer>>, Vec<Arc<IgnoreLayer>>), ()> {
    // Build independent root-level ignore file chains (`.qwenignore`, custom ignore files).
    let mut root_chains: Vec<Arc<IgnoreLayer>> = Vec::with_capacity(ignore_files.len());
    for ignore_path_str in ignore_files {
        let p = Path::new(ignore_path_str);
        if let Some(layer) = build_layer_from_file(String::new(), p, None) {
            root_chains.push(layer);
        }
    }

    // Build git ignore chain: `.git`, `.git/info/exclude`, then each ancestor
    // `.gitignore` along `project_root ..= search_dir`.
    let mut git_chain: Option<Arc<IgnoreLayer>> = None;
    if respect_git_ignore {
        let mut base_rules = vec![DirIgnoreRule::UnanchoredSeg {
            negated: false,
            pattern: ".git".to_string(),
        }];
        let exclude_path = canonical_project_root
            .join(".git")
            .join("info")
            .join("exclude");
        match load_ignore_file_safe(&exclude_path) {
            LoadedIgnoreFile::Missing => {}
            LoadedIgnoreFile::Rules(r) => base_rules.extend(r),
            LoadedIgnoreFile::OpaqueFallback => base_rules.push(DirIgnoreRule::NegateAll),
        }
        git_chain = Some(Arc::new(IgnoreLayer {
            base: String::new(),
            rules: base_rules,
            parent: None,
        }));
        git_chain = build_layer_from_file(
            String::new(),
            &canonical_project_root.join(".gitignore"),
            git_chain,
        );
    }

    // Walk ancestor directories from `project_root` down to `search_dir`.
    if !rel_search_from_project.is_empty() {
        let mut cur_abs = canonical_project_root.to_path_buf();
        let mut cur_rel = String::new();
        for seg in rel_search_from_project.split('/') {
            cur_abs.push(seg);
            if !cur_rel.is_empty() {
                cur_rel.push('/');
            }
            cur_rel.push_str(seg);

            // If any ancestor (or `search_dir` itself) is already ignored by
            // parent rules, git/FileDiscoveryService ignores everything beneath it.
            if should_prune_dir(&cur_rel, git_chain.as_ref(), &root_chains) {
                return Err(());
            }

            if respect_git_ignore {
                git_chain = build_layer_from_file(
                    cur_rel.clone(),
                    &cur_abs.join(".gitignore"),
                    git_chain,
                );
            }
        }
    }

    Ok((git_chain, root_chains))
}

fn process_dir_item<W: Write>(
    shared: &WalkShared<'_, W>,
    item: DirWorkItem,
    local_buf: &mut Vec<u8>,
    local_offsets: &mut Vec<usize>,
    child_dirs: &mut Vec<DirWorkItem>,
) {
    if shared.should_stop() {
        return;
    }

    let read_dir = match fs::read_dir(&item.abs_dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    // Load nested `.gitignore` for directories deeper than `search_dir`
    // (ancestors up to `search_dir` were preloaded during initialization).
    let git_layer = if shared.respect_git_ignore && item.depth > 1 {
        if let Some(ref proj_rel) = item.rel_from_project {
            build_layer_from_file(
                proj_rel.clone(),
                &item.abs_dir.join(".gitignore"),
                item.git_ignore.clone(),
            )
        } else {
            item.git_ignore.clone()
        }
    } else {
        item.git_ignore.clone()
    };

    let can_descend = match shared.max_depth {
        Some(max_d) => item.depth < max_d,
        None => true,
    };

    local_buf.clear();
    local_offsets.clear();
    child_dirs.clear();

    for entry_res in read_dir {
        if shared.should_stop() {
            return;
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        let os_name = entry.file_name();
        let Some(name_str) = os_name.to_str() else {
            shared.non_utf8.store(true, Ordering::Release);
            shared.signal_stop();
            return;
        };

        let entry_path = item.abs_dir.join(&os_name);
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        let ft = meta.file_type();

        if ft.is_dir() && !ft.is_symlink() && !is_reparse_point(&meta) {
            if !can_descend {
                continue;
            }
            if shared.skip_dir_names.contains(name_str) {
                continue;
            }
            let child_proj_rel = item.rel_from_project.as_ref().map(|p| {
                if p.is_empty() {
                    name_str.to_string()
                } else {
                    format!("{}/{}", p, name_str)
                }
            });
            if let Some(ref p_rel) = child_proj_rel {
                if should_prune_dir(p_rel, git_layer.as_ref(), &shared.root_ignore_chains) {
                    continue;
                }
            }

            let next_abs = if let Some(ref root) = shared.canonical_root {
                // entry_path is already canonical by induction: the root is
                // canonicalized once and each descended child is a genuine
                // directory joined onto a canonical parent. The prefix check
                // alone preserves containment; re-resolving every component
                // would cost O(depth) extra syscalls per directory.
                if !is_within_canonical_root(&entry_path, root) {
                    continue;
                }
                entry_path
            } else {
                entry_path
            };

            let child_search_rel = if item.rel_from_search.is_empty() {
                name_str.to_string()
            } else {
                format!("{}/{}", item.rel_from_search, name_str)
            };

            child_dirs.push(DirWorkItem {
                abs_dir: next_abs,
                rel_from_search: child_search_rel,
                rel_from_project: child_proj_rel,
                depth: item.depth + 1,
                git_ignore: git_layer.clone(),
            });
        } else {
            if shared.fallback_on_dir_symlink
                && (ft.is_symlink() || is_reparse_point(&meta))
                && fs::metadata(&entry_path).map(|m| m.is_dir()).unwrap_or(false)
            {
                let needs_fallback = match shared.canonical_root.as_ref() {
                    Some(root) => fs::canonicalize(&entry_path)
                        .map(|real| is_within_canonical_root(&real, root))
                        .unwrap_or(false),
                    None => true,
                };
                if needs_fallback {
                    shared
                        .dir_symlink_unsupported
                        .store(true, Ordering::Release);
                    shared.signal_stop();
                    return;
                }
            }

            // Regular file, symlink (including outward/dangling), or other
            // non-directory entry inside an already-verified parent directory.
            let rel_path = if item.rel_from_search.is_empty() {
                name_str.to_string()
            } else {
                format!("{}/{}", item.rel_from_search, name_str)
            };
            let mtime_ms = metadata_mtime_ms(&meta);
            format_entry_line(local_buf, &rel_path, mtime_ms);
            local_offsets.push(local_buf.len());
            if local_buf.len() >= STREAM_FLUSH_THRESHOLD_BYTES {
                shared.emit_batch(local_buf, local_offsets);
                local_buf.clear();
                local_offsets.clear();
                if shared.should_stop() {
                    return;
                }
            }
        }
    }

    if !local_offsets.is_empty() {
        shared.emit_batch(local_buf, local_offsets);
    }
}

pub(crate) fn walk_contained_to_writer<W: Write + Send>(
    args: &WalkContainedArgs,
    threads: usize,
    sink: W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(OUT_BUF_CAPACITY, sink);

    if cancel.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "walk-contained cancelled",
        ));
    }

    // 1. Canonicalize containment root if provided.
    let canonical_root = match args.containment_root.as_deref() {
        Some(raw_root) => match fs::canonicalize(raw_root) {
            Ok(p) => Some(p),
            Err(_) => {
                // Unresolvable containment root: fail-closed with zero entries.
                return write_done_frame(&mut out, false, 0, false);
            }
        },
        None => None,
    };

    // 2. Canonicalize search_dir and enforce root containment before any read.
    let canonical_search = match fs::canonicalize(&args.search_dir) {
        Ok(p) => p,
        Err(_) => {
            return write_done_frame(&mut out, false, 0, false);
        }
    };
    if !fs::metadata(&canonical_search)
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return write_done_frame(&mut out, false, 0, false);
    }

    if let Some(ref root) = canonical_root {
        if !is_within_canonical_root(&canonical_search, root) {
            return write_done_frame(&mut out, false, 0, true);
        }
    }

    if args.max_depth == Some(0) {
        return write_done_frame(&mut out, false, 0, false);
    }

    // 3. Initialize ignore chains when search_dir resides within project_root.
    let mut initial_git_ignore: Option<Arc<IgnoreLayer>> = None;
    let mut root_ignore_chains: Vec<Arc<IgnoreLayer>> = Vec::new();
    let mut rel_search_from_project: Option<String> = None;

    if let Some(ref proj_raw) = args.project_root {
        if let Ok(canonical_proj) = fs::canonicalize(proj_raw) {
            if let Some(rel) = rel_posix_under(&canonical_search, &canonical_proj) {
                match initialize_ignore_chains(
                    &canonical_proj,
                    &rel,
                    args.respect_git_ignore,
                    &args.ignore_files,
                ) {
                    Ok((git_chain, root_chains)) => {
                        initial_git_ignore = git_chain;
                        root_ignore_chains = root_chains;
                        rel_search_from_project = Some(rel);
                    }
                    Err(()) => {
                        // Search dir (or one of its ancestors within project_root)
                        // is already ignored by ignore rules.
                        return write_done_frame(&mut out, false, 0, false);
                    }
                }
            }
        }
    }

    let mut initial_dirs = VecDeque::new();
    initial_dirs.push_back(DirWorkItem {
        abs_dir: canonical_search,
        rel_from_search: String::new(),
        rel_from_project: rel_search_from_project,
        depth: 1,
        git_ignore: initial_git_ignore,
    });

    let skip_dir_names: HashSet<String> = args.skip_dir_names.iter().cloned().collect();
    let shared = WalkShared {
        canonical_root,
        respect_git_ignore: args.respect_git_ignore,
        root_ignore_chains,
        skip_dir_names,
        max_depth: args.max_depth,
        max_entries: args.max_entries,
        fallback_on_dir_symlink: args.fallback_on_dir_symlink,
        queue_lock: Mutex::new(WalkQueue {
            dirs: initial_dirs,
            active_workers: 0,
            done: false,
        }),
        queue_cv: Condvar::new(),
        out_lock: Mutex::new(OutState {
            writer: out,
            emitted: 0,
            truncated: false,
            bytes_since_flush: 0,
            broken_pipe: false,
            io_error: None,
        }),
        stop_flag: AtomicBool::new(false),
        non_utf8: AtomicBool::new(false),
        dir_symlink_unsupported: AtomicBool::new(false),
        cancel,
    };

    let worker_count = if args.max_depth == Some(1) {
        1
    } else {
        threads.clamp(1, 32)
    };

    parallel_workers(worker_count, || {
        let mut local_buf: Vec<u8> = Vec::with_capacity(8 * 1024);
        let mut local_offsets: Vec<usize> = Vec::with_capacity(128);
        let mut child_dirs: Vec<DirWorkItem> = Vec::with_capacity(32);

        loop {
            if shared.should_stop() {
                break;
            }
            let maybe_item = {
                let mut q = shared.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if shared.should_stop() || q.done {
                        break None;
                    }
                    if let Some(item) = q.dirs.pop_front() {
                        q.active_workers += 1;
                        break Some(item);
                    }
                    if q.active_workers == 0 {
                        q.done = true;
                        shared.queue_cv.notify_all();
                        break None;
                    }
                    let (guard, _) = shared
                        .queue_cv
                        .wait_timeout(q, Duration::from_millis(IDLE_WAIT_POLL_MS))
                        .unwrap_or_else(|e| e.into_inner());
                    q = guard;
                }
            };

            let Some(item) = maybe_item else {
                break;
            };

            process_dir_item(
                &shared,
                item,
                &mut local_buf,
                &mut local_offsets,
                &mut child_dirs,
            );

            {
                let mut q = shared.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                q.active_workers -= 1;
                if !shared.should_stop() && !child_dirs.is_empty() {
                    let pushed = child_dirs.len();
                    for child in child_dirs.drain(..) {
                        q.dirs.push_back(child);
                    }
                    if pushed == 1 {
                        shared.queue_cv.notify_one();
                    } else {
                        shared.queue_cv.notify_all();
                    }
                } else {
                    child_dirs.clear();
                    if q.dirs.is_empty() && q.active_workers == 0 {
                        q.done = true;
                        shared.queue_cv.notify_all();
                    }
                }
            }
        }
    });

    let mut out_state = shared.out_lock.into_inner().unwrap_or_else(|e| e.into_inner());
    if let Some(err) = out_state.io_error {
        return Err(err);
    }
    if out_state.broken_pipe || cancel.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "walk-contained cancelled",
        ));
    }
    if shared.non_utf8.load(Ordering::Acquire) {
        return write_unsupported_frame(&mut out_state.writer, "non_utf8_path");
    }
    if shared.dir_symlink_unsupported.load(Ordering::Acquire) {
        return write_unsupported_frame(&mut out_state.writer, "dir_symlink");
    }

    write_done_frame(
        &mut out_state.writer,
        out_state.truncated,
        out_state.emitted,
        false,
    )
}

pub(crate) fn cmd_walk_contained(args: &WalkContainedArgs, threads: usize) -> io::Result<()> {
    let cancel = AtomicBool::new(false);
    walk_contained_to_writer(args, threads, io::stdout(), &cancel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "qwen-walk-contained-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn join(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn run_walk(args: &WalkContainedArgs, threads: usize) -> (Vec<String>, String) {
        let mut buf = Vec::new();
        let cancel = AtomicBool::new(false);
        walk_contained_to_writer(args, threads, &mut buf, &cancel).unwrap();
        let text = String::from_utf8(buf).unwrap();
        let mut entries = Vec::new();
        let mut tail = String::new();
        for line in text.lines() {
            if line.starts_with('[') {
                // Parse first element JSON string
                let mut parser = crate::json::JsonParser::new(&line.as_bytes()[1..]);
                let rel = parser.parse_string().unwrap();
                entries.push(rel);
            } else if line.starts_with('{') {
                tail = line.to_string();
            } else if let Some((rel, _)) = line.rsplit_once('\t') {
                entries.push(rel.to_string());
            }
        }
        entries.sort();
        (entries, tail)
    }

    fn base_args(search_dir: &Path, containment_root: Option<&Path>) -> WalkContainedArgs {
        WalkContainedArgs {
            search_dir: search_dir.to_string_lossy().into_owned(),
            containment_root: containment_root.map(|p| p.to_string_lossy().into_owned()),
            project_root: None,
            respect_git_ignore: false,
            ignore_files: Vec::new(),
            skip_dir_names: Vec::new(),
            max_depth: None,
            max_entries: None,
            threads: None,
            fallback_on_dir_symlink: false,
        }
    }

    #[test]
    fn parse_args_validates_required_and_optional_flags() {
        assert!(parse_walk_contained_args(&[]).is_err());
        assert!(parse_walk_contained_args(&[
            "--search-dir".into(),
            "/tmp/a".into(),
            "--respect-git-ignore".into(),
        ])
        .is_err());
        assert!(parse_walk_contained_args(&[
            "--search-dir".into(),
            "/tmp/a".into(),
            "--skip-dir-name".into(),
            "a/b".into(),
        ])
        .is_err());

        let parsed = parse_walk_contained_args(&[
            "--search-dir".into(),
            "/tmp/a".into(),
            "--containment-root".into(),
            "/tmp".into(),
            "--project-root".into(),
            "/tmp".into(),
            "--respect-git-ignore".into(),
            "--ignore-file".into(),
            "/tmp/.qwenignore".into(),
            "--skip-dir-name".into(),
            ".git".into(),
            "--max-depth".into(),
            "3".into(),
            "--max-entries".into(),
            "500".into(),
            "--threads".into(),
            "4".into(),
        ])
        .unwrap();
        assert_eq!(parsed.search_dir, "/tmp/a");
        assert_eq!(parsed.containment_root.as_deref(), Some("/tmp"));
        assert_eq!(parsed.project_root.as_deref(), Some("/tmp"));
        assert!(parsed.respect_git_ignore);
        assert_eq!(parsed.ignore_files, vec!["/tmp/.qwenignore"]);
        assert_eq!(parsed.skip_dir_names, vec![".git"]);
        assert_eq!(parsed.max_depth, Some(3));
        assert_eq!(parsed.max_entries, Some(500));
        assert_eq!(parsed.threads, Some(4));
    }

    #[test]
    fn parse_args_sets_fallback_on_dir_symlink_flag() {
        let default =
            parse_walk_contained_args(&["--search-dir".into(), "/tmp/a".into()]).unwrap();
        assert!(!default.fallback_on_dir_symlink);

        let flagged = parse_walk_contained_args(&[
            "--search-dir".into(),
            "/tmp/a".into(),
            "--fallback-on-dir-symlink".into(),
        ])
        .unwrap();
        assert!(flagged.fallback_on_dir_symlink);
    }

    #[test]
    fn walks_nested_directories_and_enforces_depth_and_entry_limits() {
        let dir = TestDir::new("nested-limits");
        write_file(&dir.join("root.txt"), "r");
        write_file(&dir.join("a/one.ts"), "1");
        write_file(&dir.join("a/b/two.ts"), "2");
        write_file(&dir.join("a/b/c/three.ts"), "3");

        let (all, tail) = run_walk(&base_args(&dir.0, Some(&dir.0)), 4);
        assert_eq!(all, vec!["a/b/c/three.ts", "a/b/two.ts", "a/one.ts", "root.txt"]);
        assert!(tail.contains("\"truncated\":false"), "{tail}");
        assert!(tail.contains("\"emitted\":4"), "{tail}");

        // Special filenames starting with `[` or `{` or containing tabs stay unambiguous via JSON fallback.
        write_file(&dir.join("[id].tsx"), "bracket");
        write_file(&dir.join("{slug}.ts"), "brace");
        let (special_all, special_tail) = run_walk(&base_args(&dir.0, Some(&dir.0)), 2);
        assert!(special_tail.contains("\"emitted\":6"), "{special_tail}");
        assert!(special_all.contains(&"[id].tsx".to_string()));
        assert!(special_all.contains(&"{slug}.ts".to_string()));
        let _ = fs::remove_file(dir.join("[id].tsx"));
        let _ = fs::remove_file(dir.join("{slug}.ts"));

        let mut d1 = base_args(&dir.0, Some(&dir.0));
        d1.max_depth = Some(1);
        let (entries_d1, tail_d1) = run_walk(&d1, 2);
        assert_eq!(entries_d1, vec!["root.txt"]);
        assert!(tail_d1.contains("\"truncated\":false"), "{tail_d1}");

        let mut d2 = base_args(&dir.0, Some(&dir.0));
        d2.max_depth = Some(2);
        let (entries_d2, _) = run_walk(&d2, 2);
        assert_eq!(entries_d2, vec!["a/one.ts", "root.txt"]);

        let mut capped = base_args(&dir.0, Some(&dir.0));
        capped.max_entries = Some(2);
        let (entries_cap, tail_cap) = run_walk(&capped, 2);
        assert_eq!(entries_cap.len(), 2);
        assert!(tail_cap.contains("\"truncated\":true"), "{tail_cap}");
        assert!(tail_cap.contains("\"emitted\":2"), "{tail_cap}");

        let mut exact_cap = base_args(&dir.0, Some(&dir.0));
        exact_cap.max_entries = Some(4);
        let (entries_exact, tail_exact) = run_walk(&exact_cap, 1);
        assert_eq!(entries_exact.len(), 4);
        assert!(tail_exact.contains("\"truncated\":false"), "{tail_exact}");
    }

    #[test]
    fn enforces_containment_root_rejects_escape_and_never_follows_dir_symlinks() {
        let tmp = TestDir::new("containment");
        let session = tmp.join("session");
        let outside = tmp.join("outside");
        write_file(&session.join("src/index.ts"), "mine");
        write_file(&outside.join("secret.txt"), "secret");
        write_file(&outside.join("sub/deep.txt"), "deep");

        // Escape: search_dir outside containment_root emits nothing and marks escaped.
        let (escaped_entries, escaped_tail) = run_walk(&base_args(&outside, Some(&session)), 2);
        assert!(escaped_entries.is_empty());
        assert!(escaped_tail.contains("\"escaped\":true"), "{escaped_tail}");

        // Sibling prefix collision (`/session-2` vs `/session`) must not bypass root.
        let sibling_prefix = tmp.join("session-2");
        write_file(&sibling_prefix.join("leak.txt"), "leak");
        let (sib_entries, sib_tail) = run_walk(&base_args(&sibling_prefix, Some(&session)), 2);
        assert!(sib_entries.is_empty());
        assert!(sib_tail.contains("\"escaped\":true"), "{sib_tail}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // Outward directory symlink: listed itself, never descended into.
            symlink(&outside, session.join("peek")).unwrap();
            // Outward file symlink (like venv bin/python): listed itself.
            symlink(outside.join("secret.txt"), session.join("bin_python")).unwrap();
            // Inward directory symlink loop: listed itself, never looped into.
            symlink(&session, session.join("loop_self")).unwrap();
            // Dangling symlink: listed itself.
            symlink(session.join("does-not-exist"), session.join("dangling")).unwrap();

            let (entries, tail) = run_walk(&base_args(&session, Some(&session)), 4);
            assert!(tail.contains("\"truncated\":false"), "{tail}");
            assert_eq!(
                entries,
                vec!["bin_python", "dangling", "loop_self", "peek", "src/index.ts"]
            );
            assert!(!entries.iter().any(|e| e.contains("secret.txt")));
            assert!(!entries.iter().any(|e| e.contains("deep.txt")));

            // Searching directly inside an outward symlink escapes containment_root.
            let (peek_entries, peek_tail) =
                run_walk(&base_args(&session.join("peek"), Some(&session)), 2);
            assert!(peek_entries.is_empty());
            assert!(peek_tail.contains("\"escaped\":true"), "{peek_tail}");
        }
    }

    #[test]
    fn prunes_git_and_qwen_ignored_dirs_while_respecting_negations_and_nested_gitignore() {
        let dir = TestDir::new("ignore-prune");
        fs::create_dir_all(dir.join(".git/info")).unwrap();
        write_file(&dir.join(".git/HEAD"), "ref: refs/heads/main\n");
        write_file(
            &dir.join(".gitignore"),
            concat!(
                "node_modules\n",
                "dist/\n",
                ".qwen/*\n",
                "!.qwen/skills/\n",
                ".qwen/skills/auto-skill-*/\n",
                "**/.gemini/\n",
                "!/.gemini/\n",
                "build/\n",
            ),
        );
        write_file(&dir.join(".qwenignore"), "secret_dir/\n");

        // Nested `.gitignore` un-ignoring `build/` inside `packages/a/`
        write_file(&dir.join("packages/a/.gitignore"), "!build/\n");

        write_file(&dir.join("node_modules/pkg/index.js"), "nm");
        write_file(&dir.join("dist/bundle.js"), "dist");
        write_file(&dir.join("secret_dir/key.txt"), "qwenignored");
        write_file(&dir.join(".qwen/tmp/cache.txt"), "tmp");
        write_file(&dir.join(".qwen/skills/good/SKILL.md"), "good");
        write_file(&dir.join(".qwen/skills/auto-skill-1/SKILL.md"), "auto");
        write_file(&dir.join(".gemini/config.yaml"), "root-gemini");
        write_file(&dir.join("sub/.gemini/nested.yaml"), "nested-gemini");
        write_file(&dir.join("build/root.o"), "ignored-build");
        write_file(&dir.join("packages/a/build/keep.ts"), "unignored-build");
        write_file(&dir.join("src/app.ts"), "app");

        let mut args = base_args(&dir.0, Some(&dir.0));
        args.project_root = Some(dir.0.to_string_lossy().into_owned());
        args.respect_git_ignore = true;
        args.ignore_files = vec![dir.join(".qwenignore").to_string_lossy().into_owned()];

        let (entries, tail) = run_walk(&args, 4);
        assert!(tail.contains("\"truncated\":false"), "{tail}");
        assert!(entries.contains(&"src/app.ts".to_string()), "{entries:?}");
        assert!(
            entries.contains(&".qwen/skills/good/SKILL.md".to_string()),
            "{entries:?}"
        );
        assert!(
            entries.contains(&".gemini/config.yaml".to_string()),
            "{entries:?}"
        );
        assert!(
            entries.contains(&"packages/a/build/keep.ts".to_string()),
            "{entries:?}"
        );

        for pruned in [
            ".git/HEAD",
            "node_modules/pkg/index.js",
            "dist/bundle.js",
            "secret_dir/key.txt",
            ".qwen/tmp/cache.txt",
            ".qwen/skills/auto-skill-1/SKILL.md",
            "sub/.gemini/nested.yaml",
            "build/root.o",
        ] {
            assert!(
                !entries.iter().any(|e| e == pruned),
                "expected {pruned} to be pruned, got {entries:?}"
            );
        }
    }

    #[test]
    fn conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules() {
        let dir = TestDir::new("soundness");
        fs::create_dir_all(dir.join(".git")).unwrap();
        // Positive rules with character classes (`[!a]` diverges between git and
        // JS `ignore@7`), backslash escapes, tabs or non-ASCII bytes must never
        // prune positively; a negated unsafe rule clears all prior pruning
        // (NegateAll). Each kept directory below would be pruned if its rule
        // were interpreted literally, so survival pins the fail-open guard.
        write_file(
            &dir.join(".gitignore"),
            "[!a]dir/\na[*]b/\ntab\tdir/\nfoo/\n!foo\\/\nbuild/\n",
        );
        write_file(&dir.join("bdir/keep.ts"), "k");
        write_file(&dir.join("a[x]b/f.ts"), "f");
        write_file(&dir.join("foo/keep.ts"), "k2");
        write_file(&dir.join("build/root.o"), "pruned");
        // A negated non-ASCII rule in a nested `.gitignore` fails open to
        // NegateAll, clearing the root `build/` pruning for `packages/a/build`.
        write_file(&dir.join("packages/a/.gitignore"), "!数据/\n");
        write_file(&dir.join("packages/a/build/keep.ts"), "keep");
        // A literal tab (0x09) is forbidden in Windows filenames, so the
        // tab-named directory that pins the tab fail-open branch is Unix-only;
        // the tab rule itself still fails open on every platform.
        #[cfg(unix)]
        write_file(&dir.join("tab\tdir/keep.ts"), "t");
        #[cfg(unix)]
        let kept = [
            "bdir/keep.ts",
            "a[x]b/f.ts",
            "tab\tdir/keep.ts",
            "foo/keep.ts",
            "packages/a/build/keep.ts",
        ];
        #[cfg(not(unix))]
        let kept = [
            "bdir/keep.ts",
            "a[x]b/f.ts",
            "foo/keep.ts",
            "packages/a/build/keep.ts",
        ];

        let mut args = base_args(&dir.0, Some(&dir.0));
        args.project_root = Some(dir.0.to_string_lossy().into_owned());
        args.respect_git_ignore = true;

        let (entries, _) = run_walk(&args, 2);
        for kept in kept {
            assert!(
                entries.contains(&kept.to_string()),
                "expected {kept} to fail open, got {entries:?}"
            );
        }
        assert!(
            !entries.iter().any(|e| e == "build/root.o"),
            "root build/ must stay pruned, got {entries:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_nested_gitignore_fails_open_and_keeps_root_ignored_build() {
        use std::os::unix::fs::symlink;

        let dir = TestDir::new("opaque-gitignore");
        fs::create_dir_all(dir.join(".git")).unwrap();
        write_file(&dir.join(".gitignore"), "build/\n");
        // `packages/a/.gitignore` is a symlink whose target un-ignores `build/`.
        // Rust refuses to follow it (OpaqueFallback -> NegateAll), clearing the
        // root `build/` pruning so `packages/a/build` survives. Treating the
        // symlink as Missing would over-prune keep.ts, which the TypeScript
        // post-filter cannot recover.
        let outside = TestDir::new("opaque-gitignore-target");
        write_file(&outside.join("ignore-target"), "!build/\n");
        fs::create_dir_all(dir.join("packages/a")).unwrap();
        symlink(
            outside.join("ignore-target"),
            dir.join("packages/a/.gitignore"),
        )
        .unwrap();
        write_file(&dir.join("packages/a/build/keep.ts"), "keep");
        write_file(&dir.join("build/root.o"), "pruned");

        let mut args = base_args(&dir.0, Some(&dir.0));
        args.project_root = Some(dir.0.to_string_lossy().into_owned());
        args.respect_git_ignore = true;

        let (entries, _) = run_walk(&args, 2);
        assert!(
            entries.contains(&"packages/a/build/keep.ts".to_string()),
            "symlinked .gitignore must fail open, got {entries:?}"
        );
        assert!(
            !entries.iter().any(|e| e == "build/root.o"),
            "root build/ must stay pruned, got {entries:?}"
        );
    }

    #[test]
    fn trailing_globstar_requires_at_least_one_segment_for_nested_negation() {
        let dir = TestDir::new("trailing-globstar");
        fs::create_dir_all(dir.join(".git")).unwrap();
        // `only/**` ignores children of `only/`, not `only/` itself, so nested
        // `only/.gitignore` `!keep.ts` remains reachable.
        write_file(&dir.join(".gitignore"), "only/**\n");
        write_file(&dir.join("only/.gitignore"), "!keep.ts\n");
        write_file(&dir.join("only/keep.ts"), "k");
        write_file(&dir.join("only/drop.ts"), "d");

        let mut args = base_args(&dir.0, Some(&dir.0));
        args.project_root = Some(dir.0.to_string_lossy().into_owned());
        args.respect_git_ignore = true;

        let (entries, _) = run_walk(&args, 2);
        assert!(
            entries.contains(&"only/keep.ts".to_string()),
            "expected only/ not to be pruned by only/**, got {entries:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn fallback_on_dir_symlink_signals_unsupported_only_when_traversal_needed() {
        use std::os::unix::fs::symlink;

        let outside = TestDir::new("dir-sym-outside");
        write_file(&outside.join("secret.txt"), "secret");

        // Contained with outward dir symlink + file symlink + dangling symlink:
        // none can be legitimately descended under containmentRoot, so no fallback.
        let outward_only = TestDir::new("dir-sym-outward");
        write_file(&outward_only.join("a.ts"), "a");
        symlink(&outside.0, outward_only.join("peek")).unwrap();
        symlink(outside.join("secret.txt"), outward_only.join("file_link")).unwrap();
        symlink(outside.join("missing"), outward_only.join("dangling")).unwrap();

        let mut args_contained = base_args(&outward_only.0, Some(&outward_only.0));
        args_contained.fallback_on_dir_symlink = true;
        let (entries, tail) = run_walk(&args_contained, 2);
        assert!(tail.contains("\"kind\":\"done\""), "expected done, got {tail}");
        assert!(entries.contains(&"a.ts".to_string()), "{entries:?}");
        assert!(entries.contains(&"peek".to_string()), "{entries:?}");

        // Without containmentRoot, outward dir symlink CAN be entered by JS glob.
        let mut args_uncontained = base_args(&outward_only.0, None);
        args_uncontained.fallback_on_dir_symlink = true;
        let (_, tail_uncontained) = run_walk(&args_uncontained, 2);
        assert!(
            tail_uncontained.contains("\"kind\":\"unsupported\"")
                && tail_uncontained.contains("dir_symlink"),
            "expected dir_symlink unsupported in uncontained mode, got {tail_uncontained}"
        );

        // Under containmentRoot, inward dir symlink CAN be entered by JS glob.
        let inward = TestDir::new("dir-sym-inward");
        write_file(&inward.join("real/index.ts"), "idx");
        symlink(inward.join("real"), inward.join("inlink")).unwrap();
        let mut args_inward = base_args(&inward.0, Some(&inward.0));
        args_inward.fallback_on_dir_symlink = true;
        let (_, tail_inward) = run_walk(&args_inward, 2);
        assert!(
            tail_inward.contains("\"kind\":\"unsupported\"")
                && tail_inward.contains("dir_symlink"),
            "expected dir_symlink unsupported for inward dir symlink, got {tail_inward}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn zz_temp_diag_junction_metadata() {
        let outside = TestDir::new("diag-outside");
        let ws = TestDir::new("diag-ws");
        let link = ws.join("peek");
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside.0)
            .status()
            .unwrap();
        assert!(st.success());
        let meta = fs::symlink_metadata(&link).unwrap();
        use std::os::windows::fs::MetadataExt;
        panic!(
            "DIAG is_dir={} is_symlink={} attrs={:#x}",
            meta.is_dir(),
            meta.file_type().is_symlink(),
            meta.file_attributes()
        );
    }

    #[cfg(windows)]
    #[test]
    fn ntfs_junction_is_not_traversed_as_a_canonical_directory() {
        let outside = TestDir::new("junction-outside");
        write_file(&outside.join("secret.txt"), "secret");

        let workspace = TestDir::new("junction-workspace");
        write_file(&workspace.join("a.ts"), "a");
        let link = workspace.join("peek");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside.0)
            .status()
            .expect("mklink /J must be runnable");
        assert!(status.success(), "mklink /J failed");

        // Contained: the junction reports is_dir() && !is_symlink(), so it must
        // not be descended — otherwise the lexical prefix check lets it escape.
        let mut args_contained = base_args(&workspace.0, Some(&workspace.0));
        args_contained.fallback_on_dir_symlink = true;
        let (entries, tail) = run_walk(&args_contained, 2);
        assert!(tail.contains("\"kind\":\"done\""), "expected done, got {tail}");
        assert!(entries.contains(&"a.ts".to_string()), "{entries:?}");
        assert!(
            !entries.iter().any(|e| e.contains("secret.txt")),
            "junction escaped containment: {entries:?}"
        );

        // Uncontained: JS glob can enter it, so the helper must hand back.
        let mut args_uncontained = base_args(&workspace.0, None);
        args_uncontained.fallback_on_dir_symlink = true;
        let (_, tail_uncontained) = run_walk(&args_uncontained, 2);
        assert!(
            tail_uncontained.contains("\"kind\":\"unsupported\"")
                && tail_uncontained.contains("dir_symlink"),
            "expected dir_symlink unsupported for junction, got {tail_uncontained}"
        );
    }

    #[test]
    fn stops_promptly_on_cancel_without_writing_done_frame() {
        let dir = TestDir::new("cancel");
        for i in 0..20 {
            write_file(&dir.join(&format!("d{i}/f.txt")), "x");
        }
        let args = base_args(&dir.0, Some(&dir.0));
        let cancel = AtomicBool::new(true);
        let mut buf = Vec::new();
        let err = walk_contained_to_writer(&args, 2, &mut buf, &cancel).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
        assert!(!String::from_utf8_lossy(&buf).contains("\"kind\":\"done\""));
    }

    #[cfg(unix)]
    #[test]
    fn skips_unreadable_subdir_and_signals_unsupported_on_non_utf8_entry() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("unix-edge");
        write_file(&dir.join("ok/a.ts"), "ok");
        let locked = dir.join("locked");
        write_file(&locked.join("hidden.ts"), "h");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let (entries, tail) = run_walk(&base_args(&dir.0, Some(&dir.0)), 2);
        let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));
        assert!(tail.contains("\"truncated\":false"), "{tail}");
        assert!(entries.contains(&"ok/a.ts".to_string()));

        // Non-UTF-8 entry name triggers unsupported fallback frame.
        let bad_dir = TestDir::new("non-utf8");
        let bad_name = std::ffi::OsStr::from_bytes(b"bad-\xff.ts");
        if fs::write(bad_dir.0.join(bad_name), "x").is_ok() {
            let mut buf = Vec::new();
            let cancel = AtomicBool::new(false);
            walk_contained_to_writer(
                &base_args(&bad_dir.0, Some(&bad_dir.0)),
                2,
                &mut buf,
                &cancel,
            )
            .unwrap();
            let out = String::from_utf8(buf).unwrap();
            assert!(
                out.contains("\"kind\":\"unsupported\"") && out.contains("non_utf8_path"),
                "expected unsupported frame for non-UTF-8 path, got: {out}"
            );
        }
    }
}
