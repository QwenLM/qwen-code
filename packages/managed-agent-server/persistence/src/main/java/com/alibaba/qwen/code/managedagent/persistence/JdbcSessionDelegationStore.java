package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedDelegationRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegatedApprovalMode;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.Supplier;

/**
 * The delegation ledger as {@code ma_operation} rows of the kind that child
 * creation uses, so the readers that wait for unfinished children wait for
 * unfinished delegations too. {@code target_kind} tells them apart.
 */
@Repository
public class JdbcSessionDelegationStore implements SessionDelegationStore {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String KIND = OperationKind.CHILD_SESSION_START.name();
    /** The target is a Session that the delegation created. */
    private static final String TARGETED = "DELEGATED_SESSION";
    /** The target is a Turn in a Session that existed before. */
    private static final String TARGETED_TURN = "DELEGATED_TURN";
    private static final String UNTARGETED = "DELEGATION";
    private static final String REQUEST = "{\"version\":1}";
    private static final String ENDED = "('done', 'orphaned', 'unknown')";
    /** The Harness that dispatched commits the target first; the relay looks after it. */
    private static final long FIRST_LOOK_MILLIS = 5_000;

    private static final String DUE = " AND o.available_at <= " + ManagedSchemaTime.SQL_NOW
            + " AND (o.claim_until IS NULL OR o.claim_until <= " + ManagedSchemaTime.SQL_NOW + " OR o.claim_owner = ?)";
    // Every look puts available_at off, so this order lets the rows take turns.
    private static final String RUNNING_SQL = "SELECT o.tenant_id, o.session_id, o.operation_id AS record_id,"
            + " 1 AS recorded, o.gmt_create, o.id, " + ManagedSchemaTime.SQL_NOW + " AS db_now FROM ma_operation o"
            + " WHERE o.operation_kind = '" + KIND + "' AND o.state IN ('watching', 'delivering')"
            + " AND o.target_kind IN ('" + TARGETED + "', '" + TARGETED_TURN + "')" + DUE
            + " ORDER BY o.available_at, o.operation_ref LIMIT ?";
    // Reads the records instead: these have no ledger row, or one that is
    // already ended and only has to reach the record.
    private static final String UNSTARTED_SQL = "SELECT r.tenant_id, r.session_id, r.record_id,"
            + " CASE WHEN o.operation_ref IS NULL THEN 0 ELSE 1 END AS recorded, r.gmt_create, r.id, "
            + ManagedSchemaTime.SQL_NOW + " AS db_now"
            + " FROM ma_session_record r LEFT JOIN ma_operation o ON o.operation_kind = '" + KIND + "'"
            + " AND o.tenant_id = r.tenant_id AND o.session_id = r.session_id AND o.operation_id = r.record_id"
            + " WHERE r.domain = 'child_run' AND r.delivery_state = 'planned'"
            + " AND r.task_kind = '" + ManagedDelegationRecords.KIND + "'"
            + " AND (o.operation_ref IS NULL OR (o.target_kind = '" + UNTARGETED + "'" + DUE + "))"
            + " AND r.gmt_create >= ? AND (r.gmt_create > ? OR r.id > ?)"
            + " ORDER BY r.gmt_create, r.id LIMIT ?";

    private static final RowMapper<Pending> PENDING_ROW = (row, index) -> new Pending(row.getString("tenant_id"),
            row.getString("session_id"), row.getString("record_id"), row.getInt("recorded") == 1,
            row.getLong("gmt_create"), row.getLong("id"), row.getLong("db_now") - row.getLong("gmt_create"));

    private final JdbcTemplate jdbc;

    public JdbcSessionDelegationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    /**
     * Records the target inside the transaction that creates it. A taken key
     * means the delegation already has an answer, so the creation must roll back.
     */
    static void recordTarget(JdbcTemplate jdbc, String tenantId, DelegationOrigin origin, String actorId,
            String targetSessionId, String targetTurnId) {
        recordTarget(jdbc, tenantId, origin, actorId, TARGETED, targetSessionId, "targetTurnId", targetTurnId);
    }

