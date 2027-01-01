package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedDelegationRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Row;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Duration;
import java.util.List;
import java.util.TreeSet;

public final class JdbcLocalDelivery {
    private final JdbcTemplate jdbc;
    private final JdbcSessionWorktreeStore trees;
    private final WorktreeFiles files;
    private final ManagedAgentSettings settings;

    public JdbcLocalDelivery(JdbcTemplate jdbc, JdbcSessionWorktreeStore trees, WorktreeFiles files,
            ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.trees = trees;
        this.files = files;
        this.settings = settings;
    }

    public record Delivery(String childRunId, String targetSessionId, String targetTurnId, String head,
            String worktreeId, long workspaceGeneration, String commonDirectory, String commonIdentity) { }

    private record Link(long id, String parent, String run, String actor, String state, ObjectNode result) { }

    static void bind(JdbcTemplate jdbc, String tenant, DelegationOrigin origin, String session, ObjectNode result) {
        var policy = origin.binding();
        ObjectNode local = result.putObject("local").put("prompt", policy.sourcePromptId())
                .put("sourceMode", policy.sourceMode()).put("sourceRevision", policy.sourceRevision())
                .put("targetMode", policy.targetMode()).put("targetRevision", policy.targetRevision())
                .put("targetPlan", policy.targetPlan()).put("plan", planDigest(jdbc, tenant, session));
        var people = local.putArray("others");
        origin.otherPeople().stream().sorted().forEach(people::add);
    }

    private static String planDigest(JdbcTemplate jdbc, String tenant, String session) {
        return DigestUtils.sha256Hex(jdbc.queryForObject("SELECT plan_json FROM ma_session_worktree"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session));
    }

    private boolean enabled() {
        var broker = settings.getRuntimeBroker();
        return settings.getHarness().isSameWorkspaceWorktreeDelegationEnabled() && trees != null
                && broker.isEnabled() && broker.isSessionWorktreesEnabled() && broker.isDurableLocalProcess()
                && "local-process".equals(broker.getProvisioner()) && "session".equals(broker.getBoundSessionIsolationClass())
                && TransactionSynchronizationManager.isActualTransactionActive();
    }

    // Match the session order of follow-up admission. The unlocked lookup only determines lock order.
    String prepareFreeze(String tenant, String session, String turn) {
        Link candidate = enabled() ? link(tenant, session, turn, false) : null;
        if (candidate == null) {
            return null;
        }
        String parent = candidate.parent();
        if (parent.compareTo(session) < 0 && jdbc.queryForList(
                "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ?" + JdbcLockClauses.share(jdbc),
                Integer.class, tenant, parent).isEmpty()) {
            return null;
        }
        return parent;
    }

