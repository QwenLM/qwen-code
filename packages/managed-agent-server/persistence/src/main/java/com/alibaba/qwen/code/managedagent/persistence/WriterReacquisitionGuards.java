package com.alibaba.qwen.code.managedagent.persistence;

import org.springframework.jdbc.core.JdbcTemplate;

final class WriterReacquisitionGuards {
    private WriterReacquisitionGuards() {
    }

    // Head rows are never deleted and only turn from HARNESS into
    // MANAGED_SESSION, so a MANAGED_SESSION head read before any lock stays.
    static boolean canSkip(JdbcTemplate jdbc, String tenantId, String sessionId, String workspaceId) {
        if (jdbc.queryForList("SELECT 1 FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'", tenantId, sessionId).isEmpty()) {
            return false;
        }
        String storage = WorkspaceMigrationAdmission.sessionStorage(jdbc, tenantId, sessionId, workspaceId);
        return storage == null || jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                + " AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')", tenantId, storage).isEmpty();
    }
}
