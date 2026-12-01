package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import javax.sql.DataSource;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExternalWorkspaceOwnershipTest {
    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcWorkspaceExecutionStore ownership;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private ExternalStorageRegistrationStore registrations;
    private RuntimeBindingRecord binding;
    private RuntimeSessionRecord session;
    private ContextBinding context;

    DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-owner-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
    }

    @BeforeEach
    void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        registrations.registerExternalStorage("tenant", "register", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 7),
                new ExternalStorageRegistration.StorageAlias("workspace", "/aliases/workspace", "/remote/workspace")));
        new ExternalWorkspaceMaterializationStore(jdbc, manager).materialize("tenant", "workspace", "Name", "actor", "materialize");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                + " VALUES ('tenant', 'harness', 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, 'actor')",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1");
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("owner-test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
        prepareBinding("session", "harness", "runtime-session");
    }

    /** The attested binding and its first READY Runtime Session, for either isolation class. */
    private void prepareBinding(String isolationClass, String isolationKey, String runtimeSessionId) throws Exception {
        prepareBinding(isolationClass, isolationKey, runtimeSessionId, WorkspaceExecutionProfile.CAPABILITY_DIGEST);
    }

    private void prepareBinding(String isolationClass, String isolationKey, String runtimeSessionId,
            String capabilityDigest) throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/remote/workspace",
                capabilityDigest, isolationClass);
        var request = new RuntimeProvisionRequest(scope, isolationKey, ExternalWorkspaceProvisioner.KIND, "workspace");
        var created = bindings.findOrCreate(request);
        created = bindings.claimOperation(created.getBindingId(), "provisioner", Duration.ofMinutes(1));
        ExternalRuntimeClient noNetwork = new ExternalRuntimeClient() {
            @Override
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No allocation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No observation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No reattach in ownership fixture"));
            }
        };
        try (var provider = new ExternalWorkspaceProvisioner(noNetwork, registrations, "provider", Duration.ofSeconds(5),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(capabilityDigest) ? "/cache/extensions" : null)) {
            var handle = provider.ensureResource(request, created.getProvisionSeed(), null).toCompletableFuture().get();
            var seed = created.getProvisionSeed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:19219"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            binding = bindings.compareAndSet(created, created.withAttestation(lease, handle, Instant.now(), Instant.now()));
        }
        binding = bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(), binding.getOperationGeneration());
        session = readyMember(runtimeSessionId);
        context = new ContextBinding("tenant", "workspace", 1, "workspace", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
    }

    /** A second READY Runtime Session on the same binding, under the same Harness Session. */
    private RuntimeSessionRecord readyMember(String runtimeSessionId) {
        var member = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", runtimeSessionId,
                "bootstrap", binding.getRequest().getScope()), binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        return sessions.compareAndSet(member, member.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    @Test
    void externalClaimAcceptsAStoredDefinitionWithItsDigest() {
        String agentId = "agent_" + "a".repeat(32);
        jdbc.update("UPDATE ma_session SET agent_id = ?, agent_revision = '1' WHERE session_id = 'harness'", agentId);
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOf(RuntimeBrokerException.class);
        jdbc.update("UPDATE ma_session SET agent_definition_digest = ? WHERE session_id = 'harness'", "b".repeat(64));
        ownership.claim(context, session, binding, bindings);
        ownership.assertHeld(context, session, binding, bindings);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.SHELL_V3, WorkspaceToolProfiles.SHELL_V4})
    void pinnedShellReattachesAndClosesOnlyAfterTheOriginalWorkerStops(String profile) throws Exception {
        var saved = pinSession("agent_" + "a".repeat(32), "b".repeat(64), profile);
        prepareBinding("session", "harness", "extension-runtime", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        when(registry.externalExtensionsAllowed(context)).thenReturn(true);
        ReflectionTestUtils.setField(ownership, "externalAdmission", registry);

        ownership.authorizePassiveAttachment(saved);
        ownership.authorizeExternal(saved, null);
        ownership.claim(context, session, binding, bindings);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        ownership.release(context, session, binding, bindings);
        assertThat(memberStorageKey(session)).isNull();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);

        var restarted = new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()));
        restarted.assertOriginalExternal(context, session, binding, bindings);
        restarted.claim(context, session, binding, bindings);
        restarted.assertHeld(context, session, binding, bindings);
        assertThat(restarted.isHeld(context, session, binding, bindings)).isTrue();
        restarted.release(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        session = bindings.beginSessionRelease(sessions, executions, session);
        assertThatThrownBy(() -> restarted.releaseStopped(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_close_claim_pending"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(new RuntimeDrainReceipt(
                binding.getBindingId(), binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(),
                binding.getResourceHandle(), Instant.now(), "developer-process-group", "process_group")));
        jdbc.update("DELETE FROM ma_workspace_access");
        session = bindings.completeStoppedSessionRelease(sessions, executions, session, binding);
        assertThat(session.getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(restarted.hasHolder(binding)).isFalse();
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_storage_owner").values()).containsOnlyNulls();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void shellRejectsMissingCustomDigestAndDefinitionDigestOnBuiltin(boolean builtin) throws Exception {
        var saved = pinSession(builtin ? "qwen-code" : "agent_" + "a".repeat(32),
                builtin ? "b".repeat(64) : null, WorkspaceToolProfiles.SHELL);
        prepareBinding("session", "harness", "extension-runtime", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        when(registry.externalExtensionsAllowed(context)).thenReturn(true);
        ReflectionTestUtils.setField(ownership, "externalAdmission", registry);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThatThrownBy(() -> ownership.authorizePassiveAttachment(saved)).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> ownership.authorizeExternal(saved, null)).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(memberStorageKey(session)).isNull();
    }

    @Test
    void pinnedShellCannotAcquireAFileOnlyWorker() {
        pinSession("agent_" + "a".repeat(32), "b".repeat(64), WorkspaceToolProfiles.SHELL);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(memberStorageKey(session)).isNull();
    }

    @Test
    void pinnedShellStillRequiresRegistryEligibilityRootSessionOperatorAndCurrentGeneration() throws Exception {
        var saved = pinSession("agent_" + "a".repeat(32), "b".repeat(64), WorkspaceToolProfiles.SHELL);
        prepareBinding("session", "harness", "extension-runtime", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        ReflectionTestUtils.setField(ownership, "externalAdmission", registry);
        assertThatThrownBy(() -> ownership.authorizeExternal(saved, null)).isInstanceOf(RuntimeBrokerException.class);
        when(registry.externalExtensionsAllowed(context)).thenReturn(true);
        ownership.authorizeExternal(saved, null);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> ownership.authorizeExternal(saved, null)).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings)).isInstanceOf(RuntimeBrokerException.class);
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        jdbc.update("UPDATE ma_session SET parent_session_id = 'parent'");
        assertThatThrownBy(() -> ownership.authorizeExternal(saved, null)).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings)).isInstanceOf(RuntimeBrokerException.class);
        jdbc.update("UPDATE ma_session SET parent_session_id = NULL, workspace_generation = 2");
        assertThatThrownBy(() -> ownership.authorizeExternal(saved, null)).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(memberStorageKey(session)).isNull();
    }

    private SessionRecord pinSession(String agentId, String digest, String profile) {
        jdbc.update("UPDATE ma_session SET agent_id = ?, agent_revision = '1', agent_definition_digest = ?,"
                + " tool_profile = ? WHERE session_id = 'harness'", agentId, digest, profile);
        return new SessionRecord("tenant", "harness", agentId, "1", "Pinned", "ACTIVE", null, null,
                0, 0, 0, 1, 1, null, 0, context, "default", profile, digest);
    }

    @Test
    void malformedRegistrationPermanentlyRefusesOwnershipWithoutMutatingHolder() {
        ownership.claim(context, session, binding, bindings);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        String original = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
        for (String encoded : java.util.List.of("not-json", "{}",
                original.replaceFirst("\\{", "{\"extra\":true,"),
                original.replace("\"registrationRevision\":7", "\"registrationRevision\":\"7\""))) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?", encoded);
            assertThatThrownBy(() -> ownership.assertHeld(context, session, binding, bindings))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getStatusCode()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified");
                        assertThat(error.isRetryable()).isFalse();
                    });
            assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        }
    }

    @Test
    void canStopExternalDrainedRequiresCurrentClaimAndQuiescentExecution() {
        ownership.claim(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isTrue();
        executions.findOrCreate(com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.prepared(
                "execution", "tenant", binding.getBindingId(), binding.getGeneration(), "harness",
                session.getRuntimeSessionId(), "turn", "call", "digest", Map.of("sessionId", session.getRuntimeSessionId(),
                        "promptId", "turn", "callId", "call", "argsDigest", "digest")));
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isFalse();
        var stale = binding;
        bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(), binding.getOperationGeneration());
        binding = bindings.claimOperation(binding.getBindingId(), "next-drainer", Duration.ofMinutes(1));
        assertThatThrownBy(() -> ownership.canStopExternalDrained(stale, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
    }

    @Test
    void lostStopEligibilityDoesNotReopenAcquisitionOrBypassActiveExecution() {
        ownership.claim(context, session, binding, bindings);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.LOST, binding.getLease(), Instant.now()));
        assertThat(binding.isDrainRequested()).isFalse();
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isFalse();
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now()));
        assertThat(binding.getDrainReceipt()).isNull();
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isTrue();
        executions.findOrCreate(com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.prepared(
                "execution", "tenant", binding.getBindingId(), binding.getGeneration(), "harness",
                session.getRuntimeSessionId(), "turn", "call", "digest", Map.of("sessionId", session.getRuntimeSessionId(),
                        "promptId", "turn", "callId", "call", "argsDigest", "digest")));
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isFalse();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
    }

    // The workspace-isolated shared profile has no harness session (its
    // isolation key is null by construction), so the stop receipt comes from
    // the storage fence alone: a drained, drain-requested shared binding with
    // no nonterminal execution stops; one with an in-flight execution waits.
    @Test
    void sharedExternalDrainStopsOnTheStorageFenceAlone() throws Exception {
        prepareBinding("workspace", null, "shared-member-1");
        ownership.claim(context, session, binding, bindings);
        var second = readyMember("shared-member-2");
        ownership.claim(context, second, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isFalse();
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", "retire");
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isTrue();
        executions.findOrCreate(com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.prepared(
                "execution", "tenant", binding.getBindingId(), binding.getGeneration(), "harness",
                session.getRuntimeSessionId(), "turn", "call", "digest", Map.of("sessionId", session.getRuntimeSessionId(),
                        "promptId", "turn", "callId", "call", "argsDigest", "digest")));
        assertThat(ownership.canStopExternalDrained(binding, bindings)).isFalse();
        jdbc.update("UPDATE ma_runtime_session SET runtime_generation = runtime_generation - 1 WHERE runtime_session_id = ?",
                second.getRuntimeSessionId());
        assertThatThrownBy(() -> ownership.canStopExternalDrained(binding, bindings))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void lostRetiredReleaseRequiresACommittedReceiptAtBothEntrypoints(boolean throughBroker) {
        prepareLostRetiredHolder();
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        java.util.function.Consumer<RuntimeBindingRecord> release = claim -> {
            if (throughBroker) {
                session = bindings.completeStoppedSessionRelease(sessions, executions, session, claim);
            } else {
                ownership.releaseStopped(context, session, claim, bindings);
            }
        };
        assertThatThrownBy(() -> release.accept(binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_reconciliation_required"));
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        assertThatThrownBy(() -> release.accept(binding.withDrainReceipt(receipt)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_reconciliation_required"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        release.accept(binding);
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id FROM ma_storage_owner").values())
                .containsOnlyNulls();
        assertThat(bindings.findById(binding.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
        if (throughBroker) {
            assertThat(session.getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        }
    }

    @Test
    void lostRetiredReleaseRefusesReplacedAndExpiredOperationClaims() {
        prepareLostRetiredHolder();
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var stale = binding;
        bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(), binding.getOperationGeneration());
        binding = bindings.claimOperation(binding.getBindingId(), "next-drainer", Duration.ofMinutes(1));
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, stale, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("UPDATE ma_runtime_binding SET operation_lease_until = ?", java.sql.Timestamp.from(Instant.now().minusSeconds(1)));
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
    }

    private void prepareLostRetiredHolder() {
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        session = bindings.beginSessionRelease(sessions, executions, session);
        binding = bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.LOST, binding.getLease(), Instant.now()));
    }

    /**
     * Storage retirement is the only admission for a shared binding, and it has to
     * reach the member release: each Session gives up its membership and only the
     * last one clears the shared holder. A blanket shared refusal here strands the
     * provider worker forever, because every retry repeats the same non-retryable
     * 409 — and the retirement service's own path never calls this code, so its
     * green suite does not cover it.
     */
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void sharedRetirementReleasesEveryMemberAndClearsTheHolderOnlyForTheLast(boolean throughBroker) throws Exception {
        prepareBinding("workspace", null, "shared-member-1");
        var first = session;
        var second = readyMember("shared-member-2");
        ownership.claim(context, first, binding, bindings);
        ownership.claim(context, second, binding, bindings);
        assertThat(jdbc.queryForObject("SELECT runtime_session_id FROM ma_storage_owner", String.class)).isNull();
        // drainBinding and completeStoppedSessionRelease admit a shared binding
        // only once its storage is fenced.
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", "retire");
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        first = bindings.beginSessionRelease(sessions, executions, first);
        second = bindings.beginSessionRelease(sessions, executions, second);
        binding = bindings.compareAndSet(binding,
                binding.withState(RuntimeBindingRecord.State.LOST, binding.getLease(), Instant.now()));
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(new RuntimeDrainReceipt(
                binding.getBindingId(), binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(),
                binding.getResourceHandle(), Instant.now())));

        releaseStoppedMember(throughBroker, first);
        assertThat(memberStorageKey(first)).isNull();
        assertThat(memberStorageKey(second)).isNotNull();
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isNotNull();

        releaseStoppedMember(throughBroker, second);
        assertThat(memberStorageKey(second)).isNull();
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_storage_owner").values()).containsOnlyNulls();
    }

    private void releaseStoppedMember(boolean throughBroker, RuntimeSessionRecord member) {
        if (throughBroker) {
            bindings.completeStoppedSessionRelease(sessions, executions, member, binding);
        } else {
            ownership.releaseStopped(context, member, binding, bindings);
        }
    }

    private String memberStorageKey(RuntimeSessionRecord member) {
        return jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?",
                String.class, member.getRuntimeSessionId());
    }

    @Test
    void releaseLostRejectsExternalEvenWithStoppedWriterEvidence() {
        binding = bindings.claimOperation(binding.getBindingId(), "recovery", Duration.ofMinutes(1));
        var seed = binding.getProvisionSeed();
        var handle = binding.getResourceHandle();
        java.util.function.Function<com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence.Fact,
                com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence> evidence = fact ->
                        new com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence("evidence-" + fact, fact,
                                "test-recovery", Instant.now(), "original-host", seed.getProvisionRequestId(),
                                seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
        binding = bindings.compareAndSet(binding, binding.withRecoveryEvidence(
                evidence.apply(com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                evidence.apply(com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED), Instant.now()));
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var member = jdbc.queryForMap("SELECT * FROM ma_runtime_session");
        assertThat(binding.hasStoppedWriters()).isTrue();
        var manager = org.mockito.Mockito.spy(new DataSourceTransactionManager(jdbc.getDataSource()));
        var recovery = new JdbcWorkspaceExecutionStore(jdbc, manager);
        org.mockito.Mockito.clearInvocations(manager);
        assertThatThrownBy(() -> recovery.releaseLost(binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isFalse();
                });
        org.mockito.Mockito.verifyNoInteractions(manager);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_runtime_session")).isEqualTo(member);
    }

    @Test
    void turnHandbackRetainsPhysicalOwnerAndOnlyExactSessionCanReacquire() {
        ownership.claim(context, session, binding, bindings);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(owner).containsEntry("mount_revision", 7L).containsEntry("mount_state", "UNVERIFIED");
        assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage", Long.class)).isZero();
        ownership.release(context, session, binding, bindings);
        assertThat(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session", String.class)).isNull();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        ownership.assertOriginalExternal(context, session, binding, bindings);
        assertThat(new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(jdbc.getDataSource())).hasHolder(binding)).isTrue();
        ownership.claim(context, session, binding, bindings);
        assertThat(ownership.isHeld(context, session, binding, bindings)).isTrue();
        var competitor = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", "competitor", "bootstrap",
                binding.getRequest().getScope()), binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        assertThatThrownBy(() -> ownership.claim(context, competitor, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?",
                owner.get("physical_id"), competitor.getRuntimeSessionId());
        assertThatThrownBy(() -> ownership.assertHeld(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
    }

    @Test
    void idleSameBindingAllowsFollowUpTurnClaimAndDrainsEarlierTurnAcknowledgement() {
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        var nextTurn = sessions.findOrCreate(new RuntimeSessionRecord(
                new RuntimeSession("harness", "turn-2", "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        ownership.claim(context, nextTurn, binding, bindings);
        assertThat(ownership.isHeld(context, nextTurn, binding, bindings)).isTrue();
        assertThat(jdbc.queryForObject("SELECT runtime_session_id FROM ma_storage_owner", String.class))
                .isEqualTo("turn-2");
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        // While a later turn holds storage outside a drain, an earlier turn cannot acknowledge.
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        ownership.release(context, nextTurn, binding, bindings);
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        ownership.assertOriginalExternal(context, nextTurn, binding, bindings);

        // Re-claim nextTurn so it still holds storage when draining begins, matching
        // RuntimeDrainCoordinator's acknowledge-before-release sequence.
        ownership.claim(context, nextTurn, binding, bindings);
        assertThat(ownership.isHeld(context, nextTurn, binding, bindings)).isTrue();
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now()));
        // A READY binding with drainRequested set is not yet DRAINING and must still refuse.
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        binding = bindings.compareAndSet(binding, binding.withState(
                RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        ownership.assertOriginalExternal(context, session, binding, bindings);
        ownership.assertOriginalExternal(context, nextTurn, binding, bindings);
        ownership.release(context, nextTurn, binding, bindings);
        ownership.assertOriginalExternal(context, session, binding, bindings);
        ownership.assertOriginalExternal(context, nextTurn, binding, bindings);

        // If a third session on the same binding erroneously holds storage during drain,
        // requireDrainMembers must refuse earlier-turn acknowledgement.
        String physicalId = jdbc.queryForObject("SELECT physical_id FROM ma_storage_owner", String.class);
        var strayTurn = sessions.findOrCreate(new RuntimeSessionRecord(
                new RuntimeSession("harness", "turn-3", "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        strayTurn = sessions.compareAndSet(strayTurn, strayTurn.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?",
                physicalId, strayTurn.getRuntimeSessionId());
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = ?",
                strayTurn.getRuntimeSessionId());

        // If an earlier turn still erroneously holds membership alongside another owner, fail closed.
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?",
                physicalId, session.getRuntimeSessionId());
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = ?",
                session.getRuntimeSessionId());

        // An empty owner row must still fail closed during drain.
        jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, binding_id = NULL,"
                + " runtime_generation = NULL, runtime_session_id = NULL");
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    @Test
    void unknownAndUnpersistedReceiptRetainOwnerThenExactLiveReceiptClearsOnlyRuntimeColumns() {
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        session = bindings.beginSessionRelease(sessions, executions, session);
        var claim = binding;
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, claim, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("runtime_close_claim_pending");
                    assertThat(error.isRetryable()).isTrue();
                });
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        var unpersisted = binding.withDrainReceipt(receipt);
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, unpersisted, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("runtime_close_claim_pending");
                    assertThat(error.isRetryable()).isTrue();
                });
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        binding = bindings.compareAndSet(binding, unpersisted);
        jdbc.update("DELETE FROM ma_workspace_access");
        ownership.releaseStopped(context, session, binding, bindings);
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id FROM ma_storage_owner").values())
                .containsOnlyNulls();
        assertThat(jdbc.queryForMap("SELECT tenant_id, storage_id, physical_id, mount_root, mount_revision FROM ma_storage_owner"))
                .containsEntry("mount_revision", 7L).containsEntry("mount_root", "/remote/workspace");
        ownership.releaseStopped(context, session, binding, bindings);
    }

    @Test
    void retiredNonHolderBeforeTheHolderDoesNotAbortPhysicalRelease() {
        var nonHolder = retireWithNonHolder();
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var rows = sessions.findByBinding(binding.getBindingId(), binding.getGeneration(), null, 100);
        assertThat(rows).extracting(RuntimeSessionRecord::getRuntimeSessionId)
                .containsExactly(nonHolder.getRuntimeSessionId(), session.getRuntimeSessionId());
        ownership.releaseStopped(context, nonHolder, binding, bindings);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        ownership.releaseStopped(context, session, binding, bindings);
        var released = new java.util.HashMap<>(owner);
        for (String column : java.util.List.of("holder_id", "binding_id", "runtime_generation", "runtime_session_id")) {
            released.put(column, null);
        }
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(released);
        assertThat(bindings.findById(binding.getBindingId()).getDrainReceipt()).isEqualTo(binding.getDrainReceipt());
    }

    @Test
    void retiredNonHolderStillRefusesSplitOrForeignPhysicalMembership() {
        var nonHolder = retireWithNonHolder();
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        for (var invalid : Map.of((String) owner.get("physical_id"), "workspace_busy",
                "foreign-physical-owner", "workspace_close_identity_unverified").entrySet()) {
            jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?",
                    invalid.getKey(), nonHolder.getRuntimeSessionId());
            assertThatThrownBy(() -> ownership.releaseStopped(context, nonHolder, binding, bindings))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, failure -> {
                        assertThat(failure.getCode()).isEqualTo(invalid.getValue());
                        assertThat(failure.isRetryable()).isEqualTo("workspace_busy".equals(invalid.getValue()));
                    });
            assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        }
    }

    private RuntimeSessionRecord retireWithNonHolder() {
        var nonHolder = sessions.findOrCreate(new RuntimeSessionRecord(
                new RuntimeSession("harness", "a-retired", "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        nonHolder = sessions.compareAndSet(nonHolder, nonHolder.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        session = bindings.beginSessionRelease(sessions, executions, session);
        session = bindings.completeSessionRelease(sessions, session);
        nonHolder = bindings.beginSessionRelease(sessions, executions, nonHolder);
        return bindings.completeSessionRelease(sessions, nonHolder);
    }

    @Test
    void retiredHolderRequiresTheCapturedLiveLifecycleClaimAfterReceiptPersistence() {
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        session = bindings.beginSessionRelease(sessions, executions, session);
        session = bindings.completeSessionRelease(sessions, session);
        assertThat(session.getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()))
                .executeWithoutResult(status -> jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<Void>) connection -> {
                    RuntimeAdmissionFences.beginHarnessLifecycle(connection, "tenant", "harness", "lifecycle");
                    return null;
                }));
        jdbc.update("UPDATE ma_session SET status = 'CLOSING'");
        jdbc.update("DELETE FROM ma_workspace_access");
        long now = jdbc.queryForObject("SELECT " + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW, Long.class);
        jdbc.update("UPDATE ma_session_head SET claim_generation = 1, claim_lease_until = ?", now + 60_000);
        java.util.function.LongFunction<RuntimeSessionRecord> captured = generation -> new RuntimeSessionRecord(
                new RuntimeSession(session.getSession().getHarnessSessionId(), session.getRuntimeSessionId(), session.getSession().getTurnKind(),
                        session.getSession().getScope().withLifecycleAuthority(
                                new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("lifecycle", generation))),
                session.getBindingId(), session.getRuntimeGeneration(), session.getState(), session.getVersion(), session.getLastActiveAt());
        var expired = captured.apply(1);
        jdbc.update("UPDATE ma_session_head SET claim_lease_until = ?", now - 1);
        assertThatThrownBy(() -> ownership.releaseStopped(context, expired, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_admission_closed"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(bindings.findById(binding.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
        jdbc.update("UPDATE ma_session_head SET claim_generation = 2, claim_lease_until = ?", now + 60_000);
        assertThatThrownBy(() -> ownership.releaseStopped(context, expired, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_admission_closed"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(bindings.findById(binding.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
        ownership.releaseStopped(context, captured.apply(2), binding, bindings);
        assertThat(ownership.hasHolder(binding)).isFalse();
        assertThat(bindings.findById(binding.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
    }

    @Test
    void lateCleanupCannotClearAfterClaimChangesAndRevokedGrantCannotAcquire() {
        ownership.claim(context, session, binding, bindings);
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThat(ownership.isHeld(context, session, binding, bindings)).isTrue();
        assertThatThrownBy(() -> ownership.assertHeld(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified");
                    assertThat(error.isRetryable()).isFalse();
                });
        ownership.release(context, session, binding, bindings);
        assertThat(ownership.isHeld(context, session, binding, bindings)).isFalse();
        assertThatThrownBy(() -> ownership.claim(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified");
                    assertThat(error.isRetryable()).isFalse();
                });
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));

        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(new RuntimeDrainReceipt(binding.getBindingId(),
                binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now())));
        session = bindings.beginSessionRelease(sessions, executions, session);
        var stale = binding;
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(), binding.getOperationGeneration());
        binding = bindings.claimOperation(binding.getBindingId(), "second", Duration.ofMinutes(1));
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, stale, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("runtime_close_claim_pending");
                    assertThat(error.isRetryable()).isTrue();
                });
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        var releasing = bindings.beginSessionRelease(sessions, executions, session);
        assertThat(bindings.completeStoppedSessionRelease(sessions, executions, releasing, binding).getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(ownership.hasHolder(binding)).isFalse();
    }

    @Test
    void pinnedDefinitionExternalExtensionClaimAndLifecycleRecoveryReclaim() throws Exception {
        String agentId = "agent_" + "c".repeat(32);
        String digest = "d".repeat(64);
        jdbc.update("UPDATE ma_session SET agent_id = ?, agent_revision = '1', agent_definition_digest = NULL,"
                + " tool_profile = 'hosted-workspace-shell/1' WHERE session_id = 'harness'", agentId);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/remote/workspace",
                com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", ExternalWorkspaceProvisioner.KIND, "workspace");
        var created = bindings.findOrCreate(request);
        created = bindings.claimOperation(created.getBindingId(), "provisioner", Duration.ofMinutes(1));
        ExternalRuntimeClient noNetwork = new ExternalRuntimeClient() {
            @Override
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No allocation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No observation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No reattach in ownership fixture"));
            }
        };
        RuntimeBindingRecord extBinding;
        try (var provider = new ExternalWorkspaceProvisioner(noNetwork, registrations, "provider",
                Duration.ofSeconds(5), "/worker/extension-cache")) {
            var handle = provider.ensureResource(request, created.getProvisionSeed(), null).toCompletableFuture().get();
            var seed = created.getProvisionSeed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:19220"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            extBinding = bindings.compareAndSet(created, created.withAttestation(lease, handle, Instant.now(), Instant.now()));
        }
        extBinding = bindings.releaseOperation(extBinding.getBindingId(), extBinding.getOperationOwner(),
                extBinding.getOperationGeneration());
        var extSession = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", "mcp-owner",
                "bootstrap", scope), extBinding.getBindingId(), extBinding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        extSession = sessions.compareAndSet(extSession, extSession.withState(RuntimeSessionRecord.State.READY, Instant.now()));

        var missingDigestBinding = extBinding;
        var missingDigestSession = extSession;
        assertThatThrownBy(() -> ownership.claim(context, missingDigestSession, missingDigestBinding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        jdbc.update("UPDATE ma_session SET agent_definition_digest = ? WHERE session_id = 'harness'", digest);
        ownership.claim(context, extSession, extBinding, bindings);
        ownership.assertHeld(context, extSession, extBinding, bindings);

        new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()))
                .executeWithoutResult(status -> jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<Void>) connection -> {
                    RuntimeAdmissionFences.beginHarnessLifecycle(connection, "tenant", "harness", "close-op");
                    return null;
                }));
        long now = jdbc.queryForObject("SELECT " + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW, Long.class);
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE session_id = 'harness'");
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING', claim_generation = 1, claim_lease_until = ?"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'", now + 60_000);
        var authority = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("close-op", 1);
        var lifecycleSession = new RuntimeSessionRecord(
                new RuntimeSession("harness", "mcp-owner", "bootstrap", scope.withLifecycleAuthority(authority)),
                extSession.getBindingId(), extSession.getRuntimeGeneration(), extSession.getState(),
                extSession.getVersion(), extSession.getLastActiveAt());
        var wrongAuthoritySession = new RuntimeSessionRecord(
                new RuntimeSession("harness", "mcp-owner", "bootstrap",
                        scope.withLifecycleAuthority(new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("close-op", 2))),
                extSession.getBindingId(), extSession.getRuntimeGeneration(), extSession.getState(),
                extSession.getVersion(), extSession.getLastActiveAt());

        assertThat(ownership.isHeld(context, lifecycleSession, extBinding, bindings)).isTrue();
        // Hand back membership while keeping the READY binding, then reclaim with live lifecycle authority.
        ownership.release(context, lifecycleSession, extBinding, bindings);
        assertThat(ownership.isHeld(context, lifecycleSession, extBinding, bindings)).isFalse();
        assertThatThrownBy(() -> ownership.claim(context, missingDigestSession, missingDigestBinding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> ownership.claim(context, wrongAuthoritySession, missingDigestBinding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_admission_closed"));
        ownership.claim(context, lifecycleSession, extBinding, bindings);
        assertThat(ownership.isHeld(context, lifecycleSession, extBinding, bindings)).isTrue();

        // A RELEASING Runtime Session that still holds storage must pass isHeld() during close.
        var releasingSession = bindings.beginSessionRelease(sessions, executions, extSession);
        var releasingLifecycleSession = new RuntimeSessionRecord(
                new RuntimeSession("harness", "mcp-owner", "bootstrap", scope.withLifecycleAuthority(authority)),
                releasingSession.getBindingId(), releasingSession.getRuntimeGeneration(), releasingSession.getState(),
                releasingSession.getVersion(), releasingSession.getLastActiveAt());
        assertThat(releasingLifecycleSession.getState()).isEqualTo(RuntimeSessionRecord.State.RELEASING);
        assertThat(ownership.isHeld(context, releasingLifecycleSession, extBinding, bindings)).isTrue();
        jdbc.update("UPDATE ma_runtime_session SET session_state = 'READY' WHERE runtime_session_id = 'mcp-owner'");

        // A READY binding with drainRequested set must refuse lifecycle-recovery claim.
        var drainRequestedBinding = bindings.claimOperation(extBinding.getBindingId(), "drainer", Duration.ofMinutes(1));
        drainRequestedBinding = bindings.compareAndSet(drainRequestedBinding,
                drainRequestedBinding.withDrainRequested(true, Instant.now()));
        var drainRequested = drainRequestedBinding;
        assertThat(drainRequested.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThatThrownBy(() -> ownership.claim(context, lifecycleSession, drainRequested, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        var drainingBinding = bindings.compareAndSet(drainRequestedBinding,
                drainRequestedBinding.withState(RuntimeBindingRecord.State.DRAINING,
                        drainRequestedBinding.getLease(), Instant.now()));
        var draining = drainingBinding;
        assertThatThrownBy(() -> ownership.claim(context, lifecycleSession, draining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
    }

    @Test
    void sharedExternalRetirementAdmitsDeletedSessionAckAndStoppedReleaseOnlyUnderFencedDrain() throws Exception {
        prepareBinding("workspace", null, "deleted-member");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                + " VALUES ('tenant', 'successor', 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, 'actor')",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1");
        var deletedMember = session;
        ownership.claim(context, deletedMember, binding, bindings);
        ownership.release(context, deletedMember, binding, bindings);
        deletedMember = bindings.beginSessionRelease(sessions, executions, deletedMember);
        deletedMember = bindings.completeSessionRelease(sessions, deletedMember);
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1"
                + " WHERE tenant_id = 'tenant' AND session_id = 'harness'");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'harness', 'harness', 'HARNESS', 'DRAINING', 1, 1)");
        var successor = sessions.findOrCreate(new RuntimeSessionRecord(
                new RuntimeSession("successor", "successor-member", "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        successor = sessions.compareAndSet(successor, successor.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        ownership.claim(context, successor, binding, bindings);

        // Outside active storage-fenced retirement, every external ownership entrypoint rejects the deleted session.
        var readyBinding = binding;
        var deleted = deletedMember;
        for (org.assertj.core.api.ThrowableAssert.ThrowingCallable rejected : java.util.List.<org.assertj.core.api.ThrowableAssert.ThrowingCallable>of(
                () -> ownership.claim(context, deleted, readyBinding, bindings),
                () -> ownership.assertHeld(context, deleted, readyBinding, bindings),
                () -> ownership.isHeld(context, deleted, readyBinding, bindings),
                () -> ownership.release(context, deleted, readyBinding, bindings),
                () -> ownership.assertOriginalExternal(context, deleted, readyBinding, bindings))) {
            assertThatThrownBy(rejected)
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified");
                        assertThat(error.isRetryable()).isFalse();
                    });
        }

        // READY + drainRequested is not yet DRAINING; even with a storage fence, deleted session ack stays refused.
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", "retire");
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now()));
        var readyDraining = binding;
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, readyDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        // DRAINING without a storage fence must still refuse the deleted session.
        binding = bindings.compareAndSet(binding, binding.withState(
                RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL");
        var unfencedDraining = binding;
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, unfencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        // Re-apply the storage fence: drained ack is admitted, while acquiring/active/mismatched/corrupt paths stay refused.
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", "retire");
        var fencedDraining = binding;
        ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings);

        for (org.assertj.core.api.ThrowableAssert.ThrowingCallable stillRejected : java.util.List.<org.assertj.core.api.ThrowableAssert.ThrowingCallable>of(
                () -> ownership.claim(context, deleted, fencedDraining, bindings),
                () -> ownership.assertHeld(context, deleted, fencedDraining, bindings),
                () -> ownership.isHeld(context, deleted, fencedDraining, bindings),
                () -> ownership.release(context, deleted, fencedDraining, bindings))) {
            assertThatThrownBy(stillRejected)
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        }

        var mismatchedContext = new ContextBinding("tenant", "workspace", 2, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        assertThatThrownBy(() -> ownership.assertOriginalExternal(mismatchedContext, deleted, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));

        jdbc.update("UPDATE ma_session SET workspace_generation = 2 WHERE tenant_id = 'tenant' AND session_id = 'harness'");
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("UPDATE ma_session SET workspace_generation = 1 WHERE tenant_id = 'tenant' AND session_id = 'harness'");

        var authority = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("delete-op", 1);
        var authoritySession = new RuntimeSessionRecord(
                new RuntimeSession("harness", deleted.getRuntimeSessionId(), "bootstrap",
                        binding.getRequest().getScope().withLifecycleAuthority(authority)),
                deleted.getBindingId(), deleted.getRuntimeGeneration(), deleted.getState(),
                deleted.getVersion(), deleted.getLastActiveAt());
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, authoritySession, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> ownership.assertOriginalExternal(
                context, deleted, fencedDraining.withLifecycleAuthority(authority), bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        // Corrupt half-deleted ma_session states must fail closed.
        for (String sql : java.util.List.of(
                "UPDATE ma_session SET status = 'ACTIVE', deleted_at = 1, retired_at = 1",
                "UPDATE ma_session SET status = 'DELETED', deleted_at = NULL, retired_at = 1",
                "UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = NULL",
                "UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1, harness_boot_id = 'boot-live'",
                "UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1, harness_event_epoch = 'epoch-live'")) {
            jdbc.update(sql + " WHERE tenant_id = 'tenant' AND session_id = 'harness'");
            assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        }
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1,"
                + " harness_boot_id = NULL, harness_event_epoch = NULL"
                + " WHERE tenant_id = 'tenant' AND session_id = 'harness'");

        // Missing, OPEN, LIFECYCLE_ONLY, or unreclaimed/live ma_session_head rows must fail closed.
        jdbc.update("DELETE FROM ma_session_head WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("INSERT INTO ma_session_head (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'harness', 'harness', 'HARNESS', 'OPEN', 1, 1)");
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("UPDATE ma_session_head SET phase = 'LIFECYCLE_ONLY'"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        for (String corruptHarnessHead : java.util.List.of(
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'ACTIVE'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = NULL, writer_id = 'writer-1'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = NULL, writer_id = NULL, writer_lease_until = 9999999999999",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = NULL, writer_id = NULL, writer_lease_until = NULL,"
                        + " lease_token_hash = '" + "a".repeat(64) + "'")) {
            jdbc.update(corruptHarnessHead + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        }

        // MANAGED_SESSION head: only DRAINING + DELETED + matching workspace + cleared writer/token is admitted.
        jdbc.update("DELETE FROM ma_session_head WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id, head_kind,"
                + " phase, state, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                + " compacted_through_revision, recovery_status, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'workspace', 'harness', 'harness', 'MANAGED_SESSION', 'OPEN', 'ACTIVE',"
                + " 1, 1, 1, 1, 0, 'READY', 1, 1)");
        for (String liveManagedHead : java.util.List.of(
                "UPDATE ma_session_head SET phase = 'OPEN', state = 'ACTIVE', writer_id = NULL, writer_lease_until = NULL, lease_token_hash = NULL",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'ACTIVE'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'SEALED'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'DELETED', writer_id = 'writer-1'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'DELETED', writer_id = NULL, writer_lease_until = 9999999999999",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'DELETED', writer_id = NULL, writer_lease_until = NULL,"
                        + " lease_token_hash = '" + "b".repeat(64) + "'",
                "UPDATE ma_session_head SET phase = 'DRAINING', state = 'DELETED', workspace_id = 'other-workspace',"
                        + " writer_id = NULL, writer_lease_until = NULL, lease_token_hash = NULL")) {
            jdbc.update(liveManagedHead + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        }
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING', state = 'DELETED', workspace_id = 'workspace',"
                + " writer_id = NULL, writer_lease_until = NULL, lease_token_hash = NULL"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
        ownership.assertOriginalExternal(context, deleted, fencedDraining, bindings);

        // A stale claim without a live database lease still fails closed.
        var unownedDraining = bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(),
                binding.getOperationGeneration());
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, unownedDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        binding = bindings.claimOperation(binding.getBindingId(), "drainer-2", Duration.ofMinutes(1));
        var staleDraining = fencedDraining;
        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, deleted, staleDraining, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));

        // Release successor while DRAINING, then verify active drain-requested LOST also admits deleted-session ack and stopped release.
        ownership.release(context, successor, binding, bindings);
        successor = bindings.beginSessionRelease(sessions, executions, successor);
        successor = bindings.completeSessionRelease(sessions, successor);
        binding = bindings.compareAndSet(binding, binding.withState(
                RuntimeBindingRecord.State.LOST, binding.getLease(), Instant.now()));
        ownership.assertOriginalExternal(context, deleted, binding, bindings);

        // Stopped-release also rejects lifecycle authority (on session or claim) and live heads for deleted members.
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        var lostWithReceipt = binding;
        assertThatThrownBy(() -> ownership.releaseStopped(context, authoritySession, lostWithReceipt, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> ownership.releaseStopped(
                context, deleted, lostWithReceipt.withLifecycleAuthority(authority), bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> bindings.completeStoppedSessionRelease(
                sessions, executions, authoritySession, lostWithReceipt))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> bindings.completeStoppedSessionRelease(
                sessions, executions, deleted, lostWithReceipt.withLifecycleAuthority(authority)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE'"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
        assertThatThrownBy(() -> ownership.releaseStopped(context, deleted, lostWithReceipt, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        jdbc.update("UPDATE ma_session_head SET state = 'DELETED'"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");

        // Retired holder cleanup admits the deleted member and clears ma_storage_owner once all members are released.
        ownership.releaseStopped(context, deleted, binding, bindings);
        ownership.releaseStopped(context, successor, binding, bindings);
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_storage_owner").values()).containsOnlyNulls();
    }

    @Test
    void sessionIsolatedDrainStillRejectsDeletedSessionEvenWhenStorageFenced() {
        ownership.claim(context, session, binding, bindings);
        ownership.release(context, session, binding, bindings);
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", "retire");
        binding = bindings.claimOperation(binding.getBindingId(), "drainer", Duration.ofMinutes(1));
        binding = bindings.compareAndSet(binding, binding.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, binding.getLease(), Instant.now()));
        var receipt = new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        binding = bindings.compareAndSet(binding, binding.withDrainReceipt(receipt));
        session = bindings.beginSessionRelease(sessions, executions, session);
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1"
                + " WHERE tenant_id = 'tenant' AND session_id = 'harness'");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'harness', 'harness', 'HARNESS', 'DRAINING', 1, 1)");
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");

        assertThatThrownBy(() -> ownership.assertOriginalExternal(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> ownership.releaseStopped(context, session, binding, bindings))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThatThrownBy(() -> bindings.completeStoppedSessionRelease(sessions, executions, session, binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_close_identity_unverified"));
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
    }
}
