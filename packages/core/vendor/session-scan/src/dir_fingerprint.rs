// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::AtomicBool;

pub(crate) const DEFAULT_DIR_FINGERPRINT_MAX_FILES: usize = 50_000;

#[cfg(unix)]
use crate::json::write_json_str;
#[cfg(unix)]
use crate::thread_pool::parallel_workers;

/// Byte-level mirror of `isSessionCatalogRelevantFilename`. Runs before UTF-8
/// validation so an unrelated non-UTF-8 name cannot disable the whole offload.
#[cfg(unix)]
fn is_catalog_relevant_bytes(name: &[u8]) -> bool {
    if name.ends_with(b".ledger.jsonl") {
        return false;
    }
    name.ends_with(b".jsonl") || name.ends_with(b".title.json")
}

#[cfg(unix)]
fn unix_timespec_to_ms(secs: i64, nsecs: i64) -> f64 {
    (secs as f64) * 1000.0 + (nsecs as f64) / 1_000_000.0
}

#[cfg(unix)]
struct DirFingerprintEntry {
    name: String,
    ino: u64,
    size: u64,
    mtime_ms: f64,
    ctime_ms: f64,
}

#[cfg(unix)]
fn write_dir_state_simple<W: Write>(
    out: &mut W,
    kind: &str,
    identity: Option<(u64, u64)>,
) -> io::Result<()> {
    match identity {
        Some((dev, ino)) => writeln!(
            out,
            "{{\"version\":1,\"kind\":\"{}\",\"dirDev\":{},\"dirIno\":{}}}",
            kind, dev, ino
        ),
        None => writeln!(out, "{{\"version\":1,\"kind\":\"{}\"}}", kind),
    }
}

