package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicActionList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

@Service
public class ManagedActionService {
    private static final Logger LOG =
            LoggerFactory.getLogger(ManagedActionService.class);
    private static final int INPUT_PREVIEW_BYTES = 8192;
    private static final int MAX_CURSOR_LENGTH = 512;
    private static final Pattern CURSOR_TIMESTAMP = Pattern.compile("0|[1-9][0-9]{0,18}");
    private static final Pattern CURSOR_SESSION = Pattern.compile("[0-9a-f-]{36}");
    private static final Pattern UPPERCASE_LETTER = Pattern.compile("([A-Z])");
    private static final Pattern MCP_TOOL_ALIAS = Pattern.compile("mcp_[0-9a-f]{32}");
    private static final Set<String> PREVIEW_TOOLS =
            Set.of("web_fetch", "read_file", "write_file", "edit", "run_shell_command", "record_artifact",
                    "todo_write", "loop_wakeup", "cron_create", "cron_list", "cron_delete", "context_search", "context_remember", "context_get", "context_forget",
                    "agent", "send_message", "team_create", "task_create",
                    "task_update", "workflow", "request_shutdown", "exit_plan_mode",
                    "team_plan_approval");
    private final ManagedAgentService sessions;
    private final ManagedActionStore actions;
    private final ManagedExtensionRecordStore resources;
    private final ActionResponseCoordinator coordinator;
    private final RequestDigests digests;
    private final Clock clock;
    private final ObjectMapper json;

    public ManagedActionService(
            ManagedAgentService sessions,
            ManagedActionStore actions,
            ManagedExtensionRecordStore resources,
            ActionResponseCoordinator coordinator,
            RequestDigests digests,
            @Qualifier("managedAgentClock") Clock clock,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.actions = actions;
        this.resources = resources;
        this.coordinator = coordinator;
        this.digests = digests;
        this.clock = clock;
        this.json = json;
    }

    public PublicActionList listPublic(
            String tenant, String actor, String session, String cursor, int limit) {
        return listPublic(tenant, null, actor, session, cursor, limit);
    }

    public PublicActionList listPublic(
            SessionPrincipal principal, String session, String cursor, int limit) {
        return listPublic(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                session, cursor, limit);
    }

    // The tenant stays explicit so an anonymous caller still reads inside its
    // own tenant; the read grant admits a legacy no-row Session tenant-wide.
    private PublicActionList listPublic(String tenant, SessionPrincipal principal,
            String rawActor, String session, String cursor, int limit) {
        List<Action> rows = page(tenant, principal, rawActor, session, cursor, limit);
        boolean more = rows.size() > limit;
        List<Action> page = rows.subList(0, Math.min(limit, rows.size()));
        return new PublicActionList(
                page.stream().map(a -> view(tenant, session, a, false)).toList(),
                more,
                more ? cursor(page.get(page.size() - 1)) : null);
    }

    public PublicActionList listPublic(String tenant, String actor, String session,
            String cursor, int limit, boolean includeChildren) {
        return listPublic(tenant, null, actor, session, cursor, limit,
                includeChildren);
    }

    public PublicActionList listPublic(SessionPrincipal principal, String session,
            String cursor, int limit, boolean includeChildren) {
        return listPublic(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                session, cursor, limit, includeChildren);
    }

    private PublicActionList listPublic(String tenant, SessionPrincipal principal,
            String rawActor, String session, String cursor, int limit,
            boolean includeChildren) {
        if (!includeChildren) {
            return listPublic(tenant, principal, rawActor, session, cursor, limit);
        }
        var rows = childPage(tenant, principal, rawActor, session, cursor, limit);
        boolean more = rows.size() > limit;
        var page = rows.subList(0, Math.min(limit, rows.size()));
        var grants = new java.util.HashMap<String, java.util.Optional<ManagedActionStore.PackageChildGrant>>();
        return new PublicActionList(page.stream().map(row -> {
            JsonNode result = view(tenant, row.sessionId(), row.action(), false);
            if ((principal != null || (rawActor != null && !rawActor.isBlank()))
                    && !session.equals(row.sessionId()) && "permission".equals(result.path("kind").asText())) {
                grants.computeIfAbsent(row.sessionId(), child -> actions.packageChildGrant(tenant, principal, rawActor, session, child))
                        .filter(grant -> grant.childPromptId().equals(row.action().options().path("turnId").textValue()))
                        .ifPresent(grant -> ((ObjectNode) result).putObject("package_child")
                                .put("parent_session_id", session).put("parent_turn_id", grant.parentTurnId())
                                .put("parent_child_run_id", grant.parentChildRunId()));
            }
            return result;
        }).toList(), more, more ? childCursor(tenant, session, page.getLast()) : null);
    }

