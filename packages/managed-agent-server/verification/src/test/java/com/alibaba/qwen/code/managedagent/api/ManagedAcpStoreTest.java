package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedAcpStoreTest {
    private final TenantContext tenant = new TenantContext("tenant-1", "actor-1");
    private final TenantContext otherActor = new TenantContext("tenant-1", "actor-2");
    private JdbcTemplate jdbc;
    private ManagedAcpStore store;

    @BeforeEach
    void setUp() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:acp-store-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new ManagedAcpStore(jdbc, new ObjectMapper());
    }

    @Test
    void storesOnlyHashedConnectionIdAndEnforcesTenantActorIsolation() {
        String id = store.createConnection(tenant, true);
        String storedHash = jdbc.queryForObject("SELECT connection_hash FROM ma_acp_connection", String.class);
        assertThat(storedHash).isEqualTo(ManagedAcpStore.hash(id)).isNotEqualTo(id);

        assertThat(store.requireConnection(tenant, id).notices()).isTrue();
        assertThatThrownBy(() -> store.requireConnection(otherActor, id))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(404);
    }

    @Test
    void rejectsDuplicateOpenWithoutLastEventIdButSupersedesWithLastEventId() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        store.bindSession(hash, "s1", 0L, null, 0L);

        var first = store.openSessionStream(tenant, id, "s1", null, 0L);
        assertThat(first.generation()).isEqualTo(1L);
        store.recordSessionEmittedId(hash, "s1", 201L);

        // Second open without Last-Event-ID while lease is active returns 409.
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", null, 2L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(409);

        // Reconnect with valid Last-Event-ID supersedes gen 1 -> gen 2; releasing gen 1 does not release gen 2.
        var second = store.openSessionStream(tenant, id, "s1", 201L, 2L);
        assertThat(second.generation()).isEqualTo(2L);
        assertThat(store.isSessionWriterActive(hash, "s1", 1L)).isFalse();
        assertThat(store.isSessionWriterActive(hash, "s1", 2L)).isTrue();
        store.releaseSessionLease(hash, "s1", 1L);
        assertThat(store.isSessionWriterActive(hash, "s1", 2L)).isTrue();

        // Out-of-range Last-Event-ID returns 410.
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", 999L, 2L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(410);

        // Terminal session stream close rejects further opens with 410.
        store.closeSessionStream(hash, "s1");
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", null, 2L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_stream_closed");
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", 201L, 2L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_replay_expired");
    }

    @Test
    void enforcesSinglePromptSlotAndDeduplicatesApprovalRepliesWithRollback() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        store.bindSession(hash, "s1", 0L, null, 0L);
        store.openSessionStream(tenant, id, "s1", null, 0L);

        String key = store.reservePrompt(hash, "s1", "3");
        assertThatThrownBy(() -> store.reservePrompt(hash, "s1", "4"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");
        assertThatThrownBy(() -> store.reservePrompt(hash, "s1", "3"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_request_pending");

        store.markPromptTracking(hash, "s1", key, "turn-1");
        assertThat(store.tryRecordAnsweredAction(hash, "s1", key, "act-1")).isTrue();
        assertThat(store.tryRecordAnsweredAction(hash, "s1", key, "act-1")).isFalse();

        // Rollback allows a clean retry if downstream actions.respond failed.
        store.removeAnsweredAction(hash, "s1", key, "act-1");
        assertThat(store.tryRecordAnsweredAction(hash, "s1", key, "act-1")).isTrue();

        store.markPromptDone(hash, "s1", key);
        // After DONE, the previous prompt correlation remains readable until overwritten by the next prompt.
        var done = store.requireBinding(hash, "s1");
        assertThat(done.promptTurnId()).isEqualTo("turn-1");
        assertThat(done.promptRpcIdJson()).isEqualTo("3");
        assertThat(store.reservePrompt(hash, "s1", "4")).isNotBlank();
    }

    @Test
    void sweepsExpiredConnectionsAndCascadesBindingsAndControlRequests() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        store.bindSession(hash, "s1", 0L, null, 0L);
        store.enqueueControlCompleted(hash, "2", "session/new", "s1", "ws", ".", "{\"sessionId\":\"s1\"}");

        jdbc.update("UPDATE ma_acp_connection SET expires_at = 1 WHERE connection_hash = ?", hash);
        store.sweepExpired();

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_connection", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_session_binding", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_control_request", Long.class)).isZero();
    }

    @Test
    void concurrentLastEventIdReconnectsClaimDistinctGenerationsAndControlDeduplicatesRpcId() throws Exception {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        store.enqueueControlPending(hash, "2", "session/load", "s1", "ws", ".");
        assertThatThrownBy(() -> store.enqueueControlPending(hash, "2", "session/load", "s1", "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_request_pending");
        assertThatThrownBy(() -> store.enqueueControlPending(hash, "3", "session/load", "s1", "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");

        store.bindSession(hash, "s1", 0L, null, 0L);
        store.openSessionStream(tenant, id, "s1", null, 0L);
        store.recordSessionEmittedId(hash, "s1", 100L);

        int callers = 6;
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(callers);
        List<Long> gens = Collections.synchronizedList(new ArrayList<>());
        for (int index = 0; index < callers; index++) {
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    gens.add(store.openSessionStream(tenant, id, "s1", 100L, 1L).generation());
                } catch (ManagedAgentException ignored) {
                    // Acceptable if CAS retries exhaust under contention.
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        assertThat(gens).isNotEmpty();
        assertThat(new HashSet<>(gens)).hasSize(gens.size());
        long winner = Collections.max(gens);
        for (long gen : gens) {
            assertThat(store.isSessionWriterActive(hash, "s1", gen)).isEqualTo(gen == winner);
        }
    }
}
