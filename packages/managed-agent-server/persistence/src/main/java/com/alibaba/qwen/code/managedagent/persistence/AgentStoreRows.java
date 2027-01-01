package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.LeasedTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

final class AgentStoreRows {
    private final HarnessRules harnessRules;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;
    private final ManagedTracer tracer;
    private final ActionParkingMetrics actionParkingMetrics;

    ActionParkingMetrics actionParkingMetrics() {
        return actionParkingMetrics;
    }

    String traceparent() {
        return tracer.currentContext().map(TraceContext::traceparent).orElse(null);
    }

    String tracestate() {
        return tracer.currentContext().map(TraceContext::tracestate).orElse(null);
    }

    static TraceContext readTraceContext(ResultSet result) throws SQLException {
        return TraceContext.parse(
                additiveString(result, "traceparent"),
                additiveString(result, "tracestate"));
    }

    AgentStoreRows(HarnessRules harnessRules,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper) {
        this(harnessRules, jdbc, objectMapper, null);
    }

    AgentStoreRows(HarnessRules harnessRules,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            ManagedTracer tracer) {
        this(harnessRules, jdbc, objectMapper, tracer, null);
    }

    AgentStoreRows(HarnessRules harnessRules,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            ManagedTracer tracer,
            ActionParkingMetrics actionParkingMetrics) {
        this.tracer = tracer == null ? ManagedTracer.NOOP : tracer;
        this.actionParkingMetrics = actionParkingMetrics == null
                ? ActionParkingMetrics.NOOP : actionParkingMetrics;
        this.harnessRules = harnessRules;
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        this.sessionMapper = (result, row) -> {
            if (result.getObject("list_last_sequence") == null || result.getObject("list_floor_sequence") == null) {
                throw new IllegalStateException("Session stream is unavailable.");
            }
            return readSession(result, new StreamCounters(result.getLong("list_last_sequence"),
                    result.getLong("list_floor_sequence"), optionalLong(result, "list_last_activity")));
        };
        this.sessionListMapper = (result, row) ->
                        readSession(
                                result,
                                new StreamCounters(
                                        result.getLong("list_last_sequence"),
                                        result.getLong("list_floor_sequence"),
                                        optionalLong(result, "list_last_activity")), false);
        this.turnSummaryMapper = (result, row) ->
                        new TurnSummary(
                                result.getString("session_id"),
                                result.getString("turn_id"),
                                result.getString("status"),
                                result.getLong("gmt_create"),
                                nullableLong(result, "completed_at"),
                                result.getString("error_code"),
                                result.getInt("retry_count"),
                                additiveInt(result, "consecutive_failures"),
                                nullableLong(result, "retry_after"));
        this.turnMapper = (result, row) ->
                new TurnRecord(result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id"),
                        result.getString("prompt_id"),
                        readInput(result.getString("input_json")),
                        result.getString("payload_digest"),
                        result.getString("status"),
                        result.getBoolean("is_submission_attempted"),
                        result.getString("harness_event_epoch"),
                        nullableLong(result, "harness_last_event_id"),
                        result.getLong("harness_last_delta_id"),
                        result.getString("dispatch_owner"),
                        nullableLong(result, "dispatch_lease_until"),
                        result.getInt("retry_count"),
                        additiveInt(result, "consecutive_failures"),
                        additiveInt(result, "budget_exempt_failures"),
                        nullableLong(result, "retry_after"),
                        result.getString("error_code"),
                        result.getString("error_message"),
                        result.getLong("gmt_create"),
                        result.getLong("gmt_modified"),
                        nullableLong(result, "completed_at"),
                        result.getLong("version"),
                        readTraceContext(result));
    }

    static final Logger LOG = LoggerFactory.getLogger(
            ManagedAgentStore.class);

    static final TypeReference<List<Map<String, Object>>> INPUT_TYPE =
            new TypeReference<>() {
            };

    static final TypeReference<Map<String, Object>> MAP_TYPE =
            new TypeReference<>() {
            };

    static final List<String> ACTIVE_TURN_STATES = List.of(
            "ACCEPTED", "RUNNING", "CANCELLING");

