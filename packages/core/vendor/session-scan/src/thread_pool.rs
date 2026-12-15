// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0
//
// Persistent bounded worker thread pool for `qwen-session-scan worker`.
//
// Eliminates per-request `thread::scope` OS thread creation/teardown overhead
// while guaranteeing deadlock freedom under arbitrary concurrent and nested
// parallel calls via a caller-helps work-claiming design:
//
//   - The calling thread always executes `f()` inline as worker 0.
//   - Up to `max_workers - 1` helper slots are advertised to idle pool threads.
//   - If all pool threads are busy (including nested parallel calls), the
//     caller completes the entire work item on its own and closes unclaimed
//     slots on return without ever blocking on a queued pool thread.
//   - A stack guard guarantees that every helper thread that claimed a slot
//     has exited `f()` before the caller's stack frame (and any borrowed
//     references inside `f`) can be dropped, including during unwinding.

use std::any::Any;
use std::collections::VecDeque;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

struct SyncWorkFn(*const (dyn Fn() + Sync));

// SAFETY: `SyncWorkFn` is only dereferenced as `&(dyn Fn() + Sync)` while a
// helper holds an active slot reservation counted in `BatchState::active_helpers`,
// which prevents the caller's `BatchGuard` from returning or unwinding past `f`.
unsafe impl Send for SyncWorkFn {}
unsafe impl Sync for SyncWorkFn {}

fn erase_work_fn<'a>(f: &'a (dyn Fn() + Sync + 'a)) -> SyncWorkFn {
    let ptr: *const (dyn Fn() + Sync + 'a) = f;
    // SAFETY: Lifetime erasure is bounded by `BatchGuard::wait_for_helpers`,
    // which blocks until every helper that observed `closed == false` finishes
    // calling the function pointer.
    let erased: *const (dyn Fn() + Sync + 'static) = unsafe { std::mem::transmute(ptr) };
    SyncWorkFn(erased)
}

struct BatchState {
    remaining_slots: usize,
    active_helpers: usize,
    closed: bool,
    panic_payload: Option<Box<dyn Any + Send + 'static>>,
}

struct BatchSlot {
    work_fn: SyncWorkFn,
    state: Mutex<BatchState>,
    done_cv: Condvar,
}

impl BatchSlot {
    /// SAFETY: Caller must currently hold an `active_helpers` reservation
    /// incremented under `self.state` while `closed == false`.
    unsafe fn call(&self) {
        (&*self.work_fn.0)();
    }
}

struct PoolState {
    queue: VecDeque<Arc<BatchSlot>>,
    shutdown: bool,
}

pub(crate) struct ScanThreadPool {
    state: Mutex<PoolState>,
    cv: Condvar,
    worker_count: AtomicUsize,
    handles: Mutex<Vec<JoinHandle<()>>>,
}

impl ScanThreadPool {
    pub(crate) fn new(worker_count: usize) -> Arc<Self> {
        let count = worker_count.clamp(1, 32);
        let pool = Arc::new(Self {
            state: Mutex::new(PoolState {
                queue: VecDeque::new(),
                shutdown: false,
            }),
            cv: Condvar::new(),
            worker_count: AtomicUsize::new(0),
            handles: Mutex::new(Vec::with_capacity(count)),
        });

        let mut handles = Vec::with_capacity(count);
        for idx in 0..count {
            let pool_ref = Arc::clone(&pool);
            let builder = thread::Builder::new().name(format!("qwen-scan-pool-{}", idx));
            match builder.spawn(move || pool_worker_main(pool_ref)) {
                Ok(h) => handles.push(h),
                Err(_) => break,
            }
        }
        pool.worker_count.store(handles.len(), Ordering::Release);
        *pool.handles.lock().unwrap_or_else(|e| e.into_inner()) = handles;
        pool
    }

    pub(crate) fn shutdown(&self) {
        {
            let mut ps = self.state.lock().unwrap_or_else(|e| e.into_inner());
            ps.shutdown = true;
            ps.queue.clear();
        }
        self.cv.notify_all();

        let handles = {
            let mut guard = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for handle in handles {
            let _ = handle.join();
        }
    }

    /// Runs `f` with up to `max_workers` concurrent threads (including the
    /// calling thread as worker 0). `f` must be a work-sharing closure where a
    /// single thread can make progress to completion even if zero pool helpers
    /// are available.
    pub(crate) fn parallel_workers<F>(&self, max_workers: usize, f: F)
    where
        F: Fn() + Sync,
    {
        if max_workers <= 1 {
            f();
            return;
        }

        let helper_slots = (max_workers - 1).min(self.worker_count.load(Ordering::Acquire));
        if helper_slots == 0 {
            f();
            return;
        }

        let work_ref: &(dyn Fn() + Sync) = &f;
        let slot = Arc::new(BatchSlot {
            work_fn: erase_work_fn(work_ref),
            state: Mutex::new(BatchState {
                remaining_slots: helper_slots,
                active_helpers: 0,
                closed: false,
                panic_payload: None,
            }),
            done_cv: Condvar::new(),
        });

        let mut guard = BatchGuard {
            slot: Arc::clone(&slot),
            finished: false,
        };

        let submitted = {
            let mut ps = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if ps.shutdown {
                false
            } else {
                // Prune any already-closed entries at the front so the queue stays compact.
                while let Some(front) = ps.queue.front() {
                    let bs = front.state.lock().unwrap_or_else(|e| e.into_inner());
                    let stale = bs.closed || bs.remaining_slots == 0;
                    drop(bs);
                    if stale {
                        ps.queue.pop_front();
                    } else {
                        break;
                    }
                }
                ps.queue.push_back(slot);
                true
            }
        };

        if submitted {
            // Wake only as many sleeping helpers as slots advertised to avoid
            // waking the entire pool (thundering herd) on narrow-fanout calls.
            for _ in 0..helper_slots {
                self.cv.notify_one();
            }
        }

        // Caller always executes inline as worker 0. Even if `f()` panics,
        // `guard.drop()` waits for all claimed helpers before `f` is dropped.
        f();

        guard.finish_and_propagate();
    }
}

struct BatchGuard {
    slot: Arc<BatchSlot>,
    finished: bool,
}

impl BatchGuard {
    fn wait_for_helpers(&mut self) -> Option<Box<dyn Any + Send + 'static>> {
        self.finished = true;
        let mut bs = self.slot.state.lock().unwrap_or_else(|e| e.into_inner());
        bs.closed = true;
        bs.remaining_slots = 0;
        while bs.active_helpers > 0 {
            bs = self
                .slot
                .done_cv
                .wait(bs)
                .unwrap_or_else(|e| e.into_inner());
        }
        bs.panic_payload.take()
    }

    fn finish_and_propagate(&mut self) {
        if let Some(payload) = self.wait_for_helpers() {
            if !thread::panicking() {
                panic::resume_unwind(payload);
            }
        }
    }
}

impl Drop for BatchGuard {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.wait_for_helpers();
        }
    }
}

