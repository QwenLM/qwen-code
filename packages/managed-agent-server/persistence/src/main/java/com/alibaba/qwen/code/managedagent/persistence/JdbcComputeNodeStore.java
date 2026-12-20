package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** JDBC persistence for dynamically registered remote compute nodes. */
@Repository
public class JdbcComputeNodeStore implements ComputeNodeStore {
    private static final int PORT_RANGE_START = 41300;
    private static final int PORT_RANGE_END = 41999;
    private static final TypeReference<List<String>> STRING_LIST = new TypeReference<>() { };
    private static final TypeReference<Map<String, String>> STRING_MAP = new TypeReference<>() { };
    private static final TypeReference<Map<String, Object>> OBJECT_MAP = new TypeReference<>() { };
    private static final String SELECT_COLUMNS = "SELECT tenant_id, node_id, display_name, transport_kind, status,"
            + " max_sessions, max_concurrent_turns, publication_port, connection_config_ciphertext,"
            + " connection_config_key_id, access_policy_json, labels_json, last_probe_at, last_probe_json,"
            + " record_version FROM ma_runtime_node";

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json;
    private final SecretProtector secrets;

    @Autowired
    public JdbcComputeNodeStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secrets) {
        this(jdbc, manager, json, secrets.getIfAvailable());
    }

    public JdbcComputeNodeStore(
            JdbcTemplate jdbc,
            PlatformTransactionManager manager,
            ObjectMapper json,
            SecretProtector secrets) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.json = json;
        this.secrets = secrets;
    }

    @Override
    public List<Record> list(String tenantId) {
        return jdbc.query(SELECT_COLUMNS + " WHERE tenant_id = ? ORDER BY node_id ASC",
                (row, index) -> mapRow(row), tenantId);
    }

    @Override
    public List<Record> listAll() {
        return jdbc.query(SELECT_COLUMNS + " ORDER BY tenant_id ASC, node_id ASC",
                (row, index) -> mapRow(row));
    }

    @Override
    public Optional<Record> find(String tenantId, String nodeId) {
        var rows = jdbc.query(SELECT_COLUMNS + " WHERE tenant_id = ? AND node_id = ?",
                (row, index) -> mapRow(row), tenantId, nodeId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public Optional<Record> findByNodeId(String nodeId) {
        var rows = jdbc.query(SELECT_COLUMNS + " WHERE node_id = ? ORDER BY id ASC",
                (row, index) -> mapRow(row), nodeId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public Record create(Record record) {
        for (int attempt = 0; attempt < 8; attempt++) {
            try {
                return transaction.execute(status -> {
                    int port = record.publicationPort() > 0 ? record.publicationPort() : allocatePort();
                    ProtectedSecret encrypted = protect(record.tenantId(), record.nodeId(), record.config());
                    jdbc.update("INSERT INTO ma_runtime_node (tenant_id, node_id, display_name, transport_kind, status,"
                                    + " max_sessions, max_concurrent_turns, publication_port,"
                                    + " connection_config_ciphertext, connection_config_key_id, access_policy_json,"
                                    + " labels_json, last_probe_at, last_probe_json, record_version,"
                                    + " gmt_create, gmt_modified)"
                                    + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, "
                                    + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                            record.tenantId(), record.nodeId(), record.displayName(), record.transportKind(),
                            record.status(), record.maxSessions(), record.maxConcurrentTurns(), port,
                            encrypted.getCiphertext(), encrypted.getKeyId().getBytes(StandardCharsets.UTF_8),
                            encode(record.allowedActors()),
                            record.labels().isEmpty() ? null : encode(record.labels()),
                            record.lastProbeAt(),
                            record.lastProbe().isEmpty() ? null : encode(record.lastProbe()));
                    return find(record.tenantId(), record.nodeId()).orElseThrow();
                });
            } catch (DuplicateKeyException duplicate) {
                if (findByNodeId(record.nodeId()).isPresent()) {
                    throw new ManagedAgentException(409, "runtime_node_conflict",
                            "A compute node with this identifier already exists.");
                }
                if (record.publicationPort() > 0) {
                    throw new ManagedAgentException(409, "runtime_node_conflict",
                            "The requested publication port is already in use.");
                }
            }
        }
        throw new ManagedAgentException(409, "runtime_node_ports_exhausted",
                "No available loopback publication port remains for dynamic SSH nodes.");
    }

    @Override
    public Record update(
            String tenantId,
            String nodeId,
            String displayName,
            String status,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            TransportConfig config,
            Map<String, String> labels) {
        return transaction.execute(tx -> {
            Record existing = findLocked(tenantId, nodeId).orElseThrow(() -> notFound(nodeId));
            String nextName = displayName != null ? displayName : existing.displayName();
            String nextStatus = status != null ? status : existing.status();
            int nextMaxSessions = maxSessions != null ? maxSessions : existing.maxSessions();
            int nextMaxTurns = maxConcurrentTurns != null ? maxConcurrentTurns : existing.maxConcurrentTurns();
            TransportConfig nextConfig = config != null ? config : existing.config();
            Map<String, String> nextLabels = labels != null ? labels : existing.labels();
            ProtectedSecret encrypted = protect(tenantId, nodeId, nextConfig);
            jdbc.update("UPDATE ma_runtime_node SET display_name = ?, status = ?, max_sessions = ?,"
                            + " max_concurrent_turns = ?, connection_config_ciphertext = ?,"
                            + " connection_config_key_id = ?, labels_json = ?,"
                            + " record_version = record_version + 1, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE tenant_id = ? AND node_id = ?",
                    nextName, nextStatus, nextMaxSessions, nextMaxTurns,
                    encrypted.getCiphertext(), encrypted.getKeyId().getBytes(StandardCharsets.UTF_8),
                    nextLabels.isEmpty() ? null : encode(nextLabels), tenantId, nodeId);
            return find(tenantId, nodeId).orElseThrow();
        });
    }

    @Override
    public Record recordProbe(
            String tenantId,
            String nodeId,
            String status,
            long probedAt,
            Map<String, Object> probe) {
        return transaction.execute(tx -> {
            Record current = findLocked(tenantId, nodeId).orElseThrow(() -> notFound(nodeId));
            String nextStatus = STATUS_DRAINING.equals(current.status()) || STATUS_DISABLED.equals(current.status())
                    ? current.status() : status;
            jdbc.update("UPDATE ma_runtime_node SET status = ?, last_probe_at = ?, last_probe_json = ?,"
                            + " record_version = record_version + 1, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE tenant_id = ? AND node_id = ?",
                    nextStatus, probedAt, probe == null || probe.isEmpty() ? null : encode(probe),
                    tenantId, nodeId);
            return find(tenantId, nodeId).orElseThrow();
        });
    }

    @Override
    public void delete(String tenantId, String nodeId) {
        transaction.executeWithoutResult(tx -> {
            findLocked(tenantId, nodeId).orElseThrow(() -> notFound(nodeId));
            if (hasActiveReferences(tenantId, nodeId)) {
                throw new ManagedAgentException(409, "runtime_node_in_use",
                        "Compute node still has active Workspaces or Runtime bindings.");
            }
            jdbc.update("DELETE FROM ma_runtime_node WHERE tenant_id = ? AND node_id = ?",
                    tenantId, nodeId);
        });
    }

    @Override
    public boolean hasActiveReferences(String tenantId, String nodeId) {
        List<String> storages = jdbc.query(
                "SELECT registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_kind = 'SSH_LOCAL' AND registration_state <> 'RETIRED'",
                (row, index) -> row.getString(1), tenantId);
        for (String registration : storages) {
            if (registration != null && nodeId.equals(decodeMap(registration).get("nodeId"))) {
                return true;
            }
        }
        Integer poolRefs = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_workspace_pool_member WHERE tenant_id = ? AND node_id = ?",
                Integer.class, tenantId, nodeId);
        return poolRefs != null && poolRefs > 0;
    }

    private Optional<Record> findLocked(String tenantId, String nodeId) {
        var rows = jdbc.query(SELECT_COLUMNS + " WHERE tenant_id = ? AND node_id = ? FOR UPDATE",
                (row, index) -> mapRow(row), tenantId, nodeId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    private int allocatePort() {
        Set<Integer> used = new HashSet<>(jdbc.query(
                "SELECT publication_port FROM ma_runtime_node",
                (row, index) -> row.getInt(1)));
        for (int port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
            if (!used.contains(port)) {
                return port;
            }
        }
        throw new ManagedAgentException(409, "runtime_node_ports_exhausted",
                "No available loopback publication port remains for dynamic SSH nodes.");
    }

    private Record mapRow(java.sql.ResultSet row) throws java.sql.SQLException {
        String tenantId = row.getString(1);
        String nodeId = row.getString(2);
        String displayName = row.getString(3);
        String transportKind = row.getString(4);
        String status = row.getString(5);
        int maxSessions = row.getInt(6);
        int maxConcurrentTurns = row.getInt(7);
        int publicationPort = row.getInt(8);
        String ciphertext = row.getString(9);
        byte[] keyIdBytes = row.getBytes(10);
        String accessJson = row.getString(11);
        String labelsJson = row.getString(12);
        long probeAtRaw = row.getLong(13);
        Long lastProbeAt = row.wasNull() ? null : probeAtRaw;
        String lastProbeJson = row.getString(14);
        long recordVersion = row.getLong(15);
        String keyId = new String(keyIdBytes, StandardCharsets.UTF_8);
        TransportConfig config = unprotect(tenantId, nodeId, new ProtectedSecret(keyId, ciphertext));
        List<String> allowedActors = decode(accessJson, STRING_LIST);
        Map<String, String> labels = labelsJson == null || labelsJson.isBlank()
                ? Map.of() : decode(labelsJson, STRING_MAP);
        Map<String, Object> lastProbe = lastProbeJson == null || lastProbeJson.isBlank()
                ? Map.of() : decodeMap(lastProbeJson);
        return new Record(tenantId, nodeId, displayName, transportKind, status,
                maxSessions, maxConcurrentTurns, publicationPort, config,
                allowedActors, labels, lastProbeAt, lastProbe, recordVersion);
    }

    private ProtectedSecret protect(String tenantId, String nodeId, TransportConfig config) {
        if (secrets == null) {
            throw new IllegalStateException("Runtime credential encryption is required for dynamic compute nodes");
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sshHost", config.sshHost());
        payload.put("nodeExecutable", config.nodeExecutable());
        payload.put("qwenEntry", config.qwenEntry());
        payload.put("stateDirectory", config.stateDirectory());
        payload.put("allowedRoots", config.allowedRoots());
        if (config.qwenVersion() != null) {
            payload.put("qwenVersion", config.qwenVersion());
        }
        return secrets.protect(context(tenantId, nodeId), encode(payload).getBytes(StandardCharsets.UTF_8));
    }

    private TransportConfig unprotect(String tenantId, String nodeId, ProtectedSecret secret) {
        if (secrets == null) {
            throw new IllegalStateException("Runtime credential encryption is required for dynamic compute nodes");
        }
        byte[] plaintext = secrets.unprotect(context(tenantId, nodeId), secret);
        Map<String, Object> map = decodeMap(new String(plaintext, StandardCharsets.UTF_8));
        List<String> roots = map.get("allowedRoots") instanceof List<?> list
                ? list.stream().map(String::valueOf).toList() : List.of();
        String qwenVersion = map.get("qwenVersion") instanceof String version ? version : null;
        return new TransportConfig(
                String.valueOf(map.get("sshHost")),
                String.valueOf(map.get("nodeExecutable")),
                String.valueOf(map.get("qwenEntry")),
                String.valueOf(map.get("stateDirectory")),
                roots,
                qwenVersion);
    }

    private static String context(String tenantId, String nodeId) {
        return "runtime-node:" + tenantId + ":" + nodeId;
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException failure) {
            throw new IllegalStateException("Failed to serialize compute node record", failure);
        }
    }

    private <T> T decode(String value, TypeReference<T> type) {
        try {
            return json.readValue(value, type);
        } catch (IOException failure) {
            throw new IllegalStateException("Failed to deserialize compute node record", failure);
        }
    }

    private Map<String, Object> decodeMap(String value) {
        return decode(value, OBJECT_MAP);
    }

    private static ManagedAgentException notFound(String nodeId) {
        return new ManagedAgentException(404, "runtime_node_not_found",
                "Compute node was not found: " + nodeId);
    }
}