    public WebShellPage<JsonNode> listWebShell(String tenant, String actor, String session,
            String cursor, int limit, boolean includeChildren) {
        return listWebShell(tenant, null, actor, session, cursor, limit,
                includeChildren);
    }

    public WebShellPage<JsonNode> listWebShell(SessionPrincipal principal,
            String session, String cursor, int limit, boolean includeChildren) {
        return listWebShell(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                session, cursor, limit, includeChildren);
    }

    private WebShellPage<JsonNode> listWebShell(String tenant, SessionPrincipal principal,
            String rawActor, String session, String cursor, int limit,
            boolean includeChildren) {
        if (!includeChildren) {
            return listWebShell(tenant, principal, rawActor, session, cursor, limit);
        }
        var rows = childPage(tenant, principal, rawActor, session, cursor, limit);
        boolean more = rows.size() > limit;
        var page = rows.subList(0, Math.min(limit, rows.size()));
        var grants = new java.util.HashMap<String, java.util.Optional<ManagedActionStore.PackageChildGrant>>();
        return new WebShellPage<>(page.stream().map(row -> {
            JsonNode result = view(tenant, row.sessionId(), row.action(), true);
            if ((principal != null || (rawActor != null && !rawActor.isBlank()))
                    && !session.equals(row.sessionId()) && "permission".equals(result.path("kind").asText())) {
                grants.computeIfAbsent(row.sessionId(), child -> actions.packageChildGrant(tenant, principal, rawActor, session, child))
                        .filter(grant -> grant.childPromptId().equals(row.action().options().path("turnId").textValue()))
                        .ifPresent(grant -> ((ObjectNode) result).putObject("packageChild")
                                .put("parentSessionId", session).put("parentTurnId", grant.parentTurnId())
                                .put("parentChildRunId", grant.parentChildRunId()));
            }
            return result;
        }).toList(), more ? childCursor(tenant, session, page.getLast()) : null, more);
    }

    private String childCursorScope(String tenant, String session) {
        return "children:" + DigestUtils.sha256Hex(tenant + "\u0000" + session) + ":";
    }

