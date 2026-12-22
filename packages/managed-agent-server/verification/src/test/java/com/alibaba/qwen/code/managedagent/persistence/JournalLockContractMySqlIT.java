package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class JournalLockContractMySqlIT extends JournalLockContractTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void readOnlyAuthorizationApprovalAndEmptyClaimCheckDoNotWaitOnLockedSessionHeadOrConfigRows()
            throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET agent_id = 'qwen-code', workspace_id = 'workspace' WHERE tenant_id = ?",
                TENANT);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                + " record_resource_id, gmt_create, record_kind, settled_at) VALUES (?, 'workspace', ?,"
                + " 'config_install', ?, 1, 'res-config', 1, 'DOMAIN', 2)",
                TENANT, SESSION, ManagedMcpSettings.RECORD_ID);

        try (Connection holder = database.source().getConnection()) {
            holder.setAutoCommit(false);
            try {
                lockRow(holder, "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE");
                lockRow(holder, "SELECT harness_session_id FROM ma_session_head"
                        + " WHERE tenant_id = ? AND harness_session_id = ? FOR UPDATE");
                lockRow(holder, "SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'config_install' FOR UPDATE");

                var request = new AuthorizeLifecycleRequest("workspace", "writer", 1);
                CompletableFuture.runAsync(() -> proxy.authorizeOrdinaryReadOnly(TENANT, SESSION, TOKEN, request))
                        .get(5, TimeUnit.SECONDS);
                var selection = CompletableFuture.supplyAsync(
                        () -> proxy.approvalSelection(TENANT, SESSION, TOKEN, request))
                        .get(5, TimeUnit.SECONDS);
                assertThat(selection).containsEntry("mode", "yolo").containsEntry("revision", 0L);
                assertThat(CompletableFuture.supplyAsync(
                        () -> proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request))
                        .get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                holder.rollback();
            }
        }
    }

    private static void lockRow(Connection connection, String sql) throws Exception {
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setString(1, TENANT);
            statement.setString(2, SESSION);
            try (var rows = statement.executeQuery()) {
                assertThat(rows.next()).isTrue();
            }
        }
    }
}
