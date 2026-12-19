package com.alibaba.qwen.code.managedagent.contracts.status;

import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.TenantQuota;

import java.util.Optional;

/** Persistence boundary for per-tenant status quota configurations ({@code ma_tenant_quota}). */
public interface TenantQuotaStore {
    int DEFAULT_MAX_ACTIVE_SESSIONS = 100;
    int DEFAULT_MAX_CONCURRENT_TURNS = 32;
    int DEFAULT_MAX_WORKSPACES = 50;
    long DEFAULT_MAX_STORAGE_BYTES = 10L * 1024L * 1024L * 1024L;

    Optional<TenantQuota> findByTenant(String tenantId);

    TenantQuota getOrDefault(String tenantId);

    TenantQuota upsert(
            String tenantId,
            int maxActiveSessions,
            int maxConcurrentTurns,
            int maxWorkspaces,
            long maxStorageBytes);
}
