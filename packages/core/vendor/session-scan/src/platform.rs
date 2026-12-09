// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};


// Platform-specific O_NOFOLLOW | O_NONBLOCK constants (verified against OS headers).
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const OPEN_SAFE_FLAGS: i32 = 0x20000 | 0x800; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const OPEN_SAFE_FLAGS: i32 = 0x8000 | 0x800; // O_NOFOLLOW (0o100000 on arm64) | O_NONBLOCK

#[cfg(all(target_os = "linux", target_arch = "riscv64"))]
const OPEN_SAFE_FLAGS: i32 = 0x20000 | 0x800; // O_NOFOLLOW (asm-generic 0o400000) | O_NONBLOCK

#[cfg(target_os = "macos")]
const OPEN_SAFE_FLAGS: i32 = 0x0100 | 0x0004; // O_NOFOLLOW | O_NONBLOCK

#[cfg(all(
    unix,
    not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "riscv64"),
        target_os = "macos"
    ))
))]
const OPEN_SAFE_FLAGS: i32 = 0;

// Platform-specific O_NONBLOCK without O_NOFOLLOW (for ledger reads that follow symlinks
// like fs.createReadStream while refusing to block on FIFOs).
#[cfg(target_os = "linux")]
const OPEN_NONBLOCK_FLAGS: i32 = 0x800;

#[cfg(target_os = "macos")]
const OPEN_NONBLOCK_FLAGS: i32 = 0x0004;

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
const OPEN_NONBLOCK_FLAGS: i32 = 0;

// ---------- Platform file opening & metadata identity ----------

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub(crate) size: u64,
    pub(crate) mtime_secs: i64,
    pub(crate) mtime_nanos: i64,
    pub(crate) ctime_secs: i64,
    pub(crate) ctime_nanos: i64,
}

pub(crate) fn system_time_to_ms(t: SystemTime) -> f64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0,
        Err(e) => {
            let d = e.duration();
            -((d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0)
        }
    }
}

#[cfg(unix)]
pub(crate) fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    use std::os::unix::fs::MetadataExt;
    FileStamp {
        size: meta.len(),
        mtime_secs: meta.mtime(),
        mtime_nanos: meta.mtime_nsec(),
        ctime_secs: meta.ctime(),
        ctime_nanos: meta.ctime_nsec(),
    }
}

#[cfg(not(unix))]
pub(crate) fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    let (mtime_secs, mtime_nanos) = match meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()) {
        Some(d) => (d.as_secs() as i64, d.subsec_nanos() as i64),
        None => (0, 0),
    };
    FileStamp {
        size: meta.len(),
        mtime_secs,
        mtime_nanos,
        ctime_secs: 0,
        ctime_nanos: 0,
    }
}

pub(crate) enum SafeOpen {
    Opened(File, fs::Metadata),
    Skip,
    Fallback,
}

pub(crate) fn open_regular_nofollow(path: &Path) -> SafeOpen {
    let lmeta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) => {
            return if e.kind() == io::ErrorKind::NotFound {
                SafeOpen::Skip
            } else {
                SafeOpen::Fallback
            };
        }
    };
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return SafeOpen::Skip;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if OPEN_SAFE_FLAGS != 0 {
            opts.custom_flags(OPEN_SAFE_FLAGS);
        }
    }

    let file = match opts.open(path) {
        Ok(f) => f,
        Err(e) => {
            if e.kind() == io::ErrorKind::NotFound {
                return SafeOpen::Skip;
            }
            #[cfg(unix)]
            if let Some(code) = e.raw_os_error() {
                // ELOOP on Linux (40) or macOS (62)
                if code == 40 || code == 62 {
                    return SafeOpen::Skip;
                }
            }
            return SafeOpen::Fallback;
        }
    };

    let fmeta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return SafeOpen::Fallback,
    };
    if !fmeta.is_file() {
        return SafeOpen::Skip;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if lmeta.dev() != fmeta.dev() || lmeta.ino() != fmeta.ino() {
            return SafeOpen::Skip;
        }
    }

    SafeOpen::Opened(file, fmeta)
}

pub(crate) fn read_exact_at(file: &mut File, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))?;
    } else {
        file.seek(SeekFrom::Start(0))?;
    }
    let mut total = 0usize;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}



pub(crate) fn is_session_file_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return false;
    };
    let len = stem.len();
    (32..=36).contains(&len) && stem.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}


#[cfg(unix)]
pub(crate) fn pread_at_unix(file: &File, mut offset: u64, buf: &mut [u8]) -> io::Result<usize> {
    use std::os::unix::fs::FileExt;
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read_at(&mut buf[filled..], offset)?;
        if n == 0 {
            break;
        }
        filled += n;
        offset += n as u64;
    }
    Ok(filled)
}

#[cfg(unix)]
pub(crate) fn find_next_newline_at(file: &File, start: u64, limit: u64) -> io::Result<Option<u64>> {
    let mut pos = start;
    let mut probe = [0u8; 64 * 1024];
    let max_probe_end = limit.min(start.saturating_add(4 * 1024 * 1024));
    while pos < max_probe_end {
        let to_read = (max_probe_end - pos).min(probe.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut probe[..to_read])?;
        if n == 0 {
            return Ok(None);
        }
        if let Some(rel) = probe[..n].iter().position(|&b| b == b'\n') {
            return Ok(Some(pos + rel as u64 + 1));
        }
        pos += n as u64;
    }
    Ok(None)
}



pub(crate) fn read_chunk_exact_or_eof(file: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}



pub(crate) fn file_dev_ino(meta: &fs::Metadata) -> (Option<u64>, Option<u64>) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (Some(meta.dev()), Some(meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        (None, None)
    }
}



pub(crate) fn open_nonblock_following_symlinks(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(OPEN_NONBLOCK_FLAGS)
            .open(path)
    }
    #[cfg(not(unix))]
    {
        File::open(path)
    }
}



pub(crate) fn default_threads() -> usize {
    thread::available_parallelism()
        .map(|n| n.get().clamp(2, 16))
        .unwrap_or(4)
}

