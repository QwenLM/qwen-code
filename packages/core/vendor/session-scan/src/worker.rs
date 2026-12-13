// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Persistent NDJSON worker subcommand (`qwen-session-scan worker`) with
// bounded shared thread pool, multiplexed out-of-order responses, cooperative
// cancellation, streaming chunk output, and automatic EOF shutdown so the
// worker never outlives its parent process.

use std::collections::{HashMap, VecDeque};
use std::io::{self, BufRead, BufReader, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use crate::artifacts::{
    cmd_scan_artifacts_with_io, ArtifactScanError, DEFAULT_MAX_RETAINED_BYTES,
};
use crate::catalog::{cmd_scan_catalog_to, cmd_scan_project_ids_to, DEFAULT_MAX_FILES};
use crate::json::{write_json_str, JsonParser};
use crate::ledger::cmd_aggregate_token_ledger_to;
use crate::platform::default_threads;
use crate::pr_commands::cmd_scan_pr_commands_with_io;
use crate::prompt_time::{
    cmd_scan_prompt_time_with_io, PromptTimeScanError, DEFAULT_MAX_INDEX_BYTES,
};
use crate::prune::DEFAULT_MAX_LINE_BYTES;
use crate::sha256::{hex_decode, is_valid_prefix_chunk_size, DEFAULT_PREFIX_CHUNK_SIZE};
use crate::verify_prefix::cmd_verify_prefix_to;

pub(crate) const WORKER_PROTOCOL_VERSION: u32 = 1;

pub(crate) const WORKER_CAPABILITIES: &[&str] = &[
    "scan-catalog",
    "scan-project-ids",
    "verify-prefix",
    "scan-prompt-time",
    "scan-pr-commands",
    "scan-artifacts",
    "aggregate-token-ledger",
];

const MAX_REQUEST_LINE_BYTES: usize = 32 * 1024 * 1024;
const MAX_QUEUED_TASKS: usize = 256;
const STREAM_CHUNK_THRESHOLD_BYTES: usize = 256 * 1024;
const STREAM_FLUSH_BYTES: usize = 64 * 1024;

pub(crate) fn default_worker_threads() -> usize {
    thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4)
}

pub(crate) fn cmd_worker(explicit_threads: Option<usize>, source_sha256: &str) -> io::Result<()> {
    let pool_threads = explicit_threads
        .map(|n| n.clamp(1, 32))
        .unwrap_or_else(default_worker_threads);
    let total_budget = explicit_threads
        .map(|n| n.clamp(1, 32))
        .unwrap_or_else(|| default_threads().max(pool_threads));
    let stdin = io::stdin();
    let reader = BufReader::with_capacity(64 * 1024, stdin.lock());
    let writer = io::stdout();
    run_worker_loop_with_budget(reader, writer, pool_threads, total_budget, source_sha256)
}

struct WorkerRequest {
    id: u64,
    op: String,
    args: Vec<String>,
    stdin: String,
    stream: bool,
    force: bool,
}

struct WorkerError {
    code: &'static str,
    exit_code: i32,
    message: String,
}

impl WorkerError {
    fn usage(msg: impl Into<String>) -> Self {
        Self {
            code: "usage",
            exit_code: 2,
            message: msg.into(),
        }
    }

    fn io(err: io::Error) -> Self {
        Self {
            code: "io",
            exit_code: 1,
            message: err.to_string(),
        }
    }

    fn unsupported(op: &str) -> Self {
        Self {
            code: "unsupported_op",
            exit_code: 2,
            message: format!("unsupported worker op: {}", op),
        }
    }
}

struct FrameSink<W: Write> {
    out: Mutex<W>,
    broken_pipe: AtomicBool,
}

impl<W: Write> FrameSink<W> {
    fn new(writer: W) -> Self {
        Self {
            out: Mutex::new(writer),
            broken_pipe: AtomicBool::new(false),
        }
    }

    fn is_broken(&self) -> bool {
        self.broken_pipe.load(Ordering::Relaxed)
    }

    fn write_frame(&self, frame: &[u8]) -> io::Result<()> {
        if self.is_broken() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "worker stdout closed",
            ));
        }
        let mut guard = self.out.lock().unwrap_or_else(|e| e.into_inner());
        let res = guard.write_all(frame).and_then(|()| guard.flush());
        if let Err(ref e) = res {
            if e.kind() == io::ErrorKind::BrokenPipe {
                self.broken_pipe.store(true, Ordering::Relaxed);
            }
        }
        res
    }

    fn write_ready(&self, source_sha256: &str, pool_threads: usize) -> io::Result<()> {
        let mut buf = Vec::with_capacity(256);
        write!(
            buf,
            "{{\"id\":0,\"type\":\"ready\",\"version\":{},\"sourceSha256\":",
            WORKER_PROTOCOL_VERSION
        )?;
        write_json_str(&mut buf, source_sha256)?;
        write!(buf, ",\"poolThreads\":{},\"capabilities\":[", pool_threads)?;
        for (idx, cap) in WORKER_CAPABILITIES.iter().enumerate() {
            if idx > 0 {
                buf.push(b',');
            }
            write_json_str(&mut buf, cap)?;
        }
        buf.extend_from_slice(b"]}\n");
        self.write_frame(&buf)
    }

    fn write_pong(&self, id: u64) -> io::Result<()> {
        let mut buf = Vec::with_capacity(48);
        writeln!(buf, "{{\"id\":{},\"type\":\"pong\"}}", id)?;
        self.write_frame(&buf)
    }

    fn write_shutdown_ack(&self, id: u64) -> io::Result<()> {
        let mut buf = Vec::with_capacity(64);
        writeln!(buf, "{{\"id\":{},\"type\":\"shutdown_ack\"}}", id)?;
        self.write_frame(&buf)
    }

    fn write_ok(&self, id: u64, stdout: &str) -> io::Result<()> {
        let mut buf = Vec::with_capacity(stdout.len() + 64);
        write!(buf, "{{\"id\":{},\"type\":\"ok\",\"stdout\":", id)?;
        write_json_str(&mut buf, stdout)?;
        buf.extend_from_slice(b"}\n");
        self.write_frame(&buf)
    }

    fn write_chunk(&self, id: u64, data: &str) -> io::Result<()> {
        let mut buf = Vec::with_capacity(data.len() + 64);
        write!(buf, "{{\"id\":{},\"type\":\"chunk\",\"data\":", id)?;
        write_json_str(&mut buf, data)?;
        buf.extend_from_slice(b"}\n");
        self.write_frame(&buf)
    }

    fn write_done(&self, id: u64) -> io::Result<()> {
        let mut buf = Vec::with_capacity(48);
        writeln!(buf, "{{\"id\":{},\"type\":\"done\"}}", id)?;
        self.write_frame(&buf)
    }

    fn write_cancelled(&self, id: u64) -> io::Result<()> {
        let mut buf = Vec::with_capacity(56);
        writeln!(buf, "{{\"id\":{},\"type\":\"cancelled\"}}", id)?;
        self.write_frame(&buf)
    }

    fn write_error(
        &self,
        id: u64,
        code: &str,
        exit_code: i32,
        message: &str,
    ) -> io::Result<()> {
        let mut buf = Vec::with_capacity(message.len() + 96);
        write!(buf, "{{\"id\":{},\"type\":\"error\",\"code\":", id)?;
        write_json_str(&mut buf, code)?;
        write!(buf, ",\"exitCode\":{},\"message\":", exit_code)?;
        write_json_str(&mut buf, message)?;
        buf.extend_from_slice(b"}\n");
        self.write_frame(&buf)
    }
}

/// Shared concurrency budget across all running tasks so concurrent requests
/// do not oversubscribe CPU cores when subcommands spawn inner `thread::scope`
/// workers.
struct ThreadBudget {
    total_cap: usize,
    extra_available: AtomicUsize,
}

