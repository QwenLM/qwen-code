/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import java.io.File;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.nio.file.CopyOption;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mockStatic;

@DisabledOnOs(OS.WINDOWS)
class LocalPhysicalWorkerPoolGuardTest {
    private static final HttpRuntimeTransport TRANSPORT = new HttpRuntimeTransport();

    @TempDir
    Path temporary;

    private final List<ProcessHandle> spawnedWorkers = new ArrayList<>();

    @AfterEach
    void cleanupWorkers() throws Exception {
        for (ProcessHandle worker : spawnedWorkers) {
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
        }
        spawnedWorkers.clear();
    }

    @Test
    void factoryAppliesZeroIdleLimitOnNormalDrain() throws Exception {
        Path root = temporary.toRealPath();
        Path script = fakeWorker();
        assumeTrue(Files.isRegularFile(script));
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        broker.setNodeExecutable(nodeExecutable());
        broker.setWorkerEntry(script.toString());
        broker.setStateDirectory(root.resolve("state").toString());
        broker.setPhysicalWorkerPoolEnabled(true);
        broker.setProviderOptions(Map.of("physical-worker-pool-max-idle", "0"));
        Set<Long> before = childPids();
        try (var raw = new LocalRuntimeProviderFactory().create(
                settings, TRANSPORT, RuntimeProviderDependencies.NONE)) {
            var provider = (LocalProcessRuntimeProvisioner) raw;
            RuntimeProvisionRequest reqA = request("factory-a", root);
            RuntimeProvisionRequest reqB = request("factory-b", root);
            RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("factory-binding-a", 1);
            RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("factory-binding-b", 1);
            var handleA = join(provider.ensureResource(reqA, seedA, null));
            var leaseA = join(provider.provision(reqA, seedA));
            var handleB = join(provider.ensureResource(reqB, seedB, null));
            var leaseB = join(provider.provision(reqB, seedB));
            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint());
            Set<Long> active = childPids();
            active.removeAll(before);
            active.forEach(pid -> spawnedWorkers.add(ProcessHandle.of(pid).orElseThrow()));
            assertEquals(1, active.size());
            var worker = ProcessHandle.of(active.iterator().next()).orElseThrow();
            var drainA = draining(reqA, seedA, handleA, leaseA);
            assertTrue(join(provider.stopDrained(drainA)).matches(drainA));
            assertTrue(worker.isAlive());
            var drainB = draining(reqB, seedB, handleB, leaseB);
            assertTrue(join(provider.stopDrained(drainB)).matches(drainB));
            await().atMost(Duration.ofSeconds(10)).until(() -> childPids().equals(before));
        }
    }

    @Test
    void cappedPoolRejectsStaleZeroUnregisterReplyAfterNewRegistration() throws Exception {
        Path root = temporary.toRealPath();
        Path script = fakeWorker();
        assumeTrue(Files.isRegularFile(script));
        Path held = root.resolve("unregister-held");
        Path release = root.resolve("unregister-release");
        AtomicInteger spawns = new AtomicInteger();
        var readers = Executors.newSingleThreadExecutor();
        var pool = new LocalPhysicalWorkerPool(() -> {
            spawns.incrementAndGet();
            return new ProcessBuilder("node", script.toString(),
                    "--unregister-hold-marker=" + held, "--unregister-release-marker=" + release);
        }, root, true, readers, List.of(), 0);
        try {
            RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("capped-stale-a", 1);
            RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("capped-stale-b", 1);
            RuntimeProvisionSeed seedC = RuntimeProvisionSeed.create("capped-stale-c", 1);
            var workerA = pool.registerContext(boot(seedA, root), seedA, ignored -> {});
            spawnedWorkers.add(workerA.process().toHandle());
            CompletableFuture<Void> unregisterA = CompletableFuture.runAsync(
                    () -> pool.unregisterContext(workerA.url(), seedA, null));
            await().atMost(Duration.ofSeconds(10)).until(() -> Files.exists(held));
            var workerB = pool.registerContext(boot(seedB, root), seedB, ignored -> {});
            assertEquals(workerA.pid(), workerB.pid());
            assertEquals(1, spawns.get());
            Files.writeString(release, "1");
            join(unregisterA);
            pool.finishRetirement(seedA, registration(workerA));
            pool.finishRetirement(seedB, registration(workerB));
            var workerC = pool.registerContext(boot(seedC, root), seedC, ignored -> {});
            spawnedWorkers.add(workerC.process().toHandle());
            assertEquals(workerA.pid(), workerC.pid());
            assertEquals(1, spawns.get());
            pool.unregisterContext(workerC.url(), seedC, null);
            pool.finishRetirement(seedC, registration(workerC));

            // B is still live. A failed write for another seed cannot establish emptiness.
            var seedD = RuntimeProvisionSeed.create("capped-stale-d", 1);
            failPlacement(pool, seedD, root);
            pool.forgetUnstartedPlacement(seedD);
            var workerD = pool.registerContext(boot(seedD, root), seedD, ignored -> {});
            spawnedWorkers.add(workerD.process().toHandle());
            assertEquals(workerC.pid(), workerD.pid());
        } finally {
            readers.shutdownNow();
            for (Process process : pool.snapshotProcessesAndClose()) {
                spawnedWorkers.add(process.toHandle());
                process.destroyForcibly();
            }
        }
    }

    @ParameterizedTest
    @CsvSource({", false", "0, false", "0, true"})
    void closeProtectsInFlightPlacementWrites(Integer limit, boolean retry) throws Exception {
        Path root = temporary.toRealPath();
        var seed = RuntimeProvisionSeed.create("closing", 1);
        try (var readers = Executors.newSingleThreadExecutor()) {
            var pool = new LocalPhysicalWorkerPool(() -> new ProcessBuilder("node", fakeWorker().toString()),
                    root, true, readers, List.of(), limit);
            if (retry) {
                failPlacement(pool, seed, root);
            }
            var registered = pool.registerContext(boot(seed, root), seed, worker -> {
                spawnedWorkers.add(worker.process().toHandle());
                assertTrue(pool.snapshotProcessesAndClose().isEmpty());
            });
            assertEquals(retry ? 2 : 1, spawnedWorkers.size());
            assertEquals(spawnedWorkers.getFirst().pid(), registered.pid());
            assertTrue(registered.isAlive());
        }
    }

    @Test
    void retryAfterPlacementFailureRecordsAgainAfterSlotRefusal() throws Exception {
        Path root = temporary.toRealPath();
        var seed = RuntimeProvisionSeed.create("closing-identity", 1);
        try (var readers = Executors.newSingleThreadExecutor()) {
            var pool = new LocalPhysicalWorkerPool(() ->
                    new ProcessBuilder("node", fakeWorker().toString(), "--always-identity-closing"),
                    root, true, readers, List.of(), 0);
            failPlacement(pool, seed, root);
            AtomicInteger writes = new AtomicInteger();
            for (int attempt = 1; attempt <= 2; attempt++) {
                var refused = assertThrows(RuntimeBrokerException.class, () ->
                        pool.registerContext(boot(seed, root), seed, worker -> {
                            spawnedWorkers.add(worker.process().toHandle());
                            writes.incrementAndGet();
                        }));
                assertEquals("runtime_pool_slot_refused", refused.getCode());
                assertEquals(attempt, writes.get());
            }
        }
    }

    @Test
    void retryAfterVisibleRetirementClosesDetachedEmptyWorker() throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../../dist/cli.js")).toAbsolutePath();
        assumeTrue(Files.isRegularFile(cli));
        Path root = temporary.toRealPath();
        Path state = root.resolve("state");
        var store = new LocalRuntimeStore(state, DurableLocalProcessRuntimeProvisionerTest.HOST);
        var command = List.of("node", cli.toString(), "managed-runtime-worker");
        var req = request("retirement", root);
        var seed = RuntimeProvisionSeed.create("binding-retirement", 1);
        byte[] key = new byte[32];
        byte[] rotated = new byte[32];
        rotated[0] = 1;
        RuntimeBindingRecord drain;
        ProcessHandle worker;
        try (var first = new LocalProcessRuntimeProvisioner(command, state, TRANSPORT, null, store)
                .withPoolRecoveryKeys(List.of(key)).withPhysicalWorkerPool(true, 0)) {
            var handle = join(first.ensureResource(req, seed, null));
            var lease = join(first.provision(req, seed));
            drain = draining(req, seed, handle, lease);
            var pool = poolOf(first);
            // Simulate a visible rename followed by a failed directory sync, before finishRetirement.
            worker = store.locked(req, seed, handle, false, (resource, reg) -> {
                spawnedWorkers.add(reg.process());
                pool.unregisterContext(reg.endpoint(), seed, reg);
                resource.save(reg.withState(LocalRuntimeStore.State.RETIRED));
                return reg.process();
            });
        }
        assertTrue(worker.isAlive());
        try (var missingKey = new LocalProcessRuntimeProvisioner(command, state, TRANSPORT, null, store)
                .withPoolRecoveryKeys(List.of(rotated))) {
            assertTrue(join(missingKey.stopDrained(drain)).matches(drain));
            assertTrue(worker.isAlive());
        }
        try (var restarted = new LocalProcessRuntimeProvisioner(command, state, TRANSPORT, null, store)
                .withPoolRecoveryKeys(List.of(rotated, key))) {
            assertTrue(join(restarted.stopDrained(drain)).matches(drain));
            worker.onExit().get(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void placementWriteFailureRestoresIntentAndDrainReclaimsUnstartedWorker() throws Exception {
        Path root = temporary.toRealPath();
        Path script = fakeWorker();
        assumeTrue(Files.isRegularFile(script));
        Path state = root.resolve("state");
        var store = new LocalRuntimeStore(state, DurableLocalProcessRuntimeProvisionerTest.HOST);
        RuntimeProvisionRequest req = request("provisioner-write-failure", root);
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("provisioner-write-failure", 1);
        Set<Long> before = childPids();
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), state, TRANSPORT, null, store)
                .withPhysicalWorkerPool(true, 0)) {
            var handle = join(provider.ensureResource(req, seed, null));
            var start = LocalProcessRuntimeProvisioner.class.getDeclaredMethod(
                    "start", RuntimeProvisionRequest.class, RuntimeProvisionSeed.class);
            start.setAccessible(true);
            AtomicInteger moves = new AtomicInteger();
            InvocationTargetException thrown;
            try (var files = mockStatic(Files.class, CALLS_REAL_METHODS)) {
                files.when(() -> Files.move(any(Path.class), any(Path.class),
                                any(CopyOption.class), any(CopyOption.class)))
                        .thenAnswer(invocation -> {
                            if (moves.getAndIncrement() == 0) {
                                invocation.callRealMethod();
                                throw new IOException("directory sync failed");
                            }
                            return invocation.callRealMethod();
                        });
                thrown = assertThrows(InvocationTargetException.class, () -> start.invoke(provider, req, seed));
            }
            var pool = poolOf(provider);
            var cause = thrown.getCause();
            assertTrue(cause instanceof RuntimeBrokerException);
            assertTrue(pool.isPlacementWriteFailure((RuntimeBrokerException) cause));
            assertEquals(LocalRuntimeStore.State.INTENT,
                    store.locked(req, seed, handle, false, (resource, reg) -> reg.state()));
            await().atMost(Duration.ofSeconds(5)).until(() -> childPids().size() == before.size() + 1);
            Set<Long> active = childPids();
            active.removeAll(before);
            active.forEach(pid -> spawnedWorkers.add(ProcessHandle.of(pid).orElseThrow()));
            var drain = draining(req, seed, handle, null);
            assertTrue(join(provider.stopDrained(drain)).matches(drain));
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    store.locked(req, seed, handle, false, (resource, reg) -> reg.state()));
            await().atMost(Duration.ofSeconds(10)).until(() -> childPids().equals(before));
        }
    }

    private void failPlacement(LocalPhysicalWorkerPool pool, RuntimeProvisionSeed seed, Path root) {
        var failure = assertThrows(RuntimeBrokerException.class, () ->
                pool.registerContext(boot(seed, root), seed, worker -> {
                    spawnedWorkers.add(worker.process().toHandle());
                    throw new IOException("placement failed");
                }));
        assertTrue(pool.isPlacementWriteFailure(failure));
    }

    private static LocalPhysicalWorkerPool poolOf(LocalProcessRuntimeProvisioner provider)
            throws ReflectiveOperationException {
        var field = LocalProcessRuntimeProvisioner.class.getDeclaredField("physicalWorkerPool");
        field.setAccessible(true);
        return (LocalPhysicalWorkerPool) field.get(provider);
    }

    private Path fakeWorker() {
        return Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
    }

    private static String nodeExecutable() {
        return Arrays.stream(System.getenv().getOrDefault("PATH", "").split(File.pathSeparator))
                .map(directory -> Path.of(directory, "node"))
                .filter(Files::isExecutable)
                .findFirst().orElseThrow(() -> new IllegalStateException("node executable is required"))
                .toString();
    }

    private static RuntimeProvisionRequest request(String id, Path root) throws IOException {
        return new RuntimeProvisionRequest(
                new RuntimeScope("tenant-1", id, "1", Files.createDirectories(root.resolve(id)).toString(),
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"),
                "harness-" + id, RuntimeProviderKinds.LOCAL_PROCESS, "storage:" + id);
    }

    private static RuntimeBindingRecord draining(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lease) {
        return new RuntimeBindingRecord("binding-" + request.getScope().getWorkspaceId(),
                request, seed, 1, RuntimeBindingRecord.State.DRAINING, lease, handle, 1, true,
                null, null, 0, 0, null, Instant.now(), Instant.now());
    }

    private static Map<String, Object> boot(RuntimeProvisionSeed seed, Path root) {
        return Map.of(
                "token", seed.getToken(),
                "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                "runtimeIncarnation", seed.getGatewayIncarnation(),
                "leaseId", seed.getLeaseId(),
                "epoch", seed.getEpoch(),
                "workspaceId", seed.getProvisionRequestId(),
                "mountRoot", root.toString());
    }

    private static LocalRuntimeStore.Registration registration(LocalPhysicalWorkerPool.ActiveWorker worker) {
        return new LocalRuntimeStore.Registration(
                new RuntimeResourceHandle(RuntimeProviderKinds.LOCAL_PROCESS, 2, Map.of("provider", "local-process")),
                LocalRuntimeStore.State.RETIRED, worker.pid(), worker.started(), worker.url(), true);
    }

    private static Set<Long> childPids() {
        return ProcessHandle.current().children()
                .filter(ProcessHandle::isAlive)
                .map(ProcessHandle::pid)
                .collect(Collectors.toSet());
    }

    private static <T> T join(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(30, TimeUnit.SECONDS);
    }
}
