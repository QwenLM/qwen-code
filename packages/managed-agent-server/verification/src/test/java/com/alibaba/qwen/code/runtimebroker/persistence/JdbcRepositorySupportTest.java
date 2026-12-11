package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.sql.Connection;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class JdbcRepositorySupportTest {
    @Test
    void separatesManagedStorageIdentityWithCanonicalReferences() {
        RuntimeProvisionRequest managed = ManagedContextProtocolTest.request();
        RuntimeProvisionRequest legacy = new RuntimeProvisionRequest(
                managed.getScope(), null, managed.getProvisionerKind());
        // The de-hash replaces the legacy SHA-256 scope/request keys with
        // canonical references; identity separation must still hold.
        String scopeRef = JdbcRepositorySupport.scopeKey(managed.getScope());
        assertTrue(scopeRef.startsWith("v1|"));
        assertEquals(scopeRef, JdbcRepositorySupport.scopeKey(managed.getScope()));
        assertTrue(JdbcRepositorySupport.requestKey(legacy).startsWith("v1|"));
        org.junit.jupiter.api.Assertions.assertNotEquals(JdbcRepositorySupport.requestKey(legacy),
                JdbcRepositorySupport.requestKey(managed));
        RuntimeProvisionRequest other = new RuntimeProvisionRequest(managed.getScope(), null,
                managed.getProvisionerKind(), "different-storage");
        org.junit.jupiter.api.Assertions.assertNotEquals(JdbcRepositorySupport.requestKey(managed),
                JdbcRepositorySupport.requestKey(other));
    }

    @Test
    void databaseClockProvidesPreciseAndStorageSafeReadings()
            throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:runtime-broker-clock-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");

        try (Connection connection = dataSource.getConnection()) {
            assertDatabaseClock(JdbcRepositorySupport
                    .databaseNowPrecise(connection));
            assertStorageSafeClock(
                    JdbcRepositorySupport.databaseNow(connection));
        }
    }

    @Test
    void leaseDeadlineRoundsUpWithoutShorteningTheDuration() {
        Instant fractional = Instant.parse("2026-09-20T00:00:00.750123Z");
        assertEquals(Instant.parse("2026-09-20T00:00:02Z"),
                JdbcRepositorySupport.leaseUntil(fractional,
                        Duration.ofSeconds(1)));
        Instant exact = Instant.parse("2026-09-20T00:00:00Z");
        assertEquals(Instant.parse("2026-09-20T00:00:01Z"),
                JdbcRepositorySupport.leaseUntil(exact,
                        Duration.ofSeconds(1)));
    }

    @Test
    void instantParametersRejectNegativeAndOverflowingEpochMilliseconds() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:instant-range-" + UUID.randomUUID() + ";MODE=MySQL");
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("SELECT CAST(? AS BIGINT)")) {
            assertThrows(java.sql.SQLException.class, () -> JdbcRepositorySupport.setInstant(
                    statement, 1, Instant.ofEpochMilli(-1)));
            assertThrows(java.sql.SQLException.class, () -> JdbcRepositorySupport.setInstant(
                    statement, 1, Instant.MAX));
            JdbcRepositorySupport.setInstant(statement, 1, Instant.parse("2040-01-01T00:00:00.123456Z"));
            try (var row = statement.executeQuery()) {
                assertTrue(row.next());
                assertEquals(2_208_988_800_123L, row.getLong(1));
            }
        }
    }

    @Test
    void findActiveProvisionRequestsExcludesTerminalRowsAndChunksBeyondOneHundred() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:active-provision-requests-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        List<String> queryIds = new ArrayList<>();
        List<RuntimeBindingRecord> records = new ArrayList<>();
        for (int n = 0; n < 105; n++) {
            var request = new RuntimeProvisionRequest(
                    new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "session"),
                    "harness-" + n, "external-scratch");
            var record = bindings.findOrCreate(request);
            records.add(record);
            queryIds.add(record.getBindingId());
        }
        // Transition 0 -> RELEASED, 1 -> FAILED, 104 -> RELEASED (across the 100-row chunk boundary).
        for (int index : new int[] {0, 104}) {
            var claimed = bindings.claimOperation(records.get(index).getBindingId(), "owner", Duration.ofMinutes(1));
            bindings.compareAndSet(claimed, claimed.withState(
                    RuntimeBindingRecord.State.RELEASED, null, Instant.now()));
        }
        var claimedFailed = bindings.claimOperation(records.get(1).getBindingId(), "owner", Duration.ofMinutes(1));
        bindings.compareAndSet(claimedFailed, claimedFailed.withState(
                RuntimeBindingRecord.State.FAILED, null, Instant.now()));
        queryIds.add("missing-binding-id");

        Map<String, String> active = bindings.findActiveProvisionRequests(queryIds);
        assertEquals(102, active.size());
        assertFalse(active.containsKey(records.get(0).getBindingId()));
        assertFalse(active.containsKey(records.get(1).getBindingId()));
        assertFalse(active.containsKey(records.get(104).getBindingId()));
        assertFalse(active.containsKey("missing-binding-id"));
        assertEquals(records.get(2).getProvisionSeed().getProvisionRequestId(),
                active.get(records.get(2).getBindingId()));
        assertEquals(records.get(103).getProvisionSeed().getProvisionRequestId(),
                active.get(records.get(103).getBindingId()));
        assertTrue(bindings.findActiveProvisionRequests(List.of()).isEmpty());
    }

    static void assertDatabaseClock(Instant actual) {
        assertEquals(0, actual.getNano() % 1_000_000);
        Duration drift = Duration.between(Instant.now(), actual).abs();
        assertTrue(drift.compareTo(Duration.ofSeconds(5)) < 0,
                () -> "database clock drifted by " + drift);
    }

    static void assertStorageSafeClock(Instant actual) {
        assertEquals(0, actual.getNano());
        assertDatabaseClock(actual);
    }
}
