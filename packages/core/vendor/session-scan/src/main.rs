// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Zero-dependency Rust CLI helper for parallel session directory scanning.
// Also covers transcript pruning/hashing, search, usage/ledger aggregation,
// artifact scanning, PR command scanning, session export projection, and
// prompt-time scanning.
// Invoked on the fast track by `SessionService.listSessions({ forCatalog: true })`
// and `SessionService.listAllProjectSessionIds()`; any unreadable, managed,
// malformed, or race-mutated file is marked `"fallback"` so TypeScript runs the
// authoritative legacy reader without semantic drift.

mod artifacts;
mod catalog;
mod dir_fingerprint;
mod export;
mod json;
mod ledger;
mod platform;
mod posted_comments;
mod pr_commands;
mod prompt_time;
mod prune;
mod search;
mod search_text;
mod sha256;
mod thread_pool;
mod transcript_select;
mod turn_projection;
mod usage;
mod verify_prefix;
mod walk_contained;
mod worker;

use std::env;

use crate::artifacts::{cmd_scan_artifacts, ArtifactScanError, DEFAULT_MAX_RETAINED_BYTES};
use crate::catalog::{cmd_scan_catalog, cmd_scan_project_ids, DEFAULT_MAX_FILES};
use crate::dir_fingerprint::{cmd_dir_fingerprint, DEFAULT_DIR_FINGERPRINT_MAX_FILES};
use crate::export::{cmd_project_export, ProjectExportOptions, EXPORT_MAX_LINE_BYTES_DEFAULT};
use crate::ledger::cmd_aggregate_token_ledger;
use crate::platform::default_threads;
use crate::posted_comments::{cmd_scan_posted_comments, PostedCommentsError};
use crate::pr_commands::cmd_scan_pr_commands;
use crate::prompt_time::{cmd_scan_prompt_time, PromptTimeScanError, DEFAULT_MAX_INDEX_BYTES};
use crate::prune::{
    cmd_prune_transcript, PruneError, PruneTranscriptOptions, DEFAULT_MAX_LINE_BYTES,
    EXIT_CODE_LINE_TOO_LARGE,
};
use crate::search::cmd_search_sessions;
use crate::search_text::{cmd_build_search_text, cmd_search_sessions_text, TextCacheOptions};
use crate::sha256::{hex_decode, is_valid_prefix_chunk_size, DEFAULT_PREFIX_CHUNK_SIZE};
use crate::turn_projection::{cmd_collapse_turn_projection, CollapseTurnProjectionOptions};
use crate::usage::cmd_summarize_usage;
use crate::verify_prefix::cmd_verify_prefix;
use crate::walk_contained::{cmd_walk_contained, parse_walk_contained_args};
use crate::worker::cmd_worker;

const SOURCE_SHA256: &str = match option_env!("QWEN_SESSION_SCAN_SOURCE_SHA256") {
    Some(v) => v,
    None => "unknown",
};

