package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;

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
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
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
    private final LongSupplier nanoClock;
    private final ExecutorService refillExecutor;
    private final ExecutorService retireExecutor;
    private final ScheduledExecutorService scheduler;
    private final ReentrantLock lifecycle = new ReentrantLock();
    private final Deque<WarmWorker> ready = new ArrayDeque<>();
    private final Set<Process> spawning = new HashSet<>();
    private final Set<Process> retiring = new HashSet<>();
    private final Thread exitHook;
    private int inFlight;
    private boolean closed;

    private record WarmWorker(Process process, long readyNanos) {}

    public LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize) {
        this(processFactory, poolSize, DEFAULT_IDLE_TTL, DEFAULT_STANDBY_TIMEOUT, System::nanoTime);
    }

    LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize,
            Duration idleTtl, Duration standbyTimeout) {
        this(processFactory, poolSize, idleTtl, standbyTimeout, System::nanoTime);
    }

    LocalWarmWorkerPool(Supplier<ProcessBuilder> processFactory, int poolSize,
            Duration idleTtl, Duration standbyTimeout, LongSupplier nanoClock) {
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
        this.poolSize = poolSize;
        this.idleTtlNanos = idleTtl.toNanos();
        this.standbyTimeout = standbyTimeout;
        this.nanoClock = Objects.requireNonNull(nanoClock, "nanoClock");
        this.refillExecutor = Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name("runtime-warm-pool-", 0).factory());
        this.retireExecutor = Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name("runtime-warm-pool-retire-", 0).factory());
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
            needRefill = ready.size() + inFlight < poolSize;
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

    int readyCount() {
        lifecycle.lock();
        try {
            return ready.size();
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

    private void shutdown(boolean removeHook) {
        List<Process> toKill = new ArrayList<>();
        lifecycle.lock();
        try {
            closed = true;
            while (!ready.isEmpty()) {
                toKill.add(ready.pollFirst().process());
            }
            toKill.addAll(spawning);
            spawning.clear();
            toKill.addAll(retiring);
            retiring.clear();
        } finally {
            lifecycle.unlock();
        }
        scheduler.shutdownNow();
        refillExecutor.shutdownNow();
        retireExecutor.shutdownNow();
        terminateProcesses(toKill);
        awaitExecutorTermination(refillExecutor);
        awaitExecutorTermination(retireExecutor);
        awaitExecutorTermination(scheduler);
        List<Process> stragglers = new ArrayList<>();
        lifecycle.lock();
        try {
            while (!ready.isEmpty()) {
                stragglers.add(ready.pollFirst().process());
            }
            stragglers.addAll(spawning);
            spawning.clear();
            stragglers.addAll(retiring);
            retiring.clear();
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

    private boolean isExpired(WarmWorker worker, long now) {
        return now - worker.readyNanos() >= idleTtlNanos;
    }

    private void evictExpiredAndDead() {
        List<Process> evicted = null;
        int evictedCount = 0;
        long now = nanoClock.getAsLong();
        lifecycle.lock();
        try {
            if (closed || ready.isEmpty()) {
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
        } finally {
            lifecycle.unlock();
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
            if (closed) {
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

            if (!awaitStandbySignal(process)) {
                return;
            }

            long readyAt = nanoClock.getAsLong();
            lifecycle.lock();
            try {
                spawning.remove(process);
                if (!closed && ready.size() < poolSize && process.isAlive()) {
                    ready.addLast(new WarmWorker(process, readyAt));
                    addedToReady = true;
                }
            } finally {
                lifecycle.unlock();
            }
        } catch (IOException | RuntimeException ignored) {
            // Pre-warming is best-effort; callers fall back to cold start on miss.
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
            lifecycle.lock();
            try {
                inFlight--;
            } finally {
                lifecycle.unlock();
            }
        }
    }

    private boolean awaitStandbySignal(Process process) {
        AtomicBoolean timedOut = new AtomicBoolean();
        ScheduledFuture<?> watchdog;
        try {
            watchdog = scheduler.schedule(() -> {
                timedOut.set(true);
                process.destroyForcibly();
            }, standbyTimeout.toNanos(), TimeUnit.NANOSECONDS);
        } catch (RejectedExecutionException closedScheduler) {
            return false;
        }
        try {
            byte[] line = readSingleLineUnbuffered(process.getInputStream());
            if (timedOut.get()) {
                return false;
            }
            return isValidStandbySignal(line) && process.isAlive();
        } catch (IOException readFailed) {
            return false;
        } finally {
            watchdog.cancel(false);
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
                retireExecutor.execute(() -> {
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
                });
            } catch (RejectedExecutionException rejected) {
                destroyAndReap(process);
                lifecycle.lock();
                try {
                    retiring.remove(process);
                } finally {
                    lifecycle.unlock();
                }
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
