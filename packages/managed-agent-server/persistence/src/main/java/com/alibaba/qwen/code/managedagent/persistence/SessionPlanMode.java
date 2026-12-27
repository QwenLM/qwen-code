package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Evaluates Plan mode eligibility for single Sessions or pages in bounded batch queries. */
final class SessionPlanMode {
    private SessionPlanMode() {
    }

    static boolean supportsPlanMode(AgentSessionQueries sessionQueries,
            JdbcManagedAgentDefinitionStore definitions, JdbcTemplate jdbc, SessionRecord session) {
        if (!isPlanModeEligibleShape(session)) {
            return false;
        }
        Map<String, SessionLineage> lineages = sessionQueries.findChildLineages(
                session.tenantId(), List.of(session.sessionId()));
        return planModeSupportedSessions(definitions, jdbc,
                session.tenantId(), List.of(session), lineages).contains(session.sessionId());
    }

    static Set<String> planModeSupportedSessions(JdbcManagedAgentDefinitionStore definitions,
            JdbcTemplate jdbc, String tenantId, List<SessionRecord> sessions,
            Map<String, SessionLineage> childLineages) {
        List<SessionRecord> eligible = sessions.stream()
                .filter(session -> tenantId.equals(session.tenantId()))
                .filter(SessionPlanMode::isPlanModeEligibleShape)
                .toList();
        if (eligible.isEmpty()) {
            return Set.of();
        }
        List<SessionRecord> roots = eligible.stream()
                .filter(session -> !childLineages.containsKey(session.sessionId()))
                .toList();
        if (roots.isEmpty()) {
            return Set.of();
        }
        List<SessionRecord> definedRoots = roots.stream()
                .filter(session -> session.agentDefinitionDigest() != null)
                .toList();
        Map<String, Map<String, Object>> pinned = Map.of();
        if (!definedRoots.isEmpty()) {
            if (definitions == null) {
                throw ManagedAgentDefinitionStore.notFound();
            }
            pinned = definitions.pinnedContents(tenantId, definedRoots);
        }
        List<String> rootIds = roots.stream().map(SessionRecord::sessionId).toList();
        Set<String> withMcpSettings = ManagedMcpSettings.sessionsWithSettings(jdbc, tenantId, rootIds);
        Set<String> supported = new HashSet<>();
        for (SessionRecord root : roots) {
            if (withMcpSettings.contains(root.sessionId())) {
                continue;
            }
            if (root.agentDefinitionDigest() != null) {
                Map<String, Object> content = pinned.get(root.sessionId());
                if (!AgentDefinitionExtensions.mcpServers(
                        content.get("mcp_servers"), root.toolProfile()).isEmpty()
                        || content.containsKey("hook_catalog")) {
                    continue;
                }
            }
            supported.add(root.sessionId());
        }
        return Set.copyOf(supported);
    }

    private static boolean isPlanModeEligibleShape(SessionRecord session) {
        return (WorkspaceToolProfiles.FILES.equals(session.toolProfile())
                || WorkspaceToolProfiles.isPublicShell(session.toolProfile()))
                && WorkspaceToolProfiles.supportsApprovalSelection(session);
    }
}
