package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

/**
 * Admission predicate allowing approval-policy changes on a cleanly
 * idle-suspended Session whose journal head is {@code SEALED} with no
 * unsettled execution, background hold, or parked Action.
 */
final class IdleSuspendedApprovalAdmission {
    private IdleSuspendedApprovalAdmission() {
    }

    static boolean matches(AgentSessionPolicies policies, SessionRecord session) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        JdbcTemplate jdbc = policies.jdbc;
        List<HeadState> heads = jdbc.query(
                "SELECT state, recovery_status, activation_phase, journal_revision,"
                        + " activation_head_revision, is_wake_pending, wake_head_revision,"
                        + " wake_seal_revision, wake_seal_background,"
                        + " wake_seal_parked_prompt_id, wake_seal_parked_until,"
                        + " wake_seal_parked_approval_revision, wake_seal_parked_owner"
                        + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION'",
                (row, index) -> new HeadState(
                        row.getString("state"),
                        row.getString("recovery_status"),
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
        if (heads.size() != 1) {
            return false;
        }
        HeadState head = heads.getFirst();
        if (!"SEALED".equals(head.state())
                || !"READY".equals(head.recoveryStatus())
                || !"released".equals(head.activationPhase())
                || head.journalRevision() == null
                || !head.journalRevision().equals(head.activationHeadRevision())
                || head.wakeSealBackground()
                || head.parkedPromptId() != null
                || head.parkedUntil() != null
                || head.parkedApprovalRevision() != null
                || head.parkedOwner() != null) {
            return false;
        }
        boolean wakeProven = !head.wakePending()
                && head.journalRevision().equals(head.wakeHeadRevision());
        boolean sealStamped = head.journalRevision().equals(head.wakeSealRevision());
        if (!wakeProven && !sealStamped) {
            return false;
        }
        if (policies.hasActiveTurn(tenantId, sessionId)
                || policies.hasDecidableAction(session)
                || policies.hasOpenOperation(tenantId, sessionId)
                || SessionPlanMode.hasBlockingRuntimeSession(jdbc, tenantId, sessionId, false)
                || UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")
                || JdbcRuntimeStageStore.hasWakeWorthyRow(jdbc,
                        ManagedSessionStore.sessionScopeKey(tenantId, sessionId))) {
            return false;
        }
        return !hasUnsettledWork(jdbc, tenantId, sessionId);
    }

    private static boolean hasUnsettledWork(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND runtime_state IS NOT NULL)"
                        + " OR EXISTS(SELECT 1 FROM ma_resource_ref r JOIN ma_resource m"
                        + " ON m.tenant_id = r.tenant_id AND m.session_id = r.session_id"
                        + " AND m.resource_id = r.resource_id WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.owner_kind = 'HOSTED_CLEANUP' AND m.state = 'REFERENCED')"
                        + " OR EXISTS(SELECT 1 FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND state IN ('queued', 'claimed', 'recovery_blocked'))",
                Boolean.class, tenantId, sessionId, tenantId, sessionId, tenantId, sessionId));
    }

    private record HeadState(
            String state,
            String recoveryStatus,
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
