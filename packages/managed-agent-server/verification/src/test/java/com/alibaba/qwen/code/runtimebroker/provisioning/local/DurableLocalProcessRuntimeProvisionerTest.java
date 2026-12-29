package com.alibaba.qwen.code.runtimebroker.provisioning.local;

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
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.URI;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@DisabledOnOs(OS.WINDOWS)
class DurableLocalProcessRuntimeProvisionerTest {
    static final LocalRuntimeStore.HostIdentity HOST = new LocalRuntimeStore.HostIdentity(
            "a".repeat(32), "11111111-1111-1111-1111-111111111111", "pid:[1]", "time:[1]");
    private static final RuntimeProvisionSeed SEED = RuntimeProvisionSeed.create("binding", 1);
    private static final HttpRuntimeTransport TRANSPORT = new HttpRuntimeTransport();
    @TempDir
    Path directory;
    private final List<ProcessHandle> workers = new ArrayList<>();

    @AfterEach
    void cleanup() throws Exception {
        for (ProcessHandle worker : workers) {
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"host", "boot"})
    void macIdentityChangeCannotAdoptStopOrAttestTheOriginalWorker(String changedField) throws Exception {
        var identity = new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos");
        var store = new LocalRuntimeStore(directory.toRealPath(), identity);
        var request = closeRequest();
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var binding = closeBinding(request, handle, lease);
            var changed = new LocalRuntimeStore.HostIdentity(
                    changedField.equals("host") ? "b".repeat(32) : identity.hostId(),
                    changedField.equals("boot") ? "22222222-2222-2222-2222-222222222222" : identity.bootId(),
                    "macos", "macos");
            var replaced = new LocalRuntimeStore(directory.toRealPath(), changed);
            assertEquals(changedField.equals("boot"), replaced.rebooted(registration(store, request, handle)));
            try (var second = provisioner(replaced)) {
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(second.reconcile(request, SEED, handle, lease)).getOutcome());
                if (changedField.equals("host")) {
                    assertThrows(RuntimeBrokerException.class, () -> second.verifyOperatorRegistration(binding));
                    assertThrows(RuntimeBrokerException.class,
                            () -> second.attestOperatorStop(binding, "11111111-1111-1111-1111-111111111111"));
                } else {
                    second.verifyOperatorRegistration(binding);
                }
                assertBlocked(second.stopDrained(binding));
                assertTrue(workers.getLast().isAlive());
                assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            }
        }
    }

    @org.junit.jupiter.api.condition.EnabledOnOs(OS.MAC)
    @Test
    void nativeMacDurableWorkerIsAdoptedAcrossBrokerRestartAndStoppedExactly() throws Exception {
        directory = directory.toRealPath();
        var request = closeRequest();
        var store = new LocalRuntimeStore(directory, LocalRuntimeStore.HostIdentity.current());
        List<String> command = List.of("node", Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath().toString());
        RuntimeResourceHandle handle;
        RuntimeLease lease;
        try (var first = LocalProcessRuntimeProvisioner.durable(command, directory, TRANSPORT)) {
            handle = await(first.ensureResource(request, SEED, null));
            lease = launch(first, store, request);
        }
        assertTrue(workers.getLast().isAlive());
        try (var second = LocalProcessRuntimeProvisioner.durable(command, directory, TRANSPORT)) {
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
            assertEquals(lease.getEndpoint(), await(second.provision(request, SEED)).getEndpoint());
            var binding = closeBinding(request, handle, lease);
            assertTrue(await(second.stopDrained(binding)).matches(binding));
            assertTrue(registration(store, request, handle).processAbsent());
            assertFalse(workers.getLast().isAlive());
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void restartAndConcurrentObserversKeepTheSameWorker(boolean managed) throws Exception {
        RuntimeProvisionRequest request = request(managed);
        LocalRuntimeStore store = store();
        RuntimeLease lease;
        RuntimeResourceHandle handle;
        try (var first = provisioner(store)) {
            handle = await(first.ensureResource(request, SEED, null));
            lease = launch(first, store, request);
            assertEquals(2, handle.getVersion());
            assertEquals(lease.getEndpoint(), await(first.provision(request, SEED)).getEndpoint());
            try (var files = Files.list(directory)) {
                for (Path path : files.toList()) {
                    assertFalse(Files.readString(path).contains(SEED.getToken()), "credential leaked to local disk");
                }
            }
        }
        assertTrue(workers.getFirst().isAlive(), "close must detach");
        try (var second = provisioner(store()); var observer = provisioner(store())) {
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(observer.reconcile(request, SEED, handle, lease)).getOutcome());
            await(second.release(request, lease));
            assertTrue(second.isUsable(lease), "late lease discard cannot invalidate the winning observer");
            await(second.confirm(request, lease));
            observer.close();
            await(second.confirm(request, lease));
        }
    }

    @Test
    void recoversReadyOutputWhenPublicationWasInterrupted() throws Exception {
        var request = request(true);
        var store = store();
        try (var first = provisioner(store); var second = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.REGISTERED,
                        record.pid(), record.started(), null));
                return null;
            });
            var observation = await(second.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.READY, observation.getOutcome());
            assertEquals(lease.getEndpoint(), observation.getEndpoint());
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
        }
    }

    @org.junit.jupiter.api.condition.EnabledOnOs(OS.LINUX)
    @Test
    void registeredZombieIsRetiredBeforeWaitingForReady() throws Exception {
        var request = request(false);
        var store = store();
        Path replacement = directory.resolve("replacement-worker");
        Process parent = new ProcessBuilder("/bin/sh", "-c",
                "/bin/sleep 0.1 & exec /bin/sleep 60").start();
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("/bin/sh", "-c", "touch \"$1\"", "replacement", replacement.toString()),
                directory, TRANSPORT, null, store)) {
            ProcessHandle zombie = null;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (zombie == null && System.nanoTime() < deadline) {
                zombie = parent.children().filter(process -> {
                    try {
                        return Files.readString(Path.of("/proc", Long.toString(process.pid()), "stat"))
                                .contains(") Z ");
                    } catch (java.io.IOException absent) {
                        return false;
                    }
                }).findFirst().orElse(null);
                Thread.sleep(10);
            }
            assertNotNull(zombie, "the child must remain unreaped");
            assertTrue(zombie.isAlive(), "the JDK still considers a zombie alive");
            long pid = zombie.pid();
            String started = LocalRuntimeStore.startIdentity(zombie);
            var handle = await(provider.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, original) -> {
                resource.createReady();
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.REGISTERED,
                        pid, started, null));
                return null;
            });
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> provider.provision(request, SEED).toCompletableFuture().get(5, TimeUnit.SECONDS));
            var conflict = org.junit.jupiter.api.Assertions.assertInstanceOf(
                    RuntimeBrokerException.class, failure.getCause());
            assertEquals(409, conflict.getStatusCode());
            assertFalse(conflict.isRetryable());
            var retired = registration(store, request, handle);
            assertEquals(LocalRuntimeStore.State.RETIRED, retired.state());
            assertEquals(handle, retired.handle());
            assertEquals(pid, retired.pid());
            assertEquals(started, retired.started());
            assertBlocked(provider.provision(request, SEED));
            var observation = await(provider.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getStopEvidence());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            var lost = await(provider.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertNotNull(lost.getLossEvidence());
            assertNull(lost.getStopEvidence());
            assertFalse(Files.exists(replacement), "the original placement must never launch a replacement");
        } finally {
            parent.destroyForcibly();
            assertTrue(parent.waitFor(5, TimeUnit.SECONDS));
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"PROVISIONING", "RECOVERY_BLOCKED"})
    void brokerAdoptsARegisteredStartupWithoutASavedLease(String state) throws Exception {
        RuntimeProvisionRequest request = request(true);
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:durable-adopt-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var initial = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claim.getProvisionSeed();
        var store = store();
        RuntimeLease lease;
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, seed, null));
            var saved = bindings.compareAndSet(claim, claim.withResourceHandle(handle, Instant.now()));
            lease = await(first.provision(request, seed));
            workers.add(store.locked(request, seed, handle, false, (resource, record) -> record.process()));
            if (state.equals("RECOVERY_BLOCKED")) {
                assertNotNull(bindings.compareAndSet(saved, saved.withState(
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now())));
            }
            bindings.releaseOperation(claim.getBindingId(), "setup", claim.getOperationGeneration());
        }
        try (var restored = provisioner(store()); var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(request.getScope()), restored, TRANSPORT,
                bindings, new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                "restored", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            var ready = await(service.warm("harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(initial.getBindingId(), ready.getBindingId());
            assertEquals(lease.getEndpoint(), ready.getLease().getEndpoint());
            assertEquals(seed.getToken(), ready.getLease().getToken());
        }
    }

    @Test
    void operatorStopRequiresTheExactWorkerToExitBeforeTombstoning() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS,
                "storage:a");
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            Process worker = new ProcessBuilder("sh", "-c", "sleep 30").start();
            workers.add(worker.toHandle());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            store.locked(request, SEED, handle, false, (resource, original) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        worker.pid(), LocalRuntimeStore.startIdentity(worker.toHandle()), lease.getEndpoint()));
                return null;
            });
            var binding = new RuntimeBindingRecord("binding", request, SEED, 1,
                    RuntimeBindingRecord.State.READY, lease, handle, 1, false,
                    null, null, 0, 0, Instant.now(), Instant.now(), Instant.now());
            String recoveryId = "11111111-1111-1111-1111-111111111111";
            provisioner.verifyOperatorRegistration(binding);
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            assertThrows(RuntimeBrokerException.class,
                    () -> provisioner.attestOperatorStop(binding, recoveryId));
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            RuntimeObservation stopped = provisioner.attestOperatorStop(binding, recoveryId);
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
            assertEquals("operator-attested:" + recoveryId, stopped.getStopEvidence().source());
            assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            provisioner.verifyOperatorRegistration(binding);
            assertEquals(stopped.getStopEvidence().evidenceId(),
                    provisioner.attestOperatorStop(binding, recoveryId).getStopEvidence().evidenceId());
            Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".json"));
            assertThrows(RuntimeBrokerException.class,
                    () -> provisioner.verifyOperatorRegistration(binding));
        }
    }

    @Test
    void operatorStopCanCompleteAfterSameHostReboot() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS,
                "storage:a");
        var store = store();
        try (var original = provisioner(store)) {
            var handle = await(original.ensureResource(request, SEED, null));
            var worker = new ProcessBuilder("sh", "-c", "sleep 30").start();
            workers.add(worker.toHandle());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            store.locked(request, SEED, handle, false, (resource, registration) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        worker.pid(), LocalRuntimeStore.startIdentity(worker.toHandle()),
                        lease.getEndpoint()));
                return null;
            });
            var binding = new RuntimeBindingRecord("binding", request, SEED, 1,
                    RuntimeBindingRecord.State.OPERATOR_RECOVERY, lease, handle, 1, true,
                    null, null, 0, 0, Instant.now(), Instant.now(), Instant.now());
            var foreign = new LocalRuntimeStore.HostIdentity("b".repeat(32),
                    "22222222-2222-2222-2222-222222222222", HOST.pidNamespace(), HOST.timeNamespace());
            try (var unrelated = provisioner(new LocalRuntimeStore(directory.toRealPath(), foreign))) {
                assertThrows(RuntimeBrokerException.class, () -> unrelated.verifyOperatorRegistration(binding));
                assertThrows(RuntimeBrokerException.class, () -> unrelated.attestOperatorStop(binding,
                        "11111111-1111-1111-1111-111111111111"));
                assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            }
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", HOST.pidNamespace(), HOST.timeNamespace());
            // The live PID models reuse after reboot; the saved boot identity is different.
            try (var restored = provisioner(new LocalRuntimeStore(directory.toRealPath(), reboot))) {
                restored.verifyOperatorRegistration(binding);
                var stopped = restored.attestOperatorStop(binding,
                        "11111111-1111-1111-1111-111111111111");
                assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
                assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            }
        }
    }

    @Test
    void journalLossLeavesTombstoneAndNeverClaimsWritersStopped() throws Exception {
        var request = request(false);
        var store = store();
        try (var first = provisioner(store); var second = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var worker = workers.getFirst();
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            var lost = await(second.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertTrue(RuntimeBrokerTestAccess.matches(lost.getLossEvidence(), SEED, handle, lease));
            assertNull(lost.getStopEvidence());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertBlocked(second.provision(request, SEED));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
        }
    }

    @Test
    void deadWorkerBeforeLeasePublicationIsTerminalWithoutLossEvidence() throws Exception {
        var request = request(true);
        var store = store();
        try (var first = provisioner(store); var restored = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            launch(first, store, request);
            var worker = workers.getFirst();
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            var observation = await(restored.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getLossEvidence());
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    registration(store, request, handle).state());
        }
    }

    @Test
    void pidReuseDoesNotKillTheUnrelatedProcessOrProveWritersStopped() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        ProcessHandle.current().pid(), "Linux".equals(System.getProperty("os.name")) ? "ticks:0" : "instant:2000-01-01T00:00:00Z", lease.getEndpoint()));
                return null;
            });
            var lost = await(provisioner.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertNull(lost.getStopEvidence());
            assertTrue(ProcessHandle.current().isAlive());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing", "corrupt", "permission", "symlink", "lock"})
    void unsafeRecordsCannotBeAdoptedOrRecreated(String damage) throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            Path record = directory.resolve(handle.getValue().get("resourceId") + ".json");
            switch (damage) {
                case "missing" -> Files.delete(record);
                case "corrupt" -> Files.writeString(record, "{broken");
                case "permission" -> Files.setPosixFilePermissions(record, PosixFilePermissions.fromString("rw-r--r--"));
                case "lock" -> Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".lock"));
                case "symlink" -> {
                    Path target = directory.resolve("original.json");
                    Files.move(record, target);
                    Files.createSymbolicLink(record, target);
                }
                default -> throw new AssertionError();
            }
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request, SEED, handle, lease)).getOutcome());
            assertBlocked(provisioner.ensureResource(request, SEED, handle));
            assertBlocked(provisioner.ensureResource(request, SEED, null));
            assertBlocked(provisioner.provision(request, SEED));
            assertTrue(workers.getFirst().isAlive());
        }
    }

    @Test
    void interruptedLaunchingIsTerminalButBusyLocksProveNothing() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.LAUNCHING));
                return null;
            });
            assertBlocked(provisioner.provision(request, SEED));
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request, SEED, handle, null)).getOutcome());
            CountDownLatch locked = new CountDownLatch(1);
            CountDownLatch unlock = new CountDownLatch(1);
            var held = CompletableFuture.runAsync(() -> store.locked(request, SEED, handle, false, (resource, record) -> {
                locked.countDown();
                try {
                    assertTrue(unlock.await(10, TimeUnit.SECONDS));
                } catch (InterruptedException error) {
                    throw new AssertionError(error);
                }
                return null;
            }));
            try {
                assertTrue(locked.await(5, TimeUnit.SECONDS));
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(provisioner.reconcile(request, SEED, handle, null)).getOutcome());
            } finally {
                unlock.countDown();
                held.get(5, TimeUnit.SECONDS);
            }
            assertTrue(workers.isEmpty());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"INTENT", "RETIRED"})
    void unstartedRegistrationWithoutLeaseIsTerminal(String state) throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.valueOf(state)));
                return null;
            });
            var observation = await(provisioner.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getLossEvidence());
            assertTrue(workers.isEmpty());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"host", "boot", "namespace", "time-namespace"})
    void hostOrBootChangeCannotAdoptOrRelaunch(String changedField) throws Exception {
        var request = request(false);
        var store = store();
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var changed = new LocalRuntimeStore.HostIdentity(changedField.equals("host") ? "b".repeat(32) : HOST.hostId(),
                    changedField.equals("boot") ? "22222222-2222-2222-2222-222222222222" : HOST.bootId(),
                    changedField.equals("namespace") ? "pid:[2]" : HOST.pidNamespace(),
                    changedField.equals("time-namespace") ? "time:[2]" : HOST.timeNamespace());
            try (var second = provisioner(new LocalRuntimeStore(directory.toRealPath(), changed))) {
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(second.reconcile(request, SEED, handle, lease)).getOutcome());
                assertBlocked(second.provision(request, SEED));
                assertTrue(workers.getFirst().isAlive());
            }
        }
    }

    @Test
    void refusesPlacementDriftAndOldHandles() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request(true), SEED, handle, lease)).getOutcome());
            var old = new RuntimeResourceHandle(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, 1,
                    Map.of("provider", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS));
            assertFalse(provisioner.supportsStartupRecovery(old));
            assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                    await(provisioner.reconcile(request, SEED, old, lease)).getOutcome());
        }
    }

    @Test
    void rejectsUnsafeDirectoryAndInvalidOsIdentity() throws Exception {
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        assertThrows(IllegalStateException.class, this::store);
        assertThrows(IllegalArgumentException.class, () -> new LocalRuntimeStore.HostIdentity("unknown", HOST.bootId(), HOST.pidNamespace(), HOST.timeNamespace()));
        if (!"Linux".equals(System.getProperty("os.name"))) {
            assertThrows(IllegalStateException.class, LocalRuntimeStore.HostIdentity::linux);
        }
    }

    @Test
    void linuxIdentityUsesRawTicksAfterTheLastCommandParenthesis() {
        String fields = "S " + "0 ".repeat(18) + "987654321 0 0";
        assertEquals("ticks:987654321", LocalRuntimeStore.linuxStartIdentity("123 (worker ) with\nname) " + fields));
        assertEquals("ticks:987654321", LocalRuntimeStore.linuxStartIdentity("123 (different name) " + fields));
        assertThrows(IllegalArgumentException.class, () -> LocalRuntimeStore.linuxStartIdentity("123 (short) S 0"));
        assertThrows(IllegalArgumentException.class, () -> LocalRuntimeStore.linuxStartIdentity("123 (bad) "
                + fields.replace("987654321", "unknown")));
        if ("Linux".equals(System.getProperty("os.name"))) {
            assertTrue(LocalRuntimeStore.startIdentity(ProcessHandle.current()).startsWith("ticks:"));
        }
    }

    @Test
    void unreadableOrMalformedProcStatCannotProveDeath() throws Exception {
        Path stat = directory.resolve("stat");
        String fields = "S " + "0 ".repeat(18) + "987654321 0 0";
        Files.writeString(stat, "123 (worker) " + fields);
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
        assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654320"));
        for (String state : List.of("Z", "X", "x")) {
            Files.writeString(stat, "123 (worker) " + fields.replaceFirst("S", state));
            assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"),
                    state + " has exited even though its PID and start ticks remain");
        }
        Files.writeString(stat, "unparseable");
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(directory, "ticks:987654321"),
                "a non-ENOENT read failure is uncertainty, even if ProcessHandle reports absent");
        Files.delete(stat);
        assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void procStatThatDisappearsDuringReadIsAbsent() throws Exception {
        Path stat = directory.resolve("stat");
        assertEquals(0, new ProcessBuilder("mkfifo", stat.toString()).start().waitFor());
        try (var writer = FileChannel.open(stat, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            var absent = new CompletableFuture<Boolean>();
            var reader = new Thread(() -> absent.complete(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321")));
            reader.start();
            long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
            while (openDescriptors(stat) < 2) {
                assertTrue(System.nanoTime() < deadline, "reader did not open the stat entry");
                Thread.sleep(10);
            }
            Files.delete(stat);
            writer.close();
            assertTrue(absent.get(5, TimeUnit.SECONDS));
            reader.join(5000);
        }
    }

    private static long openDescriptors(Path target) throws IOException {
        try (var descriptors = Files.list(Path.of("/proc/self/fd"))) {
            return descriptors.filter(descriptor -> {
                try {
                    return Files.readSymbolicLink(descriptor).equals(target);
                } catch (IOException gone) {
                    return false;
                }
            }).count();
        }
    }

    @Test
    void anInvalidReadyRecordReapsTheWorkerAndRetiresTheBinding() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store, "--ready-version=1.9")) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> await(provisioner.provision(request, SEED)));
            var error = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, error.getStatusCode());
            assertEquals("runtime_provision_failed", error.getCode());
            assertEquals("Managed Runtime ready record is invalid.",
                    error.getMessage());
            var record = registration(store, request, handle);
            assertEquals(LocalRuntimeStore.State.RETIRED, record.state());
            ProcessHandle worker = ProcessHandle.of(record.pid()).orElse(null);
            assertTrue(worker == null || !worker.onExit()
                    .get(10, TimeUnit.SECONDS).isAlive());
            // A retry reads the tombstone instead of adopting again.
            assertBlocked(provisioner.provision(request, SEED));
        }
    }

    @Test
    void aManagedContextReadyRejectionIsAProvisionFailureNotAStoreConflict() throws Exception {
        var request = request(true);
        var store = store();
        try (var provisioner = provisioner(store, "--ready-version=2.0000000000000001D")) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> await(provisioner.provision(request, SEED)));
            var error = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, error.getStatusCode());
            assertEquals("runtime_provision_failed", error.getCode());
            assertFalse(error.isRetryable());
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    registration(store, request, handle).state());
        }
    }

    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    void trustedSameHostRebootAddsStopProofWithoutRelaunch(boolean managed, boolean mac) throws Exception {
        var request = request(managed);
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            workers.getFirst().destroyForcibly();
            workers.getFirst().onExit().get(5, TimeUnit.SECONDS);
            var loss = await(first.reconcile(request, SEED, handle, lease));
            assertNotNull(loss.getLossEvidence());
            assertNull(loss.getStopEvidence());
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", mac ? "macos" : "pid:[2]", mac ? "macos" : "time:[2]");
            var foreignPlatform = new LocalRuntimeStore.HostIdentity(HOST.hostId(), reboot.bootId(),
                    mac ? "pid:[2]" : "macos", mac ? "time:[2]" : "macos");
            assertFalse(new LocalRuntimeStore(directory.toRealPath(), foreignPlatform)
                    .rebooted(registration(store, request, handle)));
            try (var second = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                var stopped = await(second.reconcile(request, SEED, handle, lease));
                assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
                assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
                assertEquals(loss.getLossEvidence().hostDomain(), stopped.getStopEvidence().hostDomain());
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
                assertBlocked(second.provision(request, SEED));
                assertEquals(stopped.getStopEvidence().evidenceId(),
                        await(second.reconcile(request, SEED, handle, lease)).getStopEvidence().evidenceId());
            }
        }
    }

    @ParameterizedTest
    @CsvSource({"INTENT,false", "INTENT,true", "LAUNCHING,false", "LAUNCHING,true", "REGISTERED,false", "REGISTERED,true"})
    void trustedRebootCanRecoverStartupWithoutInventingALease(String state, boolean mac) throws Exception {
        var request = request(true);
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            if (state.equals("REGISTERED")) {
                launch(first, store, request);
                workers.getFirst().destroyForcibly();
                workers.getFirst().onExit().get(5, TimeUnit.SECONDS);
            }
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.valueOf(state),
                        record.pid(), record.started(), null));
                return null;
            });
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", host.pidNamespace(), host.timeNamespace());
            try (var second = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                var observed = await(second.reconcile(request, SEED, handle, null));
                assertTrue(RuntimeBrokerTestAccess.matches(observed.getLossEvidence(), SEED, handle, null));
                assertTrue(RuntimeBrokerTestAccess.matches(observed.getStopEvidence(), SEED, handle, null));
                assertNull(observed.getEndpoint());
                assertBlocked(second.provision(request, SEED));
                Path record = directory.resolve(handle.getValue().get("resourceId") + ".json");
                Files.delete(record);
                assertEquals(RuntimeObservation.Outcome.CONFLICT,
                        await(second.reconcile(request, SEED, handle, null)).getOutcome());
            }
        }
    }

    @Test
    void drainedStopTombstonesTheExactWorkerAndConfirmsItsExit() throws Exception {
        var request = closeRequest();
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var lease = launch(provider, store, request);
            var worker = registration(store, request, handle).process();
            var binding = closeBinding(request, handle, lease);
            var receipt = await(provider.stopDrained(binding));
            assertTrue(receipt.matches(binding));
            assertTrue(registration(store, request, handle).processAbsent());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertFalse(worker.onExit().get(5, TimeUnit.SECONDS).isAlive());
            assertTrue(await(provider.stopDrained(binding)).matches(binding));
            assertThrows(Exception.class, () -> await(provider.provision(request, SEED)));
        }
    }

    @ParameterizedTest
    @CsvSource({"INTENT,false", "INTENT,true", "LAUNCHING,false", "LAUNCHING,true", "REGISTERED,false", "REGISTERED,true"})
    void drainedStopAcceptsOnlyTrustedSameHostRebootProof(String state, boolean mac) throws Exception {
        var request = closeRequest();
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = state.equals("REGISTERED") ? launch(first, store, request) : null;
            var originalWorker = registration(store, request, handle).process();
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.valueOf(state),
                        record.pid(), record.started(), record.endpoint()));
                return null;
            });
            var binding = closeBinding(request, handle, lease);
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", mac ? "macos" : "pid:[2]", mac ? "macos" : "time:[2]");
            var foreign = new LocalRuntimeStore.HostIdentity("b".repeat(32), reboot.bootId(),
                    reboot.pidNamespace(), reboot.timeNamespace());
            if (state.equals("LAUNCHING")) {
                assertBlocked(first.stopDrained(binding));
            }
            for (var candidate : List.of(foreign, reboot)) {
                try (var refused = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                        null, new LocalRuntimeStore(directory.toRealPath(), candidate), candidate == foreign)) {
                    assertBlocked(refused.stopDrained(binding));
                }
            }
            try (var recovered = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                assertTrue(await(recovered.stopDrained(binding)).matches(binding));
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
                assertTrue(await(recovered.stopDrained(binding)).matches(binding));
                if (originalWorker != null) {
                    assertTrue(originalWorker.isAlive(), "A PID in a different boot must not be signalled");
                }
                Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".json"));
                assertBlocked(recovered.stopDrained(binding));
            }
        }
    }

    @Test
    void drainedIntentNeverLaunchesAndAmbiguousStartupStaysBlocked() throws Exception {
        var request = closeRequest();
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var binding = closeBinding(request, handle, null);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.LAUNCHING));
                return null;
            });
            assertThrows(Exception.class, () -> await(provider.stopDrained(binding)));
            assertEquals(LocalRuntimeStore.State.LAUNCHING, registration(store, request, handle).state());
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.INTENT));
                return null;
            });
            assertTrue(await(provider.stopDrained(binding)).matches(binding));
            assertNull(registration(store, request, handle).process());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
        }
    }

    @Test
    void drainedStopDoesNotStopOtherProfilesOrSharedWorkers() throws Exception {
        var request = request(true);
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var lease = launch(provider, store, request);
            assertThrows(Exception.class, () -> await(provider.stopDrained(closeBinding(request, handle, lease))));
            assertNotEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertNotNull(registration(store, request, handle).process());
            assertFalse(registration(store, request, handle).processAbsent());
        }
    }

    @Test
    void durableReadyPollUsesShortExponentialBackoff() {
        assertEquals(5L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(0));
        assertEquals(10L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(1));
        assertEquals(20L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(2));
        assertEquals(50L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(3));
        assertEquals(50L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(4));
        assertEquals(50L, LocalProcessRuntimeProvisioner.durableReadyPollMillis(100));
    }

    @Test
    void durableBrokerWarmAttestsWorkerExactlyOnce() throws Exception {
        Path hits = directory.resolve("durable-attest-hits.log");
        var store = store();
        var scope = new RuntimeScope("tenant", "workspace", "1",
                directory.toAbsolutePath().toString(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:durable-attest-dedup-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        try (var provider = provisioner(store, "--probe=" + hits);
                var service = new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(scope),
                        provider, TRANSPORT,
                        new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                        new JdbcRuntimeSessionRepository(source),
                        new JdbcToolExecutionRepository(source),
                        "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            RuntimeBindingRecord ready = await(service.warm("harness-durable"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            var process = store.locked(ready.getRequest(), ready.getProvisionSeed(),
                    ready.getResourceHandle(), false, (resource, registration) -> registration.process());
            if (process != null) {
                workers.add(process);
            }
            List<String> lines = Files.readAllLines(hits);
            assertEquals(1, lines.size(),
                    "Durable warm must send exactly one HTTP attest request to the worker, saw: " + lines);
        }
    }

    private RuntimeProvisionRequest closeRequest() {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                directory.toAbsolutePath().toString(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"),
                "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, "storage:a");
    }

    private RuntimeBindingRecord closeBinding(RuntimeProvisionRequest request, RuntimeResourceHandle handle,
            RuntimeLease lease) {
        return new RuntimeBindingRecord("binding", request, SEED, 1, RuntimeBindingRecord.State.DRAINING,
                lease, handle, lease == null ? 0 : 1, true, null, null, 0, 0, null, Instant.now(), Instant.now());
    }

    private RuntimeProvisionRequest request(boolean managed) {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                directory.toAbsolutePath().toString(), "sha256:" + "a".repeat(64), "workspace"),
                null, com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, managed ? "storage:a" : null);
    }

    private LocalRuntimeStore store() throws Exception {
        return new LocalRuntimeStore(directory.toRealPath(), HOST);
    }

    private LocalProcessRuntimeProvisioner provisioner(LocalRuntimeStore store,
            String... workerArgs) {
        List<String> command = new ArrayList<>(List.of("node", Path.of(
                "src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString()));
        command.addAll(List.of(workerArgs));
        return new LocalProcessRuntimeProvisioner(command, directory,
                TRANSPORT, ignored -> "storage:a", store);
    }

    private RuntimeLease launch(LocalProcessRuntimeProvisioner provisioner, LocalRuntimeStore store,
            RuntimeProvisionRequest request) throws Exception {
        var lease = await(provisioner.provision(request, SEED));
        workers.add(registration(store, request, null).process());
        assertNotNull(workers.getLast());
        return lease;
    }

    private static LocalRuntimeStore.Registration registration(LocalRuntimeStore store,
            RuntimeProvisionRequest request, RuntimeResourceHandle handle) {
        return store.locked(request, SEED, handle, false, (resource, registration) -> registration);
    }

    private static void assertBlocked(CompletionStage<?> operation) {
        var failure = assertThrows(java.util.concurrent.ExecutionException.class, () -> await(operation));
        assertTrue(failure.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) failure.getCause()).getCode());
    }

    private static <T> T await(CompletionStage<T> operation) throws Exception {
        return operation.toCompletableFuture().get(35, TimeUnit.SECONDS);
    }
}