fn pool_worker_main(pool: Arc<ScanThreadPool>) {
    loop {
        let claimed: Option<Arc<BatchSlot>> = {
            let mut ps = pool.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                let mut found: Option<Arc<BatchSlot>> = None;
                while let Some(front) = ps.queue.front() {
                    let mut bs = front.state.lock().unwrap_or_else(|e| e.into_inner());
                    if bs.closed || bs.remaining_slots == 0 {
                        drop(bs);
                        ps.queue.pop_front();
                    } else {
                        bs.remaining_slots -= 1;
                        bs.active_helpers += 1;
                        let remove_now = bs.remaining_slots == 0;
                        drop(bs);
                        let batch = if remove_now {
                            ps.queue.pop_front().expect("front verified")
                        } else {
                            Arc::clone(ps.queue.front().expect("front verified"))
                        };
                        found = Some(batch);
                        break;
                    }
                }
                if let Some(batch) = found {
                    break Some(batch);
                }
                if ps.shutdown {
                    break None;
                }
                ps = pool.cv.wait(ps).unwrap_or_else(|e| e.into_inner());
            }
        };

        let Some(batch) = claimed else {
            break;
        };

        // SAFETY: `active_helpers` was incremented above while `closed == false`,
        // keeping the caller's stack frame alive until we decrement it below.
        let res = panic::catch_unwind(AssertUnwindSafe(|| unsafe {
            batch.call();
        }));

        {
            let mut bs = batch.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(payload) = res {
                if bs.panic_payload.is_none() {
                    bs.panic_payload = Some(payload);
                }
            }
            bs.active_helpers -= 1;
            if bs.active_helpers == 0 && bs.closed {
                batch.done_cv.notify_all();
            }
        }
    }
}

