package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable;

/**
 * Session-attachment eligibility, split out of WorkspaceExecutionStore along
 * the authorization seam. The predicates, SQL and verdict order are the ones
 * the store enforced inline.
 */
public final class WorkspaceAttachmentAuthorizer {
    // The binding's immutable identity pins the package to its parent, binding
    // generation and canonical directory. A retention prune removes the installer
    // member once released, so the cleanup proof must not re-require it.
    private static final String SHARED_PACKAGE_BINDING = "b.provisioner_kind='external-workspace'"
            + " AND b.isolation_class='workspace' AND b.isolation_key IS NULL AND b.capability_digest=?";
    // The strict proof additionally pins the installer member, which can outlive its Turn.
    static final String SHARED_PACKAGE_OWNER = SHARED_PACKAGE_BINDING
            + " AND EXISTS (SELECT 1 FROM ma_runtime_session m WHERE m.scope_id=b.scope_id"
            + " AND m.binding_id=b.binding_id AND m.runtime_generation=b.runtime_generation"
            + " AND m.tenant_id=b.tenant_id AND m.workspace_id=b.workspace_id"
            + " AND m.workspace_generation=b.workspace_generation AND m.canonical_cwd=b.canonical_cwd"
            + " AND m.isolation_class=b.isolation_class AND m.capability_digest=b.capability_digest"
            + " AND m.harness_session_id=? AND m.runtime_session_id=? AND m.is_rewind_pending=FALSE"
            + " AND m.session_state IN ('READY','RELEASING','RELEASED'))";
    private final JdbcWorkspaceExecutionStore store;
    private final JdbcTemplate jdbc;

    WorkspaceAttachmentAuthorizer(JdbcWorkspaceExecutionStore store, JdbcTemplate jdbc) {
        this.store = store;
        this.jdbc = jdbc;
    }

    void authorizeAttachment(SessionRecord session, boolean cancellation,
            boolean actionResponse, RuntimeLifecycleAuthority authority,
            boolean legacyClose) {
        authorizeAttachment(session, cancellation, actionResponse, authority,
                legacyClose, false);
    }

    void authorizeAttachment(SessionRecord session, boolean cancellation,
            boolean actionResponse, RuntimeLifecycleAuthority authority,
            boolean legacyClose, boolean committedStop) {
        boolean external = store.externalSession(session);
        authorizeAttachment(session, cancellation, actionResponse, authority, legacyClose, committedStop, external);
    }

