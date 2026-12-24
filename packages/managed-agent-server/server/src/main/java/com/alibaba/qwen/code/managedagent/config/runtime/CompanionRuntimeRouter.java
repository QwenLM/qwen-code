package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.routing.RoutingRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Assembles the multi-backend {@link RoutingRuntimeProvisioner} when companion
 * SSH or {@code external-workspace} backends coexist with the primary backend.
 */
final class CompanionRuntimeRouter {
    record Routed(RuntimeProvisioner provisioner, RuntimeProvisioner externalDelegate) {
    }

    private CompanionRuntimeRouter() {
    }

    static Routed route(RuntimeProvisioner primary, boolean routeSsh, boolean remote,
            boolean externalCompanion, RuntimeProviderRegistry registry,
            ManagedAgentProperties properties, HttpRuntimeTransport http,
            WorkspacePhysicalTransport externalWorker,
            RoutingWorkspacePhysicalTransport routingTransport,
            RuntimeProviderDependencies dependencies, SshWorkspaceService ssh,
            JdbcTemplate jdbc, ExternalStorageRegistrationStore externalRegistrations) {
        Map<String, RuntimeProvisioner> delegates = new LinkedHashMap<>();
        delegates.put(primary.kind(), primary);
        List<RuntimeProvisioner> created = new ArrayList<>();
        RuntimeProvisioner externalDelegate = null;
        try {
            if (routeSsh) {
                RuntimeProvisioner remoteProvisioner = registry.create(
                        RuntimeProviderKinds.SSH_PROCESS, properties, http, dependencies);
                created.add(remoteProvisioner);
                delegates.put(RuntimeProviderKinds.SSH_PROCESS, remoteProvisioner);
            }
            if (externalCompanion) {
                externalDelegate = registry.create(
                        RuntimeProviderKinds.EXTERNAL_WORKSPACE, properties, externalWorker, dependencies);
                created.add(externalDelegate);
                delegates.put(RuntimeProviderKinds.EXTERNAL_WORKSPACE, externalDelegate);
            }
            RuntimeProvisioner routed = new RoutingRuntimeProvisioner(
                    delegates,
                    scope -> {
                        if (externalCompanion && isExternalScope(scope, jdbc, externalRegistrations)) {
                            return RuntimeProviderKinds.EXTERNAL_WORKSPACE;
                        }
                        if (routeSsh && ssh.runtimeStorage(scope) != null) {
                            return RuntimeProviderKinds.SSH_PROCESS;
                        }
                        return primary.kind();
                    },
                    (kind, lease) -> {
                        if (remote && !RuntimeProviderKinds.SSH_PROCESS.equals(kind)) {
                            ssh.connections().registerDirect(lease);
                        }
                        if (routingTransport != null && RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(kind)) {
                            routingTransport.registerExternal(lease);
                        }
                    },
                    lease -> {
                        if (remote) {
                            ssh.connections().forget(lease);
                        }
                        if (routingTransport != null) {
                            routingTransport.forget(lease);
                        }
                    });
            return new Routed(routed, externalDelegate);
        } catch (RuntimeException | Error failure) {
            primary.close();
            for (RuntimeProvisioner delegate : created) {
                delegate.close();
            }
            throw failure;
        }
    }

    static boolean isExternalScope(RuntimeScope scope, JdbcTemplate jdbc,
            ExternalStorageRegistrationStore externalRegistrations) {
        if (scope == null) {
            return false;
        }
        if (jdbc != null) {
            return !jdbc.queryForList(
                    "SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                            + " AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                            + " UNION ALL"
                            + " SELECT 1 FROM ma_workspace w JOIN ma_storage s"
                            + " ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                            + " WHERE w.tenant_id = ? AND w.workspace_id = ?"
                            + " AND s.storage_kind IN ('EXTERNAL', 'EPHEMERAL') LIMIT 1",
                    Integer.class, scope.getTenantId(), scope.getWorkspaceId(),
                    scope.getTenantId(), scope.getWorkspaceId()).isEmpty();
        }
        return externalRegistrations != null
                && externalRegistrations.find(scope.getTenantId(), scope.getWorkspaceId()).isPresent();
    }
}