struct GlobalPoolHolder {
    pool: Arc<ScanThreadPool>,
    refs: usize,
}

static GLOBAL_POOL_ACTIVE: AtomicBool = AtomicBool::new(false);
static GLOBAL_POOL: Mutex<Option<GlobalPoolHolder>> = Mutex::new(None);

pub(crate) struct GlobalPoolGuard {
    active: bool,
}

impl Drop for GlobalPoolGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let to_shutdown = {
            let mut guard = GLOBAL_POOL.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(holder) = guard.as_mut() {
                holder.refs = holder.refs.saturating_sub(1);
                if holder.refs == 0 {
                    GLOBAL_POOL_ACTIVE.store(false, Ordering::Release);
                    guard.take().map(|h| h.pool)
                } else {
                    None
                }
            } else {
                GLOBAL_POOL_ACTIVE.store(false, Ordering::Release);
                None
            }
        };
        if let Some(pool) = to_shutdown {
            pool.shutdown();
        }
    }
}

/// Initializes (or shares) the process-wide persistent compute pool for the
/// lifetime of a `qwen-session-scan worker` session. When `helper_threads == 0`,
/// no extra background threads are created and all tasks run inline on the
/// worker dispatcher thread.
pub(crate) fn acquire_global_pool(helper_threads: usize) -> GlobalPoolGuard {
    if helper_threads == 0 {
        return GlobalPoolGuard { active: false };
    }
    let mut guard = GLOBAL_POOL.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(holder) = guard.as_mut() {
        holder.refs += 1;
    } else {
        let pool = ScanThreadPool::new(helper_threads);
        *guard = Some(GlobalPoolHolder { pool, refs: 1 });
        GLOBAL_POOL_ACTIVE.store(true, Ordering::Release);
    }
    GlobalPoolGuard { active: true }
}

pub(crate) fn is_global_pool_active() -> bool {
    GLOBAL_POOL_ACTIVE.load(Ordering::Acquire)
}

fn current_global_pool() -> Option<Arc<ScanThreadPool>> {
    if !GLOBAL_POOL_ACTIVE.load(Ordering::Acquire) {
        return None;
    }
    let guard = GLOBAL_POOL.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|h| Arc::clone(&h.pool))
}

