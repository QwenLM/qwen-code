package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Evaluates Plan mode eligibility for single Sessions or pages in bounded batch queries. */
final class SessionPlanMode {
    private SessionPlanMode() {
    }

    static boolean supportsPlanMode(AgentSessionQueries sessionQueries,
            JdbcManagedAgentDefinitionStore definitions, JdbcTemplate jdbc, SessionRecord session) {
        return planModeSupportedSessions(sessionQueries, definitions, jdbc, List.of(session))
                .contains(session.sessionId());
    }

    static Set<String> planModeSupportedSessions(AgentSessionQueries sessionQueries,
            JdbcManagedAgentDefinitionStore definitions, JdbcTemplate jdbc, List<SessionRecord> sessions) {
        if (sessions.isEmpty()) {
            return Set.of();
        }
        Map<String, List<SessionRecord>> byTenant = new LinkedHashMap<>();
        for (SessionRecord session : sessions) {
            if (isPlanModeEligibleShape(session)) {
                byTenant.computeIfAbsent(session.tenantId(), ignored -> new ArrayList<>()).add(session);
            }
        }
        if (byTenant.isEmpty()) {
            return Set.of();
        }
        Set<String> supported = new HashSet<>();
        for (Map.Entry<String, List<SessionRecord>> entry : byTenant.entrySet()) {
            String tenantId = entry.getKey();
            List<SessionRecord> group = entry.getValue();
            List<String> groupIds = group.stream().map(SessionRecord::sessionId).toList();
            Map<String, StoreModels.SessionLineage> lineages = sessionQueries.findChildLineages(tenantId, groupIds);
            List<SessionRecord> roots = group.stream()
                    .filter(session -> !lineages.containsKey(session.sessionId()))
                    .toList();
            if (roots.isEmpty()) {
                continue;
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
        }
        return Set.copyOf(supported);
    }

    private static boolean isPlanModeEligibleShape(SessionRecord session) {
        return (WorkspaceToolProfiles.FILES.equals(session.toolProfile())
                || WorkspaceToolProfiles.isPublicShell(session.toolProfile()))
                && WorkspaceToolProfiles.supportsApprovalSelection(session);
    }
}
