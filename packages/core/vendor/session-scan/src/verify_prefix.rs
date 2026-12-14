// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs::File;
#[cfg(not(unix))]
use std::io::Read;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
#[cfg(unix)]
use std::sync::Mutex;

use crate::platform::{open_regular_nofollow, read_chunk_exact_or_eof, SafeOpen};
#[cfg(unix)]
use crate::platform::pread_at_unix;
use crate::sha256::{
    compute_chunk_root, constant_time_eq, encode_chunk_hashes_hex, hex_decode, hex_encode,
    is_valid_prefix_chunk_size, ChunkHashAccumulator, Sha256,
};
#[cfg(all(unix, target_arch = "x86_64"))]
use crate::sha256::{sha256_compress_avx2_8way, sha256_compress_scalar, SHA256_IV};
#[cfg(unix)]
use crate::thread_pool::parallel_workers;

// ---------- Subcommand: verify-prefix ----------

#[cfg(unix)]
fn hash_single_range_unix(
    file: &File,
    start: u64,
    end: u64,
    buf: &mut [u8],
) -> io::Result<[u8; 32]> {
    let mut h = Sha256::new();
    let mut pos = start;
    while pos < end {
        let to_read = (end - pos).min(buf.len() as u64) as usize;
        let n = pread_at_unix(file, pos, &mut buf[..to_read])?;
        if n != to_read {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        h.update(&buf[..n]);
        pos += n as u64;
    }
    Ok(h.finalize())
}

#[cfg(all(unix, target_arch = "x86_64"))]
fn hash_eight_full_chunks_avx2_unix(
    file: &File,
    first_chunk_idx: usize,
    chunk_size: u64,
    step_bufs: &mut [Vec<u8>; 8],
) -> io::Result<[[u8; 32]; 8]> {
    let mut states = [SHA256_IV; 8];
    let step = step_bufs[0].len();
    let mut off = 0u64;
    while off < chunk_size {
        let to_read = (chunk_size - off).min(step as u64) as usize;
        for lane in 0..8 {
            let base = (first_chunk_idx + lane) as u64 * chunk_size + off;
            let n = pread_at_unix(file, base, &mut step_bufs[lane][..to_read])?;
            if n != to_read {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during prefix verification",
                ));
            }
        }
        let refs: [&[u8]; 8] = [
            &step_bufs[0][..to_read],
            &step_bufs[1][..to_read],
            &step_bufs[2][..to_read],
            &step_bufs[3][..to_read],
            &step_bufs[4][..to_read],
            &step_bufs[5][..to_read],
            &step_bufs[6][..to_read],
            &step_bufs[7][..to_read],
        ];
        unsafe { sha256_compress_avx2_8way(&mut states, refs) };
        off += to_read as u64;
    }
    // Every full chunk has identical byte length `chunk_size` (a multiple of 64),
    // so every lane shares the exact same single 64-byte SHA-256 final padding block.
    let mut pad = [0u8; 64];
    pad[0] = 0x80;
    pad[56..64].copy_from_slice(&(chunk_size.wrapping_mul(8)).to_be_bytes());
    let mut digests = [[0u8; 32]; 8];
    for lane in 0..8 {
        sha256_compress_scalar(&mut states[lane], &pad);
        for (w_idx, &word) in states[lane].iter().enumerate() {
            digests[lane][w_idx * 4..w_idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
    }
    Ok(digests)
}

#[cfg(unix)]
fn compute_all_chunk_hashes_parallel_unix(
    file: &File,
    prefix_size: u64,
    chunk_size: u64,
    threads: usize,
) -> io::Result<(Vec<[u8; 32]>, Option<[u8; 32]>)> {
    let full_chunks = (prefix_size / chunk_size) as usize;
    let tail_len = (prefix_size % chunk_size) as usize;
    let total_chunks = full_chunks + usize::from(tail_len > 0);
    let mut digests = vec![[0u8; 32]; total_chunks];
    let io_failed = AtomicBool::new(false);
    let io_failed_ref = &io_failed;

    #[cfg(target_arch = "x86_64")]
    let use_avx2_8way = full_chunks >= 8
        && !(std::is_x86_feature_detected!("sha") && std::is_x86_feature_detected!("sse4.1"))
        && std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2_8way = false;

    let worker_count = threads.clamp(1, 16);

    #[cfg(target_arch = "x86_64")]
    if use_avx2_8way {
        let group_count = full_chunks / 8;
        let avx_chunks = group_count * 8;
        let next_group = AtomicUsize::new(0);
        let (avx_slice, rem_slice) = digests.split_at_mut(avx_chunks);
        let has_rem = !rem_slice.is_empty();
        let rem_slot: Mutex<Option<&mut [[u8; 32]]>> = Mutex::new(if has_rem {
            Some(rem_slice)
        } else {
            None
        });
        let group_slots: Vec<Mutex<&mut [[u8; 32]]>> =
            avx_slice.chunks_mut(8).map(Mutex::new).collect();
        let step_size = (chunk_size as usize).min(64 * 1024);
        let total_workers = worker_count.min(group_count + usize::from(has_rem)).max(1);

        parallel_workers(total_workers, || {
            // Claim the trailing <8 chunks + tail at most once so it hashes
            // concurrently alongside the 8-way AVX2 groups.
            let taken_rem = rem_slot.lock().ok().and_then(|mut g| g.take());
            if let Some(rem) = taken_rem {
                let mut buf = vec![0u8; 256 * 1024];
                for (local_i, slot) in rem.iter_mut().enumerate() {
                    if io_failed_ref.load(Ordering::Relaxed) {
                        return;
                    }
                    let c_idx = avx_chunks + local_i;
                    let c_start = c_idx as u64 * chunk_size;
                    let c_end = (c_start + chunk_size).min(prefix_size);
                    match hash_single_range_unix(file, c_start, c_end, &mut buf) {
                        Ok(d) => *slot = d,
                        Err(_) => {
                            io_failed_ref.store(true, Ordering::Relaxed);
                            return;
                        }
                    }
                }
            }

            let mut step_bufs: Option<[Vec<u8>; 8]> = None;
            loop {
                if io_failed_ref.load(Ordering::Relaxed) {
                    break;
                }
                let g = next_group.fetch_add(1, Ordering::Relaxed);
                if g >= group_count {
                    break;
                }
                let bufs = step_bufs
                    .get_or_insert_with(|| std::array::from_fn(|_| vec![0u8; step_size]));
                match hash_eight_full_chunks_avx2_unix(file, g * 8, chunk_size, bufs) {
                    Ok(eight) => {
                        if let Ok(mut guard) = group_slots[g].lock() {
                            guard.copy_from_slice(&eight);
                        }
                    }
                    Err(_) => {
                        io_failed_ref.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
        });

        if io_failed.load(Ordering::Relaxed) {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        let tail = if tail_len > 0 { digests.pop() } else { None };
        return Ok((digests, tail));
    }

    if !use_avx2_8way {
        let actual_workers = worker_count.min(total_chunks.max(1));
        if actual_workers <= 1 {
            let mut buf = vec![0u8; 256 * 1024];
            for (c_idx, slot) in digests.iter_mut().enumerate() {
                let c_start = c_idx as u64 * chunk_size;
                let c_end = (c_start + chunk_size).min(prefix_size);
                *slot = hash_single_range_unix(file, c_start, c_end, &mut buf)?;
            }
        } else {
            let per = (total_chunks + actual_workers - 1) / actual_workers;
            let mut slice_slots: Vec<Mutex<Option<(usize, &mut [[u8; 32]])>>> =
                Vec::with_capacity(actual_workers);
            let mut offset_idx = 0usize;
            for slice in digests.chunks_mut(per) {
                let start_idx = offset_idx;
                offset_idx += slice.len();
                slice_slots.push(Mutex::new(Some((start_idx, slice))));
            }
            let num_slices = slice_slots.len();
            let next_slice = AtomicUsize::new(0);
            parallel_workers(actual_workers.min(num_slices), || {
                let mut buf: Option<Vec<u8>> = None;
                loop {
                    if io_failed_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let si = next_slice.fetch_add(1, Ordering::Relaxed);
                    if si >= num_slices {
                        break;
                    }
                    let Some((start_idx, slice)) =
                        slice_slots[si].lock().ok().and_then(|mut g| g.take())
                    else {
                        continue;
                    };
                    let read_buf = buf.get_or_insert_with(|| vec![0u8; 256 * 1024]);
                    for (local_i, slot) in slice.iter_mut().enumerate() {
                        if io_failed_ref.load(Ordering::Relaxed) {
                            return;
                        }
                        let c_idx = start_idx + local_i;
                        let c_start = c_idx as u64 * chunk_size;
                        let c_end = (c_start + chunk_size).min(prefix_size);
                        match hash_single_range_unix(file, c_start, c_end, read_buf) {
                            Ok(d) => *slot = d,
                            Err(_) => {
                                io_failed_ref.store(true, Ordering::Relaxed);
                                return;
                            }
                        }
                    }
                }
            });
            if io_failed.load(Ordering::Relaxed) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during prefix verification",
                ));
            }
        }
    }

    let tail = if tail_len > 0 { digests.pop() } else { None };
    Ok((digests, tail))
}

fn hash_prefix_sequential(
    file: &mut File,
    prefix_size: u64,
    chunk_size: u64,
    compute_linear: bool,
) -> io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> {
    file.seek(SeekFrom::Start(0))?;
    let mut linear = Sha256::new();
    let mut chunks = ChunkHashAccumulator::new(chunk_size, Sha256::new());
    let mut buf = vec![0u8; 256 * 1024];
    let mut rem = prefix_size;
    while rem > 0 {
        let to_read = rem.min(buf.len() as u64) as usize;
        let n = read_chunk_exact_or_eof(file, &mut buf[..to_read])?;
        if n != to_read {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "file truncated during prefix verification",
            ));
        }
        if compute_linear {
            linear.update(&buf[..n]);
        }
        chunks.update(&buf[..n]);
        rem -= n as u64;
    }
    Ok((linear, chunks.full_chunks, chunks.current))
}

