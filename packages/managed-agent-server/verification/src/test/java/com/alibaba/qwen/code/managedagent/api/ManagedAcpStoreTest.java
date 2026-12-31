package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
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
    void supersedesActiveStreamWithOrWithoutLastEventIdAndFencesPriorWriter() {
        String id = store.createConnection(tenant, false);
        var control1 = store.openControlStream(tenant, id, null);
        String hash = control1.connection().hash();
        assertThat(control1.generation()).isEqualTo(1L);
        store.recordControlEmittedId(hash, control1.generation(), 1_999_999L);

        // Second control open without Last-Event-ID supersedes gen 1 -> gen 2, fences gen 1, and reads fresh cursor.
        var control2 = store.openControlStream(tenant, id, null);
        assertThat(control2.generation()).isEqualTo(2L);
        assertThat(control2.connection().controlLastEmittedId()).isEqualTo(1_999_999L);
        assertThat(store.isControlWriterActive(hash, 1L)).isFalse();
        assertThat(store.isControlWriterActive(hash, 2L)).isTrue();
        store.releaseControlLease(hash, 1L);
        assertThat(store.isControlWriterActive(hash, 2L)).isTrue();

        store.bindSession(hash, "s1", 0L, null, 0L);

        var first = store.openSessionStream(tenant, id, "s1", null, 0L);
        assertThat(first.generation()).isEqualTo(1L);
        store.recordSessionEmittedId(hash, "s1", first.generation(), 201L);

        // Second session open without Last-Event-ID supersedes gen 1 -> gen 2 and fences gen 1.
        var takenOver = store.openSessionStream(tenant, id, "s1", null, 2L);
        assertThat(takenOver.generation()).isEqualTo(2L);
        assertThat(store.isSessionWriterActive(hash, "s1", 1L)).isFalse();
        assertThat(store.isSessionWriterActive(hash, "s1", 2L)).isTrue();
        store.releaseSessionLease(hash, "s1", 1L);
        assertThat(store.isSessionWriterActive(hash, "s1", 2L)).isTrue();

        // Reconnect with valid Last-Event-ID supersedes gen 2 -> gen 3; releasing gen 2 does not release gen 3.
        var second = store.openSessionStream(tenant, id, "s1", 201L, 2L);
        assertThat(second.generation()).isEqualTo(3L);
        assertThat(store.isSessionWriterActive(hash, "s1", 2L)).isFalse();
        assertThat(store.isSessionWriterActive(hash, "s1", 3L)).isTrue();
        store.releaseSessionLease(hash, "s1", 2L);
        assertThat(store.isSessionWriterActive(hash, "s1", 3L)).isTrue();

        // Out-of-range Last-Event-ID returns 410.
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", 999L, 2L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(410);

        // Terminal session stream close rejects further opens with 410.
        store.closeSessionStream(hash, "s1", second.generation());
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
        var reserved = store.reserveControlPending(hash, "2", "session/new", "s1", "ws", ".");
        assertThat(store.completeControlRequest(reserved.id(), "s1", "{\"sessionId\":\"s1\"}")).isTrue();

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
        var pending = store.reserveControlPending(hash, "2", "session/load", "s1", "ws", ".");
        assertThatThrownBy(() -> store.reserveControlPending(hash, "2", "session/load", "s1", "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_request_pending");
        assertThatThrownBy(() -> store.reserveControlPending(hash, "3", "session/load", "s1", "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");
        // Even after completion, reusing the same control RPC ID on the same connection is rejected atomically.
        assertThat(store.completeControlRequest(pending.id(), "s1", "{}")).isTrue();
        assertThatThrownBy(() -> store.reserveControlPending(hash, "2", "session/load", "s1", "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_request_pending");

        // Concurrent retries with the same new control RPC ID admit exactly one reservation.
        CountDownLatch ctrlStart = new CountDownLatch(1);
        CountDownLatch ctrlDone = new CountDownLatch(6);
        List<Object> ctrlResults = Collections.synchronizedList(new ArrayList<>());
        for (int index = 0; index < 6; index++) {
            Thread.startVirtualThread(() -> {
                try {
                    ctrlStart.await();
                    ctrlResults.add(store.reserveControlPending(hash, "9", "session/new", null, "ws", "."));
                } catch (Throwable error) {
                    ctrlResults.add(error);
                } finally {
                    ctrlDone.countDown();
                }
            });
        }
        ctrlStart.countDown();
        assertThat(ctrlDone.await(10, TimeUnit.SECONDS)).isTrue();
        assertThat(ctrlResults).filteredOn(ManagedAcpStore.ControlReservation.class::isInstance).hasSize(1);
        assertThat(ctrlResults).filteredOn(item -> item instanceof ManagedAgentException error
                && error.getStatus() == 409).hasSize(5);

        store.bindSession(hash, "s1", 0L, null, 0L);
        var opened = store.openSessionStream(tenant, id, "s1", null, 0L);
        store.recordSessionEmittedId(hash, "s1", opened.generation(), 100L);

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

    @Test
    void admittingTimestampSurvivesLeaseRenewAndBindSessionGuardsLivePromptsAndFloor() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        assertThat(store.bindSession(hash, "s1", 5L, null, 5L)).isTrue();
        var stream = store.openSessionStream(tenant, id, "s1", null, 5L);

        String promptKey = store.reservePrompt(hash, "s1", "3");
        Long admittedAt = store.requireBinding(hash, "s1").promptAdmittedAt();
        assertThat(admittedAt).isNotNull();

        // Lease renewal and Last-Event-ID reconnect must not push prompt_admitted_at forward.
        assertThat(store.renewSessionLease(hash, "s1", stream.generation())).isTrue();
        var resumed = store.openSessionStream(tenant, id, "s1", 500L, 5L);
        assertThat(resumed.binding().promptAdmittedAt()).isEqualTo(admittedAt);

        // Concurrent bindSession must not overwrite a live ADMITTING prompt or set adopt_turn_id.
        assertThat(store.bindSession(hash, "s1", 2L, "turn-old", 2L)).isFalse();
        var guarded = store.requireBinding(hash, "s1");
        assertThat(guarded.promptState()).isEqualTo("ADMITTING");
        assertThat(guarded.adoptTurnId()).isNull();
        assertThat(guarded.streamFloorSeq()).isEqualTo(5L);

        // Once stale ADMITTING moves to ERROR, a late markPromptTracking loses CAS.
        store.markPromptError(hash, "s1", promptKey, 500, "acp_request_failed", "timed out");
        assertThat(store.markPromptTracking(hash, "s1", promptKey, "turn-late"))
                .isEqualTo(ManagedAcpStore.TrackingResult.LOST);
        store.markPromptDone(hash, "s1", promptKey);

        // Repeated session/load after DONE never rewinds stream_floor_seq backwards.
        assertThat(store.bindSession(hash, "s1", 2L, null, 2L)).isTrue();
        assertThat(store.requireBinding(hash, "s1").streamFloorSeq()).isEqualTo(5L);
        assertThat(store.bindSession(hash, "s1", 8L, null, 8L)).isTrue();
        assertThat(store.requireBinding(hash, "s1").streamFloorSeq()).isEqualTo(8L);
    }

    @Test
    void fencesDurableCloseAndRecordWritesByGenerationAndAcceptsOver32SequentialActions() {
        String id = store.createConnection(tenant, false);
        var ctrl1 = store.openControlStream(tenant, id, null);
        String hash = ctrl1.connection().hash();
        store.recordControlEmittedId(hash, ctrl1.generation(), 5L);
        var ctrl2 = store.openControlStream(tenant, id, 5L);
        // Superseded control gen 1 cannot advance control_last_emitted_id or close the live connection.
        store.recordControlEmittedId(hash, ctrl1.generation(), 999L);
        store.closeConnectionForControlWriter(hash, ctrl1.generation());
        assertThat(store.requireConnection(tenant, id).controlLastEmittedId()).isEqualTo(5L);
        store.recordControlEmittedId(hash, ctrl2.generation(), 10L);
        assertThat(store.requireConnection(tenant, id).controlLastEmittedId()).isEqualTo(10L);

        // Unattached session binding can be cleaned up; attached binding is preserved.
        store.bindSession(hash, "s-orphan", 0L, null, 0L);
        store.unbindUnattachedSession(hash, "s-orphan");
        assertThat(store.findBinding(hash, "s-orphan")).isEmpty();

        store.bindSession(hash, "s1", 0L, null, 0L);
        var sess1 = store.openSessionStream(tenant, id, "s1", null, 0L);
        store.recordSessionEmittedId(hash, "s1", sess1.generation(), 100L);
        var sess2 = store.openSessionStream(tenant, id, "s1", 100L, 1L);
        // Superseded session gen 1 cannot close gen 2 or advance last_emitted_id.
        store.closeSessionStream(hash, "s1", sess1.generation());
        store.recordSessionEmittedId(hash, "s1", sess1.generation(), 999L);
        assertThat(store.isSessionWriterActive(hash, "s1", sess2.generation())).isTrue();
        assertThat(store.requireBinding(hash, "s1").streamClosedAt()).isNull();
        assertThat(store.requireBinding(hash, "s1").lastEmittedId()).isEqualTo(100L);

        // completePromptError fences stale generation and records prompt_error_event_id atomically.
        String errKey = store.reservePrompt(hash, "s1", "39");
        store.markPromptError(hash, "s1", errKey, 500, "acp_request_failed", "boom");
        assertThat(store.completePromptError(hash, "s1", sess1.generation(), errKey, 166L)).isFalse();
        assertThat(store.requireBinding(hash, "s1").promptState()).isEqualTo("ERROR");
        assertThat(store.completePromptError(hash, "s1", sess2.generation(), errKey, 166L)).isTrue();
        var afterErr = store.requireBinding(hash, "s1");
        assertThat(afterErr.promptState()).isEqualTo("DONE");
        assertThat(afterErr.promptErrorEventId()).isEqualTo(166L);
        assertThat(afterErr.lastEmittedId()).isEqualTo(100L);

        // Adopted action snapshot is generation-fenced and immutable across reconnects.
        store.bindSession(hash, "s-adopt", 2L, "turn-adopt", 2L);
        var adopt1 = store.openSessionStream(tenant, id, "s-adopt", null, 2L);
        String adoptKey = adopt1.binding().promptKey();
        assertThat(store.getOrRegisterAdoptActions(hash, "s-adopt", adopt1.generation(), adoptKey,
                List.of("a0", "a1", "a2"))).containsExactly("a0", "a1", "a2");
        var adopt2 = store.openSessionStream(tenant, id, "s-adopt", 204L, 2L);
        assertThat(store.getOrRegisterAdoptActions(hash, "s-adopt", adopt1.generation(), adoptKey,
                List.of("stale"))).isEmpty();
        assertThat(store.getOrRegisterAdoptActions(hash, "s-adopt", adopt2.generation(), adoptKey,
                List.of("a1", "a2"))).containsExactly("a0", "a1", "a2");

        // More than 32 sequential distinct permission approvals in a single Turn are all accepted.
        String promptKey = store.reservePrompt(hash, "s1", "40");
        store.markPromptTracking(hash, "s1", promptKey, "turn-long");
        for (int index = 0; index < 40; index++) {
            String actionId = "act-" + index;
            assertThat(store.tryRecordAnsweredAction(hash, "s1", promptKey, actionId))
                    .as("action %s should be admitted", actionId)
                    .isTrue();
            assertThat(store.tryRecordAnsweredAction(hash, "s1", promptKey, actionId)).isFalse();
        }
        store.removeAnsweredAction(hash, "s1", promptKey, "act-39");
        assertThat(store.tryRecordAnsweredAction(hash, "s1", promptKey, "act-39")).isTrue();

        // Active control writer closeConnectionForControlWriter closes the connection and bindings.
        store.closeConnectionForControlWriter(hash, ctrl2.generation());
        assertThatThrownBy(() -> store.requireConnection(tenant, id))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getStatus())
                .isEqualTo(404);
    }

    @Test
    void reopeningClosedBindingEnforcesPerConnectionSessionCap() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        for (int index = 0; index < ManagedAcpStore.MAX_SESSIONS; index++) {
            assertThat(store.bindSession(hash, "s-" + index, 0L, null, 0L)).isTrue();
        }
        var closedStream = store.openSessionStream(tenant, id, "s-0", null, 0L);
        store.closeSessionStream(hash, "s-0", closedStream.generation());
        // Closing s-0 frees one active slot for a 17th distinct session.
        assertThat(store.bindSession(hash, "s-16", 0L, null, 0L)).isTrue();
        // Attempting to reopen s-0 while 16 active sessions exist must fail with 429 acp_session_limit.
        assertThatThrownBy(() -> store.bindSession(hash, "s-0", 0L, null, 0L))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException refused = (ManagedAgentException) error;
                    assertThat(refused.getStatus()).isEqualTo(429);
                    assertThat(refused.getCode()).isEqualTo("acp_session_limit");
                });
    }

    @Test
    void controlPruningSequentialSessionReuseMultiBatchSweepAndAdmittingCancelWork() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();

        // R2-2: sequential delivered control requests prune old terminal rows instead of failing at 257.
        for (int index = 1; index <= ManagedAcpStore.MAX_CONTROL_REQUESTS + 4; index++) {
            var res = store.reserveControlPending(hash, String.valueOf(index), "session/load", "s-ctrl", "ws", ".");
            assertThat(store.completeControlRequest(res.id(), "s-ctrl", "{}")).isTrue();
            Long replyId = store.assignControlRequestEventId(hash, control.generation(), res.id());
            assertThat(replyId).isNotNull();
            store.recordControlEmittedId(hash, control.generation(), replyId);
        }
        Long remainingControl = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_acp_control_request WHERE connection_hash = ?", Long.class, hash);
        assertThat(remainingControl).isLessThan((long) ManagedAcpStore.MAX_CONTROL_REQUESTS);

        // R2-6: 16 sessions whose streams ended cleanly (releaseSessionLease) free concurrency slots for the 17th.
        for (int index = 0; index < ManagedAcpStore.MAX_SESSIONS; index++) {
            String sid = "s-seq-" + index;
            assertThat(store.bindSession(hash, sid, 0L, null, 0L)).isTrue();
            var opened = store.openSessionStream(tenant, id, sid, null, 0L);
            store.releaseSessionLease(hash, sid, opened.generation());
        }
        assertThat(store.bindSession(hash, "s-seq-16", 0L, null, 0L)).isTrue();

        // R2-1: cancel arriving during ADMITTING is preserved and surfaced by markPromptTracking.
        var cancelStream = store.openSessionStream(tenant, id, "s-seq-16", null, 0L);
        String promptKey = store.reservePrompt(hash, "s-seq-16", "500");
        assertThat(store.requestAdmittingCancel(hash, "s-seq-16", promptKey)).isTrue();
        assertThat(store.markPromptTracking(hash, "s-seq-16", promptKey, "turn-cancel"))
                .isEqualTo(ManagedAcpStore.TrackingResult.CANCEL_REQUESTED);
        store.markPromptDone(hash, "s-seq-16", promptKey);
        store.releaseSessionLease(hash, "s-seq-16", cancelStream.generation());

        // R2-5: explicit close deletes immediately (no retained zombie row), and sweepExpired drains > 64 rows per tick.
        store.closeConnection(tenant, id);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_acp_connection WHERE connection_hash = ?", Long.class, hash)).isZero();
        for (int index = 0; index < 80; index++) {
            store.createConnection(tenant, false);
        }
        jdbc.update("UPDATE ma_acp_connection SET expires_at = 1");
        String liveId = store.createConnection(tenant, false);
        store.sweepExpired();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_connection", Long.class)).isEqualTo(1L);
        assertThat(store.requireConnection(tenant, liveId)).isNotNull();
    }

    @Test
    void sessionScopedRequestsIsolateFromControlAssignMonotonicEventIdsPruneAndCloseBinding() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();
        store.bindSession(hash, "s1", 0L, null, 0L);
        var stream = store.openSessionStream(tenant, id, "s1", null, 0L);

        // A pending SESSION request does not block a concurrent CONTROL request and vice versa.
        var sessionReq = store.reserveSessionPending(hash, "10", "session/set_mode", "s1");
        var controlReq = store.reserveControlPending(hash, "11", "session/list", null, null, null);
        assertThat(store.listControlRequestsFrom(hash, 1L)).hasSize(1);
        assertThat(store.listControlRequestsFrom(hash, 1L).getFirst().method()).isEqualTo("session/list");
        assertThat(store.listSessionRequests(hash, "s1", 0L)).hasSize(1);
        assertThat(store.listSessionRequests(hash, "s1", 0L).getFirst().streamScope())
                .isEqualTo(ManagedAcpStore.SCOPE_SESSION);

        // Second concurrent PENDING SESSION request on the same session is rejected with acp_busy.
        assertThatThrownBy(() -> store.reserveSessionPending(hash, "12", "session/set_model", "s1"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");

        // Completing and assigning emitted_event_id is CAS- and generation-fenced and filters Last-Event-ID replay.
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), sessionReq.id(), 67L)).isFalse();
        assertThat(store.completeControlRequest(sessionReq.id(), "s1", "{}")).isTrue();
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation() + 1L, sessionReq.id(), 67L))
                .isFalse();
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), sessionReq.id(), 67L)).isTrue();
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), sessionReq.id(), 68L)).isFalse();
        // A second settled SESSION request cannot be assigned an already-used emitted_event_id.
        var dupReq = store.reserveSessionPending(hash, "13", "session/cancel", "s1");
        assertThat(store.completeControlRequest(dupReq.id(), "s1", "{}")).isTrue();
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), dupReq.id(), 67L)).isFalse();
        assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), dupReq.id(), 68L)).isTrue();
        assertThat(store.listSessionRequests(hash, "s1", 66L)).hasSize(2);
        assertThat(store.listSessionRequests(hash, "s1", 68L)).isEmpty();
        assertThat(store.completeControlRequest(controlReq.id(), null, "{\"sessions\":[]}")).isTrue();
        Long controlReplyId = store.assignControlRequestEventId(hash, control.generation(), controlReq.id());
        assertThat(controlReplyId).isNotNull();
        store.recordControlEmittedId(hash, control.generation(), controlReplyId);

        // Delivered SESSION requests prune cleanly past MAX_CONTROL_REQUESTS.
        for (int index = 100; index < 100 + ManagedAcpStore.MAX_CONTROL_REQUESTS + 4; index++) {
            var res = store.reserveSessionPending(hash, String.valueOf(index), "session/cancel", "s1");
            assertThat(store.completeControlRequest(res.id(), "s1", "{}")).isTrue();
            assertThat(store.assignSessionRequestEventId(hash, "s1", stream.generation(), res.id(), index)).isTrue();
        }
        Long remaining = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_acp_control_request WHERE connection_hash = ?", Long.class, hash);
        assertThat(remaining).isLessThan((long) ManagedAcpStore.MAX_CONTROL_REQUESTS);

        // closeSessionBinding terminates the session stream and reclaims pending/undelivered SESSION rows.
        var stranded = store.reserveSessionPending(hash, "999", "session/set_mode", "s1");
        assertThat(store.isSessionWriterActive(hash, "s1", stream.generation())).isTrue();
        store.closeSessionBinding(hash, "s1");
        assertThat(store.completeControlRequest(stranded.id(), "s1", "{}")).isFalse();
        assertThat(store.listSessionRequests(hash, "s1", 0L)).isEmpty();
        assertThat(store.isSessionWriterActive(hash, "s1", stream.generation())).isFalse();
        assertThatThrownBy(() -> store.openSessionStream(tenant, id, "s1", null, 0L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_stream_closed");
    }

    @Test
    void preAttachBuffersControlAndSessionWorkWhileClosedBindingReturns410AndListsTrackingBindings() {
        String id = store.createConnection(tenant, false);
        String hash = ManagedAcpStore.hash(id);

        // Pre-attach control request buffers in SQL while control_stream_gen == 0 and drains on open.
        var ctrl = store.reserveControlPending(hash, "2", "session/new", null, "ws", ".");
        assertThat(store.completeControlRequest(ctrl.id(), "s1", "{\"sessionId\":\"s1\"}")).isTrue();
        var control = store.openControlStream(tenant, id, null);
        assertThat(control.generation()).isEqualTo(1L);
        assertThat(store.listControlRequestsFrom(hash, 1L)).hasSize(1);

        // Pre-attach session binding (stream_gen == 0) permits requireOpenBinding and reservePrompt.
        assertThat(store.bindSession(hash, "s1", 0L, null, 0L)).isTrue();
        assertThat(store.bindSession(hash, "s2", 0L, null, 0L)).isTrue();
        assertThat(store.requireOpenBinding(hash, "s1").streamGen()).isZero();
        String key = store.reservePrompt(hash, "s1", "3");
        assertThat(store.markPromptTracking(hash, "s1", key, "turn-pre"))
                .isEqualTo(ManagedAcpStore.TrackingResult.TRACKING);
        assertThat(store.listTrackingBindings(hash))
                .extracting(ManagedAcpStore.SessionBinding::sessionId)
                .containsExactly("s1");

        // Closing the binding rejects further requireOpenBinding and reservePrompt with 410 acp_stream_closed.
        store.markPromptDone(hash, "s1", key);
        store.closeSessionBinding(hash, "s1");
        assertThat(store.listTrackingBindings(hash)).isEmpty();
        assertThatThrownBy(() -> store.requireOpenBinding(hash, "s1"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException refused = (ManagedAgentException) error;
                    assertThat(refused.getStatus()).isEqualTo(410);
                    assertThat(refused.getCode()).isEqualTo("acp_stream_closed");
                });
        assertThatThrownBy(() -> store.reservePrompt(hash, "s1", "4"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException refused = (ManagedAgentException) error;
                    assertThat(refused.getStatus()).isEqualTo(410);
                    assertThat(refused.getCode()).isEqualTo("acp_stream_closed");
                });
    }

    @Test
    void sessionPermissionExemptFromSinglePendingControlGateButEnforcesRpcIdAndCap() {
        String id = store.createConnection(tenant, false);
        String hash = ManagedAcpStore.hash(id);

        // Pending session/load blocks another regular CONTROL request with 409 acp_busy.
        var pendingLoad = store.reserveControlPending(hash, "10", "session/load", "s2", "ws", ".");
        assertThatThrownBy(() -> store.reserveControlPending(hash, "11", "session/new", null, "ws", "."))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");

        // Synchronous session/permission bypasses the single-pending CONTROL gate, even concurrently.
        var perm1 = store.reserveControlPending(hash, "12", "session/permission", "s1", null, null);
        var perm2 = store.reserveControlPending(hash, "13", "session/permission", "s1", null, null);
        assertThat(perm1.id()).isGreaterThan(pendingLoad.id());
        assertThat(perm2.id()).isGreaterThan(perm1.id());

        // Duplicate RPC ID on session/permission is still rejected with 409 acp_request_pending.
        assertThatThrownBy(() -> store.reserveControlPending(hash, "12", "session/permission", "s1", null, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_request_pending");

        // Once session/load finishes, an in-flight session/permission does not block a regular CONTROL request.
        assertThat(store.completeControlRequest(pendingLoad.id(), "s2", "{}")).isTrue();
        var nextNew = store.reserveControlPending(hash, "14", "session/new", null, "ws", ".");
        assertThat(nextNew.id()).isGreaterThan(perm2.id());
        assertThat(store.completeControlRequest(perm1.id(), "s1", "{}")).isTrue();
        assertThat(store.completeControlRequest(perm2.id(), "s1", "{}")).isTrue();
        assertThat(store.completeControlRequest(nextNew.id(), "s3", "{}")).isTrue();
    }

    @Test
    void reservesAndCompletesAllP2aQwenVendorMethodsUnderSchemaConstraint() {
        String id = store.createConnection(tenant, false);
        String hash = ManagedAcpStore.hash(id);
        int rpcId = 100;
        for (String method : ManagedAcpFrames.QWEN_VENDOR_METHODS) {
            var reservation = store.reserveControlPending(hash, Integer.toString(rpcId++), method,
                    method.startsWith("_qwen/session/") ? "s1" : null, null, null);
            assertThat(store.completeControlRequest(reservation.id(),
                    method.startsWith("_qwen/session/") ? "s1" : null, "{\"ok\":true}")).isTrue();
        }
        assertThat(store.listControlRequestsFrom(hash, 1L))
                .extracting(ManagedAcpStore.ControlRequest::method)
                .containsExactlyElementsOf(ManagedAcpFrames.QWEN_VENDOR_METHODS);
    }

    @Test
    void modeConfigOptionsAdvertisePlanExactlyWhenPlanModeIsSupported() {
        var supportedInPlan = new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval(
                "default", 1L, List.of("default", "auto-edit", "yolo"),
                true, true, true, true, false, null);
        var supportedNotInPlan = new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval(
                "default", 0L, List.of("default", "auto-edit", "yolo"),
                true, false, true, true, false, null);
        var unsupported = new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval(
                "default", 0L, List.of("default", "auto-edit", "yolo"),
                true, false, false, true, false, null);

        var inPlanOptions = ManagedAcpFrames.configOptions(supportedInPlan, null);
        assertThat(inPlanOptions.get(0).path("currentValue").asText()).isEqualTo("plan");
        assertThat(inPlanOptions.get(0).path("options").findValuesAsText("value")).contains("plan");

        var readyOptions = ManagedAcpFrames.configOptions(supportedNotInPlan, null);
        assertThat(readyOptions.get(0).path("currentValue").asText()).isEqualTo("default");
        assertThat(readyOptions.get(0).path("options").findValuesAsText("value")).contains("plan");

        var unsupportedOptions = ManagedAcpFrames.configOptions(unsupported, null);
        assertThat(unsupportedOptions.get(0).path("currentValue").asText()).isEqualTo("default");
        assertThat(unsupportedOptions.get(0).path("options").findValuesAsText("value")).doesNotContain("plan");
    }

    @Test
    void touchControlRequestRenewsGmtModifiedWhilePendingAndFailsOnceSettled() {
        String id = store.createConnection(tenant, false);
        String hash = ManagedAcpStore.hash(id);
        var pending = store.reserveControlPending(hash, "201", "_qwen/sessions/archive", null, null, null);
        jdbc.update("UPDATE ma_acp_control_request SET gmt_modified = gmt_modified - 5000 WHERE id = ?",
                pending.id());
        long aged = store.listControlRequestsFrom(hash, pending.id()).get(0).gmtModified();

        assertThat(store.touchControlRequest(pending.id())).isTrue();
        long renewed = store.listControlRequestsFrom(hash, pending.id()).get(0).gmtModified();
        assertThat(renewed).isGreaterThan(aged);

        assertThat(store.failControlRequest(pending.id(), 500, "acp_request_failed", "timed out")).isTrue();
        assertThat(store.touchControlRequest(pending.id())).isFalse();

        var completed = store.reserveControlPending(hash, "202", "_qwen/sessions/delete", null, null, null);
        assertThat(store.completeControlRequest(completed.id(), null, "{\"removed\":[]}")).isTrue();
        assertThat(store.touchControlRequest(completed.id())).isFalse();
    }

    @Test
    void asyncControlRequestsIsolateFromSyncGateEnforceCapAssignOutOfOrderMonotonicIdsAndSurvivePruning() {
        String id = store.createConnection(tenant, false);
        var control = store.openControlStream(tenant, id, null);
        String hash = control.connection().hash();

        // Reserve an async _qwen/session/btw request and attach durable external_ref + deadline_at.
        var asyncSlow = store.reserveAsyncControlPending(hash, "301", "_qwen/session/btw", "s1", null);
        long futureDeadline = store.databaseNowMillis() + 60_000L;
        assertThat(store.attachAsyncControlRef(asyncSlow.id(), "sq-1", futureDeadline)).isTrue();

        // A pending async CONTROL request does NOT block a synchronous CONTROL request.
        var syncHealth = store.reserveControlPending(hash, "302", "_qwen/health", null, null, null);
        assertThat(store.completeControlRequest(syncHealth.id(), null, "{\"status\":\"ok\"}")).isTrue();

        // Sync request completes and receives sequence block 1 BEFORE asyncSlow completes.
        Long healthEventId = store.assignControlRequestEventId(hash, control.generation(), syncHealth.id());
        assertThat(healthEventId).isEqualTo(ManagedAcpStore.CONTROL_STRIDE + ManagedAcpStore.CONTROL_REPLY_SLOT);
        // Re-assigning is idempotent; a stale generation is fenced and returns null.
        assertThat(store.assignControlRequestEventId(hash, control.generation(), syncHealth.id()))
                .isEqualTo(healthEventId);
        assertThat(store.assignControlRequestEventId(hash, control.generation() + 1L, asyncSlow.id())).isNull();
        store.recordControlEmittedId(hash, control.generation(), healthEventId);

        // Up to MAX_CONCURRENT_ASYNC_CONTROL (8) concurrent async requests succeed; the 9th gets 409 acp_busy.
        List<ManagedAcpStore.ControlReservation> extraAsync = new ArrayList<>();
        for (int index = 1; index < ManagedAcpStore.MAX_CONCURRENT_ASYNC_CONTROL; index++) {
            extraAsync.add(store.reserveAsyncControlPending(hash, String.valueOf(310 + index),
                    "_qwen/session/recap", "s1", futureDeadline));
        }
        assertThatThrownBy(() -> store.reserveAsyncControlPending(hash, "399", "_qwen/session/shell",
                "s1", futureDeadline))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_busy");
        for (var extra : extraAsync) {
            assertThat(store.completeControlRequest(extra.id(), "s1", "{\"sessionId\":\"s1\",\"recap\":null}"))
                    .isTrue();
            Long ev = store.assignControlRequestEventId(hash, control.generation(), extra.id());
            assertThat(ev).isNotNull();
            store.recordControlEmittedId(hash, control.generation(), ev);
        }

        // Fill past MAX_CONTROL_REQUESTS to trigger pruning; the unsettled asyncSlow row must NOT be pruned.
        for (int index = 400; index < 400 + ManagedAcpStore.MAX_CONTROL_REQUESTS; index++) {
            var res = store.reserveControlPending(hash, String.valueOf(index), "_qwen/health", null, null, null);
            assertThat(store.completeControlRequest(res.id(), null, "{\"status\":\"ok\"}")).isTrue();
            Long ev = store.assignControlRequestEventId(hash, control.generation(), res.id());
            assertThat(ev).isNotNull();
            store.recordControlEmittedId(hash, control.generation(), ev);
        }
        List<ManagedAcpStore.ControlRequest> pendingForStream = store.listControlRequestsForStream(
                hash, store.requireConnection(tenant, id).controlLastEmittedId());
        assertThat(pendingForStream).hasSize(1);
        assertThat(pendingForStream.getFirst().id()).isEqualTo(asyncSlow.id());
        assertThat(pendingForStream.getFirst().externalRef()).isEqualTo("sq-1");
        assertThat(pendingForStream.getFirst().deadlineAt()).isEqualTo(futureDeadline);

        // When asyncSlow settles later, it receives a strictly greater emitted_event_id than all prior replies.
        long cursorBefore = store.requireConnection(tenant, id).controlLastEmittedId();
        assertThat(store.completeControlRequest(asyncSlow.id(), "s1",
                "{\"sessionId\":\"s1\",\"answer\":\"late\"}")).isTrue();
        Long lateEventId = store.assignControlRequestEventId(hash, control.generation(), asyncSlow.id());
        assertThat(lateEventId).isGreaterThan(cursorBefore);
        store.recordControlEmittedId(hash, control.generation(), lateEventId);

        // Reconnect with Last-Event-ID = cursorBefore replays asyncSlow in emission order; future cursor returns 410.
        var resumed = store.openControlStream(tenant, id, cursorBefore);
        List<ManagedAcpStore.ControlRequest> replayed = store.listControlRequestsForStream(hash, cursorBefore);
        assertThat(replayed).extracting(ManagedAcpStore.ControlRequest::id).containsExactly(asyncSlow.id());
        assertThat(resumed.generation()).isEqualTo(2L);
        assertThatThrownBy(() -> store.openControlStream(tenant, id, lateEventId + 1L))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("acp_replay_expired");
    }

    @Test
    void hidesMountWaitOnlyUpdatesAndItemsFromAcpFrames() {
        ObjectMapper mapper = new ObjectMapper();
        List<JsonNode> frames = new ArrayList<>();
        Set<String> seenTools = new HashSet<>();
        EventRecord waitEvent = new EventRecord("tenant-1", "s1", 8L, "evt-8", "turn-1",
                "item.tool_call.updated",
                Map.of("kind", "tool_call_update", "status", "queued", "name", "task_create",
                        "toolCallId", "call-1"),
                false, "s1:wait", 10L, 1, 1, "item-1", null);
        ManagedAcpFrames.event(waitEvent, false, seenTools, mapper, frames::add);
        ItemRecord waitItem = new ItemRecord("tenant-1", "s1", "item-1", "turn-1", "tool_call",
                "assistant", "in_progress",
                Map.of("kind", "tool_call_update", "status", "pending", "name", "task_create",
                        "toolCallId", "call-1"),
                8L, 9L, 10L, 11L, 2L, List.of());
        ManagedAcpFrames.item(waitItem, null, seenTools, mapper, frames::add);
        assertThat(frames).isEmpty();
        assertThat(seenTools).isEmpty();

        EventRecord live = new EventRecord("tenant-1", "s1", 10L, "evt-10", "turn-1",
                "item.tool_call.updated",
                Map.of("kind", "tool_call_update", "status", "in_progress", "name", "task_create",
                        "toolCallId", "call-1"),
                false, "s1:live", 12L, 1, 1, "item-1", null);
        ManagedAcpFrames.event(live, false, seenTools, mapper, frames::add);
        assertThat(frames).hasSize(1);
        JsonNode update = frames.getFirst().path("params").path("update");
        assertThat(update.path("sessionUpdate").asText()).isEqualTo("tool_call");
        assertThat(update.path("status").asText()).isEqualTo("in_progress");
        assertThat(update.path("title").asText()).isEqualTo("task_create");
    }
}