    void authorizeAttachment(SessionRecord session, boolean cancellation,
            boolean actionResponse, RuntimeLifecycleAuthority authority,
            boolean legacyClose, boolean committedStop, boolean external) {
        ContextBinding binding = session.workspace();
        String expectedStatus = authority == null && !legacyClose ? "ACTIVE" : session.status();
        if (binding == null || !(legacyClose ? "CLOSING".equals(session.status()) : authority == null ? "ACTIVE".equals(session.status())
                : List.of("CLOSING", "DELETING").contains(session.status()))
                || session.deletedAt() != null
                || !WorkspaceToolProfiles.hasAgentIdentity(session.agentId(), session.agentDefinitionDigest())
                || !session.tenantId().equals(binding.getTenantId())
                || !WorkspaceExecutionProfile.CONTEXT_CONFIG_REF.equals(
                        binding.getContextConfigRef())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (!cancellation && !committedStop && authority == null && !legacyClose) {
            requireWorktreeAncestorsReady(jdbc, session.tenantId(), session.sessionId());
        }
        if (!external) {
            WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        }
        // Verdicts per matched row: 0 structural mismatch, 1 refused only by
        // operator-mutable grant or registry state, 2 authorized.
        String executionActor = cancellation || committedStop ? null
                : external ? externalExecutionActor(binding, session.sessionId(), authority != null || legacyClose)
                : inheritedExecutionActor(jdbc, binding, session.sessionId());
        List<Integer> grants = jdbc.query("SELECT s.tenant_id, s.session_id,"
                + " s.agent_id AS session_agent,"
                + " s.agent_definition_digest AS session_definition_digest,"
                + " s.status AS session_status,"
                + " s.deleted_at AS session_deleted_at,"
                + " s.workspace_id AS session_workspace,"
                + " s.workspace_generation AS session_generation,"
                + " s.workspace_storage_id AS session_storage,"
                + " s.cwd_relative AS session_cwd,"
                + " s.context_config_ref AS session_context,"
                + " s.context_revision AS session_revision,"
                + " s.workspace_config_ref, s.workspace_policy_ref"
                + (cancellation
                        ? ", t.tenant_id AS cancellation_tenant, t.session_id AS cancellation_session"
                        : committedStop ? ""
                        : ", r.tenant_id AS registry_tenant, r.workspace_id,"
                + " r.workspace_generation, r.storage_id, r.state,"
                + " s.tenant_id AS command_tenant, s.session_id AS command_session,"
                + " a.tenant_id AS access_tenant, a.workspace_id AS access_workspace,"
                + " a.role")
                + " FROM ma_session s"
                + (cancellation
                        ? " JOIN ma_turn t ON t.tenant_id = s.tenant_id"
                                + " AND t.session_id = s.session_id AND t.status = 'CANCELLING'"
                                + " AND (t.is_submission_attempted = TRUE OR t.harness_event_epoch IS NOT NULL)"
                        : committedStop ? ""
                        : " JOIN ma_workspace r ON r.tenant_id = s.tenant_id"
                + " AND r.workspace_id = s.workspace_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = r.tenant_id"
                + " AND a.workspace_id = r.workspace_id AND a.actor_id = ?"
                + " AND a.role IN ('READER', 'OPERATOR', 'OWNER')")
                + " WHERE s.tenant_id = ? AND s.session_id = ?",
                (row, index) -> {
                    boolean structural = session.tenantId().equals(row.getString("tenant_id"))
                            && session.sessionId().equals(row.getString("session_id"))
                            && Objects.equals(session.agentId(), row.getString("session_agent"))
                            && Objects.equals(session.agentDefinitionDigest(), row.getString("session_definition_digest"))
                            && expectedStatus.equals(row.getString("session_status"))
                            && row.getObject("session_deleted_at") == null
                            && binding.getWorkspaceId().equals(row.getString("session_workspace"))
                            && binding.getWorkspaceGeneration() == row.getLong("session_generation")
                            && binding.getStorageId().equals(row.getString("session_storage"))
                            && binding.getCwdRelative().equals(row.getString("session_cwd"))
                            && binding.getContextConfigRef().equals(row.getString("session_context"))
                            && binding.getContextRevision() == row.getLong("session_revision")
                            && WorkspaceExecutionProfile.CONFIG_REF.equals(
                                    row.getString("workspace_config_ref"))
                            && WorkspaceExecutionProfile.POLICY_REF.equals(
                                    row.getString("workspace_policy_ref"))
                            // Cancellation was authorized when it was persisted;
                            // retries must not depend on mutable creation grants.
                            && (cancellation
                                    ? session.tenantId().equals(row.getString("cancellation_tenant"))
                                            && session.sessionId().equals(row.getString("cancellation_session"))
                                    : committedStop
                                    || session.tenantId().equals(row.getString("registry_tenant"))
                            && session.tenantId().equals(row.getString("command_tenant"))
                            && session.sessionId().equals(row.getString("command_session"))
                            && session.tenantId().equals(row.getString("access_tenant"))
                            && binding.getWorkspaceId().equals(row.getString("workspace_id"))
                            && binding.getWorkspaceId().equals(row.getString("access_workspace"))
                            && binding.getWorkspaceGeneration() == row.getLong("workspace_generation")
                            && binding.getStorageId().equals(row.getString("storage_id")));
                    if (!structural) {
                        return 0;
                    }
                    // Grants and registry state are operator-mutable: a
                    // refusal stemming only from them is not the structural
                    // verdict the terminal exit promises.
                    return cancellation || committedStop
                            || ("ACTIVE".equals(row.getString("state"))
                                    && WorkspaceAccess.valueOf(row.getString("role"))
                                            .atLeast(WorkspaceAccess.OPERATOR))
                            ? 2 : 1;
                },
                cancellation || committedStop ? new Object[] {session.tenantId(), session.sessionId()}
                        : new Object[] {executionActor, session.tenantId(), session.sessionId()});
        if (grants.size() != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (grants.getFirst() == 1) {
            throw actionResponse ? WorkspaceExecutionStore.unavailablePendingGrant() : WorkspaceExecutionStore.unavailable();
        }
        if (grants.getFirst() != 2) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    void authorizeExternalWorkspace(String tenantId, String workspaceId,
            long workspaceGeneration, String actorId) {
        List<Boolean> grants = jdbc.query("SELECT r.tenant_id, r.workspace_id, r.workspace_generation,"
                + " r.storage_id, r.config_ref, r.policy_ref, r.state, r.workspace_kind,"
                + " s.storage_kind, s.registration_state, a.role"
                + " FROM ma_workspace r"
                + " JOIN ma_storage s ON s.tenant_id = r.tenant_id AND s.storage_id = r.storage_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = r.tenant_id"
                + " AND a.workspace_id = r.workspace_id AND a.actor_id = ?"
                + " AND a.role IN ('OPERATOR', 'OWNER')"
                + " WHERE r.tenant_id = ? AND r.workspace_id = ?",
                (row, index) -> tenantId.equals(row.getString("tenant_id"))
                        && workspaceId.equals(row.getString("workspace_id"))
                        && workspaceGeneration == row.getLong("workspace_generation")
                        && workspaceId.equals(row.getString("storage_id"))
                        && WorkspaceExecutionProfile.CONFIG_REF.equals(row.getString("config_ref"))
                        && WorkspaceExecutionProfile.POLICY_REF.equals(row.getString("policy_ref"))
                        && "ACTIVE".equals(row.getString("state"))
                        && "ROOT".equals(row.getString("workspace_kind"))
                        && "EXTERNAL".equals(row.getString("storage_kind"))
                        && "REGISTERED".equals(row.getString("registration_state"))
                        && WorkspaceAccess.valueOf(row.getString("role"))
                                .atLeast(WorkspaceAccess.OPERATOR),
                actorId, tenantId, workspaceId);
        if (grants.size() != 1 || !Boolean.TRUE.equals(grants.getFirst())) {
            throw unavailable();
        }
    }

    private void requireWorktreeAncestorsReady(JdbcTemplate jdbc, String tenantId, String sessionId) {
        Set<String> visited = new HashSet<>();
        String current = sessionId;
        while (visited.add(current)) {
            JdbcSessionWorktreeStore.requireReady(store.worktreeFiles(), jdbc, tenantId, current);
            var parents = jdbc.query("SELECT parent_session_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    (row, index) -> row.getString(1), tenantId, current);
            if (parents.size() != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (parents.getFirst() == null) {
                return;
            }
            current = parents.getFirst();
        }
        throw WorkspaceExecutionStore.unavailable();
    }

    static String inheritedExecutionActor(JdbcTemplate jdbc, ContextBinding binding, String sessionId) {
        Set<String> visited = new HashSet<>();
        String current = sessionId;
        while (visited.add(current)) {
            var rows = WorkspaceOperations.rows(jdbc, "SELECT tenant_id, session_id, parent_session_id, creator_actor_key,"
                    + " workspace_id, workspace_generation, workspace_storage_id FROM ma_session"
                    + " WHERE tenant_id = ? AND session_id = ?", binding.getTenantId(), current);
            if (rows.size() != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            var row = rows.getFirst();
            if (!binding.getTenantId().equals(row.get("tenant_id")) || !current.equals(row.get("session_id"))
                    || !binding.getWorkspaceId().equals(row.get("workspace_id"))
                    || !(row.get("workspace_generation") instanceof Number generation)
                    || binding.getWorkspaceGeneration() != generation.longValue()
                    || !binding.getStorageId().equals(row.get("workspace_storage_id"))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            String parent = (String) row.get("parent_session_id");
            if (parent == null) {
                if (!(row.get("creator_actor_key") instanceof String actor)) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                return actor;
            }
            current = parent;
        }
        throw WorkspaceExecutionStore.unavailable();
    }

    private String externalExecutionActor(ContextBinding binding, String sessionId, boolean cleanup) {
        var rows = jdbc.query("SELECT parent_session_id, COALESCE(owner_actor_key, creator_actor_key) FROM ma_session"
                + " WHERE tenant_id=? AND session_id=?", (row, index) -> new String[] {row.getString(1), row.getString(2)},
                binding.getTenantId(), sessionId);
        if (rows.size() != 1 || rows.getFirst()[1] == null) {
            throw unavailable();
        }
        if (rows.getFirst()[0] != null && !packageChildOwner(jdbc, binding, sessionId, null, cleanup)) {
            throw unavailable();
        }
        return rows.getFirst()[1];
    }

    public static boolean packageChildOwner(JdbcTemplate jdbc, ContextBinding context, String sessionId,
            RuntimeBindingRecord binding, boolean cleanup) {
        return packageChildProof(jdbc, context, sessionId, binding, cleanup) != null;
    }

    record PackageChildProof(String parentSessionId, String runId, String bootstrapTurnId, JsonNode run, JsonNode launch) { }

    static PackageChildProof packageChildProof(JdbcTemplate jdbc, ContextBinding context, String sessionId,
            RuntimeBindingRecord binding, boolean cleanup) {
        String tenant = context.getTenantId();
        var lineage = jdbc.query("SELECT p.session_id, c.parent_child_run_id FROM ma_session c"
                + " JOIN ma_session p ON p.tenant_id=c.tenant_id AND p.session_id=c.parent_session_id"
                + " JOIN ma_agent_definition d ON d.tenant_id=p.tenant_id AND d.agent_id=p.agent_id"
                + " AND CONCAT('', d.revision)=p.agent_revision AND d.digest=p.agent_definition_digest"
                + " WHERE c.tenant_id=? AND c.session_id=? AND c.root_session_id=p.session_id AND c.child_depth=1"
                + " AND p.parent_session_id IS NULL AND p.root_session_id IS NULL AND p.child_depth IS NULL"
                + " AND p.public_child_agents_version=1 AND c.public_child_agents_version=1 AND p.tool_profile=?"
                + " AND p.tool_profile=c.tool_profile AND p.agent_id=c.agent_id AND p.agent_id<>'qwen-code'"
                + " AND p.agent_revision=c.agent_revision AND p.agent_definition_digest=c.agent_definition_digest"
                + " AND c.owner_actor_key=COALESCE(p.owner_actor_key,p.creator_actor_key)"
                + " AND c.workspace_id=p.workspace_id AND c.workspace_generation=p.workspace_generation"
                + " AND c.workspace_storage_id=p.workspace_storage_id AND c.cwd_relative=p.cwd_relative"
                + " AND c.context_config_ref=p.context_config_ref AND c.context_revision=p.context_revision"
                + " AND c.workspace_config_ref=p.workspace_config_ref AND c.workspace_policy_ref=p.workspace_policy_ref"
                + " AND c.workspace_id=? AND c.workspace_generation=? AND c.workspace_storage_id=? AND c.cwd_relative=?"
                + " AND c.context_config_ref=? AND c.context_revision=?"
                + " AND EXISTS (SELECT 1 FROM ma_request_receipt r WHERE r.tenant_id=p.tenant_id AND r.session_id=p.session_id"
                + " AND r.namespace='SESSION_CREATE_ACTOR' AND r.operation=? AND r.state='COMPLETED')",
                (row, index) -> new String[] {row.getString(1), row.getString(2)}, tenant, sessionId, WorkspaceToolProfiles.SHELL,
                context.getWorkspaceId(), context.getWorkspaceGeneration(), context.getStorageId(), context.getCwdRelative(),
                context.getContextConfigRef(), context.getContextRevision(), SessionQueryStore.EXTERNAL_PACKAGE_SESSION_CREATION);
        if (lineage.size() != 1 || lineage.getFirst()[1] == null) {
            return null;
        }
        String parent = lineage.getFirst()[0];
        String runId = lineage.getFirst()[1];
        String key = ManagedExtensionProjection.recordKey(parent, "child_run", runId);
        var actor = ManagedWorkspaceRegistry.actorKey(tenant, ChildSessionAdmissions.childActorOf(parent));
        var receipt = ManagedReceipts.creation(jdbc, tenant, actor, key);
        if (receipt == null || !SessionQueryStore.EXTERNAL_PACKAGE_SESSION_CREATION.equals(receipt.operation())
                || !sessionId.equals(receipt.sessionId()) || !"COMPLETED".equals(receipt.state()) || receipt.turnId() == null) {
            return null;
        }
        var records = new JdbcManagedExtensionRecordStore(jdbc);
        var run = records.findRecord(tenant, parent, "child_run", runId).orElse(null);
        if (run == null || !runId.equals(run.path("childRunId").textValue()) || !"shared".equals(run.path("workspaceMode").textValue())
                || !"child_agent".equals(run.path("kind").textValue()) || !parent.equals(run.path("rootSessionId").textValue())
                || run.path("depth").asLong(-1) != 1 || !run.path("childSessionId").isNull() && !sessionId.equals(run.path("childSessionId").textValue())) {
            return null;
        }
        var launch = records.readRecordResource(tenant, parent, run.required("inputRef")).path("publicLaunch");
        var agent = launch.path("extensionAgent");
        if (!launch.path("version").isIntegralNumber() || launch.path("version").longValue() != 2
                || !agent.path("agentName").isTextual() || agent.path("agentName").textValue().isBlank()
                || !agent.path("pin").isObject() || !agent.path("toolNames").isArray()
                || !"managed-extension-contributions".equals(agent.path("contributionsRef").path("kind").textValue())) {
            return null;
        }
        var config = ManagedMcpSettings.find(jdbc, tenant, parent);
        for (int step = 0; step < 4096 && ManagedConfigInstall.isPackageConfig(config); step++) {
            if ("active".equals(config.path("phase").textValue()) && config.path("configRevision").equals(agent.get("configRevision"))
                    && config.path("bundleRef").equals(agent.get("bundleRef"))) {
                if (!"managed-extension-root".equals(config.path("rootSnapshotRef").path("kind").textValue())) {
                    return null;
                }
                var owner = records.readRecordResource(tenant, parent, config.required("rootSnapshotRef"));
                var runtime = owner.path("runtime");
                String id = runtime.path("bindingId").textValue();
                String generation = runtime.path("generation").textValue();
                if (!"developer-process-group".equals(owner.path("executionMode").textValue()) || generation == null
                        || !generation.matches("[1-9][0-9]{0,18}") || !Long.toString(context.getWorkspaceGeneration()).equals(runtime.path("workspaceGeneration").textValue())
                        || binding != null && (!binding.getBindingId().equals(id) || !Long.toString(binding.getGeneration()).equals(generation))) {
                    return null;
                }
                // A release clears the slot's active binding and a retention
                // prune removes the installer member; a CLOSING/DELETING child
                // must still tear down without re-proving the binding is the
                // slot's current active generation or that the installer member
                // still exists.
                var args = new ArrayList<Object>(List.of(id, generation, tenant, context.getWorkspaceId(),
                        context.getStorageId(), Long.toString(context.getWorkspaceGeneration()),
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST));
                if (!cleanup) {
                    args.add(parent);
                    args.add(owner.path("runtimeSessionId").textValue());
                }
                boolean current = !jdbc.queryForList("SELECT b.binding_id FROM ma_runtime_binding b"
                        + (cleanup ? "" : " JOIN ma_runtime_slot s ON s.request_id=b.request_id AND s.active_binding_id=b.binding_id AND s.last_generation=b.runtime_generation")
                        + " WHERE b.binding_id=? AND b.runtime_generation=? AND b.tenant_id=? AND b.workspace_id=? AND b.storage_id=?"
                        + " AND b.workspace_generation=? AND " + (cleanup ? SHARED_PACKAGE_BINDING : SHARED_PACKAGE_OWNER)
                        + (cleanup ? "" : " AND b.binding_state='READY' AND b.is_drain_requested=FALSE"), String.class,
                        args.toArray()).isEmpty();
                return current ? new PackageChildProof(parent, runId, receipt.turnId(), run, launch) : null;
            }
            if (config.path("previousRecordRef").isNull()) {
                break;
            }
            config = records.readRecordResource(tenant, parent, config.required("previousRecordRef"));
        }
        return null;
    }
}
