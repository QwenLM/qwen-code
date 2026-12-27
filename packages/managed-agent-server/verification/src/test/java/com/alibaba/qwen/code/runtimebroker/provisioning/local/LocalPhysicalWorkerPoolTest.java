package com.alibaba.qwen.code.runtimebroker.provisioning.local;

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
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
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

    @Test
    void durablePoolSharesOnePhysicalPidAndStopDrainedFencesOnlyClosedWorkspace() throws Exception {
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
                .withPhysicalWorkerPool(true)) {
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

            // Workspace B still attests and reconciles READY on the exact same physical worker.
            join(provisioner.confirm(reqB, leaseB));
            RuntimeObservation obsB = join(provisioner.reconcile(reqB, seedB, handleB, leaseB));
            assertEquals(RuntimeObservation.Outcome.READY, obsB.getOutcome());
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
