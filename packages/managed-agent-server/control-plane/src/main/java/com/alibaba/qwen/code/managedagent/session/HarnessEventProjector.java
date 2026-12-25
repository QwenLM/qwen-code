package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

@Component
public class HarnessEventProjector {
    private static final Pattern SAFE_ERROR_CODE = Pattern.compile(
            "^[A-Za-z0-9._:-]{1,128}$");

    public ProjectedEvent project(SourceEvent event, String turnId) {
        if ("turn_complete".equals(event.type())) {
            Map<String, Object> data = object(event.data());
            String stopReason = string(data.get("stopReason"));
            boolean cancelled = stopReason != null
                    && stopReason.toLowerCase(Locale.ROOT).contains("cancel");
            String type = cancelled ? "turn.cancelled" : "turn.completed";
            String status = cancelled ? "CANCELLED" : "COMPLETED";
            Map<String, Object> terminal = new LinkedHashMap<>();
            if (stopReason != null) {
                terminal.put("stopReason", stopReason);
            }
            putUsage(data, terminal);
            return new ProjectedEvent(type, Map.copyOf(terminal),
                    true, status, null, null);
        }
        if ("turn_error".equals(event.type())) {
            Map<String, Object> data = object(event.data());
            String sourceCode = string(data.get("code"));
            String code = sourceCode != null
                    && SAFE_ERROR_CODE.matcher(sourceCode).matches()
                            ? sourceCode : "hosted_harness_error";
            String message = switch (code) {
                case "hosted_turn_limit_exceeded" ->
                        "The Hosted Harness Turn reached its configured model round limit.";
                case "hosted_turn_deadline_exceeded" ->
                        "The Hosted Harness Turn exceeded its deadline.";
                case "model_payment_required" ->
                        "Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.";
                case "model_authentication_failed" ->
                        "Model API authentication failed (HTTP 401). Check the configured provider credentials.";
                case "model_access_denied" ->
                        "Model API access denied (HTTP 403). Check the provider account and model permissions.";
                case "model_request_timeout" ->
                        "The model API request timed out. Try again later.";
                case "model_rate_limited" ->
                        "Model API rate limit exceeded (HTTP 429). Wait and try again later.";
                case "model_request_rejected" ->
                        "The model API rejected the request. Check the model configuration and input.";
                case "model_service_unavailable" ->
                        "The model API service is unavailable. Try again later.";
                case "model_request_failed" ->
                        "Model API request failed. Check the server logs for this session before retrying.";
                default -> "The Hosted Harness Turn failed.";
            };
            Map<String, Object> terminal = new LinkedHashMap<>();
            terminal.put("code", code);
            terminal.put("message", message);
            putUsage(data, terminal);
            return new ProjectedEvent("turn.failed", Map.copyOf(terminal),
                    true, "FAILED", code, message);
        }
        Map<String, Object> data = object(event.data());
        if ("user_message_consumed".equals(event.type())) {
            String id = string(data.get("messageId"));
            if (id == null || !id.startsWith("umsg_")) {
                return null;
            }
            List<Map<String, Object>> input = new ArrayList<>();
            if (data.get("parts") instanceof List<?> parts) {
                for (Object part : parts) {
                    String text = string(object(part).get("text"));
                    if (text != null) {
                        input.add(Map.of("type", "text", "text", text));
                    }
                }
            }
            return new ProjectedEvent("item.input.added", Map.of("itemId", id, "input", input), false, null, null, null);
        }
        Map<String, Object> update = object(data.get("update"));
        String kind = string(update.get("sessionUpdate"));
        if (!"session_update".equals(event.type())
                && !("managed_journal_event".equals(event.type())
                        && "tool_call_update".equals(kind))) {
            return null;
        }
        if ("agent_message_chunk".equals(kind)) {
            return textEvent("item.output_text.delta", "output_text",
                    update, turnId);
        }
        if ("agent_thought_chunk".equals(kind)) {
            return textEvent("item.reasoning.delta", "reasoning",
                    update, turnId);
        }
        if ("tool_call".equals(kind)
                || "tool_call_update".equals(kind)) {
            return new ProjectedEvent("item.tool_call.updated",
                    safeToolData(update, turnId, event.id(),
                            "managed_journal_event".equals(event.type())), false, null,
                    null, null);
        }
        return null;
    }

    private static void putUsage(Map<String, Object> source, Map<String, Object> target) {
        Map<String, Object> reported = object(source.get("usage"));
        Map<String, Object> usage = new LinkedHashMap<>();
        for (String field : List.of("inputTokens", "outputTokens", "cachedReadTokens")) {
            if ((reported.get(field) instanceof Integer || reported.get(field) instanceof Long)
                    && ((Number) reported.get(field)).longValue() >= 0L) {
                usage.put(field, reported.get(field));
            }
        }
        if (usage.containsKey("inputTokens") && usage.containsKey("outputTokens")) {
            target.put("usage", Map.copyOf(usage));
        }
    }

    private static ProjectedEvent textEvent(String type, String partType,
            Map<String, Object> update, String turnId) {
        Map<String, Object> content = object(update.get("content"));
        String text = string(content.get("text"));
        if (text == null || text.isEmpty()) {
            return null;
        }
        return new ProjectedEvent(type, Map.of(
                "itemId", "item_" + turnId + "_assistant",
                "contentPartId", "part_" + turnId + "_" + partType,
                "text", text), false, null, null, null);
    }

    private static Map<String, Object> safeToolData(
            Map<String, Object> update, String turnId, Long sourceId, boolean committed) {
        Map<String, Object> safe = new LinkedHashMap<>();
        safe.put("kind", string(update.get("sessionUpdate")));
        copyScalar(update, safe, "toolCallId");
        copyScalar(update, safe, "callId");
        copyScalar(update, safe, "title");
        if (update.get("_meta") instanceof Map<?, ?> meta
                && meta.get("titleIsMachine") instanceof Boolean titleIsMachine) {
            safe.put("titleIsMachine", titleIsMachine);
        }
        copyScalar(update, safe, "status");
        copyScalar(update, safe, "name");
        if (committed && "todo_write".equals(update.get("name"))
                && "completed".equals(update.get("status"))
                && update.get("todoSnapshot") instanceof String snapshot
                && snapshot.getBytes(StandardCharsets.UTF_8).length <= 16 * 1024) {
            safe.put("todoSnapshot", snapshot);
        }
        if (sourceId != null && sourceId > 0) {
            safe.put("sourceSequence", sourceId);
        }
        String callId = string(update.get("toolCallId"));
        if (callId == null) {
            callId = string(update.get("callId"));
        }
        // EventIdentity.toolCallItemId is the version-1 rule the stored
        // event and the published tool result share; only the no-id fallback
        // diverges, to a separator that no "turnId:callId" can spell.
        safe.put("itemId", callId == null
                ? "item_tool_" + UUID.nameUUIDFromBytes(
                        (turnId + "#source:" + sourceId)
                                .getBytes(StandardCharsets.UTF_8))
                : EventIdentity.toolCallItemId(turnId, callId));
        return Map.copyOf(safe);
    }

    private static void copyScalar(Map<String, Object> source,
            Map<String, Object> target, String key) {
        Object value = source.get(key);
        if (value instanceof String || value instanceof Number
                || value instanceof Boolean) {
            target.put(key, value);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : Map.of();
    }

    private static String string(Object value) {
        return value instanceof String ? (String) value : null;
    }
}
