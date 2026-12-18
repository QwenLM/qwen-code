package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.persistence.EphemeralWorkspaceRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class JdbcPlacementGuardTest {
    @Test
    void jdbcMatchesInMemoryStateAndPlacementScopeDecisions() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", "storage", "local-process");
        List<RuntimeProvisionRequest> candidates = List.of(
                request("tenant", "workspace", "/elsewhere", "other-storage", "static"),
                request("tenant", "other-workspace", "/workspace", "other-storage", "static"),
                request("tenant", "other-workspace", "/elsewhere", "storage", "local-process"),
                request("tenant", "other-workspace", "/elsewhere", "other-storage", "local-process"),
                request("other-tenant", "workspace", "/workspace", "storage", "local-process"));
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            for (RuntimeProvisionRequest candidate : candidates) {
                Fixture fixture = new Fixture(false);
                RuntimeBindingRecord history = fixture.history(existing, state, true, false, 0);
                assertAdmissionMatches(fixture, history, candidate);
            }
        }
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            for (String kind : List.of("legacy", "local-process")) {
                for (boolean seeded : List.of(false, true)) {
                    if (state == RuntimeBindingRecord.State.READY && !"legacy".equals(kind)) {
                        continue;
                    }
                    Fixture fixture = new Fixture(false);
                    RuntimeProvisionRequest request = request("tenant", "workspace", "/workspace", null, kind);
                    RuntimeBindingRecord history = fixture.history(request, state, seeded, false, 0);
                    assertAdmissionMatches(fixture, history,
                            request("tenant", "different-workspace", "/different", null, "static"));
                }
            }
        }
    }

    @Test
    void localStartupExceptionEndsAfterLeaseOrAttestation() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", null, "local-process");
        RuntimeProvisionRequest candidate = request("tenant", "other-workspace", "/elsewhere", null, "static");
        for (boolean leased : List.of(false, true)) {
            for (long attestation : List.of(0L, 1L)) {
                Fixture fixture = new Fixture(false);
                RuntimeBindingRecord history = fixture.history(existing,
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED, true, leased, attestation);
                assertAdmissionMatches(fixture, history, candidate);
            }
        }
    }

    @Test
    void managedIdentityComparisonsStayExactWithPermissivePathColumn() throws Exception {
        RuntimeProvisionRequest existing = request("Tenant", "Workspace", "/Workspace", "Storage", "local-process");
        for (RuntimeProvisionRequest candidate : List.of(
                request("tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                request("Tenant", "workspace", "/elsewhere", "different", "local-process"),
                request("Tenant", "different", "/workspace", "different", "local-process"),
                request("Tenant", "different", "/elsewhere", "storage", "local-process"))) {
            Fixture fixture = new Fixture(true);
            RuntimeBindingRecord history = fixture.history(existing, RuntimeBindingRecord.State.LOST, true, false, 0);
            assertAdmissionMatches(fixture, history, candidate);
        }
    }

    @Test
    void incompleteSeedAndLeaseColumnsConservativelyBlockWithoutMappingHistoricalRows() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", null, "local-process");
        RuntimeProvisionRequest candidate = request("tenant", "other", "/elsewhere", null, "static");
        for (String column : List.of("provision_request_id", "provision_seed_ciphertext", "credential_key_id")) {
            Fixture fixture = new Fixture(false);
            fixture.history(existing, RuntimeBindingRecord.State.FAILED, false, false, 0);
            fixture.execute("UPDATE ma_runtime_binding SET " + column + " = ? WHERE binding_id = ?", "present", "history");
            fixture.assertBlocked(candidate);
            assertEquals(0, fixture.decrypts.get());
        }
        for (String column : List.of("runtime_instance_id", "runtime_endpoint", "runtime_lease_id", "runtime_epoch",
                "runtime_credential_ciphertext", "runtime_credential_key_id")) {
            Fixture fixture = new Fixture(false);
            fixture.history(existing, RuntimeBindingRecord.State.RECOVERY_BLOCKED, true, false, 0);
            fixture.execute("UPDATE ma_runtime_binding SET " + column + " = ? WHERE binding_id = ?",
                    "runtime_epoch".equals(column) ? 1 : "present", "history");
            fixture.decrypts.set(0);
            fixture.assertBlocked(candidate);
            assertEquals(0, fixture.decrypts.get());
        }
    }

    @Test
    void historicalCredentialRowsAreNeverDecryptedForEitherPlacementOutcome() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", "storage", "local-process");
        Fixture blocked = new Fixture(false);
        blocked.history(existing, RuntimeBindingRecord.State.DRAINING, true, true, 1);
        blocked.decrypts.set(0);
        blocked.assertBlocked(request("tenant", "other", "/elsewhere", "storage", "local-process"));
        assertEquals(0, blocked.decrypts.get());

        Fixture allowed = new Fixture(false);
        allowed.history(existing, RuntimeBindingRecord.State.DRAINING, true, true, 1);
        allowed.decrypts.set(0);
        assertNotNull(allowed.bindings.findOrCreate(request("tenant", "other", "/elsewhere", "other", "local-process")));
        assertEquals(0, allowed.decrypts.get());
    }

    @Test
    void drainingRetryabilityRequiresRequestedDrainAndNeverMasksUnresolvedRecovery() throws Exception {
        verifyDrainingRetryability(Fixture.h2());
    }

    static void verifyDrainingRetryability(DataSource source) throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", "storage", "local-process");
        RuntimeProvisionRequest sameStorage = request("tenant", "other-workspace", "/elsewhere", "storage", "local-process");
        RuntimeProvisionRequest sameWorkspace = request("tenant", "workspace", "/elsewhere", "other-storage", "local-process");
        RuntimeProvisionRequest sameCwd = request("tenant", "other-workspace", "/workspace", "other-storage", "local-process");
        RuntimeProvisionRequest separate = request("tenant", "separate-workspace", "/separate", "separate-storage", "local-process");
        Fixture fixture = new Fixture(source);
        RuntimeBindingRecord draining = fixture.history(existing, RuntimeBindingRecord.State.DRAINING, true, true, 1);
        long futureLease = System.currentTimeMillis() + 60_000L;
        long expiredLease = System.currentTimeMillis() - 60_000L;

        // Unrequested DRAINING without a claim stays a hard refusal.
        assertFalse(draining.isRetryablePlacementDrain(sameStorage));
        fixture.decrypts.set(0);
        fixture.assertBlocked(sameStorage);
        assertEquals(0, fixture.decrypts.get());

        // Live claim without is_drain_requested stays a hard refusal.
        fixture.execute("UPDATE ma_runtime_binding SET operation_owner = ?, operation_lease_until = ?, "
                + "operation_generation = 1 WHERE binding_id = ?", "drainer", futureLease, draining.getBindingId());
        fixture.assertBlocked(sameStorage);

        // Requested drain with a live lease is retryable on every overlapping scope,
        // while an unrelated Workspace proceeds immediately without decrypting history.
        fixture.execute("UPDATE ma_runtime_binding SET is_drain_requested = 1 WHERE binding_id = ?",
                draining.getBindingId());
        RuntimeBindingRecord requestedDrain = draining.withDrainRequested(true, Instant.now())
                .withOperation("drainer", Instant.ofEpochMilli(futureLease), 1);
        assertTrue(requestedDrain.isRetryablePlacementDrain(sameStorage));
        assertTrue(requestedDrain.isRetryablePlacementDrain(sameWorkspace));
        assertTrue(requestedDrain.isRetryablePlacementDrain(sameCwd));
        assertFalse(requestedDrain.isRetryablePlacementDrain(separate));
        fixture.decrypts.set(0);
        fixture.assertDraining(sameStorage);
        fixture.assertDraining(sameWorkspace);
        fixture.assertDraining(sameCwd);
        fixture.nextId = "separate-binding";
        assertNotNull(fixture.bindings.findOrCreate(separate));
        assertEquals(0, fixture.decrypts.get());

        // An expired drain claim (e.g. renewal lapse) stays retryable for a requested drain.
        fixture.execute("UPDATE ma_runtime_binding SET operation_lease_until = ? WHERE binding_id = ?",
                expiredLease, draining.getBindingId());
        fixture.assertDraining(sameStorage);

        // An unclaimed requested drain without a receipt (e.g. after a step-timeout handoff)
        // stays retryable so a replacement broker can finish retiring it.
        fixture.execute("UPDATE ma_runtime_binding SET operation_owner = NULL, operation_lease_until = NULL "
                + "WHERE binding_id = ?", draining.getBindingId());
        RuntimeBindingRecord unclaimedRequestedDrain = draining.withDrainRequested(true, Instant.now());
        assertTrue(unclaimedRequestedDrain.isRetryablePlacementDrain(sameStorage));
        fixture.assertDraining(sameStorage);

        // A committed stop receipt remains retryable until the row reaches RELEASED.
        RuntimeResourceHandle handle = new RuntimeResourceHandle("local-process", 2, Map.of("worker", "history"));
        RuntimeDrainReceipt receipt = new RuntimeDrainReceipt(draining.getBindingId(), draining.getGeneration(),
                draining.getProvisionSeed().getProvisionRequestId(), handle, Instant.now());
        fixture.execute("UPDATE ma_runtime_binding SET drain_receipt_json = ? WHERE binding_id = ?",
                receipt.toJson(), draining.getBindingId());
        RuntimeBindingRecord receiptBacked = unclaimedRequestedDrain
                .withResourceHandle(handle, Instant.now()).withDrainReceipt(receipt);
        assertTrue(receiptBacked.isRetryablePlacementDrain(sameStorage));
        fixture.assertDraining(sameStorage);

        // A requested DRAINING row must never mask a genuine LOST row in the same scope.
        fixture.nextId = "lost-history";
        fixture.execute("UPDATE ma_runtime_binding SET binding_state = 'READY', drain_receipt_json = NULL "
                + "WHERE binding_id = ?", draining.getBindingId());
        RuntimeProvisionRequest lostPeer = request("tenant", "workspace", "/workspace", "storage", "local-process");
        RuntimeScope lostScope = lostPeer.getScope();
        RuntimeBindingRecord lost = fixture.history(
                new RuntimeProvisionRequest(lostScope, "lost-harness", "local-process", "storage"),
                RuntimeBindingRecord.State.LOST, true, true, 1);
        fixture.execute("UPDATE ma_runtime_binding SET binding_state = 'DRAINING', is_drain_requested = 1, "
                + "operation_owner = ?, operation_lease_until = ? WHERE binding_id = ?",
                "drainer", futureLease, draining.getBindingId());
        fixture.assertBlocked(sameStorage);
        fixture.assertBlocked(sameWorkspace);

        // Once the LOST row is retired, the requested DRAINING row is retryable again;
        // once DRAINING reaches RELEASED, the rival placement succeeds.
        fixture.execute("UPDATE ma_runtime_binding SET binding_state = 'RELEASED' WHERE binding_id = ?",
                lost.getBindingId());
        fixture.assertDraining(sameStorage);
        fixture.execute("UPDATE ma_runtime_binding SET binding_state = 'RELEASED' WHERE binding_id = ?",
                draining.getBindingId());
        fixture.nextId = "rival-after-release";
        assertNotNull(fixture.bindings.findOrCreate(sameStorage));
    }

    @Test
    void registeredEphemeralExtensionPlacementFencesTheOriginalStorageInsteadOfOtherWorkerPaths() throws Exception {
        verifyEphemeralPlacement(Fixture.h2());
    }

    static void verifyEphemeralPlacement(DataSource source) throws Exception {
        Fixture fixture = new Fixture(source);
        var registrations = new ExternalStorageRegistrationStore(new JdbcTemplate(source),
                new DataSourceTransactionManager(source));
        for (String workspace : List.of("original", "independent", "retiring")) {
            registrations.registerEphemeralWorkspace("tenant", workspace,
                    new EphemeralWorkspaceRegistration("provider", workspace, "/worker", 1));
        }
        registrations.registerExternalStorage("tenant", "register-durable", new ExternalStorageRegistration(
                new ExternalStorageIdentity("provider", "durable-volume", 1),
                new StorageAlias("durable", "/alias/durable", "/worker")));
        fixture.execute("UPDATE ma_storage SET registration_state = 'RETIRING' WHERE storage_id = ?", "retiring");
        var original = externalExtensionRequest("original", "/worker");
        fixture.history(original, RuntimeBindingRecord.State.LOST, true, false, 0);
        fixture.assertBlocked(original);
        fixture.assertBlocked(externalExtensionRequest("unregistered", "/worker"));
        fixture.assertBlocked(externalExtensionRequest("durable", "/worker"));
        fixture.assertBlocked(externalExtensionRequest("retiring", "/worker"));
        // The shared-cwd exemption is keyed on the full-execution profile only:
        // a legacy files or foreground-Shell placement on the same registered
        // ephemeral storage still counts the shared worker history against it.
        fixture.assertBlocked(externalFilesRequest("independent", "/worker"));
        fixture.assertBlocked(externalShellRequest("independent", "/worker"));
        assertNotNull(fixture.bindings.findOrCreate(externalExtensionRequest("independent", "/worker")));
    }

    private static RuntimeProvisionRequest externalExtensionRequest(String workspace, String cwd) {
        var scope = new RuntimeScope("tenant", workspace, "1", cwd,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        return new RuntimeProvisionRequest(scope, null, "external-workspace", workspace);
    }

    private static RuntimeProvisionRequest externalFilesRequest(String workspace, String cwd) {
        var scope = new RuntimeScope("tenant", workspace, "1", cwd,
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        return new RuntimeProvisionRequest(scope, null, "external-workspace", workspace);
    }

    private static RuntimeProvisionRequest externalShellRequest(String workspace, String cwd) {
        var scope = new RuntimeScope("tenant", workspace, "1", cwd,
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        return new RuntimeProvisionRequest(scope, "candidate-harness", "external-workspace", workspace);
    }

    private static void assertAdmissionMatches(Fixture fixture, RuntimeBindingRecord history,
            RuntimeProvisionRequest candidate) {
        boolean expected = history.blocksPlacement(candidate);
        fixture.decrypts.set(0);
        if (expected) {
            if (history.isRetryablePlacementDrain(candidate)) {
                fixture.assertDraining(candidate);
            } else {
                fixture.assertBlocked(candidate);
            }
        } else {
            assertNotNull(fixture.bindings.findOrCreate(candidate), history.getState().name());
        }
        assertEquals(0, fixture.decrypts.get(), "Placement decrypted history for " + history.getState());
    }

    static void verifyOnDatabase(DataSource source) throws Exception {
        Fixture fixture = new Fixture(source);
        RuntimeBindingRecord history = fixture.history(
                request("Tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                RuntimeBindingRecord.State.LOST, true, true, 1);
        List<RuntimeProvisionRequest> candidates = List.of(
                request("tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                request("Tenant", "workspace", "/elsewhere", "different", "local-process"),
                request("Tenant", "different", "/workspace", "different", "local-process"),
                request("Tenant", "different", "/elsewhere", "storage", "local-process"),
                request("Tenant", "different", "/elsewhere", "Storage", "local-process"),
                request("Tenant", "different", "/Workspace", "different", "local-process"),
                request("Tenant", "Workspace", "/elsewhere", "different", "local-process"));
        for (int index = 0; index < candidates.size(); index++) {
            fixture.nextId = "candidate-" + index;
            assertAdmissionMatches(fixture, history, candidates.get(index));
        }
    }

    @Test
    void commonMountPathDoesNotFenceIndependentRegisteredExternalStorage() throws Exception {
        verifyExternalPlacement(Fixture.h2());
    }

    static void verifyExternalPlacement(DataSource source) throws Exception {
        Fixture fixture = new Fixture(source);
        var jdbc = new JdbcTemplate(source);
        var registry = new ExternalStorageRegistrationStore(jdbc, new DataSourceTransactionManager(source));
        String mountRoot = "/mnt/workspace/w";
        for (String alias : List.of("first", "second")) {
            registry.registerExternalStorage("tenant", alias, new ExternalStorageRegistration(
                    new ExternalStorageRegistration.ExternalStorageIdentity("host", "backing-" + alias, 1),
                    new ExternalStorageRegistration.StorageAlias(alias, "/" + alias, mountRoot, "workspace")));
        }
        registry.registerEphemeralWorkspace("tenant", "ephemeral", new EphemeralWorkspaceRegistration(
                "host", "ephemeral", mountRoot, 1));
        fixture.history(externalRequest("first", "1", mountRoot), RuntimeBindingRecord.State.DRAINING, true, true, 1);
        fixture.decrypts.set(0);

        fixture.assertBlocked(externalRequest("first", "2", mountRoot));
        assertEquals("alias_conflict", assertThrows(RuntimeBrokerException.class,
                () -> registry.registerExternalStorage("tenant", "rename-first", new ExternalStorageRegistration(
                        new ExternalStorageRegistration.ExternalStorageIdentity("host", "backing-first", 2),
                        new ExternalStorageRegistration.StorageAlias("renamed", "/renamed", mountRoot, "workspace")))).getCode());
        fixture.bindings.requestStorageFence("tenant", "first", "retire-first");
        fixture.assertBlocked(externalRequest("unregistered", "1", mountRoot));
        fixture.assertBlocked(request("tenant", "ephemeral", mountRoot, "ephemeral", "external-workspace"));
        fixture.assertBlocked(request("tenant", "second", mountRoot, "second", "local-process"));
        assertNotNull(fixture.bindings.findOrCreate(externalRequest("second", "1", mountRoot)));
        assertEquals(0, fixture.decrypts.get());
        assertTrue(fixture.bindings.isStorageFenced("tenant", "first", "retire-first"));
        assertEquals("DRAINING", jdbc.queryForObject(
                "SELECT binding_state FROM ma_runtime_binding WHERE binding_id = 'history'", String.class));
    }

    private static RuntimeProvisionRequest externalRequest(String alias, String generation, String cwd) {
        var scope = new RuntimeScope("tenant", alias, generation, cwd, "sha256:" + "a".repeat(64), "workspace");
        return new RuntimeProvisionRequest(scope, null, "external-workspace", alias);
    }

    private static RuntimeProvisionRequest request(String tenant, String workspace, String cwd,
            String storage, String kind) {
        RuntimeScope scope = new RuntimeScope(tenant, workspace, "1", cwd,
                "sha256:" + "a".repeat(64), "session");
        return new RuntimeProvisionRequest(scope, "candidate-harness", kind,
                "static".equals(kind) ? null : storage);
    }

    private static final class Fixture {
        private final DataSource source;
        private final JdbcRuntimeBindingRepository bindings;
        private final AtomicInteger decrypts = new AtomicInteger();
        private String nextId = "history";

        Fixture(boolean caseInsensitive) throws SQLException {
            this(h2());
            if (caseInsensitive) {
                execute("ALTER TABLE ma_runtime_binding ALTER COLUMN canonical_cwd VARCHAR_IGNORECASE(512)");
            }
        }

        private static DataSource h2() {
            JdbcDataSource dataSource = new JdbcDataSource();
            dataSource.setURL("jdbc:h2:mem:placement-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            return dataSource;
        }

        Fixture(DataSource dataSource) {
            source = dataSource;
            ManagedSchema.initialize(source);
            SecretProtector delegate = new AesGcmSecretProtector("key", new byte[32]);
            bindings = new JdbcRuntimeBindingRepository(source, new SecretProtector() {
                @Override
                public ProtectedSecret protect(String context, byte[] plaintext) {
                    return delegate.protect(context, plaintext);
                }

                @Override
                public byte[] unprotect(String context, ProtectedSecret protectedSecret) {
                    decrypts.incrementAndGet();
                    return delegate.unprotect(context, protectedSecret);
                }
            }, () -> nextId);
        }

        RuntimeBindingRecord history(RuntimeProvisionRequest request, RuntimeBindingRecord.State state,
                boolean seeded, boolean leased, long attestation) throws SQLException {
            RuntimeBindingRecord created = bindings.findOrCreate(request);
            RuntimeProvisionSeed seed = seeded ? created.getProvisionSeed() : null;
            if (seeded && seed == null) {
                seed = RuntimeProvisionSeed.create(created.getBindingId(), created.getGeneration());
                ProtectedSecret protectedSeed = new AesGcmSecretProtector("key", new byte[32])
                        .protect("runtime-provision-seed:" + JdbcRepositorySupport.valueKey(created.getBindingId()), seed.encode());
                execute("UPDATE ma_runtime_binding SET provision_request_id = ?, provision_seed_ciphertext = ?, "
                                + "credential_key_id = ? WHERE binding_id = ?",
                        seed.getProvisionRequestId(), protectedSeed.getCiphertext(), protectedSeed.getKeyId(),
                        created.getBindingId());
            } else if (!seeded) {
                execute("UPDATE ma_runtime_binding SET provision_request_id = NULL, provision_seed_ciphertext = NULL, "
                        + "credential_key_id = NULL WHERE binding_id = ?", created.getBindingId());
            }
            boolean durableReady = state == RuntimeBindingRecord.State.READY && request.requiresDurableIdentity();
            RuntimeLease lease = leased || durableReady
                    ? new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1234"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch()) : null;
            if (lease != null) {
                execute("UPDATE ma_runtime_binding SET runtime_instance_id = ?, runtime_endpoint = ?, runtime_lease_id = ?, "
                                + "runtime_epoch = ? WHERE binding_id = ?", lease.getRuntimeInstanceId(),
                        lease.getEndpoint().toString(), lease.getLeaseId(), lease.getEpoch(), created.getBindingId());
            }
            RuntimeResourceHandle handle = durableReady
                    ? new RuntimeResourceHandle(request.getProvisionerKind(), 1, Map.of("worker", "history")) : null;
            long attested = durableReady ? Math.max(1, attestation) : attestation;
            if (handle != null) {
                execute("UPDATE ma_runtime_binding SET resource_handle_version = ?, resource_handle_json = ?, "
                                + "last_reconciled_at = " + ManagedSchemaTime.SQL_NOW + " WHERE binding_id = ?",
                        handle.getVersion(), handle.toJson(), created.getBindingId());
            }
            execute("UPDATE ma_runtime_binding SET binding_state = ?, attestation_generation = ? WHERE binding_id = ?",
                    state.name(), attested, created.getBindingId());
            execute("UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE request_id = ?",
                    JdbcRepositorySupport.requestKey(request));
            nextId = "candidate";
            return new RuntimeBindingRecord(created.getBindingId(), request, seed, created.getGeneration(), state,
                    lease, handle, attested, false, null, null, 0, 0, null,
                    durableReady ? Instant.now() : null, Instant.now());
        }

        void assertBlocked(RuntimeProvisionRequest candidate) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(candidate));
            assertEquals("runtime_placement_recovery_required", failure.getCode());
            assertFalse(failure.isRetryable());
        }

        void assertDraining(RuntimeProvisionRequest candidate) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(candidate));
            assertEquals("runtime_placement_recovery_required", failure.getCode());
            assertTrue(failure.isRetryable());
        }

        void execute(String sql, Object... values) throws SQLException {
            try (Connection connection = source.getConnection();
                    PreparedStatement statement = connection.prepareStatement(sql)) {
                for (int index = 0; index < values.length; index++) {
                    statement.setObject(index + 1, values[index]);
                }
                statement.executeUpdate();
            }
        }
    }
}