impl ThreadBudget {
    fn new(total_cap: usize) -> Self {
        let cap = total_cap.max(1);
        Self {
            total_cap: cap,
            extra_available: AtomicUsize::new(cap.saturating_sub(1)),
        }
    }

    /// Acquires a fair share of inner worker threads given `active_tasks`
    /// currently in flight or queued, preventing the first task in a concurrent
    /// burst from starving sibling tasks while keeping solo requests at full speed.
    fn acquire_fair(&self, desired_total: usize, active_tasks: usize) -> ThreadBudgetGuard<'_> {
        let fair_cap = (self.total_cap / active_tasks.max(1)).max(1);
        self.acquire(desired_total.min(fair_cap))
    }

    fn acquire(&self, desired_total: usize) -> ThreadBudgetGuard<'_> {
        let want_extra = desired_total.saturating_sub(1);
        if want_extra == 0 {
            return ThreadBudgetGuard {
                budget: self,
                borrowed: 0,
            };
        }
        let mut cur = self.extra_available.load(Ordering::Relaxed);
        loop {
            let take = cur.min(want_extra);
            if take == 0 {
                return ThreadBudgetGuard {
                    budget: self,
                    borrowed: 0,
                };
            }
            match self.extra_available.compare_exchange_weak(
                cur,
                cur - take,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    return ThreadBudgetGuard {
                        budget: self,
                        borrowed: take,
                    };
                }
                Err(next) => cur = next,
            }
        }
    }
}

struct ThreadBudgetGuard<'a> {
    budget: &'a ThreadBudget,
    borrowed: usize,
}

impl<'a> ThreadBudgetGuard<'a> {
    fn total_threads(&self) -> usize {
        1 + self.borrowed
    }
}

impl Drop for ThreadBudgetGuard<'_> {
    fn drop(&mut self) {
        if self.borrowed > 0 {
            self.budget
                .extra_available
                .fetch_add(self.borrowed, Ordering::Release);
        }
    }
}

/// Captures subcommand output and either emits a single `ok` frame for compact
/// responses or streams UTF-8-aligned `chunk` frames followed by `done`.
struct WorkerOutputSink<W: Write> {
    id: u64,
    stream_mode: bool,
    emitted_chunk: bool,
    buf: Vec<u8>,
    cancel: Arc<AtomicBool>,
    sink: Arc<FrameSink<W>>,
}

impl<W: Write> WorkerOutputSink<W> {
    fn new(
        id: u64,
        stream_mode: bool,
        cancel: Arc<AtomicBool>,
        sink: Arc<FrameSink<W>>,
    ) -> Self {
        Self {
            id,
            stream_mode,
            emitted_chunk: false,
            buf: Vec::with_capacity(if stream_mode { 16 * 1024 } else { 8 * 1024 }),
            cancel,
            sink,
        }
    }

    fn cancelled_err() -> io::Error {
        io::Error::new(io::ErrorKind::BrokenPipe, "worker request cancelled")
    }

    fn flush_utf8_prefix(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        if self.cancel.load(Ordering::Relaxed) || self.sink.is_broken() {
            return Err(Self::cancelled_err());
        }
        match std::str::from_utf8(&self.buf) {
            Ok(text) => {
                self.emitted_chunk = true;
                self.sink.write_chunk(self.id, text)?;
                self.buf.clear();
                Ok(())
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if err.error_len().is_none() {
                    // Trailing incomplete multi-byte UTF-8 sequence (1..=3 bytes);
                    // keep those trailing bytes for the next write.
                    if valid_up_to > 0 {
                        let prefix = std::str::from_utf8(&self.buf[..valid_up_to])
                            .expect("valid UTF-8 prefix");
                        self.emitted_chunk = true;
                        self.sink.write_chunk(self.id, prefix)?;
                        self.buf.drain(..valid_up_to);
                    }
                    Ok(())
                } else {
                    let lossy = String::from_utf8_lossy(&self.buf);
                    self.emitted_chunk = true;
                    self.sink.write_chunk(self.id, &lossy)?;
                    self.buf.clear();
                    Ok(())
                }
            }
        }
    }

    fn finish_success(mut self) -> io::Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            return self.sink.write_cancelled(self.id);
        }
        if !self.stream_mode && !self.emitted_chunk {
            let text = String::from_utf8_lossy(&self.buf);
            return self.sink.write_ok(self.id, &text);
        }
        if !self.buf.is_empty() {
            let text = String::from_utf8_lossy(&self.buf);
            self.sink.write_chunk(self.id, &text)?;
            self.buf.clear();
        }
        self.sink.write_done(self.id)
    }
}

impl<W: Write> Write for WorkerOutputSink<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) || self.sink.is_broken() {
            return Err(Self::cancelled_err());
        }
        self.buf.extend_from_slice(data);
        if self.stream_mode && self.buf.len() >= STREAM_FLUSH_BYTES {
            self.flush_utf8_prefix()?;
        } else if !self.stream_mode && self.buf.len() > STREAM_CHUNK_THRESHOLD_BYTES {
            self.emitted_chunk = true;
            self.flush_utf8_prefix()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.cancel.load(Ordering::Relaxed) || self.sink.is_broken() {
            return Err(Self::cancelled_err());
        }
        if self.stream_mode || self.emitted_chunk {
            self.flush_utf8_prefix()?;
        }
        Ok(())
    }
}

struct QueuedTask {
    req: WorkerRequest,
    cancel: Arc<AtomicBool>,
}

struct QueueState {
    queue: VecDeque<QueuedTask>,
    closed: bool,
}

struct WorkerRuntime<W: Write> {
    sink: Arc<FrameSink<W>>,
    queue_lock: Mutex<QueueState>,
    queue_cv: Condvar,
    active_cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    pending_tasks: AtomicUsize,
    budget: ThreadBudget,
    total_budget: usize,
    shutting_down: AtomicBool,
}

impl<W: Write> WorkerRuntime<W> {
    fn acquire_task_threads(&self, explicit_threads: Option<usize>) -> ThreadBudgetGuard<'_> {
        let desired = explicit_threads.unwrap_or(self.total_budget);
        let active = self.pending_tasks.load(Ordering::Relaxed).max(1);
        self.budget.acquire_fair(desired, active)
    }

    fn cancel_all(&self) {
        let guard = self.active_cancels.lock().unwrap_or_else(|e| e.into_inner());
        for flag in guard.values() {
            flag.store(true, Ordering::Relaxed);
        }
    }

    fn cancel_one(&self, id: u64) {
        let guard = self.active_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = guard.get(&id) {
            flag.store(true, Ordering::Relaxed);
        }
    }

    fn remove_active(&self, id: u64) {
        let mut guard = self.active_cancels.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&id);
    }
}

