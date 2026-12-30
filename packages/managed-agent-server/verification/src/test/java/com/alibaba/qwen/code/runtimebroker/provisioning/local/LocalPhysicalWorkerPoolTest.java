package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.routing.RoutingRuntimeProvisioner;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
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

@DisabledOnOs(OS.WINDOWS)
class LocalPhysicalWorkerPoolTest {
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
    void ephemeralPoolSharesOneWorkerAcrossTwoWorkspacesAndReleasesEachIndependently() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state");
        Path wsA = Files.createDirectories(root.resolve("ws-a"));
        Path wsB = Files.createDirectories(root.resolve("ws-b"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));

        RuntimeProvisionRequest reqA = managedRequest("ws-a", wsA, "storage:a");
        RuntimeProvisionRequest reqB = managedRequest("ws-b", wsB, "storage:b");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-a", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-b", 1);

        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), stateDir, TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            RuntimeLease leaseB = join(provisioner.provision(reqB, seedB));

            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint());
            assertNotEquals(leaseA.getLeaseId(), leaseB.getLeaseId());
            assertNotEquals(leaseA.getToken(), leaseB.getToken());

            Set<Long> after = childPids();
            after.removeAll(before);
            assertEquals(1, after.size(), "Expected exactly one shared physical worker process");
            long sharedPid = after.iterator().next();

            join(provisioner.confirm(reqA, leaseA));
            join(provisioner.confirm(reqB, leaseB));
            assertTrue(provisioner.isUsable(leaseA));
            assertTrue(provisioner.isUsable(leaseB));

            // Releasing Workspace A unregisters only A; shared PID stays alive and B stays healthy.
            join(provisioner.release(reqA, leaseA));
            assertFalse(provisioner.isUsable(leaseA));
            assertTrue(provisioner.isUsable(leaseB));
            assertTrue(ProcessHandle.of(sharedPid).map(ProcessHandle::isAlive).orElse(false));
            join(provisioner.confirm(reqB, leaseB));

            // Direct attestation for unregistered slot A fails as unauthorized.
            ExecutionException unauthorized = assertThrows(ExecutionException.class,
                    () -> TRANSPORT.attest(leaseA, reqA, seedA).toCompletableFuture().get(10, TimeUnit.SECONDS));
            assertTrue(unauthorized.getCause() instanceof RuntimeBrokerException);
            assertEquals("managed_runtime_unauthorized", ((RuntimeBrokerException) unauthorized.getCause()).getCode());
        }

        // Closing the ephemeral provisioner terminates the shared physical worker cleanly.
        await().atMost(java.time.Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @ParameterizedTest
    @NullSource
    @ValueSource(ints = {0, 1})
    void durablePoolSharesOnePhysicalPidAndStopDrainedFencesOnlyClosedWorkspace(Integer limit) throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state");
        Path wsA = Files.createDirectories(root.resolve("ws-a"));
        Path wsB = Files.createDirectories(root.resolve("ws-b"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));

        LocalRuntimeStore store = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);
        RuntimeProvisionRequest reqA = managedRequest("ws-a", wsA, "storage:a");
        RuntimeProvisionRequest reqB = managedRequest("ws-b", wsB, "storage:b");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-a", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-b", 1);

        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), stateDir, TRANSPORT, null, store)
                .withPhysicalWorkerPool(true, limit)) {
            RuntimeResourceHandle handleA = join(provisioner.ensureResource(reqA, seedA, null));
            RuntimeResourceHandle handleB = join(provisioner.ensureResource(reqB, seedB, null));
            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            RuntimeLease leaseB = join(provisioner.provision(reqB, seedB));

            LocalRuntimeStore.Registration regA = store.locked(reqA, seedA, handleA, false, (r, reg) -> reg);
            LocalRuntimeStore.Registration regB = store.locked(reqB, seedB, handleB, false, (r, reg) -> reg);
            assertNotNull(regA.process());
            spawnedWorkers.add(regA.process());
            assertEquals(regA.pid(), regB.pid(), "Durable pooled bindings must share one physical worker PID");
            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint());

            RuntimeBindingRecord drainingA = new RuntimeBindingRecord("binding-a", reqA, seedA, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseA, handleA, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            RuntimeDrainReceipt receipt = join(provisioner.stopDrained(drainingA));
            assertTrue(receipt.matches(drainingA));

            // Idempotent retry of stopDrained also succeeds cleanly.
            RuntimeDrainReceipt retryReceipt = join(provisioner.stopDrained(drainingA));
            assertTrue(retryReceipt.matches(drainingA));

            LocalRuntimeStore.Registration retiredA = store.locked(reqA, seedA, handleA, false, (r, reg) -> reg);
            LocalRuntimeStore.Registration activeB = store.locked(reqB, seedB, handleB, false, (r, reg) -> reg);
            assertEquals(LocalRuntimeStore.State.RETIRED, retiredA.state());
            assertEquals(LocalRuntimeStore.State.READY, activeB.state());
            assertTrue(regA.process().isAlive(), "Shared physical worker must remain alive for Workspace B");

            provisioner.trimIdleWorker(drainingA);
            // Workspace B still attests and reconciles READY on the exact same physical worker.
            join(provisioner.confirm(reqB, leaseB));
            RuntimeObservation obsB = join(provisioner.reconcile(reqB, seedB, handleB, leaseB));
            assertEquals(RuntimeObservation.Outcome.READY, obsB.getOutcome());
            var worker = regB.process();
            var routed = new RoutingRuntimeProvisioner(Map.of(provisioner.kind(), provisioner), ignored -> provisioner.kind());
            var workspace = new WorkspaceRuntimeProvisioner(routed, null, null);
            assertEquals(worker.pid(), workspace.registeredLocalPid(seedB.getProvisionRequestId(), handleB.toJson()));
            assertNull(workspace.registeredLocalPid(seedB.getProvisionRequestId(), handleA.toJson()));
            assertNull(workspace.registeredLocalPid(seedA.getProvisionRequestId(), handleA.toJson()));
            RuntimeBindingRecord drainingB = new RuntimeBindingRecord("binding-b", reqB, seedB, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseB, handleB, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            assertTrue(join(provisioner.stopDrained(drainingB)).matches(drainingB));
            if (limit == null || limit > 0) {
                assertTrue(worker.isAlive());
                workspace.trimIdleWorker(drainingB);
            }
            worker.onExit().get(5, TimeUnit.SECONDS);
            assertFalse(worker.isAlive());
        }
    }

    @Test
    void drainsRecordedPlacementWithoutInMemoryReservation() throws Exception {
        Path root = temporary.toRealPath();
        Path state = root.resolve("state");
        var store = new LocalRuntimeStore(state, DurableLocalProcessRuntimeProvisionerTest.HOST);
        var a = managedRequest("a", Files.createDirectory(root.resolve("a")), "storage:a");
        var b = managedRequest("b", Files.createDirectory(root.resolve("b")), "storage:b");
        var seedA = RuntimeProvisionSeed.create("binding-a", 1);
        var seedB = RuntimeProvisionSeed.create("binding-b", 1);
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), state,
                TRANSPORT, null, store).withPhysicalWorkerPool(true, 0)) {
            var handleA = join(provider.ensureResource(a, seedA, null));
            var lease = join(provider.provision(a, seedA));
            var active = store.locked(a, seedA, handleA, false, (r, reg) -> reg);
            spawnedWorkers.add(active.process());
            var handleB = join(provider.ensureResource(b, seedB, null));
            store.locked(b, seedB, handleB, false, (resource, reg) -> {
                resource.save(new LocalRuntimeStore.Registration(handleB, LocalRuntimeStore.State.REGISTERED,
                        active.pid(), active.started(), active.endpoint(), true));
                return null;
            });
            assertEquals(LocalRuntimeStore.State.REGISTERED,
                    store.locked(b, seedB, handleB, false, (resource, reg) -> reg.state()));
            var draining = new RuntimeBindingRecord("binding-b", b, seedB, 1, RuntimeBindingRecord.State.DRAINING,
                    null, handleB, 1, true, null, null, 0, 0, null, Instant.now(), Instant.now());
            assertTrue(join(provider.stopDrained(draining)).matches(draining));
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    store.locked(b, seedB, handleB, false, (resource, reg) -> reg.state()));
            join(provider.confirm(a, lease));
            var last = new RuntimeBindingRecord("binding-a", a, seedA, 1, RuntimeBindingRecord.State.DRAINING,
                    lease, handleA, 1, true, null, null, 0, 0, null, Instant.now(), Instant.now());
            assertTrue(join(provider.stopDrained(last)).matches(last));
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    store.locked(a, seedA, handleA, false, (resource, reg) -> reg.state()));
            spawnedWorkers.getFirst().onExit().get(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void trimIdleWorkerRejectsStaleEndpointIdentity() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-trim");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        LocalRuntimeStore store = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);
        RuntimeProvisionRequest reqA = managedRequest("ws-trim-a", Files.createDirectory(root.resolve("ws-trim-a")), "storage:trim-a");
        RuntimeProvisionRequest reqB = managedRequest("ws-trim-b", Files.createDirectory(root.resolve("ws-trim-b")), "storage:trim-b");
        RuntimeProvisionRequest reqC = managedRequest("ws-trim-c", Files.createDirectory(root.resolve("ws-trim-c")), "storage:trim-c");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-trim-a", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-trim-b", 1);
        RuntimeProvisionSeed seedC = RuntimeProvisionSeed.create("binding-trim-c", 1);
        try (var provisioner = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), stateDir,
                TRANSPORT, null, store).withPhysicalWorkerPool(true, 1)) {
            var handleA = join(provisioner.ensureResource(reqA, seedA, null));
            var leaseA = join(provisioner.provision(reqA, seedA));
            var recordA = store.locked(reqA, seedA, handleA, false, (resource, reg) -> reg);
            spawnedWorkers.add(recordA.process());
            var drainingA = new RuntimeBindingRecord("binding-trim-a", reqA, seedA, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseA, handleA, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            assertTrue(join(provisioner.stopDrained(drainingA)).matches(drainingA));
            assertTrue(recordA.process().isAlive());

            var handleB = join(provisioner.ensureResource(reqB, seedB, null));
            String staleStarted = recordA.started().startsWith("ticks:")
                    ? "ticks:" + (Long.parseLong(recordA.started().substring("ticks:".length())) + 1)
                    : "instant:" + Instant.parse(recordA.started().substring("instant:".length())).plusMillis(1);
            store.locked(reqB, seedB, handleB, false, (resource, reg) -> {
                resource.save(new LocalRuntimeStore.Registration(handleB, LocalRuntimeStore.State.RETIRED,
                        recordA.pid() + 1, staleStarted, recordA.endpoint(), true));
                return null;
            });
            var staleLease = new RuntimeLease(seedB.getProvisionalRuntimeId(), recordA.endpoint(),
                    seedB.getToken(), seedB.getLeaseId(), seedB.getEpoch());
            var staleB = new RuntimeBindingRecord("binding-trim-b", reqB, seedB, 1,
                    RuntimeBindingRecord.State.DRAINING, staleLease, handleB, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            provisioner.trimIdleWorker(staleB);
            assertTrue(recordA.process().isAlive());

            store.locked(reqB, seedB, handleB, false, (resource, reg) -> {
                resource.save(new LocalRuntimeStore.Registration(handleB, LocalRuntimeStore.State.RETIRED,
                        recordA.pid(), staleStarted, recordA.endpoint(), true));
                return null;
            });
            provisioner.trimIdleWorker(staleB);
            assertTrue(recordA.process().isAlive());

            var handleC = join(provisioner.ensureResource(reqC, seedC, null));
            var leaseC = join(provisioner.provision(reqC, seedC));
            var recordC = store.locked(reqC, seedC, handleC, false, (resource, reg) -> reg);
            assertEquals(recordA.pid(), recordC.pid());
            assertEquals(recordA.endpoint(), leaseC.getEndpoint());
            var drainingC = new RuntimeBindingRecord("binding-trim-c", reqC, seedC, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseC, handleC, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            assertTrue(join(provisioner.stopDrained(drainingC)).matches(drainingC));
            provisioner.trimIdleWorker(drainingC);
            recordA.process().onExit().get(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void failedPlacementRecordKeepsReservationUntilRetryOrDrain() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        AtomicInteger spawns = new AtomicInteger();
        var readers = Executors.newSingleThreadExecutor();
        var pool = new LocalPhysicalWorkerPool(() -> {
            spawns.incrementAndGet();
            return new ProcessBuilder("node", script.toString());
        }, root, true, readers, List.of(), 0);
        try {
            RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-placement-failure", 1);
            Map<String, Object> boot = Map.of(
                    "token", seed.getToken(),
                    "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                    "runtimeIncarnation", seed.getGatewayIncarnation(),
                    "leaseId", seed.getLeaseId(),
                    "epoch", seed.getEpoch(),
                    "workspaceId", seed.getProvisionRequestId(),
                    "mountRoot", root.toString());
            AtomicInteger saved = new AtomicInteger();
            assertThrows(RuntimeBrokerException.class, () -> pool.registerContext(boot, seed, worker -> {
                saved.incrementAndGet();
                throw new IOException("directory sync failed");
            }));
            var worker = pool.registerContext(boot, seed, ignored -> saved.incrementAndGet());
            spawnedWorkers.add(worker.process().toHandle());
            assertEquals(1, spawns.get());
            assertEquals(2, saved.get());
            pool.unregisterContext(worker.url(), seed, null);
            pool.forgetUnstartedPlacement(seed);
            worker.process().onExit().get(5, TimeUnit.SECONDS);
        } finally {
            readers.shutdownNow();
            for (Process process : pool.snapshotProcessesAndClose()) {
                process.destroyForcibly();
            }
        }
    }

    @Test
    void unstartedFailedPlacementCleanupEvictsUnderZeroLimit() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Set<Long> before = childPids();
        var readers = Executors.newSingleThreadExecutor();
        var pool = new LocalPhysicalWorkerPool(() -> new ProcessBuilder("node", script.toString()),
                root, true, readers, List.of(), 0);
        try {
            RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-unstarted-failure", 1);
            Map<String, Object> boot = Map.of(
                    "token", seed.getToken(),
                    "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                    "runtimeIncarnation", seed.getGatewayIncarnation(),
                    "leaseId", seed.getLeaseId(),
                    "epoch", seed.getEpoch(),
                    "workspaceId", seed.getProvisionRequestId(),
                    "mountRoot", root.toString());
            var failure = assertThrows(RuntimeBrokerException.class, () -> pool.registerContext(boot, seed,
                    worker -> { throw new IOException("directory sync failed"); }));
            assertTrue(pool.isPlacementWriteFailure(failure));
            await().atMost(Duration.ofSeconds(5)).until(() -> childPids().size() == before.size() + 1);
            pool.forgetUnstartedPlacement(seed);
            await().atMost(Duration.ofSeconds(10)).until(() -> childPids().equals(before));
        } finally {
            readers.shutdownNow();
            for (Process process : pool.snapshotProcessesAndClose()) {
                process.destroyForcibly();
            }
        }
    }

    @Test
    void closeReclaimsUnrecordedPlacementWithoutLiveSiblings() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Set<Long> before = childPids();
        var readers = Executors.newSingleThreadExecutor();
        var pool = new LocalPhysicalWorkerPool(() -> new ProcessBuilder("node", script.toString()),
                root, true, readers, List.of(), 0);
        try {
            RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-close-unrecorded", 1);
            Map<String, Object> boot = Map.of(
                    "token", seed.getToken(),
                    "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                    "runtimeIncarnation", seed.getGatewayIncarnation(),
                    "leaseId", seed.getLeaseId(),
                    "epoch", seed.getEpoch(),
                    "workspaceId", seed.getProvisionRequestId(),
                    "mountRoot", root.toString());
            assertThrows(RuntimeBrokerException.class, () -> pool.registerContext(boot, seed,
                    worker -> { throw new IOException("directory sync failed"); }));
            var closing = pool.snapshotProcessesAndClose();
            assertEquals(1, closing.size());
            closing.forEach(process -> {
                spawnedWorkers.add(process.toHandle());
                process.destroy();
            });
            await().atMost(Duration.ofSeconds(10)).until(() -> childPids().equals(before));
        } finally {
            readers.shutdownNow();
            for (Process process : pool.snapshotProcessesAndClose()) {
                process.destroyForcibly();
            }
        }
    }

    @Test
    void realCliPoolWorkerIsolatesTwoWorkspacesInOneProcessAndRecoversAfterCrash() throws Exception {
        Path cliEntry = Path.of("../../cli/dist/index.js").toAbsolutePath().normalize();
        assumeTrue(Files.isRegularFile(cliEntry), "Built CLI dist/index.js required for real worker interop test");

        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state");
        Path wsA = Files.createDirectories(root.resolve("ws-a"));
        Path wsB = Files.createDirectories(root.resolve("ws-b"));
        Path wsC = Files.createDirectories(root.resolve("ws-c"));
        Files.writeString(wsA.resolve("note.txt"), "ALPHA_WORKSPACE_FILE");
        Files.writeString(wsB.resolve("note.txt"), "BETA_WORKSPACE_FILE");
        Files.writeString(wsC.resolve("note.txt"), "GAMMA_WORKSPACE_FILE");

        RuntimeProvisionRequest reqA = managedRequest("ws-a", wsA, "storage:a");
        RuntimeProvisionRequest reqB = managedRequest("ws-b", wsB, "storage:b");
        RuntimeProvisionRequest reqC = managedRequest("ws-c", wsC, "storage:c");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-a", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-b", 1);
        RuntimeProvisionSeed seedC = RuntimeProvisionSeed.create("binding-c", 1);

        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", cliEntry.toString(), "managed-runtime-worker"), stateDir, TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            RuntimeLease leaseB = join(provisioner.provision(reqB, seedB));

            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint());
            Set<Long> active = childPids();
            active.removeAll(before);
            assertEquals(1, active.size(), "Two Workspaces must run inside one real managed-runtime-worker process");
            long firstPid = active.iterator().next();

            // Install context, activate session with the SAME sessionId, and execute read_file on both Workspaces.
            String outA = executeReadFile("binding-a", leaseA, reqA, seedA, "shared-session", "call-1");
            String outB = executeReadFile("binding-b", leaseB, reqB, seedB, "shared-session", "call-1");
            assertTrue(outA.contains("ALPHA_WORKSPACE_FILE"), "Unexpected A output: " + outA);
            assertFalse(outA.contains("BETA_WORKSPACE_FILE"));
            assertTrue(outB.contains("BETA_WORKSPACE_FILE"), "Unexpected B output: " + outB);
            assertFalse(outB.contains("ALPHA_WORKSPACE_FILE"));

            // Release A: B keeps working on the exact same physical worker PID.
            join(provisioner.release(reqA, leaseA));
            String outB2 = executeReadFile("binding-b", leaseB, reqB, seedB, "shared-session", "call-2");
            assertTrue(outB2.contains("BETA_WORKSPACE_FILE"), "Unexpected B2 output: " + outB2);

            // Simulate physical worker crash: provisioning Workspace C spawns a fresh replacement worker.
            ProcessHandle crashed = ProcessHandle.of(firstPid).orElseThrow();
            crashed.destroyForcibly();
            crashed.onExit().get(5, TimeUnit.SECONDS);

            RuntimeLease leaseC = join(provisioner.provision(reqC, seedC));
            assertNotEquals(leaseB.getEndpoint(), leaseC.getEndpoint());
            String outC = executeReadFile("binding-c", leaseC, reqC, seedC, "shared-session", "call-1");
            assertTrue(outC.contains("GAMMA_WORKSPACE_FILE"), "Unexpected C output: " + outC);
        }

        await().atMost(java.time.Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @Test
    void poolCapsSlotsPerPhysicalWorkerScalesAndReusesFreedWorkers() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));

        int total = LocalPhysicalWorkerPool.MAX_SLOTS_PER_WORKER + 1;
        List<RuntimeProvisionRequest> requests = new ArrayList<>();
        List<RuntimeProvisionSeed> seeds = new ArrayList<>();
        for (int index = 0; index < total; index++) {
            Path dir = Files.createDirectories(root.resolve("ws-" + index));
            requests.add(managedRequest("ws-" + index, dir, "storage:" + index));
            seeds.add(RuntimeProvisionSeed.create("binding-" + index, 1));
        }

        Set<Long> before = childPids();
        List<RuntimeLease> leases = new ArrayList<>();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), stateDir, TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            List<CompletionStage<RuntimeLease>> pending = new ArrayList<>();
            for (int index = 0; index < total - 1; index++) {
                pending.add(provisioner.provision(requests.get(index), seeds.get(index)));
            }
            for (var lease : pending) {
                leases.add(join(lease));
            }
            leases.add(join(provisioner.provision(requests.getLast(), seeds.getLast())));
            Map<java.net.URI, Long> byEndpoint = leases.stream()
                    .collect(Collectors.groupingBy(RuntimeLease::getEndpoint, Collectors.counting()));
            assertEquals(2, byEndpoint.size(), "17 Workspaces must scale across two physical pool workers");
            for (Long count : byEndpoint.values()) {
                assertTrue(count <= LocalPhysicalWorkerPool.MAX_SLOTS_PER_WORKER,
                        "Each physical pool worker must stay within the 16-slot cap, got " + count);
            }

            // Release the lone binding on the second physical worker; that physical worker stays alive with 0 slots.
            java.net.URI firstEndpoint = leases.get(0).getEndpoint();
            RuntimeLease retry = join(provisioner.provision(requests.getFirst(), seeds.getFirst()));
            assertEquals(firstEndpoint, retry.getEndpoint(), "Full workers must retain their existing leases");
            RuntimeLease loneOnSecond = leases.stream()
                    .filter(lease -> !lease.getEndpoint().equals(firstEndpoint))
                    .findFirst()
                    .orElseThrow();
            int idx = leases.indexOf(loneOnSecond);
            join(provisioner.release(requests.get(idx), loneOnSecond));

            // Because the first physical worker is still at 16 slots, the next registration reuses the freed second worker.
            Path extraDir = Files.createDirectories(root.resolve("ws-extra"));
            RuntimeProvisionRequest extraReq = managedRequest("ws-extra", extraDir, "storage:extra");
            RuntimeProvisionSeed extraSeed = RuntimeProvisionSeed.create("binding-extra", 1);
            RuntimeLease extraLease = join(provisioner.provision(extraReq, extraSeed));
            assertEquals(loneOnSecond.getEndpoint(), extraLease.getEndpoint(),
                    "Freed capacity on a second pool worker must be reused before spawning a third worker");
        }

        await().atMost(java.time.Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @ParameterizedTest
    @NullSource
    @ValueSource(ints = {0, 1})
    void boundsEmptyProcessesAcrossTenants(Integer limit) throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        List<String> command = List.of("node", script.toString());
        Set<Long> before = childPids();
        try (var provider = new LocalProcessRuntimeProvisioner(command, root.resolve("state"), TRANSPORT)
                .withPhysicalWorkerPool(true, limit)) {
            assertEquals(before, childPids());
            List<RuntimeProvisionRequest> requests = new ArrayList<>();
            List<RuntimeLease> leases = new ArrayList<>();
            for (int i = 0; i <= LocalPhysicalWorkerPool.MAX_SLOTS_PER_WORKER; i++) {
                String id = "ws-" + i;
                var scope = new RuntimeScope("tenant-" + (i % 2), id, "1", Files.createDirectory(root.resolve(id)).toString(),
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
                var request = new RuntimeProvisionRequest(scope, "harness-" + id, RuntimeProviderKinds.LOCAL_PROCESS, "storage:" + id);
                requests.add(request);
                leases.add(join(provider.provision(request, RuntimeProvisionSeed.create("binding-" + id, 1))));
            }
            Set<Long> original = childPids();
            original.removeAll(before);
            assertEquals(2, original.size());
            assertEquals(leases.getFirst().getEndpoint(), leases.get(1).getEndpoint());
            assertNotEquals(leases.getFirst().getEndpoint(), leases.getLast().getEndpoint());
            join(provider.release(requests.getFirst(), leases.getFirst()));
            join(provider.confirm(requests.get(1), leases.get(1)));
            List<CompletableFuture<Void>> releases = new ArrayList<>();
            for (int i = 1; i < leases.size(); i++) {
                int index = i;
                releases.add(CompletableFuture.runAsync(() -> provider.release(requests.get(index), leases.get(index))
                        .toCompletableFuture().join()));
            }
            join(CompletableFuture.allOf(releases.toArray(CompletableFuture[]::new)));
            int expected = limit == null ? 2 : limit;
            await().atMost(Duration.ofSeconds(10)).until(() -> childPids().size() == before.size() + expected);
            Set<Long> retained = childPids();
            retained.removeAll(before);
            assertTrue(original.containsAll(retained));
            var next = join(provider.provision(requests.getFirst(), RuntimeProvisionSeed.create("binding-next", 1)));
            join(provider.confirm(requests.getFirst(), next));
            Set<Long> after = childPids();
            after.removeAll(before);
            if (expected == 0) {
                assertEquals(1, after.size());
                assertTrue(after.stream().noneMatch(original::contains));
            } else {
                assertEquals(retained, after);
            }
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> childPids().equals(before));
    }

    @Test
    void refusesPhysicalWorkerPoolCombinedWithConfinementOrManagedExtensions() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-confined");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        List<String> command = List.of("node", script.toString());

        LocalProcessRuntimeProvisioner extensionPool = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state-ext"), TRANSPORT);
        try {
            extensionPool.withManagedExtensionCacheDirectory(root.resolve("ext-cache").toString(), null);
            assertThrows(IllegalArgumentException.class,
                    () -> extensionPool.withPhysicalWorkerPool(true));
        } finally {
            extensionPool.close();
        }

        LocalProcessRuntimeProvisioner privateRootPool = LocalProcessRuntimeProvisioner.durable(
                command, stateDir, TRANSPORT, false, null, root.resolve("private-rootfs"));
        try {
            assertThrows(IllegalArgumentException.class,
                    () -> privateRootPool.withPhysicalWorkerPool(true));
        } finally {
            privateRootPool.close();
        }
    }

    @Test
    void poolFallsBackToAnotherWorkerWhenFirstWorkerReportsPoolFull() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-full");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        Path markerFile = root.resolve("force-full.marker");
        Files.writeString(markerFile, "1");
        assumeTrue(Files.isRegularFile(script));

        List<String> command = List.of("node", script.toString(), "--force-full-marker=" + markerFile);
        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT).withPhysicalWorkerPool(true)) {
            Path wsA = Files.createDirectories(root.resolve("ws-fa"));
            Path wsB = Files.createDirectories(root.resolve("ws-fb"));
            RuntimeProvisionRequest reqA = managedRequest("ws-fa", wsA, "storage:fa");
            RuntimeProvisionRequest reqB = managedRequest("ws-fb", wsB, "storage:fb");
            RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-fa", 1);
            RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-fb", 1);

            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            RuntimeLease leaseB = join(provisioner.provision(reqB, seedB));
            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint(),
                    "After first worker reports pool_full, subsequent bindings share the healthy second worker");
            assertFalse(Files.exists(markerFile), "force-full marker must be consumed by the first worker");
            join(provisioner.confirm(reqA, leaseA));
            join(provisioner.confirm(reqB, leaseB));
            assertTrue(provisioner.isUsable(leaseA));
            assertTrue(provisioner.isUsable(leaseB));
        }
        await().atMost(java.time.Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @Test
    void durablePoolRestartReadoptsBothSlotsAndDrainsIndependentlyAfterKeyRotation() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-graceful-restart");
        Path wsA = Files.createDirectories(root.resolve("ws-ga"));
        Path wsB = Files.createDirectories(root.resolve("ws-gb"));
        Path script = Path.of("../../cli/dist/index.js").toAbsolutePath().normalize();
        assumeTrue(Files.isRegularFile(script));
        List<String> command = List.of("node", script.toString(), "managed-runtime-worker");

        RuntimeProvisionRequest reqA = managedRequest("ws-ga", wsA, "storage:ga");
        RuntimeProvisionRequest reqB = managedRequest("ws-gb", wsB, "storage:gb");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-ga", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-gb", 1);
        LocalRuntimeStore store = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);

        byte[] originalKey = new byte[32];
        byte[] rotatedKey = new byte[32];
        rotatedKey[0] = 1;
        ProcessHandle shared;
        RuntimeLease leaseB;
        RuntimeResourceHandle handleB;
        RuntimeLease leaseA;
        RuntimeResourceHandle handleA;
        try (LocalProcessRuntimeProvisioner first = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT, null, store)
                .withPoolRecoveryKeys(List.of(originalKey)).withPhysicalWorkerPool(true)) {
            handleA = join(first.ensureResource(reqA, seedA, null));
            handleB = join(first.ensureResource(reqB, seedB, null));
            leaseA = join(first.provision(reqA, seedA));
            leaseB = join(first.provision(reqB, seedB));
            shared = store.locked(reqA, seedA, handleA, false, (r, reg) -> reg.process());
            spawnedWorkers.add(shared);
        }

        assertTrue(shared.isAlive());

        try (LocalProcessRuntimeProvisioner second = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT, null, store)
                .withPoolRecoveryKeys(List.of(rotatedKey, originalKey))) {
            assertEquals(RuntimeObservation.Outcome.READY, join(second.reconcile(reqA, seedA, handleA, leaseA)).getOutcome());
            assertEquals(RuntimeObservation.Outcome.READY, join(second.reconcile(reqB, seedB, handleB, leaseB)).getOutcome());
            RuntimeBindingRecord drainingA = new RuntimeBindingRecord("binding-ga", reqA, seedA, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseA, handleA, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            RuntimeDrainReceipt receipt = join(second.stopDrained(drainingA));
            assertTrue(receipt.matches(drainingA));
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    store.locked(reqA, seedA, handleA, false, (r, reg) -> reg).state());
            join(second.confirm(reqB, leaseB));
            RuntimeBindingRecord drainingB = new RuntimeBindingRecord("binding-gb", reqB, seedB, 1,
                    RuntimeBindingRecord.State.DRAINING, leaseB, handleB, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            assertTrue(join(second.stopDrained(drainingB)).matches(drainingB));
            shared.onExit().get(10, TimeUnit.SECONDS);
        }
    }

    @Test
    void durablePoolCrashRestartAdoptsSiblingsAndNeverKillsSharedWorkerOnDrain() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-crash-restart");
        Path wsA = Files.createDirectories(root.resolve("ws-ra"));
        Path wsB = Files.createDirectories(root.resolve("ws-rb"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        List<String> command = List.of("node", script.toString());

        RuntimeProvisionRequest reqA = managedRequest("ws-ra", wsA, "storage:ra");
        RuntimeProvisionRequest reqB = managedRequest("ws-rb", wsB, "storage:rb");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-ra", 1);
        RuntimeProvisionSeed seedB = RuntimeProvisionSeed.create("binding-rb", 1);
        LocalRuntimeStore store1 = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);

        LocalProcessRuntimeProvisioner first = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT, null, store1).withPhysicalWorkerPool(true);
        try {
            RuntimeResourceHandle handleA = join(first.ensureResource(reqA, seedA, null));
            RuntimeResourceHandle handleB = join(first.ensureResource(reqB, seedB, null));
            RuntimeLease leaseA = join(first.provision(reqA, seedA));
            RuntimeLease leaseB = join(first.provision(reqB, seedB));
            LocalRuntimeStore.Registration regA = store1.locked(reqA, seedA, handleA, false, (r, reg) -> reg);
            LocalRuntimeStore.Registration regB = store1.locked(reqB, seedB, handleB, false, (r, reg) -> reg);
            assertTrue(regA.pooled() && regB.pooled(), "Pooled registrations must persist pooled=true");
            long sharedPid = regA.pid();
            spawnedWorkers.add(regA.process());

            // Simulate JVM crash (Broker killed without close()): shared pool worker survives,
            // and a fresh Broker instance comes up without poolToken or pool registry entries.
            try (LocalProcessRuntimeProvisioner second = new LocalProcessRuntimeProvisioner(
                    command, stateDir, TRANSPORT, null,
                    new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST))
                    .withPhysicalWorkerPool(true)) {
                RuntimeBindingRecord drainingA = new RuntimeBindingRecord("binding-ra", reqA, seedA, 1,
                        RuntimeBindingRecord.State.DRAINING, leaseA, handleA, 1, true, null, null, 0, 0, null,
                        Instant.now(), Instant.now());
                ExecutionException drainError = assertThrows(ExecutionException.class,
                        () -> second.stopDrained(drainingA).toCompletableFuture().get(10, TimeUnit.SECONDS));
                assertTrue(drainError.getCause() instanceof RuntimeBrokerException);
                assertEquals("workspace_close_stop_unconfirmed",
                        ((RuntimeBrokerException) drainError.getCause()).getCode());
                assertTrue(ProcessHandle.of(sharedPid).map(ProcessHandle::isAlive).orElse(false),
                        "Crash-restarted Broker must NEVER kill the shared physical worker PID when draining one slot!");
                assertEquals(LocalRuntimeStore.State.READY,
                        store1.locked(reqA, seedA, handleA, false, (r, reg) -> reg).state());

                RuntimeObservation obsB = join(second.reconcile(reqB, seedB, handleB, leaseB));
                assertEquals(RuntimeObservation.Outcome.READY, obsB.getOutcome());
            }
        } finally {
            first.close();
        }
    }

    @Test
    void nonDurableSameSeedProvisionConvergesWithoutKillingIssuedSlot() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Path wsA = Files.createDirectories(root.resolve("ws-ns"));
        RuntimeProvisionRequest reqA = managedRequest("ws-ns", wsA, "storage:ns");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-ns", 1);

        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), root.resolve("state-ns"), TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            var pending = provisioner.provision(reqA, seedA);
            var retry = provisioner.provision(reqA, seedA);
            RuntimeLease first = join(pending);
            RuntimeLease second = join(retry);
            assertEquals(first.getLeaseId(), second.getLeaseId());
            assertEquals(first.getEndpoint(), second.getEndpoint());
            assertEquals(first.getToken(), second.getToken());
            join(provisioner.confirm(reqA, first));
            assertTrue(provisioner.isUsable(first));
            assertTrue(provisioner.isUsable(second));
        }
    }

    @Test
    void durablePoolPersistentRefusalRollsBackToIntentAndRemainsDrainable() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-refuse");
        Path wsA = Files.createDirectories(root.resolve("ws-rf"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        List<String> command = List.of("node", script.toString(), "--always-full");

        RuntimeProvisionRequest reqA = managedRequest("ws-rf", wsA, "storage:rf");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-rf", 1);
        LocalRuntimeStore store = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);

        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT, null, store).withPhysicalWorkerPool(true)) {
            RuntimeResourceHandle handleA = join(provisioner.ensureResource(reqA, seedA, null));
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> provisioner.provision(reqA, seedA).toCompletableFuture().get(60, TimeUnit.SECONDS));
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            RuntimeBrokerException brokerError = (RuntimeBrokerException) failure.getCause();
            assertEquals("runtime_pool_capacity", brokerError.getCode());
            assertTrue(brokerError.isRetryable());

            LocalRuntimeStore.Registration reg = store.locked(reqA, seedA, handleA, false, (r, rec) -> rec);
            assertEquals(LocalRuntimeStore.State.INTENT, reg.state(),
                    "Explicit capacity refusal must restore INTENT, never stranded in LAUNCHING");
            assertEquals(0, reg.pid());

            RuntimeBindingRecord draining = new RuntimeBindingRecord("binding-rf", reqA, seedA, 1,
                    RuntimeBindingRecord.State.DRAINING, null, handleA, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            RuntimeDrainReceipt receipt = join(provisioner.stopDrained(draining));
            assertTrue(receipt.matches(draining));
        }
    }

    @Test
    void nonDurableReleaseFailureCompletesStageExceptionallyAndKeepsOwnershipForRetry() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Path wsA = Files.createDirectories(root.resolve("ws-rel"));
        RuntimeProvisionRequest reqA = managedRequest("ws-rel", wsA, "storage:rel");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-rel", 1);

        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), "--fail-unregister-once"), root.resolve("state-rel"), TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> join(provisioner.release(reqA, leaseA)));
            assertEquals("workspace_close_stop_unconfirmed", ((RuntimeBrokerException) failure.getCause()).getCode());
            join(provisioner.confirm(reqA, leaseA));
            join(provisioner.release(reqA, leaseA));
            assertFalse(provisioner.isUsable(leaseA));
        }
    }

    @Test
    void poolRefusesNonLoopbackReadyUrl() throws Exception {
        Path root = temporary.toRealPath();
        Path wsA = Files.createDirectories(root.resolve("ws-loop"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        RuntimeProvisionRequest reqA = managedRequest("ws-loop", wsA, "storage:loop");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-loop", 1);

        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), "--foreign-ready-host"), root.resolve("state-loop"), TRANSPORT)
                .withPhysicalWorkerPool(true)) {
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> provisioner.provision(reqA, seedA).toCompletableFuture().get(30, TimeUnit.SECONDS));
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            RuntimeBrokerException brokerError = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, brokerError.getStatusCode());
            assertEquals("runtime_provision_failed", brokerError.getCode());
            assertFalse(brokerError.isRetryable());
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @Test
    void poolExcludesConfinedDigestsAndExternalWorkspaceRequests() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));

        Path wsA = Files.createDirectories(root.resolve("ws-pool-a"));
        Path wsB = Files.createDirectories(root.resolve("ws-pool-b"));
        Path wsConfined = Files.createDirectories(root.resolve("ws-conf"));
        Path wsExternal = Files.createDirectories(root.resolve("ws-ext"));

        RuntimeProvisionRequest reqA = managedRequest("ws-pool-a", wsA, "storage:pool-a");
        RuntimeProvisionRequest reqB = managedRequest("ws-pool-b", wsB, "storage:pool-b");
        RuntimeScope confinedScope = new RuntimeScope("tenant-1", "ws-conf", "1", wsConfined.toString(),
                WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST, "session");
        assertTrue(WorkspaceExecutionProfile.isConfined(confinedScope.getCapabilityDigest()));
        RuntimeProvisionRequest confinedReq = new RuntimeProvisionRequest(
                confinedScope, "harness-conf", RuntimeProviderKinds.LOCAL_PROCESS, "storage:conf");

        RuntimeScope externalScope = new RuntimeScope("tenant-1", "ws-ext", "1", wsExternal.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest externalReq = new RuntimeProvisionRequest(
                externalScope, "harness-ext", RuntimeProviderKinds.EXTERNAL_WORKSPACE, "ws-ext");
        assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceRequest(externalReq));

        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), "--allow-standalone-boot"),
                root.resolve("state-gate"), TRANSPORT).withPhysicalWorkerPool(true)) {
            RuntimeLease leaseA = join(provisioner.provision(reqA, RuntimeProvisionSeed.create("b-pool-a", 1)));
            RuntimeLease leaseB = join(provisioner.provision(reqB, RuntimeProvisionSeed.create("b-pool-b", 1)));
            assertEquals(leaseA.getEndpoint(), leaseB.getEndpoint(),
                    "Eligible managed requests must share the pooled worker endpoint");

            RuntimeLease externalLease = join(provisioner.provision(
                    externalReq, RuntimeProvisionSeed.create("b-ext", 1)));
            assertNotEquals(leaseA.getEndpoint(), externalLease.getEndpoint(),
                    "External workspace request must launch standalone outside the shared pool");
            join(provisioner.confirm(externalReq, externalLease));
            join(provisioner.release(externalReq, externalLease));
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });

        LocalRuntimeStore durableStore = new LocalRuntimeStore(
                root.resolve("state-gate-durable"), DurableLocalProcessRuntimeProvisionerTest.HOST);
        try (LocalProcessRuntimeProvisioner durableProvisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString()), root.resolve("state-gate-durable"),
                TRANSPORT, null, durableStore).withPhysicalWorkerPool(true)) {
            RuntimeProvisionSeed confinedSeed = RuntimeProvisionSeed.create("b-conf", 1);
            ExecutionException confinedFailure = assertThrows(ExecutionException.class,
                    () -> durableProvisioner.provision(confinedReq, confinedSeed)
                            .toCompletableFuture().get(30, TimeUnit.SECONDS));
            assertTrue(confinedFailure.getCause() instanceof RuntimeBrokerException);
            RuntimeBrokerException confinedError = (RuntimeBrokerException) confinedFailure.getCause();
            assertEquals(409, confinedError.getStatusCode());
            assertEquals(WorkspaceExecutionProfile.CONFINEMENT_UNAVAILABLE, confinedError.getCode());
            Set<Long> spawned = childPids();
            spawned.removeAll(before);
            assertTrue(spawned.isEmpty(), "Confined request must never spawn or enter the shared pool");
        }
    }

    @Test
    void durableIdentityClosingExhaustionRollsBackToIntentAndRemainsRetryable() throws Exception {
        Path root = temporary.toRealPath();
        Path stateDir = root.resolve("state-identity-closing");
        Path wsA = Files.createDirectories(root.resolve("ws-ic"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        List<String> command = List.of("node", script.toString(), "--always-identity-closing");

        RuntimeProvisionRequest reqA = managedRequest("ws-ic", wsA, "storage:ic");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-ic", 1);
        LocalRuntimeStore store = new LocalRuntimeStore(stateDir, DurableLocalProcessRuntimeProvisionerTest.HOST);

        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, stateDir, TRANSPORT, null, store).withPhysicalWorkerPool(true)) {
            RuntimeResourceHandle handleA = join(provisioner.ensureResource(reqA, seedA, null));
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> provisioner.provision(reqA, seedA).toCompletableFuture().get(30, TimeUnit.SECONDS));
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            RuntimeBrokerException brokerError = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, brokerError.getStatusCode());
            assertEquals("runtime_pool_slot_refused", brokerError.getCode());
            assertTrue(brokerError.isRetryable());

            LocalRuntimeStore.Registration reg = store.locked(reqA, seedA, handleA, false, (r, rec) -> rec);
            assertEquals(LocalRuntimeStore.State.INTENT, reg.state(),
                    "Exhausted identity-closing refusal must roll durable store back to INTENT");
            assertEquals(0, reg.pid());
            assertNull(reg.endpoint());

            RuntimeBindingRecord draining = new RuntimeBindingRecord("binding-ic", reqA, seedA, 1,
                    RuntimeBindingRecord.State.DRAINING, null, handleA, 1, true, null, null, 0, 0, null,
                    Instant.now(), Instant.now());
            RuntimeDrainReceipt receipt = join(provisioner.stopDrained(draining));
            assertTrue(receipt.matches(draining));
        }
    }

    @Test
    void slowPoolWorkerSpawnDoesNotBlockSiblingRelease() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Path delayMarker = root.resolve("delay-second-worker.marker");

        int cap = LocalPhysicalWorkerPool.MAX_SLOTS_PER_WORKER;
        List<RuntimeProvisionRequest> requests = new ArrayList<>();
        List<RuntimeProvisionSeed> seeds = new ArrayList<>();
        for (int index = 0; index <= cap; index++) {
            Path dir = Files.createDirectories(root.resolve("ws-slow-" + index));
            requests.add(managedRequest("ws-slow-" + index, dir, "storage:slow-" + index));
            if (index == 0) {
                seeds.add(new RuntimeProvisionSeed("binding-slow-Aa:1", "binding-slow-Aa",
                        "binding-slow-Aa:1", "lease-slow-Aa", 1, "token-slow-Aa"));
            } else if (index == cap) {
                // Force an exact hashCode() collision with seeds.get(0) so any hash-striped
                // seed lock would serialize sibling release behind the overflow worker spawn.
                seeds.add(new RuntimeProvisionSeed("binding-slow-BB:1", "binding-slow-BB",
                        "binding-slow-BB:1", "lease-slow-BB", 1, "token-slow-BB"));
            } else {
                seeds.add(RuntimeProvisionSeed.create("binding-slow-" + index, 1));
            }
        }
        assertEquals(seeds.get(0).hashCode(), seeds.get(cap).hashCode());
        assertNotEquals(seeds.get(0), seeds.get(cap));

        List<String> command = List.of("node", script.toString(), "--delay-ready-marker=" + delayMarker);
        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state-slow"), TRANSPORT).withPhysicalWorkerPool(true)) {
            List<RuntimeLease> leases = new ArrayList<>();
            for (int index = 0; index < cap; index++) {
                leases.add(join(provisioner.provision(requests.get(index), seeds.get(index))));
            }
            // Arm the 1.5s startup delay specifically for the second physical pool worker.
            Files.writeString(delayMarker, "1");
            CompletableFuture<RuntimeLease> overflowProvision =
                    provisioner.provision(requests.get(cap), seeds.get(cap)).toCompletableFuture();
            // Wait briefly until the second worker has consumed the delay marker and is mid-spawn.
            await().atMost(Duration.ofSeconds(5)).until(() -> !Files.exists(delayMarker));

            long startNanos = System.nanoTime();
            join(provisioner.release(requests.get(0), leases.get(0)));
            long releaseMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
            assertTrue(releaseMillis < 800,
                    "Sibling release must not serialize behind a 1.5s pool worker cold spawn, took "
                            + releaseMillis + "ms");
            assertFalse(provisioner.isUsable(leases.get(0)));

            RuntimeLease overflowLease = overflowProvision.get(30, TimeUnit.SECONDS);
            assertNotEquals(leases.get(0).getEndpoint(), overflowLease.getEndpoint());
            join(provisioner.confirm(requests.get(cap), overflowLease));
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    @Test
    void withSeedSerializesSameSeedAllowsCollidingSiblingAndCleansUpEntries() throws Exception {
        LocalPhysicalWorkerPool pool = new LocalPhysicalWorkerPool(
                () -> new ProcessBuilder("true"), temporary, false, null, List.of(), null);
        RuntimeProvisionSeed seedA = new RuntimeProvisionSeed("binding-seed-Aa:1", "binding-seed-Aa",
                "binding-seed-Aa:1", "lease-seed-Aa", 1, "token-seed-Aa");
        RuntimeProvisionSeed seedB = new RuntimeProvisionSeed("binding-seed-BB:1", "binding-seed-BB",
                "binding-seed-BB:1", "lease-seed-BB", 1, "token-seed-BB");
        assertEquals(seedA.hashCode(), seedB.hashCode());
        assertNotEquals(seedA, seedB);

        CountDownLatch holderEntered = new CountDownLatch(1);
        CountDownLatch releaseHolder = new CountDownLatch(1);
        CountDownLatch sameSeedStarted = new CountDownLatch(1);
        CountDownLatch sameSeedEntered = new CountDownLatch(1);

        CompletableFuture<String> holder = CompletableFuture.supplyAsync(() -> pool.withSeed(seedA, () -> {
            String reentrant = pool.withSeed(seedA, () -> "reentrant");
            holderEntered.countDown();
            try {
                assertTrue(releaseHolder.await(10, TimeUnit.SECONDS));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new AssertionError(interrupted);
            }
            return reentrant;
        }));
        CompletableFuture<String> sameSeedWaiter;
        try {
            assertTrue(holderEntered.await(5, TimeUnit.SECONDS));

            sameSeedWaiter = CompletableFuture.supplyAsync(() -> {
                sameSeedStarted.countDown();
                return pool.withSeed(seedA, () -> {
                    sameSeedEntered.countDown();
                    return "waited";
                });
            });
            assertTrue(sameSeedStarted.await(5, TimeUnit.SECONDS));
            assertFalse(sameSeedEntered.await(150, TimeUnit.MILLISECONDS),
                    "Concurrent operation on the same seed must wait for the holder");

            assertEquals("parallel", pool.withSeed(seedB, () -> "parallel"));
        } finally {
            releaseHolder.countDown();
        }
        assertEquals("reentrant", holder.get(5, TimeUnit.SECONDS));
        assertEquals("waited", sameSeedWaiter.get(5, TimeUnit.SECONDS));
        assertEquals(0, pool.seedLockCount());

        assertThrows(IllegalStateException.class, () -> pool.withSeed(seedA, () -> {
            throw new IllegalStateException("boom");
        }));
        assertEquals(0, pool.seedLockCount());
        assertEquals("recovered", pool.withSeed(seedA, () -> "recovered"));
        assertEquals(0, pool.seedLockCount());
    }

    @Test
    void lostRegistrationReplyReplaysOnTheOriginalWorker() throws Exception {
        Path root = temporary.toRealPath();
        Path marker = root.resolve("committed-port");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        RuntimeProvisionRequest request = managedRequest("ws-retry",
                Files.createDirectories(root.resolve("ws-retry")), "storage:retry");
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-retry", 1);
        List<String> command = List.of("node", script.toString(), "--drop-reply-marker=" + marker);
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state"), TRANSPORT).withPhysicalWorkerPool(true)) {
            RuntimeLease lease = join(provisioner.provision(request, seed));
            assertEquals(Integer.parseInt(Files.readString(marker)), lease.getEndpoint().getPort());
            join(provisioner.confirm(request, lease));
            join(provisioner.release(request, lease));
        }
    }

    @Test
    void lostReplayRepliesKeepAnIssuedSlotUsable() throws Exception {
        Path root = temporary.toRealPath();
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        RuntimeProvisionRequest request = managedRequest("ws-live",
                Files.createDirectories(root.resolve("ws-live")), "storage:live");
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-live", 1);
        List<String> command = List.of("node", script.toString(), "--drop-replays");
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state"), TRANSPORT).withPhysicalWorkerPool(true)) {
            RuntimeLease lease = join(provisioner.provision(request, seed));
            assertThrows(ExecutionException.class, () -> join(provisioner.provision(request, seed)));
            join(provisioner.confirm(request, lease));
            join(provisioner.release(request, lease));
        }
    }

    @Test
    void persistentReplyLossRollsBackAnUnissuedSlot() throws Exception {
        Path root = temporary.toRealPath();
        Path marker = root.resolve("slot-state");
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        RuntimeProvisionRequest request = managedRequest("ws-lost",
                Files.createDirectories(root.resolve("ws-lost")), "storage:lost");
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-lost", 1);
        List<String> command = List.of("node", script.toString(),
                "--drop-reply-marker=" + marker, "--drop-all-replies");
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state"), TRANSPORT).withPhysicalWorkerPool(true)) {
            assertThrows(ExecutionException.class, () -> join(provisioner.provision(request, seed)));
            assertEquals("unregistered", Files.readString(marker));
        }
    }

    @Test
    void poolRegistrationRetriesOnFreshWorkerWhenPoolWorkerDiesMidRegistration() throws Exception {
        Path root = temporary.toRealPath();
        Path marker = root.resolve("exit-once.marker");
        Files.writeString(marker, "1");
        Path wsA = Files.createDirectories(root.resolve("ws-die"));
        Path script = Path.of("src/test/resources/fake-pool-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        RuntimeProvisionRequest reqA = managedRequest("ws-die", wsA, "storage:die");
        RuntimeProvisionSeed seedA = RuntimeProvisionSeed.create("binding-die", 1);

        List<String> command = List.of("node", script.toString(), "--exit-on-register-marker=" + marker);
        Set<Long> before = childPids();
        try (LocalProcessRuntimeProvisioner provisioner = new LocalProcessRuntimeProvisioner(
                command, root.resolve("state-die"), TRANSPORT).withPhysicalWorkerPool(true)) {
            RuntimeLease leaseA = join(provisioner.provision(reqA, seedA));
            assertFalse(Files.exists(marker), "First spawned pool worker must have consumed the exit marker");
            join(provisioner.confirm(reqA, leaseA));
            assertTrue(provisioner.isUsable(leaseA), "Binding must be served by the replacement pool worker");
        }
        await().atMost(java.time.Duration.ofSeconds(10)).until(() -> {
            Set<Long> now = childPids();
            now.removeAll(before);
            return now.isEmpty();
        });
    }

    private static String executeReadFile(String bindingId, RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            String sessionId, String callId) throws Exception {
        RuntimeScope scope = request.getScope();
        RuntimeBindingRecord runtime = new RuntimeBindingRecord(bindingId, request, seed, 1,
                RuntimeBindingRecord.State.READY, lease,
                new RuntimeResourceHandle(RuntimeProviderKinds.LOCAL_PROCESS, 1, Map.of("provider", "local-process")),
                1, false, null, null, 0, 0, null, Instant.now(), Instant.now());
        RuntimeSession session = new RuntimeSession(request.getIsolationKey(), sessionId, "bootstrap", scope);
        RuntimeSessionRecord sessionRecord = new RuntimeSessionRecord(session, bindingId, 1,
                RuntimeSessionRecord.State.ACQUIRING, 1, Instant.now());
        ContextBinding binding = new ContextBinding(scope.getTenantId(), scope.getWorkspaceId(),
                Long.parseLong(scope.getWorkspaceGeneration()), request.getStorageId(), ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        join(TRANSPORT.installContext(runtime, sessionRecord,
                "op-" + scope.getWorkspaceId() + "-" + callId, binding));
        join(TRANSPORT.activateWorkspace(runtime, sessionRecord, binding, true));
        Map<String, Object> input = Map.of("file_path", "note.txt");
        String argsDigest = "sha256:" + DigestUtils.sha256Hex(JsonCodec.encode(input));
        Map<String, Object> result = join(TRANSPORT.execute(lease, session, Map.of(
                "sessionId", sessionId,
                "promptId", "turn-" + callId,
                "callId", callId,
                "argsDigest", argsDigest,
                "toolName", "read_file",
                "input", input)));
        assertEquals("success", result.get("executionStatus"), "Tool execution failed: " + result);
        return String.valueOf(result.get("responseParts"));
    }

    private static RuntimeProvisionRequest managedRequest(String workspaceId, Path mountRoot, String storageId) {
        return new RuntimeProvisionRequest(
                new RuntimeScope("tenant-1", workspaceId, "1", mountRoot.toString(),
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"),
                "harness-" + workspaceId,
                RuntimeProviderKinds.LOCAL_PROCESS,
                storageId);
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