    private List<ManagedActionStore.ScopedAction> childPage(String tenant,
            SessionPrincipal principal, String rawActor, String session,
            String cursor, int limit) {
        var root = readable(tenant, principal, rawActor, session);
        if (root.publicChildAgentsVersion() != 1 || limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "unsupported_feature", "Child Action aggregation is unavailable");
        }
        Long before = null;
        String beforeSession = null;
        String beforeId = null;
        if (cursor != null && !cursor.isEmpty()) {
            try {
                if (cursor.length() > MAX_CURSOR_LENGTH) {
                    throw new IllegalArgumentException();
                }
                String decoded = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
                String scope = childCursorScope(tenant, session);
                if (!decoded.startsWith(scope)) {
                    throw new IllegalArgumentException();
                }
                String[] parts = decoded.substring(scope.length()).split(":", -1);
                if (parts.length != 3 || !CURSOR_TIMESTAMP.matcher(parts[0]).matches()
                        || !CURSOR_SESSION.matcher(parts[1]).matches()
                        || !ManagedActionStore.ACTION_ID.matcher(parts[2]).matches()) {
                    throw new IllegalArgumentException();
                }
                before = Long.parseLong(parts[0]);
                beforeSession = parts[1];
                beforeId = parts[2];
            } catch (IllegalArgumentException invalid) {
                throw new ManagedAgentException(400, "invalid_cursor", "Child Action cursor is invalid");
            }
        }
        var rows = actions.listWithChildren(tenant, session, before,
                beforeSession, beforeId, limit + 1);
        Set<String> checkedSessions = new HashSet<>();
        checkedSessions.add(session);
        for (var row : rows) {
            if (checkedSessions.add(row.sessionId())) {
                readable(tenant, principal, rawActor, row.sessionId());
            }
        }
        return rows;
    }

    // The raw-actor read path keeps its actor verbatim; only a supplied
    // trusted principal takes the principal read (R7-1).
    private com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord readable(
            String tenant, SessionPrincipal principal, String rawActor,
            String session) {
        return principal == null
                ? sessions.requireReadableSession(tenant, rawActor, session)
                : sessions.requireReadableSession(tenant, principal, session);
    }

    private String childCursor(String tenant, String session, ManagedActionStore.ScopedAction row) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString((childCursorScope(tenant, session)
                + row.action().options().path("createdAt").asLong() + ":" + row.sessionId() + ":"
                + row.action().id()).getBytes(StandardCharsets.UTF_8));
    }

    public WebShellPage<JsonNode> listWebShell(
            String tenant, String actor, String session, String cursor, int limit) {
        return listWebShell(tenant, null, actor, session, cursor, limit);
    }

    public WebShellPage<JsonNode> listWebShell(SessionPrincipal principal,
            String session, String cursor, int limit) {
        return listWebShell(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                session, cursor, limit);
    }

    private WebShellPage<JsonNode> listWebShell(String tenant, SessionPrincipal principal,
            String rawActor, String session, String cursor, int limit) {
        List<Action> rows = page(tenant, principal, rawActor, session, cursor, limit);
        boolean more = rows.size() > limit;
        List<Action> page = rows.subList(0, Math.min(limit, rows.size()));
        return new WebShellPage<>(
                page.stream().map(a -> view(tenant, session, a, true)).toList(),
                more ? cursor(page.get(page.size() - 1)) : null,
                more);
    }

    public JsonNode get(String tenant, String actor, String session, String id, boolean web) {
        return get(tenant, null, actor, session, id, web);
    }

    public JsonNode get(SessionPrincipal principal, String session, String id,
            boolean web) {
        return get(principal == null ? null : principal.tenantId(),
                principal, principal == null ? null : principal.userId(),
                session, id, web);
    }

    private JsonNode get(String tenant, SessionPrincipal principal, String session,
            String id, boolean web) {
        return get(tenant, principal, principal == null ? null : principal.userId(),
                session, id, web);
    }

    private JsonNode get(String tenant, SessionPrincipal principal,
            String rawActor, String session, String id, boolean web) {
        readable(tenant, principal, rawActor, session);
        return view(
                tenant,
                session,
                actions.find(tenant, session, id)
                        .orElseThrow(
                                () ->
                                        new ManagedAgentException(
                                                404,
                                                "action_not_found",
                                                "The Action was not found.")),
                web);
    }

    // The raw-actor respond path: the action gate keys on the actor id
    // alone, so the filter-admitted actor never needs a byte-bounded
    // principal (R7-1).
    public OperationAdmission respond(
            String tenant,
            String actor,
            String session,
            String id,
            String key,
            String kind,
            JsonNode revision,
            String policy,
            String option,
            JsonNode answers,
            boolean publicNames) {
        return respondInternal(tenant, null, actor, session, id, key, kind,
                revision, policy, option, answers, publicNames);
    }

    // The principal keeps its business-actor subject: the read grant and the
    // admission both key on the Session's ownership record, so a sibling
    // sharing only the user id is refused exactly as the reads refuse it.
    public OperationAdmission respond(
            String tenant,
            SessionPrincipal principal,
            String session,
            String id,
            String key,
            String kind,
            JsonNode revision,
            String policy,
            String option,
            JsonNode answers,
            boolean publicNames) {
        return respondInternal(tenant, principal,
                principal == null ? null : principal.userId(), session, id,
                key, kind, revision, policy, option, answers, publicNames);
    }

    private OperationAdmission respondInternal(
            String tenant,
            SessionPrincipal principal,
            String actorId,
            String session,
            String id,
            String key,
            String kind,
            JsonNode revision,
            String policy,
            String option,
            JsonNode answers,
            boolean publicNames) {
        // The full read grant, not a lighter action read: only it enforces the
        // owner_only fence and, for an unbound Session, the ownership row
        // (R13-3), and it keys on the principal whenever the caller has one.
        // The tenant stays explicit so an anonymous caller still reads inside
        // its own tenant rather than collapsing to a null-tenant 404.
        if (principal == null) {
            sessions.requireReadableSession(tenant, actorId, session);
        } else {
            sessions.requireReadableSession(principal, session);
        }
        ManagedAgentService.validateIdempotencyKey(key);
        if (!("permission".equals(kind) || "question".equals(kind))
                || revision == null
                || !revision.isIntegralNumber()
                || !revision.canConvertToLong()) {
            throw new ManagedAgentException(
                    400,
                    "invalid_action_response",
                    "The Action response kind or revision is invalid.");
        }
        ObjectNode body = json.createObjectNode();
        if ("question".equals(kind)) {
            Action action = actions.find(tenant, session, id).orElseThrow(() ->
                    new ManagedAgentException(404, "action_not_found", "The Action was not found."));
            try {
                if (option != null || !ManagedUserQuestions.isQuestion(action.options())) {
                    throw new IllegalArgumentException();
                }
                body.set("answers", ManagedUserQuestions.canonicalAnswers(action.options().get("questions"), answers, publicNames));
            } catch (IllegalArgumentException error) {
                throw new ManagedAgentException(400, "invalid_action_response", "The answer does not match the original question.");
            }
        } else {
            if (answers != null) {
                throw new ManagedAgentException(400, "invalid_action_response", "Permission responses cannot contain answers.");
            }
            body.put("optionId", option);
        }
        body.put("inputRevision", revision.longValue()).put("policyRevision", policy);
        OperationAdmission admitted =
                actions.admit(
                        tenant,
                        session,
                        principal,
                        actorId,
                        digests.digest(Map.of("actorId", actorId == null ? "" : actorId)),
                        key,
                        digests.digest(Map.of("actionId", id, "response", body)),
                        id,
                        body,
                        clock.millis());
        if (!List.of("COMPLETED", "FAILED").contains(admitted.operation().state())) {
            coordinator.dispatch(tenant, session,
                    admitted.operation().operationId());
        }
        return admitted;
    }

    public PublicCommandOperation publicOperation(OperationRecord op, boolean replay) {
        var response = actions.response(op.tenantId(), op.sessionId(), op.operationId());
        return new PublicCommandOperation(
                op.operationId(),
                op.sessionId(),
                "action_response",
                lower(op.state()),
                lower(op.admissionStage()),
                lower(op.deliveryState()),
                op.receiptId(),
                replay,
                resolution(op, response, false),
                "FAILED".equals(op.state()) ? response.errorCode() : null);
    }

    public WebShellCommandOperation webOperation(OperationRecord op, boolean replay) {
        var response = actions.response(op.tenantId(), op.sessionId(), op.operationId());
        return new WebShellCommandOperation(
                op.operationId(),
                op.sessionId(),
                "action_response",
                lower(op.state()),
                lower(op.admissionStage()),
                lower(op.deliveryState()),
                op.receiptId(),
                replay,
                resolution(op, response, true),
                "FAILED".equals(op.state()) ? response.errorCode() : null);
    }

    private JsonNode resolution(
            OperationRecord op, ManagedActionStore.Response response, boolean web) {
        if (!"COMPLETED".equals(op.state()) || response.decisionReceiptId() == null) {
            return null;
        }
        return json.createObjectNode()
                .put(web ? "actionId" : "action_id", response.actionId())
                .put("outcome", "decided")
                .put(web ? "receiptId" : "receipt_id", op.receiptId())
                .put(
                        web ? "decisionReceiptId" : "decision_receipt_id",
                        response.decisionReceiptId());
    }

    private List<Action> page(String tenant, SessionPrincipal principal,
            String rawActor, String session, String cursor, int limit) {
        readable(tenant, principal, rawActor, session);
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(
                    400, "invalid_limit", "Limit must be between 1 and 100.");
        }
        Long before = null;
        String beforeId = null;
        if (cursor != null && !cursor.isEmpty()) {
            try {
                if (cursor.length() > MAX_CURSOR_LENGTH) {
                    throw new IllegalArgumentException();
                }
                String decoded =
                        new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
                String[] parts = decoded.split(":", 2);
                if (parts.length != 2 || !CURSOR_TIMESTAMP.matcher(parts[0]).matches()
                        || !ManagedActionStore.ACTION_ID.matcher(parts[1]).matches()) {
                    throw new IllegalArgumentException();
                }
                before = Long.parseLong(parts[0]);
                beforeId = parts[1];
            } catch (IllegalArgumentException error) {
                throw new ManagedAgentException(
                        400, "invalid_cursor", "Action cursor is invalid.");
            }
        }
        return actions.list(tenant, session, before, beforeId, limit + 1);
    }

    private String cursor(Action action) {
        return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(
                        (action.options().path("createdAt").asLong() + ":" + action.id())
                                .getBytes(StandardCharsets.UTF_8));
    }

    private JsonNode view(String tenant, String session, Action action, boolean web) {
        JsonNode options = action.options();
        ObjectNode result =
                json.createObjectNode()
                        .put(web ? "actionId" : "id", action.id())
                        .put(web ? "sessionId" : "session_id", session)
                        .put("kind", ManagedUserQuestions.isQuestion(options) ? "question" : "permission")
                        .put("state", action.state());
        result.set(
                "source",
                json.createObjectNode()
                        .put("kind", "tool_call")
                        .put("id", options.path("functionCallId").asText()));
        for (String field :
                List.of(
                        "inputRevision",
                        "policyRevision",
                        "createdAt",
                        "expiresAt",
                        "functionCallId",
                        "toolName")) {
            String name = web ? field : UPPERCASE_LETTER.matcher(field).replaceAll("_$1").toLowerCase(Locale.ROOT);
            result.set(name, options.get(field));
        }
        actions.publicTurnId(tenant, session, options.path("turnId").asText())
                .ifPresent(turn -> result.put(web ? "turnId" : "turn_id", turn));
        if (ManagedUserQuestions.isQuestion(options)) {
            JsonNode questions = options.path("questions").deepCopy();
            if (!web) {
                for (JsonNode question : questions) {
                    ObjectNode item = (ObjectNode) question;
                    item.set("allow_text", item.remove("allowText"));
                }
            }
            result.set("questions", questions);
        } else {
            result.set("options", options.path("options"));
        }
        JsonNode preview = inputPreview(tenant, session, action, web);
        if (preview != null) {
            result.set(web ? "inputPreview" : "input_preview", preview);
        }
        if (action.decisionReceiptId() != null) {
            result.put(
                    web ? "decisionReceiptId" : "decision_receipt_id", action.decisionReceiptId());
        }
        return result;
    }

    private JsonNode inputPreview(String tenant, String session, Action action, boolean web) {
        JsonNode options = action.options();
        String tool = options.path("toolName").asText();
        boolean mcp = MCP_TOOL_ALIAS.matcher(tool).matches();
        if (!"requested".equals(action.state())
                || options.path("v").asLong() != 3
                || !mcp && !PREVIEW_TOOLS.contains(tool)) {
            return null;
        }
        try {
            JsonNode ref = options.path("inputRef");
            boolean command = options.path("v").asLong() == 3
                    && "managed-extension-command-input".equals(ref.path("kind").asText());
            if ((!command && !"managed-tool-input".equals(ref.path("kind").asText()))
                    || ref.path("schemaVersion").asLong() != 1
                    || ref.path("byteLength").asLong() < 1
                    || ref.path("byteLength").asLong()
                            > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
                return null;
            }
            var resource = resources.readCommittedResource(tenant, session, ref);
            JsonNode wrapper = ToolPublicationContract.readJson(resource.bytes());
            if (wrapper == null || !wrapper.isObject()) {
                return null;
            }
            String text;
            if (command) {
                if (mcp) {
                    return null;
                }
                text = wrapper.toString();
            } else {
                if (wrapper.size() != 3
                        || !session.equals(wrapper.path("harnessSessionId").asText())
                        || !wrapper.path("runtimeSessionId").isTextual()
                        || wrapper.path("runtimeSessionId").asText().isBlank()
                        || !wrapper.path("payloadJson").isTextual()) {
                    return null;
                }
                text = wrapper.path("payloadJson").asText();
                JsonNode payload = ManagedExtensionRecordStore.parse(text);
                if (payload == null
                        || payload.size() != 2
                        || !(mcp ? "managed_mcp_call" : tool).equals(payload.path("toolName").asText())
                        || !payload.path("input").isObject()) {
                    return null;
                }
                if (mcp) {
                    JsonNode preview = mcpInputPreview(tenant, session, tool, payload.get("input"));
                    if (preview == null) {
                        return null;
                    }
                    text = preview.toString();
                }
            }
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            if (!text.equals(new String(bytes, StandardCharsets.UTF_8))) {
                return null;
            }
            int end = Math.min("exit_plan_mode".equals(tool) ? 64 * 1024 : INPUT_PREVIEW_BYTES, bytes.length);
            while (end < bytes.length && (bytes[end] & 0xc0) == 0x80) {
                end--;
            }
            return json.createObjectNode()
                    .put("text", new String(bytes, 0, end, StandardCharsets.UTF_8))
                    .put("truncated", end < bytes.length)
                    .put(web ? "byteLength" : "byte_length", bytes.length);
        } catch (ManagedAgentException | IllegalArgumentException error) {
            // Stored-input integrity failure, not the normal version 1 path.
            // The preview is still omitted; the reason must remain greppable
            // and must never carry payload or preview text.
            LOG.warn(
                    "Omitting Managed Action {} input preview, stored input rejected: {}: {}",
                    action.id(),
                    error.getClass().getSimpleName(),
                    error.getMessage());
            return null;
        }
    }

    private JsonNode mcpInputPreview(String tenant, String session, String alias, JsonNode input) {
        JsonNode request = input.path("request");
        String server = input.path("serverId").asText("");
        String operation = request.path("name").asText("");
        if (!"mcp-invoke".equals(input.path("kind").textValue()) || !"tool_call".equals(request.path("kind").textValue())
                || !tenant.equals(input.path("sessionKey").path("tenantId").textValue())
                || !session.equals(input.path("sessionKey").path("sessionId").textValue()) || !request.path("arguments").isObject()
                || !server.matches("[A-Za-z0-9_.-]{1,128}:[A-Za-z0-9_.-]{1,128}") || !operation.matches("[A-Za-z0-9_.-]{1,128}")) {
            return null;
        }
        var identity = json.createArrayNode().add(server);
        for (String field : List.of("serverRevision", "catalogRevision", "connectionGeneration")) {
            JsonNode revision = input.path(field);
            if (!revision.isIntegralNumber() || !revision.canConvertToLong() || revision.longValue() < 1
                    || revision.longValue() > 9_007_199_254_740_991L) {
                return null;
            }
            identity.add(revision.longValue());
        }
        identity.add(operation);
        if (!alias.equals("mcp_" + DigestUtils.sha256Hex(identity.toString()).substring(0, 32))) {
            return null;
        }
        ObjectNode result = json.createObjectNode().put("toolName", "managed_mcp_call");
        result.putObject("input").put("serverId", server).put("operation", operation).set("arguments", request.get("arguments"));
        return result;
    }

    private static String lower(String value) {
        return value.toLowerCase(Locale.ROOT);
    }
}
