package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.persistence.EphemeralWorkspaceRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRegistrationService;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.CancellationReceipt;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.CancellationVerifier;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.Request;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.TerminationProof;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.UnallocatedProof;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.BrokenBarrierException;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

/** Settlement fences are transaction and lock-order sensitive; H2 alone does not establish them. */
class ExternalBindingSettlementMySqlIT {
    private static final String MOUNT_ROOT = "/var/lib/managed-workspace";

    @Test
    void terminalRetirementOnMySql() throws Exception {
        withFixture(true, fixture -> {
            RuntimeBindingRecord original = fixture.originalIn(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
            Request request = fixture.request(original);

            var receipt = fixture.service.retire(request, identity -> new TerminationProof(identity,
                    "sandbox-original", "Terminated", Instant.now(), "audit-original", "a".repeat(64)));

            assertEquals("RELEASED", receipt.state());
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    fixture.bindings.findById(original.getBindingId()).getState());
            assertEquals("DRAINING", fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class));
        });
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"PROVISIONING", "RECOVERY_BLOCKED"})
    void neverAllocatedCancellationOnMySql(RuntimeBindingRecord.State state) throws Exception {
        withFixture(true, fixture -> {
            RuntimeBindingRecord original = fixture.originalIn(state);
            Request request = fixture.request(original);
            Instant observedAt = Instant.ofEpochSecond(Instant.now().getEpochSecond() - 1, 123_456_789);

            CancellationReceipt receipt = fixture.service.cancelUnallocated(request, identity -> new UnallocatedProof(
                    identity, "NEVER_ALLOCATED_AND_CANCELLED", observedAt, "cancel-" + UUID.randomUUID(),
                    "b".repeat(64)));

            assertEquals("RELEASED", receipt.state());
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    fixture.bindings.findById(original.getBindingId()).getState());
            assertEquals("ACTIVE", fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class));
            // The released original must not fence a successor generation on the same request.
            assertEquals(original.getGeneration() + 1, fixture.bindings.findOrCreate(fixture.placement).getGeneration());
            assertEquals(receipt, fixture.service.cancelUnallocated(request, identity -> {
                throw new AssertionError("Replay must use the stored proof");
            }));
            assertEquals(receipt.proofDigest(), fixture.service.inspect(request).proofDigest());
        });
    }

    @Test
    void overlappingCancellationRetriesReturnOneCommittedReceiptOnMySql() throws Exception {
        withFixture(true, fixture -> {
            RuntimeBindingRecord original = fixture.originalIn(RuntimeBindingRecord.State.PROVISIONING);
            Request request = fixture.request(original);
            var bothAtHost = new CyclicBarrier(2);
            String auditId = "cancel-" + UUID.randomUUID();
            CancellationVerifier host = identity -> {
                // Both requests must reach proof verification before either can commit the receipt.
                try {
                    bothAtHost.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError("Interrupted while waiting for both cancellation requests", interrupted);
                } catch (BrokenBarrierException | TimeoutException failure) {
                    throw new AssertionError("Both cancellation requests must reach the host", failure);
                }
                return new UnallocatedProof(identity, "NEVER_ALLOCATED_AND_CANCELLED", Instant.now(),
                        auditId, "b".repeat(64));
            };

            try (var executor = Executors.newFixedThreadPool(2)) {
                var first = executor.submit(() -> fixture.service.cancelUnallocated(request, host));
                var second = executor.submit(() -> fixture.service.cancelUnallocated(request, host));
                CancellationReceipt receipt = first.get(15, TimeUnit.SECONDS);
                assertEquals(receipt, second.get(15, TimeUnit.SECONDS));
                assertEquals(auditId, receipt.auditId());
                assertEquals(original.getVersion() + 1, receipt.fencedVersion());
            }
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    fixture.bindings.findById(original.getBindingId()).getState());
            assertEquals(1, fixture.jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'", Integer.class));
        });
    }

    @Test
    void settlementRefusesADurableOriginalOnMySql() throws Exception {
        withFixture(false, fixture -> {
            RuntimeBindingRecord original = fixture.originalIn(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
            fixture.provider.validateTerminalOriginal(original);

            // The registration lookup admits this durable EXTERNAL row, so the refusal
            // has to come from the service's own ephemeral-only fence.
            RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.retire(fixture.request(original), identity -> {
                        throw new AssertionError("Durable storage must be refused before checking termination");
                    }));
            assertEquals(409, refusal.getStatusCode());
            assertEquals("external_workspace_retirement_blocked", refusal.getCode());

            var transaction = new TransactionTemplate(new DataSourceTransactionManager(fixture.jdbc.getDataSource()));
            var nativeRefusal = assertThrows(IllegalStateException.class,
                    () -> transaction.execute(status -> fixture.jdbc.execute(
                            (ConnectionCallback<RuntimeBindingRecord>) connection ->
                                    fixture.bindings.cancelUnallocatedExternal(connection, original))));
            assertEquals("Unallocated storage owner evidence is unavailable", nativeRefusal.getMessage());
            var current = fixture.bindings.findActive(original.getRequest());
            assertEquals(original.getBindingId(), current.getBindingId());
            assertEquals(original.getVersion(), current.getVersion());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, current.getState());
        });
    }

    @Test
    void terminalRetirementRefusesAnInactiveStorageRegistrationOnMySql() throws Exception {
        withFixture(true, fixture -> {
            RuntimeBindingRecord original = fixture.originalIn(RuntimeBindingRecord.State.LOST);
            fixture.jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED' WHERE storage_id = 'workspace'");

            RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.retire(fixture.request(original), identity -> {
                        throw new AssertionError("An inactive registration must be refused before checking termination");
                    }));
            assertEquals(409, refusal.getStatusCode());
            assertEquals("external_storage_registration_not_found", refusal.getCode());
            assertEquals(RuntimeBindingRecord.State.LOST, fixture.bindings.findById(original.getBindingId()).getState());
        });
    }

    @Test
    void fourKeyHistoricalHandleStillRetiresOnMySql() throws Exception {
        withFixture(true, fixture -> {
            var historical = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", MOUNT_ROOT,
                    "sha256:" + "f".repeat(64), "workspace"), null, "external-workspace", "workspace");
            assertFalse(ExternalWorkspaceProvisioner.isWorkspaceRequest(historical));
            RuntimeBindingRecord claimed = fixture.claimOriginal(historical);
            String provisionRequestId = claimed.getProvisionSeed().getProvisionRequestId();
            var handle = new RuntimeResourceHandle("external-workspace", 1, Map.of(
                    "providerId", "provider", "provisionRequestId", provisionRequestId, "identity", "a".repeat(64),
                    "provider", Map.of("requestId", provisionRequestId)));
            RuntimeBindingRecord original = fixture.saveOriginal(claimed, handle, RuntimeBindingRecord.State.RECOVERY_BLOCKED);
            assertEquals(4, original.getResourceHandle().getValue().size());

            var receipt = fixture.service.retire(fixture.request(original), identity -> new TerminationProof(identity,
                    "sandbox-original", "Terminated", Instant.now(), "audit-original", "a".repeat(64)));

            assertEquals("RELEASED", receipt.state());
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    fixture.bindings.findById(original.getBindingId()).getState());
        });
    }

    private static void withFixture(boolean ephemeral, FixtureCheck check) throws Exception {
        JdbcRuntimeRetentionMySqlIT.withFreshDatabase(source -> {
            try (var fixture = new Fixture(source, ephemeral)) {
                check.verify(fixture);
            }
        });
    }

    @FunctionalInterface
    private interface FixtureCheck {
        void verify(Fixture fixture) throws Exception;
    }

    private static final class Fixture implements AutoCloseable {
        private final ManagedSchemaJdbcTemplate jdbc;
        private final JdbcRuntimeBindingRepository bindings;
        private final ExternalWorkspaceProvisioner provider;
        private final ExternalWorkspaceRetirementService service;
        private final RuntimeProvisionRequest placement;

        Fixture(DataSource source, boolean ephemeral) throws Exception {
            ManagedSchema.initialize(source);
            jdbc = new ManagedSchemaJdbcTemplate(source);
            var manager = new DataSourceTransactionManager(source);
            var registration = new ExternalStorageRegistrationStore(jdbc, manager);
            var workspaces = new ExternalWorkspaceRegistrationService(registration,
                    new ExternalWorkspaceMaterializationStore(jdbc, manager));
            if (ephemeral) {
                workspaces.ensureEphemeralRegistered("tenant", "owner", "register",
                        new EphemeralWorkspaceRegistration("provider", "workspace", MOUNT_ROOT, 1), "Personal");
            } else {
                workspaces.ensureRegistered("tenant", "owner", "register", new ExternalStorageRegistration(
                        new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                        new ExternalStorageRegistration.StorageAlias("workspace", "/aliases/workspace", MOUNT_ROOT)),
                        "Personal");
            }
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            placement = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                    MOUNT_ROOT, WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"),
                    null, "external-workspace", "workspace");
            provider = new ExternalWorkspaceProvisioner(mock(ExternalRuntimeClient.class), registration, "provider",
                    Duration.ofSeconds(1));
            var recovery = mock(ExternalWorkspaceRecoveryGateway.class);
            doAnswer(invocation -> {
                provider.validateTerminalOriginal(invocation.getArgument(0));
                return null;
            }).when(recovery).validateExternalTerminalOriginal(any());
            service = new ExternalWorkspaceRetirementService(jdbc, manager, bindings, registration,
                    new JdbcManagedWorkspaceRegistry(jdbc), recovery, new ObjectMapper().findAndRegisterModules());
        }

        RuntimeBindingRecord originalIn(RuntimeBindingRecord.State state) throws Exception {
            RuntimeBindingRecord record = claimOriginal(placement);
            var handle = provider.ensureResource(placement, record.getProvisionSeed(), null).toCompletableFuture().get();
            return saveOriginal(record, handle, state);
        }

        private RuntimeBindingRecord claimOriginal(RuntimeProvisionRequest request) {
            return bindings.claimOperation(bindings.findOrCreate(request).getBindingId(), "initial", Duration.ofMinutes(1));
        }

        private RuntimeBindingRecord saveOriginal(RuntimeBindingRecord record, RuntimeResourceHandle handle,
                RuntimeBindingRecord.State state) {
            Instant now = Instant.now();
            RuntimeBindingRecord live = bindings.compareAndSet(record,
                    record.withResourceHandle(handle, now).withState(state, null, now));
            return bindings.releaseOperation(live.getBindingId(), "initial", live.getOperationGeneration());
        }

        Request request(RuntimeBindingRecord original) {
            return new Request("tenant", "owner", "workspace", 1, original.getBindingId(),
                    original.getGeneration(), original.getVersion(), UUID.randomUUID().toString());
        }

        @Override
        public void close() {
            provider.close();
        }
    }
}