pub(crate) fn run_worker_loop_with_budget<R: BufRead, W: Write + Send + 'static>(
    mut reader: R,
    writer: W,
    pool_threads: usize,
    total_budget: usize,
    source_sha256: &str,
) -> io::Result<()> {
    let pool_threads = pool_threads.clamp(1, 32);
    let total_budget = total_budget.clamp(pool_threads, 32);
    let sink = Arc::new(FrameSink::new(writer));
    if let Err(e) = sink.write_ready(source_sha256, pool_threads) {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(e);
    }

    let runtime = Arc::new(WorkerRuntime {
        sink: Arc::clone(&sink),
        queue_lock: Mutex::new(QueueState {
            queue: VecDeque::new(),
            closed: false,
        }),
        queue_cv: Condvar::new(),
        active_cancels: Mutex::new(HashMap::new()),
        pending_tasks: AtomicUsize::new(0),
        budget: ThreadBudget::new(total_budget),
        total_budget,
        shutting_down: AtomicBool::new(false),
    });

    let mut handles = Vec::with_capacity(pool_threads);
    for _ in 0..pool_threads {
        let rt = Arc::clone(&runtime);
        handles.push(thread::spawn(move || worker_thread_main(rt)));
    }

    let mut shutdown_ack_id: Option<u64> = None;
    let mut force_cancel_on_exit = false;
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    loop {
        if runtime.sink.is_broken() || runtime.shutting_down.load(Ordering::Relaxed) {
            if runtime.sink.is_broken() {
                force_cancel_on_exit = true;
            }
            break;
        }
        match read_line_bounded(&mut reader, &mut line_buf, MAX_REQUEST_LINE_BYTES) {
            Ok(LineRead::Eof) => {
                // Unexpected stdin EOF without a graceful `shutdown` frame
                // means the parent process died or dropped the pipe: cancel
                // queued and in-flight work immediately instead of burning CPU.
                force_cancel_on_exit = true;
                break;
            }
            Ok(LineRead::TooLong) => {
                let _ = runtime.sink.write_error(
                    0,
                    "invalid_request",
                    2,
                    "request line exceeds limit",
                );
                continue;
            }
            Ok(LineRead::Line) => {}
            Err(_) => {
                force_cancel_on_exit = true;
                break;
            }
        }

        let trimmed = trim_line_bytes(&line_buf);
        if trimmed.is_empty() {
            continue;
        }

        let req = match parse_worker_request(trimmed) {
            Ok(r) => r,
            Err(msg) => {
                let _ = runtime.sink.write_error(0, "invalid_request", 2, &msg);
                continue;
            }
        };

        match req.op.as_str() {
            "ping" => {
                let _ = runtime.sink.write_pong(req.id);
                continue;
            }
            "cancel" => {
                if req.id == 0 {
                    let _ = runtime.sink.write_error(
                        0,
                        "invalid_request",
                        2,
                        "cancel requires id >= 1",
                    );
                } else {
                    runtime.cancel_one(req.id);
                }
                continue;
            }
            "shutdown" => {
                runtime.shutting_down.store(true, Ordering::Relaxed);
                if req.force {
                    force_cancel_on_exit = true;
                    runtime.cancel_all();
                }
                shutdown_ack_id = Some(req.id);
                break;
            }
            _ => {}
        }

        if req.id == 0 {
            let _ = runtime.sink.write_error(
                0,
                "invalid_request",
                2,
                "task request requires id >= 1",
            );
            continue;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut active = runtime
                .active_cancels
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if active.contains_key(&req.id) {
                let _ = runtime.sink.write_error(
                    req.id,
                    "invalid_request",
                    2,
                    "duplicate in-flight request id",
                );
                continue;
            }
            active.insert(req.id, Arc::clone(&cancel));
        }

        let mut q = runtime
            .queue_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if q.closed {
            drop(q);
            runtime.remove_active(req.id);
            let _ = runtime.sink.write_cancelled(req.id);
            break;
        }
        if q.queue.len() >= MAX_QUEUED_TASKS {
            drop(q);
            runtime.remove_active(req.id);
            let _ = runtime
                .sink
                .write_error(req.id, "busy", 1, "worker queue full");
            continue;
        }
        q.queue.push_back(QueuedTask { req, cancel });
        runtime.pending_tasks.fetch_add(1, Ordering::Relaxed);
        drop(q);
        runtime.queue_cv.notify_one();
    }

    // Stop accepting new tasks, cancel everything on forced shutdown / broken
    // pipe, drain worker threads, and emit shutdown_ack as the final frame.
    runtime.shutting_down.store(true, Ordering::Relaxed);
    if force_cancel_on_exit || runtime.sink.is_broken() {
        runtime.cancel_all();
    }
    {
        let mut q = runtime
            .queue_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        q.closed = true;
    }
    runtime.queue_cv.notify_all();

    for handle in handles {
        let _ = handle.join();
    }
    if let Some(ack_id) = shutdown_ack_id {
        if !runtime.sink.is_broken() {
            let _ = runtime.sink.write_shutdown_ack(ack_id);
        }
    }
    Ok(())
}

fn worker_thread_main<W: Write + Send>(runtime: Arc<WorkerRuntime<W>>) {
    loop {
        let task = {
            let mut q = runtime
                .queue_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            while q.queue.is_empty() && !q.closed {
                q = runtime
                    .queue_cv
                    .wait(q)
                    .unwrap_or_else(|e| e.into_inner());
            }
            match q.queue.pop_front() {
                Some(t) => t,
                None => break,
            }
        };

        let id = task.req.id;
        let cancel = task.cancel;
        let result = if cancel.load(Ordering::Relaxed) {
            if !runtime.sink.is_broken() {
                let _ = runtime.sink.write_cancelled(id);
            }
            Ok(())
        } else {
            execute_worker_task(&runtime, task.req, Arc::clone(&cancel))
        };

        runtime.remove_active(id);
        runtime.pending_tasks.fetch_sub(1, Ordering::Relaxed);

        if runtime.sink.is_broken() {
            runtime.cancel_all();
        } else if let Err(err) = result {
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(id);
            } else {
                let _ = runtime
                    .sink
                    .write_error(id, err.code, err.exit_code, &err.message);
            }
        }
    }
}

fn execute_worker_task<W: Write + Send>(
    runtime: &WorkerRuntime<W>,
    req: WorkerRequest,
    cancel: Arc<AtomicBool>,
) -> Result<(), WorkerError> {
    let mut output_sink = WorkerOutputSink::new(
        req.id,
        req.stream,
        Arc::clone(&cancel),
        Arc::clone(&runtime.sink),
    );

    match req.op.as_str() {
        "scan-catalog" => {
            let parsed = parse_scan_catalog_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_scan_catalog_to(
                &parsed.dir,
                permit.total_threads(),
                parsed.max_files,
                parsed.cursor_mtime,
                parsed.cursor_inclusive,
                &mut output_sink,
            )
            .map_err(WorkerError::io)?;
        }
        "scan-project-ids" => {
            let parsed = parse_scan_project_ids_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_scan_project_ids_to(
                &parsed.dir,
                permit.total_threads(),
                parsed.max_files,
                &mut output_sink,
            )
            .map_err(WorkerError::io)?;
        }
        "verify-prefix" => {
            let parsed = parse_verify_prefix_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_verify_prefix_to(
                &parsed.file_path,
                parsed.prefix_size,
                parsed.chunk_size,
                parsed.expected_chunk_root.as_deref(),
                parsed.expected_sha256.as_deref(),
                parsed.require_trailing_newline,
                permit.total_threads(),
                &mut output_sink,
            )
            .map_err(WorkerError::io)?;
        }
        "scan-prompt-time" => {
            let parsed = parse_scan_prompt_time_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_scan_prompt_time_with_io(
                &parsed.target,
                permit.total_threads(),
                parsed.max_line_bytes,
                parsed.max_index_bytes,
                req.stdin.as_bytes(),
                &mut output_sink,
                &cancel,
            )
            .map_err(|e| match e {
                PromptTimeScanError::Usage(m) => WorkerError::usage(m),
                PromptTimeScanError::Io(ioe) => WorkerError::io(ioe),
            })?;
        }
        "scan-pr-commands" => {
            let parsed = parse_scan_pr_commands_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_scan_pr_commands_with_io(
                permit.total_threads(),
                parsed.files_stdin,
                &req.stdin,
                &mut output_sink,
                &cancel,
            )
            .map_err(|e| {
                if e.kind() == io::ErrorKind::InvalidInput {
                    WorkerError::usage(e.to_string())
                } else {
                    WorkerError::io(e)
                }
            })?;
        }
        "scan-artifacts" => {
            let parsed = parse_scan_artifacts_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_scan_artifacts_with_io(
                &parsed.target,
                permit.total_threads(),
                parsed.max_line_bytes,
                parsed.max_retained_bytes,
                req.stdin.as_bytes(),
                &mut output_sink,
                &cancel,
            )
            .map_err(|e| match e {
                ArtifactScanError::Usage(m) => WorkerError::usage(m),
                ArtifactScanError::Io(ioe) => WorkerError::io(ioe),
            })?;
        }
        "aggregate-token-ledger" => {
            let parsed = parse_aggregate_token_ledger_args(&req.args)?;
            let permit = runtime.acquire_task_threads(parsed.threads);
            if cancel.load(Ordering::Relaxed) {
                let _ = runtime.sink.write_cancelled(req.id);
                return Ok(());
            }
            cmd_aggregate_token_ledger_to(
                &parsed.file_path,
                &parsed.since_date,
                permit.total_threads(),
                &mut output_sink,
            )
            .map_err(WorkerError::io)?;
        }
        other => return Err(WorkerError::unsupported(other)),
    }

    if let Err(e) = output_sink.finish_success() {
        if e.kind() != io::ErrorKind::BrokenPipe {
            return Err(WorkerError::io(e));
        }
    }
    Ok(())
}

