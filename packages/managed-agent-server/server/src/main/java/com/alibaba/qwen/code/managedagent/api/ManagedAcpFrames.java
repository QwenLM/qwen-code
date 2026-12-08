package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItem;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.NullNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

final class ManagedAcpFrames {
    private static final String WORKSPACES = "/workspaces/";

    private ManagedAcpFrames() {
    }

    static ObjectNode object() {
        return JsonNodeFactory.instance.objectNode();
    }

    static ArrayNode array() {
        return JsonNodeFactory.instance.arrayNode();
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

    static ObjectNode initializeResult() {
        ObjectNode capabilities = object().put("protocolVersion", 1);
        ObjectNode agent = capabilities.putObject("agentCapabilities");
        agent.put("loadSession", true);
        agent.put("configOptions", true);
        agent.putObject("promptCapabilities").put("image", true).put("embeddedContext", true);
        ObjectNode sessionCaps = agent.putObject("sessionCapabilities");
        sessionCaps.putObject("list");
        sessionCaps.putObject("resume");
        return capabilities;
    }

    private static ObjectNode method(String method, ObjectNode params) {
        ObjectNode frame = object().put("jsonrpc", "2.0").put("method", method);
        frame.set("params", params);
        return frame;
    }

    static ObjectNode permission(String sessionId, String rpcId, String toolId, JsonNode action) {
        ObjectNode params = object().put("sessionId", sessionId);
        String actionId = action.path("actionId").asText();
        if (actionId.isEmpty() && rpcId != null && rpcId.startsWith("permission-")) {
            actionId = rpcId.substring("permission-".length());
        }
        if (!actionId.isEmpty()) {
            params.putObject("_meta").putObject("qwen").put("requestId", actionId);
        }
        String toolName = action.path("toolName").asText("");
        if ("question".equals(action.path("kind").asText())) {
            ObjectNode call = params.putObject("toolCall").put("toolCallId", toolId)
                    .put("title", toolName.isBlank() ? "ask_user_question" : toolName)
                    .put("kind", "other");
            ObjectNode meta = call.putObject("_meta").put("qwenInteractionKind", "user_question");
            if (!toolName.isBlank()) {
                meta.put("toolName", toolName);
            }
            ArrayNode questions = meta.putArray("qwenQuestions");
            for (JsonNode question : action.path("questions")) {
                String qId = question.path("id").asText();
                ObjectNode entry = questions.addObject()
                        .put("id", qId)
                        .put("question", question.path("prompt").asText())
                        .put("multiSelect", question.path("multiple").asBoolean());
                String header = question.path("header").asText("");
                if (!header.isBlank()) {
                    entry.put("header", header);
                }
                ArrayNode choices = entry.putArray("options");
                for (JsonNode choice : question.path("options")) {
                    ObjectNode option = choices.addObject()
                            .put("id", choice.path("id").asText())
                            .put("label", choice.path("label").asText())
                            .put("description", choice.path("description").asText());
                    if (choice.path("recommended").asBoolean()) {
                        option.put("recommended", true);
                    }
                }
            }
            ArrayNode options = params.putArray("options");
            options.addObject().put("optionId", "proceed_once").put("name", "Submit").put("kind", "allow_once");
            options.addObject().put("optionId", "cancel").put("name", "Cancel").put("kind", "reject_once");
            return method("session/request_permission", params).put("id", rpcId);
        }
        ObjectNode call = params.putObject("toolCall").put("toolCallId", toolId)
                .put("title", toolName.isBlank() ? "Tool" : toolName);
        if (!toolName.isBlank()) {
            call.put("kind", toolKind(toolName));
            call.putObject("_meta").put("toolName", toolName);
        }
        JsonNode preview = action.path("inputPreview");
        if (preview.path("text").isTextual()) {
            String text = preview.path("text").asText();
            call.putArray("content").addObject().put("type", "content")
                    .putObject("content").put("type", "text")
                    .put("text", preview.path("truncated").asBoolean() ? text + "\n[Preview truncated]" : text);
        }
        ArrayNode options = params.putArray("options");
        for (JsonNode option : action.path("options")) {
            String id = option.path("id").asText();
            options.addObject().put("optionId", id).put("name", option.path("label").asText())
                    .put("kind", permissionOptionKind(option.path("kind").asText(""), id));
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

    static ObjectNode loadResult(boolean activeTurn, ArrayNode configOptions) {
        ObjectNode result = object();
        attachSessionState(result, configOptions);
        if (activeTurn) {
            result.putObject("_meta").putObject("qwen").put("activeTurn", true);
        }
        return result;
    }

    static ObjectNode sessionStateResult(String sessionId, boolean activeTurn, ArrayNode configOptions) {
        ObjectNode result = object().put("sessionId", sessionId);
        attachSessionState(result, configOptions);
        if (activeTurn) {
            result.putObject("_meta").putObject("qwen").put("activeTurn", true);
        }
        return result;
    }

    static ArrayNode configOptions(WebShellSessionApproval approval, WebShellSessionModels models) {
        ArrayNode result = array();
        if (approval != null && approval.supported()
                && (StringUtils.isNotBlank(approval.approvalMode()) || approval.planMode())) {
            String currentMode = approval.planMode() ? "plan" : approval.approvalMode();
            Set<String> available = new LinkedHashSet<>();
            if (approval.planModeSupported() || approval.planMode()) {
                available.add("plan");
            }
            if (approval.availableApprovalModes() != null) {
                for (String mode : approval.availableApprovalModes()) {
                    if (StringUtils.isNotBlank(mode)) {
                        available.add(mode);
                    }
                }
            }
            if (StringUtils.isNotBlank(currentMode)) {
                available.add(currentMode);
            }
            if (!available.isEmpty()) {
                ObjectNode modeOpt = result.addObject()
                        .put("id", "mode")
                        .put("name", "Mode")
                        .put("description", "Session permission mode")
                        .put("category", "mode")
                        .put("type", "select")
                        .put("currentValue", currentMode);
                ArrayNode choices = modeOpt.putArray("options");
                for (String mode : available) {
                    choices.addObject()
                            .put("value", mode)
                            .put("name", modeName(mode))
                            .put("description", modeDescription(mode));
                }
            }
        }
        if (models != null && models.supported()) {
            String selected = models.modelSelection() == null ? null : models.modelSelection().modelId();
            List<WebShellModelOption> catalog = models.models() == null ? List.of() : models.models();
            if (!catalog.isEmpty() || StringUtils.isNotBlank(selected)) {
                ObjectNode modelOpt = result.addObject()
                        .put("id", "model")
                        .put("name", "Model")
                        .put("description", "AI model to use")
                        .put("category", "model")
                        .put("type", "select");
                if (StringUtils.isNotBlank(selected)) {
                    modelOpt.put("currentValue", selected);
                }
                ArrayNode choices = modelOpt.putArray("options");
                boolean includesSelected = false;
                for (WebShellModelOption option : catalog) {
                    if (option == null || StringUtils.isBlank(option.modelId())) {
                        continue;
                    }
                    if (selected != null && selected.equals(option.modelId())) {
                        includesSelected = true;
                    }
                    choices.addObject()
                            .put("value", option.modelId())
                            .put("name", StringUtils.isNotBlank(option.label()) ? option.label() : option.modelId())
                            .put("description", "");
                }
                if (StringUtils.isNotBlank(selected) && !includesSelected) {
                    choices.addObject()
                            .put("value", selected)
                            .put("name", selected)
                            .put("description", "");
                }
            }
        }
        return result;
    }

    static void attachSessionState(ObjectNode target, ArrayNode configOptions) {
        if (configOptions == null || configOptions.isEmpty()) {
            return;
        }
        target.set("configOptions", configOptions.deepCopy());
        for (JsonNode option : configOptions) {
            String category = option.path("category").asText();
            if ("model".equals(category)) {
                ObjectNode modelState = target.putObject("models");
                if (option.path("currentValue").isTextual() && !option.path("currentValue").asText().isBlank()) {
                    modelState.put("currentModelId", option.path("currentValue").asText());
                }
                ArrayNode available = modelState.putArray("availableModels");
                for (JsonNode choice : option.path("options")) {
                    available.addObject().put("id", choice.path("value").asText());
                }
            } else if ("mode".equals(category)) {
                ObjectNode modeState = target.putObject("modes")
                        .put("currentModeId", option.path("currentValue").asText());
                ArrayNode available = modeState.putArray("availableModes");
                for (JsonNode choice : option.path("options")) {
                    available.addObject().put("id", choice.path("value").asText());
                }
            }
        }
    }

    static ObjectNode sessionListResult(List<PublicSession> sessions, String nextCursor) {
        ObjectNode result = object();
        ArrayNode list = result.putArray("sessions");
        for (PublicSession session : sessions) {
            ObjectNode entry = list.addObject().put("sessionId", session.id());
            String cwd = virtualCwd(session.workspace());
            if (cwd != null) {
                entry.put("cwd", cwd);
                entry.put("workspaceCwd", cwd);
            }
            if (session.metadata() != null && session.metadata().get("title") instanceof String title
                    && !title.isBlank()) {
                entry.put("title", title);
                entry.put("displayName", title);
            }
            if (session.createdAt() > 0L) {
                entry.put("createdAt", Instant.ofEpochSecond(session.createdAt()).toString());
            }
            if (session.updatedAt() > 0L) {
                entry.put("updatedAt", Instant.ofEpochSecond(session.updatedAt()).toString());
            }
            entry.put("hasActivePrompt", session.activeTurn() != null);
            entry.put("isArchived", "archived".equalsIgnoreCase(session.status()));
        }
        if (StringUtils.isNotBlank(nextCursor)) {
            result.put("nextCursor", nextCursor);
        }
        return result;
    }

    static ObjectNode configOptionUpdate(String sessionId, ArrayNode configOptions) {
        ObjectNode body = object().put("sessionUpdate", "config_option_update");
        body.set("configOptions", configOptions.deepCopy());
        return update(sessionId, body);
    }

    static ObjectNode currentModeUpdate(String sessionId, String modeId) {
        return update(sessionId, object().put("sessionUpdate", "current_mode_update").put("currentModeId", modeId));
    }

    static ObjectNode sessionInfoUpdate(String sessionId, String title, long updatedAtSeconds) {
        ObjectNode body = object().put("sessionUpdate", "session_info_update");
        if (title != null) {
            body.put("title", title);
        }
        if (updatedAtSeconds > 0L) {
            body.put("updatedAt", Instant.ofEpochSecond(updatedAtSeconds).toString());
        }
        return update(sessionId, body);
    }

    static ObjectNode usageUpdate(String sessionId, long used, long size) {
        return update(sessionId, object().put("sessionUpdate", "usage_update")
                .put("used", used)
                .put("size", size));
    }

    static String virtualCwd(PublicWorkspace workspace) {
        if (workspace == null || StringUtils.isBlank(workspace.workspaceId())) {
            return null;
        }
        String base = WORKSPACES + workspace.workspaceId();
        String rel = workspace.cwdRelative();
        if (StringUtils.isBlank(rel) || ".".equals(rel)) {
            return base;
        }
        return base + "/" + rel;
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

    static void event(PublicEvent event, boolean notices, Set<String> seenTools,
            ObjectMapper mapper, Consumer<JsonNode> send) {
        String sessionId = event.sessionId();
        switch (event.type()) {
            case "item.output_text.delta", "item.reasoning.delta" -> {
                if (event.itemId() != null && event.data().get("text") instanceof String text && !text.isEmpty()) {
                    send.accept(chunk(sessionId, "item.reasoning.delta".equals(event.type())
                            ? "agent_thought_chunk" : "agent_message_chunk", event.itemId(), text));
                }
            }
            case "item.tool_call.updated" -> {
                if (event.itemId() != null) {
                    tool(sessionId, event.itemId(), event.data(), event.data().get("status"),
                            false, seenTools, mapper, send);
                }
            }
            case "item.tool_result.updated" -> {
                if (event.itemId() != null) {
                    tool(sessionId, event.itemId(), event.data(), event.data().get("status"),
                            true, seenTools, mapper, send);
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

    static void item(PublicItem item, Set<String> seenTools, ObjectMapper mapper, Consumer<JsonNode> send) {
        if ("tool_call".equals(item.type())) {
            tool(item.sessionId(), item.id(), item.attributes(), item.status(), false, seenTools, mapper, send);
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
        tool(sessionId, toolId, title, null, status, null, seenTools, send);
    }

    static void tool(String sessionId, String toolId, String title, String toolName, String status,
            ArrayNode content, Set<String> seenTools, Consumer<JsonNode> send) {
        boolean initial = seenTools.add(toolId);
        ObjectNode body = object().put("sessionUpdate", initial ? "tool_call" : "tool_call_update")
                .put("toolCallId", toolId)
                .put("status", status);
        if (initial) {
            body.put("title", StringUtils.isNotBlank(title) ? title : "Tool");
            body.put("kind", toolKind(toolName));
        } else {
            if (StringUtils.isNotBlank(title)) {
                body.put("title", title);
            }
            if (StringUtils.isNotBlank(toolName)) {
                body.put("kind", toolKind(toolName));
            }
        }
        if (StringUtils.isNotBlank(toolName)) {
            body.putObject("_meta").put("toolName", toolName);
        }
        if (content != null && !content.isEmpty()) {
            body.set("content", content);
        }
        send.accept(update(sessionId, body));
    }

    private static void tool(String sessionId, String toolId, Map<String, Object> data, Object rawStatus,
            boolean resultEvent, Set<String> seenTools, ObjectMapper mapper, Consumer<JsonNode> send) {
        boolean alreadySeen = seenTools.contains(toolId);
        String explicitTitle = data != null && data.get("title") instanceof String t && !t.isBlank() ? t : null;
        String rawName = data != null && data.get("name") instanceof String name && !name.isBlank() ? name : null;
        // Published tool results hardcode a generic tool name without a title; keep the original call's identity.
        String toolName = resultEvent && alreadySeen ? null : rawName;
        String resolvedTitle = alreadySeen ? explicitTitle : title(data);
        ArrayNode content = previewContent(data);
        tool(sessionId, toolId, resolvedTitle, toolName, status(rawStatus), content, seenTools, send);
        if (data != null && data.get("todoSnapshot") instanceof String snapshot) {
            ObjectNode plan = planUpdate(sessionId, snapshot, mapper);
            if (plan != null) {
                send.accept(plan);
            }
        }
    }

    static ObjectNode planUpdate(String sessionId, String snapshotJson, ObjectMapper mapper) {
        if (StringUtils.isBlank(snapshotJson) || mapper == null) {
            return null;
        }
        JsonNode todos;
        try {
            todos = mapper.readTree(snapshotJson);
        } catch (IOException ignored) {
            return null;
        }
        if (!todos.isArray()) {
            return null;
        }
        ObjectNode body = object().put("sessionUpdate", "plan");
        ArrayNode entries = body.putArray("entries");
        for (JsonNode todo : todos) {
            if (!todo.isObject() || !todo.path("content").isTextual()) {
                continue;
            }
            ObjectNode entry = entries.addObject()
                    .put("content", todo.path("content").asText())
                    .put("priority", "medium")
                    .put("status", planEntryStatus(todo.path("status").asText()));
            String id = todo.path("id").asText("");
            if (!id.isEmpty()) {
                entry.putObject("_meta").putObject("qwenTodo").put("id", id);
            }
        }
        return update(sessionId, body);
    }

    private static ArrayNode previewContent(Map<String, Object> data) {
        if (data == null || !(data.get("result") instanceof Map<?, ?> result)) {
            return null;
        }
        if (!(result.get("preview") instanceof Map<?, ?> preview)) {
            return null;
        }
        if (!(preview.get("text") instanceof String text)) {
            return null;
        }
        boolean truncated = Boolean.TRUE.equals(preview.get("truncated"));
        ArrayNode content = array();
        content.addObject().put("type", "content")
                .putObject("content").put("type", "text")
                .put("text", truncated ? text + "\n[Preview truncated]" : text);
        return content;
    }

    private static String title(Map<String, Object> data) {
        if (data != null && data.get("title") instanceof String title && !title.isBlank()) {
            return title;
        }
        return data != null && data.get("name") instanceof String name && !name.isBlank() ? name : "Tool";
    }

    private static String status(Object value) {
        return switch (String.valueOf(value)) {
            case "requested", "queued", "pending" -> "pending";
            case "completed", "success" -> "completed";
            case "failed", "cancelled" -> "failed";
            default -> "in_progress";
        };
    }

    private static String planEntryStatus(String value) {
        return switch (value) {
            case "in_progress", "completed" -> value;
            default -> "pending";
        };
    }

    static String toolKind(String name) {
        if (StringUtils.isBlank(name)) {
            return "other";
        }
        return switch (name.toLowerCase(Locale.ROOT)) {
            case "read_file", "list_directory", "read_many_files" -> "read";
            case "edit", "write_file", "notebook_edit" -> "edit";
            case "grep_search", "glob", "codebase_search" -> "search";
            case "run_shell_command", "shell" -> "execute";
            case "web_fetch", "web_search" -> "fetch";
            case "todo_write" -> "think";
            default -> "other";
        };
    }

    private static String permissionOptionKind(String explicitKind, String optionId) {
        if ("allow_once".equals(explicitKind) || "allow_always".equals(explicitKind)
                || "reject_once".equals(explicitKind) || "reject_always".equals(explicitKind)) {
            return explicitKind;
        }
        if ("allow".equals(optionId) || "proceed_once".equals(optionId)) {
            return "allow_once";
        }
        if ("allow_always".equals(optionId) || optionId.startsWith("proceed_always")) {
            return "allow_always";
        }
        if ("reject_always".equals(optionId)) {
            return "reject_always";
        }
        return "reject_once";
    }

    private static String modeName(String mode) {
        return switch (mode) {
            case "plan" -> "Plan";
            case "default" -> "Default";
            case "auto-edit" -> "Auto Edit";
            case "auto" -> "Auto";
            case "yolo" -> "YOLO";
            default -> mode;
        };
    }

    private static String modeDescription(String mode) {
        return switch (mode) {
            case "plan" -> "Analyze only, do not modify files or execute commands";
            case "default" -> "Require approval for file edits or shell commands";
            case "auto-edit" -> "Automatically approve file edits";
            case "auto" -> "LLM classifier auto-approves safe actions, blocks risky ones";
            case "yolo" -> "Automatically approve all tools";
            default -> "";
        };
    }

    static List<JsonNode> buildCanonicalQuestionAnswers(JsonNode questions, JsonNode rawAnswers) {
        if (rawAnswers == null || rawAnswers.isNull()) {
            return null;
        }
        if (rawAnswers.isArray()) {
            List<JsonNode> normalized = new ArrayList<>();
            for (JsonNode entry : rawAnswers) {
                if (!entry.isObject()) {
                    return null;
                }
                ObjectNode copy = object();
                JsonNode qId = entry.has("questionId") ? entry.get("questionId") : entry.get("question_id");
                if (qId == null || !qId.isTextual()) {
                    return null;
                }
                copy.put("questionId", qId.asText());
                JsonNode optionIds = entry.has("optionIds") ? entry.get("optionIds") : entry.get("option_ids");
                if (optionIds != null && !optionIds.isNull()) {
                    copy.set("optionIds", optionIds.deepCopy());
                }
                if (entry.has("text") && !entry.get("text").isNull()) {
                    copy.set("text", entry.get("text").deepCopy());
                }
                normalized.add(copy);
            }
            return normalized;
        }
        if (!rawAnswers.isObject() || questions == null || !questions.isArray()) {
            return null;
        }
        List<JsonNode> mapped = new ArrayList<>();
        for (int index = 0; index < questions.size(); index++) {
            JsonNode question = questions.get(index);
            String qId = question.path("id").asText();
            String prompt = question.path("prompt").asText();
            String indexKey = String.valueOf(index);
            boolean multiple = question.path("multiple").asBoolean();
            JsonNode value = rawAnswers.has(indexKey) ? rawAnswers.get(indexKey)
                    : rawAnswers.has(qId) ? rawAnswers.get(qId) : rawAnswers.get(prompt);
            if (value == null || !value.isTextual() || StringUtils.isBlank(value.asText())) {
                return null;
            }
            String text = value.asText().trim();
            ObjectNode answer = object().put("questionId", qId);
            String exactMatch = matchOptionId(question.path("options"), text);
            if (exactMatch != null) {
                answer.putArray("optionIds").add(exactMatch);
            } else if (multiple) {
                if (!populateMultipleAnswer(answer, question.path("options"), text)) {
                    return null;
                }
            } else {
                answer.put("text", text);
            }
            mapped.add(answer);
        }
        return mapped;
    }

    private static boolean populateMultipleAnswer(ObjectNode answer, JsonNode options, String text) {
        List<OptionToken> candidates = new ArrayList<>();
        for (JsonNode option : options) {
            String id = option.path("id").asText();
            String label = option.path("label").asText();
            if (!label.isEmpty()) {
                candidates.add(new OptionToken(label, id));
            }
            if (!id.isEmpty() && !id.equals(label)) {
                candidates.add(new OptionToken(id, id));
            }
        }
        candidates.sort((left, right) -> Integer.compare(right.key().length(), left.key().length()));
        Set<String> matchedIds = new LinkedHashSet<>();
        List<String> customParts = new ArrayList<>();
        int pos = 0;
        int len = text.length();
        while (pos < len) {
            while (pos < len && (text.charAt(pos) == ',' || Character.isWhitespace(text.charAt(pos)))) {
                pos++;
            }
            if (pos >= len) {
                break;
            }
            OptionToken matched = matchAt(text, pos, candidates);
            if (matched != null) {
                matchedIds.add(matched.optionId());
                pos += matched.key().length();
                while (pos < len && Character.isWhitespace(text.charAt(pos))) {
                    pos++;
                }
                if (pos < len && text.charAt(pos) == ',') {
                    pos++;
                }
            } else {
                int comma = text.indexOf(',', pos);
                String part = (comma < 0 ? text.substring(pos) : text.substring(pos, comma)).trim();
                if (!part.isEmpty()) {
                    customParts.add(part);
                }
                pos = comma < 0 ? len : comma + 1;
            }
        }
        if (matchedIds.isEmpty() && customParts.isEmpty()) {
            return false;
        }
        if (!matchedIds.isEmpty()) {
            ArrayNode ids = answer.putArray("optionIds");
            for (String matchedId : matchedIds) {
                ids.add(matchedId);
            }
        }
        if (!customParts.isEmpty()) {
            answer.put("text", String.join(", ", customParts));
        }
        return true;
    }

    private static OptionToken matchAt(String text, int offset, List<OptionToken> candidates) {
        int len = text.length();
        for (OptionToken token : candidates) {
            String key = token.key();
            if (!text.startsWith(key, offset)) {
                continue;
            }
            int after = offset + key.length();
            while (after < len && Character.isWhitespace(text.charAt(after))) {
                after++;
            }
            if (after == len || text.charAt(after) == ',') {
                return token;
            }
        }
        return null;
    }

    private record OptionToken(String key, String optionId) {
    }

    private static String matchOptionId(JsonNode options, String candidate) {
        for (JsonNode option : options) {
            String id = option.path("id").asText();
            String label = option.path("label").asText();
            if (candidate.equals(id) || candidate.equals(label)) {
                return id;
            }
        }
        return null;
    }
}
