package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** JDBC store for multi-node Git mirror Workspace pools and authoritative per-node active load counts. */
@Repository
public class JdbcWorkspacePoolStore implements WorkspacePoolStore {
    private static final String SELECT_COLUMNS = "SELECT tenant_id, pool_workspace_id, member_id, node_id,"
            + " member_workspace_id, repo_url, mirror_state, priority_weight, last_fetch_at, last_error_code"
            + " FROM ma_workspace_pool_member";

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json;

    public JdbcWorkspacePoolStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.json = json;
    }

    @Override
    public List<Member> list(String tenantId, String poolWorkspaceId) {
        return jdbc.query(SELECT_COLUMNS
                        + " WHERE tenant_id = ? AND pool_workspace_id = ?"
                        + " ORDER BY priority_weight DESC, node_id ASC",
                JdbcWorkspacePoolStore::mapRow, tenantId, poolWorkspaceId);
    }

    @Override
    public Optional<Member> find(String tenantId, String poolWorkspaceId, String nodeId) {
        var rows = jdbc.query(SELECT_COLUMNS
                        + " WHERE tenant_id = ? AND pool_workspace_id = ? AND node_id = ?",
                JdbcWorkspacePoolStore::mapRow, tenantId, poolWorkspaceId, nodeId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public Member bind(Member member) {
        return transaction.execute(status -> {
            try {
                jdbc.update("INSERT INTO ma_workspace_pool_member (tenant_id, pool_workspace_id, member_id, node_id,"
                                + " member_workspace_id, repo_url, mirror_state, priority_weight, last_fetch_at,"
                                + " last_error_code, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                                + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                        member.tenantId(), member.poolWorkspaceId(), member.memberId(), member.nodeId(),
                        member.memberWorkspaceId(), member.repoUrl(), member.mirrorState(),
                        member.priorityWeight(), member.lastFetchAt(), member.lastErrorCode());
            } catch (DuplicateKeyException duplicate) {
                throw new ManagedAgentException(409, "pool_member_conflict",
                        "This compute node is already bound to the workspace pool.");
            }
            return find(member.tenantId(), member.poolWorkspaceId(), member.nodeId()).orElseThrow();
        });
    }

    @Override
    public void unbind(String tenantId, String poolWorkspaceId, String nodeId) {
        int removed = transaction.execute(status -> jdbc.update(
                "DELETE FROM ma_workspace_pool_member WHERE tenant_id = ? AND pool_workspace_id = ? AND node_id = ?",
                tenantId, poolWorkspaceId, nodeId));
        if (removed == 0) {
            throw new ManagedAgentException(404, "pool_member_not_found",
                    "Workspace pool member was not found.");
        }
    }

    @Override
    public void recordFetch(
            String tenantId,
            String poolWorkspaceId,
            String nodeId,
            String mirrorState,
            Long fetchedAt,
            String errorCode) {
        transaction.executeWithoutResult(status -> jdbc.update(
                "UPDATE ma_workspace_pool_member SET mirror_state = ?, last_fetch_at = COALESCE(?, last_fetch_at),"
                        + " last_error_code = ?, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + " WHERE tenant_id = ? AND pool_workspace_id = ? AND node_id = ?",
                mirrorState, fetchedAt, errorCode, tenantId, poolWorkspaceId, nodeId));
    }

    @Override
    public Map<String, NodeLoad> activeLoadByNode(String tenantId) {
        Map<String, int[]> counts = new LinkedHashMap<>();
        jdbc.query("SELECT st.storage_kind, st.registration_json, s.session_id"
                        + " FROM ma_session s"
                        + " JOIN ma_storage st ON st.tenant_id = s.tenant_id AND st.storage_id = s.workspace_storage_id"
                        + " WHERE s.tenant_id = ? AND s.status = 'ACTIVE' AND s.deleted_at IS NULL",
                row -> {
                    String nodeId = resolveNodeId(row.getString(1), row.getString(2));
                    counts.computeIfAbsent(nodeId, ignored -> new int[2])[0]++;
                }, tenantId);
        jdbc.query("SELECT st.storage_kind, st.registration_json, t.turn_id"
                        + " FROM ma_turn t"
                        + " JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                        + " JOIN ma_storage st ON st.tenant_id = s.tenant_id AND st.storage_id = s.workspace_storage_id"
                        + " WHERE t.tenant_id = ? AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')",
                row -> {
                    String nodeId = resolveNodeId(row.getString(1), row.getString(2));
                    counts.computeIfAbsent(nodeId, ignored -> new int[2])[1]++;
                }, tenantId);
        Map<String, NodeLoad> result = new LinkedHashMap<>();
        counts.forEach((nodeId, pair) -> result.put(nodeId, new NodeLoad(nodeId, pair[0], pair[1])));
        return Map.copyOf(result);
    }

    private String resolveNodeId(String storageKind, String registrationJson) {
        if ("SSH_LOCAL".equals(storageKind) && registrationJson != null && !registrationJson.isBlank()) {
            try {
                String nodeId = json.readTree(registrationJson).path("nodeId").asText("");
                if (!nodeId.isBlank()) {
                    return nodeId;
                }
            } catch (IOException ignored) {
                return LOCAL_NODE_ID;
            }
        }
        return LOCAL_NODE_ID;
    }

    private static Member mapRow(ResultSet row, int index) throws SQLException {
        long fetchRaw = row.getLong(9);
        Long lastFetchAt = row.wasNull() ? null : fetchRaw;
        return new Member(
                row.getString(1),
                row.getString(2),
                row.getString(3),
                row.getString(4),
                row.getString(5),
                row.getString(6),
                row.getString(7),
                row.getInt(8),
                lastFetchAt,
                row.getString(10));
    }
}
