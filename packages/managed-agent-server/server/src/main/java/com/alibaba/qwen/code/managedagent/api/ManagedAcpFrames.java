package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItem;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.NullNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

final class ManagedAcpFrames {
    private ManagedAcpFrames() {
    }

    static ObjectNode object() {
        return JsonNodeFactory.instance.objectNode();
    }

    static ObjectNode result(JsonNode id, JsonNode result) {
        ObjectNode frame = object().put("jsonrpc", "2.0");
        frame.set("id", id);
        frame.set("result", result);
        return frame;
    }

    static ObjectNode error(JsonNode id, int code, String message) {
        ObjectNode frame = object().put("jsonrpc", "2.0");
        frame.set("id", id == null ? NullNode.instance : id);
        frame.putObject("error").put("code", code).put("message", message);
        return frame;
    }

    private static ObjectNode method(String method, ObjectNode params) {
        ObjectNode frame = object().put("jsonrpc", "2.0").put("method", method);
        frame.set("params", params);
        return frame;
    }

    static ObjectNode permission(String sessionId, String rpcId, String toolId, JsonNode action) {
        ObjectNode params = object().put("sessionId", sessionId);
        ObjectNode call = params.putObject("toolCall").put("toolCallId", toolId)
                .put("title", action.path("toolName").asText("Tool"));
        JsonNode preview = action.path("inputPreview");
        if (preview.path("text").isTextual()) {
            String text = preview.path("text").asText();
            call.putArray("content").addObject().put("type", "content")
                    .putObject("content").put("type", "text")
                    .put("text", preview.path("truncated").asBoolean() ? text + "\n[Preview truncated]" : text);
        }
        var options = params.putArray("options");
        for (JsonNode option : action.path("options")) {
            String id = option.path("id").asText();
            options.addObject().put("optionId", id).put("name", option.path("label").asText())
                    .put("kind", "allow".equals(id) ? "allow_once" : "reject_once");
        }
        return method("session/request_permission", params).put("id", rpcId);
    }

    static ObjectNode adoptedTurnSettled(String sessionId, String status, String stopReason) {
        ObjectNode notice = object().put("sessionUpdate", "notice");
        ObjectNode settled = notice.putObject("_meta").putObject("qwen").putObject("adoptedTurnSettled")
                .put("status", status);
        if (stopReason != null) {
            settled.put("stopReason", stopReason);
        }
        return update(sessionId, notice);
    }

    static ObjectNode loadResult(boolean activeTurn) {
        ObjectNode result = object();
        if (activeTurn) {
            result.putObject("_meta").putObject("qwen").put("activeTurn", true);
        }
        return result;
    }

    private static ObjectNode update(String sessionId, ObjectNode update) {
        ObjectNode params = object().put("sessionId", sessionId);
        params.set("update", update);
        return method("session/update", params);
    }

    private static ObjectNode chunk(String sessionId, String kind, String messageId, String text) {
        ObjectNode body = object().put("sessionUpdate", kind).put("messageId", messageId);
        body.putObject("content").put("type", "text").put("text", text);
        return update(sessionId, body);
    }

    static void event(PublicEvent event, boolean notices, Set<String> seenTools, Consumer<JsonNode> send) {
        String sessionId = event.sessionId();
        switch (event.type()) {
            case "item.output_text.delta", "item.reasoning.delta" -> {
                if (event.itemId() != null && event.data().get("text") instanceof String text && !text.isEmpty()) {
                    send.accept(chunk(sessionId, "item.reasoning.delta".equals(event.type())
                            ? "agent_thought_chunk" : "agent_message_chunk", event.itemId(), text));
                }
            }
            case "item.tool_call.updated", "item.tool_result.updated" -> {
                if (event.itemId() != null) {
                    tool(sessionId, event.itemId(), title(event.data()), status(event.data().get("status")), seenTools, send);
                }
            }
            case "environment.provisioning", "environment.ready" -> {
                if (notices) {
                    send.accept(update(sessionId, object().put("sessionUpdate", "notice").put("severity", "info")
                            .put("title", "environment.ready".equals(event.type())
                                    ? "Environment ready" : "Preparing environment")));
                }
            }
            default -> {
                return;
            }
        }
    }

    static void item(PublicItem item, Set<String> seenTools, Consumer<JsonNode> send) {
        if ("tool_call".equals(item.type())) {
            tool(item.sessionId(), item.id(), title(item.attributes()), status(item.status()), seenTools, send);
            return;
        }
        for (var part : item.content()) {
            if (part.text() == null || part.text().isEmpty()) {
                continue;
            }
            String kind = switch (part.type()) {
                case "input_text" -> "user_message_chunk";
                case "output_text" -> "agent_message_chunk";
                case "reasoning" -> "agent_thought_chunk";
                default -> null;
            };
            if (kind != null) {
                send.accept(chunk(item.sessionId(), kind, item.id(), part.text()));
            }
        }
    }

    static void tool(String sessionId, String toolId, String title, String status,
            Set<String> seenTools, Consumer<JsonNode> send) {
        if (seenTools.add(toolId)) {
            send.accept(update(sessionId, object().put("sessionUpdate", "tool_call").put("toolCallId", toolId)
                    .put("title", title).put("status", status)));
        } else {
            send.accept(update(sessionId, object().put("sessionUpdate", "tool_call_update")
                    .put("toolCallId", toolId).put("status", status)));
        }
    }

    private static String title(Map<String, Object> data) {
        if (data != null && data.get("title") instanceof String title && !title.isBlank()) {
            return title;
        }
        return data != null && data.get("name") instanceof String name ? name : "Tool";
    }

    private static String status(Object value) {
        return switch (String.valueOf(value)) {
            case "requested", "queued", "pending" -> "pending";
            case "completed", "success" -> "completed";
            case "failed", "cancelled" -> "failed";
            default -> "in_progress";
        };
    }
}