    static final String SESSION_WITH_STREAM =
            "SELECT " + ManagedSchemaProjection.SESSION.columns("ma_session") + ", es.last_sequence AS list_last_sequence, es.replay_floor_sequence AS list_floor_sequence, es.gmt_modified AS list_last_activity FROM ma_session LEFT JOIN ma_event_stream es ON es.tenant_id = ma_session.tenant_id AND es.session_id = ma_session.session_id AND es.stream_kind = 'SESSION' AND es.stream_id = ''";

    /**
     * The SELECT + JOIN projection {@link #sessionListMapper} reads. Co-located
     * with the mapper so adding a column to one cannot silently break the other
     * consumer: session listing and full-text session search both build on it.
     * Callers append their own {@code WHERE} clause.
     */
    static final String SESSION_LIST_SELECT_FROM =
            "SELECT ma_session.tenant_id, ma_session.session_id, ma_session.agent_id,"
                    + " ma_session.agent_revision, ma_session.title, ma_session.status,"
                    + " ma_session.harness_boot_id, ma_session.harness_event_epoch, ma_session.harness_last_event_id,"
                    + " ma_session.gmt_create, ma_session.gmt_modified, ma_session.deleted_at, ma_session.version,"
                    + " ma_session.approval_mode, ma_session.tool_profile, ma_session.agent_definition_digest,"
                    + " ma_session.public_child_agents_version, ma_session.model_config_digest,"
                    + " ma_session.is_model_config_reasoning, ma_session.is_ask_user_question_enabled,"
                    + " ma_session.shell_environment_revision, ma_session.host_instructions_revision,"
                    + " ma_session.disabled_skills_revision,"
                    + " ma_session.memory_store_id,"
                    + " ma_session.owner_only, ma_session.preview, ma_session.workspace_id, ma_session.workspace_generation,"
                    + " ma_session.workspace_storage_id, ma_session.workspace_config_ref, ma_session.workspace_policy_ref,"
                    + " ma_session.context_config_ref, ma_session.context_revision, ma_session.cwd_relative,"
                    + " COALESCE(es.last_sequence, 0) AS list_last_sequence,"
                    + " COALESCE(es.replay_floor_sequence, 0) AS list_floor_sequence,"
                    + " w.tenant_id AS worktree_tenant_id, w.session_id AS worktree_session_id,"
                    + " w.workspace_id AS worktree_workspace_id, w.worktree_id AS worktree_worktree_id,"
                    + " w.state AS worktree_state, w.plan_json AS worktree_plan_json,"
                    + " w.identity_json AS worktree_identity_json, w.operation_id AS worktree_operation_id,"
                    + " w.revision AS worktree_revision, w.failure_code AS worktree_failure_code,"
                    + " w.owner_actor_key AS worktree_owner_actor_key, o.claim_owner AS worktree_claim_owner,"
                    + " o.claim_generation AS worktree_claim_generation, o.claim_until AS worktree_claim_until,"
                    + " o.phase AS worktree_phase, o.attempt_count AS worktree_attempt_count FROM"
                    + " ma_session LEFT JOIN ma_event_stream es ON es.tenant_id ="
                    + " ma_session.tenant_id AND es.session_id = ma_session.session_id AND"
                    + " es.stream_kind = 'SESSION' AND es.stream_id = ''"
                    + " LEFT JOIN ma_session_worktree w ON w.tenant_id = ma_session.tenant_id"
                    + " AND w.session_id = ma_session.session_id LEFT JOIN ma_operation o"
                    + " ON o.operation_kind = 'SESSION_WORKTREE' AND o.tenant_id = w.tenant_id"
                    + " AND o.operation_id = w.operation_id";

