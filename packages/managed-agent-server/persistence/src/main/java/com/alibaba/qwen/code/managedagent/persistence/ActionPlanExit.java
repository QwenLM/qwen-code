package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.function.Function;

import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.read;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.require;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.resource;

/**
 * Checks and applies plan-exit transitions when an approval Action for {@code exit_plan_mode} is allowed.
 */
final class ActionPlanExit {
    private ActionPlanExit() {
    }

    static boolean planExit(JdbcTemplate jdbc, String tenantId, String sessionId, JsonNode options) {
        return options.path("v").asInt() == 3 && options.path("toolName").asText().equals("exit_plan_mode")
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn t JOIN ma_session s ON s.tenant_id=t.tenant_id"
                        + " AND s.session_id=t.session_id WHERE t.tenant_id=? AND t.session_id=? AND t.prompt_id=?"
                        + " AND t.is_plan_enabled=TRUE AND s.session_kind='PUBLIC' AND s.parent_session_id IS NULL",
                        Integer.class, tenantId, sessionId, options.path("turnId").asText()) == 1;
    }

    static void applyIfEligible(JdbcTemplate jdbc, String tenantId, String sessionId, String actionId,
            JsonNode body, JsonNode options, JsonNode event, Function<String, StoredResource> resources) {
        if (!"allow".equals(body.path("optionId").asText()) || !options.has("continuationRef")
                || !planExit(jdbc, tenantId, sessionId, options)) {
            return;
        }
        JsonNode input = read(new String(resource(options.path("inputRef"), "managed-tool-input", resources).bytes(),
                StandardCharsets.UTF_8));
        JsonNode request = read(input.path("payloadJson").asText());
        JsonNode continuation = read(new String(resource(options.path("continuationRef"),
                "hosted-approval-continuation", resources).bytes(), StandardCharsets.UTF_8));
        require(sessionId.equals(input.path("harnessSessionId").asText())
                && "exit_plan_mode".equals(request.path("toolName").asText())
                && request.path("input").size() == 1 && request.path("input").path("plan").isTextual()
                && !request.path("input").path("plan").asText().isBlank()
                && continuation.path("promptId").equals(options.path("turnId"))
                && continuation.path("calls").size() == 1
                && continuation.path("calls").get(0).path("call").path("name").asText().equals("exit_plan_mode")
                && continuation.path("calls").get(0).path("call").path("callId").equals(options.path("functionCallId"))
                && continuation.path("calls").get(0).path("inputRef").equals(options.path("inputRef"))
                && continuation.path("calls").get(0).path("actionId").asText().equals(actionId));
        jdbc.update("UPDATE ma_session SET is_plan_enabled=FALSE, approval_revision=approval_revision+1,"
                        + " version=version+1, gmt_modified=? WHERE tenant_id=? AND session_id=? AND is_plan_enabled=TRUE"
                        + " AND EXISTS (SELECT 1 FROM ma_turn WHERE tenant_id=? AND session_id=?"
                        + " AND prompt_id=? AND is_plan_enabled=TRUE AND status IN ('ACCEPTED','RUNNING'))",
                event.path("occurredAt").asLong(), tenantId, sessionId, tenantId, sessionId,
                options.path("turnId").asText());
    }
}
