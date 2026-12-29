package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * Bounded pool of anonymous pre-warmed {@code qwen managed-runtime-worker --standby}
 * processes for non-durable {@code local-process} provisioning.
 *
 * <p>Security boundary: standby processes are spawned with control-plane
 * environment variables stripped and carry zero tenant, workspace, credential,
 * or ledger state, and listen on no sockets. Each borrowed process is strictly
 * single-use and never returned to the pool. Launch paths requiring pre-spawn
 * stdout file redirection (durable mode) or per-resource Linux cgroup
 * trampolines bypass this pool entirely and cold-start instead.
 */
public final class LocalWarmWorkerPool implements AutoCloseable {
    public static final int MAX_POOL_SIZE = ManagedAgentSettings.RuntimeBroker.MAX_LOCAL_WARM_POOL_SIZE;
    public static final Duration DEFAULT_IDLE_TTL = Duration.ofMinutes(5);
    public static final Duration DEFAULT_STANDBY_TIMEOUT = Duration.ofSeconds(30);
    public static final Duration DEFAULT_FAILURE_BACKOFF = Duration.ofSeconds(1);

    private static final Logger LOG = LoggerFactory.getLogger(LocalWarmWorkerPool.class);
    private static final Duration MAX_FAILURE_BACKOFF = Duration.ofSeconds(60);
    private static final int MAX_BACKOFF_SHIFT = 10;
    private static final Duration GRACE_BEFORE_FORCE = Duration.ofSeconds(2);
    private static final Duration FORCE_REAP_WAIT = Duration.ofSeconds(1);
    private static final Duration SHUTDOWN_EXECUTOR_WAIT = Duration.ofSeconds(5);
    private static final Duration MAX_SWEEP_INTERVAL = Duration.ofSeconds(30);
    private static final Duration MIN_SWEEP_INTERVAL = Duration.ofMillis(50);
    private static final int STANDBY_RECORD_LIMIT = 1024;

    private final Supplier<ProcessBuilder> processFactory;
    private final int poolSize;
    private final long idleTtlNanos;
    private final Duration standbyTimeout;
    private final long failureBackoffNanos;
    private final LongSupplier nanoClock;
    private final ExecutorService refillExecutor;
    private final ExecutorService retireExecutor;
    private final ScheduledExecutorService scheduler;
    private final ReentrantLock lifecycle = new ReentrantLock();
    private final Deque<WarmWorker> ready = new ArrayDeque<>();
    private final Set<Process> spawning = new HashSet<>();
    private final Set<Process> retiring = new HashSet<>();
    private final Deque<Process> overflowRetiring = new ArrayDeque<>();
    private final Thread exitHook;
    private int inFlight;
    private long spawnFailureCount;
    private boolean failureStreakWarned;
    private int consecutiveRetryRounds;
    private boolean retryScheduled;
    private long retryGeneration;
    private ScheduledFuture<?> pendingRetry;
    private boolean closed;

    private record WarmWorker(Process process, long readyNanos) {}

