package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceState;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcExternalWorkspaceOwnership;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionSynchronizationManager;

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
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int WORKSPACE_LOOKUP_BATCH = 100;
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
        Map<ContextBinding, Boolean> allowed = new HashMap<>(bindings.size() * 2);
        boolean active = externalPackageChildrenActivation.getAsBoolean()
                && properties != null && externalRegistrations != null;
        Map<String, List<ContextBinding>> byTenant = new HashMap<>();
        for (ContextBinding binding : bindings) {
            if (binding == null) {
                continue;
            }
            allowed.put(binding, false);
            if (active && WorkspaceExecutionProfile.CONTEXT_CONFIG_REF
                    .equals(binding.getContextConfigRef())) {
                byTenant.computeIfAbsent(binding.getTenantId(), ignored -> new ArrayList<>())
                        .add(binding);
            }
        }
        if (byTenant.isEmpty()) {
            return allowed;
        }
        record WorkspaceScope(String workspaceId, long workspaceGeneration, String storageId) {
        }
        for (Map.Entry<String, List<ContextBinding>> tenantEntry : byTenant.entrySet()) {
            String tenantId = tenantEntry.getKey();
            List<ContextBinding> tenantBindings = tenantEntry.getValue();
            Map<WorkspaceScope, ContextBinding> scopes = new HashMap<>();
            for (ContextBinding binding : tenantBindings) {
                scopes.putIfAbsent(new WorkspaceScope(binding.getWorkspaceId(),
                        binding.getWorkspaceGeneration(), binding.getStorageId()), binding);
            }
            List<WorkspaceScope> pending = new ArrayList<>(scopes.keySet());
            Map<WorkspaceScope, Integer> rowCounts = new HashMap<>();
            Map<WorkspaceScope, Boolean> rowValid = new HashMap<>();
            for (int from = 0; from < pending.size(); from += WORKSPACE_LOOKUP_BATCH) {
                List<WorkspaceScope> batch = pending.subList(from,
                        Math.min(pending.size(), from + WORKSPACE_LOOKUP_BATCH));
                List<Object> arguments = new ArrayList<>(batch.size() * 3 + 1);
                arguments.add(tenantId);
                for (WorkspaceScope scope : batch) {
                    arguments.add(scope.workspaceId());
                    arguments.add(scope.workspaceGeneration());
                    arguments.add(scope.storageId());
                }
                jdbc.query("SELECT workspace_id, workspace_generation, storage_id, config_ref, policy_ref"
                                + " FROM ma_workspace WHERE tenant_id = ? AND workspace_kind = 'ROOT'"
                                + " AND state = 'ACTIVE' AND ("
                                + String.join(" OR ", Collections.nCopies(batch.size(),
                                        "(workspace_id = ? AND workspace_generation = ? AND storage_id = ?)"))
                                + ")",
                        row -> {
                            WorkspaceScope scope = new WorkspaceScope(row.getString("workspace_id"),
                                    row.getLong("workspace_generation"), row.getString("storage_id"));
                            rowCounts.merge(scope, 1, Integer::sum);
                            rowValid.merge(scope,
                                    WorkspaceExecutionProfile.CONFIG_REF.equals(row.getString("config_ref"))
                                            && WorkspaceExecutionProfile.POLICY_REF.equals(
                                                    row.getString("policy_ref")),
                                    Boolean::logicalAnd);
                        }, arguments.toArray());
            }
            Set<String> storageIds = new HashSet<>();
            for (WorkspaceScope scope : scopes.keySet()) {
                if (rowCounts.getOrDefault(scope, 0) == 1
                        && Boolean.TRUE.equals(rowValid.get(scope))) {
                    storageIds.add(scope.storageId());
                }
            }
            if (storageIds.isEmpty()) {
                continue;
            }
            Map<String, RegisteredExternalStorage> registrations =
                    externalRegistrations.findAll(tenantId, storageIds);
            for (ContextBinding binding : tenantBindings) {
                WorkspaceScope scope = new WorkspaceScope(binding.getWorkspaceId(),
                        binding.getWorkspaceGeneration(), binding.getStorageId());
                if (rowCounts.getOrDefault(scope, 0) != 1
                        || !Boolean.TRUE.equals(rowValid.get(scope))) {
                    continue;
                }
                if (registrationCurrent(binding, registrations.get(binding.getStorageId()),
                        WorkspaceToolProfiles.SHELL, true)) {
                    allowed.put(binding, true);
                }
            }
        }
        return allowed;
    }

    public boolean isExternalPackageWorkspace(ContextBinding binding) {
        return externalBindingCurrent(binding, WorkspaceToolProfiles.SHELL, true);
    }

    public boolean isExternal(ContextBinding binding) {
        return JdbcExternalWorkspaceOwnership.externalStorage(jdbc, binding);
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
        if (binding == null || properties == null || externalRegistrations == null
                || !WorkspaceExecutionProfile.CONTEXT_CONFIG_REF.equals(binding.getContextConfigRef())) {
            return false;
        }
        var rows = jdbc.query("SELECT config_ref, policy_ref FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?"
                + " AND workspace_generation = ? AND storage_id = ? AND workspace_kind = 'ROOT' AND state = 'ACTIVE'",
                (row, index) -> WorkspaceExecutionProfile.CONFIG_REF.equals(row.getString("config_ref"))
                        && WorkspaceExecutionProfile.POLICY_REF.equals(row.getString("policy_ref")),
                binding.getTenantId(), binding.getWorkspaceId(), binding.getWorkspaceGeneration(), binding.getStorageId());
        if (rows.size() != 1 || !rows.getFirst()) {
            return false;
        }
        var registered = externalRegistrations.find(binding.getTenantId(), binding.getStorageId()).orElse(null);
        return registrationCurrent(binding, registered, profile, requireSharedExternal);
    }

    private boolean registrationCurrent(ContextBinding binding, RegisteredExternalStorage registered,
            String profile, boolean requireSharedExternal) {
        return registered != null && binding.getWorkspaceId().equals(registered.tenantWorkspaceId())
                && (!requireSharedExternal || !registered.ephemeral() && "workspace".equals(registered.isolationClass()))
                && (!WorkspaceToolProfiles.isExternalShell(profile) || !registered.ephemeral())
                && properties.getRuntimeBroker().getExternalProviderId().equals(registered.providerId())
                && ("workspace".equals(registered.isolationClass())
                        ? WorkspaceToolProfiles.EXTERNAL_FILES.equals(profile)
                                || WorkspaceToolProfiles.isPublicShell(profile)
                        : ".".equals(binding.getCwdRelative()));
    }

    @Autowired(required = false)
    public void configureSsh(ManagedAgentSettings properties) {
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
                        + " WHERE tenant_id = ? AND session_id = ?",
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
        return roles.isEmpty() ? WorkspaceAccess.NONE
                : WorkspaceAccess.valueOf(roles.getFirst());
    }

    /** The read half of {@link #accessOf}: one grant read per decision. */
    public boolean canRead(String tenantId, String actorId,
            String workspaceId) {
        return accessOf(tenantId, actorId, workspaceId).canRead();
    }

    public List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit) {
        ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        String after = afterId == null ? "" : afterId;
        List<WorkspaceRow> rows = jdbc.query("SELECT r.workspace_id, r.display_name, r.state, r.workspace_kind, r.workspace_generation,"
                        + " r.storage_id, r.config_ref, r.policy_ref, s.storage_kind, a.role FROM ma_workspace r"
                        + " JOIN ma_workspace_access a ON a.tenant_id = r.tenant_id AND a.workspace_id = r.workspace_id"
                        + " LEFT JOIN ma_storage s ON s.tenant_id = r.tenant_id AND s.storage_id = r.storage_id"
                        + " WHERE r.tenant_id = ? AND a.actor_id = ? AND a.role IN ('READER', 'OPERATOR', 'OWNER')"
                        + " AND r.workspace_id > ? ORDER BY r.workspace_id LIMIT ?",
                (result, row) -> workspaceRow(result), tenantId, actorId, after, limit);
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
        return rows.isEmpty() ? null : findOneReadable(tenantId, rows.getFirst());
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
                            && (!managedExternal(row.storageKind()) || external[index]), ".",
                    "OWNER".equals(row.role()) && "ACTIVE".equals(row.state())
                            && "ROOT".equals(row.workspaceKind())
                            && !"SSH_LOCAL".equals(row.storageKind())
                            && !"CSI".equals(row.storageKind())
                            && !managedExternal(row.storageKind()));
        }).toList();
    }

    private WorkspaceSummary findOneReadable(String tenantId, WorkspaceRow row) {
        boolean external = externalEligibility(tenantId, List.of(row))[0];
        WorkspaceSummary summary = new WorkspaceSummary(row.workspaceId(),
                row.displayName(), row.state(),
                row.access().atLeast(WorkspaceAccess.OPERATOR)
                        && "ACTIVE".equals(row.state())
                        && (!managedExternal(row.storageKind()) || external), ".",
                "OWNER".equals(row.role()) && "ACTIVE".equals(row.state())
                        && "ROOT".equals(row.workspaceKind())
                        && !"SSH_LOCAL".equals(row.storageKind())
                        && !"CSI".equals(row.storageKind())
                        && !managedExternal(row.storageKind()));
        return withDefaults(tenantId, List.of(summary)).getFirst();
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
                            && (!managedExternal(row.storageKind()) || external[index])));
        }
        return result;
    }

    /**
     * Resolve external eligibility after the Workspace page has been read. One
     * storage query and one readiness evaluation replace per-row JDBC reads
     * inside a ResultSet mapper.
     */
    private boolean[] externalEligibility(String tenantId, List<WorkspaceRow> rows) {
        boolean[] result = new boolean[rows.size()];
        var external = IntStream.range(0, rows.size())
                .filter(index -> managedExternal(rows.get(index).storageKind()))
                .boxed().toList();
        if (external.isEmpty()) {
            return result;
        }
        boolean files = externalFilesAvailable();
        boolean shell = externalShellAvailable();
        boolean extensions = externalExtensionsAvailable();
        if (!files && !shell && !extensions) {
            return result;
        }
        Map<String, ExternalStorageRegistrationStore.RegistrationState> states =
                externalRegistrations.states(tenantId, external.stream()
                        .map(index -> rows.get(index).storageId()).toList());
        for (int index : external) {
            WorkspaceRow row = rows.get(index);
            var state = states.get(row.storageId());
            result[index] = "ACTIVE".equals(row.state())
                    && "ROOT".equals(row.workspaceKind())
                    && WorkspaceExecutionProfile.CONTEXT_CONFIG_REF
                            .equals(descriptorRef(row.configRef(), row.policyRef()))
                    && state != null && state.current()
                    // managedExternal() already restricted rows to EXTERNAL/EPHEMERAL;
                    // extensions (like files) support both session and workspace isolation,
                    // while external foreground-Shell stays session-isolated EXTERNAL only.
                    && (files || extensions
                            || !"workspace".equals(state.isolationClass())
                                    && shell && "EXTERNAL".equals(row.storageKind()))
                    && row.workspaceId().equals(state.tenantWorkspaceId())
                    && properties.getRuntimeBroker().getExternalProviderId().equals(state.providerId());
        }
        return result;
    }

    private static boolean managedExternal(String storageKind) {
        return "EXTERNAL".equals(storageKind) || "EPHEMERAL".equals(storageKind);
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
        return resolve(tenantId, actorId, selection, true, false);
    }

    ResolvedBinding resolveForRead(String tenantId, String actorId, WorkspaceSelection selection) {
        return resolve(tenantId, actorId, selection, false, false);
    }

    void lockSelectionForCreation(String tenantId, WorkspaceSelection selection) {
        jdbc.queryForList("SELECT workspace_id FROM ma_workspace WHERE "
                + selectionPredicate(selection) + JdbcLockClauses.share(jdbc),
                selectionArguments(tenantId, selection));
    }

    // Default switches lock the tenant/workspace key before the row. Keep the
    // same lookup order: default_tenant would lock its secondary index first
    // and deadlock with a switch that already holds the row.
    private static String selectionPredicate(WorkspaceSelection selection) {
        return selection == null ? "tenant_id = ? AND is_default = TRUE" : "tenant_id = ? AND workspace_id = ?";
    }

    private static Object[] selectionArguments(String tenantId, WorkspaceSelection selection) {
        return selection == null ? new Object[] {tenantId} : new Object[] {tenantId, selection.workspaceId()};
    }

    private ResolvedBinding resolve(String tenantId, String actorId, WorkspaceSelection selection,
            boolean lock, boolean requireOwner) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException(
                    "Workspace resolution requires a transaction");
        }
        if (actorId == null || actorId.isEmpty()) {
            throw new ManagedAgentException(401,
                    "actor_required", "A trusted actor is required.");
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(403,
                    "actor_scope_mismatch", "Authenticated actor scope is invalid.");
        }
        String shareLock = JdbcLockClauses.clause(jdbc, lock ? LockMode.SHARE : LockMode.NONE);
        List<RegistryRow> records = jdbc.query(
                "SELECT workspace_id, workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state, workspace_kind FROM"
                        + " ma_workspace WHERE "
                        + selectionPredicate(selection)
                        + shareLock,
                (result, row) -> new RegistryRow(workspaceRow(tenantId, result.getString("workspace_id"), result),
                        result.getString("workspace_kind")),
                selectionArguments(tenantId, selection));
        if (records.isEmpty()) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(404,
                    "workspace_not_found", "Workspace not found.");
        }
        WorkspaceRecord record = records.getFirst().workspace();
        String workspaceId = record.getWorkspaceId();
        List<AccessRow> access = jdbc.query(
                "SELECT role FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('READER', 'OPERATOR',"
                        + " 'OWNER')" + shareLock,
                (result, row) -> new AccessRow(WorkspaceAccess.valueOf(
                        result.getString("role"))), tenantId,
                workspaceId, actorId);
        if (access.isEmpty() || !access.getFirst().value().canRead()) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(404,
                    "workspace_not_found", "Workspace not found.");
        }
        if (!access.getFirst().value().canCreate()) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(403,
                    "workspace_forbidden", "Workspace cannot be used.");
        }
        requireSshNodeAccess(tenantId, actorId, record.getStorageId());
        if (record.getState() != WorkspaceState.ACTIVE) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(409,
                    "workspace_unavailable", "Workspace is unavailable.");
        }
        ContextBinding binding = new ContextBinding(tenantId, workspaceId,
                record.getWorkspaceGeneration(), record.getStorageId(),
                selection == null ? "." : selection.cwdRelative(),
                descriptorRef(record.getConfigRef(), record.getPolicyRef()), 1);
        if (requireOwner && (access.getFirst().value() != WorkspaceAccess.OWNER
                || !"ROOT".equals(records.getFirst().kind()))) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        if (isExternal(binding) && !ExternalWorkspaceSessionPolicies.externalExecutionAllowedOrRefuse(this, binding)) {
            throw new ManagedAgentException(HttpStatus.CONFLICT.value(), "workspace_unavailable", "External Workspace execution is unavailable.");
        }
        return new ResolvedBinding(binding, record.getConfigRef(),
                record.getPolicyRef());
    }

    @Override
    public String workspaceNodeId(String tenantId, String workspaceId) {
        var rows = jdbc.queryForList(
                "SELECT st.storage_kind, st.registration_json FROM ma_workspace w"
                        + " JOIN ma_storage st ON st.tenant_id = w.tenant_id AND st.storage_id = w.storage_id"
                        + " WHERE w.tenant_id = ? AND w.workspace_id = ?",
                tenantId, workspaceId);
        if (rows.isEmpty()) {
            return null;
        }
        var row = rows.getFirst();
        String storageKind = String.valueOf(row.get("storage_kind"));
        if ("LOCAL".equals(storageKind)) {
            return "local";
        }
        if (!"SSH_LOCAL".equals(storageKind)) {
            return null;
        }
        try {
            String nodeId = JSON.readTree(String.valueOf(row.get("registration_json")))
                    .path("nodeId").asText("");
            return nodeId.isBlank() ? null : nodeId;
        } catch (JsonProcessingException error) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "Workspace registration is invalid.");
        }
    }

    void requireSshNodeAccess(String tenantId, String actorId, String storageId) {
        var remote = jdbc.queryForList("SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'SSH_LOCAL'",
                String.class, tenantId, storageId);
        if (!remote.isEmpty()) {
            boolean allowed = false;
            if (ssh != null && ssh.isEnabled()) {
                try {
                    String nodeId = JSON.readTree(remote.getFirst()).path("nodeId").asText();
                    allowed = ssh.getNodes().stream().anyMatch(node -> node.nodeId().equals(nodeId) && node.admits(tenantId, actorId));
                    if (!allowed && ssh.isDynamicNodesEnabled()) {
                        allowed = dynamicNodeAdmits(tenantId, actorId, nodeId);
                    }
                } catch (JsonProcessingException error) {
                    throw new ManagedAgentException(409, "workspace_unavailable", "Workspace registration is invalid.");
                }
            }
            if (!allowed) {
                throw new ManagedAgentException(403, "runtime_node_forbidden", "SSH runtime node is disabled or unauthorized.");
            }
        }
    }

    private boolean dynamicNodeAdmits(String tenantId, String actorId, String nodeId) throws JsonProcessingException {
        var rows = jdbc.queryForList(
                "SELECT status, access_policy_json FROM ma_runtime_node WHERE tenant_id = ? AND node_id = ?",
                tenantId, nodeId);
        if (rows.size() != 1 || "DISABLED".equals(rows.getFirst().get("status"))) {
            return false;
        }
        var actors = JSON.readTree(String.valueOf(rows.getFirst().get("access_policy_json")));
        if (!actors.isArray()) {
            return false;
        }
        if (actors.isEmpty()) {
            return true;
        }
        for (var entry : actors) {
            if (actorId.equals(entry.asText())) {
                return true;
            }
        }
        return false;
    }

    ResolvedBinding resolveOwnedDirectory(String tenant, String actor, String workspace, String cwd) {
        return resolve(tenant, actor, new WorkspaceSelection(workspace, cwd), true, true);
    }

    ResolvedBinding resolveOwnedDirectoryForRead(String tenant, String actor, String workspace, String cwd) {
        return resolve(tenant, actor, new WorkspaceSelection(workspace, cwd), false, true);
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

    private static WorkspaceRecord workspaceRow(String tenantId,
            String workspaceId, ResultSet result) throws SQLException {
        try {
            return new WorkspaceRecord(tenantId, workspaceId,
                    result.getLong("workspace_generation"),
                    result.getString("storage_id"),
                    result.getString("display_name"),
                    WorkspaceState.valueOf(result.getString("state")),
                    result.getString("policy_ref"),
                    result.getString("config_ref"));
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("Invalid Workspace Registry row for "
                    + workspaceId + " of tenant " + tenantId, error);
        }
    }

    private static ManagedAgentException workspaceRequired() {
        return new ManagedAgentException(400,
                "workspace_required", "Select a Workspace.");
    }

    private record AccessRow(WorkspaceAccess value) {
    }

    private record WorkspaceRow(String workspaceId, String displayName,
            String state, String workspaceKind, long workspaceGeneration,
            String storageId, String configRef, String policyRef,
            String storageKind, WorkspaceAccess access, String role) {
    }

    private record RegistryRow(WorkspaceRecord workspace, String kind) {
    }
}
