package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.AppenderBase;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class LocalWarmWorkerPoolTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final long ROUND_GAP_MS = 100L;

    @TempDir
    Path temporary;

    @Test
    void validatesStandbySignalContract() {
        assertTrue(LocalWarmWorkerPool.isValidStandbySignal(
                "{\"type\":\"standby\",\"version\":1}".getBytes(StandardCharsets.UTF_8)));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(null));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(new byte[0]));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(
                "{\"type\":\"ready\",\"version\":1}".getBytes(StandardCharsets.UTF_8)));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(
                "{\"type\":\"standby\",\"version\":2}".getBytes(StandardCharsets.UTF_8)));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(
                "{\"type\":\"standby\",\"version\":1,\"extra\":true}".getBytes(StandardCharsets.UTF_8)));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(
                "{\"type\":\"standby\",\"version\":1.5}".getBytes(StandardCharsets.UTF_8)));
        assertFalse(LocalWarmWorkerPool.isValidStandbySignal(
                "not-json".getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    void rejectsInvalidPoolParameters() {
        var factory = (java.util.function.Supplier<ProcessBuilder>) () -> new ProcessBuilder("node");
        assertThrows(NullPointerException.class, () -> new LocalWarmWorkerPool(null, 1));
        assertThrows(IllegalArgumentException.class, () -> new LocalWarmWorkerPool(factory, 0));
        assertThrows(IllegalArgumentException.class, () -> new LocalWarmWorkerPool(factory, -1));
        assertThrows(IllegalArgumentException.class,
                () -> new LocalWarmWorkerPool(factory, LocalWarmWorkerPool.MAX_POOL_SIZE + 1));
        assertThrows(IllegalArgumentException.class,
                () -> new LocalWarmWorkerPool(factory, 1, Duration.ZERO, Duration.ofSeconds(5)));
        assertThrows(IllegalArgumentException.class,
                () -> new LocalWarmWorkerPool(factory, 1, Duration.ofSeconds(5), Duration.ZERO));
        assertThrows(IllegalArgumentException.class,
                () -> new LocalWarmWorkerPool(factory, 1, Duration.ofSeconds(5),
                        Duration.ofSeconds(5), Duration.ZERO, System::nanoTime));
    }

    @Test
    void preWarmsBorrowsSingleUseWorkersAndReplenishesAsynchronously() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = writeStandbyFakeWorker(temporary.resolve("standby-worker.mjs"));
        Set<Long> before = childPids();
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", script.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                2)) {
            assertEquals(2, pool.targetSize());
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 2);

            Set<Long> borrowedPids = new HashSet<>();
            List<Process> borrowed = new ArrayList<>();
            try {
                for (int i = 0; i < 3; i++) {
                    await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() >= 1);
                    Process worker = pool.acquire();
                    assertNotNull(worker, "warm worker should be immediately available");
                    assertTrue(worker.isAlive());
                    assertTrue(borrowedPids.add(worker.pid()),
                            "each borrowed worker must be a distinct single-use process");
                    borrowed.add(worker);
                }
                // Replenishment brings the pool back up to 2 ready standby workers.
                await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 2);
            } finally {
                for (Process worker : borrowed) {
                    worker.getOutputStream().close();
                    if (!worker.waitFor(5, TimeUnit.SECONDS)) {
                        worker.destroyForcibly();
                        worker.waitFor(2, TimeUnit.SECONDS);
                    }
                }
            }
        }
        assertNoNewChildren(before);
    }

    @Test
    void evictsDeadWorkerOnAcquireAndReplenishes() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = writeStandbyFakeWorker(temporary.resolve("standby-dead.mjs"));
        Set<Long> before = childPids();
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", script.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofMinutes(5), Duration.ofSeconds(15))) {
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);

            ProcessHandle deadTarget = ProcessHandle.current().children()
                    .filter(child -> !before.contains(child.pid()))
                    .findFirst().orElseThrow();
            long deadPid = deadTarget.pid();
            deadTarget.destroyForcibly();
            deadTarget.onExit().get(5, TimeUnit.SECONDS);

            // Dead process must never be returned; acquire falls back to null and triggers refill.
            assertNull(pool.acquire());
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);

            Process fresh = pool.acquire();
            assertNotNull(fresh);
            try {
                assertTrue(fresh.isAlive());
                assertNotEquals(deadPid, fresh.pid());
            } finally {
                fresh.getOutputStream().close();
                if (!fresh.waitFor(5, TimeUnit.SECONDS)) {
                    fresh.destroyForcibly();
                    fresh.waitFor(2, TimeUnit.SECONDS);
                }
            }
        }
        assertNoNewChildren(before);
    }

    @Test
    void evictsExpiredWorkerByTtlOnAcquireAndReaper() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = writeStandbyFakeWorker(temporary.resolve("standby-ttl.mjs"));
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        Set<Long> before = childPids();
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", script.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofSeconds(10), Duration.ofSeconds(15), clock::get)) {
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);
            ProcessHandle first = ProcessHandle.current().children()
                    .filter(child -> !before.contains(child.pid()))
                    .findFirst().orElseThrow();
            long firstPid = first.pid();

            // Advance monotonic clock past idleTtl (10s) -> acquire evicts & kills old worker.
            clock.addAndGet(Duration.ofSeconds(11).toNanos());
            assertNull(pool.acquire());
            await().atMost(10, TimeUnit.SECONDS).until(() -> !first.isAlive());
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);

            Process replacement = pool.acquire();
            assertNotNull(replacement);
            try {
                assertTrue(replacement.isAlive());
                assertNotEquals(firstPid, replacement.pid());
            } finally {
                replacement.getOutputStream().close();
                if (!replacement.waitFor(5, TimeUnit.SECONDS)) {
                    replacement.destroyForcibly();
                    replacement.waitFor(2, TimeUnit.SECONDS);
                }
            }
        }
        assertNoNewChildren(before);

        // Also verify background periodic reaper rotates expired idle workers without acquire().
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", script.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofMillis(200), Duration.ofSeconds(15))) {
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);
            ProcessHandle initial = ProcessHandle.current().children()
                    .filter(child -> !before.contains(child.pid()))
                    .findFirst().orElseThrow();
            await().atMost(10, TimeUnit.SECONDS).until(() -> !initial.isAlive());
        }
        assertNoNewChildren(before);
    }

    @Test
    void stripsControlPlaneEnvironmentFromStandbyWorkers() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path envDump = temporary.resolve("standby-env.json");
        Path script = temporary.resolve("env-probe.mjs");
        Files.writeString(script, """
                import { writeFileSync } from 'node:fs';
                import process from 'node:process';
                writeFileSync(%s, JSON.stringify({
                  secret: process.env.QWEN_MANAGED_AGENT_SECRET ?? null,
                  db: process.env.SPRING_DATASOURCE_PASSWORD ?? null,
                  safe: process.env.SAFE_STANDBY_MARKER ?? null,
                }));
                process.stdout.write('{"type":"standby","version":1}\\n');
                process.stdin.resume();
                process.stdin.once('end', () => process.exit(0));
                process.once('SIGTERM', () => process.exit(0));
                """.formatted(jsonString(envDump.toString())));
        Set<Long> before = childPids();
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> {
                    ProcessBuilder builder = new ProcessBuilder("node", script.toString())
                            .directory(temporary.toFile())
                            .redirectError(ProcessBuilder.Redirect.DISCARD);
                    builder.environment().put("QWEN_MANAGED_AGENT_SECRET", "top-secret");
                    builder.environment().put("SPRING_DATASOURCE_PASSWORD", "db-secret");
                    builder.environment().put("SAFE_STANDBY_MARKER", "allowed-value");
                    return builder;
                },
                1)) {
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);
            String captured = Files.readString(envDump);
            assertTrue(captured.contains("\"secret\":null"), captured);
            assertTrue(captured.contains("\"db\":null"), captured);
            assertTrue(captured.contains("\"safe\":\"allowed-value\""), captured);
        }
        assertNoNewChildren(before);
    }

    @Test
    void closeReapsBothReadyAndInFlightSpawningWorkersWithZeroOrphans() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path slowScript = temporary.resolve("slow-standby.mjs");
        Files.writeString(slowScript, """
                import process from 'node:process';
                import { setTimeout } from 'node:timers';
                // Stay in spawning phase well past close() so close must kill in-flight children too.
                setTimeout(() => process.stdout.write('{"type":"standby","version":1}\\n'), 20_000);
                process.stdin.resume();
                process.once('SIGTERM', () => process.exit(0));
                """);
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", slowScript.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                3, Duration.ofMinutes(5), Duration.ofSeconds(30));
        try {
            await().atMost(10, TimeUnit.SECONDS).until(() ->
                    ProcessHandle.current().children()
                            .filter(child -> !before.contains(child.pid()))
                            .count() >= 1);
        } finally {
            pool.close();
        }
        // After close(), acquire() must stay closed without handing out workers or spawning refills.
        assertNull(pool.acquire());
        assertEquals(0, pool.readyCount());
        assertEquals(0, pool.inFlightCount());
        assertNoNewChildren(before);
    }

    @Test
    void concurrentAcquireWithSingleSlotNeverDoubleCountsOrDropsReplenishment() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = writeStandbyFakeWorker(temporary.resolve("standby-single-slot.mjs"));
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", script.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1);
        ExecutorService callers = Executors.newFixedThreadPool(
                3, Thread.ofPlatform().daemon().name("warm-pool-test-caller-", 0).factory());
        AtomicBoolean stop = new AtomicBoolean();
        CountDownLatch startGate = new CountDownLatch(1);
        try {
            await().atMost(15, TimeUnit.SECONDS).until(() -> pool.readyCount() == 1);
            assertEquals(0, pool.inFlightCount());

            int targetBorrows = 10;
            AtomicInteger borrowedCount = new AtomicInteger();
            AtomicInteger maxObservedSlots = new AtomicInteger();
            Set<Long> borrowedPids = Collections.synchronizedSet(new HashSet<>());

            Future<?> observer = callers.submit(() -> {
                while (!stop.get() && !Thread.currentThread().isInterrupted()) {
                    int active = pool.activeSlotCount();
                    maxObservedSlots.accumulateAndGet(active, Math::max);
                    Thread.onSpinWait();
                }
            });

            List<Future<?>> borrowers = new ArrayList<>();
            for (int t = 0; t < 2; t++) {
                borrowers.add(callers.submit(() -> {
                    try {
                        startGate.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                    while (!stop.get() && !Thread.currentThread().isInterrupted()
                            && borrowedCount.get() < targetBorrows) {
                        Process worker = pool.acquire();
                        if (worker == null) {
                            Thread.yield();
                            continue;
                        }
                        try {
                            assertTrue(worker.isAlive());
                            assertTrue(borrowedPids.add(worker.pid()),
                                    "standby worker PID must never be handed out twice");
                            borrowedCount.incrementAndGet();
                        } finally {
                            try {
                                worker.getOutputStream().close();
                            } catch (IOException ignored) {
                                // Ignore if process already closed stdin.
                            }
                            try {
                                if (!worker.waitFor(5, TimeUnit.SECONDS)) {
                                    worker.destroyForcibly();
                                    worker.waitFor(2, TimeUnit.SECONDS);
                                }
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                                worker.destroyForcibly();
                            }
                        }
                    }
                }));
            }

            startGate.countDown();
            for (Future<?> borrower : borrowers) {
                borrower.get(30, TimeUnit.SECONDS);
            }
            stop.set(true);
            observer.get(5, TimeUnit.SECONDS);

            assertTrue(maxObservedSlots.get() <= 1,
                    "ready + inFlight must never exceed poolSize=1, observed=" + maxObservedSlots.get());
            assertTrue(borrowedCount.get() >= targetBorrows);
            // Pool must always replenish back to 1 after concurrent single-slot borrows.
            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.readyCount() == 1 && pool.inFlightCount() == 0);
            assertEquals(0L, pool.spawnFailureCount());
        } finally {
            stop.set(true);
            startGate.countDown();
            pool.close();
            callers.shutdownNow();
            assertTrue(callers.awaitTermination(10, TimeUnit.SECONDS),
                    "concurrent test caller threads must terminate cleanly");
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    @Test
    void countsAndRateLimitsConsecutiveSpawnFailuresAndRecoversWithBackoff() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path allowMarker = temporary.resolve("allow-standby");
        Path gatedScript = temporary.resolve("gated-standby.mjs");
        Files.writeString(gatedScript, """
                import { existsSync } from 'node:fs';
                import process from 'node:process';
                if (!existsSync(%s)) {
                  process.exit(1);
                }
                process.stdout.write('{"type":"standby","version":1}\\n');
                process.stdin.resume();
                process.stdin.once('end', () => process.exit(0));
                process.once('SIGTERM', () => process.exit(0));
                """.formatted(jsonString(allowMarker.toString())));

        Logger poolLogger = (Logger) LoggerFactory.getLogger(LocalWarmWorkerPool.class);
        CapturingAppender appender = new CapturingAppender();
        appender.start();
        poolLogger.addAppender(appender);
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", gatedScript.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofMinutes(5), Duration.ofSeconds(10),
                Duration.ofMillis(40), System::nanoTime);
        try {
            // Multiple consecutive failures must increment spawnFailureCount and emit only 1 WARN.
            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.spawnFailureCount() >= 3L && appender.warnCount() >= 1L);
            assertEquals(0, pool.readyCount());
            assertNull(pool.acquire());
            assertEquals(1L, appender.warnCount(),
                    "consecutive pre-warm failures must be rate-limited to a single WARN");
            assertTrue(appender.hasWarnContaining("exitCode=1"),
                    "WARN log should report the standby worker's premature exit code");

            // Once the worker becomes healthy, backoff retry self-heals the pool and resets the streak.
            Files.writeString(allowMarker, "ok");
            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.readyCount() == 1 && pool.inFlightCount() == 0);

            // Break standby again and drain the warm slot -> new failure streak must emit a 2nd WARN.
            long failuresBeforeSecondStreak = pool.spawnFailureCount();
            Files.delete(allowMarker);
            Process borrowed = pool.acquire();
            assertNotNull(borrowed);
            try {
                borrowed.getOutputStream().close();
                if (!borrowed.waitFor(5, TimeUnit.SECONDS)) {
                    borrowed.destroyForcibly();
                    borrowed.waitFor(2, TimeUnit.SECONDS);
                }
            } finally {
                if (borrowed.isAlive()) {
                    borrowed.destroyForcibly();
                }
            }

            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.spawnFailureCount() >= failuresBeforeSecondStreak + 2L);
            // Close before final WARN assertion so all refill threads finish logging
            // and any late duplicate WARN is also caught.
            pool.close();
            assertEquals(2L, appender.warnCount(),
                    "WARN rate limit must reset after a successful admission and warn once on the new streak");
        } finally {
            pool.close();
            poolLogger.detachAppender(appender);
            appender.stop();
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    @Test
    void multiSlotFailuresAdvanceBackoffPerRetryRoundAndRecover() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path okScript = writeStandbyFakeWorker(temporary.resolve("multi-slot-ok.mjs"));
        Path failScript = temporary.resolve("multi-slot-fail.mjs");
        Path failLog = temporary.resolve("multi-slot-fail.log");
        Files.writeString(failScript, """
                import { appendFileSync } from 'node:fs';
                import process from 'node:process';
                appendFileSync(%s, `${Date.now()}\\n`);
                process.exit(1);
                """.formatted(jsonString(failLog.toString())));

        Logger poolLogger = (Logger) LoggerFactory.getLogger(LocalWarmWorkerPool.class);
        CapturingAppender appender = new CapturingAppender();
        appender.start();
        poolLogger.addAppender(appender);

        RoundTracker tracker = new RoundTracker();
        AtomicInteger failedAttempts = new AtomicInteger();
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> {
                    int currentRound = tracker.recordLaunch();
                    if (currentRound <= 2) {
                        failedAttempts.incrementAndGet();
                        return new ProcessBuilder("node", failScript.toString())
                                .directory(temporary.toFile())
                                .redirectError(ProcessBuilder.Redirect.DISCARD);
                    }
                    return new ProcessBuilder("node", okScript.toString())
                            .directory(temporary.toFile())
                            .redirectError(ProcessBuilder.Redirect.DISCARD);
                },
                4, Duration.ofMinutes(5), Duration.ofSeconds(10),
                Duration.ofMillis(200), System::nanoTime);
        try {
            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.readyCount() == 4 && pool.inFlightCount() == 0);
            assertEquals(failedAttempts.get(), pool.spawnFailureCount());
            assertTrue(failedAttempts.get() >= 5,
                    "expected multi-slot failures across 2 rounds, got " + failedAttempts.get());
            List<Long> starts = tracker.starts();
            List<Long> failTimes = readFailureTimes(failLog);
            assertEquals(failedAttempts.get(), failTimes.size());
            assertTrue(starts.size() >= 3, "expected at least 3 launch rounds, got " + starts);
            long firstFail1 = failTimes.get(0);
            long firstFail2 = failTimes.stream()
                    .filter(time -> time >= starts.get(1))
                    .findFirst()
                    .orElseThrow();
            long backoff1 = starts.get(1) - firstFail1;
            long backoff2 = starts.get(2) - firstFail2;
            System.out.printf("LocalWarmWorkerPool multi-slot backoff (base=200ms, slots=4): "
                    + "R1=%dms, R2=%dms (backoff1=%dms), R3=%dms (backoff2=%dms), failures=%d%n",
                    starts.get(0), starts.get(1), backoff1, starts.get(2), backoff2, failedAttempts.get());
            // Retry round 1 backs off ~1x (200ms); retry round 2 backs off ~2x (400ms),
            // NOT 16x (3200ms) from counting every failed slot in round 1.
            assertTrue(backoff1 >= 180L && backoff1 < 1500L,
                    "first retry backoff should be ~1x (200ms), got backoff1=" + backoff1 + "ms, starts=" + starts);
            assertTrue(backoff2 >= 360L && backoff2 < 2000L,
                    "second retry backoff should be ~2x (400ms), got backoff2=" + backoff2 + "ms, starts=" + starts);
            pool.close();
            assertEquals(1L, appender.warnCount(),
                    "consecutive multi-slot failures across 2 rounds must emit only 1 WARN");
        } finally {
            pool.close();
            poolLogger.detachAppender(appender);
            appender.stop();
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    @Test
    void multiSlotPartialBatchStillAdvancesBackoffPerRetryRound() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path okScript = writeStandbyFakeWorker(temporary.resolve("partial-batch-ok.mjs"));
        Path fastFail = temporary.resolve("partial-batch-fast-fail.mjs");
        Path slowFail = temporary.resolve("partial-batch-slow-fail.mjs");
        Path releaseSlow = temporary.resolve("partial-batch-release-slow");
        Path failLog = temporary.resolve("partial-batch-fail.log");
        Files.writeString(fastFail, """
                import { appendFileSync } from 'node:fs';
                import process from 'node:process';
                appendFileSync(%s, `${Date.now()}\\n`);
                process.exit(1);
                """.formatted(jsonString(failLog.toString())));
        Files.writeString(slowFail, """
                import { appendFileSync, existsSync } from 'node:fs';
                import process from 'node:process';
                import { setTimeout } from 'node:timers';
                const releasePath = %s;
                const failLog = %s;
                const deadline = Date.now() + 10_000;
                const finish = () => {
                  appendFileSync(failLog, `${Date.now()}\\n`);
                  process.exit(1);
                };
                const check = () => {
                  if (existsSync(releasePath) || Date.now() >= deadline) {
                    finish();
                  }
                  setTimeout(check, 20);
                };
                check();
                """.formatted(jsonString(releaseSlow.toString()), jsonString(failLog.toString())));

        RoundTracker tracker = new RoundTracker();
        AtomicInteger attemptCounter = new AtomicInteger();
        AtomicInteger failedAttempts = new AtomicInteger();
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> {
                    int attempt = attemptCounter.incrementAndGet();
                    tracker.recordLaunch();
                    if (attempt == 5) {
                        // Round 2's partial batch size is already fixed once the 5th launch
                        // request arrives; release the slow round-1 worker unconditionally.
                        try {
                            Files.writeString(releaseSlow, "release");
                        } catch (IOException error) {
                            throw new UncheckedIOException(error);
                        }
                    }
                    if (attempt <= 7) {
                        failedAttempts.incrementAndGet();
                        Path script = (attempt == 4) ? slowFail : fastFail;
                        return new ProcessBuilder("node", script.toString())
                                .directory(temporary.toFile())
                                .redirectError(ProcessBuilder.Redirect.DISCARD);
                    }
                    return new ProcessBuilder("node", okScript.toString())
                            .directory(temporary.toFile())
                            .redirectError(ProcessBuilder.Redirect.DISCARD);
                },
                4, Duration.ofMinutes(5), Duration.ofSeconds(10),
                Duration.ofMillis(200), System::nanoTime);
        try {
            await().atMost(15, TimeUnit.SECONDS).until(() ->
                    pool.readyCount() == 4 && pool.inFlightCount() == 0);
            assertEquals(failedAttempts.get(), pool.spawnFailureCount());
            List<Long> starts = tracker.starts();
            List<Integer> sizes = tracker.sizes();
            List<Long> failTimes = readFailureTimes(failLog);
            assertEquals(failedAttempts.get(), failTimes.size());
            assertTrue(starts.size() >= 3, "expected at least 3 rounds, got " + starts);
            assertTrue(sizes.get(1) < 4,
                    "round 2 should be a partial batch while round 1 slow slots remain inFlight, sizes=" + sizes);
            long firstFail1 = failTimes.get(0);
            long firstFail2 = failTimes.stream()
                    .filter(time -> time >= starts.get(1))
                    .findFirst()
                    .orElseThrow();
            long backoff1 = starts.get(1) - firstFail1;
            long backoff2 = starts.get(2) - firstFail2;
            assertTrue(backoff1 >= 180L && backoff1 < 1200L,
                    "partial-batch first retry should be ~1x (200ms), got backoff1=" + backoff1 + "ms, starts=" + starts);
            assertTrue(backoff2 >= 360L && backoff2 < 1200L,
                    "partial-batch second retry should be ~2x (400ms), got backoff2=" + backoff2 + "ms, starts=" + starts);
        } finally {
            pool.close();
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    @DisabledOnOs(OS.WINDOWS)
    @Test
    void retireQueueSaturationDoesNotBlockAcquireAndForceKillsOverflowBeforeClose() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path sigtermLog = temporary.resolve("stubborn-sigterm.log");
        Path stubbornScript = temporary.resolve("stubborn-standby.mjs");
        Files.writeString(stubbornScript, """
                import { appendFileSync } from 'node:fs';
                import process from 'node:process';
                const logFile = %s;
                process.on('SIGTERM', () => { appendFileSync(logFile, `${process.pid}:${Date.now()}\\n`); });
                process.on('SIGINT', () => { appendFileSync(logFile, `${process.pid}:${Date.now()}\\n`); });
                process.stdin.resume();
                process.stdout.write('{"type":"standby","version":1}\\n');
                setInterval(() => {}, 10_000);
                """.formatted(jsonString(sigtermLog.toString())));
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        Set<Long> before = childPids();
        // poolSize=1 -> retireExecutor has 1 worker thread + queue capacity 8 (= 9 in-flight).
        // Fake clock advances 11s per eviction to expire each ready worker past the 10s TTL.
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", stubbornScript.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofSeconds(10), Duration.ofSeconds(15), clock::get);
        try {
            List<Eviction> evictions = new ArrayList<>();
            Set<Long> retiredPids = new HashSet<>();
            long maxAcquireMs = 0L;
            long overflowPid = -1L;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            while (System.nanoTime() < deadline && overflowPid < 0L) {
                awaitReadyWorker(pool, Duration.ofSeconds(15));
                long readyPid = ProcessHandle.current().children()
                        .map(ProcessHandle::pid)
                        .filter(pid -> !before.contains(pid) && !retiredPids.contains(pid))
                        .findFirst()
                        .orElse(-1L);
                if (readyPid < 0L) {
                    continue;
                }
                clock.addAndGet(Duration.ofSeconds(11).toNanos());
                long startedAtMs = System.currentTimeMillis();
                long t0 = System.nanoTime();
                assertNull(pool.acquire());
                long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);
                long endedAtMs = System.currentTimeMillis();
                maxAcquireMs = Math.max(maxAcquireMs, elapsedMs);
                retiredPids.add(readyPid);
                evictions.add(new Eviction(readyPid, startedAtMs, endedAtMs));
                overflowPid = detectOverflowPid(evictions, sigtermLog);
            }
            assertTrue(overflowPid > 0L,
                    "expected retire rejection overflow while thread+queue saturated; evictions=" + evictions.size());
            // Synchronous destroyAndReap fallback would block acquire() for >= 2000ms (GRACE_BEFORE_FORCE).
            assertTrue(maxAcquireMs < 500L,
                    "saturated retireExecutor must not block acquire(), maxAcquireMs=" + maxAcquireMs);

            // Trigger the next sweep while keeping the pool open so close() cannot mask
            // a lingering overflow worker: it already received SIGTERM and must be
            // force-killed directly instead of re-queued behind the retire backlog.
            pool.evictExpiredAndDead();
            long overflowTarget = overflowPid;
            await().atMost(3, TimeUnit.SECONDS).until(() ->
                    ProcessHandle.of(overflowTarget).map(handle -> !handle.isAlive()).orElse(true));
        } finally {
            pool.close();
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    private record Eviction(long pid, long startedAtMs, long endedAtMs) {}

    private static final class RoundTracker {
        private final List<Long> startsMs = new ArrayList<>();
        private final List<Integer> sizes = new ArrayList<>();
        private long lastLaunchNanos;
        private boolean launched;

        synchronized int recordLaunch() {
            long nowNanos = System.nanoTime();
            long nowMs = System.currentTimeMillis();
            if (!launched || TimeUnit.NANOSECONDS.toMillis(nowNanos - lastLaunchNanos) >= ROUND_GAP_MS) {
                startsMs.add(nowMs);
                sizes.add(1);
                launched = true;
            } else {
                int lastIdx = sizes.size() - 1;
                sizes.set(lastIdx, sizes.get(lastIdx) + 1);
            }
            lastLaunchNanos = nowNanos;
            return startsMs.size();
        }

        synchronized List<Long> starts() {
            return List.copyOf(startsMs);
        }

        synchronized List<Integer> sizes() {
            return List.copyOf(sizes);
        }
    }

    private static List<Long> readFailureTimes(Path logFile) throws IOException {
        if (!Files.exists(logFile)) {
            return List.of();
        }
        List<Long> times = new ArrayList<>();
        for (String line : Files.readAllLines(logFile, StandardCharsets.UTF_8)) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            try {
                times.add(Long.parseLong(trimmed));
            } catch (NumberFormatException ignored) {
                // Ignore partially written lines.
            }
        }
        Collections.sort(times);
        return times;
    }

    private static void awaitReadyWorker(LocalWarmWorkerPool pool, Duration timeout) throws Exception {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (pool.readyCount() < 1 && System.nanoTime() < deadline) {
            Thread.sleep(10L);
        }
        assertTrue(pool.readyCount() >= 1, "timed out waiting for a ready standby worker");
    }

    private static long detectOverflowPid(List<Eviction> evictions, Path logFile) throws IOException {
        if (evictions.size() < 10 || !Files.exists(logFile)) {
            return -1L;
        }
        Map<Long, Long> signalTimes = readFirstSigtermTimes(logFile);
        for (int i = 1; i < evictions.size(); i++) {
            Eviction current = evictions.get(i);
            Long currentSignal = signalTimes.get(current.pid());
            if (currentSignal == null
                    || currentSignal < current.startedAtMs() - 200L
                    || currentSignal > current.endedAtMs() + 500L) {
                continue;
            }
            for (int j = 0; j < i; j++) {
                long earlierPid = evictions.get(j).pid();
                if (!signalTimes.containsKey(earlierPid)
                        && ProcessHandle.of(earlierPid).map(ProcessHandle::isAlive).orElse(false)) {
                    // This eviction was signaled synchronously during acquire() while an
                    // earlier queued eviction was still alive and unsignaled.
                    return current.pid();
                }
            }
        }
        return -1L;
    }

    private static Map<Long, Long> readFirstSigtermTimes(Path logFile) throws IOException {
        Map<Long, Long> times = new HashMap<>();
        if (!Files.exists(logFile)) {
            return times;
        }
        for (String line : Files.readAllLines(logFile, StandardCharsets.UTF_8)) {
            int separator = line.indexOf(':');
            if (separator <= 0) {
                continue;
            }
            try {
                long pid = Long.parseLong(line.substring(0, separator).trim());
                long timestamp = Long.parseLong(line.substring(separator + 1).trim());
                times.merge(pid, timestamp, Math::min);
            } catch (NumberFormatException ignored) {
                // Ignore partially written lines.
            }
        }
        return times;
    }

    @Test
    void badExecutableLogsSingleWarnAcrossConcurrentSlotsAndFallsBackGracefully() throws Exception {
        Logger poolLogger = (Logger) LoggerFactory.getLogger(LocalWarmWorkerPool.class);
        CapturingAppender appender = new CapturingAppender();
        appender.start();
        poolLogger.addAppender(appender);
        String missingExecutable = temporary.resolve("missing-node-binary").toString();
        Set<Long> before = childPids();
        LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder(missingExecutable, "worker.js")
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                3, Duration.ofMinutes(5), Duration.ofSeconds(10),
                Duration.ofSeconds(30), System::nanoTime);
        try {
            await().atMost(10, TimeUnit.SECONDS).until(() ->
                    pool.spawnFailureCount() == 3L && pool.inFlightCount() == 0);
            assertEquals(0, pool.readyCount());
            assertNull(pool.acquire());
            // Wait for close() to join all refill threads before inspecting WARN events,
            // guaranteeing log emission completed and catching any late duplicate WARN.
            pool.close();
            assertEquals(1L, appender.warnCount(),
                    "concurrent failures across multiple pool slots must emit only 1 WARN");
        } finally {
            pool.close();
            poolLogger.detachAppender(appender);
            appender.stop();
        }
        assertNull(pool.acquire());
        assertNoNewChildren(before);
    }

    @DisabledOnOs(OS.WINDOWS)
    @Test
    void silentStandbyPipeReadsDoNotStarveVirtualThreadCarriers() throws Exception {
        String javaBin = ProcessHandle.current().info().command().orElse("java");
        String classpath = System.getProperty("java.class.path");
        Path probeLog = temporary.resolve("carrier-probe.log");
        Set<Long> before = childPids();
        // Intentionally constrain both parallelism and maxPoolSize to 2 so carrier pinning
        // on 2 silent pipe reads would immediately starve unrelated virtual threads.
        Process probe = new ProcessBuilder(
                javaBin,
                "-Djdk.virtualThreadScheduler.parallelism=2",
                "-Djdk.virtualThreadScheduler.maxPoolSize=2",
                "-cp", classpath,
                CarrierIsolationProbeMain.class.getName())
                .redirectErrorStream(true)
                .redirectOutput(probeLog.toFile())
                .start();
        boolean exited = false;
        try {
            exited = probe.waitFor(20, TimeUnit.SECONDS);
        } finally {
            if (!exited || probe.isAlive()) {
                List<ProcessHandle> descendants = probe.descendants().toList();
                probe.destroyForcibly();
                for (ProcessHandle descendant : descendants) {
                    descendant.destroyForcibly();
                }
                probe.waitFor(2, TimeUnit.SECONDS);
                for (ProcessHandle descendant : descendants) {
                    try {
                        descendant.onExit().get(2, TimeUnit.SECONDS);
                    } catch (Exception ignored) {
                        // Best-effort wait during timeout cleanup.
                    }
                }
            }
        }
        String output = Files.exists(probeLog) ? Files.readString(probeLog, StandardCharsets.UTF_8) : "";
        assertTrue(exited, "carrier probe timed out: " + output);
        assertEquals(0, probe.exitValue(), "carrier probe failed: " + output);
        assertTrue(output.contains("CARRIER_ISOLATION_OK"), output);
        assertNoNewChildren(before);
    }

    public static final class CarrierIsolationProbeMain {
        private CarrierIsolationProbeMain() {
            // Utility entry point for constrained-carrier JVM test.
        }

        public static void main(String[] args) throws Exception {
            AtomicBoolean spawnOnPlatformDaemon = new AtomicBoolean(true);
            LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                    () -> {
                        Thread current = Thread.currentThread();
                        if (current.isVirtual() || !current.isDaemon()
                                || !current.getName().startsWith("runtime-warm-pool-")) {
                            spawnOnPlatformDaemon.set(false);
                        }
                        return new ProcessBuilder("/bin/sh", "-c", "exec sleep 60", "--")
                                .redirectError(ProcessBuilder.Redirect.DISCARD);
                    },
                    2, Duration.ofMinutes(5), Duration.ofSeconds(30));
            List<ProcessHandle> silentHandles;
            try {
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                while (ProcessHandle.current().children().count() < 2 && System.nanoTime() < deadline) {
                    Thread.sleep(20);
                }
                Thread.sleep(200);
                silentHandles = ProcessHandle.current().children().toList();
                if (silentHandles.size() < 2) {
                    throw new IllegalStateException("Expected 2 live silent children, got " + silentHandles.size());
                }
                CountDownLatch virtualRan = new CountDownLatch(1);
                long start = System.nanoTime();
                Thread unrelatedVirtual = Thread.ofVirtual().name("coordination-probe").start(virtualRan::countDown);
                boolean completed = virtualRan.await(2, TimeUnit.SECONDS);
                long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
                unrelatedVirtual.join(500);
                if (!completed) {
                    throw new IllegalStateException(
                            "Virtual thread scheduler starved under 2 silent standby pipe reads");
                }
                if (!spawnOnPlatformDaemon.get()) {
                    throw new IllegalStateException("Expected standby spawns to run on daemon platform threads");
                }
                pool.close();
                for (ProcessHandle handle : silentHandles) {
                    if (handle.isAlive()) {
                        throw new IllegalStateException(
                                "Silent standby child still alive after pool.close(): pid=" + handle.pid());
                    }
                }
                long remaining = ProcessHandle.current().children().count();
                if (remaining != 0L) {
                    throw new IllegalStateException(
                            "Expected zero remaining children after pool.close(), got " + remaining);
                }
                System.out.println("CARRIER_ISOLATION_OK silentChildren=" + silentHandles.size()
                        + " virtualLatencyMs=" + elapsedMs);
            } finally {
                pool.close();
            }
        }
    }

    private static final class CapturingAppender extends AppenderBase<ILoggingEvent> {
        private final List<ILoggingEvent> events = new CopyOnWriteArrayList<>();

        @Override
        protected void append(ILoggingEvent eventObject) {
            events.add(eventObject);
        }

        long warnCount() {
            return events.stream()
                    .filter(event -> event.getLevel() == Level.WARN)
                    .count();
        }

        boolean hasWarnContaining(String text) {
            return events.stream()
                    .filter(event -> event.getLevel() == Level.WARN)
                    .anyMatch(event -> event.getFormattedMessage().contains(text));
        }
    }

    @Test
    void rejectsHungStandbyWorkerOnTimeoutWithoutEnteringPool() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path hungScript = temporary.resolve("hung-standby.mjs");
        Files.writeString(hungScript, """
                import process from 'node:process';
                import { setTimeout } from 'node:timers';
                setTimeout(() => {}, 60_000);
                """);
        Set<Long> before = childPids();
        try (LocalWarmWorkerPool pool = new LocalWarmWorkerPool(
                () -> new ProcessBuilder("node", hungScript.toString())
                        .directory(temporary.toFile())
                        .redirectError(ProcessBuilder.Redirect.DISCARD),
                1, Duration.ofMinutes(5), Duration.ofMillis(300))) {
            // Wait long enough for the 300ms standby timeout to kill the hung worker.
            await().atMost(5, TimeUnit.SECONDS).pollDelay(Duration.ofMillis(400)).until(() ->
                    ProcessHandle.current().children()
                            .noneMatch(child -> !before.contains(child.pid())));
            assertEquals(0, pool.readyCount());
            assertNull(pool.acquire());
        }
        assertNoNewChildren(before);
    }

    @Test
    void provisionerUsesWarmWorkerWhenAvailableAndFallsBackToColdStartWhenEmpty() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = writeStandbyFakeWorker(temporary.resolve("standby-provisioner.mjs"));
        RuntimeScope scope = new RuntimeScope("tenant-warm", "workspace-warm", "1",
                temporary.toString(), DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, RuntimeProviderKinds.LOCAL_PROCESS);
        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()),
                temporary,
                new HttpRuntimeTransport()).withWarmPoolSize(1)) {
            await().atMost(15, TimeUnit.SECONDS).until(() -> provisioner.warmPoolReadyCount() == 1);
            Set<Long> standbyPids = ProcessHandle.current().children()
                    .filter(child -> !before.contains(child.pid()))
                    .map(ProcessHandle::pid)
                    .collect(Collectors.toSet());
            assertEquals(1, standbyPids.size());
            long standbyPid = standbyPids.iterator().next();

            // 1st provision must borrow the exact pre-warmed standby PID.
            RuntimeLease warmLease = provisioner.provision(request, RuntimeProvisionSeed.create("b1", 1))
                    .toCompletableFuture().get(30, TimeUnit.SECONDS);
            assertNotNull(warmLease);
            assertTrue(provisioner.isUsable(warmLease));
            assertTrue(ProcessHandle.of(standbyPid).map(ProcessHandle::isAlive).orElse(false),
                    "pre-warmed standby process must stay alive under the borrowed lease");

            // Releasing warmLease must terminate that exact standbyPid (proving it was borrowed, not cold-started).
            provisioner.release(request, warmLease).toCompletableFuture().get(10, TimeUnit.SECONDS);
            await().atMost(10, TimeUnit.SECONDS).until(() ->
                    ProcessHandle.of(standbyPid).map(handle -> !handle.isAlive()).orElse(true));

            // Calling withWarmPoolSize(0) tears down the active warm pool cleanly.
            provisioner.withWarmPoolSize(0);
            assertEquals(0, provisioner.warmPoolReadyCount());
            assertNoNewChildren(before);
        }
        assertNoNewChildren(before);

        // Deterministically prove empty-pool fallback: a non-standby worker never fills the pool
        // (standby remains empty), yet provision() immediately falls back to cold start and succeeds.
        Path coldOnlyScript = Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(coldOnlyScript));
        try (LocalProcessRuntimeProvisioner fallbackProvisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", coldOnlyScript.toString()),
                temporary,
                new HttpRuntimeTransport()).withWarmPoolSize(1)) {
            assertEquals(0, fallbackProvisioner.warmPoolReadyCount());
            RuntimeLease fallbackLease = fallbackProvisioner
                    .provision(request, RuntimeProvisionSeed.create("b-fallback", 1))
                    .toCompletableFuture().get(30, TimeUnit.SECONDS);
            assertNotNull(fallbackLease);
            assertTrue(fallbackProvisioner.isUsable(fallbackLease));
            fallbackProvisioner.release(request, fallbackLease).toCompletableFuture().get(10, TimeUnit.SECONDS);
        }
        assertNoNewChildren(before);
    }

    @DisabledOnOs(OS.WINDOWS)
    @Test
    void durableProvisionerExplicitlyBypassesWarmPool() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Path stateDir = temporary.resolve("durable-state");
        Files.createDirectories(stateDir);
        Files.setPosixFilePermissions(stateDir, PosixFilePermissions.fromString("rwx------"));
        LocalRuntimeStore store = new LocalRuntimeStore(stateDir.toRealPath(),
                DurableLocalProcessRuntimeProvisionerTest.HOST);
        RuntimeScope scope = new RuntimeScope("tenant-d", "workspace-d", "1",
                temporary.toString(), DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, RuntimeProviderKinds.LOCAL_PROCESS);
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("durable-b1", 1);
        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner durable = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()),
                stateDir,
                new HttpRuntimeTransport(),
                null,
                store).withWarmPoolSize(2)) {
            // Durable mode must never spin up idle standby processes.
            assertEquals(0, durable.warmPoolReadyCount());
            assertEquals(before, childPids());

            durable.ensureResource(request, seed, null).toCompletableFuture().get(15, TimeUnit.SECONDS);
            RuntimeLease lease = durable.provision(request, seed).toCompletableFuture().get(30, TimeUnit.SECONDS);
            assertNotNull(lease);
            durable.release(request, lease).toCompletableFuture().get(10, TimeUnit.SECONDS);
        } finally {
            ProcessHandle.current().children()
                    .filter(child -> !before.contains(child.pid()))
                    .forEach(ProcessHandle::destroyForcibly);
            assertNoNewChildren(before);
        }
    }

    @Test
    void factoryWiresWarmPoolOnlyForNonDurableLocalProcess() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path bundle = locateBundledCli();
        assumeTrue(bundle != null, "dist/cli.js not built; skipping factory warm-pool wiring test");
        String nodePath = resolveNodeExecutable();

        Path ephemeralState = temporary.resolve("factory-ephemeral");
        var ephemeralSettings = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
        ephemeralSettings.getRuntimeBroker().setDurableLocalProcess(false);
        ephemeralSettings.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        ephemeralSettings.getRuntimeBroker().setLocalWarmPoolSize(1);
        ephemeralSettings.getRuntimeBroker().setStateDirectory(ephemeralState.toString());
        ephemeralSettings.getRuntimeBroker().setNodeExecutable(nodePath);
        ephemeralSettings.getRuntimeBroker().setWorkerEntry(bundle.toString());

        Set<Long> before = childPids();
        try (var provider = (LocalProcessRuntimeProvisioner) new LocalRuntimeProviderFactory().create(
                ephemeralSettings, new HttpRuntimeTransport(),
                com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies.NONE)) {
            await().atMost(20, TimeUnit.SECONDS).until(() -> provider.warmPoolReadyCount() == 1);
        }
        assertNoNewChildren(before);
    }

    private static String resolveNodeExecutable() throws Exception {
        Process process = new ProcessBuilder("node", "-p", "process.execPath")
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start();
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim();
        assertTrue(process.waitFor(5, TimeUnit.SECONDS) && process.exitValue() == 0 && !output.isEmpty());
        return output;
    }

    @Test
    void realBundledWorkerWarmPoolSignificantlyBeatsColdStart() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path bundle = locateBundledCli();
        assumeTrue(bundle != null, "dist/cli.js not built; skipping real-worker latency comparison");

        Path workspace = Files.createDirectories(temporary.resolve("real-ws"));
        RuntimeScope scope = new RuntimeScope("tenant-bench", "workspace-bench", "1",
                workspace.toString(), DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, RuntimeProviderKinds.LOCAL_PROCESS);
        List<String> command = List.of("node", bundle.toString(), "managed-runtime-worker");
        int trials = 3;
        long[] coldMs = new long[trials];
        long[] warmMs = new long[trials];
        Set<Long> before = childPids();

        try (LocalProcessRuntimeProvisioner coldProvisioner = new LocalProcessRuntimeProvisioner(
                command, temporary, new HttpRuntimeTransport())) {
            for (int i = 0; i < trials; i++) {
                RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("cold-" + i, i + 1);
                long startNanos = System.nanoTime();
                RuntimeLease lease = coldProvisioner.provision(request, seed)
                        .toCompletableFuture().get(30, TimeUnit.SECONDS);
                coldMs[i] = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
                assertTrue(coldProvisioner.isUsable(lease));
                coldProvisioner.release(request, lease).toCompletableFuture().get(10, TimeUnit.SECONDS);
            }
        }
        assertNoNewChildren(before);

        try (LocalProcessRuntimeProvisioner warmProvisioner = new LocalProcessRuntimeProvisioner(
                command, temporary, new HttpRuntimeTransport()).withWarmPoolSize(trials)) {
            await().atMost(30, TimeUnit.SECONDS).until(() -> warmProvisioner.warmPoolReadyCount() == trials);
            for (int i = 0; i < trials; i++) {
                RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("warm-" + i, i + 1);
                long startNanos = System.nanoTime();
                RuntimeLease lease = warmProvisioner.provision(request, seed)
                        .toCompletableFuture().get(30, TimeUnit.SECONDS);
                warmMs[i] = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
                assertTrue(warmProvisioner.isUsable(lease));
                warmProvisioner.release(request, lease).toCompletableFuture().get(10, TimeUnit.SECONDS);
            }
        }
        assertNoNewChildren(before);

        long coldMedian = median(coldMs);
        long warmMedian = median(warmMs);
        System.out.printf("LocalWarmWorkerPool real-worker latency: coldMs=%s (median=%dms), warmMs=%s (median=%dms)%n",
                Arrays.toString(coldMs), coldMedian, Arrays.toString(warmMs), warmMedian);
        assertTrue(warmMedian < coldMedian,
                "Expected warm pool median (" + warmMedian + "ms) to beat cold start median (" + coldMedian + "ms)");
    }

    private static Path locateBundledCli() {
        for (Path candidate : List.of(
                Path.of("../../../dist/cli.js"),
                Path.of("../../dist/cli.js"),
                Path.of("dist/cli.js"))) {
            Path normalized = candidate.toAbsolutePath().normalize();
            if (Files.isRegularFile(normalized)) {
                return normalized;
            }
        }
        return null;
    }

    private static long median(long[] samples) {
        long[] copy = samples.clone();
        Arrays.sort(copy);
        return copy[copy.length / 2];
    }

    private static Path writeStandbyFakeWorker(Path target) throws IOException {
        Files.writeString(target, """
                import { Buffer } from 'node:buffer';
                import { createServer } from 'node:http';
                import process from 'node:process';

                const standby = process.argv.slice(2).includes('--standby');
                if (standby) {
                  process.stdout.write('{"type":"standby","version":1}\\n');
                }
                let server;
                const stop = () => {
                  if (server) {
                    server.close(() => process.exit(0));
                  } else {
                    process.exit(0);
                  }
                };
                process.once('SIGTERM', stop);
                process.once('SIGINT', stop);

                const input = await new Promise((resolve, reject) => {
                  const chunks = [];
                  process.stdin.on('data', (chunk) => chunks.push(chunk));
                  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                  process.stdin.on('error', reject);
                });
                if (standby && input.length === 0) {
                  process.exit(0);
                }
                let boot;
                try {
                  boot = JSON.parse(input);
                } catch {
                  process.exit(1);
                }
                server = createServer((request, response) => {
                  const chunks = [];
                  request.on('data', (chunk) => chunks.push(chunk));
                  request.on('end', () => {
                    if (request.method === 'POST' && request.url.split('?')[0] === '/internal/managed-runtime/v2/attest') {
                      response.writeHead(200, {
                        'cache-control': 'no-store',
                        'content-type': 'application/json',
                      });
                      response.end(JSON.stringify({
                        protocolVersion: 2,
                        runtimeInstanceId: boot.runtimeInstanceId,
                        runtimeIncarnation: boot.runtimeIncarnation,
                        leaseId: boot.leaseId,
                        epoch: boot.epoch,
                        provisionRequestId: boot.provisionRequestId,
                        tenantId: boot.tenantId,
                        workspaceId: boot.workspaceId,
                        workspaceGeneration: boot.workspaceGeneration,
                        workspaceCwd: boot.workspaceCwd,
                        capabilityDigest: boot.capabilityDigest,
                        isolationClass: boot.isolationClass,
                      }));
                      return;
                    }
                    response.writeHead(404, { 'content-type': 'application/json' });
                    response.end('{}');
                  });
                });
                server.listen(0, '127.0.0.1', () => {
                  const address = server.address();
                  process.stdout.write(JSON.stringify({
                    type: 'ready',
                    version: 1,
                    runtimeInstanceId: boot.runtimeInstanceId,
                    runtimeIncarnation: boot.runtimeIncarnation,
                    leaseId: boot.leaseId,
                    epoch: boot.epoch,
                    url: `http://127.0.0.1:${address.port}`,
                  }) + '\\n');
                });
                """);
        return target;
    }

    private static String jsonString(String value) {
        return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    private static Set<Long> childPids() {
        return ProcessHandle.current().children()
                .map(ProcessHandle::pid)
                .collect(Collectors.toSet());
    }

    private static void assertNoNewChildren(Set<Long> before) {
        await().atMost(10, TimeUnit.SECONDS).until(() ->
                ProcessHandle.current().children()
                        .noneMatch(child -> !before.contains(child.pid())));
    }
}
