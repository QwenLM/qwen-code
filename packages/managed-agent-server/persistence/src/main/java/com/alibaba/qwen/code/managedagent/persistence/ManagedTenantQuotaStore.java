package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.TenantQuota;
import com.alibaba.qwen.code.managedagent.contracts.status.TenantQuotaStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

/** JDBC persistence for per-tenant status quotas ({@code ma_tenant_quota}). */
@Repository
public class ManagedTenantQuotaStore implements TenantQuotaStore {
    private static final RowMapper<TenantQuota> ROW_MAPPER = (rs, rowNum) ->
            new TenantQuota(
                    rs.getString("tenant_id"),
                    rs.getInt("max_active_sessions"),
                    rs.getInt("max_concurrent_turns"),
                    rs.getInt("max_workspaces"),
                    rs.getLong("max_storage_bytes"),
                    rs.getLong("gmt_create"),
                    rs.getLong("gmt_modified"));

    private final JdbcTemplate jdbc;

    public ManagedTenantQuotaStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public Optional<TenantQuota> findByTenant(String tenantId) {
        List<TenantQuota> rows = jdbc.query(
                "SELECT tenant_id, max_active_sessions, max_concurrent_turns,"
                        + " max_workspaces, max_storage_bytes, gmt_create, gmt_modified"
                        + " FROM ma_tenant_quota WHERE tenant_id = ?",
                ROW_MAPPER,
                tenantId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public TenantQuota getOrDefault(String tenantId) {
        return findByTenant(tenantId).orElseGet(() -> new TenantQuota(
                tenantId,
                DEFAULT_MAX_ACTIVE_SESSIONS,
                DEFAULT_MAX_CONCURRENT_TURNS,
                DEFAULT_MAX_WORKSPACES,
                DEFAULT_MAX_STORAGE_BYTES,
                0L,
                0L));
    }

    @Override
    public TenantQuota upsert(
            String tenantId,
            int maxActiveSessions,
            int maxConcurrentTurns,
            int maxWorkspaces,
            long maxStorageBytes) {
        long now = databaseNow();
        int updated = jdbc.update(
                "UPDATE ma_tenant_quota SET max_active_sessions = ?,"
                        + " max_concurrent_turns = ?, max_workspaces = ?,"
                        + " max_storage_bytes = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ?",
                maxActiveSessions,
                maxConcurrentTurns,
                maxWorkspaces,
                maxStorageBytes,
                now,
                tenantId);
        if (updated == 0) {
            try {
                jdbc.update(
                        "INSERT INTO ma_tenant_quota (tenant_id, max_active_sessions,"
                                + " max_concurrent_turns, max_workspaces,"
                                + " max_storage_bytes, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, ?, ?, ?, ?)",
                        tenantId,
                        maxActiveSessions,
                        maxConcurrentTurns,
                        maxWorkspaces,
                        maxStorageBytes,
                        now,
                        now);
            } catch (DuplicateKeyException concurrentInsert) {
                jdbc.update(
                        "UPDATE ma_tenant_quota SET max_active_sessions = ?,"
                                + " max_concurrent_turns = ?, max_workspaces = ?,"
                                + " max_storage_bytes = ?, gmt_modified = ?"
                                + " WHERE tenant_id = ?",
                        maxActiveSessions,
                        maxConcurrentTurns,
                        maxWorkspaces,
                        maxStorageBytes,
                        now,
                        tenantId);
            }
        }
        return findByTenant(tenantId).orElseThrow();
    }

    private long databaseNow() {
        Long value = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        return value == null ? System.currentTimeMillis() : value;
    }
}
