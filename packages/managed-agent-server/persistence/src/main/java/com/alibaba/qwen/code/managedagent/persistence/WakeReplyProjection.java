package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore.PublicEventWrite;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Pattern;

/**
 * Publishes the replies of Turns that the Harness starts itself. Such a Turn has no ma_turn row and
 * no event ingest, so its public events are written here, in the journal commit that stores the reply.
 */
final class WakeReplyProjection {
    // Every prompt the control plane submits is a bare UUID, and no Turn the Harness starts is.
    private static final Pattern PROMPT_ID = Pattern.compile("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}");

    private final JdbcTemplate jdbc;
    private final EventProjectionStore events;

    WakeReplyProjection(JdbcTemplate jdbc, EventProjectionStore events) {
        this.jdbc = jdbc;
        this.events = events;
    }

    void apply(String tenantId, String sessionId, List<JsonNode> records,
            Function<String, StoredResource> resources) {
        if (events == null) {
            return;
        }
        for (JsonNode record : records) {
            if (record == null) {
                continue;
            }
            JsonNode event = record.path("managedSession");
            String kind = event.path("kind").asText();
            if ("message.committed".equals(kind)) {
                reply(tenantId, sessionId, event.path("payload"), resources);
            } else if ("turn.settled".equals(kind)) {
                settle(tenantId, sessionId, event.path("payload"));
            }
        }
    }

    /** The public Turn ID of a Turn the Harness started; its own ID can exceed the 64-character column. */
    static String publicTurnId(String turnId) {
        return "wake_" + DigestUtils.sha256Hex(turnId).substring(0, 32);
    }

    private void reply(String tenantId, String sessionId, JsonNode payload,
            Function<String, StoredResource> resources) {
        // With diagnostics this commit has already read the body, an external one before its transaction.
        if (!"assistant".equals(payload.path("role").asText()) || !payload.hasNonNull("diagnosticsRef")) {
            return;
        }
        JsonNode message = ManagedActivityDiagnosticProjection.message(payload.path("contentRef"), resources);
        String source = message.path("hostedWakeSource").asText();
        String text = visibleText(message);
        if (source.isEmpty() || text.isBlank() || !isPublic(tenantId, sessionId)) {
            return;
        }
        String turnId = publicTurnId(message.path("daemonPromptId").asText());
        boolean started = isStarted(tenantId, sessionId, turnId);
        List<PublicEventWrite> writes = new ArrayList<>();
        if (!started) {
            writes.add(new PublicEventWrite(turnId, "turn.started",
                    Map.of("turnId", turnId, "source", source), false, startedKey(turnId)));
        }
        writes.add(new PublicEventWrite(turnId, "item.output_text.delta",
                Map.of("itemId", EventIdentity.assistantItemId(turnId),
                        "contentPartId", "part_" + turnId + "_output_text",
                        "text", started ? "\n\n" + text : text),
                false, turnId + ":message:" + payload.path("messageId").asText()));
        events.appendPublicEventsIfAbsent(tenantId, sessionId, writes);
    }

    private void settle(String tenantId, String sessionId, JsonNode payload) {
        String journalTurnId = payload.path("turnId").asText();
        if (PROMPT_ID.matcher(journalTurnId).matches()) {
            return;
        }
        String turnId = publicTurnId(journalTurnId);
        if (!isStarted(tenantId, sessionId, turnId)) {
            return;
        }
        String stopReason = payload.path("stopReason").asText("end_turn");
        String outcome = payload.path("outcome").asText();
        boolean failed = !"completed".equals(outcome) && !"cancelled".equals(outcome);
        events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                failed ? "turn.failed" : "turn." + outcome,
                failed ? Map.of("code", "background_turn_failed", "message", "The background Turn failed.")
                        : Map.of("stopReason", stopReason),
                true, turnId + ":settled");
    }

    private static String visibleText(JsonNode message) {
        StringBuilder text = new StringBuilder();
        for (JsonNode part : message.path("message").path("parts")) {
            if (!part.path("thought").asBoolean(false)) {
                text.append(part.path("text").asText(""));
            }
        }
        return text.toString();
    }

    private static String startedKey(String turnId) {
        return turnId + ":started";
    }

    private boolean isPublic(String tenantId, String sessionId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                        + " AND session_kind = 'PUBLIC' AND status <> 'IMPORTING'",
                Integer.class, tenantId, sessionId).isEmpty();
    }

    private boolean isStarted(String tenantId, String sessionId, String turnId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ? AND source_key = ?",
                Integer.class, tenantId, sessionId, startedKey(turnId)).isEmpty();
    }
}
