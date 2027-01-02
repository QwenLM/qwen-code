package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSession;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

/**
 * Verifies Web Shell session summary detail projections: retry metadata on {@code WebShellTurn}
 * and batched queued-message, running-background-task, and actor-scoped child-session counters on
 * {@code WebShellSession}.
 */
class WebShellSessionSummaryDetailsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final RequestDigests DIGESTS = new RequestDigests();

    @Test
    void projectsRetryFieldsOnlyWhileActivelyRetryingAndExcludesParkedAndRecoveryBlockedTurns() {
        Fixture fixture = new Fixture();
        String tenant = UUID.randomUUID().toString();
        String retrying = fixture.createSession(tenant, "retrying");
        String recovered = fixture.createSession(tenant, "recovered");
        String harnessBlocked = fixture.createSession(tenant, "harness-blocked");
        String runtimeBlocked = fixture.createSession(tenant, "runtime-blocked");
        String workflowBlocked = fixture.createSession(tenant, "workflow-blocked");
        String parked = fixture.createSession(tenant, "parked");
        String cancelling = fixture.createSession(tenant, "cancelling");
        String completed = fixture.createSession(tenant, "completed");
        String cancelled = fixture.createSession(tenant, "cancelled");
        String failed = fixture.createSession(tenant, "failed");
        String inFlight = fixture.createSession(tenant, "in-flight");

        long now = System.currentTimeMillis();
        // Distinct cumulative retryCount (5) vs consecutiveFailures (2) verifies projection uses consecutiveFailures.
        fixture.insertTurn(tenant, retrying, "turn-retrying", "ACCEPTED", now - 9_000, null,
                "upstream_503", 5, 2, now + 12_000);
        fixture.insertTurn(tenant, recovered, "turn-recovered", "RUNNING", now - 8_000, null,
                null, 2, 0, now - 1_000);
        fixture.insertTurn(tenant, harnessBlocked, "turn-hblock", "RUNNING", now - 7_000, null,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, 3, 3, now + 9_000);
        fixture.insertTurn(tenant, runtimeBlocked, "turn-rblock", "RUNNING", now - 6_000, null,
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, 3, 3, now + 9_000);
        fixture.insertTurn(tenant, workflowBlocked, "turn-wblock", "RUNNING", now - 5_000, null,
                AgentStateStore.WORKFLOW_RECOVERY_BLOCKED, 3, 3, now + 9_000);
        fixture.insertTurn(tenant, parked, "turn-parked", "RUNNING", now - 4_000, null,
                AgentStateStore.HARNESS_ACTION_PARKED, 2, 1, now + 5_000);
        fixture.insertTurn(tenant, cancelling, "turn-cancelling", "CANCELLING", now - 3_000, null,
                null, 2, 2, now + 5_000);
        fixture.insertTurn(tenant, completed, "turn-completed", "COMPLETED", now - 2_000, now - 1_500,
                null, 2, 2, now + 5_000);
        fixture.insertTurn(tenant, cancelled, "turn-cancelled", "CANCELLED", now - 1_500, now - 1_200,
                null, 2, 2, now + 5_000);
        fixture.insertTurn(tenant, failed, "turn-failed", "FAILED", now - 1_000, now,
                "provider_error", 3, 3, null);
        // A claimed retry keeps its elapsed earliest-retry time; it must not surface as a past retryAfter.
        fixture.insertTurn(tenant, inFlight, "turn-in-flight", "RUNNING", now - 500, null,
                "upstream_503", 4, 2, now - 5_000);

        List<WebShellSession> page = fixture.service.listWebShellSessions(tenant, "actor", null, 30).data();
        WebShellSession retryingRow = byId(page, retrying);
        assertThat(retryingRow.activeTurn()).isNotNull();
        assertThat(retryingRow.activeTurn().retryCount()).isEqualTo(2);
        assertThat(retryingRow.activeTurn().retryAfter()).isEqualTo(now + 12_000);
        assertThat(retryingRow.activeTurn().errorCode()).isEqualTo("upstream_503");

        for (String id : List.of(recovered, harnessBlocked, runtimeBlocked, workflowBlocked,
                parked, cancelling, completed, cancelled, failed)) {
            WebShellSession row = byId(page, id);
            assertThat(row.activeTurn()).as("session %s activeTurn", id).isNotNull();
            assertThat(row.activeTurn().retryCount()).as("session %s retryCount", id).isNull();
            assertThat(row.activeTurn().retryAfter()).as("session %s retryAfter", id).isNull();
        }
        assertThat(byId(page, harnessBlocked).activeTurn().status()).isEqualTo("recovery_blocked");
        assertThat(byId(page, parked).activeTurn().errorCode()).isNull();
        assertThat(byId(page, inFlight).activeTurn().retryCount()).isEqualTo(2);
        assertThat(byId(page, inFlight).activeTurn().retryAfter()).isNull();
    }

    @Test
    void projectsActorScopedSummaryMetricsAndSuppressesActiveMetricsOnNonActiveSessions()
            throws Exception {
        Fixture fixture = new Fixture();
        String tenant = UUID.randomUUID().toString();
        String busy = fixture.createSession(tenant, "busy");
        String monitorSession = fixture.createSession(tenant, "monitor-session");
        String quiet = fixture.createSession(tenant, "quiet");
        String closed = fixture.createSession(tenant, "closed");
        String childPublic = fixture.createSession(tenant, "child-public");
        String childPrivateAlice = fixture.createSession(tenant, "child-private-alice");
        String childDeleted = fixture.createSession(tenant, "child-deleted");
        String childRetired = fixture.createSession(tenant, "child-retired");

        fixture.insertQueuedMessage(tenant, busy, "msg-q1", 1, "queued");
        fixture.insertQueuedMessage(tenant, busy, "msg-q2", 2, "queued");
        fixture.insertQueuedMessage(tenant, busy, "msg-consumed", 3, "consumed");
        fixture.insertQueuedMessage(tenant, busy, "msg-claimed", 4, "claimed");
        fixture.insertQueuedMessage(tenant, quiet, "msg-withdrawn", 1, "withdrawn");
        fixture.insertQueuedMessage(tenant, closed, "msg-closed", 1, "queued");
        // A queue paused by a context revision keeps its prompts admitted and
        // unstarted, so the count must not drop to zero.
        String blockedQueue = fixture.createSession(tenant, "blocked-queue");
        fixture.insertQueuedMessage(tenant, blockedQueue, "msg-bq1", 1, "queued");
        fixture.insertQueuedMessage(tenant, blockedQueue, "msg-bq2", 2, "recovery_blocked");

        fixture.insertTaskRecord(tenant, busy, "child_run", "shell-1", "background_shell", "running");
        fixture.insertTaskRecord(tenant, monitorSession, "monitor_run", "mon-1", "monitor", "waiting");
        fixture.insertTaskRecord(tenant, quiet, "child_run", "shell-done", "background_shell", "completed");
        fixture.insertTaskRecord(tenant, quiet, "child_run", "shell-blocked", "background_shell", "recovery_blocked");
        fixture.insertTaskRecord(tenant, quiet, "channel_delivery", "delivery-1", "channel_delivery", "pending");
        fixture.insertTaskRecord(tenant, closed, "child_run", "shell-closed", "background_shell", "running");

        fixture.jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                tenant, closed);
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                + " parent_child_run_id = 'run-1', child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                busy, busy, tenant, childPublic);
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                + " parent_child_run_id = 'run-2', child_depth = 1,"
                + " owner_only = 1, owner_actor_key = 'alice'"
                + " WHERE tenant_id = ? AND session_id = ?",
                busy, busy, tenant, childPrivateAlice);
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                + " parent_child_run_id = 'run-3', child_depth = 1, deleted_at = 1"
                + " WHERE tenant_id = ? AND session_id = ?",
                busy, busy, tenant, childDeleted);
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                + " parent_child_run_id = 'run-4', child_depth = 1, retired_at = 1"
                + " WHERE tenant_id = ? AND session_id = ?",
                busy, busy, tenant, childRetired);

        // Alice sees both the shared public child and her own owner_only child.
        List<WebShellSession> alicePage = fixture.service.listWebShellSessions(tenant, "alice", null, 20).data();
        WebShellSession aliceBusy = byId(alicePage, busy);
        assertThat(aliceBusy.queuedMessageCount()).isEqualTo(2);
        assertThat(aliceBusy.hasRunningBackgroundTasks()).isTrue();
        assertThat(aliceBusy.childSessionCount()).isEqualTo(2);

        // Bob must not see Alice's private owner_only child counted in childSessionCount.
        List<WebShellSession> bobPage = fixture.service.listWebShellSessions(tenant, "bob", null, 20).data();
        assertThat(byId(bobPage, busy).childSessionCount()).isEqualTo(1);
        assertThat(byId(bobPage, monitorSession).hasRunningBackgroundTasks()).isTrue();

        WebShellSession single = fixture.service.getWebShellSession(tenant, "alice", busy);
        assertThat(single.queuedMessageCount()).isEqualTo(2);
        assertThat(single.hasRunningBackgroundTasks()).isTrue();
        assertThat(single.childSessionCount()).isEqualTo(2);

        WebShellSession copied = aliceBusy.withAttention(true, false)
                .withPrs(List.of())
                .withRecovery(null)
                .withWorktree(null);
        assertThat(copied.queuedMessageCount()).isEqualTo(2);
        assertThat(copied.hasRunningBackgroundTasks()).isTrue();
        assertThat(copied.childSessionCount()).isEqualTo(2);

        // Recovery-blocked/completed/channel_delivery records do not flip hasRunningBackgroundTasks.
        WebShellSession quietRow = byId(alicePage, quiet);
        assertThat(quietRow.queuedMessageCount()).isNull();
        assertThat(quietRow.hasRunningBackgroundTasks()).isNull();
        assertThat(quietRow.childSessionCount()).isNull();

        // A recovery-blocked prompt is admitted and unstarted, so it counts
        // alongside queued ones; a claimed prompt belongs to the running turn.
        WebShellSession blockedRow = byId(alicePage, blockedQueue);
        assertThat(blockedRow.queuedMessageCount()).isEqualTo(2);

        // Non-ACTIVE sessions suppress queuedMessageCount and hasRunningBackgroundTasks.
        WebShellSession closedRow = byId(alicePage, closed);
        assertThat(closedRow.queuedMessageCount()).isNull();
        assertThat(closedRow.hasRunningBackgroundTasks()).isNull();

        // Zero and false must be absent on the wire, not present as values that violate minimum: 1.
        String quietJson = JSON.writeValueAsString(quietRow);
        assertThat(quietJson).doesNotContain("queuedMessageCount");
        assertThat(quietJson).doesNotContain("hasRunningBackgroundTasks");
        assertThat(quietJson).doesNotContain("childSessionCount");
        String busyJson = JSON.writeValueAsString(aliceBusy);
        assertThat(busyJson).contains("\"queuedMessageCount\":2");
        assertThat(busyJson).contains("\"hasRunningBackgroundTasks\":true");
        assertThat(busyJson).contains("\"childSessionCount\":2");
    }

    private static WebShellSession byId(List<WebShellSession> sessions, String sessionId) {
        return sessions.stream()
                .filter(session -> sessionId.equals(session.sessionId()))
                .findFirst()
                .orElseThrow();
    }

    private static final class Fixture {
        final JdbcTemplate jdbc;
        final ManagedAgentStore store;
        final ManagedAgentService service;

        Fixture() {
            JdbcDataSource raw = new JdbcDataSource();
            raw.setURL("jdbc:h2:mem:summary-details-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
            Flyway.configure().dataSource(raw).locations("classpath:db/managed-schema").load().migrate();
            jdbc = new ManagedSchemaJdbcTemplate(raw);
            JdbcManagedWorkspaceRegistry registry = new JdbcManagedWorkspaceRegistry(jdbc);
            JdbcManagedAgentDefinitionStore definitions = new JdbcManagedAgentDefinitionStore(jdbc, DIGESTS);
            ManagedAgentProperties properties = new ManagedAgentProperties();
            store = VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                    registry, properties, new SdkHarnessRules(), definitions, null);
            service = new ManagedAgentService(store, DIGESTS, mock(HarnessCoordinator.class),
                    mock(HarnessConnector.class), registry, new SdkHarnessRules());
        }

        String createSession(String tenant, String title) {
            return store.insertSessionCommand(tenant, "CREATE_SESSION",
                    "key-" + UUID.randomUUID(), "digest", "qwen-code", null,
                    title, List.of(), null).sessionId();
        }

        void insertTurn(String tenant, String sessionId, String turnId, String status,
                long createdAt, Long completedAt, String errorCode,
                int retryCount, int consecutiveFailures, Long retryAfter) {
            var admitted = store.insertTurnCommand(tenant, "SEND_MESSAGE",
                    "key-" + UUID.randomUUID(), "digest-" + turnId, sessionId,
                    List.of(), "sha256:" + "0".repeat(64));
            jdbc.update("UPDATE ma_turn SET status = ?, gmt_create = ?, gmt_modified = ?,"
                    + " completed_at = ?, error_code = ?, retry_count = ?,"
                    + " consecutive_failures = ?, retry_after = ?"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    status, createdAt, createdAt, completedAt, errorCode, retryCount,
                    consecutiveFailures, retryAfter, tenant, sessionId,
                    admitted.turnId());
        }

        void insertQueuedMessage(String tenant, String sessionId, String messageId,
                long sequence, String state) {
            jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id,"
                    + " sequence_number, revision, actor_id, state, input_json)"
                    + " VALUES (?, ?, ?, ?, 1, 'actor', ?, '{}')",
                    tenant, sessionId, messageId, sequence, state);
        }

        void insertTaskRecord(String tenant, String sessionId, String domain, String recordId,
                String taskKind, String taskState) {
            jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id,"
                    + " domain, record_id, revision, record_resource_id, gmt_create,"
                    + " record_kind, task_kind, task_state)"
                    + " VALUES (?, 'ws-test', ?, ?, ?, 1, ?, 1, 'DOMAIN', ?, ?)",
                    tenant, sessionId, domain, recordId, "res-" + recordId, taskKind, taskState);
        }
    }
}
