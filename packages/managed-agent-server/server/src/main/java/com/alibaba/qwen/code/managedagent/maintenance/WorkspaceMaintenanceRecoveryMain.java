package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.maintenance.WorkspaceRecoveryApplication;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceMaintenanceRecovery;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.workspace.SshSessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.net.URI;
import java.time.Clock;
import java.util.List;

/**
 * Private offline entry point. The local host observation is the stop authority
 * for local storage; an SSH step requires the remote node's own stop proof.
 */
public final class WorkspaceMaintenanceRecoveryMain {
    private WorkspaceMaintenanceRecoveryMain() {
    }

    public static void main(String[] args) throws Exception {
        boolean inspect = args.length == 8 && "inspect".equals(args[0]);
        boolean reconcile = args.length == 10 && "reconcile".equals(args[0]) && "--trusted-reboot-confirmed".equals(args[9]);
        boolean sshReconcile = args.length == 9 && "ssh-reconcile".equals(args[0]);
        if (!inspect && !reconcile && !sshReconcile) {
            throw new IllegalArgumentException("Usage: inspect <tenant> <workspace> <workspace-generation> <storage> <canonical-root>"
                    + " <maintenance-id> <maintenance-generation> | reconcile <same arguments> <original-step-id> --trusted-reboot-confirmed"
                    + " | ssh-reconcile <same arguments> <original-step-id>");
        }
        if (sshReconcile) {
            sshReconcile(args);
            return;
        }
        var source = new DriverManagerDataSource(required("W1_JDBC_URL"), required("W1_JDBC_USER"), required("W1_JDBC_PASSWORD"));
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount(args[1], args[4], args[5])));
        var guard = reconcile ? new WorkspaceStorageGuard(jdbc, manager, properties, new NativeStorageIdentityReader()) : null;
        var recovery = new WorkspaceMaintenanceRecovery(jdbc, manager, guard);
        var binding = new ContextBinding(args[1], args[2], Long.parseLong(args[3]), args[4], ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var result = inspect ? recovery.inspect(binding, args[6], Long.parseLong(args[7]))
                : recovery.reconcileAfterReboot(binding, args[6], Long.parseLong(args[7]), args[8]);
        System.out.println(new ObjectMapper().writeValueAsString(result));
    }

    private static void sshReconcile(String[] args) throws Exception {
        var tenant = args[1];
        var maintenance = args[6];
        long generation = Long.parseLong(args[7]);
        var execution = args[8];
        try (var context = new SpringApplicationBuilder(WorkspaceRecoveryApplication.class)
                .web(WebApplicationType.NONE).run()) {
            var properties = context.getBean(ManagedAgentProperties.class);
            DataSource source = context.getBean(DataSource.class);
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            var manager = new DataSourceTransactionManager(source);
            var plan = WorkspaceMaintenanceRecovery.sessionWorktreePlan(jdbc, tenant, maintenance);
            if (!plan.isSsh() || !tenant.equals(plan.tenantId())
                    || !args[2].equals(plan.workspaceId())
                    || Long.parseLong(args[3]) != plan.workspaceGeneration()
                    || !args[4].equals(plan.storageId())
                    || !args[5].equals(plan.root())) {
                throw new IllegalArgumentException("The Session worktree does not match the given scope.");
            }
            var binding = SessionWorktreeStore.storageBinding(plan);
            var recovery = new WorkspaceMaintenanceRecovery(jdbc, manager, null);
            if (!recovery.pendingSshExecution(binding, maintenance, generation).equals(execution)) {
                throw new IllegalStateException("The original worktree step does not match the held execution.");
            }
            try (SshConnections connections = new RuntimeProviderRegistry().ssh().createConnections(
                    URI.create(properties.getToolPublication().getServiceBaseUrl()))) {
                var sshStore = new JdbcSshWorkspaceStore(jdbc, manager);
                var sshService = new SshWorkspaceService(properties, sshStore, connections,
                        Clock.systemUTC());
                var sshWorktrees = new SshSessionWorktreeOperations(sshService);
                var proof = sshWorktrees.stopProof(binding, plan, maintenance, generation, execution);
                var result = recovery.reconcileAfterSshStop(binding, maintenance, generation,
                        execution, proof);
                System.out.println(new ObjectMapper().writeValueAsString(result));
            }
        }
    }

    private static String required(String name) {
        String value = System.getenv(name);
        if (value == null || (!"W1_JDBC_PASSWORD".equals(name) && value.isBlank())) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
