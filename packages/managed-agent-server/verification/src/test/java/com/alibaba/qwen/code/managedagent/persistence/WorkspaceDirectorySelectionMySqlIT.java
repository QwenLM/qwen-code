package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;

@Execution(ExecutionMode.SAME_THREAD)
class WorkspaceDirectorySelectionMySqlIT extends WorkspaceCreationStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Test
    @Timeout(60)
    void removalWaitsForAdmissionAndRechecksCommittedSession() throws Exception {
        var creation = store(guard);
        String id = creation.create("tenant", "actor", "Before", "one").workspaceId();
        var observer = new JdbcTemplate(source);
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        try (var pool = Executors.newSingleThreadExecutor()) {
            var removal = transaction.execute(status -> {
                registry.resolveForCreation("tenant", "actor", new WorkspaceSelection(id, "."));
                var result = pool.submit(() -> creation.remove("tenant", "actor", id));
                await().atMost(Duration.ofSeconds(15)).until(() -> observer.queryForObject(
                        "SELECT COUNT(*) FROM sys.innodb_lock_waits WHERE locked_table LIKE '%ma_workspace%'", Long.class) > 0);
                assertThat(result.isDone()).isFalse();
                jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, workspace_id, workspace_storage_id, status,"
                        + " workspace_generation, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref,"
                        + " gmt_create, gmt_modified) SELECT tenant_id, 'concurrent', 'qwen-code', workspace_id, storage_id, 'ACTIVE',"
                        + " 1, '.', 'context', 1, 'config', 'policy', 1, 1 FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = ?", id);
                return result;
            });
            assertThatThrownBy(() -> removal.get(15, TimeUnit.SECONDS)).cause()
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            assertThat(registry.findReadable("tenant", "actor", id).state()).isEqualTo("ACTIVE");
        }
    }

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }
}