#[cfg(unix)]
fn fingerprint_dir_to_writer_with_cancel<W: Write>(
    dir_path: &Path,
    threads: usize,
    max_files: usize,
    out: &mut W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    use std::fs;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    if cancel.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "dir-fingerprint cancelled",
        ));
    }

    let dir_meta = match fs::metadata(dir_path) {
        Ok(m) if m.is_dir() => m,
        _ => return write_dir_state_simple(out, "missing", None),
    };
    let dir_dev = dir_meta.dev();
    let dir_ino = dir_meta.ino();
    let dir_mtime_ms = unix_timespec_to_ms(dir_meta.mtime(), dir_meta.mtime_nsec());
    let dir_ctime_ms = unix_timespec_to_ms(dir_meta.ctime(), dir_meta.ctime_nsec());
    if !dir_mtime_ms.is_finite() || !dir_ctime_ms.is_finite() {
        return write_dir_state_simple(out, "unsupported", None);
    }

    let read_dir = match fs::read_dir(dir_path) {
        Ok(rd) => rd,
        Err(_) => {
            let still_dir = fs::metadata(dir_path)
                .map(|m| m.is_dir())
                .unwrap_or(false);
            return if still_dir {
                write_dir_state_simple(out, "stat_failed", Some((dir_dev, dir_ino)))
            } else {
                write_dir_state_simple(out, "missing", None)
            };
        }
    };

    let mut relevant_names: Vec<String> = Vec::new();
    for entry_res in read_dir {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                let still_dir = fs::metadata(dir_path)
                    .map(|m| m.is_dir())
                    .unwrap_or(false);
                return if still_dir {
                    write_dir_state_simple(out, "stat_failed", Some((dir_dev, dir_ino)))
                } else {
                    write_dir_state_simple(out, "missing", None)
                };
            }
        };
        let os_name = entry.file_name();
        if !is_catalog_relevant_bytes(os_name.as_bytes()) {
            continue;
        }
        let Ok(name) = os_name.into_string() else {
            return write_dir_state_simple(out, "unsupported", None);
        };
        relevant_names.push(name);
        if relevant_names.len() > max_files {
            return write_dir_state_simple(out, "oversized", Some((dir_dev, dir_ino)));
        }
    }

    let total = relevant_names.len();
    let mut entries: Vec<DirFingerprintEntry> = Vec::with_capacity(total);
    let failed = AtomicBool::new(false);
    let non_finite = AtomicBool::new(false);

    if total > 0 {
        let worker_count = threads.max(1).min(total);
        let chunk_size = total.div_ceil(worker_count).max(1);
        let chunks: Vec<&[String]> = relevant_names.chunks(chunk_size).collect();
        let num_chunks = chunks.len();
        let results: Vec<Mutex<Option<Vec<DirFingerprintEntry>>>> =
            (0..num_chunks).map(|_| Mutex::new(None)).collect();
        let next_chunk = AtomicUsize::new(0);

        parallel_workers(worker_count, || loop {
            if cancel.load(Ordering::Relaxed)
                || failed.load(Ordering::Relaxed)
                || non_finite.load(Ordering::Relaxed)
            {
                break;
            }
            let ci = next_chunk.fetch_add(1, Ordering::Relaxed);
            if ci >= num_chunks {
                break;
            }
            let chunk = chunks[ci];
            let mut local = Vec::with_capacity(chunk.len());
            for name in chunk {
                if cancel.load(Ordering::Relaxed)
                    || failed.load(Ordering::Relaxed)
                    || non_finite.load(Ordering::Relaxed)
                {
                    return;
                }
                let meta = match fs::symlink_metadata(dir_path.join(name)) {
                    Ok(m) => m,
                    Err(_) => {
                        failed.store(true, Ordering::Relaxed);
                        return;
                    }
                };
                let mtime_ms = unix_timespec_to_ms(meta.mtime(), meta.mtime_nsec());
                let ctime_ms = unix_timespec_to_ms(meta.ctime(), meta.ctime_nsec());
                if !mtime_ms.is_finite() || !ctime_ms.is_finite() {
                    non_finite.store(true, Ordering::Relaxed);
                    return;
                }
                local.push(DirFingerprintEntry {
                    name: name.clone(),
                    ino: meta.ino(),
                    size: meta.len(),
                    mtime_ms,
                    ctime_ms,
                });
            }
            *results[ci].lock().unwrap_or_else(|e| e.into_inner()) = Some(local);
        });

        for slot in results {
            if let Some(local) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
                entries.extend(local);
            }
        }
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "dir-fingerprint cancelled",
        ));
    }
    if non_finite.load(Ordering::Acquire) {
        return write_dir_state_simple(out, "unsupported", None);
    }
    if failed.load(Ordering::Acquire) || entries.len() != total {
        return write_dir_state_simple(out, "stat_failed", Some((dir_dev, dir_ino)));
    }

    // NDJSON: one header line, then one tuple per line. A single giant JSON
    // array would force the consumer into one synchronous parse of up to
    // `max_files` tuples, blocking the daemon event loop for the whole rebuild.
    writeln!(
        out,
        "{{\"version\":1,\"kind\":\"fingerprinted\",\"dirDev\":{},\"dirIno\":{},\"dirMtimeMs\":{},\"dirCtimeMs\":{},\"entryCount\":{}}}",
        dir_dev,
        dir_ino,
        dir_mtime_ms,
        dir_ctime_ms,
        entries.len()
    )?;
    for entry in &entries {
        if cancel.load(Ordering::Relaxed) {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "dir-fingerprint cancelled",
            ));
        }
        out.write_all(b"[")?;
        write_json_str(out, &entry.name)?;
        writeln!(
            out,
            ",{},{},{},{}]",
            entry.ino, entry.size, entry.mtime_ms, entry.ctime_ms
        )?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn fingerprint_dir_to_writer_with_cancel<W: Write>(
    _dir_path: &Path,
    _threads: usize,
    _max_files: usize,
    out: &mut W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "dir-fingerprint cancelled",
        ));
    }
    out.write_all(b"{\"version\":1,\"kind\":\"unsupported\"}\n")
}

pub(crate) fn cmd_dir_fingerprint_with_io<W: Write>(
    dir: &str,
    threads: usize,
    max_files: usize,
    sink: W,
    cancel: &AtomicBool,
) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(256 * 1024, sink);
    fingerprint_dir_to_writer_with_cancel(Path::new(dir), threads, max_files, &mut out, cancel)?;
    out.flush()
}

pub(crate) fn cmd_dir_fingerprint(dir: &str, threads: usize, max_files: usize) -> io::Result<()> {
    let stdout = io::stdout();
    let cancel = AtomicBool::new(false);
    cmd_dir_fingerprint_with_io(dir, threads, max_files, stdout.lock(), &cancel)
}

