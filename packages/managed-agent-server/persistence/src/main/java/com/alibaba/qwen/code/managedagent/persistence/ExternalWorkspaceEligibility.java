package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore.RegistrationState;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry.WorkspaceRow;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.IntStream;

final class ExternalWorkspaceEligibility {
    private static final int WORKSPACE_LOOKUP_BATCH = 100;

    private ExternalWorkspaceEligibility() {
    }

    static Map<ContextBinding, Boolean> externalPackageChildrenAllowed(
            JdbcTemplate jdbc, ExternalStorageRegistrationStore externalRegistrations,
            ManagedAgentSettings properties, boolean active,
            Collection<ContextBinding> bindings) {
        Map<ContextBinding, Boolean> allowed = new HashMap<>(bindings.size() * 2);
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
                if (registrationCurrent(properties, binding, registrations.get(binding.getStorageId()),
                        WorkspaceToolProfiles.SHELL, true)) {
                    allowed.put(binding, true);
                }
            }
        }
        return allowed;
    }

    static boolean externalBindingCurrent(JdbcTemplate jdbc,
            ExternalStorageRegistrationStore externalRegistrations,
            ManagedAgentSettings properties, ContextBinding binding,
            String profile, boolean requireSharedExternal) {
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
        return registrationCurrent(properties, binding, registered, profile, requireSharedExternal);
    }

    static boolean[] externalEligibility(JdbcManagedWorkspaceRegistry registry,
            ExternalStorageRegistrationStore externalRegistrations,
            ManagedAgentSettings properties, String tenantId,
            List<WorkspaceRow> rows) {
        boolean[] result = new boolean[rows.size()];
        var external = IntStream.range(0, rows.size())
                .filter(index -> managedExternal(rows.get(index).storageKind()))
                .boxed().toList();
        if (external.isEmpty()) {
            return result;
        }
        boolean files = registry.externalFilesAvailable();
        boolean shell = registry.externalShellAvailable();
        boolean extensions = registry.externalExtensionsAvailable();
        if (!files && !shell && !extensions) {
            return result;
        }
        Map<String, RegistrationState> states = externalRegistrations.states(tenantId, external.stream()
                .map(index -> rows.get(index).storageId()).toList());
        for (int index : external) {
            WorkspaceRow row = rows.get(index);
            var state = states.get(row.storageId());
            result[index] = "ACTIVE".equals(row.state())
                    && "ROOT".equals(row.workspaceKind())
                    && WorkspaceExecutionProfile.CONTEXT_CONFIG_REF
                            .equals(JdbcManagedWorkspaceRegistry.descriptorRef(row.configRef(), row.policyRef()))
                    && state != null && state.current()
                    // managedExternal() already restricted rows to EXTERNAL/EPHEMERAL;
                    // extensions (like files) support both session and workspace isolation,
                    // while external foreground-Shell stays session-isolated EXTERNAL only.
                    && (files || extensions
                            || !"workspace".equals(state.isolationClass())
                                    && shell && "EXTERNAL".equals(row.storageKind())
                                    && state.allowsForegroundShell())
                    && row.workspaceId().equals(state.tenantWorkspaceId())
                    && properties.getRuntimeBroker().getExternalProviderId().equals(state.providerId());
        }
        return result;
    }

    static boolean managedExternal(String storageKind) {
        return "EXTERNAL".equals(storageKind) || "EPHEMERAL".equals(storageKind);
    }

    private static boolean registrationCurrent(ManagedAgentSettings properties,
            ContextBinding binding, RegisteredExternalStorage registered,
            String profile, boolean requireSharedExternal) {
        return registered != null && binding.getWorkspaceId().equals(registered.tenantWorkspaceId())
                && (!requireSharedExternal || !registered.ephemeral() && "workspace".equals(registered.isolationClass()))
                && (!WorkspaceToolProfiles.isExternalShell(profile)
                        || !registered.ephemeral() && registered.allowsForegroundShell())
                && properties.getRuntimeBroker().getExternalProviderId().equals(registered.providerId())
                && ("workspace".equals(registered.isolationClass())
                        ? WorkspaceToolProfiles.EXTERNAL_FILES.equals(profile)
                                || WorkspaceToolProfiles.isPublicShell(profile)
                        : ".".equals(binding.getCwdRelative()));
    }
}