    private static void recordTarget(JdbcTemplate jdbc, String tenantId, DelegationOrigin origin, String actorId,
            String targetKind, String targetId, String otherName, String otherId) {
        try {
            ObjectNode result = MAPPER.createObjectNode().put("version", 1).put(otherName, otherId);
            if (origin.localProject() != null) {
                String session = TARGETED.equals(targetKind) ? targetId : otherId;
                JdbcLocalDelivery.bind(jdbc, tenantId, origin, session, result);
            }
            insert(jdbc, tenantId, origin.sessionId(), origin.childRunId(), targetKind, targetId, actorId,
                    result, "watching", null);
        } catch (DuplicateKeyException taken) {
            // Not a duplicate of the admission's own keys, which its caller would replay.
            throw new ManagedAgentException(409, ALREADY_RECORDED, "The delegation already has an answer.", taken);
        }
    }

    private static void insert(JdbcTemplate jdbc, String tenantId, String sessionId, String childRunId,
            String targetKind, String targetId, String actorId, ObjectNode result, String state, String failureCode) {
        BrokerValues.requireOperationId(childRunId, "childRunId");
        boolean ended = "done".equals(state);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                        + " tenant_id, session_id, target_kind, target_id, actor_id, request_digest, request_json,"
                        + " result_json, state, phase, failure_code, available_at, gmt_create, gmt_modified, completed_at)"
                        + " VALUES (?, 'SESSION', ?, '" + KIND + "', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STARTING', ?, "
                        + ManagedSchemaTime.SQL_NOW + " + ?, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW
                        + ", " + (ended ? ManagedSchemaTime.SQL_NOW : "NULL") + ")",
                ref(tenantId, sessionId, childRunId), ManagedSchemaKeys.identity(sessionId), childRunId, tenantId,
                sessionId, targetKind, ManagedSchemaKeys.identity(targetId), actorId, ManagedSchemaKeys.key(REQUEST),
                REQUEST, result.toString(), state, failureCode, ended ? 0 : FIRST_LOOK_MILLIS);
    }

    static byte[] ref(String tenantId, String sessionId, String childRunId) {
        return ManagedSchemaKeys.identity(ManagedIdentityRefs.operationRef(
                KIND, tenantId, "SESSION", sessionId, childRunId, childRunId));
    }

    private static byte[] ref(Row row) {
        return ref(row.tenantId(), row.sessionId(), row.childRunId());
    }

    @Override
    @Transactional
    public Admission admitTurn(String tenantId, DelegationOrigin origin, String actorId,
            Supplier<Admission> admission) {
        requireSource(jdbc, tenantId, origin, actorId, null, null);
        Admission admitted = admission.get();
        requireTarget(jdbc, tenantId, origin, admitted);
        recordTarget(jdbc, tenantId, origin, actorId, TARGETED_TURN, admitted.turnId(), "targetSessionId",
                admitted.sessionId());
        return admitted;
    }

    static void lockCreationSourceIfDelegated(JdbcTemplate jdbc, String tenant, DelegationOrigin origin) {
        if (origin != null) {
            // Serialize competing dispatches before InnoDB checks the unique creation receipt.
            var stack = origin.localStack();
            lockSessions(jdbc, tenant, origin.sessionId(), stack == null ? List.of() : stack.dependsOnSessionIds());
        }
    }

    @Override
    public ContextBinding localProject(String tenant, String session) {
        return localProject(jdbc, tenant, session, false);
    }

    static ContextBinding localProject(JdbcTemplate jdbc, String tenant, String session, boolean lock) {
        var rows = jdbc.query("SELECT s.workspace_id, s.workspace_generation, s.workspace_storage_id,"
                + " s.cwd_relative, s.context_config_ref, s.context_revision FROM ma_session s"
                + " JOIN ma_workspace w ON w.tenant_id = s.tenant_id AND w.workspace_id = s.workspace_id"
                + " AND w.workspace_generation = s.workspace_generation AND w.storage_id = s.workspace_storage_id"
                + " JOIN ma_storage st ON st.tenant_id = s.tenant_id AND st.storage_id = w.storage_id"
                + " WHERE s.tenant_id = ? AND s.session_id = ? AND w.state = 'ACTIVE' AND st.storage_kind = 'LOCAL'"
                + " AND w.workspace_kind = 'ROOT' AND st.registration_state = 'REGISTERED'"
                + " AND st.fence_operation_id IS NULL AND s.cwd_relative IS NOT NULL AND s.context_revision = 1"
                + " AND s.context_config_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ma_session_worktree t"
                + " WHERE t.tenant_id = s.tenant_id AND t.session_id = s.session_id)"
                + (lock ? JdbcLockClauses.share(jdbc) : ""),
                (row, index) -> new ContextBinding(tenant, row.getString(1), row.getLong(2), row.getString(3),
                        row.getString(4), row.getString(5), row.getLong(6)), tenant, session);
        return rows.size() == 1 ? rows.getFirst() : null;
    }

    @Override
    public boolean ownsLocalTarget(String tenant, String session, String target, ContextBinding project) {
        return ownsLocalTarget(jdbc, tenant, session, target, project, false);
    }

    private static boolean ownsLocalTarget(JdbcTemplate jdbc, String tenant, String session, String target,
            ContextBinding project, boolean lock) {
        if (session.equals(target) || jdbc.queryForList("SELECT 1 FROM ma_operation WHERE tenant_id = ?"
                + " AND session_id = ? AND operation_kind = ? AND target_kind = ? AND target_id = ?"
                + (lock ? JdbcLockClauses.share(jdbc) : ""), tenant, session, KIND, TARGETED,
                ManagedSchemaKeys.identity(target)).size() != 1) {
            return false;
        }
        var ids = jdbc.queryForList("SELECT t.worktree_id FROM ma_session_worktree t JOIN ma_session s"
                + " ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id AND s.workspace_id = t.workspace_id"
                + " AND s.workspace_storage_id = t.storage_id WHERE t.tenant_id = ? AND t.session_id = ?"
                + " AND t.state = 'READY' AND s.workspace_generation = ? AND s.workspace_id = ?"
                + " AND s.workspace_storage_id = ? AND s.context_revision = 1 AND s.context_config_ref = ?"
                + (lock ? JdbcLockClauses.share(jdbc) : ""), String.class, tenant, target,
                project.getWorkspaceGeneration(), project.getWorkspaceId(), project.getStorageId(), project.getContextConfigRef());
        if (ids.size() != 1) {
            return false;
        }
        var tree = JdbcSessionWorktreeStore.find(jdbc, tenant, target);
        return tree != null && StringUtils.isNotBlank(tree.identityJson()) && !tree.plan().isSsh()
                && tree.plan().baseRef() == null && ids.getFirst().equals(tree.plan().worktreeId())
                && project.equals(tree.plan().source()) && !project.getCwdRelative().equals(tree.plan().cwdRelative())
                && jdbc.queryForList("SELECT cwd_relative FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                        String.class, tenant, target).equals(List.of(tree.plan().cwdRelative()));
    }

    static void lockSessions(JdbcTemplate jdbc, String tenant, String parent, List<String> dependencies) {
        var lockIds = new TreeSet<>(dependencies);
        lockIds.add(parent);
        lockIds.forEach(id -> jdbc.queryForList(
                "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE", tenant, id));
    }

    static void requireSource(JdbcTemplate jdbc, String tenant, DelegationOrigin origin, String actor,
            String creationMode, Plan worktree) {
        requireSource(jdbc, tenant, origin, actor, creationMode, worktree, null);
    }

    static void requireSource(JdbcTemplate jdbc, String tenant, DelegationOrigin origin, String actor,
            String creationMode, Plan worktree, JdbcLocalDelivery localDelivery) {
        var binding = origin.binding();
        boolean followUp = creationMode == null;
        if (binding == null || followUp != (binding.targetSessionId() != null)
                || binding.sourceMode() == null || binding.targetMode() == null
                || !binding.targetMode().equals(DelegatedApprovalMode.of(binding.sourceMode(),
                        followUp ? binding.targetMode() : creationMode))) {
            throw policyMismatch();
        }
        var stack = origin.localStack();
        if (stack != null && followUp) {
            throw new ManagedAgentException(409, "delegation_base_unavailable",
                    "Stacked worktree references apply only to new local worktrees.");
        }
        String session = origin.sessionId();
        String prompt = binding.sourcePromptId();
        if (followUp) {
            // Opposite follow-ups must take the two Session locks in the same order.
            List.of(session, binding.targetSessionId()).stream().sorted().forEach(id -> jdbc.queryForList(
                    "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE", tenant, id));
        }
        Source source = source(jdbc, tenant, session);
        if (source == null || !source.mayDelegate() || isDelegatedTurn(jdbc, tenant, session, prompt)) {
            throw new ManagedAgentException(409, "delegation_unavailable", "The source cannot delegate work.");
        }
        boolean local = source.workspaceId().equals(binding.targetWorkspaceId());
        var project = origin.localProject();
        if (local != (project != null) || (local && !followUp) != (worktree != null)
                || local && !project.equals(localProject(jdbc, tenant, session, true))
                || local && followUp && !ownsLocalTarget(jdbc, tenant, session, binding.targetSessionId(), project, true)
                || worktree != null && (worktree.isSsh() || worktree.baseRef() != null
                || StringUtils.isAnyBlank(worktree.storageIdentity(), worktree.commonIdentity(), worktree.baseCommit())
                || !project.equals(worktree.source()))) {
            throw new ManagedAgentException(409, "delegation_same_workspace", "The destination is this Workspace.");
        }
        List<String> actors = actors(jdbc, tenant, session, prompt);
        Set<String> others = new LinkedHashSet<>(actors);
        others.add(source.ownerId());
        others.remove(actor);
        if (actors.isEmpty() || !actors.getFirst().equals(actor) || !others.equals(origin.otherPeople())) {
            throw new ManagedAgentException(409, "delegation_actor_unknown", "The delegation participants changed.");
        }
        if (followUp) {
            others.add(actor);
            for (String person : others) {
                if (jdbc.queryForList("SELECT 1 FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('OPERATOR', 'OWNER')" + JdbcLockClauses.share(jdbc),
                        tenant, binding.targetWorkspaceId(), person).isEmpty()) {
                    throw new ManagedAgentException(403, "workspace_forbidden", "Workspace cannot be used.");
                }
            }
        }
        requirePolicy(jdbc, tenant, session, prompt, true, binding.sourceMode(), binding.sourceRevision(), false);
        if (stack != null) {
            if (!local || localDelivery == null) {
                throw new ManagedAgentException(409, "delegation_base_unavailable",
                        "Local worktree delivery verification is unavailable.");
            }
            localDelivery.verifyFrozen(tenant, session, binding.targetWorkspaceId(), stack, worktree);
        }
    }

    static void recordCreationIfDelegated(JdbcTemplate jdbc, String tenant, DelegationOrigin origin,
            String actor, Admission admitted) {
        if (origin != null) {
            if (origin.localStack() != null
                    && origin.localStack().dependsOnSessionIds().contains(admitted.sessionId())) {
                throw new ManagedAgentException(409, "delegation_base_unavailable",
                        "The new Session cannot reference itself.");
            }
            requireTarget(jdbc, tenant, origin, admitted);
            if (origin.localProject() != null) {
                var tree = JdbcSessionWorktreeStore.find(jdbc, tenant, admitted.sessionId());
                if (tree == null || !origin.localProject().equals(tree.plan().source())
                        || !jdbc.queryForList("SELECT cwd_relative FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, admitted.sessionId()).equals(List.of(tree.plan().cwdRelative()))) {
                    throw new ManagedAgentException(409, "worktree_source_changed", "The checkout binding changed.");
                }
            }
            recordTarget(jdbc, tenant, origin, actor, admitted.sessionId(), admitted.turnId());
        }
    }

    private static void requireTarget(JdbcTemplate jdbc, String tenant, DelegationOrigin origin, Admission admitted) {
        var binding = origin.binding();
        boolean followUp = binding.targetSessionId() != null;
        Source target = source(jdbc, tenant, admitted.sessionId());
        if (target == null || !"ACTIVE".equals(target.status()) || target.child()
                || followUp && target.ownerOnly()
                || !binding.targetWorkspaceId().equals(target.workspaceId())
                || followUp && !binding.targetSessionId().equals(admitted.sessionId())) {
            throw new ManagedAgentException(409, "delegation_session_unavailable", "The target is unavailable.");
        }
        requirePolicy(jdbc, tenant, admitted.sessionId(), admitted.turnId(), false, binding.targetMode(),
                binding.targetRevision(), binding.targetPlan());
    }

    static void requirePolicy(JdbcTemplate jdbc, String tenant, String session, String id,
            boolean source, String mode, long revision, boolean plan) {
        var matches = jdbc.query("SELECT t.approval_mode, COALESCE(s.selected_approval_mode, s.approval_mode)"
                + " FROM ma_session s JOIN ma_turn t ON t.tenant_id = s.tenant_id AND t.session_id = s.session_id"
                + " WHERE s.tenant_id = ? AND s.session_id = ? AND " + (source ? "t.prompt_id" : "t.turn_id")
                + " = ? AND t.approval_revision = ? AND s.approval_revision = t.approval_revision"
                + " AND t.is_plan_enabled = ? AND s.is_plan_enabled = t.is_plan_enabled"
                + " AND s.permission_rules_json IS NULL AND t.permission_rules_json IS NULL"
                + JdbcLockClauses.share(jdbc),
                (row, index) -> mode.equals(row.getString(1)) && mode.equals(row.getString(2)),
                tenant, session, id, revision, plan ? 1 : 0);
        if (!matches.equals(List.of(true))) {
            throw policyMismatch();
        }
    }

    private static ManagedAgentException policyMismatch() {
        return new ManagedAgentException(409, "delegation_approval_mode", "The delegation policy no longer matches.");
    }

    @Override
    public Row find(String tenantId, String sessionId, String childRunId) {
        return jdbc.query("SELECT target_kind, target_id, actor_id, result_json, state, failure_code, attempt_count,"
                        + " claim_generation FROM ma_operation WHERE operation_ref = ? AND target_kind IN ('"
                        + TARGETED + "', '" + TARGETED_TURN + "', '" + UNTARGETED + "')",
                (row, index) -> {
                    JsonNode result = JdbcManagedToolResultStore.parse(row.getString("result_json"));
                    String kind = row.getString("target_kind");
                    String target = ManagedSchemaRows.identity(row, "target_id");
                    return new Row(tenantId, sessionId, childRunId, row.getString("actor_id"),
                            TARGETED.equals(kind) ? target : result.path("targetSessionId").textValue(),
                            TARGETED_TURN.equals(kind) ? target : result.path("targetTurnId").textValue(),
                            row.getString("state"),
                            row.getString("failure_code"), result.path("message").textValue(),
                            row.getInt("attempt_count"), row.getLong("claim_generation"));
                }, (Object) ref(tenantId, sessionId, childRunId)).stream().findFirst().orElse(null);
    }

    @Override
    public FrozenStack findLocalStack(String tenantId, String sessionId, String childRunId) {
        return jdbc.query("SELECT actor_id, result_json FROM ma_operation WHERE operation_ref = ?"
                        + " AND target_kind = '" + TARGETED + "' AND failure_code IS NULL AND result_json IS NOT NULL",
                (row, index) -> readFrozenStack(row.getString("actor_id"), row.getString("result_json")),
                (Object) ref(tenantId, sessionId, childRunId))
                .stream().filter(Objects::nonNull).findFirst().orElse(null);
    }

    private static FrozenStack readFrozenStack(String actorId, String resultJson) {
        JsonNode result = JdbcManagedToolResultStore.parse(resultJson);
        JsonNode local = result.path("local");
        if (!local.has("stack")) {
            return null;
        }
        JsonNode stack = local.get("stack");
        if (stack == null || !stack.isObject()) {
            throw new ManagedAgentException(409, "delegation_base_unavailable",
                    "The frozen local worktree stack record is invalid.");
        }
        String prompt = local.path("prompt").textValue();
        String baseCommit = stack.path("baseCommit").textValue();
        String baseSessionId = stack.has("baseSessionId") ? stack.path("baseSessionId").textValue() : null;
        List<String> others = readTextArray(local.path("others"));
        List<String> requested = stack.has("requestedDependsOn")
                ? readTextArray(stack.path("requestedDependsOn")) : null;
        List<String> dependsOn = readTextArray(stack.path("dependsOnSessionIds"));
        JsonNode receiptArray = stack.path("receipts");
        if (StringUtils.isAnyBlank(actorId, prompt, baseCommit)
                || (stack.has("baseSessionId") && StringUtils.isBlank(baseSessionId))
                || (stack.has("requestedDependsOn") && requested == null)
                || others == null || dependsOn == null || dependsOn.isEmpty()
                || !receiptArray.isArray() || receiptArray.size() != dependsOn.size()) {
            throw new ManagedAgentException(409, "delegation_base_unavailable",
                    "The frozen local worktree stack record is invalid.");
        }
        List<DelegationOrigin.LocalReceipt> receipts = new ArrayList<>(receiptArray.size());
        for (JsonNode entry : receiptArray) {
            String targetSessionId = entry.path("targetSessionId").textValue();
            String childRun = entry.path("childRunId").textValue();
            String targetTurnId = entry.path("targetTurnId").textValue();
            String head = entry.path("head").textValue();
            String worktreeId = entry.path("worktreeId").textValue();
            String commonDir = entry.path("commonDirectory").textValue();
            String commonId = entry.path("commonIdentity").textValue();
            if (StringUtils.isAnyBlank(targetSessionId, childRun, targetTurnId, head, worktreeId, commonDir, commonId)
                    || !entry.path("workspaceGeneration").isIntegralNumber()) {
                throw new ManagedAgentException(409, "delegation_base_unavailable",
                        "The frozen local worktree receipt is invalid.");
            }
            receipts.add(new DelegationOrigin.LocalReceipt(targetSessionId, childRun, targetTurnId, head, worktreeId,
                    entry.path("workspaceGeneration").asLong(), commonDir, commonId, null));
        }
        return new FrozenStack(actorId, others, prompt, new DelegationOrigin.LocalStack(
                baseSessionId, requested, dependsOn, receipts, baseCommit));
    }

    private static List<String> readTextArray(JsonNode node) {
        if (!node.isArray()) {
            return null;
        }
        List<String> values = new ArrayList<>(node.size());
        for (JsonNode item : node) {
            if (!item.isTextual()) {
                return null;
            }
            values.add(item.textValue());
        }
        return values;
    }

    @Override
    public boolean recordWithoutTarget(String tenantId, String sessionId, String childRunId, String failureCode,
            String message) {
        ObjectNode result = MAPPER.createObjectNode().put("version", 1);
        if (message != null) {
            result.put("message", StringUtils.truncate(message, 1024));
        }
        try {
            insert(jdbc, tenantId, sessionId, childRunId, UNTARGETED, childRunId, null, result, "done", failureCode);
            return true;
        } catch (DuplicateKeyException taken) {
            return false;
        }
    }

    @Override
    public List<Pending> findRunning(String worker, int limit) {
        return jdbc.query(RUNNING_SQL, PENDING_ROW, worker, limit);
    }

    @Override
    public List<Pending> findUnstarted(String worker, int limit, Pending after) {
        long createdAt = after == null ? 0 : after.createdAt();
        return jdbc.query(UNSTARTED_SQL, PENDING_ROW, worker, createdAt, createdAt, after == null ? 0 : after.id(),
                limit);
    }

    @Override
    public List<String> findLive(String tenantId, String sessionId) {
        return jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND task_kind = '" + ManagedDelegationRecords.KIND + "'"
                        + " AND task_state NOT IN ('completed', 'failed', 'cancelled') ORDER BY gmt_create, record_id",
                String.class, tenantId, sessionId);
    }

    @Override
    public Row claim(String tenantId, String sessionId, String childRunId, String worker, long leaseMillis) {
        // A row without a target is written ended, yet A's record still has to
        // be settled from it, so it can be claimed all the same.
        int claimed = jdbc.update("UPDATE ma_operation o SET claim_owner = ?, claim_until = " + ManagedSchemaTime.SQL_NOW
                        + " + ?, claim_generation = claim_generation + 1, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + " WHERE o.operation_ref = ? AND (o.state NOT IN " + ENDED + " OR o.target_kind = '"
                        + UNTARGETED + "')" + DUE,
                worker, leaseMillis, ref(tenantId, sessionId, childRunId), worker);
        return claimed == 1 ? find(tenantId, sessionId, childRunId) : null;
    }

    @Override
    public boolean renew(Row row, String worker, long leaseMillis) {
        return update(row, worker, "claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?", leaseMillis) == 1;
    }

    @Override
    public void markDelivering(Row row, String worker) {
        update(row, worker, "state = 'delivering'");
    }

    @Override
    public void park(Row row, String worker, long delayMillis) {
        update(row, worker, "claim_owner = NULL, claim_until = NULL, available_at = " + ManagedSchemaTime.SQL_NOW
                + " + ?", delayMillis);
    }

    @Override
    public void defer(Row row, String worker, long delayMillis) {
        update(row, worker, "claim_owner = NULL, claim_until = NULL, attempt_count = attempt_count + 1, available_at = "
                + ManagedSchemaTime.SQL_NOW + " + ?", delayMillis);
    }

    @Override
    public void finish(Row row, String worker, String state) {
        if (!Set.of("done", "orphaned", "unknown").contains(state)) {
            throw new IllegalArgumentException("Unknown delegation end " + state);
        }
        update(row, worker, "state = ?, claim_owner = NULL, claim_until = NULL, completed_at = COALESCE(completed_at, "
                + ManagedSchemaTime.SQL_NOW + ")", state);
    }

    private int update(Row row, String worker, String assignments, Object... values) {
        Object[] arguments = new Object[values.length + 3];
        System.arraycopy(values, 0, arguments, 0, values.length);
        arguments[values.length] = ref(row);
        arguments[values.length + 1] = worker;
        arguments[values.length + 2] = row.claimGeneration();
        return jdbc.update("UPDATE ma_operation SET " + assignments + ", gmt_modified = " + ManagedSchemaTime.SQL_NOW
                + " WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ?", arguments);
    }

    @Override
    public Source source(String tenantId, String sessionId) {
        return source(jdbc, tenantId, sessionId);
    }

    static Source source(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return jdbc.query("SELECT s.status, s.workspace_id, s.tool_profile, s.owner_only, s.parent_session_id,"
                        + " COALESCE(s.owner_actor_key, s.creator_actor_key) AS owner_id,"
                        + " EXISTS (SELECT 1 FROM ma_operation o WHERE o.operation_kind = '" + KIND + "'"
                        + " AND o.target_id = ? AND o.target_kind = '" + TARGETED + "' AND o.tenant_id = s.tenant_id)"
                        + " AS is_delegated FROM ma_session s WHERE s.tenant_id = ? AND s.session_id = ?"
                        + " AND s.session_kind = 'PUBLIC'",
                (row, index) -> new Source(row.getString("status"), row.getString("workspace_id"),
                        row.getString("tool_profile"), row.getBoolean("owner_only"),
                        row.getString("parent_session_id") != null, row.getBoolean("is_delegated"),
                        row.getString("owner_id")),
                ManagedSchemaKeys.identity(sessionId), tenantId, sessionId).stream().findFirst().orElse(null);
    }

    @Override
    public List<String> actors(String tenantId, String sessionId, String promptId) {
        return actors(jdbc, tenantId, sessionId, promptId);
    }

    static List<String> actors(JdbcTemplate jdbc, String tenantId, String sessionId, String promptId) {
        Set<String> people = new LinkedHashSet<>();
        List<String> turns = jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE prompt_id = ? AND tenant_id = ?"
                + " AND session_id = ?", String.class, promptId, tenantId, sessionId);
        if (turns.size() != 1) {
            return List.of();
        } else {
            String turnId = turns.getFirst();
            // A cancel's receipt names the same Turn, but not the person behind its words.
            List<String> submitters = jdbc.queryForList("SELECT actor_id FROM ma_request_receipt"
                            + " WHERE namespace IN ('SESSION_COMMAND', 'SESSION_CREATE_ACTOR') AND tenant_id = ?"
                            + " AND session_id = ? AND turn_id = ?"
                            + " AND (namespace = 'SESSION_CREATE_ACTOR' OR operation = 'SUBMIT_TURN')",
                    String.class, tenantId, sessionId, ManagedSchemaKeys.identity(turnId));
            people.add(submitters.size() == 1 ? submitters.getFirst() : null);
            people.addAll(jdbc.queryForList("SELECT DISTINCT actor_id FROM ma_user_message WHERE tenant_id = ?"
                    + " AND session_id = ? AND turn_id = ?", String.class, tenantId, sessionId, turnId));
        }
        return people.stream().allMatch(StringUtils::isNotBlank) ? List.copyOf(people) : List.of();
    }

    @Override
    public boolean isDelegatedTurn(String tenantId, String sessionId, String promptId) {
        return isDelegatedTurn(jdbc, tenantId, sessionId, promptId);
    }

    private static boolean isDelegatedTurn(JdbcTemplate jdbc, String tenantId, String sessionId, String promptId) {
        // Two reads: a join would compare a binary identity with a text column.
        return jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE prompt_id = ? AND tenant_id = ?"
                        + " AND session_id = ?", String.class, promptId, tenantId, sessionId).stream()
                .anyMatch(turnId -> !jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_kind = '" + KIND
                        + "' AND target_id = ? AND target_kind = '" + TARGETED_TURN + "' AND tenant_id = ? LIMIT 1",
                        Integer.class, ManagedSchemaKeys.identity(turnId), tenantId).isEmpty());
    }

    @Override
    public TargetTurn targetTurn(String tenantId, String sessionId, String turnId) {
        return jdbc.query("SELECT status, completed_at FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ?",
                (row, index) -> new TargetTurn(row.getString("status"), row.getObject("completed_at", Long.class)),
                tenantId, sessionId, turnId).stream().findFirst().orElse(null);
    }

    @Override
    public boolean awaitsAnswer(String tenantId, String sessionId, String turnId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_turn t JOIN ma_session_record a ON a.tenant_id = t.tenant_id"
                        + " AND a.session_id = t.session_id AND a.record_kind = 'ACTION' AND a.state = 'requested'"
                        + " AND a.prompt_id = t.prompt_id WHERE t.tenant_id = ? AND t.session_id = ?"
                        + " AND t.turn_id = ? LIMIT 1",
                Integer.class, tenantId, sessionId, turnId).isEmpty();
    }
}
