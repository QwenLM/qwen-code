package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcExternalWorkspaceOwnership;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.stream.IntStream;

@Repository
public class JdbcManagedWorkspaceRegistry
        implements ManagedWorkspaceRegistry {
    private final JdbcTemplate jdbc;
    private SshSettings ssh;
    private BooleanSupplier externalFilesActivation = () -> false;
    private BooleanSupplier externalShellActivation = () -> false;
    private BooleanSupplier externalExecutionActivation = () -> false;
    private BooleanSupplier externalPackageChildrenActivation = () -> false;
    private ExternalStorageRegistrationStore externalRegistrations;
    private ManagedAgentSettings properties;

    @Autowired(required = false)
    void configureExternalFiles(ManagedAgentSettings settings,
            ExternalStorageRegistrationStore registrations,
            ObjectProvider<HarnessConnector> harnesses,
            ObjectProvider<RuntimeWarmer> warmers) {
        this.properties = settings;
        this.externalRegistrations = registrations;
        this.externalExecutionActivation = () -> {
            var harness = harnesses.getIfAvailable();
            var warmer = warmers.getIfAvailable();
            String profile = WorkspaceToolProfiles.SHELL;
            return settings.isExternalWorkspaceExecutionConfigured() && harness != null && warmer != null
                    && harness.supportsLifecycle(profile) && harness.supportsSessionExtensions()
                    && warmer.supportsWorkspaceClose(profile);
        };
        this.externalPackageChildrenActivation = () -> {
            if (!settings.admitsExternalPackageChildAgents() || !externalExtensionsAvailable()) {
                return false;
            }
            var harness = harnesses.getIfAvailable();
            return harness != null && harness.supportsExternalPackageChildAgents();
        };
        this.externalFilesActivation = () -> {
            if (!settings.isExternalWorkspaceFilesConfigured()) {
                return false;
            }
            var harness = harnesses.getIfAvailable();
            var warmer = warmers.getIfAvailable();
            String profile = WorkspaceToolProfiles.EXTERNAL_FILES;
            return harness != null && warmer != null && harness.supportsLifecycle(profile)
                    && warmer.supportsWorkspaceClose(profile);
        };
        // Shell is negotiated on its own token and its own close support, so
        // an operator that qualified files never gains Shell by inheriting
        // that verdict: both profiles must be negotiated separately.
        this.externalShellActivation = () -> {
            if (!settings.isExternalWorkspaceShellConfigured()) {
                return false;
            }
            var harness = harnesses.getIfAvailable();
            var warmer = warmers.getIfAvailable();
            String profile = WorkspaceToolProfiles.EXTERNAL_SHELL;
            return harness != null && warmer != null && harness.supportsLifecycle(profile)
                    && warmer.supportsWorkspaceClose(profile);
        };
    }

    public boolean externalFilesAvailable() {
        return externalFilesActivation.getAsBoolean();
    }

    public boolean externalShellAvailable() {
        return externalShellActivation.getAsBoolean();
    }

    @Override
    @Transactional(readOnly = true)
    public String externalCreationProfile(String tenantId, String actorId, String workspaceId, boolean shellEnabled) {
        var binding = resolveForRead(tenantId, actorId, new WorkspaceSelection(workspaceId, ".")).binding();
        if (!isExternal(binding)) {
            return null;
        }
        if (shellEnabled && ExternalWorkspaceSessionPolicies.externalProfileAllowedOrRefuse(
                this, binding, WorkspaceToolProfiles.SHELL)) {
            return WorkspaceToolProfiles.SHELL;
        }
        return ExternalWorkspaceSessionPolicies.defaultProfile(this, binding);
    }

    public boolean externalExtensionsAvailable() {
        return externalExecutionActivation.getAsBoolean();
    }

    public boolean externalExtensionsAllowed(ContextBinding binding) {
        return externalExtensionsAvailable() && externalBindingCurrent(binding, WorkspaceToolProfiles.SHELL);
    }

    public boolean externalPackageChildrenAllowed(ContextBinding binding) {
        return externalPackageChildrenActivation.getAsBoolean() && isExternalPackageWorkspace(binding);
    }

    @Override
    public Map<ContextBinding, Boolean> externalPackageChildrenAllowed(
            Collection<ContextBinding> bindings) {
        if (bindings.isEmpty()) {
            return Map.of();
        }
        boolean active = externalPackageChildrenActivation.getAsBoolean()
                && properties != null && externalRegistrations != null;
        return ExternalWorkspaceEligibility.externalPackageChildrenAllowed(
                jdbc, externalRegistrations, properties, active, bindings);
    }

    public boolean isExternalPackageWorkspace(ContextBinding binding) {
        return externalBindingCurrent(binding, WorkspaceToolProfiles.SHELL, true);
    }

    public boolean isExternal(ContextBinding binding) {
        return JdbcExternalWorkspaceOwnership.externalStorage(jdbc, binding);
    }

    @Override
    public Map<String, Boolean> nonLocalFilePreviews(String tenantId, String actorId,
            Collection<String> storageIds) {
        Set<String> distinct = new HashSet<>();
        for (String storageId : storageIds) {
            if (storageId != null) {
                distinct.add(storageId);
            }
        }
        if (tenantId == null || distinct.isEmpty()) {
            return Map.of();
        }
        String placeholders = String.join(", ",
                Collections.nCopies(distinct.size(), "?"));
        List<Object> arguments = new ArrayList<>(distinct.size() + 1);
        arguments.add(tenantId);
        arguments.addAll(distinct);
        Map<String, Boolean> previews = new HashMap<>();
        jdbc.query("SELECT storage_id, storage_kind, registration_state, registration_json, fence_operation_id"
                        + " FROM ma_storage WHERE tenant_id = ? AND storage_kind NOT IN ('LOCAL', 'SSH_LOCAL')"
                        + " AND storage_id IN (" + placeholders + ")",
                row -> {
                    String id = row.getString("storage_id");
                    previews.put(id, properties != null && properties.getHarness().isWorkspaceFilesEnabled()
                            && "EXTERNAL".equals(row.getString("storage_kind"))
                            && "REGISTERED".equals(row.getString("registration_state")) && row.getObject("fence_operation_id") == null
                            && WorkspaceFilePreview.ownedBy(row.getString("registration_json"), id, actorId,
                                    properties.getRuntimeBroker().getExternalProviderId()));
                }, arguments.toArray());
        return previews;
    }

    public boolean externalFilesAllowed(ContextBinding binding) {
        return externalFilesAvailable() && externalBindingCurrent(binding, WorkspaceToolProfiles.EXTERNAL_FILES);
    }

    public boolean externalShellAllowed(ContextBinding binding) {
        return externalShellAvailable() && externalBindingCurrent(binding, WorkspaceToolProfiles.EXTERNAL_SHELL);
    }

    /**
     * A binding carries no tool profile. Workspace resolution accepts any
     * negotiated profile, and Session admission checks the chosen profile.
     */
    public boolean externalExecutionAllowed(ContextBinding binding) {
        return externalFilesAllowed(binding) || externalShellAllowed(binding)
                || externalExtensionsAllowed(binding);
    }

    public boolean externalWarmAllowed(ContextBinding binding) {
        if (properties != null && properties.isExternalWorkspaceExecutionConfigured()) {
            return externalExtensionsAllowed(binding);
        }
        return externalFilesAllowed(binding);
    }

    private boolean externalBindingCurrent(ContextBinding binding, String profile) {
        return externalBindingCurrent(binding, profile, false);
    }

    private boolean externalBindingCurrent(ContextBinding binding, String profile, boolean requireSharedExternal) {
        return ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, externalRegistrations, properties, binding, profile, requireSharedExternal);
    }

    @Autowired(required = false)
    void configureSsh(ManagedAgentSettings properties) {
        this.ssh = properties.getRuntimeBroker().getSsh();
    }

    public JdbcManagedWorkspaceRegistry(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public boolean createdSession(String tenantId, String actorId, String sessionId) {
        if (actorId == null || actorId.isEmpty()) {
            return false;
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            return false;
        }
        List<String> creators = jdbc.queryForList(
                "SELECT creator_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenantId, sessionId);
        return creators.size() == 1 && actorId.equals(creators.getFirst());
    }

    public boolean isSessionOwner(String tenantId, String actorId, String sessionId) {
        return isSessionOwner(tenantId, actorId, sessionId, false);
    }

    boolean isSessionOwner(String tenantId, String actorId, String sessionId, boolean lock) {
        if (actorId == null || actorId.isEmpty()) {
            return false;
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            return false;
        }
        List<String> owners = jdbc.queryForList(
                "SELECT COALESCE(owner_actor_key, creator_actor_key) FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?" + (lock ? JdbcLockClauses.share(jdbc) : ""),
                String.class, tenantId, sessionId);
        return owners.size() == 1 && actorId.equals(owners.getFirst());
    }

    /**
     * The actor's role on the Workspace; {@link WorkspaceAccess#NONE} for no
     * grant row or an actor id the registry key cannot encode.
     */
    public WorkspaceAccess accessOf(String tenantId, String actorId,
            String workspaceId) {
        if (actorId == null || actorId.isEmpty()) {
            return WorkspaceAccess.NONE;
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            return WorkspaceAccess.NONE;
        }
        Set<String> visited = new HashSet<>();
        while (true) {
            if (!visited.add(workspaceId)) {
                return WorkspaceAccess.NONE;
            }
            List<String> parents = jdbc.queryForList(
                    "SELECT parent_workspace_id FROM ma_workspace"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND workspace_kind = 'CHILD_GIT'",
                    String.class, tenantId, workspaceId);
            if (parents.isEmpty()) {
                break;
            }
            if (parents.size() != 1 || parents.getFirst() == null) {
                return WorkspaceAccess.NONE;
            }
            workspaceId = parents.getFirst();
        }
        List<String> roles = jdbc.queryForList(
                "SELECT role FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('READER', 'OPERATOR',"
                        + " 'OWNER')",
                String.class, tenantId, workspaceId,
                actorId);
        // An out-of-enum stored value (only reachable by an out-of-band
        // write past V53's CHECK) fails closed exactly like a revoked
        // grant, never into valueOf's IllegalArgumentException.
        if (roles.isEmpty() || !ExternalPrivateWorkspaceGuard.admitsWorkspace(jdbc, tenantId, actorId, workspaceId)) {
            return WorkspaceAccess.NONE;
        }
        return WorkspaceAccess.valueOf(roles.getFirst());
    }

    /** The read half of {@link #accessOf}: one grant read per decision. */
    public boolean canRead(String tenantId, String actorId,
            String workspaceId) {
        return accessOf(tenantId, actorId, workspaceId).canRead();
    }

    public List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit) {
        return listReadable(tenantId, actorId, afterId, limit, true);
    }

    public List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit, boolean includeRemoved) {
        ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        String after = afterId == null ? "" : afterId;
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenantId);
        arguments.add(actorId);
        arguments.add(after);
        String privateClause = ExternalPrivateWorkspaceGuard.notHiddenClause(
                jdbc, tenantId, actorId, arguments, "r.storage_id");
        arguments.add(limit);
        String removedClause = includeRemoved ? "" : " AND r.state <> 'REMOVED'";
        List<WorkspaceRow> rows = jdbc.query("SELECT r.workspace_id, r.display_name, r.state, r.workspace_kind, r.workspace_generation,"
                        + " r.storage_id, r.config_ref, r.policy_ref, s.storage_kind, a.role FROM ma_workspace r"
                        + " JOIN ma_workspace_access a ON a.tenant_id = r.tenant_id AND a.workspace_id = r.workspace_id"
                        + " LEFT JOIN ma_storage s ON s.tenant_id = r.tenant_id AND s.storage_id = r.storage_id"
                        + " WHERE r.tenant_id = ? AND a.actor_id = ? AND a.role IN ('READER', 'OPERATOR', 'OWNER')"
                        + " AND r.workspace_id > ?" + removedClause
                        + privateClause + " ORDER BY r.workspace_id LIMIT ?",
                (result, row) -> workspaceRow(result), arguments.toArray());
        return withDefaults(tenantId, summarize(tenantId, rows));
    }

    public WorkspaceSummary findReadable(String tenantId, String actorId,
            String workspaceId) {
        ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        List<WorkspaceRow> rows = jdbc.query(
                "SELECT r.workspace_id, r.display_name, r.state,"
                        + " r.workspace_kind, r.workspace_generation, r.storage_id,"
                        + " r.config_ref, r.policy_ref, s.storage_kind, a.role FROM ma_workspace r"
                        + " JOIN ma_workspace_access a ON"
                        + " a.tenant_id = r.tenant_id"
                        + " AND a.workspace_id = r.workspace_id"
                        + " LEFT JOIN ma_storage s ON s.tenant_id = r.tenant_id AND s.storage_id = r.storage_id"
                        + " WHERE r.tenant_id = ? AND r.workspace_id = ?"
                        + " AND a.actor_id = ? AND a.role IN ('READER',"
                        + " 'OPERATOR', 'OWNER')",
                (result, row) -> workspaceRow(result), tenantId, workspaceId, actorId);
        rows = ExternalPrivateWorkspaceGuard.filterAdmitted(
                jdbc, tenantId, actorId, rows, WorkspaceRow::storageId, WorkspaceRow::storageKind);
        return rows.isEmpty() ? null
                : withDefaults(tenantId, summarize(tenantId, List.of(rows.getFirst()))).getFirst();
    }

    /**
     * The batch twin of findReadable for a page of Workspace ids. It carries
     * the registry's current binding stamp as well, so a page answers the
     * creator-submit gate from this one read instead of a per-row
     * bindingCurrent.
     */
    public Map<String, ReadableGrant> findReadable(
            String tenantId, String actorId,
            Collection<String> workspaceIds) {
        if (workspaceIds.isEmpty()) {
            return Map.of();
        }
        ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        String plain = String.join(", ", Collections.nCopies(
                workspaceIds.size(), "?"));
        List<Object> arguments = new ArrayList<>(
                workspaceIds.size() + 2);
        arguments.add(tenantId);
        arguments.addAll(workspaceIds);
        arguments.add(actorId);
        List<WorkspaceRow> rows = jdbc.query(
                "SELECT r.workspace_id, r.workspace_generation,"
                        + " r.storage_id, r.state, r.config_ref, r.policy_ref,"
                        + " r.display_name, r.workspace_kind,"
                        + " s.storage_kind, a.role"
                        + " FROM ma_workspace r"
                        + " JOIN ma_workspace_access a ON"
                        + " a.tenant_id = r.tenant_id"
                        + " AND a.workspace_id = r.workspace_id"
                        + " LEFT JOIN ma_storage s ON s.tenant_id = r.tenant_id AND s.storage_id = r.storage_id"
                        + " WHERE r.tenant_id = ? AND r.workspace_id IN ("
                        + plain + ")"
                        + " AND a.actor_id = ? AND a.role IN ('READER',"
                        + " 'OPERATOR', 'OWNER')",
                (result, row) -> workspaceRow(result), arguments.toArray());
        rows = ExternalPrivateWorkspaceGuard.filterAdmitted(
                jdbc, tenantId, actorId, rows, WorkspaceRow::storageId, WorkspaceRow::storageKind);
        return readableGrants(tenantId, rows);
    }

    public WorkspaceSummary readableDefault(String tenantId,
            String actorId) {
        List<String> ids = jdbc.queryForList(
                "SELECT workspace_id FROM ma_workspace"
                        + " WHERE tenant_id = ? AND is_default = TRUE",
                String.class, tenantId);
        if (ids.isEmpty()) {
            return null;
        }
        WorkspaceSummary found = findReadable(tenantId, actorId,
                ids.getFirst());
        return found != null && found.canCreateSession() ? found : null;
    }

    private List<WorkspaceSummary> withDefaults(String tenantId, List<WorkspaceSummary> items) {
        List<String> keys = items.stream().map(WorkspaceSummary::workspaceId)
                .filter(id -> id.matches("workspace-[a-f0-9]{64}"))
                .map(id -> id.substring("workspace-".length())).toList();
        if (keys.isEmpty()) {
            return items;
        }
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenantId);
        arguments.addAll(keys);
        Map<String, String> defaults = new HashMap<>();
        jdbc.query("SELECT receipt_key, result_json FROM ma_request_receipt WHERE tenant_id = ?"
                        + " AND namespace = 'WORKSPACE_CREATE' AND state = 'COMPLETED' AND receipt_key IN ("
                        + String.join(",", Collections.nCopies(keys.size(), "?")) + ")",
                row -> {
                    var details = WorkspaceCreationRoots.details(row.getString("result_json"), row.getString("receipt_key"));
                    defaults.put(details.workspaceId(), details.cwdRelative() == null ? "." : details.cwdRelative());
                }, arguments.toArray());
        return items.stream().map(item -> new WorkspaceSummary(item.workspaceId(), item.displayName(),
                item.state(), item.canCreateSession(), defaults.getOrDefault(item.workspaceId(), "."),
                item.canSelectDirectory())).toList();
    }

    private List<WorkspaceSummary> summarize(String tenantId,
            List<WorkspaceRow> rows) {
        boolean[] external = externalEligibility(tenantId, rows);
        return IntStream.range(0, rows.size()).mapToObj(index -> {
            WorkspaceRow row = rows.get(index);
            return new WorkspaceSummary(row.workspaceId(),
                    row.displayName(), row.state(),
                    row.access().atLeast(WorkspaceAccess.OPERATOR)
                            && "ACTIVE".equals(row.state())
                            && (!ExternalWorkspaceEligibility.managedExternal(row.storageKind()) || external[index]), ".",
                    "OWNER".equals(row.role()) && "ACTIVE".equals(row.state())
                            && "ROOT".equals(row.workspaceKind())
                            && !"SSH_LOCAL".equals(row.storageKind())
                            && !"CSI".equals(row.storageKind())
                            && !ExternalWorkspaceEligibility.managedExternal(row.storageKind()));
        }).toList();
    }

    private Map<String, ReadableGrant> readableGrants(String tenantId,
            List<WorkspaceRow> rows) {
        boolean[] external = externalEligibility(tenantId, rows);
        Map<String, ReadableGrant> result = new HashMap<>(rows.size() * 2);
        for (int index = 0; index < rows.size(); index++) {
            WorkspaceRow row = rows.get(index);
            result.put(row.workspaceId(), new ReadableGrant(row.workspaceId(),
                    row.workspaceGeneration(), row.storageId(),
                    row.access().atLeast(WorkspaceAccess.OPERATOR)
                            && "ACTIVE".equals(row.state())
                            && (!ExternalWorkspaceEligibility.managedExternal(row.storageKind()) || external[index])));
        }
        return result;
    }

    /**
     * Resolve external eligibility after the Workspace page has been read. One
     * storage query and one readiness evaluation replace per-row JDBC reads
     * inside a ResultSet mapper.
     */
    private boolean[] externalEligibility(String tenantId, List<WorkspaceRow> rows) {
        return ExternalWorkspaceEligibility.externalEligibility(
                this, externalRegistrations, properties, tenantId, rows);
    }

    private static WorkspaceRow workspaceRow(ResultSet result) throws SQLException {
        return new WorkspaceRow(result.getString("workspace_id"),
                result.getString("display_name"), result.getString("state"),
                result.getString("workspace_kind"), result.getLong("workspace_generation"),
                result.getString("storage_id"), result.getString("config_ref"),
                result.getString("policy_ref"), result.getString("storage_kind"),
                WorkspaceAccess.valueOf(result.getString("role")),
                result.getString("role"));
    }

    /**
     * Whether the registry still holds the Workspace generation and storage a
     * Session was bound to; a re-registration changes them.
     */
    public boolean bindingCurrent(String tenantId, String workspaceId,
            long generation, String storageId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_workspace"
                + " WHERE tenant_id = ? AND workspace_id = ?"
                + " AND workspace_generation = ? AND storage_id = ?",
                Integer.class, tenantId, workspaceId, generation, storageId)
                .isEmpty();
    }

    /**
     * A readable Workspace with the generation and storage the registry holds
     * now, so a batch caller can tell whether a Session's recorded binding is
     * still the current one.
     */

    public ResolvedBinding resolveForCreation(String tenantId,
            String actorId, WorkspaceSelection selection) {
        return resolve(tenantId, actorId, selection, true, false, true);
    }

    ResolvedBinding resolveForRead(String tenantId, String actorId, WorkspaceSelection selection) {
        return resolve(tenantId, actorId, selection, false, false, true);
    }

    ResolvedBinding resolveForReader(String tenantId, String actorId, WorkspaceSelection selection) {
        return resolve(tenantId, actorId, selection, false, false, false);
    }

    void lockSelectionForCreation(String tenantId, WorkspaceSelection selection) {
        WorkspaceSelectionResolver.lockSelectionForCreation(jdbc, tenantId, selection);
    }

    private ResolvedBinding resolve(String tenantId, String actorId, WorkspaceSelection selection,
            boolean lock, boolean requireOwner, boolean requireCreate) {
        return WorkspaceSelectionResolver.resolve(jdbc, this, tenantId, actorId, selection, lock, requireOwner,
                requireCreate);
    }

    void requireSshNodeAccess(String tenantId, String actorId, String storageId) {
        WorkspaceSelectionResolver.requireSshNodeAccess(jdbc, ssh, tenantId, actorId, storageId);
    }

    ResolvedBinding resolveOwnedDirectory(String tenant, String actor, String workspace, String cwd) {
        return resolve(tenant, actor, new WorkspaceSelection(workspace, cwd), true, true, true);
    }

    ResolvedBinding resolveOwnedDirectoryForRead(String tenant, String actor, String workspace, String cwd) {
        return resolve(tenant, actor, new WorkspaceSelection(workspace, cwd), false, true, true);
    }

    static String descriptorRef(String configRef, String policyRef) {
        try {
            byte[] bytes = (configRef + "\u0000" + policyRef)
                    .getBytes(StandardCharsets.UTF_8);
            return "sha256:" + DigestUtils.sha256Hex(bytes);
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    record WorkspaceRow(String workspaceId, String displayName,
            String state, String workspaceKind, long workspaceGeneration,
            String storageId, String configRef, String policyRef,
            String storageKind, WorkspaceAccess access, String role) {
    }
}