// ---------- Per-op CLI argument parsers (parity with main.rs) ----------

struct ScanCatalogArgs {
    dir: String,
    threads: Option<usize>,
    max_files: usize,
    cursor_mtime: Option<f64>,
    cursor_inclusive: bool,
}

fn parse_scan_catalog_args(args: &[String]) -> Result<ScanCatalogArgs, WorkerError> {
    let Some(dir) = args.first() else {
        return Err(WorkerError::usage("scan-catalog requires a target path"));
    };
    let mut threads = None;
    let mut max_files = DEFAULT_MAX_FILES;
    let mut cursor_mtime = None;
    let mut cursor_inclusive = false;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            "--max-files" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_files = v;
                }
            }
            "--cursor-mtime" => {
                i += 1;
                cursor_mtime = args.get(i).and_then(|s| s.parse::<f64>().ok());
            }
            "--cursor-inclusive" => {
                cursor_inclusive = true;
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(ScanCatalogArgs {
        dir: dir.clone(),
        threads,
        max_files,
        cursor_mtime,
        cursor_inclusive,
    })
}

struct ScanProjectIdsArgs {
    dir: String,
    threads: Option<usize>,
    max_files: usize,
}

fn parse_scan_project_ids_args(args: &[String]) -> Result<ScanProjectIdsArgs, WorkerError> {
    let Some(dir) = args.first() else {
        return Err(WorkerError::usage(
            "scan-project-ids requires a target path",
        ));
    };
    let mut threads = None;
    let mut max_files = DEFAULT_MAX_FILES;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            "--max-files" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_files = v;
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(ScanProjectIdsArgs {
        dir: dir.clone(),
        threads,
        max_files,
    })
}

struct VerifyPrefixArgs {
    file_path: String,
    prefix_size: u64,
    chunk_size: u64,
    expected_chunk_root: Option<String>,
    expected_sha256: Option<String>,
    require_trailing_newline: bool,
    threads: Option<usize>,
}

fn parse_verify_prefix_args(args: &[String]) -> Result<VerifyPrefixArgs, WorkerError> {
    let Some(file_path) = args.first() else {
        return Err(WorkerError::usage("verify-prefix requires a target path"));
    };
    let mut prefix_size: Option<u64> = None;
    let mut chunk_size: u64 = DEFAULT_PREFIX_CHUNK_SIZE;
    let mut expected_chunk_root: Option<String> = None;
    let mut expected_sha256: Option<String> = None;
    let mut require_trailing_newline = false;
    let mut threads = None;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--prefix-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => prefix_size = Some(v),
                    None => return Err(WorkerError::usage("invalid --prefix-size")),
                }
            }
            "--chunk-size" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    Some(v) => chunk_size = v,
                    None => return Err(WorkerError::usage("invalid --chunk-size")),
                }
            }
            "--expected-chunk-root" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_chunk_root = Some(v.clone()),
                    None => {
                        return Err(WorkerError::usage("missing value for --expected-chunk-root"))
                    }
                }
            }
            "--expected-sha256" => {
                i += 1;
                match args.get(i) {
                    Some(v) => expected_sha256 = Some(v.clone()),
                    None => return Err(WorkerError::usage("missing value for --expected-sha256")),
                }
            }
            "--require-trailing-newline" => {
                require_trailing_newline = true;
            }
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }

    if !is_valid_prefix_chunk_size(chunk_size) {
        return Err(WorkerError::usage("invalid --chunk-size"));
    }
    let Some(psize) = prefix_size else {
        return Err(WorkerError::usage("verify-prefix requires --prefix-size"));
    };
    if expected_chunk_root.is_none() == expected_sha256.is_none() {
        return Err(WorkerError::usage(
            "verify-prefix requires exactly one of --expected-chunk-root or --expected-sha256",
        ));
    }
    if let Some(hex) = expected_chunk_root.as_deref() {
        if hex.len() != 64 || hex_decode(hex).is_none() {
            return Err(WorkerError::usage("invalid --expected-chunk-root"));
        }
    }
    if let Some(hex) = expected_sha256.as_deref() {
        if hex.len() != 64 || hex_decode(hex).is_none() {
            return Err(WorkerError::usage("invalid --expected-sha256"));
        }
    }

    Ok(VerifyPrefixArgs {
        file_path: file_path.clone(),
        prefix_size: psize,
        chunk_size,
        expected_chunk_root,
        expected_sha256,
        require_trailing_newline,
        threads,
    })
}

struct ScanPromptTimeArgs {
    target: String,
    threads: Option<usize>,
    max_line_bytes: usize,
    max_index_bytes: usize,
}

fn parse_scan_prompt_time_args(args: &[String]) -> Result<ScanPromptTimeArgs, WorkerError> {
    let Some(target) = args.first() else {
        return Err(WorkerError::usage(
            "scan-prompt-time requires '-' as target",
        ));
    };
    let mut threads = None;
    let mut max_line_bytes = DEFAULT_MAX_LINE_BYTES;
    let mut max_index_bytes = DEFAULT_MAX_INDEX_BYTES;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            "--max-line-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_line_bytes = v;
                }
            }
            "--max-index-bytes" => {
                i += 1;
                match args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    Some(v) => max_index_bytes = v,
                    None => return Err(WorkerError::usage("invalid --max-index-bytes")),
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(ScanPromptTimeArgs {
        target: target.clone(),
        threads,
        max_line_bytes,
        max_index_bytes,
    })
}

struct ScanPrCommandsArgs {
    threads: Option<usize>,
    files_stdin: bool,
}

fn parse_scan_pr_commands_args(args: &[String]) -> Result<ScanPrCommandsArgs, WorkerError> {
    let mut threads = None;
    let mut files_stdin = false;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--files-stdin" => {
                files_stdin = true;
            }
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(ScanPrCommandsArgs {
        threads,
        files_stdin,
    })
}

struct ScanArtifactsArgs {
    target: String,
    threads: Option<usize>,
    max_line_bytes: usize,
    max_retained_bytes: usize,
}

fn parse_scan_artifacts_args(args: &[String]) -> Result<ScanArtifactsArgs, WorkerError> {
    let Some(target) = args.first() else {
        return Err(WorkerError::usage("scan-artifacts requires '-' as target"));
    };
    let mut threads = None;
    let mut max_line_bytes = DEFAULT_MAX_LINE_BYTES;
    let mut max_retained_bytes = DEFAULT_MAX_RETAINED_BYTES;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            "--max-line-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_line_bytes = v;
                }
            }
            "--max-retained-bytes" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_retained_bytes = v;
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(ScanArtifactsArgs {
        target: target.clone(),
        threads,
        max_line_bytes,
        max_retained_bytes,
    })
}

struct AggregateTokenLedgerArgs {
    file_path: String,
    since_date: String,
    threads: Option<usize>,
}

