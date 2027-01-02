package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkerTerminationTest.Fixture;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import javax.sql.DataSource;

import static com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkerTerminationTest.h2;
import static com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkerTerminationTest.join;
import static com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkerTerminationTest.refusal;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.when;

/** The release of a shared external Workspace that nobody uses, through the real Broker, provisioner and SQL (#23473). */
class ExternalIdleReleaseTest {
    private static final String TURN = "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
            + " payload_digest, status, gmt_create, gmt_modified) VALUES ('tenant', 's2', 'turn-1', 'prompt-1', '[]',"
            + " 'sha256:" + "a".repeat(64) + "', ?, 1, 1)";

    @Test
    void anIdleWorkspaceIsReleasedAndItsSessionsGoOn() {
        verifyRelease(h2());
    }

    @Test
    void aWorkspaceInUseIsNotReleased() {
        verifyBusy(h2());
    }

    @Test
    void aReleaseThatWasCutOffIsFinishedByTheNextRequest() {
        verifyInterrupted(h2());
    }

    @Test
    void aTurnAndAReleaseNeverOverlap() throws Exception {
        verifyTurnAdmission(h2());
    }

    @Test
    void onlyTheNamedGenerationOfASharedWorkspaceIsReleased() {
        try (var fixture = new Fixture(h2()); var broker = fixture.broker("broker")) {
            var stops = stoppable(fixture);
            RuntimeBindingRecord original = warm(fixture, broker);
            for (var unknown : List.of(broker.releaseIdleWorkspace("other", "workspace", request(original)),
                    broker.releaseIdleWorkspace("tenant", "other", request(original)),
                    broker.releaseIdleWorkspace("tenant", "workspace", "unknown"))) {
                assertEquals("runtime_binding_not_found", refusal(unknown).getCode());
            }
            assertEquals(0, stops.get());
            assertEquals(RuntimeBindingRecord.State.READY, fixture.bindings.findById(original.getBindingId()).getState());
        }
    }

    static void verifyRelease(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            var stops = stoppable(fixture);
            RuntimeBindingRecord original = warm(fixture, broker);
            fixture.jdbc.update(TURN, "COMPLETED");

            join(broker.releaseIdleWorkspace("tenant", "workspace", request(original)));

            RuntimeBindingRecord released = fixture.bindings.findById(original.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(RuntimeRecoveryEvidence.WORKER_DRAINED, released.getStopEvidence().source());
            assertNull(fixture.owner().get("binding_id"));
            assertNull(fixture.owner().get("holder_id"));
            assertEquals(1, fixture.provider.provisions.get());
            for (var refused : List.of(broker.acquire("s1", "rs-1", "bootstrap"),
                    broker.control("s1", "rs-1", Map.of("kind", "hook-status")))) {
                RuntimeBrokerException error = refusal(refused);
                assertEquals("runtime_broker_runtime_lost", error.getCode());
                assertEquals(Map.of("terminated", true), error.getDetails());
            }
            assertTrue(join(broker.release("s2", "rs-2", true)));

            RuntimeBindingRecord next = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-3", "bootstrap")).getBindingId());
            assertEquals(original.getGeneration() + 1, next.getGeneration());
            assertEquals(next.getBindingId(), fixture.owner().get("binding_id"));
            join(broker.releaseIdleWorkspace("tenant", "workspace", request(original)));
            assertEquals(1, stops.get());
            assertEquals(RuntimeBindingRecord.State.READY, fixture.bindings.findById(next.getBindingId()).getState());
        }
    }

