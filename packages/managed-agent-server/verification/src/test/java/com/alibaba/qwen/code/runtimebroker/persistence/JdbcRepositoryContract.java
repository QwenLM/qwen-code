package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ExecutionTakeoverContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;

import javax.sql.DataSource;

import java.math.BigDecimal;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;

import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecordFixtures.withIdentity;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Contract for the JDBC repositories. It is public so that
 * managed-agent-server can also run it against its Flyway schema.
 */
public final class JdbcRepositoryContract {
    private static final Instant START = Instant.parse(
            "2026-09-20T00:00:00.123Z");
    private static final Instant HEALTH = Instant.parse(
            "2026-09-20T00:00:30.456Z");

    private JdbcRepositoryContract() {
    }

    /**
     * Runs the contract. {@code prefix} namespaces every row it writes, so a
     * shared database needs a prefix that no earlier run used.
     */
    public static void verify(DataSource dataSource, String prefix)
            throws Exception {
        verifySchema(dataSource);
        verifyBinding(dataSource, prefix);
        verifyActiveProvisionRequests(dataSource, prefix);
        verifyProvisionerKindRoundTrip(dataSource, prefix);
        verifySeedCiphertextIsImmutable(dataSource, prefix);
        verifySession(dataSource, prefix);
        verifyExecution(dataSource, prefix);
        verifyExecutionFences(dataSource, prefix);
        verifyExecutionForgeries(dataSource, prefix);
        verifyFencedAbandonment(dataSource, prefix + "-fenced");
        verifyBackgroundProcesses(dataSource, prefix + "-holds");
        ExecutionTakeoverContract.verify(new JdbcToolExecutionRepository(dataSource), prefix + "-takeover-scan");
        ExecutionTakeoverContract.verifyAdoption(new JdbcToolExecutionRepository(dataSource), prefix + "-adoption");
        verifyLeaseDeadlines(dataSource, prefix);
        RuntimeRecoveryContract.verify(new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource), new JdbcToolExecutionRepository(dataSource),
                prefix + "-recovery");
        RuntimeRecoveryContract.verifyBeginSessionRelease(
                new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                prefix + "-release");
        RuntimeRecoveryContract.verifyUnprovenCapture(
                new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                prefix + "-capture");
    }

    /** Writes the pre-recovery schema directly, without using new repositories. */
    public static RuntimeProvisionRequest writeLegacyRows(DataSource source, String prefix) throws SQLException {
        RuntimeScope scope = scope(prefix + "-tenant");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, prefix + "-harness", "legacy");
        Map<String, Object> placement = new LinkedHashMap<>();
        placement.put("tenant_id", scope.getTenantId());
        placement.put("workspace_id", scope.getWorkspaceId());
        placement.put("workspace_generation", scope.getWorkspaceGeneration());
        placement.put("canonical_cwd", scope.getCanonicalCwd());
        placement.put("capability_digest", scope.getCapabilityDigest());
        placement.put("isolation_class", scope.getIsolationClass());
        Map<String, Object> slot = new LinkedHashMap<>(placement);
        slot.put("request_id", JdbcRepositorySupport.requestKey(request));
        slot.put("isolation_key", request.getIsolationKey());
        slot.put("provisioner_kind", request.getProvisionerKind());
        Map<String, Object> binding = new LinkedHashMap<>(slot);
        slot.put("last_generation", 1);
        slot.put("active_binding_id", prefix + "-binding");
        binding.put("binding_id", prefix + "-binding");
        binding.put("scope_id", JdbcRepositorySupport.scopeKey(scope));
        binding.put("runtime_generation", 1);
        binding.put("binding_state", "PROVISIONING");
        binding.put("attestation_generation", 0);
        binding.put("drain_requested", false);
        binding.put("operation_generation", 0);
        binding.put("record_version", 3);
        binding.put("last_active_at", java.sql.Timestamp.from(START));
        Map<String, Object> session = new LinkedHashMap<>(placement);
        session.put("scope_id", JdbcRepositorySupport.scopeKey(scope));
        session.put("runtime_session_id", prefix + "-session");
        session.put("harness_session_id", prefix + "-harness");
        session.put("turn_kind", "bootstrap");
        session.put("binding_id", prefix + "-binding");
        session.put("runtime_generation", 1);
        session.put("session_state", "READY");
        session.put("record_version", 4);
        session.put("last_active_at", java.sql.Timestamp.from(START));
        try (Connection connection = source.getConnection()) {
            insertLegacy(connection, "ma_runtime_slot", slot);
            insertLegacy(connection, "ma_runtime_binding", binding);
            insertLegacy(connection, "ma_runtime_session", session);
            for (String state : List.of("PREPARED", "UNKNOWN", "SETTLED")) {
                String id = prefix + "-" + state;
                Map<String, Object> execution = new LinkedHashMap<>();
                execution.put("execution_call_id", id);
                execution.put("idempotency_key", id + "-key");
                execution.put("binding_id", prefix + "-binding");
                execution.put("runtime_generation", 1);
                execution.put("harness_session_id", prefix + "-harness");
                execution.put("runtime_session_id", prefix + "-session");
                execution.put("turn_id", "turn");
                execution.put("tool_call_id", "call");
                execution.put("request_digest", "digest");
                execution.put("reference_json", com.alibaba.fastjson2.JSON.toJSONString(Map.of(
                        "sessionId", prefix + "-session", "promptId", "turn", "callId", "call", "argsDigest", "digest")));
                execution.put("execution_state", state);
                execution.put("last_sequence", 2);
                execution.put("cancel_requested", false);
                execution.put("dispatch_generation", 0);
                execution.put("record_version", 5);
                if ("SETTLED".equals(state)) {
                    execution.put("execution_status", "success");
                    execution.put("result_json", "{\"executionStatus\":\"success\"}");
                    execution.put("settled_at", java.sql.Timestamp.from(START));
                }
                insertLegacy(connection, "ma_tool_execution", execution);
            }
        }
        return request;
    }

    private static void insertLegacy(Connection connection, String table, Map<String, Object> values)
            throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO " + table + " ("
                + String.join(",", values.keySet()) + ") VALUES ("
                + String.join(",", java.util.Collections.nCopies(values.size(), "?")) + ")")) {
            int index = 1;
            for (Object value : values.values()) {
                statement.setObject(index++, value);
            }
            statement.executeUpdate();
        }
    }

    // Every claim and renewal must persist a whole-second deadline that is
    // at least the configured duration after the precise database clock.
    private static void verifyLeaseDeadlines(DataSource dataSource,
            String prefix) throws Exception {
        Duration lease = Duration.ofMinutes(30);
        JdbcRuntimeBindingRepository bindings =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix), () -> prefix + "-deadline-binding");
        String bindingId = bindings.findOrCreate(new RuntimeProvisionRequest(
                scope(prefix + "-deadline-tenant"), prefix + "-isolation",
                "local-process")).getBindingId();
        Instant before = preciseNow(dataSource);
        RuntimeBindingRecord claimed = bindings.claimOperation(bindingId,
                prefix + "-deadline-owner", lease);
        assertLeaseDeadline(before, lease, claimed.getOperationLeaseUntil());
        before = preciseNow(dataSource);
        RuntimeBindingRecord renewed = bindings.renewOperation(bindingId,
                prefix + "-deadline-owner",
                claimed.getOperationGeneration(), lease);
        assertLeaseDeadline(before, lease, renewed.getOperationLeaseUntil());

        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(dataSource);
        String executionId = executions.findOrCreate(execution(
                prefix + "-deadline-execution",
                prefix + "-deadline-idempotency",
                prefix + "-deadline-digest")).getExecutionCallId();
        before = preciseNow(dataSource);
        ToolExecutionRecord dispatched = executions.claimDispatch(
                executionId, prefix + "-deadline-dispatcher", lease);
        assertLeaseDeadline(before, lease, dispatched.getDispatchLeaseUntil());
        before = preciseNow(dataSource);
        ToolExecutionRecord renewedDispatch = executions.renewDispatch(
                executionId, prefix + "-deadline-dispatcher",
                dispatched.getDispatchGeneration(), lease);
        assertLeaseDeadline(before, lease,
                renewedDispatch.getDispatchLeaseUntil());
    }

    private static Instant preciseNow(DataSource dataSource)
            throws SQLException {
        try (Connection connection = dataSource.getConnection()) {
            return JdbcRepositorySupport.databaseNowPrecise(connection);
        }
    }

    private static void assertLeaseDeadline(Instant before, Duration lease,
            Instant deadline) {
        assertEquals(0, deadline.getNano(), () -> deadline
                + " is not a whole second");
        assertFalse(deadline.isBefore(before.plus(lease)), () -> deadline
                + " is shorter than " + lease + " after " + before);
    }

    private static void verifySchema(DataSource dataSource) {
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
    }

    private static void verifyBinding(DataSource dataSource, String prefix)
            throws Exception {
        RuntimeScope scope = scope(prefix + "-tenant");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                prefix + "-isolation", "local-process");
        SecretProtector protector = protector(prefix);
        AtomicInteger firstIds = new AtomicInteger();
        AtomicInteger secondIds = new AtomicInteger();
        JdbcRuntimeBindingRepository first =
                new JdbcRuntimeBindingRepository(dataSource, protector,
                        () -> prefix + "-binding-a-"
                                + firstIds.incrementAndGet());
        JdbcRuntimeBindingRepository second =
                new JdbcRuntimeBindingRepository(dataSource, protector,
                        () -> prefix + "-binding-b-"
                                + secondIds.incrementAndGet());

        assertNull(first.findLatestForRequest(request));
        List<RuntimeBindingRecord> created = invokeConcurrently(32,
                index -> (index % 2 == 0 ? first : second)
                        .findOrCreate(request));
        Set<String> bindingIds = created.stream()
                .map(RuntimeBindingRecord::getBindingId)
                .collect(Collectors.toSet());
        assertEquals(1, bindingIds.size());
        assertEquals(Set.of(1L), created.stream()
                .map(RuntimeBindingRecord::getGeneration)
                .collect(Collectors.toSet()));
        assertEquals(1, created.stream()
                .map(RuntimeBindingRecord::getProvisionSeed)
                .collect(Collectors.toSet()).size());
        String bindingId = bindingIds.iterator().next();
        assertThrows(IllegalArgumentException.class,
                () -> first.claimOperation(bindingId, prefix + "-owner-a",
                        Duration.ofNanos(1)));

        RuntimeBindingRecord ownerA = first.claimOperation(bindingId,
                prefix + "-owner-a", Duration.ofMinutes(30));
        assertNotNull(ownerA);
        assertEquals(1, ownerA.getOperationGeneration());
        RuntimeBindingRecord renewedA = first.renewOperation(bindingId,
                prefix + "-owner-a", ownerA.getOperationGeneration(),
                Duration.ofMinutes(30));
        assertEquals(ownerA.getOperationGeneration(),
                renewedA.getOperationGeneration());
        assertEquals(ownerA.getVersion() + 1, renewedA.getVersion());
        assertNull(second.claimOperation(bindingId, prefix + "-owner-b",
                Duration.ofMinutes(30)));
        expire(dataSource, "ma_runtime_binding",
                "operation_lease_until", "binding_id", bindingId);

        RuntimeBindingRecord ownerB = second.claimOperation(bindingId,
                prefix + "-owner-b", Duration.ofMinutes(30));
        assertEquals(2, ownerB.getOperationGeneration());
        assertNull(first.renewOperation(bindingId, prefix + "-owner-a",
                ownerA.getOperationGeneration(), Duration.ofMinutes(30)));
        RuntimeBindingRecord renewedB = second.renewOperation(bindingId,
                prefix + "-owner-b", ownerB.getOperationGeneration(),
                Duration.ofMinutes(30));
        assertNull(first.compareAndSet(ownerA,
                ownerA.withDrainRequested(true, START)));

        RuntimeProvisionSeed seed = renewedB.getProvisionSeed();
        assertNotNull(seed);
        RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:4096"), seed.getToken(),
                seed.getLeaseId(), seed.getEpoch());
        RuntimeResourceHandle handle = new RuntimeResourceHandle(
                "local-process", 1, Map.of("pid", 42,
                        "generationDirectory", "/runtime/generation"));
        RuntimeBindingRecord ready = second.compareAndSet(renewedB,
                renewedB.withResourceHandle(handle, START)
                        .withAttestation(lease, handle, START, START));
        RuntimeBindingRecord healthy = second.compareAndSet(ready,
                ready.withLastHealthAt(HEALTH, START)
                        .withDrainRequested(true, START));
        RuntimeBindingRecord persistedReady = first.findById(bindingId);
        assertTrue(persistedReady.isDrainRequested());
        assertEquals(HEALTH, persistedReady.getLastHealthAt());
        assertEquals(seed.getToken(),
                persistedReady.getLease().getToken());
        assertEquals(seed, persistedReady.getProvisionSeed());
        assertEquals(handle, persistedReady.getResourceHandle());
        assertEquals(1, persistedReady.getAttestationGeneration());
        assertEquals(START, persistedReady.getLastReconciledAt());
        assertSeedEncrypted(dataSource, bindingId, seed.getToken());
        RuntimeBindingRecord released = second.compareAndSet(healthy,
                healthy.withState(RuntimeBindingRecord.State.RELEASED, lease,
                        START));
        assertFalse(released.isActive());
        assertNull(first.findActive(request));
        assertEquals(released.getBindingId(), first.findLatestForRequest(request).getBindingId());
        assertEquals(RuntimeBindingRecord.State.RELEASED, first.findLatestForRequest(request).getState());

        RuntimeBindingRecord next = first.findOrCreate(request);
        assertEquals(2, next.getGeneration());
        assertEquals(next.getBindingId(), second.findLatestForRequest(request).getBindingId());
        assertTrue(next.isActive());
        JdbcRuntimeBindingRepository reconstructed =
                new JdbcRuntimeBindingRepository(dataSource, protector);
        assertEquals(next.getBindingId(), reconstructed.findActive(request)
                .getBindingId());

        RuntimeBindingRecord claimedNext = first.claimOperation(
                next.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(claimedNext);
        assertNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-b",
                claimedNext.getOperationGeneration()));
        assertNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-a",
                claimedNext.getOperationGeneration() + 1));
        RuntimeBindingRecord stillClaimed = first.findById(
                next.getBindingId());
        assertEquals(claimedNext.getOperationOwner(),
                stillClaimed.getOperationOwner());
        assertEquals(claimedNext.getOperationGeneration(),
                stillClaimed.getOperationGeneration());
        assertEquals(claimedNext.getOperationLeaseUntil(),
                stillClaimed.getOperationLeaseUntil());
        assertEquals(claimedNext.getVersion(), stillClaimed.getVersion());
        assertNotNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-a",
                claimedNext.getOperationGeneration()));
        assertNull(first.findById(next.getBindingId()).getOperationOwner());
        assertNotNull(second.claimOperation(next.getBindingId(),
                prefix + "-owner-b", Duration.ofMinutes(30)));
        assertNotNull(second.releaseOperation(next.getBindingId(),
                prefix + "-owner-b",
                claimedNext.getOperationGeneration() + 1));

        RuntimeScope otherScope = scope(prefix + "-other-tenant");
        RuntimeProvisionRequest otherRequest = new RuntimeProvisionRequest(
                otherScope, prefix + "-isolation");
        RuntimeBindingRecord other = second.findOrCreate(otherRequest);
        assertFalse(next.getBindingId().equals(other.getBindingId()));
        assertEquals(List.of(next.getBindingId()), first
                .findActiveByIsolationKey(scope, prefix + "-isolation")
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(other.getBindingId()), first
                .findActiveByIsolationKey(otherScope,
                        prefix + "-isolation")
                .stream().map(RuntimeBindingRecord::getBindingId).toList());

        RuntimeBindingRecord forged = released.withState(
                RuntimeBindingRecord.State.READY, lease, START);
        assertThrows(IllegalArgumentException.class,
                () -> second.compareAndSet(forged,
                        forged.withDrainRequested(true, START)));

        RuntimeBindingRecord legacy = first.findOrCreate(otherRequest);
        RuntimeBindingRecord legacyClaim = first.claimOperation(
                legacy.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(legacyClaim);
        RuntimeLease legacyLease = new RuntimeLease(prefix + "-legacy",
                URI.create("http://127.0.0.1:4097"), prefix + "-legacy-token",
                prefix + "-legacy-lease", 1);
        RuntimeBindingRecord legacyReady = first.compareAndSet(legacyClaim,
                legacyClaim.withState(RuntimeBindingRecord.State.READY,
                        legacyLease, START));
        assertNotNull(legacyReady);
        assertNull(legacyReady.getProvisionSeed());
        assertEquals(prefix + "-legacy-token", first
                .findById(legacy.getBindingId()).getLease().getToken());
        assertLegacyTokenEncrypted(dataSource, legacy.getBindingId(),
                prefix + "-legacy-token");
    }

    private static void verifyProvisionerKindRoundTrip(DataSource dataSource,
            String prefix) {
        String provisionerKind = "0123456789".repeat(20);
        assertEquals(200, provisionerKind.length());
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope(prefix + "-kind-tenant"), prefix + "-kind-isolation",
                provisionerKind);
        JdbcRuntimeBindingRepository repository =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix));

        RuntimeBindingRecord created = repository.findOrCreate(request);
        assertEquals(provisionerKind,
                created.getRequest().getProvisionerKind());
        RuntimeBindingRecord active = repository.findActive(request);
        assertEquals(created.getBindingId(), active.getBindingId());
        assertEquals(provisionerKind,
                active.getRequest().getProvisionerKind());
    }

    private static void verifySeedCiphertextIsImmutable(
            DataSource dataSource, String prefix) throws Exception {
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope(prefix + "-seed-tenant"), prefix + "-seed-isolation",
                "local-process");
        AtomicInteger ids = new AtomicInteger();
        JdbcRuntimeBindingRepository repository =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix),
                        () -> prefix + "-seed-binding-"
                                + ids.incrementAndGet());
        RuntimeBindingRecord created = repository.findOrCreate(request);
        assertNotNull(created.getProvisionSeed());
        String stored = seedCiphertext(dataSource, created.getBindingId());
        assertNotNull(stored);

        RuntimeBindingRecord claimed = repository.claimOperation(
                created.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(claimed);
        assertNotNull(repository.renewOperation(created.getBindingId(),
                prefix + "-owner-a", claimed.getOperationGeneration(),
                Duration.ofMinutes(30)));

        assertEquals(stored, seedCiphertext(dataSource,
                created.getBindingId()));
    }

    private static String seedCiphertext(DataSource dataSource,
            String bindingId) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT provision_seed_ciphertext "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                return result.getString(1);
            }
        }
    }

    private static void assertLegacyTokenEncrypted(DataSource dataSource,
            String bindingId, String token) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT runtime_credential_ciphertext, "
                                + "runtime_credential_key_id "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                assertNotNull(result.getString(1));
                assertFalse(result.getString(1).contains(token));
                assertNotNull(result.getString(2));
            }
        }
    }

    private static void verifySession(DataSource dataSource, String prefix)
            throws Exception {
        JdbcRuntimeSessionRepository first =
                new JdbcRuntimeSessionRepository(dataSource);
        JdbcRuntimeSessionRepository second =
                new JdbcRuntimeSessionRepository(dataSource);
        RuntimeScope scope = scope(prefix + "-session-tenant");
        RuntimeSession session = new RuntimeSession(prefix + "-harness",
                prefix + "-session", "bootstrap", scope);
        RuntimeSessionRecord candidate = new RuntimeSessionRecord(session,
                prefix + "-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);

        List<RuntimeSessionRecord> created = invokeConcurrently(16,
                index -> (index % 2 == 0 ? first : second)
                        .findOrCreate(candidate));
        assertEquals(Set.of(prefix + "-session-binding"), created.stream()
                .map(RuntimeSessionRecord::getBindingId)
                .collect(Collectors.toSet()));
        assertEquals(1, first.countActiveByBinding(
                prefix + "-session-binding", 1));

        RuntimeSessionRecord conflicting = new RuntimeSessionRecord(
                new RuntimeSession(prefix + "-different-harness",
                        prefix + "-session", "bootstrap", scope),
                prefix + "-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(conflicting));

        RuntimeScope otherScope = scope(prefix + "-session-other-tenant");
        RuntimeSessionRecord other = new RuntimeSessionRecord(
                new RuntimeSession(prefix + "-harness",
                        prefix + "-session", "bootstrap", otherScope),
                prefix + "-other-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);
        assertEquals(other.getBindingId(), second.findOrCreate(other)
                .getBindingId());
        assertEquals(candidate.getBindingId(), second.findById(scope,
                prefix + "-session").getBindingId());
        assertEquals(other.getBindingId(), first.findById(otherScope,
                prefix + "-session").getBindingId());

        RuntimeSessionRecord released = second.compareAndSet(candidate,
                candidate.withState(RuntimeSessionRecord.State.RELEASED,
                        START));
        assertEquals(0, first.countActiveByBinding(
                prefix + "-session-binding", 1));
        RuntimeSessionRecord forged = released.withState(
                RuntimeSessionRecord.State.READY, START);
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(forged,
                        forged.withState(
                                RuntimeSessionRecord.State.RELEASING,
                                START)));
    }

    private static RuntimeScope scope(String tenant) {
        return new RuntimeScope(tenant, "workspace", "generation",
                "/workspace", "capability", "session");
    }

    /**
     * The durable scan that rediscovers hold rows after a Broker restart
     * carries both hold families (#13889 review R1-47). Paging one row at a
     * time also pins the cursor rule: a page whose rows are all settled
     * non-hold rows must advance, or the scan stops before the other
     * family.
     */
    private static void verifyBackgroundProcesses(DataSource dataSource,
            String prefix) {
        var bindings = new JdbcRuntimeBindingRepository(dataSource,
                protector(prefix));
        var sessions = new JdbcRuntimeSessionRepository(dataSource);
        var executions = new JdbcToolExecutionRepository(dataSource);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, prefix);
        String shell = admitHoldRow(bindings, sessions, executions, fixture,
                "shell", "background_v3_process", false);
        String monitor = admitHoldRow(bindings, sessions, executions, fixture,
                "monitor", "background_v3_monitor", false);
        for (int index = 0; index < 3; index++) {
            admitHoldRow(bindings, sessions, executions, fixture,
                    "settled-" + index, "background_v3_process", true);
        }
        // A PREPARED non-hold row survives the SQL state window but not the
        // family filter, so a page can be fully filtered at the row level
        // (#13930 R1-47 verification).
        fixture.prepare("filler-4");
        java.util.Set<String> found = new java.util.LinkedHashSet<>();
        String after = null;
        for (int page = 0; page < 20; page++) {
            List<ToolExecutionRecord> batch = executions
                    .findBackgroundProcesses(fixture.session, after, 1);
            if (batch.isEmpty()) {
                break;
            }
            assertEquals(1, batch.size());
            found.add(batch.getFirst().getExecutionCallId());
            after = batch.getFirst().getExecutionCallId();
        }
        assertEquals(Set.of(shell, monitor), found);
    }

    private static String admitHoldRow(RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions,
            RuntimeRecoveryContract.Fixture fixture, String suffix,
            String dispatchMode, boolean settle) {
        ToolExecutionRecord invocation = fixture.prepare(suffix);
        executions.settlePrepared(invocation,
                Map.of("state", "exited", "executionStatus", "success"),
                Instant.now());
        String harness = fixture.session.getSession().getHarnessSessionId();
        String runtime = fixture.session.getRuntimeSessionId();
        String processId = invocation.getExecutionCallId() + ":process";
        ToolExecutionRecord process = ToolExecutionRecord.prepared(processId,
                processId, fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), harness, runtime, "turn",
                suffix, "digest",
                Map.of("dispatchMode", dispatchMode, "processOf",
                        invocation.getExecutionCallId(), "sessionId", runtime,
                        "promptId", "turn", "callId", suffix,
                        "argsDigest", "digest"));
        ToolExecutionRecord admitted = bindings.admitExecution(sessions,
                executions, process);
        if (settle) {
            executions.settlePrepared(admitted,
                    Map.of("state", "exited", "executionStatus", "success"),
                    Instant.now());
        }
        return processId;
    }

    private static SecretProtector protector(String prefix) {
        byte[] key = new byte[32];
        byte[] source = prefix.getBytes(java.nio.charset.StandardCharsets
                .UTF_8);
        for (int index = 0; index < key.length; index++) {
            key[index] = source[index % source.length];
        }
        return new AesGcmSecretProtector(prefix + "-key", key);
    }

    private static void assertSeedEncrypted(DataSource dataSource,
            String bindingId, String token) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT provision_seed_ciphertext, credential_key_id "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                assertNotNull(result.getString(1));
                assertFalse(result.getString(1).contains(token));
                assertNotNull(result.getString(2));
            }
        }
    }

    private static void verifyExecution(DataSource dataSource, String prefix)
            throws Exception {
        JdbcToolExecutionRepository first =
                new JdbcToolExecutionRepository(dataSource);
        JdbcToolExecutionRepository second =
                new JdbcToolExecutionRepository(dataSource);
        String idempotencyKey = prefix + "-idempotency";

        List<ToolExecutionRecord> created = invokeConcurrently(32,
                index -> (index % 2 == 0 ? first : second).findOrCreate(
                        execution(prefix + "-execution-" + index,
                                idempotencyKey, prefix + "-digest")));
        Set<String> executionIds = created.stream()
                .map(ToolExecutionRecord::getExecutionCallId)
                .collect(Collectors.toSet());
        assertEquals(1, executionIds.size());
        String executionId = executionIds.iterator().next();
        assertThrows(IllegalArgumentException.class,
                () -> first.claimDispatch(executionId,
                        prefix + "-dispatcher-a", Duration.ofNanos(1)));

        ToolExecutionRecord ownerA = first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        assertEquals(1, ownerA.getDispatchGeneration());
        ToolExecutionRecord reclaimedA = first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        assertEquals(ownerA.getDispatchGeneration(),
                reclaimedA.getDispatchGeneration());
        assertEquals(ownerA.getVersion(), reclaimedA.getVersion());
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord stillOwnedByA = second.findByExecutionCallId(
                executionId);
        assertEquals(ToolExecutionRecord.State.DISPATCHING,
                stillOwnedByA.getState());
        assertEquals(ownerA.getVersion(), stillOwnedByA.getVersion());
        ToolExecutionRecord renewedA = first.renewDispatch(executionId,
                prefix + "-dispatcher-a", ownerA.getDispatchGeneration(),
                Duration.ofMinutes(30));
        assertEquals(ownerA.getDispatchGeneration(),
                renewedA.getDispatchGeneration());
        assertEquals(ownerA.getVersion() + 1, renewedA.getVersion());
        ToolExecutionRecord executing = first.compareAndSet(renewedA,
                renewedA.withState(ToolExecutionRecord.State.EXECUTING,
                        false),
                prefix + "-dispatcher-a",
                renewedA.getDispatchGeneration());
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(executing,
                        executing.withState(
                                ToolExecutionRecord.State.PREPARED, false),
                        prefix + "-dispatcher-a",
                        executing.getDispatchGeneration()));
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(executing,
                        executing.withState(
                                ToolExecutionRecord.State.DISPATCHING,
                                false),
                        prefix + "-dispatcher-a",
                        executing.getDispatchGeneration()));
        ToolExecutionRecord staleVersion = executing.withVersion(
                executing.getVersion() - 1);
        assertNull(first.compareAndSet(staleVersion, staleVersion,
                prefix + "-dispatcher-a",
                executing.getDispatchGeneration()));
        assertNull(first.compareAndSet(executing,
                executing.withState(ToolExecutionRecord.State.EXECUTING,
                        false),
                prefix + "-dispatcher-b",
                executing.getDispatchGeneration()));
        ToolExecutionRecord cancelling = second.requestCancel(executionId,
                executing.getVersion());
        assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                cancelling.getState());
        assertNull(second.requestCancel(executionId,
                cancelling.getVersion() - 1));
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        assertTrue(second.hasActiveByRuntimeSession(
                prefix + "-runtime-session"));
        assertFalse(second.hasActiveByRuntimeSession(
                prefix + "-other-runtime-session"));
        assertTrue(second.hasActiveByBinding(prefix + "-binding", 1));
        assertFalse(second.hasActiveByBinding(prefix + "-other-binding", 1));
        assertFalse(second.hasActiveByBinding(prefix + "-binding", 2));
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id", executionId);

        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord unknown = second.findByExecutionCallId(
                executionId);
        assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
        assertEquals(prefix + "-dispatcher-a", unknown.getDispatchOwner());
        assertTrue(unknown.isCancelRequested());
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        assertNull(first.renewDispatch(executionId,
                prefix + "-dispatcher-a", ownerA.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.compareAndSet(cancelling,
                cancelling.withResult(result("error"), 1, START),
                prefix + "-dispatcher-a",
                cancelling.getDispatchGeneration()));
        Map<String, Object> result = result("cancelled");
        ToolExecutionRecord settled = second.resolveUnknown(unknown, result,
                START);
        assertEquals(result, settled.getResult());
        assertFalse(first.hasActiveByRuntimeSession(
                prefix + "-runtime-session"));
        assertFalse(first.hasActiveByBinding(prefix + "-binding", 1));
        assertNull(first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(1)));

        JdbcToolExecutionRepository reconstructed =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord restored = reconstructed
                .findByExecutionCallId(executionId);
        assertEquals("cancelled", restored.getExecutionStatus());
        assertEquals(result, restored.getResult());
        assertEquals(executionId, reconstructed.findByIdempotencyKey(
                idempotencyKey).getExecutionCallId());
        ToolExecutionRecord changed = execution(prefix + "-changed",
                idempotencyKey, prefix + "-changed-digest");
        ToolExecutionRecord original = reconstructed.findOrCreate(changed);
        assertEquals(executionId, original.getExecutionCallId());
        assertFalse(original.sameRequest(changed));

        String lowercaseId = prefix + "-case-execution";
        String uppercaseId = prefix + "-CASE-EXECUTION";
        ToolExecutionRecord lowercase = first.findOrCreate(execution(
                lowercaseId, prefix + "-case-lower-idempotency",
                prefix + "-case-lower-digest"));
        ToolExecutionRecord uppercase = first.findOrCreate(execution(
                uppercaseId, prefix + "-case-upper-idempotency",
                prefix + "-case-upper-digest"));
        assertEquals(lowercaseId, lowercase.getExecutionCallId());
        assertEquals(uppercaseId, uppercase.getExecutionCallId());
        assertEquals(lowercaseId, second.findByExecutionCallId(lowercaseId)
                .getExecutionCallId());
        assertEquals(uppercaseId, second.findByExecutionCallId(uppercaseId)
                .getExecutionCallId());

        String typesKey = prefix + "-types-idempotency";
        Map<String, Object> typedReference = new LinkedHashMap<>();
        typedReference.put("sessionId", prefix + "-types-runtime-session");
        typedReference.put("promptId", prefix + "-types-turn");
        typedReference.put("callId", prefix + "-types-tool");
        typedReference.put("argsDigest", prefix + "-types-digest");
        typedReference.put("attempt", 1L);
        typedReference.put("note", null);
        typedReference.put("schema", Map.of("$ref", "$"));
        Map<String, Object> jsonLdReference = new LinkedHashMap<>();
        jsonLdReference.put("@type", List.of("Product", "Thing"));
        jsonLdReference.put("name", "widget");
        typedReference.put("jsonLd", jsonLdReference);
        Map<String, Object> untypedReference = new LinkedHashMap<>();
        untypedReference.put("@type", null);
        untypedReference.put("name", "widget");
        typedReference.put("untyped", untypedReference);
        typedReference.put("scale",
                new BigDecimal("1.2345678901234567890123E+30"));
        typedReference.put("fraction",
                new BigDecimal("0." + "1".repeat(2048)));
        typedReference.put("ratio", 162544.13f);
        typedReference.put("weight", -1363683.0538119469d);
        // Numbers nested in a map or a list come back as other subtypes too,
        // and a null list item must survive the round trip.
        typedReference.put("nested", Map.of("attempt", 1L));
        typedReference.put("list", Arrays.asList(1L, null, "x"));
        for (Number nonFinite : List.of(Double.NaN,
                Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY,
                Float.NaN, Float.POSITIVE_INFINITY,
                Float.NEGATIVE_INFINITY)) {
            Map<String, Object> invalidReference = new LinkedHashMap<>(
                    typedReference);
            invalidReference.put("attempt", nonFinite);
            assertThrows(IllegalArgumentException.class,
                    () -> ToolExecutionRecord.prepared(
                            prefix + "-invalid-types-execution", typesKey,
                            prefix + "-types-binding", 1,
                            prefix + "-types-harness",
                            prefix + "-types-runtime-session",
                            prefix + "-types-turn", prefix + "-types-tool",
                            prefix + "-types-digest", invalidReference));
        }
        Map<String, Object> unreadableReference = new LinkedHashMap<>(
                typedReference);
        unreadableReference.put("fraction",
                new BigDecimal("0." + "1".repeat(2049)));
        assertThrows(IllegalArgumentException.class,
                () -> ToolExecutionRecord.prepared(
                        prefix + "-unreadable-types-execution",
                        prefix + "-unreadable-types-idempotency",
                        prefix + "-types-binding", 1,
                        prefix + "-types-harness",
                        prefix + "-types-runtime-session",
                        prefix + "-types-turn", prefix + "-types-tool",
                        prefix + "-types-digest", unreadableReference));
        ToolExecutionRecord typedCandidate = ToolExecutionRecord.prepared(
                prefix + "-types-execution", typesKey,
                prefix + "-types-binding", 1, prefix + "-types-harness",
                prefix + "-types-runtime-session", prefix + "-types-turn",
                prefix + "-types-tool", prefix + "-types-digest",
                typedReference);
        assertTrue(first.findOrCreate(typedCandidate)
                .sameRequest(typedCandidate));
        JdbcToolExecutionRepository rereader =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord reread = rereader.findByIdempotencyKey(typesKey);
        assertTrue(reread.sameRequest(typedCandidate));
        List<?> list = (List<?>) reread.getReference().get("list");
        assertEquals(3, list.size());
        assertNull(list.get(1));
        Map<String, Object> changedReference = new LinkedHashMap<>(
                typedReference);
        changedReference.put("attempt", 2L);
        assertFalse(reread.sameRequest(ToolExecutionRecord.prepared(
                prefix + "-types-execution-2", typesKey,
                prefix + "-types-binding", 1, prefix + "-types-harness",
                prefix + "-types-runtime-session", prefix + "-types-turn",
                prefix + "-types-tool", prefix + "-types-digest",
                changedReference)));
        // Key sets, nulls, and list lengths count as well: an extra or a
        // renamed null-valued key, a value in place of null, or a longer
        // list makes a different request.
        Map<String, Object> extraKey = new LinkedHashMap<>(typedReference);
        extraKey.put("extra", null);
        Map<String, Object> renamedKey = new LinkedHashMap<>(typedReference);
        renamedKey.remove("note");
        renamedKey.put("renamed", null);
        Map<String, Object> filledNull = new LinkedHashMap<>(typedReference);
        filledNull.put("note", "x");
        Map<String, Object> longerList = new LinkedHashMap<>(typedReference);
        longerList.put("list", Arrays.asList(1L, null, "x", "y"));
        Map<String, Map<String, Object>> reshapes = new LinkedHashMap<>();
        reshapes.put("extra key", extraKey);
        reshapes.put("renamed key", renamedKey);
        reshapes.put("filled null", filledNull);
        reshapes.put("longer list", longerList);
        for (Map.Entry<String, Map<String, Object>> reshaped
                : reshapes.entrySet()) {
            assertFalse(reread.sameRequest(ToolExecutionRecord.prepared(
                    prefix + "-types-execution-2", typesKey,
                    prefix + "-types-binding", 1, prefix + "-types-harness",
                    prefix + "-types-runtime-session",
                    prefix + "-types-turn", prefix + "-types-tool",
                    prefix + "-types-digest", reshaped.getValue())),
                    reshaped.getKey());
        }
        ToolExecutionRecord typedClaim = rereader.claimDispatch(
                typedCandidate.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        Map<String, Object> typedResult = new LinkedHashMap<>();
        typedResult.put("executionStatus", "success");
        typedResult.put("durationMs", 12L);
        typedResult.put("copied", Map.of("$ref", "$.executionStatus"));
        typedResult.put("external", Map.of("$ref",
                "./common.yaml#/components/schemas/Error"));
        typedResult.put("jsonLd", jsonLdReference);
        typedResult.put("untyped", untypedReference);
        typedResult.put("limit", new BigDecimal("1E+400"));
        typedResult.put("fraction",
                new BigDecimal("0." + "1".repeat(2048)));
        Map<String, Object> unreadableResult = new LinkedHashMap<>(
                typedResult);
        unreadableResult.put("fraction",
                new BigDecimal("0." + "1".repeat(2049)));
        assertThrows(IllegalArgumentException.class,
                () -> typedClaim.withResult(unreadableResult, 1, START));
        ToolExecutionRecord typedSettled = rereader.compareAndSet(typedClaim,
                typedClaim.withResult(typedResult, 1, START),
                prefix + "-dispatcher-a",
                typedClaim.getDispatchGeneration());
        assertEquals("success", typedSettled.getExecutionStatus());
        JdbcToolExecutionRepository restoredReader =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord typedRestored = restoredReader
                .findByExecutionCallId(typedCandidate.getExecutionCallId());
        assertTrue(BrokerValues.sameJsonMap(typedResult,
                typedRestored.getResult()));
        assertTrue(typedRestored.sameRequest(typedCandidate));

        String takeoverKey = prefix + "-takeover-idempotency";
        ToolExecutionRecord takeoverCreated = first.findOrCreate(execution(
                prefix + "-takeover-execution", takeoverKey,
                prefix + "-takeover-digest"));
        ToolExecutionRecord firstClaim = first.claimDispatch(
                takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id",
                takeoverCreated.getExecutionCallId());
        // A snapshot carrying the same (expired) lease as the stored row
        // passes sameDispatch, so only the live-lease fence rejects it.
        ToolExecutionRecord expiredSnapshot = firstClaim.withDispatch(
                prefix + "-dispatcher-a",
                Instant.parse("2000-01-01T00:00:00Z"),
                firstClaim.getDispatchGeneration(),
                ToolExecutionRecord.State.DISPATCHING);
        assertNull(first.compareAndSet(expiredSnapshot,
                expiredSnapshot.withState(
                        ToolExecutionRecord.State.EXECUTING, false),
                prefix + "-dispatcher-a",
                expiredSnapshot.getDispatchGeneration()));
        ToolExecutionRecord secondClaim = second.claimDispatch(
                takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30));
        assertEquals(2, secondClaim.getDispatchGeneration());
        assertNull(first.renewDispatch(takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", firstClaim.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.renewDispatch(takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-a",
                secondClaim.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.compareAndSet(secondClaim,
                secondClaim.withResult(result("error"), 0, START),
                prefix + "-dispatcher-a",
                firstClaim.getDispatchGeneration()));
        ToolExecutionRecord takeoverSettled = second.compareAndSet(
                secondClaim,
                secondClaim.withResult(result("success"), 0, START),
                prefix + "-dispatcher-b",
                secondClaim.getDispatchGeneration());
        assertEquals("success", takeoverSettled.getExecutionStatus());

        String executingKey = prefix + "-executing-idempotency";
        ToolExecutionRecord executingCreated = first.findOrCreate(execution(
                prefix + "-executing-execution", executingKey,
                prefix + "-executing-digest"));
        ToolExecutionRecord executingClaim = first.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        ToolExecutionRecord rawExecuting = first.compareAndSet(
                executingClaim,
                executingClaim.withState(
                        ToolExecutionRecord.State.EXECUTING, false),
                prefix + "-dispatcher-a",
                executingClaim.getDispatchGeneration());
        ToolExecutionRecord liveExecuting = second.findByExecutionCallId(
                executingCreated.getExecutionCallId());
        ToolExecutionRecord executingReclaim = first.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(45));
        assertEquals(liveExecuting.getVersion(),
                executingReclaim.getVersion());
        assertEquals(liveExecuting.getDispatchLeaseUntil(),
                executingReclaim.getDispatchLeaseUntil());
        assertNull(second.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord stillExecuting = second.findByExecutionCallId(
                executingCreated.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.EXECUTING,
                stillExecuting.getState());
        assertEquals(liveExecuting.getVersion(),
                stillExecuting.getVersion());
        assertEquals(liveExecuting.getDispatchOwner(),
                stillExecuting.getDispatchOwner());
        assertEquals(liveExecuting.getDispatchLeaseUntil(),
                stillExecuting.getDispatchLeaseUntil());
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id",
                executingCreated.getExecutionCallId());
        assertNull(second.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord executingUnknown = second
                .findByExecutionCallId(
                        executingCreated.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                executingUnknown.getState());
        assertFalse(executingUnknown.isCancelRequested());
        assertNull(first.compareAndSet(rawExecuting,
                rawExecuting.withResult(result("error"), 1, START),
                prefix + "-dispatcher-a",
                rawExecuting.getDispatchGeneration()));
        ToolExecutionRecord executingResolved = second.resolveUnknown(
                executingUnknown, result("cancelled"), START);
        assertEquals("cancelled",
                executingResolved.getExecutionStatus());

        String reportedKey = prefix + "-reported-idempotency";
        ToolExecutionRecord reported = first.findOrCreate(execution(
                prefix + "-reported-execution", reportedKey,
                prefix + "-reported-digest"));
        ToolExecutionRecord reportedClaim = first.claimDispatch(
                reported.getExecutionCallId(), prefix + "-dispatcher-a",
                Duration.ofMinutes(30));
        ToolExecutionRecord handedOver = reportedClaim.withDispatch(
                prefix + "-dispatcher-b",
                reportedClaim.getDispatchLeaseUntil(),
                reportedClaim.getDispatchGeneration(),
                reportedClaim.getState());
        // Only claimDispatch moves a claim; a compareAndSet replacement must
        // repeat it.
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(reportedClaim, handedOver,
                        prefix + "-dispatcher-a",
                        reportedClaim.getDispatchGeneration()));
        ToolExecutionRecord nextGeneration = reportedClaim.withDispatch(
                prefix + "-dispatcher-a",
                reportedClaim.getDispatchLeaseUntil(),
                reportedClaim.getDispatchGeneration() + 1,
                reportedClaim.getState());
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(reportedClaim, nextGeneration,
                        prefix + "-dispatcher-a",
                        reportedClaim.getDispatchGeneration()));
        ToolExecutionRecord reportedUnknown = first.compareAndSet(
                reportedClaim, reportedClaim.withUnknown(),
                prefix + "-dispatcher-a",
                reportedClaim.getDispatchGeneration());
        // The claim is still live, yet only resolveUnknown settles UNKNOWN.
        assertNull(first.compareAndSet(reportedUnknown,
                reportedUnknown.withResult(result("success"), 0, START),
                prefix + "-dispatcher-a",
                reportedUnknown.getDispatchGeneration()));
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                second.findByExecutionCallId(
                        reported.getExecutionCallId()).getState());
        // A cancel records the intent without settling UNKNOWN, and its
        // version bump invalidates a recovery snapshot taken before it.
        ToolExecutionRecord reportedCancel = first.requestCancel(
                reported.getExecutionCallId(), reportedUnknown.getVersion());
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                reportedCancel.getState());
        assertTrue(reportedCancel.isCancelRequested());
        assertEquals(reportedUnknown.getVersion() + 1,
                reportedCancel.getVersion());
        assertNull(second.resolveUnknown(reportedUnknown,
                result("cancelled"), START));
        assertEquals("cancelled", second.resolveUnknown(reportedCancel,
                result("cancelled"), START).getExecutionStatus());

        String preparedKey = prefix + "-prepared-idempotency";
        ToolExecutionRecord prepared = first.findOrCreate(execution(
                prefix + "-prepared-execution", preparedKey,
                prefix + "-prepared-digest"));
        assertTrue(first.hasActiveByRuntimeSession(
                prefix + "-prepared-runtime-session"));
        ToolExecutionRecord preparedCancelled = second.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        assertEquals(ToolExecutionRecord.State.SETTLED,
                preparedCancelled.getState());
        assertEquals("cancelled", preparedCancelled.getExecutionStatus());
        assertFalse(second.hasActiveByRuntimeSession(
                prefix + "-prepared-runtime-session"));
        assertNull(second.claimDispatch(prepared.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30)));

        ToolExecutionRecord v3 = first.findOrCreate(ToolExecutionRecord.prepared(
                prefix + "-v3-execution", prefix + "-v3-idempotency", prefix + "-v3-binding", 1,
                prefix + "-v3-harness", prefix + "-v3-runtime", prefix + "-v3-turn", prefix + "-v3-call", "outer-digest",
                Map.of("sessionId", prefix + "-v3-runtime", "promptId", prefix + "-v3-turn", "callId", prefix + "-v3-call",
                        "runtimeProtocol", 3, "inputDigest", "b".repeat(64), "argsDigest", "outer-digest")));
        second.requestCancel(v3.getExecutionCallId(), v3.getVersion());
        ToolExecutionRecord v3Restored = reconstructed.findByExecutionCallId(v3.getExecutionCallId());
        assertEquals("not_started", v3Restored.getExecutionStatus());
        assertEquals(3, v3Restored.getReference().get("runtimeProtocol"));
        assertEquals("b".repeat(64), v3Restored.getReference().get("inputDigest"));
        assertTrue(v3Restored.getResult().containsKey("capture"));
        assertNull(v3Restored.getResult().get("capture"));

        String stickyKey = prefix + "-sticky-idempotency";
        ToolExecutionRecord sticky = first.findOrCreate(execution(
                prefix + "-sticky-execution", stickyKey,
                prefix + "-sticky-digest"));
        ToolExecutionRecord stickyClaim = first.claimDispatch(
                sticky.getExecutionCallId(), prefix + "-dispatcher-a",
                Duration.ofMinutes(30));
        ToolExecutionRecord stickyFlagged = first.requestCancel(
                sticky.getExecutionCallId(), stickyClaim.getVersion());
        assertTrue(stickyFlagged.isCancelRequested());
        ToolExecutionRecord stickyForged = stickyFlagged.withState(
                ToolExecutionRecord.State.DISPATCHING, false);
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(stickyForged, stickyForged,
                        prefix + "-dispatcher-a",
                        stickyForged.getDispatchGeneration()));

        // Forge a session-identity near-match: the full-id comparison must
        // still exclude a row whose stored session differs from the queried
        // one, even by a trailing space.
        tamper(dataSource, "runtime_session_id", "execution_call_id",
                sticky.getExecutionCallId(),
                prefix + "-collision-runtime-session ");
        assertFalse(first.hasActiveByRuntimeSession(
                prefix + "-collision-runtime-session"));
    }

    private static void verifyExecutionFences(DataSource dataSource,
            String prefix) throws Exception {
        JdbcToolExecutionRepository first =
                new JdbcToolExecutionRepository(dataSource);
        JdbcToolExecutionRepository second =
                new JdbcToolExecutionRepository(dataSource);
        String owner = prefix + "-dispatcher-a";

        // Dispatchers racing through two instances: the row lock lets exactly
        // one of them claim a fresh execution. A missing row lock only shows up
        // when two claims interleave, so the race is repeated; with few CPUs
        // a single round rarely interleaves.
        for (int round = 0; round < 40; round++) {
            String raced = first.findOrCreate(execution(
                    prefix + "-race-execution-" + round,
                    prefix + "-race-" + round + "-idempotency",
                    prefix + "-race-digest")).getExecutionCallId();
            List<ToolExecutionRecord> claims = invokeConcurrently(32,
                    index -> (index % 2 == 0 ? first : second).claimDispatch(
                            raced, prefix + "-racer-" + index,
                            Duration.ofMinutes(30)));
            assertEquals(1, claims.stream().filter(Objects::nonNull)
                    .count(), "round " + round);
        }

        // The same owner id re-claims after its lease lapsed; a writer still
        // holding generation 1 is refused even after re-reading the row.
        String zombie = first.findOrCreate(execution(
                prefix + "-zombie-execution", prefix + "-zombie-idempotency",
                prefix + "-zombie-digest")).getExecutionCallId();
        ToolExecutionRecord generationOne = first.claimDispatch(zombie, owner,
                Duration.ofMinutes(30));
        expire(dataSource, "ma_tool_execution", "dispatch_lease_until",
                "execution_call_id", zombie);
        assertNull(first.renewDispatch(zombie, owner,
                generationOne.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        ToolExecutionRecord generationTwo = second.claimDispatch(zombie,
                owner, Duration.ofMinutes(30));
        assertEquals(2, generationTwo.getDispatchGeneration());
        ToolExecutionRecord fresh = first.findByExecutionCallId(zombie);
        assertNull(first.compareAndSet(fresh,
                fresh.withState(ToolExecutionRecord.State.EXECUTING, false),
                owner, generationOne.getDispatchGeneration()));

        // A settled result is final, also for the owner that wrote it.
        ToolExecutionRecord settled = second.compareAndSet(generationTwo,
                generationTwo.withResult(result("success"), 0, START), owner,
                2);
        assertEquals(generationTwo.getVersion() + 1,
                first.findByExecutionCallId(zombie).getVersion());
        assertNull(second.compareAndSet(settled,
                settled.withResult(result("error"), 0, START), owner, 2));
        assertNull(second.requestCancel(zombie, settled.getVersion()));
        assertNull(second.renewDispatch(zombie, owner, 2,
                Duration.ofMinutes(30)));
        assertNull(second.resolveUnknown(first.findByExecutionCallId(zombie),
                result("cancelled"), START));

        // An owner that parks its own call in UNKNOWN keeps the claim, yet
        // only resolveUnknown at the current version leaves that state.
        String parked = first.findOrCreate(execution(
                prefix + "-parked-execution", prefix + "-parked-idempotency",
                prefix + "-parked-digest")).getExecutionCallId();
        ToolExecutionRecord parkedClaim = first.claimDispatch(parked, owner,
                Duration.ofMinutes(30));
        ToolExecutionRecord requested = first.requestCancel(parked,
                parkedClaim.getVersion());
        assertEquals(requested.getVersion(),
                first.requestCancel(parked, requested.getVersion())
                        .getVersion());
        ToolExecutionRecord unknown = first.compareAndSet(requested,
                requested.withUnknown(), owner, 1);
        // Unlike the reported execution in verifyExecution, this UNKNOWN
        // record carries a cancellation request; its owner still cannot
        // settle it.
        assertNull(first.compareAndSet(unknown,
                unknown.withResult(result("success"), 0, START), owner, 1));
        assertNull(first.renewDispatch(parked, owner, 1,
                Duration.ofMinutes(30)));
        assertNull(second.resolveUnknown(
                unknown.withVersion(unknown.getVersion() - 1),
                result("cancelled"), START));
        assertEquals("cancelled", second.resolveUnknown(unknown,
                result("cancelled"), START).getExecutionStatus());

        // Only a fresh PREPARED candidate is inserted, and an executionCallId
        // that belongs to another request is refused loudly.
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(zombie,
                        prefix + "-reused-idempotency",
                        prefix + "-reused-digest")));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-versioned-execution",
                        prefix + "-versioned-idempotency",
                        prefix + "-versioned-digest").withVersion(1)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-stated-execution",
                        prefix + "-stated-idempotency",
                        prefix + "-stated-digest").withState(
                                ToolExecutionRecord.State.EXECUTING, false)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-sequenced-execution",
                        prefix + "-sequenced-idempotency",
                        prefix + "-sequenced-digest")
                        .withResult(result("success"), 1, START)
                        .withState(ToolExecutionRecord.State.PREPARED,
                                false)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-claimed-execution",
                        prefix + "-claimed-idempotency",
                        prefix + "-claimed-digest").withDispatch(owner, START,
                                1, ToolExecutionRecord.State.PREPARED)));
    }

    private static void verifyExecutionForgeries(DataSource dataSource,
            String prefix) throws Exception {
        JdbcToolExecutionRepository repository =
                new JdbcToolExecutionRepository(dataSource);
        String owner = prefix + "-dispatcher-a";
        String key = prefix + "-forged-idempotency";
        String id = repository.findOrCreate(execution(
                prefix + "-forged-execution", key, prefix + "-forged-digest"))
                .getExecutionCallId();
        ToolExecutionRecord claim = repository.claimDispatch(id, owner,
                Duration.ofMinutes(30));
        long generation = claim.getDispatchGeneration();

        // A snapshot at the stored version, owner, and generation must also
        // match the stored identity, reference, and lease.
        ToolExecutionRecord otherDigest = execution(id, key,
                prefix + "-other-digest").withDispatch(owner,
                        claim.getDispatchLeaseUntil(), generation,
                        claim.getState()).withVersion(claim.getVersion());
        Map<String, Object> extraReference = new LinkedHashMap<>(
                claim.getReference());
        extraReference.put("extra", null);
        ToolExecutionRecord otherReference = ToolExecutionRecord.prepared(id,
                key, claim.getBindingId(), claim.getRuntimeGeneration(),
                claim.getHarnessSessionId(),
                claim.getRuntimeSessionId(), claim.getTurnId(),
                claim.getToolCallId(), claim.getRequestDigest(),
                extraReference).withDispatch(owner,
                        claim.getDispatchLeaseUntil(), generation,
                        claim.getState()).withVersion(claim.getVersion());
        ToolExecutionRecord longerLease = claim.withDispatch(owner,
                claim.getDispatchLeaseUntil().plus(Duration.ofDays(1)),
                generation, claim.getState());
        Map<String, ToolExecutionRecord> forgeries = new LinkedHashMap<>();
        forgeries.put("digest", otherDigest);
        forgeries.put("reference", otherReference);
        forgeries.put("key", withIdentity(claim, prefix + "-other-key",
                claim.getBindingId(), claim.getRuntimeGeneration(),
                claim.getHarnessSessionId()));
        forgeries.put("binding", withIdentity(claim, key,
                prefix + "-other-binding", claim.getRuntimeGeneration(),
                claim.getHarnessSessionId()));
        forgeries.put("runtime generation", withIdentity(claim, key,
                claim.getBindingId(), claim.getRuntimeGeneration() + 1,
                claim.getHarnessSessionId()));
        forgeries.put("harness", withIdentity(claim, key,
                claim.getBindingId(), claim.getRuntimeGeneration(),
                prefix + "-other-harness"));
        forgeries.put("lease", longerLease);
        for (Map.Entry<String, ToolExecutionRecord> forged
                : forgeries.entrySet()) {
            assertNull(repository.compareAndSet(forged.getValue(),
                    forged.getValue().withState(
                            ToolExecutionRecord.State.EXECUTING, false),
                    owner, generation), forged.getKey());
        }

        // A replacement keeps the snapshot's identity, claim, and version,
        // and its result sequence never moves backwards.
        ToolExecutionRecord executing = claim.withState(
                ToolExecutionRecord.State.EXECUTING, false);
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, otherDigest.withState(
                        ToolExecutionRecord.State.EXECUTING, false), owner,
                        generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, longerLease.withState(
                        ToolExecutionRecord.State.EXECUTING, false), owner,
                        generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, executing.withVersion(
                        claim.getVersion() + 1), owner, generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim.withResult(
                        result("success"), 1, START), executing, owner,
                        generation));

        ToolExecutionRecord unknown = repository.compareAndSet(claim,
                claim.withUnknown(), owner, generation);
        assertNull(repository.resolveUnknown(execution(id, key,
                prefix + "-other-digest").withVersion(unknown.getVersion()),
                result("cancelled"), START));

        // H2 compares trailing spaces exactly, but MySQL's utf8mb4_bin is
        // PAD SPACE. A folded SQL match must trip the Java identity guard;
        // an exact database miss returns null. Neither path returns the
        // tampered row.
        boolean padSpace;
        try (Connection connection = dataSource.getConnection()) {
            padSpace = !"H2".equals(connection.getMetaData().getDatabaseProductName());
        }
        String keyedKey = prefix + "-keyed-idempotency";
        repository.findOrCreate(execution(
                prefix + "-keyed-execution", keyedKey,
                prefix + "-keyed-digest"));
        tamper(dataSource, "idempotency_key", "execution_call_id",
                prefix + "-keyed-execution", keyedKey + " ");
        if (padSpace) {
            assertEquals("Tool idempotency hash collision",
                    assertThrows(IllegalStateException.class,
                            () -> repository.findByIdempotencyKey(keyedKey))
                            .getMessage());
        } else {
            assertNull(repository.findByIdempotencyKey(keyedKey));
        }
        String indexedId = prefix + "-indexed-execution";
        repository.findOrCreate(execution(
                indexedId,
                prefix + "-indexed-idempotency",
                prefix + "-indexed-digest"));
        tamper(dataSource, "execution_call_id", "execution_call_id",
                indexedId, indexedId + " ");
        if (padSpace) {
            assertEquals("Tool execution-call hash collision",
                    assertThrows(IllegalStateException.class,
                            () -> repository.findByExecutionCallId(indexedId))
                            .getMessage());
        } else {
            assertNull(repository.findByExecutionCallId(indexedId));
        }
        // The runtime-session tamper must stay admissible (no trailing space):
        // reading the record validates it before the reference guard runs. A
        // valid identity that disagrees with the reference still trips the
        // guard, and the raw exact lookup now finds the active row under it.
        tamper(dataSource, "runtime_session_id", "execution_call_id", id,
                prefix + "-other-session");
        assertEquals("reference identity does not match execution identity",
                assertThrows(IllegalArgumentException.class,
                        () -> repository.findByExecutionCallId(id))
                        .getMessage());
        assertTrue(repository.hasActiveByRuntimeSession(
                prefix + "-other-session"));
    }

    private static void verifyFencedAbandonment(DataSource dataSource, String prefix) {
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord prepared = executions.findOrCreate(
                execution(prefix + "-execution", prefix + "-idempotency", prefix + "-digest"));
        assertNull(executions.abandonFenced(prepared, "evidence", START));
        ToolExecutionRecord claimed = executions.claimDispatch(
                prepared.getExecutionCallId(), prefix + "-dispatcher", Duration.ofMinutes(30));
        assertNull(executions.abandonFenced(claimed, "evidence", START));
        ToolExecutionRecord unknown = executions.compareAndSet(claimed, claimed.withUnknown(),
                prefix + "-dispatcher", claimed.getDispatchGeneration());
        ToolExecutionRecord cancelled = executions.requestCancel(
                unknown.getExecutionCallId(), unknown.getVersion());
        assertNull(executions.abandonFenced(unknown, "evidence", START));
        assertTrue(executions.hasActiveByRuntimeSession(prefix + "-runtime-session"));

        assertNotNull(executions.abandonFenced(cancelled, "evidence", START));

        ToolExecutionRecord abandoned = executions.findByExecutionCallId(prepared.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.ABANDONED, abandoned.getState());
        assertEquals("evidence", abandoned.getLossEvidenceId());
        assertEquals(START, abandoned.getAbandonedAt());
        assertEquals(cancelled.getVersion() + 1, abandoned.getVersion());
        assertTrue(abandoned.isCancelRequested());
        assertNull(abandoned.getResult());
        assertFalse(executions.hasActiveByRuntimeSession(prefix + "-runtime-session"));
        assertFalse(executions.hasActiveByBinding(prefix + "-binding", 1));
        assertNull(executions.abandonFenced(abandoned, "other", START));
        assertNull(executions.resolveUnknown(abandoned, result("success"), START));
    }

    private static ToolExecutionRecord execution(String executionCallId,
            String idempotencyKey, String digest) {
        String prefix = idempotencyKey.substring(0,
                idempotencyKey.length() - "-idempotency".length());
        return ToolExecutionRecord.prepared(executionCallId, idempotencyKey,
                prefix + "-binding", 1, prefix + "-harness",
                prefix + "-runtime-session", prefix + "-turn",
                prefix + "-tool", digest,
                Map.of("sessionId", prefix + "-runtime-session",
                        "promptId", prefix + "-turn", "callId",
                        prefix + "-tool", "argsDigest", digest));
    }

    private static void verifyActiveProvisionRequests(DataSource dataSource, String prefix) {
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(dataSource, protector(prefix));
        RuntimeScope activeScope = scope(prefix + "-apr");
        RuntimeScope failedScope = scope(prefix + "-aprf");
        RuntimeBindingRecord active = bindings.findOrCreate(
                new RuntimeProvisionRequest(activeScope, prefix + "-apr-a", "external-scratch"));
        RuntimeBindingRecord released = bindings.findOrCreate(
                new RuntimeProvisionRequest(activeScope, prefix + "-apr-r", "external-scratch"));
        RuntimeBindingRecord failed = bindings.findOrCreate(
                new RuntimeProvisionRequest(failedScope, prefix + "-apr-f", "external-scratch"));

        RuntimeBindingRecord claimedReleased = bindings.claimOperation(
                released.getBindingId(), "owner", Duration.ofMinutes(1));
        assertNotNull(bindings.compareAndSet(claimedReleased,
                claimedReleased.withState(RuntimeBindingRecord.State.RELEASED, null, HEALTH)));
        RuntimeBindingRecord claimedFailed = bindings.claimOperation(
                failed.getBindingId(), "owner", Duration.ofMinutes(1));
        assertNotNull(bindings.compareAndSet(claimedFailed,
                claimedFailed.withState(RuntimeBindingRecord.State.FAILED, null, HEALTH)));

        Map<String, String> found = bindings.findActiveProvisionRequests(List.of(
                active.getBindingId(), released.getBindingId(), failed.getBindingId(), prefix + "-apr-missing"));
        assertEquals(Map.of(active.getBindingId(), active.getProvisionSeed().getProvisionRequestId()), found);
    }

    private static Map<String, Object> result(String status) {
        return Map.of("executionStatus", status, "output",
                List.of("durable", "result"));
    }

    private static void expire(DataSource dataSource, String table,
            String leaseColumn, String idColumn, String id)
            throws SQLException {
        String sql = "UPDATE " + table + " SET " + leaseColumn
                + " = ? WHERE " + idColumn + " = ?";
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        sql)) {
            JdbcRepositorySupport.setInstant(statement, 1,
                    Instant.parse("2000-01-01T00:00:00Z"));
            statement.setString(2, id);
            assertEquals(1, statement.executeUpdate());
        }
    }

    private static void tamper(DataSource dataSource, String column,
            String selectorColumn, String selectorValue, String value) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "UPDATE ma_tool_execution SET " + column
                                + " = ? WHERE " + selectorColumn + " = ?")) {
            statement.setString(1, value);
            statement.setString(2, selectorValue);
            assertEquals(1, statement.executeUpdate());
        }
    }

    private static <T> List<T> invokeConcurrently(int count,
            IndexedOperation<T> operation) throws Exception {
        ExecutorService executor = Executors.newFixedThreadPool(8);
        try {
            List<Callable<T>> operations = new ArrayList<>();
            for (int index = 0; index < count; index++) {
                int current = index;
                operations.add(() -> operation.run(current));
            }
            List<Future<T>> futures = executor.invokeAll(operations);
            List<T> results = new ArrayList<>();
            for (Future<T> future : futures) {
                results.add(future.get());
            }
            return results;
        } finally {
            executor.shutdownNow();
        }
    }

    @FunctionalInterface
    private interface IndexedOperation<T> {
        public T run(int index) throws Exception;
    }
}