    /**
     * Visibility predicate shared by session listing and full-text session search
     * (tenant, non-deleted public session, workspace grant, and owner-only check).
     * Expects parameters in order: {@code (tenantId, actorId, actorId)}.
     */
    static final String AUTHORIZED_SESSION_WHERE =
            " WHERE ma_session.session_kind = 'PUBLIC' AND ma_session.tenant_id = ? AND"
                    + " ma_session.status NOT IN ('DELETED', 'IMPORTING') AND (ma_session.workspace_id IS NULL OR EXISTS (SELECT 1"
                    + " FROM ma_workspace_access wa WHERE NOT EXISTS (SELECT 1 FROM ma_workspace retired"
                    + " WHERE retired.tenant_id = wa.tenant_id AND retired.workspace_id = wa.workspace_id"
                    + " AND retired.state = 'REMOVED') AND wa.tenant_id ="
                    + " ma_session.tenant_id AND wa.workspace_id = ma_session.workspace_id"
                    + " AND wa.actor_id = ? AND wa.role IN ('READER', 'OPERATOR',"
                    + " 'OWNER'))) AND (ma_session.owner_only = 0 OR"
                    + " COALESCE(ma_session.owner_actor_key, ma_session.creator_actor_key) = ?)";

    final RowMapper<SessionRecord> sessionMapper;

    final RowMapper<SessionRecord> sessionListMapper;

    private SessionRecord readSession(ResultSet result, StreamCounters counters) throws SQLException {
        return readSession(result, counters, result.getString("parent_session_id") == null
                && !result.getBoolean("is_plan_enabled") && !result.wasNull());
    }

    private SessionRecord readSession(ResultSet result, StreamCounters counters, boolean confirmedNonPlanRoot) throws SQLException {
        return new SessionRecord(
                result.getString("tenant_id"),
                result.getString("session_id"),
                result.getString("agent_id"),
                result.getString("agent_revision"),
                result.getString("title"),
                result.getString("status"),
                result.getString("harness_boot_id"),
                result.getString("harness_event_epoch"),
                result.getLong("harness_last_event_id"),
                counters.lastSequence(),
                counters.floorSequence(),
                result.getLong("gmt_create"),
                result.getLong("gmt_modified"),
                nullableLong(result, "deleted_at"),
                result.getLong("version"),
                readBinding(result),
                result.getString("approval_mode"),
                result.getString("tool_profile"),
                result.getString("agent_definition_digest"), result.getInt("public_child_agents_version"),
                result.getString("model_config_digest"), result.getString("memory_store_id"), result.getBoolean("owner_only"),
                result.getString("preview"), counters.lastActivity(),
                result.getBoolean("is_model_config_reasoning"),
                result.getBoolean("is_ask_user_question_enabled"), confirmedNonPlanRoot,
                result.getLong("shell_environment_revision") > 0, result.getLong("host_instructions_revision") > 0,
                result.getLong("disabled_skills_revision") > 0);
    }

    private static Long optionalLong(ResultSet result, String column)
            throws SQLException {
        ResultSetMetaData meta = result.getMetaData();
        for (int index = 1; index <= meta.getColumnCount(); index++) {
            if (meta.getColumnLabel(index).equalsIgnoreCase(column)) {
                return nullableLong(result, column);
            }
        }
        return null;
    }

    final RowMapper<TurnSummary> turnSummaryMapper;

    final RowMapper<TurnRecord> turnMapper;

    static final String SESSION_OPERATION_KINDS =
            "('CLOSE', 'ARCHIVE', 'DELETE', 'ACTION_RESPONSE', 'CWD_CHANGE', 'TASK_CANCEL', 'CONTEXT_COMPRESSION')";

    static String sessionOperationTarget(String sessionId) {
        return sessionId;
    }

    static String sessionOperationKey(String tenantId, String sessionId, OperationKind kind, String operationId) {
        return ManagedIdentityRefs.operationRef(
                kind.name(), tenantId, "SESSION", sessionId, sessionId, operationId);
    }

    long lifecycleDatabaseTime() {
        return jdbc.queryForObject(
                "SELECT UNIX_TIMESTAMP(), EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) ->
                        Math.addExact(
                                Math.multiplyExact(row.getLong(1), 1000), row.getLong(2) / 1000));
    }

    boolean holdsTurnLease(TurnRecord turn, String owner) {
        return owner.equals(turn.dispatchOwner()) && turn.dispatchLeaseUntil() != null
                && turn.dispatchLeaseUntil() >= lifecycleDatabaseTime();
    }

    Optional<SessionRecord> findSession(String tenantId,
            String sessionId) {
        return findSession(tenantId, sessionId, false);
    }

