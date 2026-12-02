package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpConnection.Approval;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpConnection.Binding;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpConnection.Prompt;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpConnection.Stream;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import jakarta.servlet.http.HttpServletRequest;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.task.support.TaskExecutorAdapter;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.WebAsyncUtils;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

import java.io.IOException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;

@RestController
public class ManagedAcpController {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedAcpController.class);
    private static final String CONNECTION = "Acp-Connection-Id";
    private static final String SESSION = "Acp-Session-Id";
    private static final String WORKSPACES = "/workspaces/";
    private static final int MAX_REQUEST_BYTES = 1024 * 1024;
    private static final int MAX_CONNECTIONS = 128;
    private static final int MAX_PENDING_APPROVALS = 32;
    private static final Set<String> STOP_REASONS = Set.of("end_turn", "max_tokens", "max_turn_requests", "refusal");
    private final Map<String, ManagedAcpConnection> connections = new ConcurrentHashMap<>();
    private final ManagedAgentService sessions;
    private final ManagedActionService actions;
    private final SessionEventHub events;
    private final ManagedAgentSettings settings;
    private final ExecutorService executor;
    private final ObjectMapper mapper;
    private final ObjectReader reader;
    private final String agentId;

    public ManagedAcpController(ManagedAgentService sessions, ManagedActionService actions, SessionEventHub events,
            ManagedAgentSettings settings, @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Value("${qwen.managed-agent.acp.agent-id:qwen-code}") String agentId) {
        this.sessions = sessions;
        this.actions = actions;
        this.events = events;
        this.settings = settings;
        this.executor = executor;
        this.mapper = mapper;
        this.reader = mapper.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
                DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY);
        this.agentId = agentId;
    }

    @PostMapping(value = "/acp", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<?> post(TenantContext tenant,
            @RequestHeader(value = CONNECTION, required = false) String connectionId,
            @RequestHeader(value = SESSION, required = false) String sessionId,
            HttpServletRequest request) throws IOException {
        tenant.requireActorId();
        byte[] body = request.getInputStream().readNBytes(MAX_REQUEST_BYTES + 1);
        if (body.length > MAX_REQUEST_BYTES) {
            return ResponseEntity.status(413).body(ManagedAcpFrames.error(null, -32600, "ACP message too large."));
        }
        JsonNode frame;
        try {
            frame = reader.readTree(body);
        } catch (IOException invalid) {
            return ResponseEntity.badRequest().body(ManagedAcpFrames.error(null, -32700, "Invalid JSON."));
        }
        if (!validFrame(frame)) {
            return ResponseEntity.badRequest().body(ManagedAcpFrames.error(null, -32600, "Invalid ACP message."));
        }
        JsonNode id = frame.get("id");
        String method = frame.path("method").asText();
        JsonNode params = frame.path("params");
        if ("initialize".equals(method)) {
            if (id == null || !params.path("protocolVersion").isIntegralNumber()) {
                return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32602, "Invalid initialization."));
            }
            return initialize(tenant, id, params);
        }
        ManagedAcpConnection connection = connection(tenant, connectionId);
        if (sessionId != null && params.has("sessionId") && !sessionId.equals(params.path("sessionId").asText())) {
            return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32602, "The ACP Session IDs differ."));
        }
        if (method.isEmpty() || "session/cancel".equals(method) && id == null) {
            if (sessionId == null || "session/cancel".equals(method) && !params.hasNonNull("sessionId")) {
                return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32602, "An ACP Session is required."));
            }
            connection.stream(sessionId);
            Prompt prompt = connection.binding(sessionId).prompt;
            if (prompt != null) {
                if (method.isEmpty()) {
                    acceptApproval(tenant, sessionId, prompt, frame);
                } else {
                    cancel(tenant, sessionId, prompt);
                }
            }
        } else if (id != null) {
            acceptRequest(connection, sessionId, id, method, params);
        }
        return ResponseEntity.accepted().build();
    }

    @GetMapping(value = "/acp", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<StreamingResponseBody> get(TenantContext tenant,
            @RequestHeader(CONNECTION) String connectionId,
            @RequestHeader(value = SESSION, required = false) String sessionId,
            HttpServletRequest request) {
        ManagedAcpConnection connection = connection(tenant, connectionId);
        if (sessionId != null) {
            requireReadable(tenant, sessionId);
        }
        Stream stream = connection.open(sessionId);
        var async = WebAsyncUtils.getAsyncManager(request);
        async.setTaskExecutor(new TaskExecutorAdapter(executor));
        async.getAsyncWebRequest().setTimeout(settings.getEvents().getStreamTimeout().toMillis());
        StreamingResponseBody body = output -> {
            try {
                stream.write(output, mapper, settings.getEvents().getHeartbeatInterval(),
                        frame -> {
                            String visibleSession = sessionId != null ? sessionId
                                    : frame == null ? null : frame.path("params").path("sessionId").textValue();
                            if (visibleSession != null) {
                                requireReadable(tenant, visibleSession);
                            }
                        });
            } catch (ManagedAgentException | IOException disconnected) {
                LOG.debug("ACP stream closed before completing delivery");
            } finally {
                if (sessionId == null) {
                    close(connectionId, connection);
                } else {
                    connection.detach(sessionId, stream);
                }
            }
        };
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header("X-Accel-Buffering", "no").contentType(MediaType.TEXT_EVENT_STREAM).body(body);
    }

    @DeleteMapping("/acp")
    public ResponseEntity<Void> delete(TenantContext tenant, @RequestHeader(CONNECTION) String connectionId) {
        close(connectionId, connection(tenant, connectionId));
        return ResponseEntity.accepted().build();
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 30_000)
    void expireUnclaimedConnections() {
        long deadline = System.nanoTime() - Duration.ofMinutes(1).toNanos();
        connections.forEach((id, connection) -> {
            if (connection.unclaimedBefore(deadline)) {
                close(id, connection);
            }
        });
    }

    private synchronized ResponseEntity<JsonNode> initialize(TenantContext tenant, JsonNode id, JsonNode params) {
        if (connections.size() >= MAX_CONNECTIONS) {
            return ResponseEntity.status(503).body(ManagedAcpFrames.error(id, -32603, "ACP connection capacity reached."));
        }
        String connectionId = key();
        boolean notices = params.path("clientCapabilities").path("session").path("notices").isObject();
        connections.put(connectionId, new ManagedAcpConnection(tenant, notices));
        var capabilities = ManagedAcpFrames.object().put("protocolVersion", 1);
        capabilities.putObject("agentCapabilities").put("loadSession", true);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header(CONNECTION, connectionId)
                .body(ManagedAcpFrames.result(id, capabilities));
    }

    private ManagedAcpConnection connection(TenantContext tenant, String id) {
        tenant.requireActorId();
        ManagedAcpConnection connection = id == null ? null : connections.get(id);
        if (connection == null || !tenant.equals(connection.tenant)) {
            throw ManagedAcpConnection.missingConnection();
        }
        return connection;
    }

    private void close(String id, ManagedAcpConnection connection) {
        connections.remove(id, connection);
        connection.close();
    }

    private void acceptRequest(ManagedAcpConnection connection, String sessionId,
            JsonNode id, String method, JsonNode params) {
        if (("session/new".equals(method) || "session/load".equals(method)) && sessionId != null
                || "session/prompt".equals(method) && sessionId == null) {
            throw badParams("Use the ACP stream for this method.");
        }
        Stream stream = connection.stream(sessionId);
        Binding binding = sessionId == null ? null : connection.binding(sessionId);
        connection.reserve(id);
        Prompt prompt = "session/prompt".equals(method) ? new Prompt(key()) : null;
        boolean acquired = binding == null ? stream.loading.compareAndSet(false, true)
                : prompt == null || binding.start(prompt);
        if (!acquired) {
            connection.release(id);
            throw new ManagedAgentException(409, "acp_busy", "The ACP stream already has a request in progress.");
        }
        var finished = new AtomicBoolean();
        Runnable release = () -> {
            if (finished.compareAndSet(false, true)) {
                connection.release(id);
                if (binding == null) {
                    stream.loading.set(false);
                } else if (prompt != null) {
                    binding.prompt = null;
                }
            }
        };
        executor.execute(() -> {
            try {
                JsonNode result = switch (method) {
                    case "session/new" -> create(connection, params);
                    case "session/load" -> load(connection, stream, params);
                    case "session/prompt" -> prompt(connection, sessionId, stream, prompt, params);
                    case "session/cancel" -> throw badParams("session/cancel requires a notification.");
                    default -> throw new ManagedAgentException(405, "acp_method_not_found", "Unknown ACP method.");
                };
                stream.send(ManagedAcpFrames.result(id, result), release);
            } catch (ReplayCursorExpired expired) {
                stream.close();
            } catch (ManagedAgentException refused) {
                sendError(stream, id, refused, release);
            } catch (RuntimeException failure) {
                if (stream.open) {
                    LOG.warn("ACP request failed", failure);
                    sendError(stream, id, new ManagedAgentException(500, "acp_request_failed", "The ACP request failed."), release);
                }
            } finally {
                release.run();
            }
        });
    }

    private JsonNode create(ManagedAcpConnection connection, JsonNode params) {
        WorkspaceSelection workspace = workspace(params);
        connection.requireSpace();
        TenantContext tenant = connection.tenant;
        var admission = sessions.createWorkspaceSession(tenant.tenantId(), tenant.actorId(), key(), agentId,
                null, null, null, List.of(), workspace);
        connection.bind(admission.sessionId());
        return ManagedAcpFrames.object().put("sessionId", admission.sessionId());
    }

    private JsonNode load(ManagedAcpConnection connection, Stream stream, JsonNode params) {
        WorkspaceSelection cwd = workspace(params);
        String sessionId = params.path("sessionId").asText();
        TenantContext tenant = connection.tenant;
        var stored = sessions.getPublicSession(tenant.tenantId(), tenant.actorId(), sessionId).workspace();
        if (stored == null || !cwd.workspaceId().equals(stored.workspaceId())
                || !cwd.cwdRelative().equals(stored.cwdRelative())) {
            throw badParams("The ACP working directory does not match the Session.");
        }
        String cursor = null;
        Set<String> tools = new HashSet<>();
        do {
            var page = sessions.listPublicItems(tenant.tenantId(), tenant.actorId(), sessionId, cursor, 0, 50);
            page.data().forEach(item -> ManagedAcpFrames.item(item, tools, stream::send));
            cursor = page.nextCursor();
        } while (cursor != null);
        connection.bind(sessionId);
        return ManagedAcpFrames.object();
    }

    private JsonNode prompt(ManagedAcpConnection connection, String sessionId, Stream stream, Prompt prompt,
            JsonNode params) {
        if (!sessionId.equals(params.path("sessionId").asText())) {
            throw badParams("The prompt requires a matching Session ID.");
        }
        JsonNode content = params.path("prompt");
        if (!content.isArray() || content.isEmpty() || content.size() > 100) {
            throw badParams("A text prompt is required.");
        }
        List<InputBlock> input = new ArrayList<>();
        for (JsonNode block : content) {
            if (!"text".equals(block.path("type").asText()) || !block.path("text").isTextual()) {
                throw badParams("Only text prompt blocks are supported.");
            }
            input.add(new InputBlock("input_text", block.path("text").asText()));
        }
        TenantContext tenant = connection.tenant;
        long cursor = sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId).lastSequence();
        try (var subscription = events.subscribe(tenant.tenantId(), sessionId)) {
            var admission = sessions.submitTurn(tenant.tenantId(), tenant.actorId(), prompt.key, sessionId, input);
            prompt.turnId = admission.turnId();
            if (prompt.cancelling.get()) {
                cancelTurn(tenant, sessionId, prompt, prompt.turnId);
            }
            while (stream.open) {
                var page = sessions.publicEvents(tenant.tenantId(), tenant.actorId(), sessionId, cursor, 100);
                for (PublicEvent event : page.data()) {
                    cursor = event.sequence();
                    if ("stream.reconciled".equals(event.type())) {
                        stream.close();
                        throw new IllegalStateException("The ACP transcript changed.");
                    }
                    if ("action.updated".equals(event.type())) {
                        actionEvent(tenant, sessionId, stream, prompt, event);
                    }
                    if (prompt.turnId.equals(event.turnId())) {
                        JsonNode terminal = terminal(event);
                        if (terminal != null) {
                            return terminal;
                        }
                        ManagedAcpFrames.event(event, connection.notices, prompt.tools, stream::send);
                    }
                }
                if (!page.hasMore()) {
                    subscription.await(cursor, settings.getEvents().getPollInterval());
                }
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        throw new IllegalStateException("The ACP stream is closed.");
    }

    private void actionEvent(TenantContext tenant, String sessionId, Stream stream, Prompt prompt, PublicEvent event) {
        if (!(event.data().get("actionId") instanceof String actionId)) {
            return;
        }
        String id = "permission-" + actionId;
        if (!"requested".equals(event.data().get("state"))) {
            prompt.approvals.remove(id);
            return;
        }
        if (prompt.cancelling.get() || prompt.approvals.containsKey(id)) {
            return;
        }
        JsonNode action = actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
        if (!prompt.turnId.equals(action.path("turnId").asText())
                || !"requested".equals(action.path("state").asText())) {
            return;
        }
        if (!"permission".equals(action.path("kind").asText()) || prompt.approvals.size() >= MAX_PENDING_APPROVALS) {
            cancel(tenant, sessionId, prompt);
            throw new ManagedAgentException(409, "acp_action_unsupported", "This Action cannot be handled over ACP.");
        }
        String toolId = EventIdentity.toolCallItemId(prompt.turnId, action.path("functionCallId").asText());
        if (!prompt.tools.contains(toolId)) {
            ManagedAcpFrames.tool(sessionId, toolId, action.path("toolName").asText("Tool"), "pending",
                    prompt.tools, stream::send);
        }
        prompt.approvals.put(id, new Approval(actionId, action));
        stream.send(ManagedAcpFrames.permission(sessionId, id, toolId, action));
    }

    private void acceptApproval(TenantContext tenant, String sessionId, Prompt prompt, JsonNode response) {
        Approval approval = prompt.approvals.get(response.path("id").asText());
        if (approval == null || prompt.cancelling.get()) {
            return;
        }
        JsonNode outcome = response.path("result").path("outcome");
        if (response.has("error") || "cancelled".equals(outcome.path("outcome").asText())) {
            cancel(tenant, sessionId, prompt);
            return;
        }
        String option = outcome.path("optionId").asText();
        if (!"selected".equals(outcome.path("outcome").asText()) || !offered(approval.action(), option)) {
            throw badParams("The permission reply must select an offered option.");
        }
        if (approval.submitted().compareAndSet(false, true)) {
            try {
                JsonNode action = approval.action();
                actions.respond(tenant.tenantId(), tenant.actorId(), sessionId, approval.actionId(),
                        "acp-" + DigestUtils.sha256Hex(prompt.key + ":" + approval.actionId()),
                        "permission", action.get("inputRevision"),
                        action.path("policyRevision").asText(), option, null, false);
            } catch (RuntimeException refused) {
                approval.submitted().set(false);
                throw refused;
            }
        }
    }

    private static boolean offered(JsonNode action, String selected) {
        for (JsonNode option : action.path("options")) {
            if (selected.equals(option.path("id").asText())) {
                return true;
            }
        }
        return false;
    }

    private void cancel(TenantContext tenant, String sessionId, Prompt prompt) {
        prompt.cancelling.set(true);
        prompt.approvals.clear();
        String turnId = prompt.turnId;
        if (turnId != null) {
            cancelTurn(tenant, sessionId, prompt, turnId);
        }
    }

    private void cancelTurn(TenantContext tenant, String sessionId, Prompt prompt, String turnId) {
        sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + prompt.key, sessionId, turnId);
    }

    private static JsonNode terminal(PublicEvent event) {
        return switch (event.type()) {
            case "turn.completed" -> {
                String reason = String.valueOf(event.data().get("stopReason"));
                yield ManagedAcpFrames.object().put("stopReason", STOP_REASONS.contains(reason) ? reason : "end_turn");
            }
            case "turn.cancelled" -> ManagedAcpFrames.object().put("stopReason", "cancelled");
            case "turn.failed" -> throw new ManagedAgentException(500, "acp_turn_failed", "The Managed Agent Turn failed.");
            default -> null;
        };
    }

    private static WorkspaceSelection workspace(JsonNode params) {
        JsonNode mcp = params.path("mcpServers");
        if (!mcp.isArray() || !mcp.isEmpty()) {
            throw badParams("Use an empty mcpServers array with a Managed Agent Workspace.");
        }
        String cwd = params.path("cwd").asText();
        if (!cwd.startsWith(WORKSPACES) || cwd.length() == WORKSPACES.length() || cwd.contains("\\")) {
            throw badParams("Use /workspaces/<workspaceId> as the ACP working directory.");
        }
        String[] path = cwd.substring(WORKSPACES.length()).split("/", 2);
        if (".".equals(path[0]) || "..".equals(path[0]) || path.length == 2 && path[1].startsWith("/")) {
            throw badParams("The ACP working directory is invalid.");
        }
        return new WorkspaceSelection(path[0], path.length == 1 || path[1].isEmpty() ? "." : path[1]);
    }

    private void requireReadable(TenantContext tenant, String sessionId) {
        sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId);
    }

    private static void sendError(Stream stream, JsonNode id, ManagedAgentException error, Runnable release) {
        int code = switch (error.getStatus()) {
            case 400 -> -32602;
            case 404 -> -32002;
            case 405 -> -32601;
            default -> -32603;
        };
        var frame = ManagedAcpFrames.error(id, code,
                error.getStatus() >= 500 ? "The Managed Agent request failed." : error.getMessage());
        frame.withObject("/error").putObject("data").put("code", error.getCode());
        if (stream.open) {
            try {
                stream.send(frame, release);
            } catch (IllegalStateException disconnected) {
                LOG.debug("ACP error response could not be delivered");
            }
        }
    }

    private static boolean validFrame(JsonNode frame) {
        if (frame == null || !frame.isObject() || !"2.0".equals(frame.path("jsonrpc").asText())) {
            return false;
        }
        JsonNode id = frame.get("id");
        if (id != null && !id.isIntegralNumber() && (!id.isTextual() || id.asText().length() > 128)) {
            return false;
        }
        if (frame.has("method")) {
            return frame.path("method").isTextual() && !frame.path("method").asText().isEmpty()
                    && !frame.has("result") && !frame.has("error");
        }
        return id != null && (frame.has("result") && !frame.has("error")
                || !frame.has("result") && frame.path("error").path("code").isIntegralNumber()
                && frame.path("error").path("message").isTextual());
    }

    private static ManagedAgentException badParams(String message) {
        return new ManagedAgentException(400, "acp_invalid_params", message);
    }

    private static String key() {
        return UUID.randomUUID().toString();
    }
}
