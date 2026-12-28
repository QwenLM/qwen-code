package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/** Evaluates Plan mode eligibility and policy-change runtime gates for Sessions. */
final class SessionPlanMode {
    private SessionPlanMode() {
    }

    static boolean supportsPlanMode(AgentSessionQueries sessionQueries, SessionRecord session) {
        if (!isPlanModeEligibleShape(session)) {
            return false;
        }
        Map<String, SessionLineage> lineages = sessionQueries.findChildLineages(
                session.tenantId(), List.of(session.sessionId()));
        return !lineages.containsKey(session.sessionId());
    }

    static Set<String> planModeSupportedSessions(String tenantId, List<SessionRecord> sessions,
            Map<String, SessionLineage> childLineages) {
        return sessions.stream()
                .filter(session -> tenantId.equals(session.tenantId()))
                .filter(SessionPlanMode::isPlanModeEligibleShape)
                .filter(session -> !childLineages.containsKey(session.sessionId()))
                .map(SessionRecord::sessionId)
                .collect(Collectors.toUnmodifiableSet());
    }

    static boolean isPlanModeEligibleProfile(String toolProfile) {
        return WorkspaceToolProfiles.FILES.equals(toolProfile)
                || WorkspaceToolProfiles.isPublicShell(toolProfile);
    }

    /**
     * Policy and Plan changes do not alter a worker's immutable cwd/context,
     * so idle {@code READY} durable Hook/MCP owners do not block them; active
     * Turn runtimes, user shells, and acquiring/releasing owners still block.
     */
    static boolean hasBlockingRuntimeSession(JdbcTemplate jdbc, String tenantId,
            String sessionId, boolean allowActivationHookOwners) {
        String allowedOwners = allowActivationHookOwners
                ? "runtime_session_id LIKE 'mcp-%' OR runtime_session_id LIKE 'extensions-components-%'"
                        + " OR runtime_session_id LIKE 'hooks-activation-%'"
                : "runtime_session_id LIKE 'mcp-%' OR runtime_session_id LIKE 'extensions-components-%'";
        return !jdbc.queryForList("SELECT runtime_session_id FROM ma_runtime_session"
                + " WHERE tenant_id = ? AND harness_session_id = ?"
                + " AND session_state <> 'RELEASED'"
                + " AND NOT (session_state = 'READY' AND (" + allowedOwners + ")) LIMIT 1",
                tenantId, sessionId).isEmpty();
    }

    private static boolean isPlanModeEligibleShape(SessionRecord session) {
        return isPlanModeEligibleProfile(session.toolProfile())
                && WorkspaceToolProfiles.supportsApprovalSelection(session);
    }
}
