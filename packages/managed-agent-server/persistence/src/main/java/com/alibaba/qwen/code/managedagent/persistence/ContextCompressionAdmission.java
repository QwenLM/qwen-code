package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

/**
 * Admission guard allowing manual context compression on an idle resident
 * Session or a cleanly idle-suspended Session whose sealed journal head can
 * safely resume without unsettled execution, queued work, or pending wakes.
 */
final class ContextCompressionAdmission {
    private ContextCompressionAdmission() {
    }

    static void requireIdleAndSafeToResume(AgentSessionPolicies policies, SessionRecord session) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        JdbcTemplate jdbc = policies.jdbc;
        if (policies.hasOpenOperation(tenantId, sessionId)
                || policies.hasActiveTurn(tenantId, sessionId)
                || policies.hasDecidableAction(session)
                || UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")
                || hasQueuedUserMessage(jdbc, tenantId, sessionId)
                || !jdbc.queryForList("SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND domain IN ('hook_execution', 'history_maintenance')"
                        + " AND settled_at IS NULL LIMIT 1", tenantId, sessionId).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND status = 'RECOVERY_BLOCKED' LIMIT 1", tenantId, sessionId).isEmpty()
                || !headAdmitsCompression(policies, session)) {
            throw new ManagedAgentException(409, "session_context_busy",
                    "The Session has an active Turn, approval, Hook, recovery or context operation.");
        }
    }

    private static boolean hasQueuedUserMessage(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " AND state IN ('queued', 'claimed', 'recovery_blocked') LIMIT 1",
                tenantId, sessionId).isEmpty();
    }

    private static boolean headAdmitsCompression(AgentSessionPolicies policies, SessionRecord session) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        JdbcTemplate jdbc = policies.jdbc;
        List<HeadState> heads = jdbc.query(
                "SELECT state, recovery_status, phase, activation_phase, journal_revision,"
                        + " activation_head_revision, is_wake_pending, wake_head_revision,"
                        + " wake_seal_revision, wake_seal_background,"
                        + " wake_seal_parked_prompt_id, wake_seal_parked_until,"
                        + " wake_seal_parked_approval_revision, wake_seal_parked_owner"
                        + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION'",
                (row, index) -> new HeadState(
                        row.getString("state"),
                        row.getString("recovery_status"),
                        row.getString("phase"),
                        row.getString("activation_phase"),
                        row.getObject("journal_revision", Long.class),
                        row.getObject("activation_head_revision", Long.class),
                        row.getInt("is_wake_pending") != 0,
                        row.getObject("wake_head_revision", Long.class),
                        row.getObject("wake_seal_revision", Long.class),
                        row.getInt("wake_seal_background") != 0,
                        row.getString("wake_seal_parked_prompt_id"),
                        row.getObject("wake_seal_parked_until", Long.class),
                        row.getObject("wake_seal_parked_approval_revision", Long.class),
                        row.getString("wake_seal_parked_owner")),
                tenantId, sessionId);
        if (heads.isEmpty()) {
            return session.harnessBootId() == null && session.harnessEventEpoch() == null;
        }
        if (heads.size() != 1) {
            return false;
        }
        HeadState head = heads.getFirst();
        if (!"READY".equals(head.recoveryStatus()) || !"OPEN".equals(head.phase())) {
            return false;
        }
        if ("ACTIVE".equals(head.state())) {
            return true;
        }
        if (!"SEALED".equals(head.state())) {
            return false;
        }
        if (!"released".equals(head.activationPhase())
                || head.journalRevision() == null
                || !head.journalRevision().equals(head.activationHeadRevision())
                || head.wakeSealBackground()
                || head.parkedPromptId() != null
                || head.parkedUntil() != null
                || head.parkedApprovalRevision() != null
                || head.parkedOwner() != null
                || head.wakePending()
                || !head.journalRevision().equals(head.wakeHeadRevision())
                || (head.wakeSealRevision() != null
                        && !head.journalRevision().equals(head.wakeSealRevision()))) {
            return false;
        }
        if (policies.hasRetainedRuntimeSession(tenantId, sessionId)
                || JdbcRuntimeStageStore.hasWakeWorthyRow(jdbc,
                        ManagedSessionStore.sessionScopeKey(tenantId, sessionId))) {
            return false;
        }
        return !hasUnsettledSealedWork(jdbc, tenantId, sessionId);
    }

    private static boolean hasUnsettledSealedWork(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND (runtime_state IS NOT NULL"
                        + " OR (domain IN ('child_run', 'monitor_run') AND settled_at IS NULL)))"
                        + " OR EXISTS(SELECT 1 FROM ma_resource_ref r JOIN ma_resource m"
                        + " ON m.tenant_id = r.tenant_id AND m.session_id = r.session_id"
                        + " AND m.resource_id = r.resource_id WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.owner_kind = 'HOSTED_CLEANUP' AND m.state = 'REFERENCED')",
                Boolean.class, tenantId, sessionId, tenantId, sessionId));
    }

    private record HeadState(
            String state,
            String recoveryStatus,
            String phase,
            String activationPhase,
            Long journalRevision,
            Long activationHeadRevision,
            boolean wakePending,
            Long wakeHeadRevision,
            Long wakeSealRevision,
            boolean wakeSealBackground,
            String parkedPromptId,
            Long parkedUntil,
            Long parkedApprovalRevision,
            String parkedOwner) {
    }
}