pub(crate) fn cmd_verify_prefix(
    file_path: &str,
    prefix_size: u64,
    chunk_size: u64,
    expected_chunk_root: Option<&str>,
    expected_sha256: Option<&str>,
    require_trailing_newline: bool,
    threads: usize,
) -> io::Result<()> {
    let stdout = io::stdout();
    cmd_verify_prefix_to(
        file_path,
        prefix_size,
        chunk_size,
        expected_chunk_root,
        expected_sha256,
        require_trailing_newline,
        threads,
        stdout.lock(),
    )
}

pub(crate) fn cmd_verify_prefix_to<W: Write>(
    file_path: &str,
    prefix_size: u64,
    chunk_size: u64,
    expected_chunk_root: Option<&str>,
    expected_sha256: Option<&str>,
    require_trailing_newline: bool,
    threads: usize,
    sink: W,
) -> io::Result<()> {
    if !is_valid_prefix_chunk_size(chunk_size) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid chunk size",
        ));
    }
    if expected_chunk_root.is_none() == expected_sha256.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "verify-prefix requires exactly one of --expected-chunk-root or --expected-sha256",
        ));
    }
    let expected_root_bytes = match expected_chunk_root {
        Some(hex) if hex.len() == 64 => Some(hex_decode(hex).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "invalid expected-chunk-root hex")
        })?),
        Some(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid expected-chunk-root length",
            ));
        }
        None => None,
    };
    let expected_sha_bytes = match expected_sha256 {
        Some(hex) if hex.len() == 64 => Some(hex_decode(hex).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "invalid expected-sha256 hex")
        })?),
        Some(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid expected-sha256 length",
            ));
        }
        None => None,
    };

    let path = Path::new(file_path);
    let (mut file, meta) = match open_regular_nofollow(path) {
        SafeOpen::Opened(f, m) => (f, m),
        SafeOpen::Skip => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "not a regular file",
            ));
        }
        SafeOpen::Fallback => {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unable to open file safely",
            ));
        }
    };

    let mut out = BufWriter::new(sink);

    if prefix_size == 0 || meta.len() < prefix_size {
        writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
        out.flush()?;
        return Ok(());
    }

    if require_trailing_newline {
        let mut last = [0u8; 1];
        #[cfg(unix)]
        let n = pread_at_unix(&file, prefix_size - 1, &mut last)?;
        #[cfg(not(unix))]
        let n = {
            file.seek(SeekFrom::Start(prefix_size - 1))?;
            file.read(&mut last)?
        };
        if n != 1 || last[0] != b'\n' {
            writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
            out.flush()?;
            return Ok(());
        }
    }

    // Mode A: multi-threaded chunked SHA-256 verification
    if let Some(expected_root) = expected_root_bytes {
        #[cfg(unix)]
        let computed = compute_all_chunk_hashes_parallel_unix(
            &file,
            prefix_size,
            chunk_size,
            threads,
        );
        #[cfg(not(unix))]
        let computed = {
            let _ = threads;
            hash_prefix_sequential(&mut file, prefix_size, chunk_size, false).map(
                |(_, full_chunks, tail_hasher)| {
                    let tail = if tail_hasher.total_len > 0 {
                        Some(tail_hasher.finalize())
                    } else {
                        None
                    };
                    (full_chunks, tail)
                },
            )
        };

        let matched = match computed {
            Ok((full_chunks, tail_digest)) => {
                let actual_root = compute_chunk_root(
                    chunk_size,
                    prefix_size,
                    &full_chunks,
                    tail_digest.as_ref(),
                );
                constant_time_eq(&actual_root, &expected_root)
            }
            Err(_) => false,
        };
        writeln!(out, "{{\"version\":1,\"matched\":{}}}", matched)?;
        out.flush()?;
        return Ok(());
    }

    // Mode B: linear SHA-256 verification that also returns upgrade chunk/midstate metadata.
    // On Unix with multiple threads, fan zero-copy chunk blocks to parallel chunk hashers
    // alongside the linear SHA-256 thread so upgrading a legacy base avoids paying 2x single-core CPU.
    let expected_sha = expected_sha_bytes.unwrap();
    #[cfg(unix)]
    let upgrade_res: io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> = if prefix_size >= chunk_size
        && threads > 1
        && chunk_size >= 64 * 1024
        && chunk_size <= 4 * 1024 * 1024
    {
        let worker_count = threads.clamp(2, 8);
        let max_wave_blocks = worker_count
            .min(((8 * 1024 * 1024u64) / chunk_size).max(1) as usize)
            .max(1);
        let linear_mu = Mutex::new(Sha256::new());
        let mut full_chunks: Vec<[u8; 32]> = Vec::new();
        let mut tail_hasher = Sha256::new();
        let mut read_err: Option<io::Error> = None;
        let mut pos = 0u64;

        while pos < prefix_size {
            let mut blocks: Vec<Vec<u8>> = Vec::with_capacity(max_wave_blocks);
            while pos < prefix_size && blocks.len() < max_wave_blocks {
                let to_read = (prefix_size - pos).min(chunk_size) as usize;
                let mut buf = vec![0u8; to_read];
                match pread_at_unix(&file, pos, &mut buf) {
                    Ok(n) if n == to_read => {
                        blocks.push(buf);
                        pos += n as u64;
                    }
                    Ok(_) => {
                        read_err = Some(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "file truncated during prefix verification",
                        ));
                        break;
                    }
                    Err(e) => {
                        read_err = Some(e);
                        break;
                    }
                }
            }
            if read_err.is_some() {
                break;
            }

            let block_count = blocks.len();
            let chunk_results: Vec<Mutex<Option<(Option<[u8; 32]>, Option<Sha256>)>>> =
                (0..block_count).map(|_| Mutex::new(None)).collect();
            let total_tasks = block_count + 1;
            let next_task = AtomicUsize::new(0);
            let wave_workers = (worker_count + 1).min(total_tasks);

            parallel_workers(wave_workers, || loop {
                let t = next_task.fetch_add(1, Ordering::Relaxed);
                if t >= total_tasks {
                    break;
                }
                if t == 0 {
                    let mut h = linear_mu.lock().unwrap_or_else(|e| e.into_inner());
                    for block in &blocks {
                        h.update(block);
                    }
                } else {
                    let idx = t - 1;
                    let block = &blocks[idx];
                    let mut h = Sha256::new();
                    h.update(block);
                    let res = if block.len() as u64 == chunk_size {
                        (Some(h.finalize()), None)
                    } else {
                        (None, Some(h))
                    };
                    *chunk_results[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                }
            });

            for slot in chunk_results {
                match slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
                    Some((Some(d), _)) => {
                        full_chunks.push(d);
                        tail_hasher = Sha256::new();
                    }
                    Some((None, Some(t))) => {
                        tail_hasher = t;
                    }
                    _ => {}
                }
            }
        }

        if let Some(e) = read_err {
            Err(e)
        } else {
            Ok((
                linear_mu.into_inner().unwrap_or_else(|e| e.into_inner()),
                full_chunks,
                tail_hasher,
            ))
        }
    } else {
        hash_prefix_sequential(&mut file, prefix_size, chunk_size, true)
    };
    #[cfg(not(unix))]
    let upgrade_res: io::Result<(Sha256, Vec<[u8; 32]>, Sha256)> = {
        let _ = threads;
        hash_prefix_sequential(&mut file, prefix_size, chunk_size, true)
    };

    let (linear, full_chunks, tail_hasher) = match upgrade_res {
        Ok(v) => v,
        Err(_) => {
            writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
            out.flush()?;
            return Ok(());
        }
    };
    let actual_sha = linear.clone().finalize();
    if !constant_time_eq(&actual_sha, &expected_sha) {
        writeln!(out, "{{\"version\":1,\"matched\":false}}")?;
        out.flush()?;
        return Ok(());
    }
    let tail_digest = if tail_hasher.total_len > 0 {
        Some(tail_hasher.clone().finalize())
    } else {
        None
    };
    let root_hex = hex_encode(&compute_chunk_root(
        chunk_size,
        prefix_size,
        &full_chunks,
        tail_digest.as_ref(),
    ));
    writeln!(
        out,
        "{{\"version\":1,\"matched\":true,\"linearMidstate\":\"{}\",\"chunkSize\":{},\"fullChunkHashes\":\"{}\",\"tailMidstate\":\"{}\",\"chunkRoot\":\"{}\"}}",
        linear.export_midstate(),
        chunk_size,
        encode_chunk_hashes_hex(&full_chunks),
        tail_hasher.export_midstate(),
        root_hex
    )?;
    out.flush()
}

