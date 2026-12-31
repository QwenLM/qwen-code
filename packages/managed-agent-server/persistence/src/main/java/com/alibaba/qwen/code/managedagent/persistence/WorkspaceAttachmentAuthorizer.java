package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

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
    private static final String SHARED_PACKAGE_BINDING_QUERY =
            "SELECT b.binding_id FROM ma_runtime_binding b"
                    + " WHERE b.binding_id=? AND b.runtime_generation=? AND b.tenant_id=?"
                    + " AND b.workspace_id=? AND b.storage_id=? AND b.workspace_generation=?"
                    + " AND " + SHARED_PACKAGE_BINDING;
    private static final String SHARED_PACKAGE_OWNER_QUERY =
            "SELECT b.binding_id FROM ma_runtime_binding b"
                    + " JOIN ma_runtime_slot s ON s.request_id=b.request_id"
                    + " AND s.active_binding_id=b.binding_id AND s.last_generation=b.runtime_generation"
                    + " WHERE b.binding_id=? AND b.runtime_generation=? AND b.tenant_id=?"
                    + " AND b.workspace_id=? AND b.storage_id=? AND b.workspace_generation=?"
                    + " AND " + SHARED_PACKAGE_OWNER
                    + " AND b.binding_state='READY' AND b.is_drain_requested=FALSE";
    private static final Pattern MCP_SERVER_NAME = Pattern.compile("[A-Za-z0-9_.-]{1,128}");
    private static final Set<String> PROOF_FIELDS = Set.of(
            "version", "bindingId", "runtimeGeneration", "workspaceGeneration",
            "installerRuntimeSessionId", "pin", "mcpServers");
    private static final ObjectMapper PROOF_JSON = JsonMapper.builder(JsonFactory.builder()
                    .streamReadConstraints(StreamReadConstraints.builder()
                            .maxNestingDepth(ManagedSessionStoreModels.MAX_JSON_DEPTH).build()).build())
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();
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
        boolean cleanup = authority != null || legacyClose;
        boolean joinExternalActor = external && !cancellation && !committedStop;
        String executionActor = cancellation || committedStop || external ? null
                : inheritedExecutionActor(jdbc, binding, session.sessionId());
        List<GrantRow> grants = jdbc.query("SELECT s.tenant_id, s.session_id,"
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
                + " a.role"
                + (joinExternalActor
                        ? ", s.parent_session_id, s.root_session_id, s.child_depth,"
                                + " s.parent_child_run_id, s.public_child_agents_version,"
                                + " s.tool_profile, s.external_package_child_proof_json"
                        : ""))
                + " FROM ma_session s"
                + (cancellation
                        ? " JOIN ma_turn t ON t.tenant_id = s.tenant_id"
                                + " AND t.session_id = s.session_id AND t.status = 'CANCELLING'"
                                + " AND (t.is_submission_attempted = TRUE OR t.harness_event_epoch IS NOT NULL)"
                        : committedStop ? ""
                        : " JOIN ma_workspace r ON r.tenant_id = s.tenant_id"
                + " AND r.workspace_id = s.workspace_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = r.tenant_id"
                + " AND a.workspace_id = r.workspace_id"
                + (joinExternalActor
                        ? " AND a.actor_id = COALESCE(s.owner_actor_key, s.creator_actor_key)"
                        : " AND a.actor_id = ?")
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
                        return new GrantRow(0, null);
                    }
                    ExternalSessionRow externalRow = null;
                    if (joinExternalActor) {
                        String parentSessionId = row.getString("parent_session_id");
                        if (parentSessionId != null) {
                            externalRow = new ExternalSessionRow(
                                    parentSessionId, row.getString("root_session_id"),
                                    row.getObject("child_depth") == null ? null : row.getInt("child_depth"),
                                    row.getString("parent_child_run_id"),
                                    row.getInt("public_child_agents_version"),
                                    row.getString("tool_profile"),
                                    row.getString("session_agent"),
                                    row.getString("session_definition_digest"),
                                    row.getString("external_package_child_proof_json"));
                            if (!externalRow.validPackageChild()) {
                                return new GrantRow(0, null);
                            }
                        }
                    }
                    // Grants and registry state are operator-mutable: a
                    // refusal stemming only from them is not the structural
                    // verdict the terminal exit promises.
                    int verdict = cancellation || committedStop
                            || ("ACTIVE".equals(row.getString("state"))
                                    && WorkspaceAccess.valueOf(row.getString("role"))
                                            .atLeast(WorkspaceAccess.OPERATOR))
                            ? 2 : 1;
                    return new GrantRow(verdict, externalRow);
                },
                cancellation || committedStop || joinExternalActor
                        ? new Object[] {session.tenantId(), session.sessionId()}
                        : new Object[] {executionActor, session.tenantId(), session.sessionId()});
        if (grants.size() != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        GrantRow grant = grants.getFirst();
        if (grant.verdict() == 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (grant.externalRow() != null
                && verifyPackageChildProof(jdbc, binding, grant.externalRow().parentSessionId(),
                        grant.externalRow().proofJson(), null, cleanup) == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (grant.verdict() == 1) {
            throw actionResponse ? WorkspaceExecutionStore.unavailablePendingGrant() : WorkspaceExecutionStore.unavailable();
        }
        if (grant.verdict() != 2) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (joinExternalActor) {
            List<String> owners = jdbc.queryForList(
                    "SELECT COALESCE(owner_actor_key, creator_actor_key) FROM ma_session"
                            + " WHERE tenant_id = ? AND session_id = ?",
                    String.class, session.tenantId(), session.sessionId());
            if (owners.size() != 1
                    || !ExternalPrivateWorkspaceGuard.admitsStorage(
                            jdbc, session.tenantId(), owners.getFirst(), binding.getStorageId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
        }
    }

    void authorizeExternalWorkspace(String tenantId, String workspaceId,
            long workspaceGeneration, String actorId) {
        if (!ExternalPrivateWorkspaceGuard.admitsStorage(jdbc, tenantId, actorId, workspaceId)) {
            throw unavailable();
        }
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

    private record GrantRow(int verdict, ExternalSessionRow externalRow) {
    }

    private record ExternalSessionRow(String parentSessionId, String rootSessionId, Integer childDepth,
            String parentChildRunId, int publicChildAgentsVersion, String toolProfile, String agentId,
            String agentDefinitionDigest, String proofJson) {
        boolean validPackageChild() {
            return parentSessionId != null
                    && parentSessionId.equals(rootSessionId)
                    && Integer.valueOf(1).equals(childDepth)
                    && parentChildRunId != null
                    && publicChildAgentsVersion == 1
                    && WorkspaceToolProfiles.SHELL.equals(toolProfile)
                    && agentId != null && !"qwen-code".equals(agentId)
                    && agentDefinitionDigest != null;
        }
    }

    public static boolean packageChildOwner(JdbcTemplate jdbc, ContextBinding context, String sessionId,
            RuntimeBindingRecord binding, boolean cleanup) {
        return packageChildProof(jdbc, context, sessionId, binding, cleanup) != null;
    }

    public static boolean verifyPackageChildOwner(Connection connection, ContextBinding context,
            String parentSessionId, String proofJson, RuntimeBindingRecord binding, boolean cleanup)
            throws SQLException {
        PackageChildProof proof = PackageChildProof.parse(proofJson);
        return proof != null && parentSessionId != null && proof.matches(context, binding)
                && runtimeBindingLive(connection, context, parentSessionId, proof, cleanup);
    }

    record PackageChildProof(String bindingId, long runtimeGeneration, long workspaceGeneration,
            String installerRuntimeSessionId, JsonNode pin, List<String> mcpServers) {
        PackageChildProof {
            mcpServers = mcpServers == null ? List.of() : List.copyOf(mcpServers);
        }

        String toJson() {
            Map<String, Object> wire = new LinkedHashMap<>();
            wire.put("version", 1);
            wire.put("bindingId", bindingId);
            wire.put("runtimeGeneration", runtimeGeneration);
            wire.put("workspaceGeneration", workspaceGeneration);
            wire.put("installerRuntimeSessionId", installerRuntimeSessionId);
            wire.put("pin", pin);
            wire.put("mcpServers", mcpServers);
            try {
                return PROOF_JSON.writeValueAsString(wire);
            } catch (JsonProcessingException error) {
                throw new IllegalStateException("Cannot encode external package child proof", error);
            }
        }

        static PackageChildProof parse(String raw) {
            if (raw == null || raw.isBlank()) {
                return null;
            }
            try {
                JsonNode node = PROOF_JSON.readTree(raw);
                if (node == null || !node.isObject() || !PROOF_FIELDS.equals(fieldNames(node))) {
                    return null;
                }
                JsonNode version = node.get("version");
                if (!version.isIntegralNumber() || !version.canConvertToLong() || version.longValue() != 1L) {
                    return null;
                }
                String bindingId = nonBlankText(node.get("bindingId"));
                Long runtimeGeneration = positiveLong(node.get("runtimeGeneration"));
                Long workspaceGeneration = positiveLong(node.get("workspaceGeneration"));
                String installerSessionId = nonBlankText(node.get("installerRuntimeSessionId"));
                JsonNode pin = node.get("pin");
                JsonNode serversNode = node.get("mcpServers");
                if (bindingId == null || runtimeGeneration == null || workspaceGeneration == null
                        || installerSessionId == null || pin == null || !pin.isObject()
                        || serversNode == null || !serversNode.isArray() || serversNode.size() > 256) {
                    return null;
                }
                ManagedConfigInstall.pins(PROOF_JSON.createArrayNode().add(pin));
                List<String> servers = new ArrayList<>(serversNode.size());
                Set<String> seen = new HashSet<>();
                for (JsonNode entry : serversNode) {
                    String server = nonBlankText(entry);
                    if (server == null || !MCP_SERVER_NAME.matcher(server).matches()
                            || server.contains("__") || !seen.add(server)) {
                        return null;
                    }
                    servers.add(server);
                }
                return new PackageChildProof(bindingId, runtimeGeneration, workspaceGeneration,
                        installerSessionId, pin, List.copyOf(servers));
            } catch (JsonProcessingException | ManagedExtensionRecords.InvalidRecordException error) {
                return null;
            }
        }

        boolean matches(ContextBinding context, RuntimeBindingRecord binding) {
            return workspaceGeneration == context.getWorkspaceGeneration()
                    && (binding == null
                            || bindingId.equals(binding.getBindingId())
                                    && runtimeGeneration == binding.getGeneration());
        }
    }

    static PackageChildProof packageChildProof(JdbcTemplate jdbc, ContextBinding context, String sessionId,
            RuntimeBindingRecord binding, boolean cleanup) {
        if (context == null) {
            return null;
        }
        var rows = jdbc.query("SELECT parent_session_id, external_package_child_proof_json FROM ma_session"
                        + " WHERE tenant_id=? AND session_id=?"
                        + " AND parent_session_id IS NOT NULL AND root_session_id=parent_session_id"
                        + " AND child_depth=1 AND parent_child_run_id IS NOT NULL"
                        + " AND public_child_agents_version=1 AND tool_profile=?"
                        + " AND agent_id<>'qwen-code' AND agent_definition_digest IS NOT NULL"
                        + " AND workspace_id=? AND workspace_generation=? AND workspace_storage_id=?"
                        + " AND cwd_relative=? AND context_config_ref=? AND context_revision=?"
                        + " AND workspace_config_ref=? AND workspace_policy_ref=?",
                (row, index) -> new String[] {row.getString(1), row.getString(2)},
                context.getTenantId(), sessionId, WorkspaceToolProfiles.SHELL,
                context.getWorkspaceId(), context.getWorkspaceGeneration(), context.getStorageId(),
                context.getCwdRelative(), context.getContextConfigRef(), context.getContextRevision(),
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        if (rows.size() != 1) {
            return null;
        }
        return verifyPackageChildProof(jdbc, context, rows.getFirst()[0], rows.getFirst()[1], binding, cleanup);
    }

    private static PackageChildProof verifyPackageChildProof(JdbcTemplate jdbc, ContextBinding context,
            String parentSessionId, String proofJson, RuntimeBindingRecord binding, boolean cleanup) {
        PackageChildProof proof = PackageChildProof.parse(proofJson);
        if (proof == null || parentSessionId == null || !proof.matches(context, binding)) {
            return null;
        }
        Boolean live = jdbc.execute((ConnectionCallback<Boolean>) connection ->
                runtimeBindingLive(connection, context, parentSessionId, proof, cleanup));
        return Boolean.TRUE.equals(live) ? proof : null;
    }

    private static boolean runtimeBindingLive(Connection connection, ContextBinding context,
            String parentSessionId, PackageChildProof proof, boolean cleanup) throws SQLException {
        // A release clears the slot's active binding and a retention prune removes
        // the installer member; a CLOSING/DELETING child must still tear down
        // without re-proving the binding is active or the installer member exists.
        try (var statement = connection.prepareStatement(
                cleanup ? SHARED_PACKAGE_BINDING_QUERY : SHARED_PACKAGE_OWNER_QUERY)) {
            statement.setString(1, proof.bindingId());
            statement.setLong(2, proof.runtimeGeneration());
            statement.setString(3, context.getTenantId());
            statement.setString(4, context.getWorkspaceId());
            statement.setString(5, context.getStorageId());
            JdbcRepositorySupport.setIdentity(statement, 6, Long.toString(context.getWorkspaceGeneration()));
            JdbcRepositorySupport.setIdentity(statement, 7,
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
            if (!cleanup) {
                statement.setString(8, parentSessionId);
                statement.setString(9, proof.installerRuntimeSessionId());
            }
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }

    private static Set<String> fieldNames(JsonNode node) {
        Set<String> names = new HashSet<>();
        node.fieldNames().forEachRemaining(names::add);
        return names;
    }

    private static String nonBlankText(JsonNode node) {
        if (node == null || !node.isTextual()) {
            return null;
        }
        String text = node.textValue();
        return text == null || text.isBlank() ? null : text;
    }

    private static Long positiveLong(JsonNode node) {
        if (node == null || !node.isIntegralNumber() || !node.canConvertToLong()) {
            return null;
        }
        long value = node.longValue();
        return value > 0 ? value : null;
    }
}
