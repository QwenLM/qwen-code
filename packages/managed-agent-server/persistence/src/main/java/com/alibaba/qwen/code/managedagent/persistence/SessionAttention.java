package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Attention;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

final class SessionAttention {
    private static final Logger LOG = LoggerFactory.getLogger(SessionAttention.class);

    private SessionAttention() { }

    static Map<String, Attention> query(JdbcTemplate jdbc, String tenantId, String actorId,
            List<String> visibleIds, long now) {
        if (visibleIds.isEmpty() || StringUtils.isBlank(actorId)) {
            return Map.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(actorId);
        args.addAll(visibleIds);
        Map<String, Attention> result = new HashMap<>();
        // A response reserves its decision before the journal settles the requested row.
        jdbc.query("SELECT s.session_id, r.options_json FROM ma_session s"
                + " LEFT JOIN ma_session_record r ON r.tenant_id=s.tenant_id AND r.session_id=s.session_id"
                + " AND r.workspace_id=s.workspace_id AND r.record_kind='ACTION' AND r.state='requested'"
                + " AND NOT EXISTS (SELECT 1 FROM ma_request_receipt d WHERE d.namespace='ACTION_DECISION'"
                + " AND d.tenant_id=r.tenant_id AND d.session_id=r.session_id AND d.action_id=r.action_id"
                + " AND d.action_version=r.action_version)"
                + " WHERE s.tenant_id=? AND COALESCE(s.owner_actor_key,s.creator_actor_key)=?"
                + " AND s.session_kind='PUBLIC' AND s.parent_session_id IS NULL AND s.deleted_at IS NULL"
                + " AND s.workspace_id IS NOT NULL AND s.session_id IN (" + AgentStoreRows.placeholders(visibleIds.size()) + ")",
                row -> {
                    String id = row.getString(1);
                    Attention flags = result.computeIfAbsent(id, ignored -> new Attention(false, false));
                    String raw = row.getString(2);
                    if (raw == null) {
                        return;
                    }
                    JsonNode options;
                    try {
                        options = ManagedActionJournalValidation.read(raw);
                    } catch (ManagedAgentException invalid) {
                        LOG.warn("Skipping invalid pending action options for session {} in attention query: {}",
                                id, invalid.getCode());
                        return;
                    }
                    if (now < options.path("expiresAt").asLong()) {
                        result.put(id, new Attention(flags.approval() || options.path("v").asInt() == 3,
                                flags.question() || ManagedUserQuestions.isQuestion(options)));
                    }
                }, args.toArray());
        return result;
    }
}