// Every case here needs Unix stat semantics (inode/ctime, non-UTF-8 names) or
// symlinks; the Windows helper only emits the `unsupported` frame.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[cfg(unix)]
    fn fingerprint_dir_to_writer<W: Write>(
        dir_path: &Path,
        threads: usize,
        max_files: usize,
        out: &mut W,
    ) -> io::Result<()> {
        let cancel = AtomicBool::new(false);
        fingerprint_dir_to_writer_with_cancel(dir_path, threads, max_files, out, &cancel)
    }

    #[cfg(unix)]
    struct TestDir(PathBuf);

    #[cfg(unix)]
    impl TestDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "qwen-dir-fp-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn join(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    #[cfg(unix)]
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn run_fp(dir: &Path, threads: usize, max_files: usize) -> String {
        let mut buf = Vec::new();
        fingerprint_dir_to_writer(dir, threads, max_files, &mut buf).unwrap();
        String::from_utf8(buf).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn filters_catalog_relevant_filenames_and_excludes_ledgers_and_other_sidecars() {
        let dir = TestDir::new("filter");
        fs::write(dir.join("aaa.jsonl"), "{}\n").unwrap();
        fs::write(dir.join("aaa.title.json"), "{}").unwrap();
        fs::write(dir.join("aaa.ledger.jsonl"), "{}\n").unwrap();
        fs::write(dir.join("aaa.pr.json"), "{}").unwrap();
        fs::write(dir.join("aaa.worktree.json"), "{}").unwrap();
        fs::write(dir.join("aaa.artifacts.json"), "{}").unwrap();
        fs::write(dir.join("aaa.goal.json"), "{}").unwrap();
        fs::write(dir.join("aaa.recency.json"), "{}").unwrap();
        fs::write(dir.join("notes.txt"), "hello").unwrap();

        let out = run_fp(&dir.0, 2, 100);
        assert!(out.contains("\"kind\":\"fingerprinted\""), "{out}");
        assert!(out.contains("[\"aaa.jsonl\","), "{out}");
        assert!(out.contains("[\"aaa.title.json\","), "{out}");
        for excluded in [
            "aaa.ledger.jsonl",
            "aaa.pr.json",
            "aaa.worktree.json",
            "aaa.artifacts.json",
            "aaa.goal.json",
            "aaa.recency.json",
            "notes.txt",
        ] {
            assert!(!out.contains(excluded), "unexpected {excluded} in {out}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn handles_missing_dir_file_as_dir_oversized_and_symlink_semantics() {
        let dir = TestDir::new("edge");

        // Missing path -> missing
        let missing = run_fp(&dir.join("does-not-exist"), 1, 100);
        assert_eq!(missing.trim(), r#"{"version":1,"kind":"missing"}"#);

        // Regular file passed as dir -> missing
        let reg = dir.join("not-a-dir");
        fs::write(&reg, "x").unwrap();
        let file_as_dir = run_fp(&reg, 1, 100);
        assert_eq!(file_as_dir.trim(), r#"{"version":1,"kind":"missing"}"#);

        // Symlinked directory is followed by stat(dir)
        let target_dir = dir.join("real-chats");
        fs::create_dir(&target_dir).unwrap();
        fs::write(target_dir.join("s1.jsonl"), "hello").unwrap();
        // Dangling entry symlink must succeed via lstat (symlink_metadata)
        std::os::unix::fs::symlink(
            dir.join("nonexistent-target"),
            target_dir.join("dangling.jsonl"),
        )
        .unwrap();
        let link_dir = dir.join("link-chats");
        std::os::unix::fs::symlink(&target_dir, &link_dir).unwrap();

        let out = run_fp(&link_dir, 2, 100);
        assert!(out.contains("\"kind\":\"fingerprinted\""), "{out}");
        assert!(out.contains("[\"s1.jsonl\","), "{out}");
        assert!(out.contains("[\"dangling.jsonl\","), "{out}");

        // Exceeding max_files returns oversized with dirDev/dirIno
        let over = run_fp(&target_dir, 2, 1);
        assert!(over.contains("\"kind\":\"oversized\""), "{over}");
        assert!(over.contains("\"dirDev\":"), "{over}");
        assert!(over.contains("\"dirIno\":"), "{over}");
    }

    #[cfg(unix)]
    #[test]
    fn emits_ndjson_header_plus_one_tuple_line_per_entry() {
        let dir = TestDir::new("ndjson");
        for i in 0..5 {
            fs::write(dir.join(&format!("s-{i}.jsonl")), "{}\n").unwrap();
        }
        fs::write(dir.join("s-0.ledger.jsonl"), "{}\n").unwrap();
        let out = run_fp(&dir.0, 2, 100);
        let lines: Vec<&str> = out.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 6, "expected header + 5 tuple lines: {out}");
        assert!(lines[0].contains("\"entryCount\":5"), "{}", lines[0]);
        assert!(!lines[0].contains("\"entries\""), "{}", lines[0]);
        for line in &lines[1..] {
            assert!(line.starts_with('[') && line.ends_with(']'), "{line}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn ndjson_framing_survives_names_containing_the_delimiter() {
        let dir = TestDir::new("ndjson-hazard");
        // A newline in a filename is legal on unix; emitting it raw would split
        // one entry across two lines and desynchronise the consumer's count.
        let names = [
            "plain.jsonl",
            "new\nline.jsonl",
            "carriage\rreturn.jsonl",
            "quote\".jsonl",
            "back\\slash.jsonl",
            "u2028\u{2028}sep.jsonl",
            "ctrl\u{1}one.jsonl",
        ];
        for name in names {
            fs::write(dir.join(name), "{}\n").unwrap();
        }
        let out = run_fp(&dir.0, 2, 100);
        let lines: Vec<&str> = out.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(
            lines.len(),
            names.len() + 1,
            "hazardous names broke the one-line-per-entry framing: {out}"
        );
        assert!(
            lines[0].contains(&format!("\"entryCount\":{}", names.len())),
            "{}",
            lines[0]
        );
        for line in &lines[1..] {
            assert!(line.starts_with('[') && line.ends_with(']'), "{line}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn multithreaded_entries_match_single_threaded_set() {
        let dir = TestDir::new("mt");
        for i in 0..120 {
            fs::write(dir.join(&format!("s-{i:03}.jsonl")), format!("line-{i}\n")).unwrap();
        }
        let out1 = run_fp(&dir.0, 1, 1000);
        let out4 = run_fp(&dir.0, 4, 1000);
        assert_eq!(out1, out4);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rejects_non_utf8_filename_with_unsupported_fallback() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let dir = TestDir::new("non-utf8");
        fs::write(dir.join("ok.jsonl"), "{}\n").unwrap();
        let bad_name = OsString::from_vec(vec![0xff, 0xfe, b'.', b'j', b's', b'o', b'n', b'l']);
        fs::write(dir.0.join(bad_name), "{}\n").unwrap();
        let out = run_fp(&dir.0, 1, 100);
        assert_eq!(out.trim(), r#"{"version":1,"kind":"unsupported"}"#);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn ignores_non_utf8_names_that_are_not_catalog_relevant() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let dir = TestDir::new("non-utf8-irrelevant");
        fs::write(dir.join("ok.jsonl"), "{}\n").unwrap();
        // Neither an unrelated extension nor an excluded ledger is catalog
        // relevant, so a bad encoding there must not disable the offload.
        for tail in [".txt", ".ledger.jsonl", ".pr.json"] {
            let mut bytes = vec![0xff, 0xfe];
            bytes.extend_from_slice(tail.as_bytes());
            fs::write(dir.0.join(OsString::from_vec(bytes)), "{}\n").unwrap();
        }
        let out = run_fp(&dir.0, 1, 100);
        assert!(out.contains("\"kind\":\"fingerprinted\""), "{out}");
        assert!(out.contains("[\"ok.jsonl\","), "{out}");
        assert_eq!(out.matches("[\"").count(), 1, "{out}");
    }
}

// The TS layer maps this frame to `undefined`; the worker suites assert that
// fallback on Windows, so pin the frame itself here.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn windows_dir_fingerprint_reports_unsupported() {
        let dir = std::env::temp_dir().join(format!(
            "qwen-dir-fp-win-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut buf = Vec::new();
        let cancel = AtomicBool::new(false);
        fingerprint_dir_to_writer_with_cancel(&dir, 1, 10, &mut buf, &cancel).unwrap();
        assert_eq!(
            String::from_utf8(buf).unwrap().trim(),
            r#"{"version":1,"kind":"unsupported"}"#
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
