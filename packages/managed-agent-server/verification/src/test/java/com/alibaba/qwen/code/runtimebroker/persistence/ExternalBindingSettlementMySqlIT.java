package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.persistence.EphemeralWorkspaceRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRegistrationService;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.CancellationReceipt;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.Request;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.TerminationProof;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceRetirementService.UnallocatedProof;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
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
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.time.Duration;
import java.time.Instant;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

/** Settlement fences are transaction and lock-order sensitive; H2 alone does not establish them. */
class ExternalBindingSettlementMySqlIT {
    @Test
    void terminalRetirementOnMySql() throws Exception {
        JdbcRuntimeRetentionMySqlIT.withFreshDatabase(source -> {
            Fixture fixture = new Fixture(source);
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
        JdbcRuntimeRetentionMySqlIT.withFreshDatabase(source -> {
            Fixture fixture = new Fixture(source);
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
        });
    }

    @Test
    void terminalRetirementRefusesADurableLostOriginalOnMySql() throws Exception {
        JdbcRuntimeRetentionMySqlIT.withFreshDatabase(source -> {
            Fixture fixture = new Fixture(source);
            RuntimeBindingRecord original = fixture.originalIn(RuntimeBindingRecord.State.LOST);
            fixture.jdbc.update("UPDATE ma_storage SET storage_kind = 'DURABLE' WHERE storage_id = 'workspace'");

            RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                    () -> fixture.retirement.retire(fixture.request(original), identity -> {
                        throw new AssertionError("Durable storage must be refused before checking termination");
                    }));
            assertEquals(409, refusal.getStatusCode());
            // Only this service's own lookup can name the durable row: the form a
            // real host embeds also refuses before the termination verifier runs.
            assertEquals("external_workspace_retirement_blocked", refusal.getCode());
            assertEquals(RuntimeBindingRecord.State.LOST, fixture.bindings.findById(original.getBindingId()).getState());
        });
    }

    private static final class Fixture {
        private final ManagedSchemaJdbcTemplate jdbc;
        private final JdbcRuntimeBindingRepository bindings;
        private final ExternalWorkspaceProvisioner provider;
        private final ExternalWorkspaceRetirementService service;
        private final ExternalWorkspaceRetirementService retirement;
        private final RuntimeProvisionRequest placement;

        Fixture(DataSource source) throws Exception {
            ManagedSchema.initialize(source);
            jdbc = new ManagedSchemaJdbcTemplate(source);
            var manager = new DataSourceTransactionManager(source);
            var registration = new ExternalStorageRegistrationStore(jdbc, manager);
            new ExternalWorkspaceRegistrationService(registration, new ExternalWorkspaceMaterializationStore(jdbc, manager))
                    .ensureEphemeralRegistered("tenant", "owner", "register",
                            new EphemeralWorkspaceRegistration("provider", "workspace", "/var/lib/managed-workspace", 1),
                            "Personal");
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            placement = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                    "/var/lib/managed-workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"),
                    null, "external-workspace", "workspace");
            provider = new ExternalWorkspaceProvisioner(mock(ExternalRuntimeClient.class), registration, "provider",
                    Duration.ofSeconds(1));
            service = new ExternalWorkspaceRetirementService(jdbc, manager, bindings, registration,
                    new JdbcManagedWorkspaceRegistry(jdbc), null, new ObjectMapper().findAndRegisterModules());
            // Only this service's own storage lookup can name a durable row; the
            // gateway the real host receives rejects the binding first.
            var recovery = mock(ExternalWorkspaceRecoveryGateway.class);
            doAnswer(invocation -> {
                provider.validateTerminalOriginal(invocation.getArgument(0));
                return null;
            }).when(recovery).validateExternalTerminalOriginal(any());
            retirement = new ExternalWorkspaceRetirementService(jdbc, manager, bindings, registration,
                    new JdbcManagedWorkspaceRegistry(jdbc), recovery, new ObjectMapper().findAndRegisterModules());
        }

        RuntimeBindingRecord originalIn(RuntimeBindingRecord.State state) throws Exception {
            RuntimeBindingRecord record = bindings.claimOperation(bindings.findOrCreate(placement).getBindingId(),
                    "initial", Duration.ofMinutes(1));
            var handle = provider.ensureResource(placement, record.getProvisionSeed(), null).toCompletableFuture().get();
            Instant now = Instant.now();
            RuntimeBindingRecord live = bindings.compareAndSet(record,
                    record.withResourceHandle(handle, now).withState(state, null, now));
            return bindings.releaseOperation(live.getBindingId(), "initial", live.getOperationGeneration());
        }

        Request request(RuntimeBindingRecord original) {
            return new Request("tenant", "owner", "workspace", 1, original.getBindingId(),
                    original.getGeneration(), original.getVersion(), UUID.randomUUID().toString());
        }
    }
}
