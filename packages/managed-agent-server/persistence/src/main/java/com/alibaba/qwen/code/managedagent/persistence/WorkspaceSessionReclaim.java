package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class WorkspaceSessionReclaim {
    private WorkspaceSessionReclaim() {}

    private static final int PREVIEW_CACHE_SIZE = 512;
    private static final Map<String, Boolean> PREVIEW_IDLE = Collections.synchronizedMap(
            new LinkedHashMap<>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
                    return size() > PREVIEW_CACHE_SIZE;
                }
            });

    static final String RECLAIMABLE = "x.status = 'ACTIVE' AND x.session_kind = 'PUBLIC' AND x.owner_only = 1"
            + " AND x.creator_actor_key IS NOT NULL AND x.owner_actor_key = x.creator_actor_key"
            + " AND x.parent_session_id IS NULL AND x.memory_store_id IS NULL AND x.is_recovery_protected = 0"
            // Released placements keep their historical boot id; unassigned ones must be untouched.
            + " AND (x.harness_placement_state = 'RELEASED'"
            + " OR (x.harness_placement_state = 'UNASSIGNED' AND x.harness_boot_id IS NULL))"
            + " AND x.harness_claim_requested_at IS NULL AND x.harness_claim_reserved_until IS NULL"
            + " AND NOT EXISTS (SELECT 1 FROM ma_workspace_access g WHERE g.tenant_id = x.tenant_id"
            + " AND g.workspace_id = x.workspace_id AND g.actor_id = x.owner_actor_key)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = x.tenant_id"
            + " AND t.session_id = x.session_id AND " + WorkspaceCreationStore.LIVE_TURN + ")"
            + " AND NOT EXISTS (SELECT 1 FROM ma_operation o WHERE o.tenant_id = x.tenant_id"
            + " AND o.session_id = x.session_id AND o.state NOT IN ("
            + WorkspaceCreationStore.TERMINAL_OPERATION_STATES + ")"
            + WorkspaceCreationStore.TERMINAL_OPERATION_KINDS + ")"
            + " AND NOT EXISTS (SELECT 1 FROM ma_harness_request r WHERE r.tenant_id = x.tenant_id"
            + " AND r.session_id = x.session_id AND r.state IN ('PENDING','DELIVERED'))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_runtime_binding b WHERE b.tenant_id = x.tenant_id"
            + " AND (b.workspace_id = x.workspace_id OR b.storage_id = x.workspace_storage_id)"
            + " AND (b.binding_state NOT IN ('RELEASED','FAILED')"
            + " OR (b.binding_state = 'FAILED' AND b.is_provision_seeded = TRUE)))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_runtime_session s WHERE s.tenant_id = x.tenant_id"
            + " AND s.harness_session_id = x.session_id AND (s.session_state NOT IN ('RELEASED','FAILED')"
            + " OR s.mount_operation_id IS NOT NULL))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = x.tenant_id"
            + " AND m.session_id = x.session_id AND m.state IN ('queued','claimed','recovery_blocked'))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_session_record r WHERE r.tenant_id = x.tenant_id"
            + " AND r.session_id = x.session_id AND ((r.task_kind IS NOT NULL AND (r.task_state IS NULL"
            + " OR r.task_state NOT IN ('completed','failed','cancelled')))"
            + " OR (r.record_kind = 'ACTION' AND r.state = 'requested')))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_side_query q WHERE q.tenant_id = x.tenant_id"
            + " AND q.session_id = x.session_id AND q.state IN ('preparing','running'))"
            + " AND NOT EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = x.tenant_id"
            + " AND h.harness_session_id = x.session_id AND (h.is_wake_pending = 1"
            + " OR (h.head_kind = 'MANAGED_SESSION' AND (h.wake_head_revision IS NULL"
            + " OR h.wake_head_revision <> h.journal_revision))"
            + " OR (h.writer_lease_until IS NOT NULL AND " + HeadLiveness.writerLive("h") + ")"
            + " OR (h.activation_expires_at IS NOT NULL AND NOT " + HeadLiveness.activationLapsed("h") + ")))";

    private record Candidate(String sessionId, String actorId) {}

    static Set<String> blockedByJournal(JdbcTemplate jdbc, JdbcWorkspaceLifecycleStore lifecycle,
            String tenant, List<String> workspaces, LockMode lock) {
        if (workspaces.isEmpty()) {
            return Set.of();
        }
        var blocked = new HashSet<String>();
        blockStagedSessions(jdbc, tenant, workspaces, blocked);
        // A failed public Turn can still have accepted input in the journal after its writer expires.
        record Journal(String workspace, String session, String profile, long revision, long compacted) {}
        var args = new ArrayList<String>();
        args.add(tenant);
        args.addAll(workspaces);
        var journals = jdbc.query("SELECT s.workspace_id, s.session_id, s.tool_profile,"
                        + " h.journal_revision, h.compacted_through_revision FROM ma_session s"
                        + " JOIN ma_session_head h ON h.tenant_id = s.tenant_id AND h.harness_session_id = s.session_id"
                        + " AND h.head_kind = 'MANAGED_SESSION' WHERE s.tenant_id = ? AND s.status = 'ACTIVE'"
                        + " AND s.owner_only = 1 AND s.workspace_id IN (" + AgentStoreRows.placeholders(workspaces.size())
                        + ") ORDER BY h.id",
                (row, index) -> new Journal(row.getString(1), row.getString(2), row.getString(3),
                        row.getLong(4), row.getLong(5)), args.toArray());
        for (var journal : journals) {
            if (blocked.contains(journal.workspace())) {
                continue;
            }
            boolean preview = lock == LockMode.NONE;
            String key = System.identityHashCode(lifecycle) + ":" + tenant + ":" + journal.session()
                    + ":" + journal.revision() + ":" + journal.compacted() + ":" + journal.profile();
            Boolean cached = preview ? PREVIEW_IDLE.get(key) : null;
            boolean idle;
            if (cached != null) {
                idle = cached;
            } else {
                idle = lifecycle.idleForWorkspaceRemoval(tenant, journal.session(), journal.profile(), lock);
                if (preview) {
                    PREVIEW_IDLE.put(key, idle);
                }
            }
            if (!idle) {
                blocked.add(journal.workspace());
            }
        }
        return blocked;
    }

    private static void blockStagedSessions(JdbcTemplate jdbc, String tenant, List<String> workspaces,
            Set<String> blocked) {
        record SessionRow(String workspace, String session) {}
        var args = new ArrayList<String>();
        args.add(tenant);
        args.addAll(workspaces);
        var sessions = jdbc.query("SELECT workspace_id, session_id FROM ma_session WHERE tenant_id = ?"
                        + " AND status = 'ACTIVE' AND owner_only = 1 AND workspace_id IN ("
                        + AgentStoreRows.placeholders(workspaces.size()) + ")",
                (row, index) -> new SessionRow(row.getString(1), row.getString(2)), args.toArray());
        var workspaceByKey = new LinkedHashMap<String, String>();
        for (var session : sessions) {
            if (!blocked.contains(session.workspace())) {
                workspaceByKey.put(ManagedSessionStore.sessionScopeKey(tenant, session.session()), session.workspace());
            }
        }
        if (workspaceByKey.isEmpty()) {
            return;
        }
        var keys = new ArrayList<>(workspaceByKey.keySet());
        for (String key : jdbc.queryForList("SELECT DISTINCT runtime_session_key FROM ma_runtime_stage"
                        + " WHERE runtime_session_key IN (" + AgentStoreRows.placeholders(keys.size()) + ")",
                String.class, keys.toArray())) {
            blocked.add(workspaceByKey.get(key));
        }
    }

    static void closeRevoked(JdbcTemplate jdbc, ObjectMapper json, Clock clock,
            ManagedAgentStore sessions, JdbcWorkspaceLifecycleStore lifecycle, String tenant, String workspace, String storage) {
        if (sessions == null) {
            throw new IllegalStateException("ManagedAgentStore is required for workspace session reclamation");
        }
        jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ?"
                + " AND status = 'ACTIVE' AND owner_only = 1 FOR UPDATE", String.class, tenant, workspace);
        if (!blockedByJournal(jdbc, lifecycle, tenant, List.of(workspace), LockMode.UPDATE).isEmpty()) {
            throw WorkspaceCreationStore.conflict();
        }
        List<Candidate> candidates = jdbc.query(
                "SELECT x.session_id, x.owner_actor_key FROM ma_session x JOIN ma_workspace w"
                        + " ON w.tenant_id = x.tenant_id AND w.workspace_id = x.workspace_id"
                        + " WHERE x.tenant_id = ? AND x.workspace_id = ? AND x.workspace_storage_id = ?"
                        + " AND x.workspace_generation = w.workspace_generation AND " + RECLAIMABLE,
                (row, index) -> new Candidate(row.getString(1), row.getString(2)),
                tenant, workspace, storage);
        for (Candidate candidate : candidates) {
            closeOne(jdbc, json, clock, sessions, tenant, candidate);
        }
    }

    private static void closeOne(JdbcTemplate jdbc, ObjectMapper json, Clock clock,
            ManagedAgentStore sessions, String tenant, Candidate candidate) {
        String sessionId = candidate.sessionId();
        String actorId = candidate.actorId();
        long now = clock.millis();
        String operationId = AgentStoreRows.publicId("op");
        String idempotencyKey = "wr-" + operationId;
        String operationRef = AgentStoreRows.sessionOperationKey(
                tenant, sessionId, OperationKind.CLOSE, operationId);
        String requestDigest = ManagedSchemaKeys.key("workspace-removal", tenant, sessionId);
        String actorDigest = ManagedSchemaKeys.key(actorId);
        String receiptId = AgentStoreRows.publicId("rcpt");
        String resultJson = writeJson(json, Map.of("sessionId", sessionId, "operationId", operationId));
        ManagedReceipts.insertCommand(jdbc, tenant, "CLOSE", idempotencyKey, requestDigest,
                sessionId, null, "COMPLETED", "ACTIVE", actorId.getBytes(StandardCharsets.UTF_8),
                resultJson, now);
        ManagedReceipts.linkCommandOperation(jdbc, tenant, "CLOSE", idempotencyKey, operationRef);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, target_kind,"
                        + " target_id, phase, request_json, idempotency_digest, tenant_id, session_id,"
                        + " operation_id, operation_kind, actor_id, actor_digest, idempotency_key,"
                        + " request_digest, state, admission_stage, delivery_state, session_status_before,"
                        + " receipt_id, available_at, gmt_create, gmt_modified, completed_at,"
                        + " lifecycle_protocol_version, traceparent, tracestate) VALUES (?, 'SESSION', ?,"
                        + " 'SESSION', ?, 'COMPLETED', ?, ?, ?, ?, ?, 'CLOSE', ?, ?, ?, ?, 'COMPLETED',"
                        + " 'JAVA_DURABLE', 'CONFIRMED', 'ACTIVE', ?, ?, ?, ?, ?, 0, NULL, NULL)",
                ManagedSchemaKeys.identity(operationRef),
                ManagedSchemaKeys.identity(sessionId),
                ManagedSchemaKeys.identity(AgentStoreRows.sessionOperationTarget(sessionId)),
                writeJson(json, Map.of("schemaVersion", 1, "kind", "CLOSE",
                        "sessionId", sessionId, "sessionStatusBefore", "ACTIVE", "protocolVersion", 0)),
                ManagedSchemaKeys.key(idempotencyKey), tenant, sessionId, operationId, actorId,
                actorDigest, idempotencyKey, requestDigest, receiptId, now, now, now, now);
        if (jdbc.update("UPDATE ma_session SET status = 'CLOSED', harness_event_epoch = NULL,"
                        + " harness_last_event_id = 0, gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND status = 'ACTIVE'",
                now, tenant, sessionId) != 1) {
            throw new IllegalStateException("Workspace Session changed during removal");
        }
        WakeRecoveryQueries.clearWakeOnTerminalSession(jdbc, tenant, sessionId, now);
        JdbcManagedUserMessageStore.retireQueued(jdbc, tenant, sessionId);
        ManagedSideQueryStore.cancelSession(jdbc, tenant, sessionId);
        sessions.appendLiveSessionEventIfAbsent(tenant, sessionId,
                LifecycleOperationNames.completedEvent(OperationKind.CLOSE),
                Map.of("sessionId", sessionId, "operationId", operationId),
                AgentEventJournal.operationSource(operationId, "completed"));
    }

    private static String writeJson(ObjectMapper json, Map<String, Object> value) {
        try {
            return json.writeValueAsString(value);
        } catch (com.fasterxml.jackson.core.JsonProcessingException error) {
            throw new IllegalArgumentException("Value is not valid JSON", error);
        }
    }
}