    private Optional<SessionRecord> findSession(String tenantId, String sessionId, boolean historyPage) {
        // H2 REPEATABLE_READ snapshots tables on first access. The first session query
        // already reads stream progress, so open every table a history page reads in
        // the same statement.
        String pageTables = historyPage && JdbcLockClauses.isH2(jdbc)
                ? " LEFT JOIN ma_message m ON 1 = 0 LEFT JOIN ma_resource r ON 1 = 0"
                        + " LEFT JOIN ma_public_event e ON 1 = 0 LEFT JOIN ma_turn t ON 1 = 0"
                : "";
        List<SessionRecord> rows =
                jdbc.query(
                        SESSION_WITH_STREAM + pageTables + " WHERE ma_session.session_kind = 'PUBLIC' AND"
                                + " ma_session.status <> 'IMPORTING' AND"
                                + " ma_session.tenant_id = ? AND ma_session.session_id = ?",
                        sessionMapper,
                        tenantId,
                        sessionId);
        return rows.stream().findFirst();
    }

    Optional<TurnRecord> findTurn(String tenantId, String sessionId,
            String turnId) {
        List<TurnRecord> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.TURN.columns() + " FROM ma_turn WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ?",
                turnMapper, tenantId, sessionId, turnId);
        return rows.stream().findFirst();
    }

    Optional<LeasedTurn> findLeasedTurn(String tenantId, String sessionId, String turnId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.TURN.columns() + ", dispatch_lease_until >= "
                        + ManagedSchemaTime.SQL_NOW + " AS lease_live FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                (result, row) -> new LeasedTurn(turnMapper.mapRow(result, row), result.getBoolean("lease_live")),
                tenantId, sessionId, turnId).stream().findFirst();
    }

    Map<String, List<String>> readPermissionRules(String json) {
        return json == null ? null : harnessRules.nonEmptyPermissionRules(harnessRules.permissionRules(readMap(json)));
    }

    SessionRecord requireSession(String tenantId, String sessionId) {
        return requireSession(tenantId, sessionId, false);
    }

    SessionRecord requireSession(String tenantId, String sessionId, boolean historyPage) {
        return findSession(tenantId, sessionId, historyPage).orElseThrow(() ->
                new ManagedAgentException(404, "session_not_found",
                        "The Session was not found."));
    }

    void lockSession(String tenantId, String sessionId) {
        // Takes the Session row lock without reading it. Lifecycle operations use
        // it to match admission's Session -> operation -> head order without
        // creating a root when a stale caller names a missing Session.
        jdbc.queryForList("SELECT 1 FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ? FOR UPDATE", Integer.class, tenantId, sessionId);
    }

    record LockedSessionPolicy(SessionRecord session,
            String effectiveApprovalMode, Long approvalRevision) {
    }

    LockedSessionPolicy requireSessionPolicyForUpdate(String tenantId, String sessionId) {
        return requireSessionPolicyForUpdate(tenantId, sessionId, false);
    }

    SessionRecord requireSessionForUpdate(String tenantId, String sessionId) {
        return requireSessionPolicyForUpdate(tenantId, sessionId, false).session();
    }

    SessionRecord requireSessionWithStreamForUpdate(String tenantId, String sessionId) {
        return requireSessionPolicyForUpdate(tenantId, sessionId, true).session();
    }

    private LockedSessionPolicy requireSessionPolicyForUpdate(String tenantId, String sessionId, boolean lockStream) {
        try {
            return jdbc.queryForObject(
                    "SELECT " + ManagedSchemaProjection.SESSION.columns("ma_session")
                            + " FROM ma_session WHERE ma_session.session_kind = 'PUBLIC' AND ma_session.status <>"
                            + " 'IMPORTING' AND ma_session.tenant_id = ? AND ma_session.session_id = ? FOR UPDATE",
                    (rows, rowNumber) -> {
                        // H2 can retain pre-wait outer-join values after locking the Session.
                        // Read its stream only after acquiring that lock.
                        List<StreamCounters> streams = jdbc.query(
                                "SELECT last_sequence, replay_floor_sequence, gmt_modified FROM ma_event_stream"
                                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind ="
                                        + " 'SESSION' AND stream_id = ''"
                                        + JdbcLockClauses.clause(jdbc, lockStream ? LockMode.UPDATE : LockMode.NONE),
                                (stream, index) -> new StreamCounters(stream.getLong("last_sequence"),
                                        stream.getLong("replay_floor_sequence"),
                                        nullableLong(stream, "gmt_modified")),
                                tenantId, sessionId);
                        if (streams.isEmpty()) {
                            throw new IllegalStateException("Session stream is unavailable.");
                        }
                        SessionRecord session = readSession(rows, streams.getFirst());
                        String selected = rows.getString("selected_approval_mode");
                        String effectiveMode = selected != null ? selected : rows.getString("approval_mode");
                        return new LockedSessionPolicy(session,
                                effectiveMode, nullableLong(rows, "approval_revision"));
                    },
                    tenantId,
                    sessionId);
        } catch (EmptyResultDataAccessException error) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
    }

    record ProjectionStream(long coveredSequence, boolean retired) {
    }

    // Locks only the Session's stream row so message projection stays off the
    // ma_session hot lock; the subsequent plain read checks existence and
    // skips permanently retired Sessions without locking ma_session.
    ProjectionStream lockSessionStreamForProjection(String tenantId, String sessionId) {
        List<Long> covered = jdbc.query(
                "SELECT covered_sequence FROM ma_event_stream"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                        + " AND stream_id = '' FOR UPDATE",
                (row, index) -> row.getLong("covered_sequence"),
                tenantId,
                sessionId);
        List<Boolean> retired = jdbc.query(
                "SELECT retired_at FROM ma_session"
                        + " WHERE session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                (row, index) -> row.getObject("retired_at") != null,
                tenantId,
                sessionId);
        if (retired.isEmpty()) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
        if (covered.isEmpty()) {
            throw new IllegalStateException("Session stream is unavailable.");
        }
        return new ProjectionStream(covered.getFirst(), retired.getFirst());
    }

    record LockedSessionTurn(SessionRecord session, TurnRecord turn) {
    }

    LockedSessionTurn requireSessionTurnForUpdate(String tenantId, String sessionId, String turnId) {
        return requireSessionTurnForUpdate(tenantId, sessionId, turnId, false);
    }

    // Session, then Turn, then stream: the order every Turn writer takes, so an ordinary Harness
    // event batch can lock only its Turn and the stream (#20962).
    LockedSessionTurn requireSessionTurnForUpdate(String tenantId, String sessionId,
            String turnId, boolean lockStream) {
        SessionRecord session = requireSessionForUpdate(tenantId, sessionId);
        TurnRecord turn = requireTurnForUpdate(tenantId, sessionId, turnId);
        return new LockedSessionTurn(lockStream ? requireSessionWithStreamForUpdate(tenantId, sessionId) : session, turn);
    }

    record LockedIngestTurn(TurnRecord turn, long lastSequence) {
    }

    // Only a batch that ends its Turn writes the Session row.
    LockedIngestTurn requireIngestTurnForUpdate(String tenantId, String sessionId, String turnId,
            boolean appends, boolean ends) {
        if (ends) {
            var locked = requireSessionTurnForUpdate(tenantId, sessionId, turnId, appends);
            return new LockedIngestTurn(locked.turn(), locked.session().lastSequence());
        }
        TurnRecord turn = requireTurnForUpdate(tenantId, sessionId, turnId);
        return new LockedIngestTurn(turn, appends ? lockSessionSequence(tenantId, sessionId) : 0);
    }

    long lockSessionSequence(String tenantId, String sessionId) {
        List<Long> sequence = jdbc.queryForList("SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ? AND"
                + " session_id = ? AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE",
                Long.class, tenantId, sessionId);
        if (sequence.isEmpty()) {
            throw new IllegalStateException("Session stream is unavailable.");
        }
        return sequence.getFirst();
    }

    TurnRecord requireTurn(String tenantId, String sessionId,
            String turnId) {
        return findTurn(tenantId, sessionId, turnId).orElseThrow(() ->
                new ManagedAgentException(404, "turn_not_found",
                        "The Turn was not found."));
    }

    TurnRecord requireTurnForUpdate(String tenantId,
            String sessionId, String turnId) {
        try {
            return jdbc.queryForObject("SELECT " + ManagedSchemaProjection.TURN.columns() + " FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND"
                            + " turn_id = ? FOR UPDATE",
                    turnMapper, tenantId, sessionId, turnId);
        } catch (EmptyResultDataAccessException error) {
            throw new ManagedAgentException(404, "turn_not_found",
                    "The Turn was not found.");
        }
    }

    String writeJson(Object value) {
        try {
            return objectMapper.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Value is not valid JSON",
                    error);
        }
    }

    List<Map<String, Object>> readInput(String value) {
        try {
            return objectMapper.readValue(value, INPUT_TYPE);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored input is invalid", error);
        }
    }

    Map<String, Object> readMap(String value) {
        try {
            return objectMapper.readValue(value, MAP_TYPE);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored event is invalid", error);
        }
    }

    List<String> readDisabledSkills(String value) {
        return JdbcDisabledSkillsStore.names(objectMapper, value);
    }

    Map<String, String> readShellEnvironment(String value) {
        return value == null ? null : JdbcShellEnvironmentStore.read(objectMapper, value, JdbcShellEnvironmentStore.VALUES);
    }

    static ContextBinding readBinding(ResultSet result)
            throws SQLException {
        String workspaceId = result.getString("workspace_id");
        if (workspaceId == null) {
            return null;
        }
        String configRef = result.getString("workspace_config_ref");
        String policyRef = result.getString("workspace_policy_ref");
        String contextConfigRef = result.getString("context_config_ref");
        if (!JdbcManagedWorkspaceRegistry.descriptorRef(configRef, policyRef)
                .equals(contextConfigRef)) {
            throw new IllegalStateException(
                    "Persisted Workspace configuration descriptor changed for session "
                            + result.getString("session_id") + " of tenant "
                            + result.getString("tenant_id"));
        }
        return new ContextBinding(result.getString("tenant_id"), workspaceId,
                result.getLong("workspace_generation"),
                result.getString("workspace_storage_id"),
                result.getString("cwd_relative"), contextConfigRef,
                result.getLong("context_revision"));
    }

    static Long nullableLong(ResultSet result, String name)
            throws SQLException {
        long value = result.getLong(name);
        return result.wasNull() ? null : value;
    }

    // The cwd columns arrive with V46; an operation read against an
    // additive-upgrade schema that predates them must treat the columns as
    // absent instead of erroring the whole query.
    static String additiveString(ResultSet result,
            String name) throws SQLException {
        return hasColumn(result, name) ? result.getString(name) : null;
    }

    static Long additiveLong(ResultSet result, String name)
            throws SQLException {
        return hasColumn(result, name) ? nullableLong(result, name) : null;
    }

    static int additiveInt(ResultSet result, String name)
            throws SQLException {
        return hasColumn(result, name) ? result.getInt(name) : 0;
    }

    static boolean hasColumn(ResultSet result, String name)
            throws SQLException {
        var meta = result.getMetaData();
        for (int column = 1; column <= meta.getColumnCount(); column++) {
            if (name.equalsIgnoreCase(meta.getColumnLabel(column))) {
                return true;
            }
        }
        return false;
    }

    /** Leads with the creation time, as UUIDv7 does, so global indexes append new ids instead of scattering them. */
    static String publicId(String prefix) {
        return prefix + "_" + String.format("%012x", System.currentTimeMillis())
                + UUID.randomUUID().toString().replace("-", "").substring(12);
    }

    record StreamCounters(long lastSequence, long floorSequence, Long lastActivity) {}

    static String placeholders(int count) {
        return String.join(", ", Collections.nCopies(count, "?"));
    }

    /** One IN list per tenant: MySQL plans it like a tenant-and-key OR per key, but parses and optimizes it faster. */
    static String keysByTenant(String tenantColumn, String keyColumn, Map<String, List<String>> keys,
            List<Object> arguments) {
        List<String> groups = new ArrayList<>(keys.size());
        keys.forEach((tenant, ids) -> {
            arguments.add(tenant);
            arguments.addAll(ids);
            groups.add("(" + tenantColumn + " = ? AND " + keyColumn + " IN (" + placeholders(ids.size()) + "))");
        });
        return "(" + String.join(" OR ", groups) + ")";
    }
}
