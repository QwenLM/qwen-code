package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.qwen.code.runtimebroker.DriverManagerDataSource;
import com.alibaba.qwen.code.runtimebroker.JdbcPhysicalStorageReleaseTest;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeMaintenanceRecoveryTest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class JdbcRuntimeBrokerMySqlIT {
    @Test
    void fencesDetachAcrossBrokerReplicas() throws Exception {
        inIsolatedSchema("mount_replicas_", source -> {
            var fixture = new RuntimeObservationPullerTest();
            try {
                fixture.setUp(source);
                fixture.detachCannotStopOrHandBackTheSuccessorAcrossBrokers();
            } finally {
                fixture.tearDown();
            }
        });
    }

    @Test
    void externalFileHistoryReachesTheOriginalRuntimeAcrossBrokerReplicas() throws Exception {
        inIsolatedSchema("broker_file_history_",
                RuntimeBrokerHttpControllerTest::verifyExternalFileHistoryAcrossBrokerReplicas);
    }

    @Test
    void aHookRefusedDuringAnotherRecoveryNeverReachesTheWorker() throws Exception {
        for (boolean warmUp : List.of(false, true)) {
            inIsolatedSchema("broker_hook_recovery_", source ->
                    RuntimeBrokerHttpControllerTest.verifyHooksDuringRecoveryAcrossBrokerReplicas(source, warmUp));
        }
    }

    @Test
    void aHookRunsAtOnceAfterTheRecoveringBrokerCloses() throws Exception {
        for (boolean warmUp : List.of(false, true)) {
            inIsolatedSchema("broker_close_recovery_", source ->
                    RuntimeBrokerHttpControllerTest.verifyHookAfterTheRecoveringBrokerCloses(source, warmUp));
        }
    }

    @Test
    void physicalAliasesReleaseOnlyTheirMatchingHolder() throws Exception {
        inIsolatedSchema("broker_physical_", JdbcPhysicalStorageReleaseTest::verify);
    }

    @Test
    void repositoriesPreserveTheirContractsOnMySql() throws Exception {
        // The database outlives the run, so each run needs its own prefix.
        // The contract derives tenants up to prefix + 28 chars
        // ("-recovery-history-ids-tenant"), which must fit the raw
        // VARCHAR(36) tenant column, so the prefix stays at 8 characters.
        JdbcRepositoryContract.verify(dataSource(),
                "m-" + UUID.randomUUID().toString().replace("-", "").substring(0, 6));
    }

    @Test
    void managedRecoveryKeepsPinsUntilTheOriginalHolderCleanupCompletes() throws Exception {
        // Recovery candidates are scanned across every tenant, so bindings the
        // other tests seal with their own credential keys would fail to
        // decrypt here: the batch gets a schema of its own.
        inIsolatedSchema("broker_recovery_", source -> {
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            RuntimeMaintenanceRecoveryTest.verifyBatches(new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("maintenance", new byte[32])), new JdbcRuntimeSessionRepository(source),
                    new JdbcToolExecutionRepository(source),
                    "mysql-maint-" + java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 12));
        });
    }

    @Test
    void recoveryCandidatesSkipHistoryAndPreserveGlobalBinaryCursors() throws Exception {
        inIsolatedSchema("broker_candidates_", RuntimeMaintenanceRecoveryTest::verifyRecoveryCandidates);
    }

    @Test
    void databaseClockIgnoresSessionTimeZone() throws Exception {
        DataSource dataSource = dataSource();
        for (String offset : new String[] {"+00:00", "+08:00", "-04:00"}) {
            try (Connection connection = dataSource.getConnection();
                    PreparedStatement timeZone = connection.prepareStatement(
                            "SET time_zone = '" + offset + "'")) {
                timeZone.execute();
                JdbcRepositorySupportTest.assertDatabaseClock(
                        JdbcRepositorySupport.databaseNowPrecise(connection));
                JdbcRepositorySupportTest.assertStorageSafeClock(
                        JdbcRepositorySupport.databaseNow(connection));
            }
        }
    }

    @Test
    void closeFenceSharesPlacementLockWithLateBindingSessionAndExecutionAdmission() throws Exception {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var prefix = UUID.randomUUID().toString();
        var scope = new RuntimeScope(prefix, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
        var ready = ready(bindings, request);
        var original = bindings.admitSession(sessions, session(ready, "original"));
        assertNotNull(sessions.compareAndSet(original,
                original.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var receipt = execution(ready, "existing");
        assertNotNull(bindings.admitExecution(sessions, executions, receipt));
        try (var lock = source.getConnection(); var pool = Executors.newFixedThreadPool(4)) {
            lock.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(lock, prefix);
            var started = new CountDownLatch(4);
            Future<Object> fence = pool.submit(waiter(started, () -> {
                bindings.requestHarnessDrain(prefix, "harness");
                return null;
            }));
            Future<Object> warm = pool.submit(waiter(started, () -> bindings.findOrCreate(request)));
            Future<Object> acquire = pool.submit(waiter(started, () -> bindings.admitSession(sessions, session(ready, "late"))));
            Future<Object> execute = pool.submit(waiter(started,
                    () -> bindings.admitExecution(sessions, executions, execution(ready, "late"))));
            assertTrue(started.await(5, TimeUnit.SECONDS));
            try {
                for (Future<Object> pending : List.of(fence, warm, acquire, execute)) {
                    assertThrows(TimeoutException.class, () -> pending.get(100, TimeUnit.MILLISECONDS));
                }
                try (var insert = lock.prepareStatement("INSERT INTO ma_session_head"
                        + " (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified) VALUES (?, ?, ?, 'HARNESS', 'DRAINING', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")")) {
                    insert.setString(1, prefix);
                    insert.setString(2, "harness");
                    insert.setString(3, "harness");
                    assertEquals(1, insert.executeUpdate());
                }
            } finally {
                lock.commit();
            }
            assertNull(fence.get(5, TimeUnit.SECONDS));
            for (Future<Object> admission : List.of(warm, acquire, execute)) {
                Object outcome = admission.get(5, TimeUnit.SECONDS);
                assertTrue(outcome instanceof RuntimeBrokerException);
                assertEquals("runtime_admission_closed", ((RuntimeBrokerException) outcome).getCode());
            }
        }
        var restored = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        assertTrue(restored.isHarnessDraining(prefix, "harness"));
        assertFalse(restored.isHarnessDraining(prefix, "Harness"));
        assertThrows(RuntimeBrokerException.class, () -> restored.findOrCreate(request));
        assertThrows(RuntimeBrokerException.class, () -> restored.admitSession(sessions, session(ready, "after")));
        assertThrows(RuntimeBrokerException.class,
                () -> restored.admitExecution(sessions, executions, execution(ready, "after")));
        assertEquals(receipt.getExecutionCallId(), restored.admitExecution(sessions, executions, receipt).getExecutionCallId());
        assertEquals(List.of(ready.getBindingId()), restored.findByHarnessSession(prefix, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
    }

    @Test
    void absentCloseFenceDoesNotBlockAnotherTenantsFence() throws Exception {
        String schema = "broker_close_" + UUID.randomUUID().toString().replace("-", "");
        DataSource admin = dataSource();
        try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE " + schema);
        }
        try {
            DataSource source = new DriverManagerDataSource(
                    required("mysql.url").replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema),
                    required("mysql.user"), System.getProperty("mysql.password", ""));
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
            var probe = RuntimeAdmissionFences.class.getDeclaredMethod("hasHarnessDrain",
                    Connection.class, String.class, String.class);
            probe.setAccessible(true);
            try (var admission = source.getConnection(); var pool = Executors.newSingleThreadExecutor()) {
                admission.setAutoCommit(false);
                try {
                    JdbcRuntimeBindingRepository.lockPlacementDomain(admission, "tenant-a");
                    assertFalse((Boolean) probe.invoke(null, admission, "tenant-a", "harness"));
                    Future<?> fence = pool.submit(() -> bindings.requestHarnessDrain("tenant-b", "harness"));
                    fence.get(5, TimeUnit.SECONDS);
                    assertTrue(bindings.isHarnessDraining("tenant-b", "harness"));
                } finally {
                    admission.rollback();
                }
            }
        } finally {
            try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
                statement.execute("DROP DATABASE IF EXISTS " + schema);
            }
        }
    }

    @Test
    void secondBrokerRejectsExpiredStopClaimAndRestoresTheOriginalReceipt() throws Exception {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var first = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var second = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var tenant = UUID.randomUUID().toString();
        var request = new RuntimeProvisionRequest(new RuntimeScope(tenant, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage");
        var ready = ready(first, request);
        first.requestHarnessDrain(tenant, "harness");
        var claim = first.claimOperation(ready.getBindingId(), "first", Duration.ofSeconds(10));
        var draining = first.compareAndSet(claim,
                claim.withDrainRequested(true, Instant.now()).withState(RuntimeBindingRecord.State.DRAINING, claim.getLease(), Instant.now()));
        assertNotNull(draining);
        try (var connection = source.getConnection(); var update = connection.prepareStatement(
                "UPDATE ma_runtime_binding SET operation_lease_until = (" + ManagedSchemaTime.SQL_NOW + ") - 1000 WHERE binding_id = ?")) {
            update.setString(1, ready.getBindingId());
            assertEquals(1, update.executeUpdate());
        }
        var receipt = new RuntimeDrainReceipt(draining.getBindingId(), draining.getGeneration(),
                draining.getProvisionSeed().getProvisionRequestId(), draining.getResourceHandle(), Instant.now());
        try (var connection = source.getConnection()) {
            assertTrue(first.findById(draining.getBindingId()).getOperationLeaseUntil()
                    .isBefore(JdbcRepositorySupport.databaseNowPrecise(connection)));
        }
        assertNull(first.renewOperation(draining.getBindingId(), "first", draining.getOperationGeneration(), Duration.ofSeconds(10)));
        assertNull(first.compareAndSet(draining, draining.withDrainReceipt(receipt)));
        var takeover = second.claimOperation(ready.getBindingId(), "second", Duration.ofSeconds(10));
        assertTrue(takeover.getOperationGeneration() > draining.getOperationGeneration());
        var persisted = second.compareAndSet(takeover, takeover.withDrainReceipt(receipt));
        assertNotNull(persisted);
        assertNotNull(second.compareAndSet(persisted,
                persisted.withState(RuntimeBindingRecord.State.RELEASED, persisted.getLease(), Instant.now())));
        var restored = first.findById(ready.getBindingId());
        assertEquals(RuntimeBindingRecord.State.RELEASED, restored.getState());
        assertTrue(restored.getDrainReceipt().matches(restored));
        assertNull(restored.getLossEvidence());
        assertEquals(ready.getGeneration(), restored.getGeneration());
        assertThrows(RuntimeBrokerException.class, () -> first.findOrCreate(request));
    }

    @Test
    void directedCloseEnumerationDoesNotMixCaseDistinctTenantsOrHarnessSessions() {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close-case", new byte[32]));
        var tenant = "mysql-case-" + UUID.randomUUID().toString().substring(0, 25);
        var otherTenant = tenant.replace("mysql", "MySQL");
        var original = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(tenant, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage"));
        var differentTenant = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(otherTenant, "other-workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage"));
        var differentHarness = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(tenant, "third-workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "Harness", "local-process", "storage"));
        assertEquals(List.of(original.getBindingId()), bindings.findByHarnessSession(tenant, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(differentTenant.getBindingId()), bindings.findByHarnessSession(otherTenant, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(differentHarness.getBindingId()), bindings.findByHarnessSession(tenant, "Harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(original.getBindingId()), bindings.findByHarnessSession(tenant, "harness", null, 1)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertTrue(bindings.findByHarnessSession(tenant, "harness", original.getBindingId(), 1).isEmpty());
    }

    @Test
    void placementFreeFirstAdmissionsShareTheEmptySessionTableWithoutDeadlock() throws Exception {
        // Distinct Sessions admitted without placement used to read their missing
        // ma_runtime_session keys FOR UPDATE, so each held the empty table's gap
        // before any INSERT and the INSERTs deadlocked (#20190). Holding every
        // admission at its INSERT until all arrive reproduced that order each run.
        inIsolatedSchema("broker_admit_", plain -> {
            var gate = new AtomicReference<CyclicBarrier>();
            DataSource source = gatedAtSessionInsert(plain, gate);
            ManagedSchema.initialize(source);
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("admit", new byte[32]));
            var sessions = new JdbcRuntimeSessionRepository(source);
            String tenant = UUID.randomUUID().toString();
            var candidates = new ArrayList<RuntimeSessionRecord>();
            for (int index = 0; index < 5; index++) {
                String harness = "harness-" + index;
                try (var connection = source.getConnection(); var insert = connection.prepareStatement(
                        "INSERT INTO ma_session (tenant_id, session_id, session_kind, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, 'CONTROL', ?, ?)")) {
                    insert.setString(1, tenant);
                    insert.setString(2, harness);
                    insert.setLong(3, System.currentTimeMillis());
                    insert.setLong(4, System.currentTimeMillis());
                    insert.executeUpdate();
                }
                var scope = new RuntimeScope(tenant, "workspace-" + index, "1", "/workspace",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
                var binding = ready(bindings, new RuntimeProvisionRequest(scope, harness, "local-process"));
                assertTrue(ExecutionAdmissionPlacement.free(source, binding));
                candidates.add(new RuntimeSessionRecord(new RuntimeSession(harness, "runtime-" + index, "bootstrap",
                        scope), binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING,
                        0, Instant.now()));
            }
            var distinct = candidates.subList(0, 4);
            var admitted = admitTogether(bindings, sessions, gate, distinct);
            for (int index = 0; index < distinct.size(); index++) {
                assertTrue(admitted.get(index).sameIdentity(distinct.get(index)));
            }
            // Copies of one new Session: the losers of its INSERT read the winner's row.
            var copy = candidates.get(4);
            for (var replay : admitTogether(bindings, sessions, gate, List.of(copy, copy, copy))) {
                assertTrue(replay.sameIdentity(copy));
            }
            try (var connection = source.getConnection(); var statement = connection.createStatement();
                    var rows = statement.executeQuery("SELECT COUNT(*) FROM ma_runtime_session")) {
                assertTrue(rows.next());
                assertEquals(5, rows.getInt(1));
            }
        });
    }

    private static List<RuntimeSessionRecord> admitTogether(JdbcRuntimeBindingRepository bindings,
            JdbcRuntimeSessionRepository sessions, AtomicReference<CyclicBarrier> gate,
            List<RuntimeSessionRecord> candidates) throws Exception {
        gate.set(new CyclicBarrier(candidates.size()));
        try (var pool = Executors.newFixedThreadPool(candidates.size())) {
            var admissions = new ArrayList<Future<RuntimeSessionRecord>>();
            for (var candidate : candidates) {
                admissions.add(pool.submit(() -> bindings.admitSession(sessions, candidate)));
            }
            var admitted = new ArrayList<RuntimeSessionRecord>();
            for (var admission : admissions) {
                admitted.add(admission.get(30, TimeUnit.SECONDS));
            }
            return admitted;
        } finally {
            gate.set(null);
        }
    }

    /** Holds each ma_runtime_session INSERT at the current barrier, when one is set. */
    private static DataSource gatedAtSessionInsert(DataSource source, AtomicReference<CyclicBarrier> gate) {
        return new DelegatingDataSource(source) {
            @Override
            public Connection getConnection() throws SQLException {
                Connection target = super.getConnection();
                return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (proxy, method, args) -> {
                            CyclicBarrier barrier = gate.get();
                            if (barrier != null && method.getName().equals("prepareStatement")
                                    && ((String) args[0]).startsWith("INSERT INTO ma_runtime_session ")) {
                                barrier.await(10, TimeUnit.SECONDS);
                            }
                            try {
                                return method.invoke(target, args);
                            } catch (InvocationTargetException failure) {
                                throw failure.getCause();
                            }
                        });
            }
        };
    }

    private static Callable<Object> waiter(CountDownLatch started, Callable<Object> operation) {
        return () -> {
            started.countDown();
            try {
                return operation.call();
            } catch (RuntimeBrokerException rejection) {
                return rejection;
            }
        };
    }

    private static RuntimeBindingRecord ready(RuntimeBindingRepository bindings, RuntimeProvisionRequest request) {
        var initial = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claim.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = new RuntimeResourceHandle("local-process", 2, Map.of("resource", initial.getBindingId()));
        var ready = bindings.compareAndSet(claim, claim.withAttestation(lease, handle, Instant.now(), Instant.now()));
        assertNotNull(ready);
        return bindings.releaseOperation(ready.getBindingId(), "setup", ready.getOperationGeneration());
    }

    private static RuntimeSessionRecord session(RuntimeBindingRecord binding, String id) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    private static ToolExecutionRecord execution(RuntimeBindingRecord binding, String id) {
        String key = binding.getBindingId() + "-" + id;
        return ToolExecutionRecord.prepared(key, key, binding.getBindingId(), binding.getGeneration(), "harness",
                "original", "prompt", "call", "digest", Map.of("sessionId", "original", "promptId", "prompt",
                        "callId", "call", "argsDigest", "digest"));
    }

    private interface SchemaCheck {
        void run(DataSource source) throws Exception;
    }

    private static void inIsolatedSchema(String prefix, SchemaCheck check) throws Exception {
        String schema = prefix + UUID.randomUUID().toString().replace("-", "");
        String url = required("mysql.url");
        int query = url.indexOf('?');
        String location = query < 0 ? url : url.substring(0, query);
        String options = query < 0 ? "" : url.substring(query);
        try (var connection = dataSource().getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE `" + schema + "` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
        }
        try {
            check.run(new DriverManagerDataSource(
                    location.substring(0, location.lastIndexOf('/') + 1) + schema + options,
                    required("mysql.user"), System.getProperty("mysql.password", "")));
        } finally {
            try (var connection = dataSource().getConnection(); var statement = connection.createStatement()) {
                statement.execute("DROP DATABASE `" + schema + "`");
            }
        }
    }

    private static DataSource dataSource() {
        return new DriverManagerDataSource(required("mysql.url"),
                required("mysql.user"),
                System.getProperty("mysql.password", ""));
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