fn parse_aggregate_token_ledger_args(
    args: &[String],
) -> Result<AggregateTokenLedgerArgs, WorkerError> {
    let Some(file_path) = args.first() else {
        return Err(WorkerError::usage(
            "aggregate-token-ledger requires a target path",
        ));
    };
    let mut since_date = String::new();
    let mut threads = None;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--since" => {
                i += 1;
                match args.get(i) {
                    Some(v) => since_date = v.clone(),
                    None => return Err(WorkerError::usage("missing value for --since")),
                }
            }
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    threads = Some(v.clamp(1, 32));
                }
            }
            other => return Err(WorkerError::usage(format!("unknown option: {}", other))),
        }
        i += 1;
    }
    Ok(AggregateTokenLedgerArgs {
        file_path: file_path.clone(),
        since_date,
        threads,
    })
}

// ---------- Bounded NDJSON line reader & strict JSON request parser ----------

enum LineRead {
    Eof,
    Line,
    TooLong,
}

fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<LineRead> {
    buf.clear();
    let mut too_long = false;
    loop {
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if available.is_empty() {
            return if buf.is_empty() && !too_long {
                Ok(LineRead::Eof)
            } else if too_long {
                Ok(LineRead::TooLong)
            } else {
                Ok(LineRead::Line)
            };
        }
        let (consume, found_nl) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (available.len(), false),
        };
        if !too_long {
            if buf.len() + consume > max_bytes {
                too_long = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&available[..consume]);
            }
        }
        reader.consume(consume);
        if found_nl {
            return if too_long {
                Ok(LineRead::TooLong)
            } else {
                Ok(LineRead::Line)
            };
        }
    }
}