    public LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize) {
        this(processFactory, poolSize, DEFAULT_IDLE_TTL, DEFAULT_STANDBY_TIMEOUT,
                DEFAULT_FAILURE_BACKOFF, System::nanoTime);
    }

    LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize,
            Duration idleTtl, Duration standbyTimeout) {
        this(processFactory, poolSize, idleTtl, standbyTimeout, DEFAULT_FAILURE_BACKOFF, System::nanoTime);
    }

    LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize,
            Duration idleTtl, Duration standbyTimeout, LongSupplier nanoClock) {
        this(processFactory, poolSize, idleTtl, standbyTimeout, DEFAULT_FAILURE_BACKOFF, nanoClock);
    }

    LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize,
            Duration idleTtl, Duration standbyTimeout, Duration failureBackoff, LongSupplier nanoClock) {
        this.processFactory = Objects.requireNonNull(processFactory, "processFactory");
        if (poolSize < 1 || poolSize > MAX_POOL_SIZE) {
            throw new IllegalArgumentException(
                    "Warm worker pool size must be between 1 and " + MAX_POOL_SIZE);
        }
        if (idleTtl == null || idleTtl.isZero() || idleTtl.isNegative()) {
            throw new IllegalArgumentException("Warm worker idle TTL must be positive");
        }
        if (standbyTimeout == null || standbyTimeout.isZero() || standbyTimeout.isNegative()) {
            throw new IllegalArgumentException("Warm worker standby timeout must be positive");
        }
        if (failureBackoff == null || failureBackoff.isZero() || failureBackoff.isNegative()) {
            throw new IllegalArgumentException("Warm worker failure backoff must be positive");
        }
        this.poolSize = poolSize;
        this.idleTtlNanos = idleTtl.toNanos();
        this.standbyTimeout = standbyTimeout;
        this.failureBackoffNanos = failureBackoff.toNanos();
        this.nanoClock = Objects.requireNonNull(nanoClock, "nanoClock");
        // Standby handshakes block on Process.PipeInputStream (FileInputStream.read),
        // which pins a JDK 21 virtual-thread carrier inside Blocker.begin()/end() and
        // triggers ForkJoinPool compensation up to jdk.virtualThreadScheduler.maxPoolSize.
        // Using bounded daemon platform pools with core timeout caps each I/O pool at
        // poolSize threads (worst case ~2x poolSize + 2 including the timer and exit
        // hook), keeps idle pools at zero threads, and isolates blocking worker I/O
        // from the JVM's virtual-thread scheduler.
        this.refillExecutor = boundedPlatformPool("runtime-warm-pool-", poolSize, poolSize);
        this.retireExecutor = boundedPlatformPool(
                "runtime-warm-pool-retire-", poolSize, Math.max(poolSize * 2, 8));
        this.scheduler = Executors.newSingleThreadScheduledExecutor(
                Thread.ofPlatform().daemon().name("runtime-warm-pool-timer-", 0).factory());
        this.exitHook = new Thread(this::shutdownOnVmExit, "runtime-warm-pool-exit");
        Runtime.getRuntime().addShutdownHook(this.exitHook);
        long sweepNanos = Math.max(MIN_SWEEP_INTERVAL.toNanos(),
                Math.min(MAX_SWEEP_INTERVAL.toNanos(), Math.max(1L, idleTtlNanos / 2L)));
        this.scheduler.scheduleWithFixedDelay(
                this::evictExpiredAndDead, sweepNanos, sweepNanos, TimeUnit.NANOSECONDS);
        triggerRefill();
    }

    /**
     * Non-blocking borrow of one live, non-expired standby worker process.
     * Triggers asynchronous replenishment and returns {@code null} immediately
     * when the pool is empty or closed so the caller falls back to cold start.
     */
    public Process acquire() {
        Process acquired = null;
        List<Process> discarded = null;
        boolean needRefill;
        long now = nanoClock.getAsLong();
        lifecycle.lock();
        try {
            if (closed) {
                return null;
            }
            while (!ready.isEmpty()) {
                WarmWorker candidate = ready.pollFirst();
                Process process = candidate.process();
                if (process.isAlive() && !isExpired(candidate, now)) {
                    acquired = process;
                    break;
                }
                if (discarded == null) {
                    discarded = new ArrayList<>();
                }
                discarded.add(process);
                retiring.add(process);
            }
            needRefill = !retryScheduled && ready.size() + inFlight < poolSize;
        } finally {
            lifecycle.unlock();
        }
        if (discarded != null) {
            retireAsync(discarded);
        }
        if (needRefill) {
            triggerRefill();
        }
        return acquired;
    }

    /**
     * Returns the cumulative number of standby worker pre-warm failures
     * observed since this pool was created (excluding cancellations during
     * pool shutdown).
     */
    public long spawnFailureCount() {
        lifecycle.lock();
        try {
            return spawnFailureCount;
        } finally {
            lifecycle.unlock();
        }
    }

    int readyCount() {
        lifecycle.lock();
        try {
            return ready.size();
        } finally {
            lifecycle.unlock();
        }
    }

    int inFlightCount() {
        lifecycle.lock();
        try {
            return inFlight;
        } finally {
            lifecycle.unlock();
        }
    }

    int activeSlotCount() {
        lifecycle.lock();
        try {
            return ready.size() + inFlight;
        } finally {
            lifecycle.unlock();
        }
    }

    int targetSize() {
        return poolSize;
    }

    @Override
    public void close() {
        shutdown(true);
    }

    private void shutdownOnVmExit() {
        shutdown(false);
    }

    private static ExecutorService boundedPlatformPool(String name, int maximum, int queueCapacity) {
        ThreadPoolExecutor executor = new ThreadPoolExecutor(
                maximum, maximum, 60L, TimeUnit.SECONDS,
                new LinkedBlockingQueue<>(queueCapacity),
                Thread.ofPlatform().daemon().name(name, 0).factory(),
                new ThreadPoolExecutor.AbortPolicy());
        executor.allowCoreThreadTimeOut(true);
        return executor;
    }

    private void shutdown(boolean removeHook) {
        List<Process> toKill;
        ScheduledFuture<?> retryToCancel;
        lifecycle.lock();
        try {
            closed = true;
            retryScheduled = false;
            retryGeneration++;
            retryToCancel = pendingRetry;
            pendingRetry = null;
            toKill = drainTrackedProcessesLocked();
        } finally {
            lifecycle.unlock();
        }
        if (retryToCancel != null) {
            retryToCancel.cancel(false);
        }
        scheduler.shutdownNow();
        List<Runnable> droppedRefills = refillExecutor.shutdownNow();
        if (!droppedRefills.isEmpty()) {
            lifecycle.lock();
            try {
                inFlight = Math.max(0, inFlight - droppedRefills.size());
            } finally {
                lifecycle.unlock();
            }
        }
        retireExecutor.shutdownNow();
        terminateProcesses(toKill);
        awaitExecutorTermination(refillExecutor);
        awaitExecutorTermination(retireExecutor);
        awaitExecutorTermination(scheduler);
        List<Process> stragglers;
        lifecycle.lock();
        try {
            stragglers = drainTrackedProcessesLocked();
        } finally {
            lifecycle.unlock();
        }
        if (!stragglers.isEmpty()) {
            terminateProcesses(stragglers);
        }
        if (removeHook) {
            try {
                Runtime.getRuntime().removeShutdownHook(exitHook);
            } catch (IllegalStateException ignored) {
                // JVM shutdown is already in progress.
            }
        }
    }

    private List<Process> drainTrackedProcessesLocked() {
        List<Process> drained = new ArrayList<>(ready.size() + spawning.size() + retiring.size());
        while (!ready.isEmpty()) {
            drained.add(ready.pollFirst().process());
        }
        drained.addAll(spawning);
        spawning.clear();
        drained.addAll(retiring);
        retiring.clear();
        overflowRetiring.clear();
        return drained;
    }

    private boolean isExpired(WarmWorker worker, long now) {
        return now - worker.readyNanos() >= idleTtlNanos;
    }

    void evictExpiredAndDead() {
        List<Process> evicted = null;
        List<Process> overflowToForceKill = null;
        int evictedCount = 0;
        long now = nanoClock.getAsLong();
        lifecycle.lock();
        try {
            if (closed || (ready.isEmpty() && overflowRetiring.isEmpty())) {
                return;
            }
            int size = ready.size();
            for (int i = 0; i < size; i++) {
                WarmWorker candidate = ready.pollFirst();
                if (candidate == null) {
                    break;
                }
                if (candidate.process().isAlive() && !isExpired(candidate, now)) {
                    ready.addLast(candidate);
                } else {
                    if (evicted == null) {
                        evicted = new ArrayList<>();
                    }
                    evicted.add(candidate.process());
                    retiring.add(candidate.process());
                    evictedCount++;
                }
            }
            while (!overflowRetiring.isEmpty()) {
                Process overflow = overflowRetiring.pollFirst();
                if (overflow.isAlive()) {
                    if (overflowToForceKill == null) {
                        overflowToForceKill = new ArrayList<>();
                    }
                    overflowToForceKill.add(overflow);
                } else {
                    retiring.remove(overflow);
                }
            }
        } finally {
            lifecycle.unlock();
        }
        if (overflowToForceKill != null) {
            // Already received SIGTERM when the rejected retire path overflowed the
            // bounded executor; force-kill directly instead of re-queueing behind
            // multi-second grace waits. Keep tracking until exit is confirmed.
            for (Process process : overflowToForceKill) {
                if (process.isAlive()) {
                    process.destroyForcibly();
                }
                lifecycle.lock();
                try {
                    if (!process.isAlive()) {
                        retiring.remove(process);
                    } else if (!closed) {
                        overflowRetiring.addLast(process);
                    }
                } finally {
                    lifecycle.unlock();
                }
            }
        }
        if (evicted != null) {
            retireAsync(evicted);
        }
        if (evictedCount > 0) {
            triggerRefill();
        }
    }

    private void triggerRefill() {
        int toStart;
        lifecycle.lock();
        try {
            if (closed || retryScheduled) {
                return;
            }
            int missing = poolSize - (ready.size() + inFlight);
            if (missing <= 0) {
                return;
            }
            inFlight += missing;
            toStart = missing;
        } finally {
            lifecycle.unlock();
        }
        for (int i = 0; i < toStart; i++) {
            try {
                refillExecutor.execute(this::spawnStandby);
            } catch (RejectedExecutionException rejected) {
                lifecycle.lock();
                try {
                    inFlight -= (toStart - i);
                } finally {
                    lifecycle.unlock();
                }
                return;
            }
        }
    }

    private void spawnStandby() {
        Process process = null;
        boolean addedToReady = false;
        boolean inFlightAccounted = false;
        boolean failed = false;
        String failureReason = null;
        Throwable failureCause = null;
        ScheduledFuture<?> retryToCancel = null;
        boolean needRefillAfterSuccess = false;
        try {
            lifecycle.lock();
            try {
                if (closed) {
                    return;
                }
            } finally {
                lifecycle.unlock();
            }

            ProcessBuilder builder = processFactory.get();
            List<String> standbyCommand = new ArrayList<>(builder.command());
            standbyCommand.add("--standby");
            builder.command(standbyCommand);
            LocalProcessRuntimeProvisioner.removeControlPlaneEnvironment(builder.environment());

            process = builder.start();

            boolean accepted = false;
            lifecycle.lock();
            try {
                if (!closed) {
                    spawning.add(process);
                    accepted = true;
                }
            } finally {
                lifecycle.unlock();
            }
            if (!accepted) {
                destroyAndReap(process);
                process = null;
                return;
            }

            String standbyError = awaitStandbySignal(process);
            if (standbyError != null) {
                failed = true;
                failureReason = standbyError;
                return;
            }

            long readyAt = nanoClock.getAsLong();
            lifecycle.lock();
            try {
                spawning.remove(process);
                if (!closed && ready.size() < poolSize && process.isAlive()) {
                    ready.addLast(new WarmWorker(process, readyAt));
                    addedToReady = true;
                    failureStreakWarned = false;
                    consecutiveRetryRounds = 0;
                    retryScheduled = false;
                    retryGeneration++;
                    retryToCancel = pendingRetry;
                    pendingRetry = null;
                } else if (!closed && !process.isAlive()) {
                    failed = true;
                    failureReason = "standby process exited before pool admission";
                }
                // Decrement inFlight atomically with ready.addLast so a concurrent acquire()
                // never double-counts the newly published worker and skips replenishment.
                inFlight--;
                inFlightAccounted = true;
                if (addedToReady && ready.size() + inFlight < poolSize) {
                    needRefillAfterSuccess = true;
                }
            } finally {
                lifecycle.unlock();
            }
        } catch (IOException | RuntimeException error) {
            failed = true;
            failureCause = error;
            failureReason = "standby process startup failed";
        } finally {
            if (process != null && !addedToReady) {
                lifecycle.lock();
                try {
                    spawning.remove(process);
                } finally {
                    lifecycle.unlock();
                }
                destroyAndReap(process);
            }
            boolean shouldLogWarn = false;
            long totalFailures = 0L;
            long retryDelayNanos = 0L;
            long scheduledGeneration = 0L;
            lifecycle.lock();
            try {
                if (!inFlightAccounted) {
                    inFlight--;
                    inFlightAccounted = true;
                }
                if (failed && !closed) {
                    spawnFailureCount++;
                    totalFailures = spawnFailureCount;
                    if (!failureStreakWarned) {
                        failureStreakWarned = true;
                        shouldLogWarn = true;
                    }
                    if (!retryScheduled && ready.size() + inFlight < poolSize) {
                        retryScheduled = true;
                        scheduledGeneration = ++retryGeneration;
                        consecutiveRetryRounds = Math.min(consecutiveRetryRounds + 1, MAX_BACKOFF_SHIFT + 1);
                        retryDelayNanos = computeRetryBackoffNanos(consecutiveRetryRounds);
                    }
                }
            } finally {
                lifecycle.unlock();
            }
            if (retryToCancel != null) {
                retryToCancel.cancel(false);
            }
            if (shouldLogWarn) {
                logFirstConsecutiveFailure(failureReason, totalFailures, retryDelayNanos, failureCause);
            }
            if (retryDelayNanos > 0L) {
                scheduleFailureRetry(scheduledGeneration, retryDelayNanos);
            } else if (needRefillAfterSuccess) {
                triggerRefill();
            }
        }
    }

    private long computeRetryBackoffNanos(int retryRound) {
        int shift = Math.min(Math.max(0, retryRound - 1), MAX_BACKOFF_SHIFT);
        long multiplier = 1L << shift;
        long maxNanos = Math.max(failureBackoffNanos, MAX_FAILURE_BACKOFF.toNanos());
        if (failureBackoffNanos > maxNanos / multiplier) {
            return maxNanos;
        }
        return Math.min(maxNanos, failureBackoffNanos * multiplier);
    }

    private void scheduleFailureRetry(long generation, long delayNanos) {
        ScheduledFuture<?> future;
        try {
            future = scheduler.schedule(() -> {
                boolean shouldRefill = false;
                lifecycle.lock();
                try {
                    if (!closed && retryGeneration == generation) {
                        retryScheduled = false;
                        pendingRetry = null;
                        shouldRefill = true;
                    }
                } finally {
                    lifecycle.unlock();
                }
                if (shouldRefill) {
                    triggerRefill();
                }
            }, delayNanos, TimeUnit.NANOSECONDS);
        } catch (RejectedExecutionException closedScheduler) {
            lifecycle.lock();
            try {
                if (retryGeneration == generation) {
                    retryScheduled = false;
                    pendingRetry = null;
                }
            } finally {
                lifecycle.unlock();
            }
            return;
        }
        boolean cancelNow = false;
        lifecycle.lock();
        try {
            if (closed || retryGeneration != generation) {
                cancelNow = true;
            } else {
                pendingRetry = future;
            }
        } finally {
            lifecycle.unlock();
        }
        if (cancelNow) {
            future.cancel(false);
        }
    }

    private static void logFirstConsecutiveFailure(String reason, long totalFailures,
            long retryDelayNanos, Throwable cause) {
        String effectiveReason = reason != null ? reason : "standby pre-warm failed";
        String retryDetail = retryDelayNanos > 0L
                ? "next retry in " + TimeUnit.NANOSECONDS.toMillis(retryDelayNanos) + "ms"
                : "retry already scheduled";
        if (cause != null) {
            LOG.warn("Pre-warmed standby worker failed ({}); total failures={}, {} "
                    + "(subsequent consecutive failures are suppressed until a standby worker succeeds)",
                    effectiveReason, totalFailures, retryDetail, cause);
        } else {
            LOG.warn("Pre-warmed standby worker failed ({}); total failures={}, {} "
                    + "(subsequent consecutive failures are suppressed until a standby worker succeeds)",
                    effectiveReason, totalFailures, retryDetail);
        }
    }

    private String awaitStandbySignal(Process process) {
        AtomicBoolean timedOut = new AtomicBoolean();
        ScheduledFuture<?> watchdog;
        try {
            watchdog = scheduler.schedule(() -> {
                timedOut.set(true);
                process.destroyForcibly();
            }, standbyTimeout.toNanos(), TimeUnit.NANOSECONDS);
        } catch (RejectedExecutionException closedScheduler) {
            return "pool scheduler closed";
        }
        try {
            byte[] line = readSingleLineUnbuffered(process.getInputStream());
            if (timedOut.get()) {
                return "standby handshake timed out after " + standbyTimeout.toMillis() + "ms";
            }
            if (line == null) {
                waitBrieflyForExit(process);
                if (!process.isAlive()) {
                    return "standby worker exited before signaling ready (exitCode="
                            + process.exitValue() + ")";
                }
                return "standby worker closed stdout or exceeded standby record limit";
            }
            if (!isValidStandbySignal(line)) {
                return "invalid standby signal";
            }
            if (!process.isAlive()) {
                return "standby worker exited immediately after signaling ready (exitCode="
                        + process.exitValue() + ")";
            }
            return null;
        } catch (IOException readFailed) {
            if (timedOut.get()) {
                return "standby handshake timed out after " + standbyTimeout.toMillis() + "ms";
            }
            return "standby stdout read failed: " + readFailed.getMessage();
        } finally {
            watchdog.cancel(false);
        }
    }

    private static void waitBrieflyForExit(Process process) {
        if (!process.isAlive()) {
            return;
        }
        try {
            process.waitFor(200L, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /**
     * Reads exactly one LF-terminated line directly from stdout without
     * lookahead buffering so the stream stays positioned at byte 0 of the
     * subsequent {@code ready} line once boot JSON is written to stdin.
     */
    private static byte[] readSingleLineUnbuffered(InputStream input) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream(64);
        while (true) {
            int value = input.read();
            if (value < 0) {
                return null;
            }
            if (value == '\n') {
                return buffer.toByteArray();
            }
            if (value == '\r' || buffer.size() >= STANDBY_RECORD_LIMIT) {
                return null;
            }
            buffer.write(value);
        }
    }

    static boolean isValidStandbySignal(byte[] line) {
        if (line == null || line.length == 0) {
            return false;
        }
        try {
            Map<String, Object> parsed = JsonCodec.parseObject(line, "Managed Runtime standby signal");
            return parsed.size() == 2
                    && "standby".equals(parsed.get("type"))
                    && Long.valueOf(1L).equals(BrokerValues.exactLong(parsed.get("version")));
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    private void retireAsync(List<Process> processes) {
        for (Process process : processes) {
            try {
                retireExecutor.execute(() -> retireWorker(process));
            } catch (RejectedExecutionException rejected) {
                // Never block acquire() or the single-threaded scheduler in waitFor().
                // Signal exit non-blockingly and let the next periodic sweep force-kill
                // any survivor (or close()), while keeping it tracked until exit.
                closeQuietly(process.getOutputStream());
                if (process.isAlive()) {
                    process.destroy();
                }
                boolean poolClosed;
                lifecycle.lock();
                try {
                    poolClosed = closed;
                    if (poolClosed || !process.isAlive()) {
                        retiring.remove(process);
                    } else {
                        overflowRetiring.addLast(process);
                    }
                } finally {
                    lifecycle.unlock();
                }
                if (poolClosed && process.isAlive()) {
                    process.destroyForcibly();
                }
            }
        }
    }

    private void retireWorker(Process process) {
        try {
            destroyAndReap(process);
        } finally {
            lifecycle.lock();
            try {
                retiring.remove(process);
            } finally {
                lifecycle.unlock();
            }
        }
    }

    private static void destroyAndReap(Process process) {
        closeQuietly(process.getOutputStream());
        if (process.isAlive()) {
            process.destroy();
        }
        boolean wasInterrupted = Thread.interrupted();
        try {
            if (process.isAlive()) {
                if (wasInterrupted) {
                    process.destroyForcibly();
                } else {
                    try {
                        process.waitFor(GRACE_BEFORE_FORCE.toMillis(), TimeUnit.MILLISECONDS);
                    } catch (InterruptedException interrupted) {
                        wasInterrupted = true;
                    }
                }
            }
            if (process.isAlive()) {
                process.destroyForcibly();
                waitForExitUninterruptibly(process, FORCE_REAP_WAIT);
            }
        } finally {
            if (wasInterrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static void terminateProcesses(List<Process> processes) {
        if (processes.isEmpty()) {
            return;
        }
        for (Process process : processes) {
            closeQuietly(process.getOutputStream());
            if (process.isAlive()) {
                process.destroy();
            }
        }
        boolean wasInterrupted = Thread.interrupted();
        try {
            long deadline = System.nanoTime() + GRACE_BEFORE_FORCE.toNanos();
            for (Process process : processes) {
                if (!process.isAlive()) {
                    continue;
                }
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0L) {
                    break;
                }
                try {
                    process.waitFor(remaining, TimeUnit.NANOSECONDS);
                } catch (InterruptedException interrupted) {
                    wasInterrupted = true;
                    break;
                }
            }
            for (Process process : processes) {
                if (process.isAlive()) {
                    process.destroyForcibly();
                }
            }
            for (Process process : processes) {
                if (process.isAlive()) {
                    waitForExitUninterruptibly(process, FORCE_REAP_WAIT);
                }
            }
        } finally {
            if (wasInterrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static void waitForExitUninterruptibly(Process process, Duration timeout) {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (process.isAlive()) {
            long remaining = deadline - System.nanoTime();
            if (remaining <= 0L) {
                return;
            }
            try {
                if (process.waitFor(remaining, TimeUnit.NANOSECONDS)) {
                    return;
                }
            } catch (InterruptedException ignored) {
                // Keep waiting until the forced kill is reaped or timeout expires.
            }
        }
    }

    private static void awaitExecutorTermination(ExecutorService executor) {
        boolean wasInterrupted = Thread.interrupted();
        try {
            long deadline = System.nanoTime() + SHUTDOWN_EXECUTOR_WAIT.toNanos();
            while (!executor.isTerminated()) {
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0L) {
                    return;
                }
                try {
                    if (executor.awaitTermination(remaining, TimeUnit.NANOSECONDS)) {
                        return;
                    }
                } catch (InterruptedException interrupted) {
                    wasInterrupted = true;
                }
            }
        } finally {
            if (wasInterrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static void closeQuietly(OutputStream stream) {
        try {
            stream.close();
        } catch (IOException ignored) {
            // Stream may already be closed when the process exits.
        }
    }
}