    static void verifyBusy(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            var stops = stoppable(fixture);
            Map<String, String> uses = new LinkedHashMap<>();
            uses.put(TURN.replace("?", "'RUNNING'"), "DELETE FROM ma_turn");
            uses.put(TURN.replace("?", "'RECOVERY_BLOCKED'"), "DELETE FROM ma_turn");
            uses.put("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id,"
                    + " session_id, target_kind, target_id, request_digest, request_json, state, phase, gmt_create, gmt_modified)"
                    + " VALUES (X'01', 'SESSION', X'02', 'op-1', 'CONTEXT_COMPRESSION', 'tenant', 's1', 'SESSION', X'03',"
                    + " 'digest', '{}', 'PENDING', 'PENDING', 1, 1)", "DELETE FROM ma_operation");
            uses.put("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision, actor_id,"
                    + " input_json, state) VALUES ('tenant', 's1', 'm-1', 1, 1, 'owner', '[]', 'queued')",
                    "DELETE FROM ma_user_message");
            uses.put("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind, is_wake_pending,"
                    + " gmt_create, gmt_modified) VALUES ('tenant', 's1', 's1', 'HARNESS', 1, 1, 1)",
                    "DELETE FROM ma_session_head");
            uses.put("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, record_kind, domain, record_id,"
                    + " revision, record_resource_id, gmt_create) VALUES ('tenant', 'workspace', 's1', 'DOMAIN',"
                    + " 'config_install', 'install', 1, 'resource', 1)", "DELETE FROM ma_session_record");
            uses.put("INSERT INTO ma_runtime_stage (execution_call_id_hash, execution_call_id, delivery_seq,"
                    + " runtime_session_key, binding_id, runtime_generation, entry_kind, entry_json, is_wake_worthy, gmt_create)"
                    + " SELECT 'hash', binding_id, 1, 'key', binding_id, 1, 'OUTPUT', '{}', 0, 1 FROM ma_storage_owner",
                    "DELETE FROM ma_runtime_stage");
            uses.put("UPDATE ma_session SET status = 'CLOSING' WHERE session_id = 's2'",
                    "UPDATE ma_session SET status = 'ACTIVE'");
            uses.put("UPDATE ma_runtime_session SET is_rewind_pending = 1", "UPDATE ma_runtime_session SET is_rewind_pending = 0");
            uses.put("UPDATE ma_runtime_binding SET observation_lease_until = 9007199254740991",
                    "UPDATE ma_runtime_binding SET observation_lease_until = 1");
            int round = 0;
            for (var use : uses.entrySet()) {
                RuntimeBindingRecord binding = fixture.bindings.findById(
                        join(broker.acquire("s1", "round-" + round, "bootstrap")).getBindingId());
                assertTrue(fixture.jdbc.update(use.getKey()) > 0, use.getKey());
                assertBusy(fixture, broker, binding, use.getKey());
                assertEquals(round, stops.get());
                fixture.jdbc.update(use.getValue());
                join(broker.releaseIdleWorkspace("tenant", "workspace", request(binding)));
                assertEquals(++round, stops.get(), use.getKey());
            }
            RuntimeBindingRecord binding = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            fixture.running(binding, "s1", "rs-1");
            assertBusy(fixture, broker, binding, "a running call");
            fixture.jdbc.update("DELETE FROM ma_tool_execution");
            join(broker.releaseIdleWorkspace("tenant", "workspace", request(binding)));
        }
    }

    static void verifyInterrupted(DataSource source) {
        try (var fixture = new Fixture(source)) {
            var stops = new AtomicInteger();
            when(fixture.worker.stopExternalWorkspaceDrained(any(), any(), any(), anyLong())).thenAnswer(call -> {
                // The Worker cannot prove the first stop, and nobody repeats the request of the host.
                return stops.incrementAndGet() > 1 ? fixture.provider.answer(call.getArgument(0), null)
                        : CompletableFuture.failedFuture(new RuntimeBrokerException(503, "managed_runtime_unavailable",
                                "Managed Runtime request failed.", true));
            });
            RuntimeBindingRecord original;
            try (var before = fixture.broker("before")) {
                original = warm(fixture, before);
                RuntimeBrokerException open = refusal(
                        before.releaseIdleWorkspace("tenant", "workspace", request(original)));
                assertEquals("runtime_binding_unavailable", open.getCode());
                assertTrue(open.isRetryable());
                assertEquals(RuntimeBindingRecord.State.DRAINING,
                        fixture.bindings.findById(original.getBindingId()).getState());
            }
            try (var after = fixture.broker("after")) {
                RuntimeBindingRecord next = fixture.bindings.findById(
                        join(after.acquire("s1", "rs-3", "bootstrap")).getBindingId());
                assertNotEquals(original.getBindingId(), next.getBindingId());
                assertEquals(RuntimeRecoveryEvidence.WORKER_DRAINED,
                        fixture.bindings.findById(original.getBindingId()).getStopEvidence().source());

                // The second Worker dies before it can prove its stop: only its provider can end the release.
                fixture.provider.gone(next, null);
                assertTrue(refusal(after.releaseIdleWorkspace("tenant", "workspace", request(next))).isRetryable());
                assertEquals(RuntimeBindingRecord.State.DRAINING, fixture.bindings.findById(next.getBindingId()).getState());
                fixture.provider.terminate(next);
                RuntimeBrokerException error = refusal(after.control("s1", "rs-3", Map.of("kind", "hook-status")));
                assertEquals(Map.of("terminated", true), error.getDetails());
                assertEquals(RuntimeRecoveryEvidence.PROVIDER_TERMINATION,
                        fixture.bindings.findById(next.getBindingId()).getStopEvidence().source());
            }
        }
    }

    /** Turn admission inserts its row under the lock of the Session root, and so does this test. */
    static void verifyTurnAdmission(DataSource source) throws Exception {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            var stops = stoppable(fixture);
            RuntimeBindingRecord original = warm(fixture, broker);
            CompletableFuture<Void> release;
            try (var admission = source.getConnection()) {
                admission.setAutoCommit(false);
                try (var statement = admission.createStatement()) {
                    statement.executeQuery("SELECT session_id FROM ma_session WHERE session_id = 's2' FOR UPDATE").close();
                    release = CompletableFuture.runAsync(() ->
                            join(broker.releaseIdleWorkspace("tenant", "workspace", request(original))));
                    assertThrows(TimeoutException.class, () -> release.get(500, TimeUnit.MILLISECONDS));
                    statement.executeUpdate(TURN.replace("?", "'ACCEPTED'"));
                }
                admission.commit();
            }
            var error = assertThrows(CompletionException.class, release::join);
            assertEquals("workspace_busy", ((RuntimeBrokerException) error.getCause()).getCode());
            assertEquals(0, stops.get());
            assertEquals(original.getBindingId(), join(broker.acquire("s2", "rs-4", "bootstrap")).getBindingId());
        }
    }

    private static void assertBusy(Fixture fixture, RuntimeBrokerService broker, RuntimeBindingRecord original, String use) {
        RuntimeBrokerException error = refusal(broker.releaseIdleWorkspace("tenant", "workspace", request(original)));
        assertEquals("workspace_busy", error.getCode(), use);
        assertTrue(error.isRetryable());
        RuntimeBindingRecord current = fixture.bindings.findById(original.getBindingId());
        assertEquals(RuntimeBindingRecord.State.READY, current.getState(), use);
        assertFalse(current.isDrainRequested());
        assertNull(current.getOperationOwner());
    }

    private static RuntimeBindingRecord warm(Fixture fixture, RuntimeBrokerService broker) {
        String id = join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId();
        assertEquals(id, join(broker.acquire("s2", "rs-2", "bootstrap")).getBindingId());
        return fixture.bindings.findById(id);
    }

    private static AtomicInteger stoppable(Fixture fixture) {
        var stops = new AtomicInteger();
        when(fixture.worker.stopExternalWorkspaceDrained(any(), any(), any(), anyLong())).thenAnswer(call -> {
            stops.incrementAndGet();
            return fixture.provider.answer(call.getArgument(0), null);
        });
        return stops;
    }

    private static String request(RuntimeBindingRecord binding) {
        return binding.getProvisionSeed().getProvisionRequestId();
    }
}