fn trim_line_bytes(mut b: &[u8]) -> &[u8] {
    while let Some(&first) = b.first() {
        if first == b' ' || first == b'\t' || first == b'\r' || first == b'\n' {
            b = &b[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = b.last() {
        if last == b' ' || last == b'\t' || last == b'\r' || last == b'\n' {
            b = &b[..b.len() - 1];
        } else {
            break;
        }
    }
    b
}

fn parse_json_u64(parser: &mut JsonParser<'_>) -> Result<u64, ()> {
    parser.skip_ws();
    let start = parser.i;
    while parser.i < parser.b.len() && parser.b[parser.i].is_ascii_digit() {
        parser.i += 1;
    }
    if parser.i == start {
        return Err(());
    }
    if parser.i < parser.b.len()
        && matches!(parser.b[parser.i], b'.' | b'e' | b'E')
    {
        return Err(());
    }
    let slice = &parser.b[start..parser.i];
    if slice.len() > 1 && slice[0] == b'0' {
        return Err(());
    }
    std::str::from_utf8(slice)
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or(())
}

fn parse_worker_request(bytes: &[u8]) -> Result<WorkerRequest, String> {
    let mut p = JsonParser::new(bytes);
    p.expect_byte(b'{')
        .map_err(|()| "request must be a JSON object".to_string())?;
    p.skip_ws();

    let mut id: Option<u64> = None;
    let mut op: Option<String> = None;
    let mut args: Vec<String> = Vec::new();
    let mut saw_args = false;
    let mut stdin_text = String::new();
    let mut saw_stdin = false;
    let mut stream = false;
    let mut saw_stream = false;
    let mut force = false;
    let mut saw_force = false;

    if p.peek() == Some(b'}') {
        p.i += 1;
    } else {
        loop {
            let key = p
                .parse_key()
                .map_err(|()| "invalid JSON key in request".to_string())?;
            p.expect_byte(b':')
                .map_err(|()| "expected ':' after key".to_string())?;
            match key.as_str() {
                "id" => {
                    if id.is_some() {
                        return Err("duplicate 'id' field".to_string());
                    }
                    id = Some(
                        parse_json_u64(&mut p)
                            .map_err(|()| "'id' must be a non-negative integer".to_string())?,
                    );
                }
                "op" => {
                    if op.is_some() {
                        return Err("duplicate 'op' field".to_string());
                    }
                    op = Some(
                        p.parse_string()
                            .map_err(|()| "'op' must be a string".to_string())?,
                    );
                }
                "args" => {
                    if saw_args {
                        return Err("duplicate 'args' field".to_string());
                    }
                    saw_args = true;
                    p.expect_byte(b'[')
                        .map_err(|()| "'args' must be an array of strings".to_string())?;
                    p.skip_ws();
                    if p.peek() == Some(b']') {
                        p.i += 1;
                    } else {
                        loop {
                            let item = p.parse_string().map_err(|()| {
                                "'args' elements must be strings".to_string()
                            })?;
                            args.push(item);
                            p.skip_ws();
                            match p.peek() {
                                Some(b',') => {
                                    p.i += 1;
                                }
                                Some(b']') => {
                                    p.i += 1;
                                    break;
                                }
                                _ => {
                                    return Err("malformed 'args' array".to_string());
                                }
                            }
                        }
                    }
                }
                "stdin" => {
                    if saw_stdin {
                        return Err("duplicate 'stdin' field".to_string());
                    }
                    saw_stdin = true;
                    stdin_text = p
                        .parse_string()
                        .map_err(|()| "'stdin' must be a string".to_string())?;
                }
                "stream" => {
                    if saw_stream {
                        return Err("duplicate 'stream' field".to_string());
                    }
                    saw_stream = true;
                    stream = p
                        .parse_bool()
                        .map_err(|()| "'stream' must be a boolean".to_string())?;
                }
                "force" => {
                    if saw_force {
                        return Err("duplicate 'force' field".to_string());
                    }
                    saw_force = true;
                    force = p
                        .parse_bool()
                        .map_err(|()| "'force' must be a boolean".to_string())?;
                }
                _ => {
                    p.skip_value(0)
                        .map_err(|()| "malformed value in request".to_string())?;
                }
            }
            p.skip_ws();
            match p.peek() {
                Some(b',') => {
                    p.i += 1;
                }
                Some(b'}') => {
                    p.i += 1;
                    break;
                }
                _ => return Err("malformed JSON request object".to_string()),
            }
        }
    }

    p.ensure_eof()
        .map_err(|()| "trailing bytes after JSON request".to_string())?;

    let id = id.ok_or_else(|| "missing required 'id' field".to_string())?;
    let op = op.ok_or_else(|| "missing required 'op' field".to_string())?;
    Ok(WorkerRequest {
        id,
        op,
        args,
        stdin: stdin_text,
        stream,
        force,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Cursor;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct SharedBuffer(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuffer {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "qwen-worker-{label}-{}-{nanos}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn run_session(input: &str, pool_threads: usize) -> Vec<String> {
        let mut full = input.to_string();
        if !full.contains("\"op\":\"shutdown\"") {
            if !full.ends_with('\n') && !full.is_empty() {
                full.push('\n');
            }
            full.push_str("{\"id\":0,\"op\":\"shutdown\"}\n");
        }
        let out_buf = Arc::new(Mutex::new(Vec::new()));
        let writer = SharedBuffer(Arc::clone(&out_buf));
        let cursor = Cursor::new(full.into_bytes());
        run_worker_loop_with_budget(cursor, writer, pool_threads, pool_threads, "deadbeef")
            .unwrap();
        let raw = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
        raw.lines().map(|l| l.to_string()).collect()
    }

    fn json_escape_str(s: &str) -> String {
        let mut out = Vec::new();
        write_json_str(&mut out, s).unwrap();
        String::from_utf8(out).unwrap()
    }

    // Enough entries that one catalog scan takes milliseconds, so a queued tail
    // cannot drain before stdin EOF or a cancel frame arrives.
    fn seed_slow_catalog(tmp: &TempDir, files: usize) {
        for i in 0..files {
            let sid = format!("11111111-1111-4111-8111-{i:012}");
            let path = tmp.0.join(format!("{sid}.jsonl"));
            fs::write(
                &path,
                format!(
                    "{{\"type\":\"user\",\"cwd\":\"/w\",\"sessionId\":\"{sid}\",\"timestamp\":\"2026-12-12T00:00:00.000Z\",\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"hello\"}}]}}}}\n"
                ),
            )
            .unwrap();
        }
    }

    #[test]
    fn worker_ready_ping_shutdown_and_invalid_frames() {
        let input = concat!(
            "{\"id\":0,\"op\":\"ping\"}\n",
            "{\"id\":7,\"op\":\"ping\"}\n",
            "not-json\n",
            "{\"id\":0,\"op\":\"scan-catalog\",\"args\":[\"/tmp\"]}\n",
            "{\"id\":9,\"op\":\"no-such-op\",\"args\":[]}\n",
            "{\"id\":0,\"op\":\"shutdown\"}\n",
        );
        let lines = run_session(input, 2);
        assert!(lines[0].contains("\"type\":\"ready\""));
        assert!(lines[0].contains("\"sourceSha256\":\"deadbeef\""));
        assert!(lines[0].contains("\"poolThreads\":2"));
        assert!(lines[0].contains("\"scan-catalog\""));
        assert!(lines.iter().any(|l| l == "{\"id\":0,\"type\":\"pong\"}"));
        assert!(lines.iter().any(|l| l == "{\"id\":7,\"type\":\"pong\"}"));
        assert!(lines
            .iter()
            .any(|l| l.contains("\"id\":0,\"type\":\"error\",\"code\":\"invalid_request\"")));
        // Two distinct id-0 rejections: the malformed line and the id-0 task
        // frame. An existential check is satisfied by the malformed line alone,
        // so deleting the `id >= 1` task guard would otherwise stay green.
        let id0_invalid = lines
            .iter()
            .filter(|l| l.contains("\"id\":0,\"type\":\"error\",\"code\":\"invalid_request\""))
            .count();
        assert_eq!(id0_invalid, 2, "got:\n{}", lines.join("\n"));
        assert!(
            !lines
                .iter()
                .any(|l| l.starts_with("{\"id\":0,\"type\":\"ok\"")
                    || l.starts_with("{\"id\":0,\"type\":\"done\"")
                    || l.starts_with("{\"id\":0,\"type\":\"chunk\"")),
            "an id-0 task frame must never produce a result frame"
        );
        assert!(lines.iter().any(|l| {
            l.contains("\"id\":9,\"type\":\"error\",\"code\":\"unsupported_op\"")
                && l.contains("\"exitCode\":2")
        }));
        assert!(lines
            .iter()
            .any(|l| l == "{\"id\":0,\"type\":\"shutdown_ack\"}"));
    }

    #[test]
    fn worker_scan_catalog_and_project_ids_match_oneshot_byte_for_byte() {
        let tmp = TempDir::new("catalog-parity");
        let sid = "11111111-1111-4111-8111-111111111101";
        let file_path = tmp.0.join(format!("{sid}.jsonl"));
        fs::write(
            &file_path,
            format!(
                "{{\"type\":\"user\",\"cwd\":\"/w\",\"sessionId\":\"{sid}\",\"timestamp\":\"2026-12-12T00:00:00.000Z\",\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"hello 🚀\"}}]}}}}\n"
            ),
        )
        .unwrap();

        let dir_str = tmp.0.to_str().unwrap();
        let mut expected_catalog = Vec::new();
        cmd_scan_catalog_to(dir_str, 2, 100, None, false, &mut expected_catalog).unwrap();
        let expected_catalog = String::from_utf8(expected_catalog).unwrap();

        let mut expected_ids = Vec::new();
        cmd_scan_project_ids_to(dir_str, 2, 100, &mut expected_ids).unwrap();
        let expected_ids = String::from_utf8(expected_ids).unwrap();

        let dir_json = json_escape_str(dir_str);
        let input = format!(
            "{{\"id\":1,\"op\":\"scan-catalog\",\"args\":[{dir_json},\"--max-files\",\"100\"]}}\n\
             {{\"id\":2,\"op\":\"scan-project-ids\",\"args\":[{dir_json},\"--max-files\",\"100\"]}}\n\
             {{\"id\":3,\"op\":\"scan-catalog\",\"args\":[{dir_json},\"--max-files\",\"100\"],\"stream\":true}}\n"
        );
        let lines = run_session(&input, 2);

        let mut ok1: Option<String> = None;
        let mut ok2: Option<String> = None;
        let mut stream3 = String::new();
        let mut saw_done3 = false;
        for line in &lines {
            if line.starts_with("{\"id\":1,\"type\":\"ok\"") {
                let idx = line.find("\"stdout\":").unwrap() + "\"stdout\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                ok1 = Some(p.parse_string().unwrap());
            } else if line.starts_with("{\"id\":2,\"type\":\"ok\"") {
                let idx = line.find("\"stdout\":").unwrap() + "\"stdout\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                ok2 = Some(p.parse_string().unwrap());
            } else if line.starts_with("{\"id\":3,\"type\":\"chunk\"") {
                let idx = line.find("\"data\":").unwrap() + "\"data\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                stream3.push_str(&p.parse_string().unwrap());
            } else if line == "{\"id\":3,\"type\":\"done\"}" {
                saw_done3 = true;
            }
        }
        assert_eq!(ok1.as_deref(), Some(expected_catalog.as_str()));
        assert_eq!(ok2.as_deref(), Some(expected_ids.as_str()));
        assert!(saw_done3);
        assert_eq!(stream3, expected_catalog);
    }

    #[test]
    fn worker_streams_pr_commands_and_utf8_split_chunks_cleanly() {
        let tmp = TempDir::new("pr-cmd");
        let file_path = tmp.0.join("11111111-1111-4111-8111-111111111102.jsonl");
        fs::write(
            &file_path,
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"parts\":[{\"text\":\"/review 123 中文\"}]}}\n",
        )
        .unwrap();
        let path_str = file_path.to_str().unwrap();

        let mut expected = Vec::new();
        cmd_scan_pr_commands_with_io(
            1,
            true,
            &format!("{path_str}\n"),
            &mut expected,
            &AtomicBool::new(false),
        )
        .unwrap();
        let expected = String::from_utf8(expected).unwrap();

        let stdin_json = json_escape_str(&format!("{path_str}\n"));
        let input = format!(
            "{{\"id\":10,\"op\":\"scan-pr-commands\",\"args\":[\"--files-stdin\"],\"stdin\":{stdin_json},\"stream\":true}}\n"
        );
        let lines = run_session(&input, 2);

        let mut assembled = String::new();
        let mut saw_done = false;
        for line in &lines {
            if line.starts_with("{\"id\":10,\"type\":\"chunk\"") {
                let idx = line.find("\"data\":").unwrap() + "\"data\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                assembled.push_str(&p.parse_string().unwrap());
            } else if line == "{\"id\":10,\"type\":\"done\"}" {
                saw_done = true;
            }
        }
        assert!(saw_done);
        assert_eq!(assembled, expected);
    }

    #[test]
    fn worker_output_sink_preserves_multibyte_utf8_across_write_splits() {
        let out_buf = Arc::new(Mutex::new(Vec::new()));
        let frame_sink = Arc::new(FrameSink::new(SharedBuffer(Arc::clone(&out_buf))));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut sink = WorkerOutputSink::new(42, true, cancel, frame_sink);

        // Split a 4-byte emoji ('🚀' = F0 9F 9A 80) across two writes and flush in between.
        let payload = "hello 🚀 world".as_bytes();
        sink.write_all(&payload[..8]).unwrap(); // "hello " + first 2 bytes of 🚀
        sink.flush().unwrap();
        sink.write_all(&payload[8..]).unwrap(); // remaining 2 bytes of 🚀 + " world"
        sink.finish_success().unwrap();

        let raw = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
        let mut reassembled = String::new();
        let mut chunk_count = 0usize;
        let mut saw_done = false;
        for line in raw.lines() {
            if line.starts_with("{\"id\":42,\"type\":\"chunk\"") {
                chunk_count += 1;
                let idx = line.find("\"data\":").unwrap() + "\"data\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                reassembled.push_str(&p.parse_string().unwrap());
            } else if line == "{\"id\":42,\"type\":\"done\"}" {
                saw_done = true;
            }
        }
        assert_eq!(chunk_count, 2);
        assert!(saw_done);
        assert_eq!(reassembled, "hello 🚀 world");
    }

    #[test]
    fn worker_thread_budget_caps_and_restores_permits() {
        let budget = ThreadBudget::new(4);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 3);

        // Fair-share with 2 concurrent tasks grants at most 2 threads each so
        // the first task cannot starve the second.
        let f1 = budget.acquire_fair(4, 2);
        let f2 = budget.acquire_fair(4, 2);
        assert_eq!(f1.total_threads(), 2);
        assert_eq!(f2.total_threads(), 2);
        drop(f1);
        drop(f2);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 3);

        let g1 = budget.acquire(4);
        assert_eq!(g1.total_threads(), 4);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 0);

        let g2 = budget.acquire(4);
        assert_eq!(g2.total_threads(), 1);
        drop(g1);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 3);

        let g3 = budget.acquire(2);
        assert_eq!(g3.total_threads(), 2);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 2);
        drop(g2);
        drop(g3);
        assert_eq!(budget.extra_available.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn read_line_bounded_rejects_oversized_line_and_recovers_next_line() {
        let data = b"0123456789abcdef\nok\n";
        let mut cursor = Cursor::new(data.as_slice());
        let mut buf = Vec::new();
        assert!(matches!(
            read_line_bounded(&mut cursor, &mut buf, 8).unwrap(),
            LineRead::TooLong
        ));
        assert!(matches!(
            read_line_bounded(&mut cursor, &mut buf, 8).unwrap(),
            LineRead::Line
        ));
        assert_eq!(buf, b"ok\n");
        assert!(matches!(
            read_line_bounded(&mut cursor, &mut buf, 8).unwrap(),
            LineRead::Eof
        ));
    }

    #[test]
    fn worker_verify_prefix_prompt_time_artifacts_and_ledger_match_oneshot() {
        use crate::sha256::Sha256;

        let tmp = TempDir::new("all-ops-parity");
        let sid = "22222222-2222-4222-8222-222222222201";
        let transcript = tmp.0.join(format!("{sid}.jsonl"));
        let transcript_body = format!(
            "{{\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"{sid}\",\"cwd\":\"/w\",\"version\":\"0.29.10\",\"timestamp\":\"2026-12-12T00:00:00.000Z\",\"type\":\"user\",\"message\":{{\"role\":\"user\",\"parts\":[{{\"text\":\"prompt hello\"}}]}}}}\n"
        );
        fs::write(&transcript, &transcript_body).unwrap();
        let meta = fs::metadata(&transcript).unwrap();
        let size = meta.len();

        let mut hasher = Sha256::new();
        hasher.update(transcript_body.as_bytes());
        let sha_hex = crate::sha256::hex_encode(&hasher.finalize());

        let ledger_file = tmp.0.join("token-usage-2026-12.jsonl");
        let ledger_body = concat!(
            "{\"schemaVersion\":1,\"id\":\"r1\",\"timestamp\":\"2026-12-12T00:00:00.000Z\",\"localDate\":\"2026-12-12\",\"localMonth\":\"2026-12\",\"sessionId\":\"s1\",\"model\":\"qwen3\",\"authType\":\"oauth\",\"source\":\"chat\",\"inputTokens\":10,\"outputTokens\":5,\"cachedTokens\":0,\"thoughtsTokens\":0,\"totalTokens\":15,\"apiDurationMs\":100}\n"
        );
        fs::write(&ledger_file, ledger_body).unwrap();

        let t_path = transcript.to_str().unwrap();
        let l_path = ledger_file.to_str().unwrap();

        // Expected one-shot outputs
        let mut exp_vp = Vec::new();
        cmd_verify_prefix_to(
            t_path,
            size,
            DEFAULT_PREFIX_CHUNK_SIZE,
            None,
            Some(&sha_hex),
            true,
            1,
            &mut exp_vp,
        )
        .unwrap();
        let exp_vp = String::from_utf8(exp_vp).unwrap();

        let pt_req = format!(
            "{{\"key\":\"k1\",\"path\":{},\"expectedSessionId\":\"{sid}\",\"expectedSize\":{size}}}\n",
            json_escape_str(t_path)
        );
        let mut exp_pt = Vec::new();
        assert!(cmd_scan_prompt_time_with_io(
            "-",
            1,
            DEFAULT_MAX_LINE_BYTES,
            DEFAULT_MAX_INDEX_BYTES,
            pt_req.as_bytes(),
            &mut exp_pt,
            &AtomicBool::new(false),
        )
        .is_ok());
        let exp_pt = String::from_utf8(exp_pt).unwrap();

        let art_req = format!(
            "{{\"key\":\"a1\",\"path\":{},\"expectedSessionId\":\"{sid}\",\"expectedSize\":{size}}}\n",
            json_escape_str(t_path)
        );
        let mut exp_art = Vec::new();
        assert!(cmd_scan_artifacts_with_io(
            "-",
            1,
            DEFAULT_MAX_LINE_BYTES,
            DEFAULT_MAX_RETAINED_BYTES,
            art_req.as_bytes(),
            &mut exp_art,
            &AtomicBool::new(false),
        )
        .is_ok());
        let exp_art = String::from_utf8(exp_art).unwrap();

        let mut exp_ledger = Vec::new();
        cmd_aggregate_token_ledger_to(l_path, "2026-12-01", 1, &mut exp_ledger).unwrap();
        let exp_ledger = String::from_utf8(exp_ledger).unwrap();

        let input = format!(
            "{{\"id\":1,\"op\":\"verify-prefix\",\"args\":[{},\"--prefix-size\",\"{size}\",\"--expected-sha256\",\"{sha_hex}\",\"--require-trailing-newline\",\"--threads\",\"1\"]}}\n\
             {{\"id\":2,\"op\":\"scan-prompt-time\",\"args\":[\"-\",\"--threads\",\"1\"],\"stdin\":{},\"stream\":true}}\n\
             {{\"id\":3,\"op\":\"scan-artifacts\",\"args\":[\"-\",\"--threads\",\"1\"],\"stdin\":{},\"stream\":true}}\n\
             {{\"id\":4,\"op\":\"aggregate-token-ledger\",\"args\":[{},\"--since\",\"2026-12-01\",\"--threads\",\"1\"]}}\n",
            json_escape_str(t_path),
            json_escape_str(&pt_req),
            json_escape_str(&art_req),
            json_escape_str(l_path),
        );
        let lines = run_session(&input, 4);

        let extract_field = |line: &str, key: &str| -> String {
            let needle = format!("\"{key}\":");
            let idx = line.find(&needle).unwrap() + needle.len();
            let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
            p.parse_string().unwrap()
        };

        let mut got_vp = None;
        let mut got_pt = String::new();
        let mut got_pt_done = false;
        let mut got_art = String::new();
        let mut got_art_done = false;
        let mut got_ledger = None;

        for line in &lines {
            if line.starts_with("{\"id\":1,\"type\":\"ok\"") {
                got_vp = Some(extract_field(line, "stdout"));
            } else if line.starts_with("{\"id\":2,\"type\":\"chunk\"") {
                got_pt.push_str(&extract_field(line, "data"));
            } else if line == "{\"id\":2,\"type\":\"done\"}" {
                got_pt_done = true;
            } else if line.starts_with("{\"id\":3,\"type\":\"chunk\"") {
                got_art.push_str(&extract_field(line, "data"));
            } else if line == "{\"id\":3,\"type\":\"done\"}" {
                got_art_done = true;
            } else if line.starts_with("{\"id\":4,\"type\":\"ok\"") {
                got_ledger = Some(extract_field(line, "stdout"));
            }
        }

        assert_eq!(got_vp.as_deref(), Some(exp_vp.as_str()));
        assert!(got_pt_done);
        assert_eq!(got_pt, exp_pt);
        assert!(got_art_done);
        assert_eq!(got_art, exp_art);
        assert_eq!(got_ledger.as_deref(), Some(exp_ledger.as_str()));
    }

    #[test]
    fn worker_non_stream_large_output_upgrades_to_chunk_and_done() {
        let out_buf = Arc::new(Mutex::new(Vec::new()));
        let frame_sink = Arc::new(FrameSink::new(SharedBuffer(Arc::clone(&out_buf))));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut sink = WorkerOutputSink::new(99, false, cancel, frame_sink);

        let big = "a".repeat(STREAM_CHUNK_THRESHOLD_BYTES + 1234);
        sink.write_all(big.as_bytes()).unwrap();
        sink.finish_success().unwrap();

        let raw = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
        let mut assembled = String::new();
        let mut chunks = 0usize;
        let mut saw_done = false;
        for line in raw.lines() {
            assert!(!line.contains("\"type\":\"ok\""));
            if line.starts_with("{\"id\":99,\"type\":\"chunk\"") {
                chunks += 1;
                let idx = line.find("\"data\":").unwrap() + "\"data\":".len();
                let mut p = JsonParser::new(&line.as_bytes()[idx..line.len() - 1]);
                assembled.push_str(&p.parse_string().unwrap());
            } else if line == "{\"id\":99,\"type\":\"done\"}" {
                saw_done = true;
            }
        }
        assert!(chunks >= 1);
        assert!(saw_done);
        assert_eq!(assembled, big);
    }

    #[test]
    fn worker_pre_cancelled_sink_emits_cancelled_terminal_frame() {
        let out_buf = Arc::new(Mutex::new(Vec::new()));
        let frame_sink = Arc::new(FrameSink::new(SharedBuffer(Arc::clone(&out_buf))));
        let cancel = Arc::new(AtomicBool::new(true));
        let mut sink = WorkerOutputSink::new(55, false, cancel, frame_sink);
        assert!(sink.write_all(b"ignored").is_err());
        sink.finish_success().unwrap();
        let raw = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
        assert_eq!(raw.trim(), "{\"id\":55,\"type\":\"cancelled\"}");
    }

    #[test]
    fn worker_unexpected_eof_without_shutdown_cancels_queued_work() {
        // Queue many lightweight requests with 1 worker thread and immediately
        // hit stdin EOF (no shutdown frame). Because EOF arms cancel_all(),
        // queued tasks after the first must be cancelled rather than executed.
        let tmp = TempDir::new("eof-cancel");
        seed_slow_catalog(&tmp, 240);
        let dir_json = json_escape_str(tmp.0.to_str().unwrap());
        let mut input = String::new();
        for id in 1..=32u64 {
            input.push_str(&format!(
                "{{\"id\":{id},\"op\":\"scan-catalog\",\"args\":[{dir_json}]}}\n"
            ));
        }
        let out_buf = Arc::new(Mutex::new(Vec::new()));
        let writer = SharedBuffer(Arc::clone(&out_buf));
        run_worker_loop_with_budget(Cursor::new(input.into_bytes()), writer, 1, 1, "deadbeef")
            .unwrap();
        let raw = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        let cancelled_count = lines
            .iter()
            .filter(|l| l.contains("\"type\":\"cancelled\""))
            .count();
        let ok_count = lines
            .iter()
            .filter(|l| l.contains("\"type\":\"ok\""))
            .count();
        // Every queued id must get exactly one terminal frame, and the tail of
        // the queue must be cancelled rather than executed: counting "at least
        // one cancelled" is satisfied by the single in-flight task alone.
        for id in 1..=32u64 {
            let prefix = format!("{{\"id\":{id},\"type\":");
            let terminals = lines
                .iter()
                .filter(|l| {
                    l.starts_with(&prefix)
                        && (l.contains("\"type\":\"ok\"")
                            || l.contains("\"type\":\"cancelled\"")
                            || l.contains("\"type\":\"error\""))
                })
                .count();
            assert_eq!(terminals, 1, "id {id} terminal frames, got:\n{raw}");
        }
        assert_eq!(cancelled_count + ok_count, 32);
        assert!(
            cancelled_count >= 31,
            "expected the queued tail to be cancelled, got {cancelled_count} cancelled / {ok_count} ok:\n{raw}"
        );
        assert!(
            lines
                .iter()
                .any(|l| *l == "{\"id\":32,\"type\":\"cancelled\"}"),
            "the last queued id must be cancelled, got:\n{raw}"
        );
        assert!(
            !raw.contains("\"type\":\"shutdown_ack\""),
            "unexpected EOF must not emit shutdown_ack"
        );
    }

    #[test]
    fn worker_cancel_frame_cancels_a_queued_request_without_a_result_frame() {
        // One pool thread: task 1 occupies it, task 2 stays queued, and a cancel
        // for task 2 must produce a cancelled frame and no result for that id.
        let tmp = TempDir::new("cancel-queued");
        seed_slow_catalog(&tmp, 240);
        let dir_json = json_escape_str(tmp.0.to_str().unwrap());
        let mut input = String::new();
        input.push_str(&format!(
            "{{\"id\":1,\"op\":\"scan-catalog\",\"args\":[{dir_json}]}}\n"
        ));
        input.push_str(&format!(
            "{{\"id\":2,\"op\":\"scan-catalog\",\"args\":[{dir_json}]}}\n"
        ));
        input.push_str("{\"id\":2,\"op\":\"cancel\"}\n");
        input.push_str("{\"id\":0,\"op\":\"shutdown\"}\n");
        let lines = run_session(&input, 1);
        let raw = lines.join("\n");
        assert!(
            lines
                .iter()
                .any(|l| l == "{\"id\":2,\"type\":\"cancelled\"}"),
            "queued task 2 must be cancelled, got:\n{raw}"
        );
        assert!(
            !lines
                .iter()
                .any(|l| l.starts_with("{\"id\":2,\"type\":\"ok\"")
                    || l.starts_with("{\"id\":2,\"type\":\"done\"")
                    || l.starts_with("{\"id\":2,\"type\":\"chunk\"")),
            "a cancelled id must not also produce a result frame:\n{raw}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l == "{\"id\":0,\"type\":\"shutdown_ack\"}"),
            "shutdown must still ack:\n{raw}"
        );
    }

    #[test]
    fn worker_force_shutdown_cancels_in_flight_work_and_acks_last() {
        let tmp = TempDir::new("force-shutdown");
        seed_slow_catalog(&tmp, 240);
        let dir_json = json_escape_str(tmp.0.to_str().unwrap());
        let mut input = String::new();
        input.push_str(&format!(
            "{{\"id\":1,\"op\":\"scan-catalog\",\"args\":[{dir_json}]}}\n"
        ));
        input.push_str("{\"id\":0,\"op\":\"shutdown\",\"force\":true}\n");
        let lines = run_session(&input, 1);
        let raw = lines.join("\n");
        assert_eq!(
            lines.last().map(|l| l.as_str()),
            Some("{\"id\":0,\"type\":\"shutdown_ack\"}"),
            "shutdown_ack must be the final frame:\n{raw}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l == "{\"id\":1,\"type\":\"cancelled\"}"),
            "force shutdown must cancel the in-flight task:\n{raw}"
        );
        assert!(
            !lines
                .iter()
                .any(|l| l.starts_with("{\"id\":1,\"type\":\"ok\"")),
            "a force-cancelled task must not report success:\n{raw}"
        );
    }
}