/// Executes a work-sharing closure `f` across up to `max_workers` threads.
///
/// - When the persistent worker pool is active, helpers are drawn from the
///   bounded pool with zero OS thread creation.
/// - Otherwise (one-shot CLI mode), falls back to a scoped thread group where
///   the caller executes as worker 0 and explicitly joins every spawned helper
///   before returning.
pub(crate) fn parallel_workers<F>(max_workers: usize, f: F)
where
    F: Fn() + Sync,
{
    if max_workers <= 1 {
        f();
        return;
    }
    if let Some(pool) = current_global_pool() {
        pool.parallel_workers(max_workers, f);
        return;
    }

    let f_ref = &f;
    thread::scope(|scope| {
        let mut handles = Vec::with_capacity(max_workers - 1);
        for _ in 1..max_workers {
            match thread::Builder::new().spawn_scoped(scope, move || f_ref()) {
                Ok(h) => handles.push(h),
                Err(_) => break,
            }
        }
        f_ref();
        for h in handles {
            let _ = h.join();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::atomic::AtomicUsize;
    use std::time::{Duration, Instant};

    #[test]
    fn reuses_fixed_set_of_os_threads_across_hundreds_of_batches() {
        let pool = ScanThreadPool::new(4);
        assert_eq!(pool.worker_count.load(Ordering::Acquire), 4);

        let seen_tids: Mutex<HashSet<thread::ThreadId>> = Mutex::new(HashSet::new());
        let caller_tid = thread::current().id();
        let helper_hits = AtomicUsize::new(0);

        for _ in 0..80 {
            let helper_seen = AtomicBool::new(false);
            let next = AtomicUsize::new(0);
            let total = 16usize;
            let completed = AtomicUsize::new(0);
            pool.parallel_workers(4, || {
                let tid = thread::current().id();
                if tid != caller_tid {
                    seen_tids.lock().unwrap().insert(tid);
                    helper_hits.fetch_add(1, Ordering::Relaxed);
                    helper_seen.store(true, Ordering::Release);
                }
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= total {
                        break;
                    }
                    completed.fetch_add(1, Ordering::Relaxed);
                }
                if tid == caller_tid {
                    // Deterministically give an idle pool helper a chance to claim a slot
                    // so the test proves OS thread reuse rather than caller-only completion.
                    let deadline = Instant::now() + Duration::from_millis(50);
                    while !helper_seen.load(Ordering::Acquire) && Instant::now() < deadline {
                        thread::yield_now();
                    }
                }
            });
            assert_eq!(completed.load(Ordering::Relaxed), total);
        }

        let unique_helpers = seen_tids.lock().unwrap().len();
        assert!(
            unique_helpers >= 1 && unique_helpers <= 4,
            "expected 1..=4 reused helper threads, saw {}",
            unique_helpers
        );
        assert!(
            helper_hits.load(Ordering::Relaxed) >= 40,
            "expected helpers to actively participate across batches, got {}",
            helper_hits.load(Ordering::Relaxed)
        );
        pool.shutdown();
    }

    #[test]
    fn nested_parallel_calls_never_deadlock_even_when_pool_is_saturated() {
        // Pool has only 2 threads, while 4 outer tasks each issue nested
        // parallel_workers(4, ...) calls simultaneously.
        let pool = ScanThreadPool::new(2);
        let outer_done = AtomicUsize::new(0);
        let inner_total = AtomicUsize::new(0);

        let start = Instant::now();
        thread::scope(|s| {
            for _ in 0..4 {
                let pool_ref = Arc::clone(&pool);
                let outer_ref = &outer_done;
                let inner_ref = &inner_total;
                s.spawn(move || {
                    for _ in 0..25 {
                        let outer_next = AtomicUsize::new(0);
                        pool_ref.parallel_workers(4, || loop {
                            let i = outer_next.fetch_add(1, Ordering::Relaxed);
                            if i >= 4 {
                                break;
                            }
                            let inner_next = AtomicUsize::new(0);
                            pool_ref.parallel_workers(4, || loop {
                                let j = inner_next.fetch_add(1, Ordering::Relaxed);
                                if j >= 8 {
                                    break;
                                }
                                inner_ref.fetch_add(1, Ordering::Relaxed);
                            });
                        });
                        outer_ref.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });

        assert!(
            start.elapsed() < Duration::from_secs(10),
            "nested parallel calls took too long"
        );
        assert_eq!(outer_done.load(Ordering::Relaxed), 100);
        assert_eq!(inner_total.load(Ordering::Relaxed), 100 * 4 * 8);
        pool.shutdown();
    }

    #[test]
    fn helper_panic_propagates_and_pool_remains_healthy() {
        let pool = ScanThreadPool::new(2);
        let caller_tid = thread::current().id();
        let helper_entered = AtomicBool::new(false);

        let caught = panic::catch_unwind(AssertUnwindSafe(|| {
            pool.parallel_workers(2, || {
                if thread::current().id() != caller_tid {
                    helper_entered.store(true, Ordering::Release);
                    panic!("deliberate helper panic");
                }
                let deadline = Instant::now() + Duration::from_secs(2);
                while !helper_entered.load(Ordering::Acquire) && Instant::now() < deadline {
                    thread::yield_now();
                }
            });
        }));

        if helper_entered.load(Ordering::Acquire) {
            assert!(caught.is_err(), "helper panic must propagate to caller");
        }

        // Pool must still execute subsequent work cleanly after a helper panic.
        let sum = AtomicUsize::new(0);
        let next = AtomicUsize::new(0);
        pool.parallel_workers(2, || loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            if i >= 16 {
                break;
            }
            sum.fetch_add(i + 1, Ordering::Relaxed);
        });
        assert_eq!(sum.load(Ordering::Relaxed), 16 * 17 / 2);
        pool.shutdown();
    }

    #[test]
    fn global_pool_guard_refcounts_and_executes_work() {
        let _g1 = acquire_global_pool(2);
        assert!(is_global_pool_active());
        {
            let _g2 = acquire_global_pool(2);
            assert!(is_global_pool_active());
            let count = AtomicUsize::new(0);
            let next = AtomicUsize::new(0);
            parallel_workers(3, || loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= 24 {
                    break;
                }
                count.fetch_add(1, Ordering::Relaxed);
            });
            assert_eq!(count.load(Ordering::Relaxed), 24);
        }
        assert!(is_global_pool_active());
    }
}