/// Raw transcript bytes one background projection build may read. Bounds the
/// disk work a single invocation can cause; later invocations continue.
const DEFAULT_BUILD_SEARCH_TEXT_MAX_BYTES: u64 = 1024 * 1024 * 1024;

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("--source-sha256") {
        println!("{}", SOURCE_SHA256);
        return;
    }
    if args.len() < 2 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|dir-fingerprint|prune-transcript|verify-prefix|search-sessions|search-sessions-text|build-search-text|scan-artifacts|scan-prompt-time|summarize-usage|aggregate-token-ledger|scan-pr-commands|scan-posted-comments|project-export|select-restore|select-transcript-page|walk-contained|worker|--source-sha256> [path] [options]");
        std::process::exit(2);
    }

    let subcmd = args[1].as_str();
    if subcmd == "worker" {
        let mut explicit_threads: Option<usize> = None;
        let mut i = 2usize;
        while i < args.len() {
            match args[i].as_str() {
                "--threads" => {
                    i += 1;
                    match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                        Some(v) => explicit_threads = Some(v.clamp(1, 32)),
                        None => {
                            eprintln!("invalid --threads");
                            std::process::exit(2);
                        }
                    }
                }
                _ => {
                    eprintln!("unknown option: {}", args[i]);
                    std::process::exit(2);
                }
            }
            i += 1;
        }
        if let Err(e) = cmd_worker(explicit_threads, SOURCE_SHA256) {
            eprintln!("qwen-session-scan: {}", e);
            std::process::exit(1);
        }
        return;
    }
    if subcmd == "walk-contained" {
        let parsed = match parse_walk_contained_args(&args[2..]) {
            Ok(p) => p,
            Err(msg) => {
                eprintln!("qwen-session-scan: {}", msg);
                std::process::exit(2);
            }
        };
        let threads = parsed.threads.unwrap_or_else(default_threads);
        if let Err(e) = cmd_walk_contained(&parsed, threads) {
            if e.kind() != std::io::ErrorKind::BrokenPipe {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
        return;
    }
    if subcmd == "scan-posted-comments" {
        let Some(path) = args.get(2) else {
            eprintln!("usage: qwen-session-scan scan-posted-comments <transcript-path> --offset <bytes> --max-line-bytes <bytes>");
            std::process::exit(2);
        };
        let mut offset: Option<u64> = None;
        let mut max_line_bytes: Option<usize> = None;
        let mut i = 3usize;
        while i < args.len() {
            match args[i].as_str() {
                "--offset" => {
                    i += 1;
                    match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                        Some(v) => offset = Some(v),
                        None => {
                            eprintln!("invalid --offset");
                            std::process::exit(2);
                        }
                    }
                }
                "--max-line-bytes" => {
                    i += 1;
                    match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                        Some(v) => max_line_bytes = Some(v),
                        None => {
                            eprintln!("invalid --max-line-bytes");
                            std::process::exit(2);
                        }
                    }
                }
                other => {
                    eprintln!("unknown option: {}", other);
                    std::process::exit(2);
                }
            }
            i += 1;
        }
        let (Some(offset), Some(max_line_bytes)) = (offset, max_line_bytes) else {
            eprintln!("scan-posted-comments requires --offset and --max-line-bytes");
            std::process::exit(2);
        };
        match cmd_scan_posted_comments(path, offset, max_line_bytes) {
            Ok(()) => return,
            Err(PostedCommentsError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }
    if subcmd == "select-restore" {
        if let Err((code, msg)) = transcript_select::run_select_restore(&args[2..]) {
            eprintln!("qwen-session-scan: {}", msg);
            std::process::exit(code);
        }
        return;
    }
    if subcmd == "select-transcript-page" {
        if let Err((code, msg)) = transcript_select::run_select_transcript_page(&args[2..]) {
            eprintln!("qwen-session-scan: {}", msg);
            std::process::exit(code);
        }
        return;
    }
    let mut threads = default_threads();
    let mut max_files = DEFAULT_MAX_FILES;
    let mut has_max_files = false;
    let mut cursor_mtime: Option<f64> = None;
    let mut has_cursor_name = false;
    let mut start_offset: u64 = 0;
    let mut end_offset: u64 = u64::MAX;
    let mut max_line_bytes: usize = DEFAULT_MAX_LINE_BYTES;
    let mut has_max_line_bytes = false;
    let mut max_retained_bytes: usize = DEFAULT_MAX_RETAINED_BYTES;
    let mut max_index_bytes: usize = DEFAULT_MAX_INDEX_BYTES;
    let mut has_max_index_bytes = false;
    let mut query_stdin = false;
    let mut files_stdin = false;
    let mut readline_unicode_separators = false;
    let mut since_date = String::new();
    let mut emit_hash = false;
    let mut chunk_only = false;
    let mut compact_turn_projection = false;
    let mut collapse_turn_projection = false;
    let mut initial_state_stdin = false;
    let mut chunk_size: u64 = DEFAULT_PREFIX_CHUNK_SIZE;
    let mut has_chunk_size = false;
    let mut initial_linear_midstate: Option<String> = None;
    let mut initial_tail_midstate: Option<String> = None;
    let mut prefix_size: Option<u64> = None;
    let mut expected_chunk_root: Option<String> = None;
    let mut expected_sha256: Option<String> = None;
    let mut require_trailing_newline = false;
    let mut expected_session_id: Option<String> = None;
    let mut expected_size: Option<u64> = None;
    let mut expected_dev: Option<u64> = None;
    let mut expected_ino: Option<u64> = None;
    let mut max_bytes: Option<u64> = None;
    let mut text_cache_dir: Option<String> = None;
    let mut max_raw_files: Option<usize> = None;

    if subcmd == "summarize-usage" || subcmd == "scan-pr-commands" {
        let mut projects_dir: Option<String> = None;
        let mut since_ms: Option<f64> = None;
        let mut omit_execution_ids = false;
        let mut manifest_stdin = false;
        let mut i = 2usize;
        while i < args.len() {
            match args[i].as_str() {
                "--files-stdin" => {
                    files_stdin = true;
                }
                "--projects-dir" if subcmd == "summarize-usage" => {
                    i += 1;
                    let Some(v) = args.get(i) else {
                        eprintln!("--projects-dir requires a value");
                        std::process::exit(2);
                    };
                    projects_dir = Some(v.clone());
                }
                "--since-ms" if subcmd == "summarize-usage" => {
                    i += 1;
                    let Some(v) = args.get(i).and_then(|s| s.parse::<f64>().ok()) else {
                        eprintln!("--since-ms requires a finite number");
                        std::process::exit(2);
                    };
                    if !v.is_finite() {
                        eprintln!("--since-ms requires a finite number");
                        std::process::exit(2);
                    }
                    since_ms = Some(v);
                }
                "--omit-execution-ids" if subcmd == "summarize-usage" => {
                    omit_execution_ids = true;
                }
                "--manifest-stdin" if subcmd == "summarize-usage" => {
                    manifest_stdin = true;
                }
                "--readline-unicode-separators" if subcmd == "summarize-usage" => {
                    readline_unicode_separators = true;
                }
                "--threads" => {
                    i += 1;
                    if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                        threads = v.clamp(1, 32);
                    }
                }
                _ => {
                    eprintln!("unknown option: {}", args[i]);
                    std::process::exit(2);
                }
            }
            i += 1;
        }
        let res = if subcmd == "summarize-usage" {
            cmd_summarize_usage(
                threads,
                files_stdin,
                projects_dir.as_deref(),
                since_ms,
                omit_execution_ids,
                manifest_stdin,
                readline_unicode_separators,
            )
        } else {
            cmd_scan_pr_commands(threads, files_stdin)
        };
        if let Err(e) = res {
            eprintln!("qwen-session-scan: {}", e);
            std::process::exit(1);
        }
        return;
    }

    if args.len() < 3 {
        eprintln!("usage: qwen-session-scan <scan-catalog|scan-project-ids|prune-transcript|verify-prefix|search-sessions|search-sessions-text|build-search-text|scan-artifacts|scan-prompt-time|summarize-usage|aggregate-token-ledger|scan-pr-commands|scan-posted-comments|project-export|worker|--source-sha256> [path] [options]");
        std::process::exit(2);
    }

    let target = args[2].as_str();
    let mut i = 3usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = v.clamp(1, 32);
                }
            }
            "--max-files" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_files = v;
                    has_max_files = true;
                }
            }
            "--max-raw-files" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => max_raw_files = Some(v),
                    None => {
                        eprintln!("invalid --max-raw-files");
                        std::process::exit(2);
                    }
                }
            }
            "--text-cache-dir" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() && !v.starts_with("--") => {
                        text_cache_dir = Some(v.clone());
                    }
                    _ => {
                        eprintln!("--text-cache-dir requires a directory");
                        std::process::exit(2);
                    }
                }
            }
            "--cursor-mtime" => {
                i += 1;
                cursor_mtime = args.get(i).and_then(|s| s.parse::<f64>().ok());
            }
            "--cursor-inclusive" => {
                has_cursor_name = true;
            }
            "--start-offset" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    start_offset = v;
                }
            }
            "--end-offset" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    end_offset = v;
                }
            }
            "--max-line-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_line_bytes = v;
                    has_max_line_bytes = true;
                }
            }
            "--max-retained-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_retained_bytes = v;
                }
            }
            "--max-index-bytes" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => {
                        max_index_bytes = v;
                        has_max_index_bytes = true;
                    }
                    None => {
                        eprintln!("invalid --max-index-bytes");
                        std::process::exit(2);
                    }
                }
            }
            "--query-stdin" => {
                query_stdin = true;
            }
            "--since" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    since_date = v.clone();
                } else {
                    eprintln!("missing value for --since");
                    std::process::exit(2);
                }
            }
            "--emit-hash" => {
                emit_hash = true;
            }
            "--chunk-only" => {
                chunk_only = true;
            }
            "--compact-turn-projection" => {
                compact_turn_projection = true;
            }
            "--collapse-turn-projection" => {
                collapse_turn_projection = true;
            }
            "--initial-state-stdin" => {
                initial_state_stdin = true;
            }
            "--chunk-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => {
                        chunk_size = v;
                        has_chunk_size = true;
                    }
                    None => {
                        eprintln!("invalid --chunk-size");
                        std::process::exit(2);
                    }
                }
            }
            "--initial-linear-midstate" => {
                i += 1;
                match args.get(i) {
                    Some(v) => initial_linear_midstate = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --initial-linear-midstate");
                        std::process::exit(2);
                    }
                }
            }
            "--initial-tail-midstate" => {
                i += 1;
                match args.get(i) {
                    Some(v) => initial_tail_midstate = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --initial-tail-midstate");
                        std::process::exit(2);
                    }
                }
            }
            "--prefix-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => prefix_size = Some(v),
                    None => {
                        eprintln!("invalid --prefix-size");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-chunk-root" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_chunk_root = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --expected-chunk-root");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-sha256" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_sha256 = Some(v.clone()),
                    None => {
                        eprintln!("missing value for --expected-sha256");
                        std::process::exit(2);
                    }
                }
            }
            "--require-trailing-newline" => {
                require_trailing_newline = true;
            }
            "--expected-session-id" => {
                i += 1;
                match args.get(i) {
                    Some(v) if !v.is_empty() && !v.starts_with("--") => {
                        expected_session_id = Some(v.clone());
                    }
                    _ => {
                        eprintln!("missing value for --expected-session-id");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_size = Some(v),
                    None => {
                        eprintln!("invalid --expected-size");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-dev" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_dev = Some(v),
                    None => {
                        eprintln!("invalid --expected-dev");
                        std::process::exit(2);
                    }
                }
            }
            "--expected-ino" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => expected_ino = Some(v),
                    None => {
                        eprintln!("invalid --expected-ino");
                        std::process::exit(2);
                    }
                }
            }
            "--max-bytes" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => max_bytes = Some(v),
                    None => {
                        eprintln!("invalid --max-bytes");
                        std::process::exit(2);
                    }
                }
            }
            _ => {
                eprintln!("unknown option: {}", args[i]);
                std::process::exit(2);
            }
        }
        i += 1;
    }

    // Reject subcommand-specific hashing/verification flags passed to the wrong subcommand.
    if subcmd != "prune-transcript"
        && (emit_hash || initial_linear_midstate.is_some() || initial_tail_midstate.is_some())
    {
        eprintln!(
            "--emit-hash/--initial-*-midstate are only valid for prune-transcript"
        );
        std::process::exit(2);
    }
    if compact_turn_projection && subcmd != "prune-transcript" {
        eprintln!("--compact-turn-projection is only valid for prune-transcript");
        std::process::exit(2);
    }
    if collapse_turn_projection
        && (subcmd != "prune-transcript"
            || !compact_turn_projection
            || expected_session_id.is_none())
    {
        eprintln!(
            "--collapse-turn-projection requires prune-transcript --compact-turn-projection --expected-session-id"
        );
        std::process::exit(2);
    }
    if initial_state_stdin && !collapse_turn_projection {
        eprintln!("--initial-state-stdin requires --collapse-turn-projection");
        std::process::exit(2);
    }
    if chunk_only
        && (subcmd != "prune-transcript" || !emit_hash || initial_linear_midstate.is_some())
    {
        eprintln!(
            "--chunk-only requires prune-transcript --emit-hash without --initial-linear-midstate"
        );
        std::process::exit(2);
    }
    if subcmd != "verify-prefix"
        && (prefix_size.is_some()
            || expected_chunk_root.is_some()
            || expected_sha256.is_some()
            || require_trailing_newline)
    {
        eprintln!(
            "--prefix-size/--expected-*/--require-trailing-newline are only valid for verify-prefix"
        );
        std::process::exit(2);
    }
    if subcmd != "scan-prompt-time" && has_max_index_bytes {
        eprintln!("--max-index-bytes is only valid for scan-prompt-time");
        std::process::exit(2);
    }
    if subcmd != "prune-transcript" && subcmd != "verify-prefix" && has_chunk_size {
        eprintln!("--chunk-size is only valid for prune-transcript or verify-prefix");
        std::process::exit(2);
    }
    if (has_chunk_size
        || emit_hash
        || initial_tail_midstate.is_some()
        || subcmd == "verify-prefix")
        && !is_valid_prefix_chunk_size(chunk_size)
    {
        eprintln!("invalid --chunk-size");
        std::process::exit(2);
    }

    if subcmd != "project-export"
        && subcmd != "build-search-text"
        && !(subcmd == "prune-transcript" && collapse_turn_projection)
        && (expected_session_id.is_some()
            || expected_size.is_some()
            || expected_dev.is_some()
            || expected_ino.is_some()
            || max_bytes.is_some())
    {
        eprintln!(
            "--expected-session-id/--expected-size/--expected-dev/--expected-ino/--max-bytes are only valid for project-export or build-search-text"
        );
        std::process::exit(2);
    }
    if subcmd == "prune-transcript"
        && collapse_turn_projection
        && (expected_size.is_some()
            || expected_dev.is_some()
            || expected_ino.is_some()
            || max_bytes.is_some())
    {
        eprintln!("--expected-size/--expected-dev/--expected-ino/--max-bytes are not valid for prune-transcript");
        std::process::exit(2);
    }
    if subcmd == "build-search-text"
        && (expected_session_id.is_some()
            || expected_size.is_some()
            || expected_dev.is_some()
            || expected_ino.is_some())
    {
        eprintln!("--expected-* are only valid for project-export");
        std::process::exit(2);
    }

    if subcmd != "search-sessions-text"
        && subcmd != "build-search-text"
        && text_cache_dir.is_some()
    {
        eprintln!("--text-cache-dir is only valid for search-sessions-text or build-search-text");
        std::process::exit(2);
    }
    if subcmd != "search-sessions-text" && max_raw_files.is_some() {
        eprintln!("--max-raw-files is only valid for search-sessions-text");
        std::process::exit(2);
    }

    if subcmd == "build-search-text" {
        let cache_dir = match text_cache_dir.as_deref() {
            Some(v) => v,
            None => {
                eprintln!("build-search-text requires --text-cache-dir");
                std::process::exit(2);
            }
        };
        match cmd_build_search_text(
            target,
            threads,
            max_files,
            max_bytes.unwrap_or(DEFAULT_BUILD_SEARCH_TEXT_MAX_BYTES),
            std::path::PathBuf::from(cache_dir),
        ) {
            Ok(()) => return,
            Err(e) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "search-sessions-text" {
        let cache_dir = match text_cache_dir.as_deref() {
            Some(v) => v,
            None => {
                eprintln!("search-sessions-text requires --text-cache-dir");
                std::process::exit(2);
            }
        };
        match cmd_search_sessions_text(
            target,
            threads,
            max_files,
            query_stdin,
            TextCacheOptions {
                dir: std::path::PathBuf::from(cache_dir),
                max_raw_files: max_raw_files.unwrap_or(max_files),
            },
        ) {
            Ok(()) => return,
            Err(e) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "project-export" {
        let export_max_line_bytes = if has_max_line_bytes {
            max_line_bytes
        } else {
            EXPORT_MAX_LINE_BYTES_DEFAULT
        };
        match cmd_project_export(
            target,
            &ProjectExportOptions {
                expected_session_id: expected_session_id.as_deref(),
                expected_size,
                expected_dev,
                expected_ino,
                max_bytes,
                max_line_bytes: export_max_line_bytes,
            },
        ) {
            Ok(()) => return,
            Err(e) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "prune-transcript" {
        let res = if collapse_turn_projection {
            cmd_collapse_turn_projection(
                target,
                CollapseTurnProjectionOptions {
                    start_offset,
                    end_offset,
                    max_line_bytes,
                    threads,
                    emit_hash,
                    chunk_only,
                    chunk_size,
                    initial_linear_midstate: initial_linear_midstate.as_deref(),
                    initial_tail_midstate: initial_tail_midstate.as_deref(),
                    expected_session_id: expected_session_id.as_deref().unwrap_or(""),
                    initial_state_stdin,
                },
            )
        } else {
            cmd_prune_transcript(
                target,
                PruneTranscriptOptions {
                    start_offset,
                    end_offset,
                    max_line_bytes,
                    threads,
                    emit_hash,
                    chunk_only,
                    compact_turn: compact_turn_projection,
                    chunk_size,
                    initial_linear_midstate: initial_linear_midstate.as_deref(),
                    initial_tail_midstate: initial_tail_midstate.as_deref(),
                },
            )
        };
        match res {
            Ok(()) => return,
            Err(PruneError::LineTooLarge(measured)) => {
                eprintln!(
                    "{{\"code\":\"line_too_large\",\"measuredBytes\":{}}}",
                    measured
                );
                std::process::exit(EXIT_CODE_LINE_TOO_LARGE);
            }
            Err(PruneError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "scan-artifacts" {
        match cmd_scan_artifacts(target, threads, max_line_bytes, max_retained_bytes) {
            Ok(()) => return,
            Err(ArtifactScanError::Usage(msg)) => {
                eprintln!("qwen-session-scan: {}", msg);
                std::process::exit(2);
            }
            Err(ArtifactScanError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    if subcmd == "scan-prompt-time" {
        match cmd_scan_prompt_time(target, threads, max_line_bytes, max_index_bytes) {
            Ok(()) => return,
            Err(PromptTimeScanError::Usage(msg)) => {
                eprintln!("qwen-session-scan: {}", msg);
                std::process::exit(2);
            }
            Err(PromptTimeScanError::Io(e)) => {
                eprintln!("qwen-session-scan: {}", e);
                std::process::exit(1);
            }
        }
    }

    let res = match subcmd {
        "scan-catalog" => {
            cmd_scan_catalog(target, threads, max_files, cursor_mtime, has_cursor_name)
        }
        "scan-project-ids" => cmd_scan_project_ids(target, threads, max_files),
        "dir-fingerprint" => cmd_dir_fingerprint(
            target,
            threads,
            if has_max_files {
                max_files
            } else {
                DEFAULT_DIR_FINGERPRINT_MAX_FILES
            },
        ),
        "search-sessions" => cmd_search_sessions(target, threads, max_files, query_stdin),
        "aggregate-token-ledger" => cmd_aggregate_token_ledger(target, &since_date, threads),
        "verify-prefix" => {
            let psize = match prefix_size {
                Some(v) => v,
                None => {
                    eprintln!("verify-prefix requires --prefix-size");
                    std::process::exit(2);
                }
            };
            if expected_chunk_root.is_none() == expected_sha256.is_none() {
                eprintln!(
                    "verify-prefix requires exactly one of --expected-chunk-root or --expected-sha256"
                );
                std::process::exit(2);
            }
            if let Some(hex) = expected_chunk_root.as_deref() {
                if hex.len() != 64 || hex_decode(hex).is_none() {
                    eprintln!("invalid --expected-chunk-root");
                    std::process::exit(2);
                }
            }
            if let Some(hex) = expected_sha256.as_deref() {
                if hex.len() != 64 || hex_decode(hex).is_none() {
                    eprintln!("invalid --expected-sha256");
                    std::process::exit(2);
                }
            }
            cmd_verify_prefix(
                target,
                psize,
                chunk_size,
                expected_chunk_root.as_deref(),
                expected_sha256.as_deref(),
                require_trailing_newline,
                threads,
            )
        }
        _ => {
            eprintln!("unknown subcommand: {}", subcmd);
            std::process::exit(2);
        }
    };

    if let Err(e) = res {
        eprintln!("qwen-session-scan: {}", e);
        std::process::exit(1);
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::io::{self, Write};

    pub(crate) struct RecordingWriter {
        buf: Vec<u8>,
        pub(crate) flushed_frames: Vec<String>,
    }

    impl RecordingWriter {
        pub(crate) fn new() -> Self {
            Self {
                buf: Vec::new(),
                flushed_frames: Vec::new(),
            }
        }
    }

    impl Write for RecordingWriter {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.buf.extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            self.flushed_frames
                .push(String::from_utf8(std::mem::take(&mut self.buf)).unwrap());
            Ok(())
        }
    }
}
