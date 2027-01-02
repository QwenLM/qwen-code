package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.WakeCursor;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class WakeRecoveryScalingTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String WS = "workspace";

    DataSource emptySource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:wake-scale-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    DataSource initializedSource() {
        DataSource source = emptySource();
        ManagedSchema.initialize(source);
        return source;
    }

    private long dbNow(JdbcTemplate jdbc) {
        return jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
    }

    private void insertSession(JdbcTemplate jdbc, String tenant, String session, String status, Long retiredAt) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, session_kind, status, retired_at,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'PUBLIC', ?, ?, 1, 1)",
                tenant, session, status, retiredAt);
    }

    private void insertHead(JdbcTemplate jdbc, String tenant, String session, String state,
            String writerId, Long bootEpoch, Long leaseUntil, boolean wakePending,
            long wakeHeadRevision, long wakeRetryAt, Long sealRevision) {
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id, head_kind,"
                        + " state, journal_revision, committed_sequence, compacted_through_revision, writer_generation,"
                        + " activation_epoch, writer_id, writer_boot_epoch, writer_lease_until, is_wake_pending,"
                        + " wake_head_revision, wake_retry_at, wake_seal_revision, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, 'MANAGED_SESSION', ?, 1, 1, 0, 1, 0, ?, ?, ?, ?, ?, ?, ?, 1, 1)",
                tenant, WS, session, session, state, writerId, bootEpoch, leaseUntil,
                wakePending, wakeHeadRevision, wakeRetryAt, sealRevision);
    }

    private void appendLoopTx(JdbcTemplate jdbc, String tenant, String session, long notBefore) throws Exception {
        ObjectNode record = JSON.createObjectNode();
        record.put("subtype", "managed_session_event_v1");
        ObjectNode event = record.putObject("managedSession");
        event.put("v", 1);
        event.put("sequence", 1);
        event.put("kind", "input.accepted");
        ObjectNode key = event.putObject("sessionKey");
        key.put("tenantId", tenant);
        key.put("workspaceId", WS);
        key.put("sessionId", session);
        ObjectNode payload = event.putObject("payload");
        payload.put("turnId", "loop:wakeup-1");
        payload.put("source", "loop");
        payload.put("notBefore", notBefore);
        byte[] bytes = (JSON.writeValueAsString(record) + "\n").getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest,"
                        + " first_sequence, last_sequence, event_count, writer_generation, writer_id,"
                        + " writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                        + " byte_length, record_digest, gmt_create) VALUES (?, ?, ?, 1,"
                        + " 'cmd-1', 'tx-1', 'input', 'cmd-1', ?, 1, 1, 1, 1, 'writer', ?, 0,"
                        + " 'identity', ?, ?, ?, 1)",
                tenant, WS, session, digest, digest, bytes, bytes.length, digest);
    }

    @Test
    void upgradingFromV31ClearsTerminalWakeFlagsAndPreservesActiveLoopSessions() {
        DataSource source = emptySource();
        var schema = new ManagedSchemaConfiguration();
        var before = ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "31") <= 0)
                .toList();
        var tables = ManagedSchema.canonicalTargetTables(before);
        schema.migrationStrategy(source, before, tables).migrate(Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).target("31").load());
        assertThat(ManagedSchema.schemaVersion(source, before, tables)).isEqualTo(31);

        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        insertSession(jdbc, "t1", "closed-s", "CLOSED", null);
        insertHead(jdbc, "t1", "closed-s", "SEALED", null, null, null, true, 0, 0, null);
        insertSession(jdbc, "t1", "archived-s", "ARCHIVED", null);
        insertHead(jdbc, "t1", "archived-s", "SEALED", null, null, null, true, 0, 0, null);
        insertSession(jdbc, "t1", "deleted-s", "DELETED", now);
        insertHead(jdbc, "t1", "deleted-s", "DELETED", null, null, null, true, 0, 0, null);
        insertSession(jdbc, "t1", "retired-s", "ACTIVE", now);
        insertHead(jdbc, "t1", "retired-s", "SEALED", null, null, null, true, 0, 0, null);
        insertSession(jdbc, "t1", "active-due", "ACTIVE", null);
        insertHead(jdbc, "t1", "active-due", "SEALED", null, null, null, true, 1, now - 1_000, 1L);
        insertSession(jdbc, "t1", "active-future", "ACTIVE", null);
        insertHead(jdbc, "t1", "active-future", "SEALED", null, null, null, true, 1, now + 600_000, 1L);

        schema.freshManagedSchema(source).migrate(Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load());
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        assertThatCode(() -> ManagedSchema.validate(source, before, tables)).doesNotThrowAnyException();

        for (String terminal : List.of("closed-s", "archived-s", "deleted-s", "retired-s")) {
            Integer scanPending = jdbc.queryForObject(
                    "SELECT is_wake_scan_pending FROM ma_session_head WHERE tenant_id = 't1' AND session_id = ?",
                    Integer.class, terminal);
            assertThat(scanPending).as(terminal).isZero();
        }
        var store = new JdbcWakeRecoveryStore(jdbc);
        assertThat(store.findPending(WS, 16)).extracting(Candidate::sessionId).containsExactly("active-due");
        Long futureRetry = jdbc.queryForObject(
                "SELECT wake_retry_at FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'active-future'",
                Long.class);
        assertThat(futureRetry).isEqualTo(now + 600_000);
    }

    @Test
    void threeBranchDiscoveryOrdersAllEligibleSourcesAndPaginatesWithoutDropsOrDuplicates() {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);

        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create, gmt_modified)"
                + " VALUES ('boot-live', 'pod-live', ?, 1, 1, 1)", now + 600_000);
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create, gmt_modified)"
                + " VALUES ('boot-dead', 'pod-dead', ?, 1, 1, 1)", now - 60_000);
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create, gmt_modified)"
                + " VALUES ('boot-bumped', 'pod-bumped', ?, 2, 1, 1)", now + 600_000);

        // Live sessions that must never be returned (including epoch-2 on bounced boot)
        insertSession(jdbc, "t1", "live-1", "ACTIVE", null);
        insertHead(jdbc, "t1", "live-1", "ACTIVE", "boot-live", 1L, now + 600_000, true, 1, 0, null);
        insertSession(jdbc, "t1", "live-bumped-e2", "ACTIVE", null);
        insertHead(jdbc, "t1", "live-bumped-e2", "ACTIVE", "boot-bumped", 2L, now + 600_000, true, 1, 0, null);

        // Eligible across all 3 branches + unhinted fallback, with interleaved retry timestamps
        insertSession(jdbc, "t1", "s-expired-lease", "ACTIVE", null);
        insertHead(jdbc, "t1", "s-expired-lease", "ACTIVE", "boot-live", 1L, now - 60_000, true, 1, now - 5_000, null);
        insertSession(jdbc, "t1", "s-sealed", "ACTIVE", null);
        insertHead(jdbc, "t1", "s-sealed", "SEALED", null, null, null, true, 1, now - 4_000, 1L);
        insertSession(jdbc, "t2", "s-null-lease", "ACTIVE", null);
        insertHead(jdbc, "t2", "s-null-lease", "ACTIVE", null, null, null, true, 1, now - 3_000, null);
        insertSession(jdbc, "t2", "s-dead-boot", "ACTIVE", null);
        insertHead(jdbc, "t2", "s-dead-boot", "ACTIVE", "boot-dead", 1L, now + 600_000, true, 1, now - 2_000, null);
        insertSession(jdbc, "t2", "s-bumped-e1", "ACTIVE", null);
        insertHead(jdbc, "t2", "s-bumped-e1", "ACTIVE", "boot-bumped", 1L, now + 600_000, true, 1, now - 1_000, null);
        insertSession(jdbc, "t1", "s-unhinted", "ACTIVE", null);
        insertHead(jdbc, "t1", "s-unhinted", "SEALED", null, null, null, false, 0, now - 9_000, null);

        var store = new JdbcWakeRecoveryStore(jdbc);
        List<String> expectedOrder = List.of(
                "s-expired-lease", "s-sealed", "s-null-lease", "s-dead-boot", "s-bumped-e1", "s-unhinted");
        assertThat(store.findPending(WS, 16)).extracting(Candidate::sessionId)
                .containsExactlyElementsOf(expectedOrder);

        // Paginate 2 rows at a time using WakeCursor
        List<String> paged = new ArrayList<>();
        WakeCursor cursor = null;
        for (int i = 0; i < 6; i++) {
            var page = store.findPendingPage(WS, 2, Set.of(), Set.of(), cursor);
            if (page.candidates().isEmpty()) {
                break;
            }
            page.candidates().forEach(c -> paged.add(c.sessionId()));
            cursor = page.nextCursor();
        }
        assertThat(paged).containsExactlyElementsOf(expectedOrder);

        // Tenant exclusion + in-flight exclusion
        var filtered = store.findPendingPage(WS, 10, Set.of("t2\0s-dead-boot"), Set.of("t1"), null);
        assertThat(filtered.candidates()).extracting(Candidate::sessionId)
                .containsExactly("s-null-lease", "s-bumped-e1");
    }

    @Test
    void crashedDeferredLoopHeadDefersToNotBeforeRefusesOnConcurrentStageAndWakesWhenDue() throws Exception {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        long dueAt = now + 1_800_000L;

        insertSession(jdbc, "t1", "crashed-loop", "ACTIVE", null);
        insertHead(jdbc, "t1", "crashed-loop", "ACTIVE", null, null, now - 10_000L, true, 1, now - 5_000L, null);
        appendLoopTx(jdbc, "t1", "crashed-loop", dueAt);

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var records = mock(JdbcChildResultRelayStore.class);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        var recovery = new WakeRecovery(store, harness, records, properties);

        recovery.scan();
        Long deferredRetryAt = jdbc.queryForObject(
                "SELECT wake_retry_at FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                Long.class);
        assertThat(deferredRetryAt).isEqualTo(dueAt);
        assertThat(store.findPending(WS, 8)).isEmpty();

        // Race fence 1: wake-worthy ma_runtime_stage refuses deferral
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = ? WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                now - 1_000L);
        String scopeKey = ManagedSessionStore.sessionScopeKey("t1", "crashed-loop");
        jdbc.update("INSERT INTO ma_runtime_stage (execution_call_id_hash, execution_call_id, delivery_seq,"
                        + " runtime_session_key, binding_id, runtime_generation, entry_kind, entry_json,"
                        + " is_wake_worthy, staged_bytes, gmt_create) VALUES ('hash1', 'call-1', 1, ?, 'b1', 1,"
                        + " 'terminal', '{}', 1, 2, ?)",
                scopeKey, now);
        Candidate candidate = store.findPending(WS, 8).getFirst();
        assertThat(store.deferUntil(candidate, dueAt)).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT wake_retry_at FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                Long.class)).isEqualTo(now - 1_000L);

        // Race fence 2: live writer refuses deferral
        jdbc.update("DELETE FROM ma_runtime_stage WHERE runtime_session_key = ?", scopeKey);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ? WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                now + 600_000L);
        assertThat(store.deferUntil(candidate, dueAt)).isFalse();

        // Race fence 3: past/non-future timestamp relative to DB clock refuses deferral (prevents clock-skew spin)
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?, wake_retry_at = ?"
                        + " WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                now - 10_000L, now + 30_000L);
        assertThat(store.deferUntil(candidate, now - 5_000L)).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT wake_retry_at FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'crashed-loop'",
                Long.class)).isEqualTo(now + 30_000L);

        // Once due, recovery attaches the Harness (verified with a due loop wakeup on the real DB clock)
        insertSession(jdbc, "t1", "due-loop", "ACTIVE", null);
        insertHead(jdbc, "t1", "due-loop", "ACTIVE", null, null, now - 10_000L, true, 1, now - 5_000L, null);
        appendLoopTx(jdbc, "t1", "due-loop", now - 2_000L);
        AtomicInteger attached = new AtomicInteger();
        doAnswer(inv -> {
            attached.incrementAndGet();
            return null;
        }).when(harness).recoverForWake("t1", "due-loop");
        recovery.scan();
        assertThat(attached.get()).isEqualTo(1);
    }

    @Test
    void closingOrArchivingASessionClearsWakeScanPending() {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        var props = new ManagedAgentProperties();
        var agentStore = new ManagedAgentStore(
                jdbc, JSON, Clock.systemUTC(), events -> {}, new JdbcManagedWorkspaceRegistry(jdbc),
                props, new SdkHarnessRules());

        insertSession(jdbc, "t1", "close-me", "ACTIVE", null);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('t1', 'close-me', 'SESSION', '', 1)");
        insertHead(jdbc, "t1", "close-me", "SEALED", null, null, null, true, 0, now - 1_000L, null);
        var closeAdm = agentStore.beginOperation("t1", "close-me", OperationKind.CLOSE, "actor", "k-close", "d-close");
        var closeClaim = agentStore.claimOperation(
                "t1", "close-me", closeAdm.operation().operationId(), "owner-1", Duration.ofSeconds(30)).orElseThrow();
        assertThat(agentStore.completeOperation(
                "t1", "close-me", closeClaim.operationId(), "owner-1", closeClaim.claimGeneration(), true)).isTrue();
        assertThat(jdbc.queryForObject(
                "SELECT is_wake_scan_pending FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'close-me'",
                Integer.class)).isZero();

        insertSession(jdbc, "t1", "archive-me", "CLOSED", null);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('t1', 'archive-me', 'SESSION', '', 1)");
        insertHead(jdbc, "t1", "archive-me", "SEALED", null, null, null, true, 0, now - 1_000L, null);
        agentStore.beginOperation("t1", "archive-me", OperationKind.ARCHIVE, "actor", "k-arch", "d-arch");
        assertThat(jdbc.queryForObject(
                "SELECT is_wake_scan_pending FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'archive-me'",
                Integer.class)).isZero();
    }

    @Test
    void asyncWorkersIsolateBlockedLoadEnforceBackpressureAndProtectTenantFairness() throws Exception {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);

        // tenant-a has 8 due sessions (s-a-00 blocks), tenant-z has 2 due sessions at the exact same timestamp
        for (int i = 0; i < 8; i++) {
            String sid = String.format("s-a-%02d", i);
            insertSession(jdbc, "tenant-a", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-a", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }
        for (int i = 0; i < 2; i++) {
            String sid = String.format("s-z-%02d", i);
            insertSession(jdbc, "tenant-z", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-z", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        CountDownLatch twoWorkersBlocked = new CountDownLatch(2);
        CountDownLatch releaseWorkers = new CountDownLatch(1);
        CountDownLatch tenantZDone = new CountDownLatch(2);
        Set<String> recovered = ConcurrentHashMap.newKeySet();

        // Part 1: Hold BOTH tenant-a fair-slice workers (s-a-00, s-a-01) so the pool fills to
        // maxInFlight = threads(2) + queueCapacity(2) = 4 with tenant-z occupying the queue slots
        // instead of tenant-a's remaining 6 sessions; verify backpressure leaves those 6 untouched.
        doAnswer(inv -> {
            String tenant = inv.getArgument(0);
            String session = inv.getArgument(1);
            if ("s-a-00".equals(session) || "s-a-01".equals(session)) {
                twoWorkersBlocked.countDown();
                releaseWorkers.await(10, TimeUnit.SECONDS);
            }
            recovered.add(tenant + "/" + session);
            if ("tenant-z".equals(tenant)) {
                tenantZDone.countDown();
            }
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());

        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(2);
        properties.getWakeRecovery().setQueueCapacity(2);
        properties.getWakeRecovery().setPageSize(4);
        properties.getWakeRecovery().setPagesPerScan(4);

        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                2, 2, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>(2));
        try {
            var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class), properties, pool, 0);
            recovery.scan();
            assertThat(twoWorkersBlocked.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(pool.getQueue()).hasSize(2);
            // Backpressure: a second scan while saturated (2 running + 2 queued = 4) submits nothing further.
            recovery.scan();
            assertThat(pool.getQueue()).hasSize(2);

            releaseWorkers.countDown();
            assertThat(tenantZDone.await(5, TimeUnit.SECONDS)).isTrue();
            pool.shutdown();
            assertThat(pool.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            releaseWorkers.countDown();
            pool.shutdownNow();
        }
        assertThat(recovered).hasSize(4).contains(
                "tenant-a/s-a-00", "tenant-a/s-a-01", "tenant-z/s-z-00", "tenant-z/s-z-01");
        // tenant-z's queued sessions took both slots on tick 1 ahead of tenant-a's remaining 6.
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-a' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isEqualTo(6);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-z' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isZero();

        // Part 2: Head-of-line isolation + single-tenant top-up past threads(2) up to maxInFlight(4):
        // block only s-a-02 on worker 1; worker 2 still completes s-a-03, s-a-04, s-a-05 while s-a-02 waits.
        CountDownLatch oneBlocked = new CountDownLatch(1);
        CountDownLatch releaseOne = new CountDownLatch(1);
        CountDownLatch siblingsDone = new CountDownLatch(3);
        ThreadPoolExecutor secondPool = new ThreadPoolExecutor(
                2, 2, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>(2));
        try {
            doAnswer(inv -> {
                String session = inv.getArgument(1);
                if ("s-a-02".equals(session)) {
                    oneBlocked.countDown();
                    releaseOne.await(10, TimeUnit.SECONDS);
                } else {
                    siblingsDone.countDown();
                }
                return null;
            }).when(harness).recoverForWake(anyString(), anyString());
            var recovery = new WakeRecovery(
                    store, harness, mock(JdbcChildResultRelayStore.class), properties, secondPool, 0);
            recovery.scan();
            assertThat(oneBlocked.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(siblingsDone.await(5, TimeUnit.SECONDS)).isTrue();
            releaseOne.countDown();
            secondPool.shutdown();
            assertThat(secondPool.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            releaseOne.countDown();
            secondPool.shutdownNow();
        }
    }

    @Test
    void concurrentScannersClaimEveryDueLoopSessionOnce() throws Exception {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        int totalSessions = 32;
        for (int i = 0; i < totalSessions; i++) {
            String sid = String.format("burst-%02d", i);
            insertSession(jdbc, "tenant-burst", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-burst", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        ConcurrentHashMap<String, AtomicInteger> deliveries = new ConcurrentHashMap<>();
        doAnswer(inv -> {
            String sid = inv.getArgument(1);
            deliveries.computeIfAbsent(sid, ignored -> new AtomicInteger()).incrementAndGet();
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());

        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(2);
        properties.getWakeRecovery().setQueueCapacity(16);
        properties.getWakeRecovery().setPageSize(16);
        properties.getWakeRecovery().setPagesPerScan(4);

        ExecutorService replicas = Executors.newFixedThreadPool(4);
        CountDownLatch ready = new CountDownLatch(4);
        CountDownLatch go = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(4);
        try {
            for (int r = 1; r <= 4; r++) {
                int seed = r * 7;
                replicas.execute(() -> {
                    var wake = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                            properties, Runnable::run, seed);
                    ready.countDown();
                    try {
                        go.await(5, TimeUnit.SECONDS);
                        wake.scan();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    } finally {
                        done.countDown();
                    }
                });
            }
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            go.countDown();
            assertThat(done.await(15, TimeUnit.SECONDS)).isTrue();
        } finally {
            replicas.shutdownNow();
        }

        assertThat(deliveries).hasSize(totalSessions);
        assertThat(deliveries.values()).allSatisfy(count -> assertThat(count.get()).isEqualTo(1));
    }

    @Test
    void queuedTaskCannotReloadSessionCompletedByPeerPastRetryWindow() throws Exception {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        insertSession(jdbc, "tenant", "straggler", "ACTIVE", null);
        insertHead(jdbc, "tenant", "straggler", "SEALED", null, null, null, true, 1, now - 5_000L, 1L);

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        AtomicInteger reloads = new AtomicInteger();
        doAnswer(inv -> {
            reloads.incrementAndGet();
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(1);
        properties.getWakeRecovery().setQueueCapacity(1);
        properties.getWakeRecovery().setClaimRetryDelay(Duration.ofMillis(100));

        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                1, 1, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>());
        CountDownLatch blockerStarted = new CountDownLatch(1);
        CountDownLatch releaseBlocker = new CountDownLatch(1);
        try {
            pool.execute(() -> {
                blockerStarted.countDown();
                try {
                    releaseBlocker.await(10, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            });
            assertThat(blockerStarted.await(5, TimeUnit.SECONDS)).isTrue();
            var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                    properties, pool, 0);
            recovery.scan();
            // The queued task outlives the retry delay before a peer claims the same Session.
            Thread.sleep(200);
            Candidate stale = store.findPending(WS, 8).getFirst();
            assertThat(store.claim(stale, 100L)).isTrue();
            // The peer's Harness completes the wake: advance the journal and clear the hint.
            jdbc.update("UPDATE ma_session_head SET journal_revision = 2, is_wake_pending = 0,"
                    + " wake_head_revision = 2 WHERE tenant_id = 'tenant' AND session_id = 'straggler'");
            assertThat(store.findPending(WS, 8)).isEmpty();
            releaseBlocker.countDown();
            pool.shutdown();
            assertThat(pool.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            releaseBlocker.countDown();
            pool.shutdownNow();
        }
        assertThat(reloads.get()).isZero();
    }

    @Test
    void closeBetweenJournalProofAndRecordPendingCannotReaddWakeIndex() throws Exception {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        var props = new ManagedAgentProperties();
        var agentStore = new ManagedAgentStore(
                jdbc, JSON, Clock.systemUTC(), events -> {}, new JdbcManagedWorkspaceRegistry(jdbc),
                props, new SdkHarnessRules());

        insertSession(jdbc, "t1", "closing-loop", "ACTIVE", null);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('t1', 'closing-loop', 'SESSION', '', 1)");
        insertHead(jdbc, "t1", "closing-loop", "ACTIVE", null, null, null, true, 0, now - 1_000L, null);
        appendLoopTx(jdbc, "t1", "closing-loop", now - 2_000L);

        var store = new JdbcWakeRecoveryStore(jdbc);
        Candidate candidate = store.findPending(WS, 8).getFirst();
        assertThat(store.hasPendingInput(candidate)).contains(true);

        var admission = agentStore.beginOperation(
                "t1", "closing-loop", OperationKind.CLOSE, "actor", "k-close-loop", "d-close-loop");
        var claim = agentStore.claimOperation(
                "t1", "closing-loop", admission.operation().operationId(), "owner-1", Duration.ofSeconds(30))
                .orElseThrow();
        assertThat(agentStore.completeOperation(
                "t1", "closing-loop", claim.operationId(), "owner-1", claim.claimGeneration(), true)).isTrue();

        assertThat(store.recordPending(candidate, true)).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT is_wake_scan_pending FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'closing-loop'",
                Integer.class)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT is_wake_pending FROM ma_session_head WHERE tenant_id = 't1' AND session_id = 'closing-loop'",
                Integer.class)).isZero();
    }

    @Test
    void wakeRecoveryPropertiesValidateDefaultsAndBounds() {
        var defaults = new ManagedAgentProperties();
        assertThat(defaults.getWakeRecovery().getThreads()).isEqualTo(4);
        assertThat(defaults.getWakeRecovery().getQueueCapacity()).isEqualTo(64);
        assertThat(defaults.getWakeRecovery().getPageSize()).isEqualTo(16);
        assertThat(defaults.getWakeRecovery().getPagesPerScan()).isEqualTo(4);
        assertThat(defaults.getWakeRecovery().getClaimRetryDelay()).isEqualTo(Duration.ofSeconds(30));

        // Dormant when session-store is disabled
        defaults.getSessionStore().setEnabled(false);
        defaults.getWakeRecovery().setThreads(0);
        assertThatCode(defaults::validateForPreflight).doesNotThrowAnyException();

        // Active when session-store is enabled
        for (var bad : List.<java.util.function.Consumer<ManagedAgentProperties>>of(
                p -> p.getWakeRecovery().setThreads(0),
                p -> p.getWakeRecovery().setQueueCapacity(0),
                p -> p.getWakeRecovery().setPageSize(0),
                p -> p.getWakeRecovery().setPagesPerScan(0),
                p -> p.getWakeRecovery().setClaimRetryDelay(Duration.ZERO),
                p -> p.getWakeRecovery().setClaimRetryDelay(null))) {
            var props = new ManagedAgentProperties();
            props.getSessionStore().setEnabled(true);
            bad.accept(props);
            assertThatThrownBy(props::validateForPreflight)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Wake-recovery");
        }

        var tooLong = new ManagedAgentProperties();
        tooLong.getSessionStore().setEnabled(true);
        tooLong.getWakeRecovery().setClaimRetryDelay(Duration.ofSeconds(31));
        assertThatThrownBy(tooLong::validateForPreflight)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("claim-retry-delay");
    }

    @Test
    void pagesPerScanOneStillEnforcesTenantFairSliceAndYieldsToWaitingTenant() {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        for (int i = 0; i < 8; i++) {
            String sid = String.format("p1-a-%02d", i);
            insertSession(jdbc, "tenant-a", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-a", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }
        for (int i = 0; i < 2; i++) {
            String sid = String.format("p1-z-%02d", i);
            insertSession(jdbc, "tenant-z", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-z", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(2);
        properties.getWakeRecovery().setQueueCapacity(2);
        properties.getWakeRecovery().setPageSize(4);
        properties.getWakeRecovery().setPagesPerScan(1);

        List<Runnable> queued = new ArrayList<>();
        var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                properties, task -> queued.add(task), 0);
        recovery.scan();
        assertThat(queued).hasSize(4);
        queued.forEach(Runnable::run);

        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-a' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isEqualTo(6);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-z' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-a' AND wake_retry_at > "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isEqualTo(2);
    }

    @Test
    void pageEndTenantSaturationStillYieldsToWaitingTenant() {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        for (int i = 0; i < 8; i++) {
            String sid = String.format("p2-a-%02d", i);
            insertSession(jdbc, "tenant-a", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-a", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }
        for (int i = 0; i < 2; i++) {
            String sid = String.format("p2-z-%02d", i);
            insertSession(jdbc, "tenant-z", sid, "ACTIVE", null);
            insertHead(jdbc, "tenant-z", sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }

        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(2);
        properties.getWakeRecovery().setQueueCapacity(2);
        properties.getWakeRecovery().setPageSize(2);
        properties.getWakeRecovery().setPagesPerScan(1);

        List<Runnable> queued = new ArrayList<>();
        var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                properties, task -> queued.add(task), 0);
        recovery.scan();
        assertThat(queued).hasSize(4);
        queued.forEach(Runnable::run);

        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-a' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isEqualTo(6);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-z' AND wake_retry_at <= "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = 'tenant-a' AND wake_retry_at > "
                        + ManagedSchemaTime.SQL_NOW, Integer.class)).isEqualTo(2);
    }

    @Test
    void discoversBootLapsedHeadsBeyondSixtyFourSuspectBoots() {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        for (int i = 0; i < 70; i++) {
            jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch,"
                            + " gmt_create, gmt_modified) VALUES (?, ?, ?, 2, 1, 1)",
                    String.format("bumped-%02d", i), "pod-bumped-" + i, now + 600_000 + i);
            jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch,"
                            + " gmt_create, gmt_modified) VALUES (?, ?, ?, 1, 1, 1)",
                    String.format("expired-%02d", i), "pod-expired-" + i, now - 120_000 + i * 100);
        }
        insertSession(jdbc, "t-bumped", "stranded-bumped", "ACTIVE", null);
        insertHead(jdbc, "t-bumped", "stranded-bumped", "ACTIVE", "bumped-69", 1L,
                now + 600_000, true, 1, now - 1_000, null);
        insertSession(jdbc, "t-expired", "stranded-expired", "ACTIVE", null);
        insertHead(jdbc, "t-expired", "stranded-expired", "ACTIVE", "expired-69", 1L,
                now + 600_000, true, 1, now - 2_000, null);

        var store = new JdbcWakeRecoveryStore(jdbc);
        assertThat(store.findPending(WS, 16)).extracting(Candidate::sessionId)
                .containsExactly("stranded-expired", "stranded-bumped");
    }

    @Test
    void pageStartRotationOffsetsFirstClaimByReplicaSeed() {
        var candidates = List.of(
                new Candidate("t1", WS, "s0", 1, 2, 0, null, null, true),
                new Candidate("t1", WS, "s1", 1, 2, 0, null, null, true),
                new Candidate("t1", WS, "s2", 1, 2, 0, null, null, true),
                new Candidate("t1", WS, "s3", 1, 2, 0, null, null, true));
        for (int seed : List.of(1, 2)) {
            WakeRecoveryStore store = mock(WakeRecoveryStore.class);
            HarnessConnector harness = mock(HarnessConnector.class);
            when(harness.isAvailable()).thenReturn(true);
            when(store.suspectBoots()).thenReturn(List.of());
            when(store.findPendingPage(WS, 16, Set.of(), Set.of(), null, List.of()))
                    .thenReturn(new PendingPage(candidates, null));
            when(store.claim(any(Candidate.class), anyLong())).thenReturn(true);
            List<String> order = new ArrayList<>();
            doAnswer(inv -> {
                order.add(inv.<String>getArgument(1));
                return null;
            }).when(harness).recoverForWake(anyString(), anyString());
            var properties = new ManagedAgentProperties();
            properties.getSessionStore().setWorkspaceId(WS);
            var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                    properties, Runnable::run, seed);
            recovery.scan();
            assertThat(order).containsExactlyElementsOf(seed == 1
                    ? List.of("s2", "s3", "s0", "s1")
                    : List.of("s3", "s0", "s1", "s2"));
        }
    }

    @Test
    void scanReadsSuspectBootsOnceAcrossMultiPageFetch() {
        DataSource source = emptySource();
        ManagedSchema.initialize(source);
        var counting = new BootCountingJdbcTemplate(source);
        long now = dbNow(counting);
        counting.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch,"
                + " gmt_create, gmt_modified) VALUES ('boot-stale', 'pod-stale', ?, 1, 1, 1)", now - 60_000L);
        for (int i = 0; i < 8; i++) {
            String sid = String.format("bootpage-%02d", i);
            insertSession(counting, "tenant-" + i, sid, "ACTIVE", null);
            insertHead(counting, "tenant-" + i, sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }
        var store = new JdbcWakeRecoveryStore(counting);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(4);
        properties.getWakeRecovery().setQueueCapacity(64);
        properties.getWakeRecovery().setPageSize(2);
        properties.getWakeRecovery().setPagesPerScan(4);
        List<Runnable> queued = new ArrayList<>();
        var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                properties, task -> queued.add(task), 0);
        recovery.scan();
        assertThat(counting.bootQueries.get()).isEqualTo(1);
        queued.forEach(Runnable::run);
        assertThat(counting.queryForObject(
                "SELECT COUNT(*) FROM ma_session_head WHERE wake_retry_at <= " + ManagedSchemaTime.SQL_NOW,
                Integer.class)).isZero();
    }

    @Test
    void queuedInFlightBeyondSqlExclusionLimitSingleTenantDoesNotStarveScanPages() {
        assertThat(wakeScanQueueCounts(false))
                .containsExactly(50, 114, 178, 242, 258, 258, 258, 258);
    }

    @Test
    void queuedInFlightBeyondSqlExclusionLimitDistinctTenantsDoNotStarveScanPages() {
        assertThat(wakeScanQueueCounts(true))
                .containsExactly(64, 128, 192, 256, 258, 258, 258, 258);
    }

    private List<Integer> wakeScanQueueCounts(boolean distinctTenants) {
        DataSource source = initializedSource();
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long now = dbNow(jdbc);
        for (int i = 0; i < 300; i++) {
            String tenant = distinctTenants ? String.format("tenant-%03d", i) : "tenant-a";
            String sid = String.format("bulk-%03d", i);
            insertSession(jdbc, tenant, sid, "ACTIVE", null);
            insertHead(jdbc, tenant, sid, "SEALED", null, null, null, true, 1, now - 5_000L, 1L);
        }
        var store = new JdbcWakeRecoveryStore(jdbc);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId(WS);
        properties.getWakeRecovery().setThreads(2);
        properties.getWakeRecovery().setQueueCapacity(256);
        properties.getWakeRecovery().setPageSize(16);
        properties.getWakeRecovery().setPagesPerScan(4);
        List<Runnable> queued = new ArrayList<>();
        var recovery = new WakeRecovery(store, harness, mock(JdbcChildResultRelayStore.class),
                properties, task -> queued.add(task), 0);
        List<Integer> counts = new ArrayList<>();
        for (int scan = 0; scan < 8; scan++) {
            recovery.scan();
            counts.add(queued.size());
        }
        return counts;
    }

    private static final class BootCountingJdbcTemplate extends ManagedSchemaJdbcTemplate {
        private final AtomicInteger bootQueries = new AtomicInteger();

        BootCountingJdbcTemplate(DataSource source) {
            super(source);
        }

        @Override
        public void query(String sql, RowCallbackHandler handler) {
            if (sql.contains("SELECT boot_id, lease_epoch, lease_until FROM ma_harness_boot")) {
                bootQueries.incrementAndGet();
            }
            super.query(sql, handler);
        }
    }
}
