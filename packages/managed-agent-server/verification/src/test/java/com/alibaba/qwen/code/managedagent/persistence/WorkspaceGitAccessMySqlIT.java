package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class WorkspaceGitAccessMySqlIT extends WorkspaceGitAccessTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource source() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void sessionRecheckWaitsForWorkspaceLockWithoutHoldingStorageLock() throws Exception {
        readySessionWorktree();
        Locator locator = new Locator("session", null, null);
        String target = resolve(locator, "refs").target();
        var access = new WorkspaceGitAccess(files, registry, guard, jdbc,
                new DataSourceTransactionManager(jdbc.getDataSource()), (binding, physical) -> true);
        var pool = Executors.newSingleThreadExecutor();
        try (Connection blocker = jdbc.getDataSource().getConnection(); Statement statement = blocker.createStatement()) {
            blocker.setAutoCommit(false);
            statement.execute("SET SESSION innodb_lock_wait_timeout = 3");
            try (var rows = statement.executeQuery("SELECT workspace_id FROM ma_workspace WHERE tenant_id = 'tenant'"
                    + " AND workspace_kind = 'ROOT' FOR UPDATE")) {
                assertThat(rows.next()).isTrue();
            }
            var future = pool.submit(() -> {
                access.recheck("tenant", "actor", locator, "refs", target);
                return true;
            });
            boolean waitingOnWorkspace = false;
            for (int attempt = 0; attempt < 100; attempt++) {
                Integer waits = jdbc.queryForObject("SELECT COUNT(*) FROM information_schema.innodb_trx"
                        + " WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE '%ma_workspace%'", Integer.class);
                if (waits != null && waits > 0) {
                    waitingOnWorkspace = true;
                    break;
                }
                Thread.sleep(50);
            }
            assertThat(waitingOnWorkspace).isTrue();
            assertThat(storageLockFree(blocker)).isTrue();
            blocker.rollback();
            assertThat(future.get(15, TimeUnit.SECONDS)).isTrue();
        } finally {
            pool.shutdownNow();
            pool.awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    private boolean storageLockFree(Connection blocker) throws SQLException {
        try (Statement probe = blocker.createStatement()) {
            probe.execute("SELECT storage_id FROM ma_storage WHERE tenant_id = 'tenant' FOR UPDATE NOWAIT");
            return true;
        } catch (SQLException expectedNowaitConflict) {
            return false;
        }
    }
}
