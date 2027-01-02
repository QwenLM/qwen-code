package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;

import java.util.Map;
import java.util.Objects;

record WorkspaceFilePreview(WorkspaceFileStore.Scope scope, RegisteredExternalStorage registration) {
    static boolean ownedBy(String json, String id, String actor, String provider) {
        try {
            var registration = ExternalStorageRegistry.decodeRegistration(json);
            return !registration.ephemeral() && actor != null && actor.equals(registration.privateOwnerActorId())
                    && id.equals(registration.tenantWorkspaceId()) && registration.providerId().equals(provider);
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    static WorkspaceFilePreview resolve(WorkspaceFileStore store, String tenant, String actor,
            WorkspaceFileStore.Locator locator) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return Objects.requireNonNull(store.readTransaction.execute(status -> inspect(store, tenant, actor, locator, false)));
    }

    static WorkspaceFilePreview inspect(WorkspaceFileStore store, String tenant, String actor,
            WorkspaceFileStore.Locator locator, boolean lock) {
        var scope = store.resolveScope(tenant, actor, locator, lock, false);
        if (!"EXTERNAL".equals(scope.kind())) {
            return new WorkspaceFilePreview(scope, null);
        }
        var binding = scope.binding();
        if (locator.sessionId() == null || store.externalFiles == null || store.externalStorage == null
                || !".".equals(binding.getCwdRelative()) && !relative(binding.getCwdRelative())) {
            throw unsupported();
        }
        var profiles = store.jdbc.queryForList("SELECT s.tool_profile FROM ma_session s"
                + " JOIN ma_storage r ON r.tenant_id = s.tenant_id AND r.storage_id = s.workspace_storage_id"
                + " JOIN ma_storage_owner o ON o.physical_id = r.physical_id AND o.tenant_id = r.tenant_id AND o.storage_id = r.storage_id"
                + " WHERE s.tenant_id = ? AND s.session_id = ? AND s.status = 'ACTIVE' AND s.deleted_at IS NULL"
                + " AND o.storage_kind = 'EXTERNAL' AND o.mount_revision = r.registration_revision"
                + " AND o.mount_state = 'UNVERIFIED' AND o.maintenance_id IS NULL AND o.maintenance_generation IS NULL"
                + (lock ? " FOR UPDATE" : ""), String.class, tenant, locator.sessionId());
        if (profiles.size() != 1 || !eligibleProfile(profiles.getFirst())
                || !ExternalWorkspaceSessionPolicies.externalProfileAllowedOrRefuse(store.registry, binding, profiles.getFirst())) {
            throw unsupported();
        }
        var registration = store.externalStorage.find(tenant, binding.getStorageId()).orElseThrow(WorkspaceFilePreview::unsupported);
        if (registration.ephemeral() || !actor.equals(registration.privateOwnerActorId())
                || !binding.getWorkspaceId().equals(registration.tenantWorkspaceId())
                || !registration.providerId().equals(store.properties.getRuntimeBroker().getExternalProviderId())) {
            throw unsupported();
        }
        return new WorkspaceFilePreview(scope, registration);
    }

    private static boolean eligibleProfile(String profile) {
        return WorkspaceToolProfiles.isExternal(profile) || WorkspaceToolProfiles.isPublicShell(profile);
    }

    static WorkspaceFilePreview requireExternal(WorkspaceFilePreview target) {
        if (target.registration() == null) {
            throw WorkspaceFileStore.unavailable();
        }
        return target;
    }

    static boolean relative(String path) {
        return WorkspaceFileStore.validPath(path) && !path.matches("^[a-zA-Z]:.*");
    }

    Map<String, Object> read(ExternalWorkspaceFiles transport, Map<String, Object> request, String revision) {
        boolean query = "query".equals(request.get("operation"));
        String path = (String) request.get(query ? "directory" : "path");
        if (query ? !"".equals(request.get("query")) || !".".equals(path) && !relative(path)
                : !"read".equals(request.get("operation")) || revision == null || !relative(path)) {
            throw unsupported();
        }
        try {
            var result = transport.readFiles(scope.binding(), registration, request);
            if (result == null || !(result.get("files") instanceof Map<?, ?> files)
                    || (query ? !path.equals(files.get("directory"))
                            : !path.substring(path.lastIndexOf('/') + 1).equals(files.get("name")))) {
                throw WorkspaceFileStore.unavailable();
            }
            return result;
        } catch (RuntimeBrokerException failure) {
            if ("workspace_files_unsupported".equals(failure.getCode())) {
                throw unsupported();
            }
            if (failure.getStatusCode() >= 500) {
                throw new ManagedAgentException(503, "workspace_file_unavailable", "Workspace file preview is unavailable.");
            }
            throw WorkspaceFileStore.unavailable();
        }
    }

    private static ManagedAgentException unsupported() {
        return new ManagedAgentException(409, "workspace_files_unsupported", "This Session does not support file preview.");
    }
}