    void freeze(TurnRecord turn, ProjectedEvent terminal, long cursor, String parent) {
        if (parent == null || terminal == null || !"turn.completed".equals(terminal.type())
                || !"COMPLETED".equals(terminal.terminalStatus()) || !"RUNNING".equals(turn.status())
                || !turn.submissionAttempted() || !enabled()) {
            return;
        }
        String tenant = turn.tenantId();
        String session = turn.sessionId();
        String id = turn.turnId();
        Link link = link(tenant, session, id, true);
        if (link == null || !parent.equals(link.parent()) || !"watching".equals(link.state())
                || link.result().has("delivery") || !id.equals(latest(tenant, session))) {
            return;
        }
        Row tree = verified(tenant, session, id, link);
        if (tree == null || jdbc.queryForList("SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ? AND dispatch_owner = ? AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW,
                Integer.class, tenant, session, id, turn.dispatchOwner()).isEmpty()) {
            return;
        }
        String head;
        try {
            var broker = settings.getRuntimeBroker();
            Duration timeout = broker.getChildWorkspaceGitTimeout();
            head = files.deliveryHead(tree.plan(), tree.identityJson(), broker.getChildWorkspaceGit(),
                    timeout.compareTo(Duration.ofSeconds(2)) > 0 ? Duration.ofSeconds(2) : timeout);
        } catch (RuntimeException unavailable) {
            return;
        }
        if (head == null || !head.matches("[a-f0-9]{40}|[a-f0-9]{64}")) {
            return;
        }
        link.result().putObject("delivery").put("head", head).put("epoch", turn.harnessEventEpoch())
                .put("cursor", cursor).put("revision", tree.revision()).put("generation", tree.generation())
                .put("checkout", DigestUtils.sha256Hex(tree.identityJson()));
        jdbc.update("UPDATE ma_operation SET result_json = ?, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                + " WHERE id = ? AND tenant_id = ? AND state = 'watching'", link.result().toString(), link.id(), tenant);
    }

    /** The caller holds the intake transaction and supplies the authenticated parent and workspace. */
    public Delivery current(String tenant, String parent, String workspace, String session, ChildResultRelayStore records) {
        if (!enabled() || parent.equals(session)) {
            return null;
        }
        List.of(parent, session).stream().sorted().forEach(key -> jdbc.queryForList(
                "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE", tenant, key));
        String turn = latest(tenant, session);
        Link link = turn == null ? null : link(tenant, session, turn, true);
        if (link == null || !parent.equals(link.parent()) || !"done".equals(link.state())) {
            return null;
        }
        JsonNode proof = link.result().path("delivery");
        String head = proof.path("head").textValue();
        if (head == null || !head.matches("[a-f0-9]{40}|[a-f0-9]{64}") || jdbc.queryForList(
                "SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ? AND status = 'COMPLETED'"
                        + " AND completed_at IS NOT NULL AND harness_event_epoch = ? AND harness_last_event_id = ?",
                Integer.class, tenant, session, turn, proof.path("epoch").textValue(), proof.path("cursor").asLong(-1)).isEmpty()) {
            return null;
        }
        Row tree = verified(tenant, session, turn, link);
        if (tree == null || !workspace.equals(tree.workspaceId()) || tree.revision() != proof.path("revision").asLong(-1)
                || tree.generation() != proof.path("generation").asLong(-1)
                || !DigestUtils.sha256Hex(tree.identityJson()).equals(proof.path("checkout").textValue())) {
            return null;
        }
        JsonNode child = records.childRunBody(tenant, parent, link.run());
        if (child == null || !ManagedDelegationRecords.KIND.equals(child.path("kind").textValue())
                || !"sent".equals(child.path("completion").textValue()) || child.path("stopRequested").asBoolean(true)
                || !child.path("resultRef").isObject() || !child.path("terminalReceiptRef").isObject()
                || !parent.equals(child.path("ownerScopeId").textValue()) || !link.run().equals(child.path("childRunId").textValue())
                || !workspace.equals(child.path("targetWorkspaceId").textValue()) || !session.equals(child.path("targetSessionId").textValue())
                || !turn.equals(child.path("targetTurnId").textValue()) || !"completed".equals(child.path("stopReason").textValue())
                || !"settled".equals(child.at("/run/state").textValue())
                || !List.of("accepted", "consumed").contains(child.at("/run/delivery/state").asText(""))) {
            return null;
        }
        var plan = tree.plan();
        return new Delivery(link.run(), session, turn, head, tree.worktreeId(), plan.workspaceGeneration(),
                plan.commonDirectory(), plan.commonIdentity());
    }

    private String latest(String tenant, String session) {
        String turn = jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY id DESC LIMIT 1", String.class, tenant, session).stream().findFirst().orElse(null);
        if (turn == null) {
            return null;
        }
        // Lock the single row by its unique key instead of range-locking the scan.
        return jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ? FOR UPDATE", String.class, tenant, session, turn).stream().findFirst().orElse(null);
    }

    private Link link(String tenant, String session, String turn, boolean lock) {
        var links = jdbc.query("SELECT id, session_id, operation_id, operation_ref, actor_id, state, target_kind, result_json"
                        + " FROM ma_operation WHERE tenant_id = ? AND operation_kind = 'CHILD_SESSION_START'"
                        + " AND scope_kind = 'SESSION' AND failure_code IS NULL AND result_json IS NOT NULL"
                        + " AND ((target_kind = 'DELEGATED_SESSION' AND target_id = ?)"
                        + " OR (target_kind = 'DELEGATED_TURN' AND target_id = ?))" + (lock ? " FOR UPDATE" : ""),
                (row, index) -> {
                    String parent = row.getString("session_id");
                    String run = row.getString("operation_id");
                    if (StringUtils.isAnyBlank(parent, run) || !java.util.Arrays.equals(row.getBytes("operation_ref"),
                            JdbcSessionDelegationStore.ref(tenant, parent, run))) {
                        return null;
                    }
                    JsonNode result;
                    try {
                        result = JdbcManagedToolResultStore.parse(row.getString("result_json"));
                    } catch (IllegalArgumentException malformed) {
                        return null;
                    }
                    boolean matches = "DELEGATED_SESSION".equals(row.getString("target_kind"))
                            ? turn.equals(result.path("targetTurnId").textValue())
                            : session.equals(result.path("targetSessionId").textValue());
                    return matches ? new Link(row.getLong("id"), parent, run,
                            row.getString("actor_id"), row.getString("state"), (ObjectNode) result) : null;
                }, tenant, ManagedSchemaKeys.identity(session), ManagedSchemaKeys.identity(turn));
        links.removeIf(item -> item == null);
        return links.size() == 1 && links.getFirst().result().path("local").isObject() ? links.getFirst() : null;
    }

    private Row verified(String tenant, String session, String turn, Link link) {
        String parent = link.parent();
        JsonNode local = link.result().path("local");
        String prompt = local.path("prompt").textValue();
        if (StringUtils.isAnyBlank(prompt, local.path("sourceMode").textValue(), local.path("targetMode").textValue())
                || !local.path("targetPlan").isBoolean() || local.path("targetPlan").booleanValue()
                || !local.path("sourceRevision").isIntegralNumber() || !local.path("targetRevision").isIntegralNumber()
                || !link.result().path("version").isIntegralNumber() || link.result().path("version").asInt() != 1) {
            return null;
        }
        var project = JdbcSessionDelegationStore.localProject(jdbc, tenant, parent, true);
        var source = JdbcSessionDelegationStore.source(jdbc, tenant, parent);
        var target = JdbcSessionDelegationStore.source(jdbc, tenant, session);
        if (project == null || source == null || !source.mayDelegate() || StringUtils.isBlank(source.ownerId())
                || target == null || target.ownerOnly() || target.child() || !target.delegated() || !"ACTIVE".equals(target.status())
                || !project.getWorkspaceId().equals(target.workspaceId())) {
            return null;
        }
        String phase = "watching".equals(link.state()) ? "task_state IN ('pending', 'running') AND delivery_state = 'planned'"
                : "task_state = 'completed' AND delivery_state IN ('accepted', 'consumed')";
        if (jdbc.queryForList("SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ? AND workspace_id = ?"
                + " AND domain = 'child_run' AND record_id = ? AND task_kind = ? AND delivery_target = 'session' AND "
                + phase + JdbcLockClauses.share(jdbc), Integer.class, tenant, parent, project.getWorkspaceId(), link.run(),
                ManagedDelegationRecords.KIND).isEmpty()) {
            return null;
        }
        List<String> actors = JdbcSessionDelegationStore.actors(jdbc, tenant, parent, prompt);
        if (actors.isEmpty() || !actors.getFirst().equals(link.actor())) {
            return null;
        }
        var people = new TreeSet<>(actors);
        people.add(source.ownerId());
        for (String actor : people) {
            if (jdbc.queryForList("SELECT 1 FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                    + " AND actor_id = ? AND role IN ('OWNER', 'OPERATOR')" + JdbcLockClauses.share(jdbc),
                    Integer.class, tenant, target.workspaceId(), actor).isEmpty()) {
                return null;
            }
        }
        people.remove(link.actor());
        var others = local.path("others").elements();
        for (String person : people) {
            if (!others.hasNext() || !person.equals(others.next().textValue())) {
                return null;
            }
        }
        if (others.hasNext() || !local.path("others").isArray()) {
            return null;
        }
        try {
            JdbcSessionDelegationStore.requirePolicy(jdbc, tenant, parent, prompt, true,
                    local.path("sourceMode").textValue(), local.path("sourceRevision").asLong(-1), false);
            JdbcSessionDelegationStore.requirePolicy(jdbc, tenant, session, turn, false,
                    local.path("targetMode").textValue(), local.path("targetRevision").asLong(-1), local.path("targetPlan").asBoolean());
            Row tree = trees.deliveryCheckout(project, session, local.path("plan").textValue());
            if (tree == null || !tree.actor().equals(target.ownerId())) {
                return null;
            }
            return jdbc.queryForList("SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                    + " AND workspace_generation = ? AND workspace_storage_id = ? AND cwd_relative = ?"
                    + " AND context_config_ref = ? AND context_revision = 1", Integer.class, tenant, session,
                    project.getWorkspaceGeneration(), project.getStorageId(), tree.plan().cwdRelative(), project.getContextConfigRef())
                    .isEmpty() ? null : tree;
        } catch (ManagedAgentException | RuntimeBrokerException | IllegalStateException unavailable) {
            return null;
        }
    }
}
