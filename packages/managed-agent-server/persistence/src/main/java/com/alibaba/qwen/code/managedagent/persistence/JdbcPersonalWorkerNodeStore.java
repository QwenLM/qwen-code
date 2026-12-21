package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerNodeRepository;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class JdbcPersonalWorkerNodeStore implements PersonalWorkerNodeRepository {
    private static final TypeReference<List<String>> STRING_LIST = new TypeReference<>() {};
    private static final String COLUMNS =
            "tenant_id,actor_id,node_id,display_name,token_hash,token_generation,"
                    + "state,online_state,connection_id,agent_boot_id,host_boot_id,"
                    + "protocol_version,client_version,platform,capabilities_json,"
                    + "allowed_roots_json,connected_at,last_heartbeat_at,revoked_at,"
                    + "gmt_create,gmt_modified";

    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final RowMapper<WorkerNode> mapper = this::mapRow;

    public JdbcPersonalWorkerNodeStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @Override
    public void insert(WorkerNode node) {
        jdbc.update(
                "INSERT INTO ma_personal_worker_node ("
                        + COLUMNS
                        + ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                node.tenantId(),
                node.actorId(),
                node.nodeId(),
                node.displayName(),
                node.tokenHash(),
                node.tokenGeneration(),
                node.state(),
                node.onlineState(),
                node.connectionId(),
                node.agentBootId(),
                node.hostBootId(),
                node.protocolVersion(),
                node.clientVersion(),
                node.platform(),
                encodeStrings(node.capabilities()),
                encodeStrings(node.allowedRoots()),
                node.connectedAt(),
                node.lastHeartbeatAt(),
                node.revokedAt(),
                node.createdAt(),
                node.modifiedAt());
    }

    @Override
    public WorkerNode findById(String tenantId, String nodeId) {
        List<WorkerNode> rows =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_node"
                                + " WHERE tenant_id=? AND node_id=?",
                        mapper,
                        tenantId,
                        nodeId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public WorkerNode findActiveByTokenHash(String tokenHash) {
        List<WorkerNode> rows =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_node"
                                + " WHERE token_hash=? AND state=?",
                        mapper,
                        tokenHash,
                        PersonalWorkerModels.NODE_ACTIVE);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public List<WorkerNode> listByOwner(String tenantId, String actorId, boolean includeRevoked) {
        if (includeRevoked) {
            return jdbc.query(
                    "SELECT "
                            + COLUMNS
                            + " FROM ma_personal_worker_node"
                            + " WHERE tenant_id=? AND actor_id=?"
                            + " ORDER BY gmt_create DESC, id DESC",
                    mapper,
                    tenantId,
                    actorId);
        }
        return jdbc.query(
                "SELECT "
                        + COLUMNS
                        + " FROM ma_personal_worker_node"
                        + " WHERE tenant_id=? AND actor_id=? AND state=?"
                        + " ORDER BY gmt_create DESC, id DESC",
                mapper,
                tenantId,
                actorId,
                PersonalWorkerModels.NODE_ACTIVE);
    }

    @Override
    public int countActiveByOwner(String tenantId, String actorId) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_node"
                                + " WHERE tenant_id=? AND actor_id=? AND state=?",
                        Integer.class,
                        tenantId,
                        actorId,
                        PersonalWorkerModels.NODE_ACTIVE);
        return count == null ? 0 : count;
    }

    @Override
    public int countActiveByTenant(String tenantId) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_node"
                                + " WHERE tenant_id=? AND state=?",
                        Integer.class,
                        tenantId,
                        PersonalWorkerModels.NODE_ACTIVE);
        return count == null ? 0 : count;
    }

    @Override
    public boolean rename(
            String tenantId, String actorId, String nodeId, String displayName, long now) {
        return jdbc.update(
                        "UPDATE ma_personal_worker_node SET display_name=?, gmt_modified=?"
                                + " WHERE tenant_id=? AND actor_id=? AND node_id=? AND state=?",
                        displayName,
                        now,
                        tenantId,
                        actorId,
                        nodeId,
                        PersonalWorkerModels.NODE_ACTIVE)
                > 0;
    }

    @Override
    public boolean revoke(String tenantId, String actorId, String nodeId, long now) {
        return jdbc.update(
                        "UPDATE ma_personal_worker_node SET state=?, online_state=?,"
                                + " connection_id=NULL, token_generation=token_generation+1,"
                                + " revoked_at=?, gmt_modified=?"
                                + " WHERE tenant_id=? AND actor_id=? AND node_id=? AND state=?",
                        PersonalWorkerModels.NODE_REVOKED,
                        PersonalWorkerModels.OFFLINE,
                        now,
                        now,
                        tenantId,
                        actorId,
                        nodeId,
                        PersonalWorkerModels.NODE_ACTIVE)
                > 0;
    }

    @Override
    public boolean rotateToken(
            String tenantId,
            String nodeId,
            long expectedGeneration,
            String newTokenHash,
            long now) {
        return jdbc.update(
                        "UPDATE ma_personal_worker_node SET token_hash=?,"
                                + " token_generation=token_generation+1, gmt_modified=?"
                                + " WHERE tenant_id=? AND node_id=? AND state=?"
                                + " AND token_generation=?",
                        newTokenHash,
                        now,
                        tenantId,
                        nodeId,
                        PersonalWorkerModels.NODE_ACTIVE,
                        expectedGeneration)
                > 0;
    }

    @Override
    public boolean recordHeartbeat(
            String tenantId,
            String nodeId,
            long expectedTokenGeneration,
            String connectionId,
            String agentBootId,
            String hostBootId,
            int protocolVersion,
            String clientVersion,
            String platform,
            List<String> capabilities,
            List<String> allowedRoots,
            long now) {
        return jdbc.update(
                        "UPDATE ma_personal_worker_node SET online_state=?,"
                                + " connection_id=?, agent_boot_id=?, host_boot_id=?,"
                                + " protocol_version=?, client_version=?, platform=?,"
                                + " capabilities_json=?, allowed_roots_json=?,"
                                + " connected_at=CASE WHEN online_state<>? OR connected_at=0"
                                + " THEN ? ELSE connected_at END,"
                                + " last_heartbeat_at=?, gmt_modified=?"
                                + " WHERE tenant_id=? AND node_id=? AND state=?"
                                + " AND token_generation=?",
                        PersonalWorkerModels.ONLINE,
                        connectionId,
                        agentBootId,
                        hostBootId,
                        protocolVersion,
                        clientVersion,
                        platform,
                        encodeStrings(capabilities),
                        encodeStrings(allowedRoots),
                        PersonalWorkerModels.ONLINE,
                        now,
                        now,
                        now,
                        tenantId,
                        nodeId,
                        PersonalWorkerModels.NODE_ACTIVE,
                        expectedTokenGeneration)
                > 0;
    }

    @Override
    public boolean isTokenGenerationActive(String tenantId, String nodeId, long tokenGeneration) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_node"
                                + " WHERE tenant_id=? AND node_id=? AND state=?"
                                + " AND token_generation=?",
                        Integer.class,
                        tenantId,
                        nodeId,
                        PersonalWorkerModels.NODE_ACTIVE,
                        tokenGeneration);
        return count != null && count > 0;
    }

    @Override
    public int markStaleNodesOffline(long staleBeforeMillis, long now) {
        return jdbc.update(
                "UPDATE ma_personal_worker_node SET online_state=?, connection_id=NULL,"
                        + " gmt_modified=?"
                        + " WHERE state=? AND online_state=? AND last_heartbeat_at<?",
                PersonalWorkerModels.OFFLINE,
                now,
                PersonalWorkerModels.NODE_ACTIVE,
                PersonalWorkerModels.ONLINE,
                staleBeforeMillis);
    }

    private WorkerNode mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new WorkerNode(
                rs.getString("tenant_id"),
                rs.getString("actor_id"),
                rs.getString("node_id"),
                rs.getString("display_name"),
                rs.getString("token_hash"),
                rs.getLong("token_generation"),
                rs.getString("state"),
                rs.getString("online_state"),
                rs.getString("connection_id"),
                rs.getString("agent_boot_id"),
                rs.getString("host_boot_id"),
                rs.getInt("protocol_version"),
                rs.getString("client_version"),
                rs.getString("platform"),
                decodeStrings(rs.getString("capabilities_json")),
                decodeStrings(rs.getString("allowed_roots_json")),
                rs.getLong("connected_at"),
                rs.getLong("last_heartbeat_at"),
                rs.getLong("revoked_at"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"));
    }

    private String encodeStrings(List<String> values) {
        try {
            return json.writeValueAsString(values == null ? List.of() : values);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to serialize personal worker string list", error);
        }
    }

    private List<String> decodeStrings(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of();
        }
        try {
            List<String> parsed = json.readValue(raw, STRING_LIST);
            return parsed == null ? List.of() : List.copyOf(parsed);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to decode personal worker string list", error);
        }
    }
}
