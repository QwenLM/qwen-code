package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class LocalProcessExecutorTest {
    @TempDir
    Path directory;

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void rejectedOperationsFailAsynchronouslyAndAdmissionRecovers() throws Exception {
        var store = new LocalRuntimeStore(directory.toRealPath(), DurableLocalProcessRuntimeProvisionerTest.HOST);
        var request = request();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var binding = new RuntimeBindingRecord("binding", request, seed, 1, RuntimeBindingRecord.State.DRAINING,
                null, null, 0, true, null, null, 0, 0, null, Instant.now(), Instant.now());
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory,
                new HttpRuntimeTransport(), null, store)) {
            try (var blocked = new Saturation(pool(provider, "executor"), 16)) {
                assertProvisionOperationsRejected(provider, request, seed);
            }
            var handle = provider.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("local-process", handle.getKind());
            try (var blocked = new Saturation(pool(provider, "probes"), 64)) {
                assertProbeOperationsRejected(provider, request, seed, lease, binding);
            }
            assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                    provider.reconcile(request, seed, null, lease).toCompletableFuture()
                            .get(5, TimeUnit.SECONDS).getOutcome());
            provider.close();
            assertProvisionOperationsRejected(provider, request, seed);
            assertProbeOperationsRejected(provider, request, seed, lease, binding);
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void queuesDurableResourcePreparationBehindOneBusyWave() throws Exception {
        var store = new LocalRuntimeStore(directory.toRealPath(), DurableLocalProcessRuntimeProvisionerTest.HOST);
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory,
                new HttpRuntimeTransport(), null, store)) {
            var handles = new ArrayList<CompletableFuture<RuntimeResourceHandle>>();
            try (var blocked = new Saturation(pool(provider, "executor"), 16, false)) {
                for (int index = 16; index < 28; index++) {
                    var seed = RuntimeProvisionSeed.create("binding-" + index, 1);
                    handles.add(provider.ensureResource(request(), seed, null).toCompletableFuture());
                }
                assertEquals(12, pool(provider, "executor").getQueue().size());
            }
            for (var handle : handles) {
                assertEquals("local-process", handle.get(5, TimeUnit.SECONDS).getKind());
            }
        }
    }

    @Test
    void slowRefusalHandlerDoesNotDelayOtherQueuedTimeouts() throws Exception {
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory,
                new HttpRuntimeTransport());
                var blocked = new Saturation(pool(provider, "executor"), 16, false)) {
            var first = provider.provision(request());
            var second = provider.provision(request());
            var release = new CountDownLatch(1);
            var entered = new CountDownLatch(1);
            try {
                first.whenComplete((lease, error) -> {
                    entered.countDown();
                    try {
                        release.await(15, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                });
                assertTrue(entered.await(10, TimeUnit.SECONDS));
                assertCapacityFailure(second);
            } finally {
                release.countDown();
            }
        }
    }

    private static void assertProvisionOperationsRejected(LocalProcessRuntimeProvisioner provider,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        for (var stage : List.of(provider.provision(request), provider.provision(request, seed),
                provider.ensureResource(request, seed, null))) {
            assertCapacityFailure(stage);
        }
    }

    private static void assertProbeOperationsRejected(LocalProcessRuntimeProvisioner provider,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, RuntimeLease lease,
            RuntimeBindingRecord binding) {
        for (var stage : List.of(provider.reconcile(request, seed, null, lease),
                provider.confirm(request, lease), provider.stopDrained(binding))) {
            assertCapacityFailure(stage);
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void slowProvisionSaturationDoesNotStarveConfirmOrReconcile() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        var request = request();
        var seed = RuntimeProvisionSeed.create("binding-probe-iso", 1);
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("node", workerScript().toString()), directory, new HttpRuntimeTransport())) {
            RuntimeResourceHandle handle = provider.ensureResource(request, seed, null)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            RuntimeLease lease = provider.provision(request, seed)
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            try (var blockedProvisions = new Saturation(pool(provider, "executor"), 16)) {
                assertCapacityFailure(provider.provision(request));
                String probeThread = pool(provider, "probes")
                        .submit(() -> Thread.currentThread().getName())
                        .get(5, TimeUnit.SECONDS);
                assertTrue(probeThread.startsWith("runtime-probe-"),
                        "unexpected probe thread name: " + probeThread);
                provider.confirm(request, lease).toCompletableFuture().get(5, TimeUnit.SECONDS);
                RuntimeObservation observed = provider.reconcile(request, seed, handle, lease)
                        .toCompletableFuture().get(5, TimeUnit.SECONDS);
                assertEquals(RuntimeObservation.Outcome.READY, observed.getOutcome());
                assertEquals(lease.getRuntimeInstanceId(), observed.getRuntimeInstanceId());
            } finally {
                provider.release(request, lease).toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    void readerRejectionSpawnsNothingAndDedicatedPoolScalesPastSixtyFour() throws Exception {
        Path marker = directory.resolve("spawned");
        Path script = directory.resolve("worker.mjs");
        Files.writeString(script, "import {writeFileSync} from 'node:fs';writeFileSync("
                + JSON.toJSONString(marker.toString()) + ", String(process.pid));await import("
                + JSON.toJSONString(workerScript().toUri().toString()) + ");");
        var request = request();
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), directory,
                new HttpRuntimeTransport())) {
            try (var saturated = new Saturation(pool(provider, "readers"), 256)) {
                assertCapacityFailure(provider.provision(request));
                assertFalse(Files.exists(marker));
            }

            int concurrentReaders = 80;
            ExecutorService readers = executorService(provider, "readers");
            CountDownLatch allEntered = new CountDownLatch(concurrentReaders);
            CountDownLatch release = new CountDownLatch(1);
            AtomicInteger namedPlatform = new AtomicInteger();
            List<Future<?>> tasks = new ArrayList<>(concurrentReaders);
            try {
                for (int index = 0; index < concurrentReaders; index++) {
                    tasks.add(readers.submit(() -> {
                        Thread current = Thread.currentThread();
                        if (!current.isVirtual() && current.getName().startsWith("runtime-ready-")) {
                            namedPlatform.incrementAndGet();
                        }
                        allEntered.countDown();
                        try {
                            release.await(10, TimeUnit.SECONDS);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                    }));
                }
                assertTrue(allEntered.await(5, TimeUnit.SECONDS),
                        "dedicated reader pool must admit >64 concurrent readers without blocking");
                assertEquals(concurrentReaders, namedPlatform.get());
            } finally {
                release.countDown();
                for (Future<?> task : tasks) {
                    task.get(5, TimeUnit.SECONDS);
                }
            }

            var lease = provider.provision(request).toCompletableFuture().get(10, TimeUnit.SECONDS);
            long pid = Long.parseLong(Files.readString(marker));
            try {
                assertTrue(provider.isUsable(lease));
            } finally {
                provider.release(request, lease).toCompletableFuture().get(5, TimeUnit.SECONDS);
                provider.close();
                for (String name : List.of("executor", "probes", "readers", "stops")) {
                    assertTrue(executorService(provider, name).awaitTermination(5, TimeUnit.SECONDS));
                }
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
            }
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void silentPipeReadersDoNotStarveCoordinationSchedulerUnderConstrainedCarriers() throws Exception {
        String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        Path outputFile = directory.resolve("silent-pipe-probe.log");
        Process process = new ProcessBuilder(
                javaBin,
                "-Djdk.virtualThreadScheduler.parallelism=2",
                "-Djdk.virtualThreadScheduler.maxPoolSize=4",
                "-cp", System.getProperty("java.class.path"),
                SilentPipeCarrierProbe.class.getName(),
                directory.toAbsolutePath().toString())
                .redirectErrorStream(true)
                .redirectOutput(outputFile.toFile())
                .start();
        boolean finished;
        try {
            finished = process.waitFor(20, TimeUnit.SECONDS);
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
                process.waitFor(5, TimeUnit.SECONDS);
            }
        }
        String output = Files.exists(outputFile)
                ? Files.readString(outputFile, StandardCharsets.UTF_8) : "";
        assertTrue(finished, "probe JVM timed out:\n" + output);
        assertEquals(0, process.exitValue(), "silent pipe readers starved coordination scheduler:\n" + output);
        assertTrue(output.contains("SILENT_PIPE_CARRIER_OK"), "unexpected probe output:\n" + output);
    }

    public static final class SilentPipeCarrierProbe {
        public static void main(String[] args) throws Exception {
            Path workDir = Path.of(args[0]);
            Method newScheduler = Class.forName("com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport")
                    .getDeclaredMethod("newScheduler");
            newScheduler.setAccessible(true);
            ScheduledExecutorService scheduler = (ScheduledExecutorService) newScheduler.invoke(null);
            List<Process> children = new ArrayList<>();
            try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                    List.of("/bin/sh", "-c", "echo ready; exec /bin/sleep 30"),
                    workDir, new HttpRuntimeTransport())) {
                Field readersField = LocalProcessRuntimeProvisioner.class.getDeclaredField("readers");
                readersField.setAccessible(true);
                ExecutorService readers = (ExecutorService) readersField.get(provisioner);
                Method readOutput = LocalProcessRuntimeProvisioner.class.getDeclaredMethod(
                        "readOutput", CompletableFuture.class, CompletableFuture.class);
                readOutput.setAccessible(true);

                try {
                    // Spawn 4 silent pipe children matching maxPoolSize=4 so virtual-thread pipe reads
                    // would exhaust every carrier and starve zero-delay coordination callbacks.
                    for (int i = 0; i < 4; i++) {
                        Process child = new ProcessBuilder("/bin/sh", "-c", "echo ready; exec /bin/sleep 30").start();
                        children.add(child);
                        CompletableFuture<Process> pFuture = CompletableFuture.completedFuture(child);
                        CompletableFuture<String> lineFuture = new CompletableFuture<>();
                        readers.execute(() -> {
                            try {
                                readOutput.invoke(null, pFuture, lineFuture);
                            } catch (Exception error) {
                                lineFuture.completeExceptionally(error);
                            }
                        });
                        if (!"ready".equals(lineFuture.get(5, TimeUnit.SECONDS))) {
                            throw new AssertionError("expected ready handshake");
                        }
                    }
                    Thread.sleep(100);

                    long startNanos = System.nanoTime();
                    CountDownLatch coordDone = new CountDownLatch(1);
                    scheduler.schedule(coordDone::countDown, 0, TimeUnit.MILLISECONDS);
                    if (!coordDone.await(500, TimeUnit.MILLISECONDS)) {
                        throw new AssertionError("coordination callback starved behind silent pipe readers");
                    }
                    long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
                    System.out.println("SILENT_PIPE_CARRIER_OK elapsedMs=" + elapsedMs);
                } finally {
                    for (Process child : children) {
                        child.destroyForcibly();
                        child.waitFor(2, TimeUnit.SECONDS);
                    }
                }
                provisioner.close();
                if (!readers.awaitTermination(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("readers pool did not terminate");
                }
            } finally {
                scheduler.shutdownNow();
                if (!scheduler.awaitTermination(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("coordination scheduler failed to terminate");
                }
            }
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledOnOs(OS.WINDOWS)
    void stdoutAndReleaseRemainLiveWhenOperationsAreSaturated(boolean saturateStops) throws Exception {
        Path trigger = directory.resolve("flood");
        Path drained = directory.resolve("drained");
        Path pidMarker = directory.resolve("pid");
        Path script = directory.resolve("worker.mjs");
        Files.writeString(script, "import {writeFileSync as wf} from 'node:fs';wf("
                + JSON.toJSONString(pidMarker.toString()) + ", String(process.pid));\n"
                + Files.readString(workerScript()) + "\n"
                + "const {existsSync, writeFileSync} = await import('node:fs');\n"
                + "while (!existsSync(" + JSON.toJSONString(trigger.toString())
                + ")) await new Promise(r => setTimeout(r, 10));\n"
                + "await new Promise((resolve, reject) => process.stdout.write('x'.repeat(4 * 1024 * 1024),"
                + " error => error ? reject(error) : resolve()));\n"
                + "writeFileSync(" + JSON.toJSONString(drained.toString()) + ", 'done');\n");
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), "--ignore-term"), directory, new HttpRuntimeTransport())) {
            var lease = provider.provision(request()).toCompletableFuture().get(10, TimeUnit.SECONDS);
            long pid = Long.parseLong(Files.readString(pidMarker));
            try (var operations = new Saturation(pool(provider, "executor"), 16);
                    var stops = saturateStops ? new Saturation(pool(provider, "stops"), 4) : null) {
                Files.writeString(trigger, "go");
                await().atMost(5, TimeUnit.SECONDS).until(() -> Files.exists(drained));
                assertTrue(provider.isUsable(lease));
                provider.release(request(), lease).toCompletableFuture().get(1, TimeUnit.SECONDS);
                await().atMost(saturateStops ? 3 : 8, TimeUnit.SECONDS)
                        .until(() -> ProcessHandle.of(pid).map(handle -> !handle.isAlive()).orElse(true));
                await().atMost(saturateStops ? 3 : 8, TimeUnit.SECONDS)
                        .until(() -> pool(provider, "readers").getActiveCount() == 0);
                assertFalse(provider.isUsable(lease));
            } finally {
                provider.close();
                for (String name : List.of("executor", "probes", "readers", "stops")) {
                    assertTrue(executorService(provider, name).awaitTermination(5, TimeUnit.SECONDS));
                }
            }
        }
    }

    @Test
    void closeSettlesAnInFlightHandshakeAndTerminatesItsReader() throws Exception {
        Path marker = directory.resolve("pid");
        Path script = directory.resolve("waiting.mjs");
        Files.writeString(script, "import {writeFileSync} from 'node:fs';writeFileSync("
                + JSON.toJSONString(marker.toString()) + ", String(process.pid));"
                + "process.stdin.resume();setInterval(() => {}, 1000);");
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), directory,
                new HttpRuntimeTransport())) {
            var pending = provider.provision(request()).toCompletableFuture();
            await().atMost(5, TimeUnit.SECONDS).until(() -> Files.exists(marker));
            long pid = Long.parseLong(Files.readString(marker));
            provider.close();
            assertThrows(ExecutionException.class, () -> pending.get(5, TimeUnit.SECONDS));
            for (String name : List.of("executor", "probes", "readers", "stops")) {
                assertTrue(executorService(provider, name).awaitTermination(5, TimeUnit.SECONDS));
            }
            assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
        }
    }

    private RuntimeProvisionRequest request() {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toAbsolutePath().toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        return new RuntimeProvisionRequest(scope, "harness", "local-process", "storage:a");
    }

    private static Path workerScript() {
        return Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath();
    }

    static ThreadPoolExecutor pool(LocalProcessRuntimeProvisioner provider, String name) throws Exception {
        return (ThreadPoolExecutor) executorService(provider, name);
    }

    static ExecutorService executorService(LocalProcessRuntimeProvisioner provider, String name) throws Exception {
        var field = LocalProcessRuntimeProvisioner.class.getDeclaredField(name);
        field.setAccessible(true);
        return (ExecutorService) field.get(provider);
    }

    private static void assertCapacityFailure(CompletionStage<?> stage) {
        var error = assertThrows(ExecutionException.class, () -> stage.toCompletableFuture().get(1, TimeUnit.SECONDS));
        var failure = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
        assertEquals(503, failure.getStatusCode());
        assertEquals("runtime_local_capacity", failure.getCode());
        assertTrue(failure.isRetryable());
        assertTrue(failure.getMessage().contains("capacity or closed"));
    }

    static final class Saturation implements AutoCloseable {
        private final ThreadPoolExecutor executor;
        private final CountDownLatch release = new CountDownLatch(1);
        private final CountDownLatch finished;

        Saturation(ThreadPoolExecutor executor, int maximum) throws Exception {
            this(executor, maximum, true);
        }

        Saturation(ThreadPoolExecutor executor, int maximum, boolean fillQueue) throws Exception {
            this.executor = executor;
            this.finished = new CountDownLatch(maximum);
            assertEquals(maximum, executor.getMaximumPoolSize());
            CountDownLatch entered = new CountDownLatch(maximum);
            for (int index = 0; index < maximum; index++) {
                executor.execute(() -> {
                    entered.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    } finally {
                        finished.countDown();
                    }
                });
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS));
            int waiting = executor.getQueue().remainingCapacity();
            assertEquals(maximum == 16 ? 16 : 0, waiting);
            for (int index = 0; fillQueue && index < waiting; index++) {
                executor.execute(() -> { });
            }
        }

        @Override
        public void close() throws Exception {
            release.countDown();
            assertTrue(finished.await(5, TimeUnit.SECONDS));
            await().atMost(5, TimeUnit.SECONDS).until(() -> executor.getActiveCount() == 0);
        }
    }
}
