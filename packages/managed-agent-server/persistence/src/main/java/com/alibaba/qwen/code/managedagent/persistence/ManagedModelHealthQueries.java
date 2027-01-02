package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Bounded SQL read query for cross-session model health aggregation.
 * Reads directly from {@code ma_session}, {@code ma_session_record}, and {@code ma_resource}
 * using the same tenant, workspace-access, and {@code owner_only} visibility predicates
 * as {@link AgentSessionQueries#listSessions}.
 */
public final class ManagedModelHealthQueries implements ManagedModelHealthStore {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedModelHealthQueries.class);
    private static final int MAX_RESOURCE_BYTES = 65_536;

    private final JdbcTemplate jdbc;

    public ManagedModelHealthQueries(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public List<SessionStatisticsProjection> findRecentVisibleStatistics(
            String tenantId,
            String actorId,
            String workspaceId,
            int limit) {
        if (limit <= 0) {
            return List.of();
        }
        ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        List<Object> arguments = new ArrayList<>();
        StringBuilder sql = new StringBuilder(
                "SELECT s.session_id, s.workspace_id, r.settled_at,"
                        + " u.kind, u.schema_version, u.byte_length, u.sha256, u.inline_bytes"
                        + " FROM ma_session_record r"
                        + " JOIN ma_session s ON s.tenant_id = r.tenant_id AND s.session_id = r.session_id"
                        + " JOIN ma_resource u ON u.tenant_id = r.tenant_id AND u.session_id = r.session_id"
                        + " AND u.resource_id = r.record_resource_id"
                        + " WHERE r.record_kind = 'DOMAIN'"
                        + " AND r.domain = ?"
                        + " AND r.record_id = 'latest'"
                        + " AND r.tenant_id = ?"
                        + " AND s.session_kind = 'PUBLIC'"
                        + " AND s.deleted_at IS NULL"
                        + " AND s.status NOT IN ('DELETED', 'IMPORTING')");
        arguments.add(ManagedModelDiagnostics.STATS_DOMAIN);
        arguments.add(tenantId);
        if (workspaceId != null) {
            sql.append(" AND s.workspace_id = ?");
            arguments.add(workspaceId);
        }
        sql.append(" AND (s.workspace_id IS NULL OR EXISTS ("
                + " SELECT 1 FROM ma_workspace_access wa"
                + " WHERE NOT EXISTS (SELECT 1 FROM ma_workspace retired"
                + " WHERE retired.tenant_id = wa.tenant_id AND retired.workspace_id = wa.workspace_id"
                + " AND retired.state = 'REMOVED')"
                + " AND wa.tenant_id = s.tenant_id"
                + " AND wa.workspace_id = s.workspace_id"
                + " AND wa.actor_id = ?"
                + " AND wa.role IN ('READER', 'OPERATOR', 'OWNER')))"
                + " AND (s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?)");
        arguments.add(actorId);
        arguments.add(actorId);
        sql.append(ExternalPrivateWorkspaceGuard.notHiddenClause(
                jdbc, tenantId, actorId, arguments, "s.workspace_storage_id"));
        sql.append(" AND u.state = 'REFERENCED'"
                + " AND u.storage_kind = 'MYSQL_INLINE'"
                + " AND u.object_key IS NULL"
                + " AND u.object_version_id IS NULL"
                + " AND u.encryption_key_id IS NULL"
                + " AND (u.capture_state IS NULL OR u.capture_state = 'VERIFIED')"
                + " AND u.deletion_operation_ref IS NULL"
                + " ORDER BY COALESCE(r.settled_at, r.gmt_create) DESC, s.session_id DESC"
                + " LIMIT ?");
        arguments.add(limit);

        List<SessionStatisticsProjection> projections = new ArrayList<>();
        jdbc.query(sql.toString(), rs -> {
            String sessionId = rs.getString("session_id");
            String rowWorkspaceId = rs.getString("workspace_id");
            long settled = rs.getLong("settled_at");
            Long settledAt = rs.wasNull() ? null : settled;
            byte[] kindBytes = rs.getBytes("kind");
            String kind = kindBytes == null ? null : new String(kindBytes, StandardCharsets.UTF_8);
            int schemaVersion = rs.getInt("schema_version");
            long byteLength = rs.getLong("byte_length");
            String digest = rs.getString("sha256");
            byte[] inlineBytes = rs.getBytes("inline_bytes");
            SessionStatisticsProjection projection = decodeProjection(
                    sessionId, rowWorkspaceId, settledAt, kind, schemaVersion, byteLength, digest, inlineBytes);
            if (projection != null) {
                projections.add(projection);
            }
        }, arguments.toArray());
        return List.copyOf(projections);
    }

    private static SessionStatisticsProjection decodeProjection(
            String sessionId,
            String workspaceId,
            Long settledAt,
            String kind,
            int schemaVersion,
            long byteLength,
            String digest,
            byte[] inlineBytes) {
        if (kind == null || !ManagedModelDiagnostics.KINDS.contains(kind)) {
            return null;
        }
        // ma_resource.schema_version is always 1 for all ManagedModelDiagnostics.KINDS;
        // envelope inner version (1 for STATS_KIND, 2 for MAIN_KIND/HOOK_KIND) is enforced
        // by ManagedModelDiagnostics.requireBody below.
        if (schemaVersion != 1 || byteLength <= 0 || byteLength > MAX_RESOURCE_BYTES
                || inlineBytes == null || inlineBytes.length != byteLength
                || digest == null || !DigestUtils.sha256Hex(inlineBytes).equals(digest)) {
            LOG.warn("Skipping corrupt hosted_session_statistics resource for session {}", sessionId);
            return null;
        }
        JsonNode body = ManagedExtensionRecordStore.parse(new String(inlineBytes, StandardCharsets.UTF_8));
        if (body == null) {
            LOG.warn("Skipping unparseable hosted_session_statistics body for session {}", sessionId);
            return null;
        }
        try {
            ManagedModelDiagnostics.requireBody(kind, body);
        } catch (InvalidRecordException error) {
            LOG.warn("Skipping invalid hosted_session_statistics body for session {}: {}",
                    sessionId, error.getMessage());
            return null;
        }
        JsonNode statistics = body.get("statistics");
        if (statistics == null || !statistics.isObject()) {
            return null;
        }
        return new SessionStatisticsProjection(sessionId, workspaceId, settledAt, kind, statistics);
    }
}
