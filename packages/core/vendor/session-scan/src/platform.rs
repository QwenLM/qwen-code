// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};


// Shared read-buffer size for the usage replay and the monthly ledger scan.
pub(crate) const USAGE_READ_BUF_SIZE: usize = 256 * 1024;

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

/// Creates a brand-new regular file for an atomic cache write: `O_CREAT |
/// O_EXCL | O_NOFOLLOW` plus mode 0600, so a planted symlink or an existing
/// entry can never redirect the write. The caller renames it into place.
pub(crate) fn create_new_nofollow(path: &Path) -> Option<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
        // OPEN_SAFE_FLAGS carries O_NOFOLLOW for this exact platform (the value
        // differs on arm64 Linux) plus O_NONBLOCK, which is harmless on a
        // regular file and keeps a FIFO plant from blocking the writer.
        if OPEN_SAFE_FLAGS != 0 {
            opts.custom_flags(OPEN_SAFE_FLAGS);
        }
    }
    opts.open(path).ok()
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

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) fn trim_heap() {
    extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    // SAFETY: malloc_trim(0) is a glibc allocator maintenance call with no
    // pointer preconditions.
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) fn trim_heap() {}

pub(crate) struct BatchMemoryBudget<'a> {
    pub(crate) global_retained: &'a AtomicUsize,
    pub(crate) active_workers: &'a AtomicUsize,
}

pub(crate) struct BatchWorkerGuard<'a> {
    pub(crate) budget: &'a BatchMemoryBudget<'a>,
    pub(crate) held_bytes: usize,
    pending_local: usize,
    batch_quantum: usize,
}

impl<'a> BatchWorkerGuard<'a> {
    pub(crate) fn enter(budget: &'a BatchMemoryBudget<'a>, max_retained_bytes: usize) -> Self {
        budget.active_workers.fetch_add(1, Ordering::Relaxed);
        Self {
            budget,
            held_bytes: 0,
            pending_local: 0,
            batch_quantum: (max_retained_bytes / 32).clamp(1, 64 * 1024),
        }
    }

    #[inline(always)]
    pub(crate) fn try_reserve(&mut self, delta: usize, max_retained_bytes: usize) -> bool {
        self.pending_local = self.pending_local.saturating_add(delta);
        if self.pending_local < self.batch_quantum {
            return true;
        }
        self.flush_and_check(max_retained_bytes)
    }

    pub(crate) fn flush_and_check(&mut self, max_retained_bytes: usize) -> bool {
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

#[cfg(unix)]
pub(crate) fn find_next_newline_bounded(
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

#[cfg(any(
    test,
    not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_endian = "little")
    ))
))]
#[inline(always)]
pub(crate) fn zero_byte_mask(x: u64) -> u64 {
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
pub(crate) fn find_lf_swar(b: &[u8]) -> Option<usize> {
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
pub(crate) fn find_lf_fast(b: &[u8]) -> Option<usize> {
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
