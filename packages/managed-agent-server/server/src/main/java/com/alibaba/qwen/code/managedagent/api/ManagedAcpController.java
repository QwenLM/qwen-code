package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.Connection;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlRequest;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlReservation;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionBinding;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.TrackingResult;
import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UserShellCommandResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.alibaba.qwen.code.managedagent.session.ManagedSideQueryService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskCancelService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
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
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

@RestController
public class ManagedAcpController {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedAcpController.class);
    private static final String CONNECTION = "Acp-Connection-Id";
    private static final String SESSION = "Acp-Session-Id";
    private static final String LAST_EVENT_ID = "Last-Event-ID";
    private static final String WORKSPACES = "/workspaces/";
    private static final String PERMISSION_PREFIX = "permission-";
    private static final byte[] KEEPALIVE = ": keepalive\n\n".getBytes(StandardCharsets.UTF_8);
    public static final int MAX_REQUEST_BYTES = 10 * 1024 * 1024;
    private static final long SESSION_STRIDE = ManagedAcpStore.SESSION_STRIDE;
    private static final int MAX_ADOPT_LIST_PAGES = 4;
    private static final long ADOPT_SLOT_START = 2L;
    private static final long ADOPT_SLOT_MAX = 65L;
    private static final long ADOPTED_TERMINAL_SLOT = 66L;
    private static final long ERROR_SLOT_START = 67L;
    private static final long ERROR_SLOT_MAX = 99L;
    private static final long CONTROL_STRIDE = ManagedAcpStore.CONTROL_STRIDE;
    private static final long CONTROL_REPLY_SLOT = ManagedAcpStore.CONTROL_REPLY_SLOT;
    private static final long LEASE_RENEW_NANOS = Duration.ofSeconds(10).toNanos();
    private static final long ADMITTING_STALE_MILLIS = Duration.ofSeconds(15).toMillis();
    private static final long ADMITTING_WAIT_MILLIS = 50L;
    private static final long CONTROL_POLL_MILLIS = 100L;
    private static final long MAX_CONTROL_IDLE_POLL_MILLIS = 500L;
    private static final long MAX_SESSION_POLL_MILLIS = 200L;
    private static final long MAX_SESSION_IDLE_POLL_MILLIS = 500L;
    private static final int MAX_LIST_FILTER_PAGES = 4;
    private static final int DEFAULT_SESSION_LIST_SIZE = 20;
    private static final int MAX_BULK_SESSION_IDS = 100;
    private static final int MAX_ACP_PAGE_SIZE = 100;
    private static final int MAX_BTW_QUESTION_LENGTH = 4096;
    private static final int MAX_SHELL_COMMAND_LENGTH = 8192;
    private static final int MAX_FILE_READ_BYTES = 10 * 1024 * 1024;
    private static final int MAX_FILE_LINE_LIMIT = 2000;
    private static final int MAX_FILE_CURSOR_CHARS = 256;
    private static final long ASYNC_SIDE_QUERY_GRACE_MILLIS = Duration.ofSeconds(15).toMillis();
    private static final long ASYNC_SHELL_DEADLINE_MILLIS = Duration.ofSeconds(95).toMillis();
    private static final long ASYNC_POLL_MILLIS = 250L;
    private static final Set<String> STOP_REASONS = Set.of("end_turn", "max_tokens", "max_turn_requests", "refusal");
    private static final Set<String> ACTIVE_TURN_STATUSES = Set.of("accepted", "running", "cancelling");
    private static final Set<String> ACP_BLOCKING_TAIL_EVENTS = Set.of(
            "turn.accepted", "item.input.added", "user_shell.completed", "stream.reconciled");
    private static final Set<String> APPROVAL_MODES = Set.of("plan", "default", "auto", "auto-edit", "yolo");
    private static final Set<String> TASK_CANCEL_KINDS = Set.of("agent", "shell", "monitor", "workflow", "cron");
    private static final Set<String> TASK_CANCEL_CRON_SOURCES = Set.of("cron", "wakeup");
    private static final Set<String> CONNECTION_ONLY_CONTROL_METHODS = Set.of(
            "authenticate", "session/new", "session/load", "session/resume",
            "session/list", "session/close",
            "_qwen/health", "_qwen/file/list", "_qwen/file/read",
            "_qwen/sessions/archive", "_qwen/sessions/unarchive", "_qwen/sessions/delete");

    private final ConcurrentHashMap<String, LocalSignal> localSignals = new ConcurrentHashMap<>();
    private final ManagedAcpStore store;
    private final ManagedAgentService sessions;
    private final ManagedActionService actions;
    private final ManagedSessionDiagnosticsService diagnostics;
    private final ManagedArtifactService artifacts;
    private final ManagedTaskService tasks;
    private final ManagedTaskCancelService taskCancels;
    private final ManagedSideQueryService sideQueries;
    private final WorkspaceFileStore workspaceFiles;
    private final ObjectProvider<WorkspaceUserShellService> userShellProvider;
    private final SessionLifecycleService lifecycle;
    private final SessionEventHub events;
    private final ManagedAgentSettings settings;
    private final ExecutorService executor;
    private final ObjectMapper mapper;
    private final ObjectReader reader;
    private final String agentId;
    volatile long admittingStaleMillis = ADMITTING_STALE_MILLIS;
    volatile long asyncShellDeadlineMillis = ASYNC_SHELL_DEADLINE_MILLIS;
    volatile long asyncPollMillis = ASYNC_POLL_MILLIS;

    public ManagedAcpController(ManagedAcpStore store, ManagedAgentService sessions, ManagedActionService actions,
            ManagedSessionDiagnosticsService diagnostics, ManagedArtifactService artifacts, ManagedTaskService tasks,
            ManagedTaskCancelService taskCancels, ManagedSideQueryService sideQueries,
            WorkspaceFileStore workspaceFiles, ObjectProvider<WorkspaceUserShellService> userShellProvider,
            SessionLifecycleService lifecycle, SessionEventHub events,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Value("${qwen.managed-agent.acp.agent-id:qwen-code}") String agentId) {
        this.store = store;
        this.sessions = sessions;
        this.actions = actions;
        this.diagnostics = diagnostics;
        this.artifacts = artifacts;
        this.tasks = tasks;
        this.taskCancels = taskCancels;
        this.sideQueries = sideQueries;
        this.workspaceFiles = workspaceFiles;
        this.userShellProvider = userShellProvider;
        this.lifecycle = lifecycle;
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
            return ResponseEntity.status(413)
                    .body(errorFrame(null, 413, "acp_payload_too_large", "ACP message too large."));
        }
        JsonNode frame;
        try {
            frame = parseFrame(body);
        } catch (IOException invalid) {
            return ResponseEntity.badRequest()
                    .body(errorFrame(null, 400, "acp_parse_error", "Invalid JSON."));
        }
        if (frame != null && frame.isArray()) {
            return ResponseEntity.status(501)
                    .body(errorFrame(null, 501, "acp_batch_unsupported",
                            "JSON-RPC batch requests are not supported."));
        }
        if (!validFrame(frame)) {
            return ResponseEntity.badRequest()
                    .body(errorFrame(null, 400, "acp_invalid_request", "Invalid ACP message."));
        }
        JsonNode id = frame.get("id");
        String method = frame.path("method").asText();
        JsonNode params = frame.path("params");
        try {
            if ("initialize".equals(method)) {
                if (!validInitializeParams(id, params)) {
                    throw badParams("Invalid initialization.");
                }
                return initialize(tenant, id, params);
            }
            if (StringUtils.isBlank(connectionId)) {
                throw new ManagedAgentException(400, "acp_connection_required",
                        "An Acp-Connection-Id header is required.");
            }
            Connection connection = store.requireConnection(tenant, connectionId);
            dispatchMessage(tenant, connection, sessionId, frame);
            return ResponseEntity.accepted().build();
        } catch (ManagedAgentException refused) {
            return jsonRpcErrorResponse(id, refused);
        }
    }

    @GetMapping(value = "/acp", produces = MediaType.TEXT_EVENT_STREAM_VALUE, headers = "!Sec-WebSocket-Key")
    public ResponseEntity<StreamingResponseBody> get(TenantContext tenant,
            @RequestHeader(CONNECTION) String connectionId,
            @RequestHeader(value = SESSION, required = false) String sessionId,
            @RequestHeader(value = LAST_EVENT_ID, required = false) String lastEventId,
            HttpServletRequest request) {
        Long resumeAfter = parseLastEventId(lastEventId);
        StreamingResponseBody body;
        if (sessionId == null) {
            ControlAttachment attachment = store.openControlStream(tenant, connectionId, resumeAfter);
            signalControl(attachment.connection().hash());
            body = output -> serveControlStream(attachment, resumeAfter, sseSink(output));
        } else {
            long lastSequence = requireReadable(tenant, sessionId).lastSequence();
            SessionAttachment attachment = store.openSessionStream(
                    tenant, connectionId, sessionId, resumeAfter, lastSequence);
            body = output -> serveSessionStream(attachment, resumeAfter, sseSink(output));
        }
        var async = WebAsyncUtils.getAsyncManager(request);
        async.setTaskExecutor(new TaskExecutorAdapter(executor));
        async.getAsyncWebRequest().setTimeout(settings.getEvents().getStreamTimeout().toMillis());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header("X-Accel-Buffering", "no").contentType(MediaType.TEXT_EVENT_STREAM).body(body);
    }

    @DeleteMapping("/acp")
    public ResponseEntity<Void> delete(TenantContext tenant, @RequestHeader(CONNECTION) String connectionId) {
        store.closeConnection(tenant, connectionId);
        signalControl(ManagedAcpStore.hash(connectionId));
        return ResponseEntity.accepted().build();
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 10_000)
    void sweepExpiredConnections() {
        store.sweepExpired();
    }

    JsonNode parseFrame(byte[] body) throws IOException {
        return reader.readTree(body);
    }

    JsonNode parseFrame(String payload) throws IOException {
        return reader.readTree(payload);
    }

    String dispatchMessage(TenantContext tenant, Connection connection, String sessionId, JsonNode frame)
            throws IOException {
        JsonNode id = frame.get("id");
        String method = frame.path("method").asText();
        JsonNode params = frame.path("params");
        if (sessionId != null && params.has("sessionId") && !sessionId.equals(params.path("sessionId").asText())) {
            throw badParams("The ACP Session IDs differ.");
        }
        if (method.isEmpty()) {
            if (sessionId != null) {
                store.requireOpenBinding(connection.hash(), sessionId);
            }
            return acceptApproval(tenant, connection, sessionId, frame);
        }
        if ("session/cancel".equals(method) && id == null) {
            String targetSessionId = resolveSessionId(sessionId, params);
            requireMatchingSessionParam(targetSessionId, params);
            store.requireOpenBinding(connection.hash(), targetSessionId);
            cancelActiveTurn(tenant, connection, targetSessionId);
            return targetSessionId;
        }
        if (id != null) {
            return acceptRequest(connection, sessionId, id, method, params);
        }
        return null;
    }

    ObjectNode initializeResult() {
        return ManagedAcpFrames.initializeResult(
                userShellProvider.getIfAvailable() != null,
                settings.getClientFiles().isEnabled());
    }

    private ResponseEntity<JsonNode> initialize(TenantContext tenant, JsonNode id, JsonNode params) {
        boolean notices = params.path("clientCapabilities").path("session").path("notices").isObject();
        String connectionId = store.createConnection(tenant, notices);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header(CONNECTION, connectionId)
                .body(ManagedAcpFrames.result(id, initializeResult()));
    }

    private String acceptRequest(Connection connection, String sessionId,
            JsonNode id, String method, JsonNode params) throws IOException {
        if (CONNECTION_ONLY_CONTROL_METHODS.contains(method) && sessionId != null) {
            throw badParams("Use the ACP stream for this method.");
        }
        String rpcIdJson = mapper.writeValueAsString(id);
        switch (method) {
            case "authenticate" -> {
                handleAuthenticate(connection, rpcIdJson);
                return null;
            }
            case "session/new" -> {
                handleSessionNew(connection, rpcIdJson, params);
                return null;
            }
            case "session/load" -> {
                handleSessionLoad(connection, rpcIdJson, params);
                return null;
            }
            case "session/resume" -> {
                handleSessionResume(connection, rpcIdJson, params);
                return null;
            }
            case "session/list" -> {
                handleSessionList(connection, rpcIdJson, params);
                return null;
            }
            case "session/close" -> {
                handleSessionClose(connection, rpcIdJson, params);
                return null;
            }
            case "session/permission" -> {
                return handleSessionPermission(connection, sessionId, rpcIdJson, params);
            }
            case "session/prompt" -> {
                String targetSessionId = resolveSessionId(sessionId, params);
                handleSessionPrompt(connection, targetSessionId, rpcIdJson, params);
                return targetSessionId;
            }
            case "session/cancel" -> {
                String targetSessionId = resolveSessionId(sessionId, params);
                handleSessionCancelRequest(connection, targetSessionId, rpcIdJson, params);
                return targetSessionId;
            }
            case "session/set_config_option" -> {
                String targetSessionId = resolveSessionId(sessionId, params);
                handleSessionSetConfigOption(connection, targetSessionId, rpcIdJson, params);
                return targetSessionId;
            }
            case "session/set_mode" -> {
                String targetSessionId = resolveSessionId(sessionId, params);
                handleSessionSetMode(connection, targetSessionId, rpcIdJson, params);
                return targetSessionId;
            }
            case "session/set_model" -> {
                String targetSessionId = resolveSessionId(sessionId, params);
                handleSessionSetModel(connection, targetSessionId, rpcIdJson, params);
                return targetSessionId;
            }
            case "_qwen/health" -> {
                handleQwenHealth(connection, rpcIdJson);
                return null;
            }
            case "_qwen/session/heartbeat" -> {
                handleQwenSessionHeartbeat(connection, resolveSessionId(sessionId, params), rpcIdJson);
                return null;
            }
            case "_qwen/session/detach" -> {
                handleQwenSessionDetach(connection, resolveSessionId(sessionId, params), rpcIdJson);
                return null;
            }
            case "_qwen/session/update_metadata" -> {
                handleQwenSessionUpdateMetadata(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/sessions/archive" -> {
                handleQwenSessionsArchive(connection, rpcIdJson, params);
                return null;
            }
            case "_qwen/sessions/unarchive" -> {
                handleQwenSessionsUnarchive(connection, rpcIdJson, params);
                return null;
            }
            case "_qwen/sessions/delete" -> {
                handleQwenSessionsDelete(connection, rpcIdJson, params);
                return null;
            }
            case "_qwen/session/context" -> {
                handleQwenSessionContext(connection, resolveSessionId(sessionId, params), rpcIdJson);
                return null;
            }
            case "_qwen/session/context_usage" -> {
                handleQwenSessionContextUsage(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/session/artifacts" -> {
                handleQwenSessionArtifacts(connection, resolveSessionId(sessionId, params), rpcIdJson);
                return null;
            }
            case "_qwen/session/tasks" -> {
                handleQwenSessionTasks(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/session/tasks/cancel" -> {
                handleQwenSessionTasksCancel(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/session/btw" -> {
                handleQwenSessionBtw(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/session/recap" -> {
                handleQwenSessionRecap(connection, resolveSessionId(sessionId, params), rpcIdJson);
                return null;
            }
            case "_qwen/session/shell" -> {
                handleQwenSessionShell(connection, resolveSessionId(sessionId, params), rpcIdJson, params);
                return null;
            }
            case "_qwen/file/list" -> {
                handleQwenFileList(connection, rpcIdJson, params);
                return null;
            }
            case "_qwen/file/read" -> {
                handleQwenFileRead(connection, rpcIdJson, params);
                return null;
            }
            default -> throw new ManagedAgentException(400, "acp_method_not_found", "Unknown ACP method.");
        }
    }

    private void handleAuthenticate(Connection connection, String rpcIdJson) throws IOException {
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "authenticate", null, null, null);
        try {
            store.completeControlRequest(reservation.id(), null, mapper.writeValueAsString(ManagedAcpFrames.object()));
        } finally {
            signalControl(connection.hash());
        }
    }

    private void handleSessionNew(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        WorkspaceSelection ws = workspace(params);
        String requestedMode = optionalApprovalMode(params.get("approvalMode"));
        String requestedModelId = optionalNonEmptyString(params.get("modelId"), "modelId");
        store.requireSessionSpace(connection.hash());
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "session/new", null, ws.workspaceId(), ws.cwdRelative());
        TenantContext tenant = connection.tenant();
        try {
            var admission = requestedMode == null && requestedModelId == null
                    ? sessions.createWorkspaceSession(tenant.tenantId(), tenant.actorId(),
                            reservation.requestKey(), agentId, null, null, null, List.of(), ws)
                    : sessions.createWorkspaceSession(tenant.tenantId(), tenant.actorId(),
                            reservation.requestKey(), agentId, null, null, null, List.of(), ws,
                            "plan".equals(requestedMode) ? null : requestedMode,
                            "plan".equals(requestedMode) ? Boolean.TRUE : null,
                            null, requestedModelId);
            store.bindSession(connection.hash(), admission.sessionId(), 0L, null, 0L);
            ArrayNode configOptions = loadConfigOptions(tenant, admission.sessionId());
            String resultJson = mapper.writeValueAsString(
                    ManagedAcpFrames.sessionStateResult(admission.sessionId(), false, configOptions));
            if (!store.completeControlRequest(reservation.id(), admission.sessionId(), resultJson)) {
                store.unbindUnattachedSession(connection.hash(), admission.sessionId());
            }
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/new failed", failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private void handleSessionLoad(Connection connection, String rpcIdJson, JsonNode params) {
        WorkspaceSelection ws = workspace(params);
        String targetSessionId = params.path("sessionId").asText();
        if (targetSessionId.isEmpty()) {
            throw badParams("An ACP Session is required.");
        }
        store.reserveControlPending(connection.hash(), rpcIdJson, "session/load", targetSessionId,
                ws.workspaceId(), ws.cwdRelative());
        signalControl(connection.hash());
    }

    private void handleSessionResume(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        WorkspaceSelection ws = workspace(params);
        String targetSessionId = params.path("sessionId").asText();
        if (targetSessionId.isEmpty()) {
            throw badParams("An ACP Session is required.");
        }
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "session/resume", targetSessionId, ws.workspaceId(), ws.cwdRelative());
        TenantContext tenant = connection.tenant();
        try {
            PublicSession session = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            var stored = session.workspace();
            if (stored == null || !ws.workspaceId().equals(stored.workspaceId())
                    || !ws.cwdRelative().equals(stored.cwdRelative())) {
                throw badParams("The ACP working directory does not match the Session.");
            }
            long floorSeq = Math.max(0L, session.lastEventId());
            String activeTurnId = findActiveTurnId(tenant, targetSessionId);
            boolean bound = store.bindSession(connection.hash(), targetSessionId, floorSeq, activeTurnId, floorSeq);
            ArrayNode configOptions = loadConfigOptions(tenant, targetSessionId);
            String resultJson = mapper.writeValueAsString(ManagedAcpFrames.sessionStateResult(
                    targetSessionId, activeTurnId != null || !bound, configOptions));
            if (!store.completeControlRequest(reservation.id(), targetSessionId, resultJson)) {
                store.unbindUnattachedSession(connection.hash(), targetSessionId);
            }
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/resume failed", failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private void handleSessionList(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        WorkspaceSelection cwdFilter = parseOptionalListWorkspace(params);
        String cursor = optionalNonEmptyString(params.get("cursor"), "cursor");
        String archiveState = parseListArchiveState(params);
        String titleQuery = optionalNonEmptyString(params.get("titleQuery"), "titleQuery");
        int size = parseListSize(params);
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson, "session/list", null,
                cwdFilter == null ? null : cwdFilter.workspaceId(),
                cwdFilter == null ? null : cwdFilter.cwdRelative());
        TenantContext tenant = connection.tenant();
        try {
            List<PublicSession> matched = new ArrayList<>();
            String pageCursor = cursor;
            String nextCursor = null;
            for (int pageNum = 0; pageNum < MAX_LIST_FILTER_PAGES; pageNum++) {
                var page = sessions.listPublicSessions(tenant.tenantId(), tenant.actorId(),
                        pageCursor, size, archiveState, titleQuery);
                nextCursor = page.nextCursor();
                if (cwdFilter == null) {
                    matched.addAll(page.data());
                    break;
                }
                for (PublicSession candidate : page.data()) {
                    if (matchesWorkspace(candidate.workspace(), cwdFilter)) {
                        matched.add(candidate);
                    }
                }
                if (!matched.isEmpty() || !page.hasMore() || StringUtils.isBlank(nextCursor)) {
                    break;
                }
                pageCursor = nextCursor;
            }
            String resultJson = mapper.writeValueAsString(ManagedAcpFrames.sessionListResult(matched, nextCursor));
            store.completeControlRequest(reservation.id(), null, resultJson);
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/list failed", failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private void handleSessionClose(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        String targetSessionId = params.path("sessionId").asText();
        if (targetSessionId.isEmpty()) {
            throw badParams("An ACP Session is required.");
        }
        store.requireBinding(connection.hash(), targetSessionId);
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "session/close", targetSessionId, null, null);
        TenantContext tenant = connection.tenant();
        try {
            lifecycle.admitPublic(tenant.tenantId(), tenant.actorId(),
                    reservation.requestKey(), targetSessionId, OperationKind.CLOSE);
            store.closeSessionBinding(connection.hash(), targetSessionId);
            store.completeControlRequest(reservation.id(), targetSessionId,
                    mapper.writeValueAsString(ManagedAcpFrames.object()));
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/close failed", failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private String handleSessionPermission(Connection connection, String headerSessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        String rawRequestId = params.path("requestId").isTextual() ? params.path("requestId").asText() : "";
        String actionId = rawRequestId.startsWith(PERMISSION_PREFIX)
                ? rawRequestId.substring(PERMISSION_PREFIX.length()) : rawRequestId;
        if (actionId.isBlank()) {
            throw badParams("A non-empty requestId is required.");
        }
        String paramSessionId = optionalNonEmptyString(params.get("sessionId"), "sessionId");
        String explicitSessionId = paramSessionId != null ? paramSessionId
                : (StringUtils.isNotBlank(headerSessionId) ? headerSessionId : null);
        JsonNode outcome = params.path("outcome");
        String outcomeType = outcome.isObject() && outcome.path("outcome").isTextual()
                ? outcome.path("outcome").asText() : "";
        if (!"cancelled".equals(outcomeType) && !"selected".equals(outcomeType)) {
            throw badParams("The permission outcome must be selected or cancelled.");
        }
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "session/permission", explicitSessionId, null, null);
        TenantContext tenant = connection.tenant();
        String resolvedSessionId = null;
        try {
            ResolvedAction resolved = resolveActionForPermissionRpc(tenant, connection, explicitSessionId, actionId);
            JsonNode rawAnswers = params.has("answers") ? params.get("answers") : outcome.get("answers");
            boolean applied = applyActionDecision(tenant, connection, resolved.binding(), actionId,
                    resolved.action(), false, outcome, rawAnswers);
            if (!applied) {
                throw alreadyResolvedPermission();
            }
            resolvedSessionId = resolved.binding().sessionId();
            store.completeControlRequest(reservation.id(), resolvedSessionId,
                    mapper.writeValueAsString(ManagedAcpFrames.object()));
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/permission failed", failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
        return resolvedSessionId;
    }

    private void handleSessionCancelRequest(Connection connection, String sessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        requireMatchingSessionParam(sessionId, params);
        runSessionRequest(connection, sessionId, rpcIdJson, "session/cancel", key -> {
            cancelActiveTurn(connection.tenant(), connection, sessionId);
            return ManagedAcpFrames.object();
        });
    }

    private void handleSessionSetConfigOption(Connection connection, String sessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        requireMatchingSessionParam(sessionId, params);
        String configId = params.path("configId").asText();
        if (!"model".equals(configId) && !"mode".equals(configId)) {
            throw badParams("Unsupported configId.");
        }
        if (!params.path("value").isTextual() || params.path("value").asText().isBlank()) {
            throw badParams("A non-empty config value is required.");
        }
        String value = params.path("value").asText();
        if ("mode".equals(configId) && !APPROVAL_MODES.contains(value)) {
            throw badParams("Unsupported mode value.");
        }
        runSessionRequest(connection, sessionId, rpcIdJson, "session/set_config_option", key -> {
            TenantContext tenant = connection.tenant();
            if ("model".equals(configId)) {
                applyModelChange(tenant, sessionId, key, value);
            } else {
                applyModeChange(tenant, sessionId, key, value);
            }
            ObjectNode result = ManagedAcpFrames.object();
            result.set("configOptions", loadConfigOptions(tenant, sessionId));
            return result;
        });
    }

    private void handleSessionSetMode(Connection connection, String sessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        requireMatchingSessionParam(sessionId, params);
        String modeId = params.path("modeId").asText();
        if (!APPROVAL_MODES.contains(modeId)) {
            throw badParams("Unsupported modeId.");
        }
        runSessionRequest(connection, sessionId, rpcIdJson, "session/set_mode", key -> {
            applyModeChange(connection.tenant(), sessionId, key, modeId);
            return ManagedAcpFrames.object();
        });
    }

    private void handleSessionSetModel(Connection connection, String sessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        requireMatchingSessionParam(sessionId, params);
        String modelId = params.path("modelId").asText();
        if (modelId.isBlank()) {
            throw badParams("A non-empty modelId is required.");
        }
        runSessionRequest(connection, sessionId, rpcIdJson, "session/set_model", key -> {
            applyModelChange(connection.tenant(), sessionId, key, modelId);
            return ManagedAcpFrames.object();
        });
    }

    private void handleQwenHealth(Connection connection, String rpcIdJson) throws IOException {
        runControlRequest(connection, rpcIdJson, "_qwen/health", null,
                reservation -> ManagedAcpFrames.object().put("status", "ok"));
    }

    private void handleQwenSessionHeartbeat(Connection connection, String targetSessionId,
            String rpcIdJson) throws IOException {
        store.requireOpenBinding(connection.hash(), targetSessionId);
        runControlRequest(connection, rpcIdJson, "_qwen/session/heartbeat", targetSessionId, reservation -> {
            requireReadable(connection.tenant(), targetSessionId);
            return ManagedAcpFrames.object()
                    .put("sessionId", targetSessionId)
                    .put("lastSeenAt", store.databaseNowMillis());
        });
    }

    private void handleQwenSessionDetach(Connection connection, String targetSessionId,
            String rpcIdJson) throws IOException {
        store.requireBinding(connection.hash(), targetSessionId);
        runControlRequest(connection, rpcIdJson, "_qwen/session/detach", targetSessionId, reservation -> {
            store.closeSessionBinding(connection.hash(), targetSessionId);
            return ManagedAcpFrames.object().put("ok", true);
        });
    }

    private void handleQwenSessionUpdateMetadata(Connection connection, String targetSessionId,
            String rpcIdJson, JsonNode params) throws IOException {
        JsonNode metadataNode = params.get("metadata");
        if (metadataNode != null && !metadataNode.isNull() && !metadataNode.isObject()) {
            throw badParams("The metadata field must be an object.");
        }
        if ((metadataNode != null && metadataNode.has("pr") && !metadataNode.get("pr").isNull())
                || (params.has("pr") && !params.get("pr").isNull())) {
            throw badParams("Managed Agent only supports updating displayName via _qwen/session/update_metadata.");
        }
        String nestedName = optionalStringField(metadataNode == null ? null : metadataNode.get("displayName"),
                "metadata.displayName");
        String flatName = optionalStringField(params.get("displayName"), "displayName");
        if (nestedName != null && flatName != null && !nestedName.equals(flatName)) {
            throw badParams("Conflicting displayName values.");
        }
        String requestedName = nestedName != null ? nestedName : flatName;
        runControlRequest(connection, rpcIdJson, "_qwen/session/update_metadata", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            PublicSession updated = requestedName != null
                    ? sessions.renameSession(tenant.tenantId(), tenant.actorId(), reservation.requestKey(),
                            targetSessionId, requestedName).body()
                    : sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            ObjectNode result = ManagedAcpFrames.object();
            if (updated != null && updated.metadata() != null
                    && updated.metadata().get("title") instanceof String title && !title.isBlank()) {
                result.put("displayName", title);
            } else if (requestedName != null && !requestedName.isBlank()) {
                result.put("displayName", requestedName);
            }
            return result;
        });
    }

    private void handleQwenSessionsArchive(Connection connection, String rpcIdJson, JsonNode params)
            throws IOException {
        List<String> sessionIds = parseBulkSessionIds(params);
        optionalBoolean(params.get("resolveConflicts"), "resolveConflicts");
        boolean requireIdle = optionalBoolean(params.get("requireIdle"), "requireIdle");
        runControlRequest(connection, rpcIdJson, "_qwen/sessions/archive", null, reservation -> {
            TenantContext tenant = connection.tenant();
            String key = reservation.requestKey();
            ObjectNode result = ManagedAcpFrames.object();
            ArrayNode archived = result.putArray("archived");
            ArrayNode alreadyArchived = result.putArray("alreadyArchived");
            result.putArray("resolvedConflicts");
            ArrayNode notFound = result.putArray("notFound");
            ArrayNode errors = result.putArray("errors");
            for (String sid : sessionIds) {
                if (!store.touchControlRequest(reservation.id())) {
                    break;
                }
                try {
                    PublicSession current = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), sid);
                    if ("archived".equalsIgnoreCase(current.status())) {
                        alreadyArchived.add(sid);
                        continue;
                    }
                    if (requireIdle && current.activeTurn() != null) {
                        addBulkError(errors, sid, "Session has an active turn.");
                        continue;
                    }
                    lifecycle.admitPublic(tenant.tenantId(), tenant.actorId(),
                            itemRequestKey(key, sid), sid, OperationKind.ARCHIVE);
                    store.closeSessionBinding(connection.hash(), sid);
                    archived.add(sid);
                } catch (ManagedAgentException refused) {
                    if (refused.getStatus() == 404) {
                        notFound.add(sid);
                    } else {
                        addBulkError(errors, sid, refused.getMessage());
                    }
                }
            }
            return result;
        });
    }

    private void handleQwenSessionsUnarchive(Connection connection, String rpcIdJson, JsonNode params)
            throws IOException {
        List<String> sessionIds = parseBulkSessionIds(params);
        optionalBoolean(params.get("resolveConflicts"), "resolveConflicts");
        runControlRequest(connection, rpcIdJson, "_qwen/sessions/unarchive", null, reservation -> {
            TenantContext tenant = connection.tenant();
            String key = reservation.requestKey();
            ObjectNode result = ManagedAcpFrames.object();
            ArrayNode unarchived = result.putArray("unarchived");
            ArrayNode alreadyActive = result.putArray("alreadyActive");
            result.putArray("resolvedConflicts");
            ArrayNode notFound = result.putArray("notFound");
            ArrayNode errors = result.putArray("errors");
            for (String sid : sessionIds) {
                if (!store.touchControlRequest(reservation.id())) {
                    break;
                }
                try {
                    PublicSession current = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), sid);
                    if ("active".equalsIgnoreCase(current.status()) || "closed".equalsIgnoreCase(current.status())) {
                        alreadyActive.add(sid);
                        continue;
                    }
                    sessions.unarchiveSession(tenant.tenantId(), tenant.actorId(), itemRequestKey(key, sid), sid);
                    unarchived.add(sid);
                } catch (ManagedAgentException refused) {
                    if (refused.getStatus() == 404) {
                        notFound.add(sid);
                    } else {
                        addBulkError(errors, sid, refused.getMessage());
                    }
                }
            }
            return result;
        });
    }

    private void handleQwenSessionsDelete(Connection connection, String rpcIdJson, JsonNode params)
            throws IOException {
        List<String> sessionIds = parseBulkSessionIds(params);
        boolean requireIdle = optionalBoolean(params.get("requireIdle"), "requireIdle");
        runControlRequest(connection, rpcIdJson, "_qwen/sessions/delete", null, reservation -> {
            TenantContext tenant = connection.tenant();
            String key = reservation.requestKey();
            ObjectNode result = ManagedAcpFrames.object();
            ArrayNode removed = result.putArray("removed");
            ArrayNode notFound = result.putArray("notFound");
            ArrayNode errors = result.putArray("errors");
            for (String sid : sessionIds) {
                if (!store.touchControlRequest(reservation.id())) {
                    break;
                }
                try {
                    PublicSession current = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), sid);
                    if (requireIdle && current.activeTurn() != null) {
                        addBulkError(errors, sid, "Session has an active turn.");
                        continue;
                    }
                    lifecycle.admitPublic(tenant.tenantId(), tenant.actorId(),
                            itemRequestKey(key, sid), sid, OperationKind.DELETE);
                    store.closeSessionBinding(connection.hash(), sid);
                    removed.add(sid);
                } catch (ManagedAgentException refused) {
                    if (refused.getStatus() == 404) {
                        notFound.add(sid);
                    } else {
                        addBulkError(errors, sid, refused.getMessage());
                    }
                }
            }
            return result;
        });
    }

    private void handleQwenSessionContext(Connection connection, String targetSessionId,
            String rpcIdJson) throws IOException {
        runControlRequest(connection, rpcIdJson, "_qwen/session/context", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            PublicSession session = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            return ManagedAcpFrames.sessionContextResult(targetSessionId, session.workspace(),
                    loadConfigOptions(tenant, targetSessionId));
        });
    }

    private void handleQwenSessionContextUsage(Connection connection, String targetSessionId,
            String rpcIdJson, JsonNode params) throws IOException {
        boolean detail = optionalBoolean(params.get("detail"), "detail");
        runControlRequest(connection, rpcIdJson, "_qwen/session/context_usage", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            PublicSession session = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            JsonNode diag = diagnostics.context(tenant.tenantId(), tenant.actorId(), targetSessionId);
            return ManagedAcpFrames.sessionContextUsageResult(targetSessionId, session.workspace(), diag, detail);
        });
    }

    private void handleQwenSessionArtifacts(Connection connection, String targetSessionId,
            String rpcIdJson) throws IOException {
        runControlRequest(connection, rpcIdJson, "_qwen/session/artifacts", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            PublicSession session = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            List<ArtifactResponse> list;
            try {
                var page = artifacts.page(tenant, targetSessionId, null, MAX_ACP_PAGE_SIZE);
                list = page == null || page.data() == null ? List.of() : page.data();
            } catch (ManagedAgentException unavailable) {
                if (unavailable.getStatus() == 404 && "artifact_not_found".equals(unavailable.getCode())
                        && !"deleting".equalsIgnoreCase(session.status())) {
                    list = List.of();
                } else {
                    throw unavailable;
                }
            }
            return ManagedAcpFrames.sessionArtifactsResult(targetSessionId, list,
                    store.databaseNowMillis(), MAX_ACP_PAGE_SIZE);
        });
    }

    private void handleQwenSessionTasks(Connection connection, String targetSessionId,
            String rpcIdJson, JsonNode params) throws IOException {
        optionalBoolean(params.get("includeWorkflows"), "includeWorkflows");
        runControlRequest(connection, rpcIdJson, "_qwen/session/tasks", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            PublicSession session = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), targetSessionId);
            var page = tasks.listPublicTasks(tenant.tenantId(), tenant.actorId(),
                    targetSessionId, null, MAX_ACP_PAGE_SIZE);
            List<PublicTask> items = page == null || page.data() == null ? List.of() : page.data();
            return ManagedAcpFrames.sessionTasksResult(targetSessionId, session.workspace(),
                    items, store.databaseNowMillis());
        });
    }

    private void handleQwenSessionTasksCancel(Connection connection, String targetSessionId,
            String rpcIdJson, JsonNode params) throws IOException {
        String taskId = params.path("taskId").isTextual() ? params.path("taskId").asText() : "";
        if (taskId.isBlank()) {
            throw badParams("A non-empty taskId is required.");
        }
        String kind = optionalNonEmptyString(params.get("kind"), "kind");
        if (kind != null && !TASK_CANCEL_KINDS.contains(kind)) {
            throw badParams("Unsupported task cancel kind.");
        }
        String source = optionalNonEmptyString(params.get("source"), "source");
        if (source != null && (!"cron".equals(kind) || !TASK_CANCEL_CRON_SOURCES.contains(source))) {
            throw badParams("Task cancel source is only valid for kind cron.");
        }
        runControlRequest(connection, rpcIdJson, "_qwen/session/tasks/cancel", targetSessionId, reservation -> {
            TenantContext tenant = connection.tenant();
            if ("cron".equals(kind)) {
                requireReadable(tenant, targetSessionId);
                return ManagedAcpFrames.object().put("cancelled", false);
            }
            try {
                taskCancels.cancelPublic(tenant.tenantId(), tenant.actorId(), reservation.requestKey(),
                        targetSessionId, taskId);
                return ManagedAcpFrames.object().put("cancelled", true);
            } catch (ManagedAgentException refused) {
                if (refused.getStatus() == 409 && "task_action_unavailable".equals(refused.getCode())) {
                    return ManagedAcpFrames.object().put("cancelled", false);
                }
                throw refused;
            }
        });
    }

    private void handleQwenSessionBtw(Connection connection, String targetSessionId, String rpcIdJson,
            JsonNode params) throws IOException {
        JsonNode rawQuestion = params.get("question");
        if (rawQuestion == null || !rawQuestion.isTextual()
                || rawQuestion.asText().trim().isEmpty()
                || rawQuestion.asText().length() > MAX_BTW_QUESTION_LENGTH) {
            throw badParams("question must be a non-empty string of at most 4096 characters.");
        }
        admitSideQueryControlRequest(connection, targetSessionId, rpcIdJson, "_qwen/session/btw",
                "btw", rawQuestion.asText().trim());
    }

    private void handleQwenSessionRecap(Connection connection, String targetSessionId,
            String rpcIdJson) throws IOException {
        admitSideQueryControlRequest(connection, targetSessionId, rpcIdJson, "_qwen/session/recap", "recap", null);
    }

    private void admitSideQueryControlRequest(Connection connection, String targetSessionId, String rpcIdJson,
            String method, String kind, String question) throws IOException {
        ControlReservation reservation = store.reserveAsyncControlPending(
                connection.hash(), rpcIdJson, method, targetSessionId, null);
        TenantContext tenant = connection.tenant();
        try {
            var request = new ManagedSideQueryModels.Create(kind, "manual", question,
                    reservation.requestKey(), null, null);
            ManagedSideQueryModels.Query query = sideQueries.create(
                    tenant.tenantId(), tenant.actorId(), targetSessionId, request);
            if (query.terminal()) {
                settleSideQueryControlRow(reservation.id(), method, targetSessionId, query);
            } else {
                long deadlineAt = query.deadlineAt() > 0L
                        ? query.deadlineAt() + ASYNC_SIDE_QUERY_GRACE_MILLIS
                        : store.databaseNowMillis() + ManagedSideQueryModels.DEADLINE_MILLIS
                                + ASYNC_SIDE_QUERY_GRACE_MILLIS;
                store.attachAsyncControlRef(reservation.id(), query.queryId(), deadlineAt);
            }
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP {} admission failed", method, failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private void handleQwenSessionShell(Connection connection, String targetSessionId, String rpcIdJson,
            JsonNode params) {
        WorkspaceUserShellService userShell = userShellProvider.getIfAvailable();
        if (userShell == null) {
            throw new ManagedAgentException(403, "session_shell_disabled",
                    "Direct session shell is disabled for this server.");
        }
        store.requireOpenBinding(connection.hash(), targetSessionId);
        JsonNode rawCommand = params.get("command");
        if (rawCommand == null || !rawCommand.isTextual()
                || rawCommand.asText().isBlank()
                || rawCommand.asText().length() > MAX_SHELL_COMMAND_LENGTH
                || rawCommand.asText().indexOf(0) >= 0) {
            throw badParams("command must be a non-empty string of at most 8192 characters.");
        }
        String command = rawCommand.asText();
        long deadlineAt = store.databaseNowMillis() + asyncShellDeadlineMillis;
        ControlReservation reservation = store.reserveAsyncControlPending(
                connection.hash(), rpcIdJson, "_qwen/session/shell", targetSessionId, deadlineAt);
        TenantContext tenant = connection.tenant();
        try {
            executor.execute(() -> {
                try {
                    UserShellCommandResult result = userShell.execute(
                            tenant.tenantId(), tenant.actorId(), targetSessionId, command);
                    store.completeControlRequest(reservation.id(), targetSessionId,
                            mapper.writeValueAsString(ManagedAcpFrames.sessionShellResult(result)));
                } catch (ManagedAgentException refused) {
                    store.failControlRequest(reservation.id(), refused.getStatus(),
                            refused.getCode(), refused.getMessage());
                } catch (IOException | RuntimeException failure) {
                    LOG.warn("ACP _qwen/session/shell execution failed", failure);
                    store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
                } finally {
                    signalControl(connection.hash());
                }
            });
        } catch (RejectedExecutionException overloaded) {
            store.failControlRequest(reservation.id(), 503, "acp_overloaded",
                    "The server is overloaded; retry later.");
            signalControl(connection.hash());
        }
    }

    private void handleQwenFileList(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        VirtualWorkspacePath target = parseWorkspaceFilePath(params, false);
        runControlRequest(connection, rpcIdJson, "_qwen/file/list", null, reservation -> {
            TenantContext tenant = connection.tenant();
            WorkspaceFileStore.QueryResult result = workspaceFiles.query(
                    tenant.tenantId(), tenant.actorId(), target.selection().workspaceId(), ".",
                    target.selection().cwdRelative(), "", null);
            return ManagedAcpFrames.fileListResult(target.rawPath(), result);
        });
    }

    private void handleQwenFileRead(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        VirtualWorkspacePath target = parseWorkspaceFilePath(params, true);
        Integer maxBytes = parseOptionalIntInRange(params.get("maxBytes"), "maxBytes", 1, MAX_FILE_READ_BYTES);
        Integer line = parseOptionalIntInRange(params.get("line"), "line", 1, Integer.MAX_VALUE);
        Integer limit = parseOptionalIntInRange(params.get("limit"), "limit", 1, MAX_FILE_LINE_LIMIT);
        Integer cursorLine = parseFileCursorLine(params.get("cursor"));
        if (cursorLine != null && line != null) {
            throw badParams("cursor and line are mutually exclusive.");
        }
        Integer startLine = cursorLine != null ? cursorLine : line;
        runControlRequest(connection, rpcIdJson, "_qwen/file/read", null, reservation -> {
            TenantContext tenant = connection.tenant();
            WorkspaceFileStore.FileResult file = workspaceFiles.read(
                    tenant.tenantId(), tenant.actorId(), target.selection().workspaceId(), ".",
                    target.selection().cwdRelative(), null);
            return ManagedAcpFrames.fileReadResult(target.rawPath(), file, startLine, limit, maxBytes);
        });
    }

    private ControlRequest pollAsyncControlRequest(Connection connection, ControlRequest row) throws IOException {
        if ("_qwen/session/btw".equals(row.method()) || "_qwen/session/recap".equals(row.method())) {
            if (row.externalRef() == null) {
                if (store.databaseNowMillis() - row.gmtModified() > admittingStaleMillis) {
                    return failPendingControlRow(row, 500, "acp_request_failed", "The ACP request timed out.");
                }
                return null;
            }
            TenantContext tenant = connection.tenant();
            ManagedSideQueryModels.Query snapshot;
            try {
                snapshot = sideQueries.get(tenant.tenantId(), tenant.actorId(), row.sessionId(), row.externalRef());
            } catch (ManagedAgentException refused) {
                return failPendingControlRow(row, refused.getStatus(), refused.getCode(), refused.getMessage());
            } catch (RuntimeException failure) {
                LOG.warn("ACP {} side-query poll failed", row.method(), failure);
                return null;
            }
            if (snapshot.terminal()) {
                return settleSideQueryControlRow(row, snapshot);
            }
            if (row.deadlineAt() != null && store.databaseNowMillis() > row.deadlineAt()) {
                return failPendingControlRow(row, 504, "side_query_expired", "The side query timed out.");
            }
            return null;
        }
        long now = store.databaseNowMillis();
        boolean expired = row.deadlineAt() != null
                ? now > row.deadlineAt()
                : now - row.gmtModified() > admittingStaleMillis;
        if (expired) {
            return failPendingControlRow(row, 504, "acp_request_timeout", "The ACP shell command timed out.");
        }
        return null;
    }

    private void settleSideQueryControlRow(long rowId, String method, String sessionId,
            ManagedSideQueryModels.Query query) throws IOException {
        SideQueryOutcome outcome = mapSideQueryOutcome(method, sessionId, query);
        if (outcome.result() != null) {
            store.completeControlRequest(rowId, sessionId, mapper.writeValueAsString(outcome.result()));
        } else {
            store.failControlRequest(rowId, outcome.errorStatus(), outcome.errorCode(), outcome.errorMessage());
        }
    }

    private ControlRequest settleSideQueryControlRow(ControlRequest row,
            ManagedSideQueryModels.Query query) throws IOException {
        SideQueryOutcome outcome = mapSideQueryOutcome(row.method(), row.sessionId(), query);
        if (outcome.result() != null) {
            String resultJson = mapper.writeValueAsString(outcome.result());
            if (!store.completeControlRequest(row.id(), row.sessionId(), resultJson)) {
                return null;
            }
            return new ControlRequest(row.id(), row.rpcIdJson(), row.streamScope(), row.method(),
                    row.sessionId(), row.workspaceId(), row.cwdRelative(), "COMPLETED", resultJson,
                    null, null, null, row.emittedEventId(), row.externalRef(), row.deadlineAt(), row.gmtModified());
        }
        return failPendingControlRow(row, outcome.errorStatus(), outcome.errorCode(), outcome.errorMessage());
    }

    private ControlRequest failPendingControlRow(ControlRequest row, int status, String code, String message) {
        if (!store.failControlRequest(row.id(), status, code, message)) {
            return null;
        }
        return new ControlRequest(row.id(), row.rpcIdJson(), row.streamScope(), row.method(),
                row.sessionId(), row.workspaceId(), row.cwdRelative(), "FAILED", null,
                code, status, message, row.emittedEventId(), row.externalRef(), row.deadlineAt(), row.gmtModified());
    }

    private static SideQueryOutcome mapSideQueryOutcome(String method, String sessionId,
            ManagedSideQueryModels.Query query) {
        boolean recap = "_qwen/session/recap".equals(method);
        String status = query.status();
        if ("completed".equals(status)) {
            String text = "success".equals(query.outcome()) ? query.text() : null;
            return new SideQueryOutcome(
                    recap ? ManagedAcpFrames.sessionRecapResult(sessionId, text)
                            : ManagedAcpFrames.sessionBtwResult(sessionId, text),
                    0, null, null);
        }
        if ("failed".equals(status) && recap) {
            return new SideQueryOutcome(ManagedAcpFrames.sessionRecapResult(sessionId, null), 0, null, null);
        }
        if ("cancelled".equals(status)) {
            return new SideQueryOutcome(null, 409, "side_query_cancelled", "The side query was cancelled.");
        }
        if ("interrupted".equals(status)) {
            if ("side_query_expired".equals(query.errorCode())) {
                return new SideQueryOutcome(null, 504, "side_query_expired", "The side query timed out.");
            }
            return new SideQueryOutcome(null, 503,
                    StringUtils.isNotBlank(query.errorCode()) ? query.errorCode() : "side_query_interrupted",
                    "The side query was interrupted.");
        }
        String code = StringUtils.isNotBlank(query.errorCode()) ? query.errorCode() : "side_query_failed";
        return new SideQueryOutcome(null, 502, code, "The side query failed.");
    }

    private static VirtualWorkspacePath parseWorkspaceFilePath(JsonNode params, boolean requireNonRoot) {
        JsonNode rawNode = params.get("path");
        if (rawNode == null || !rawNode.isTextual() || rawNode.asText().isBlank()) {
            throw badParams("A workspace path under /workspaces/<workspaceId> is required.");
        }
        String rawPath = rawNode.asText();
        String normalized = rawPath;
        if (requireNonRoot && normalized.endsWith("/")) {
            throw badParams("A workspace file path must not end with a slash.");
        }
        if (!requireNonRoot && normalized.length() > WORKSPACES.length() && normalized.endsWith("/")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        if (!normalized.startsWith(WORKSPACES) || normalized.length() == WORKSPACES.length()
                || normalized.contains("\\")) {
            throw badParams("Use /workspaces/<workspaceId> as the ACP workspace path.");
        }
        String[] parts = normalized.substring(WORKSPACES.length()).split("/", 2);
        if (".".equals(parts[0]) || "..".equals(parts[0]) || (parts.length == 2 && parts[1].startsWith("/"))) {
            throw badParams("The ACP workspace path is invalid.");
        }
        String rel = parts.length == 1 || parts[1].isEmpty() ? "." : parts[1];
        WorkspaceSelection selection = new WorkspaceSelection(parts[0], rel);
        if (requireNonRoot && ".".equals(selection.cwdRelative())) {
            throw badParams("A workspace file path under /workspaces/<workspaceId>/... is required.");
        }
        return new VirtualWorkspacePath(rawPath, selection);
    }

    private static Integer parseOptionalIntInRange(JsonNode node, String field, int min, int max) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isIntegralNumber() || !node.canConvertToInt()) {
            throw badParams("The " + field + " field must be an integer.");
        }
        int value = node.intValue();
        if (value < min || value > max) {
            throw badParams("The " + field + " field is out of range.");
        }
        return value;
    }

    private static Integer parseFileCursorLine(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual() || node.asText().isEmpty() || node.asText().length() > MAX_FILE_CURSOR_CHARS) {
            throw badParams("The cursor field must be a non-empty string.");
        }
        String cursor = node.asText();
        if (!cursor.startsWith("line:") || cursor.length() <= 5) {
            throw badParams("Invalid file read cursor.");
        }
        String digits = cursor.substring(5);
        for (int index = 0; index < digits.length(); index++) {
            char ch = digits.charAt(index);
            if (ch < '0' || ch > '9') {
                throw badParams("Invalid file read cursor.");
            }
        }
        try {
            int line = Integer.parseInt(digits);
            if (line < 1) {
                throw badParams("Invalid file read cursor.");
            }
            return line;
        } catch (NumberFormatException overflow) {
            throw badParams("Invalid file read cursor.");
        }
    }

    private void runControlRequest(Connection connection, String rpcIdJson, String method, String sessionId,
            ControlRequestAction action) throws IOException {
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                method, sessionId, null, null);
        try {
            JsonNode result = action.execute(reservation);
            if (!store.completeControlRequest(reservation.id(), sessionId, mapper.writeValueAsString(result))) {
                LOG.warn("ACP {} control request {} was already settled before completion", method, reservation.id());
            }
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP {} failed", method, failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        } finally {
            signalControl(connection.hash());
        }
    }

    private static List<String> parseBulkSessionIds(JsonNode params) {
        JsonNode node = params.get("sessionIds");
        if (node == null || !node.isArray() || node.isEmpty() || node.size() > MAX_BULK_SESSION_IDS) {
            throw badParams("sessionIds must be an array of 1 to 100 session IDs.");
        }
        Set<String> ids = new LinkedHashSet<>();
        for (JsonNode item : node) {
            if (item == null || !item.isTextual() || item.asText().isBlank() || item.asText().length() > 64) {
                throw badParams("Each sessionId must be a non-empty string of at most 64 characters.");
            }
            ids.add(item.asText());
        }
        return List.copyOf(ids);
    }

    private static boolean optionalBoolean(JsonNode node, String field) {
        if (node == null || node.isNull()) {
            return false;
        }
        if (!node.isBoolean()) {
            throw badParams("The " + field + " field must be a boolean.");
        }
        return node.booleanValue();
    }

    private static String optionalStringField(JsonNode node, String field) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual()) {
            throw badParams("The " + field + " field must be a string.");
        }
        return node.asText();
    }

    private static String itemRequestKey(String requestKey, String sessionId) {
        return UUID.nameUUIDFromBytes((requestKey + ":" + sessionId).getBytes(StandardCharsets.UTF_8)).toString();
    }

    private static void addBulkError(ArrayNode errors, String sessionId, String message) {
        errors.addObject().put("sessionId", sessionId).put("error", message == null ? "Request failed." : message);
    }

    private static String resolveSessionId(String headerSessionId, JsonNode params) {
        String paramSessionId = params.path("sessionId").isTextual() ? params.path("sessionId").asText() : "";
        String resolved;
        if (headerSessionId != null && !headerSessionId.isEmpty()) {
            if (!paramSessionId.isEmpty() && !headerSessionId.equals(paramSessionId)) {
                throw badParams("The ACP Session IDs differ.");
            }
            resolved = headerSessionId;
        } else if (!paramSessionId.isEmpty()) {
            resolved = paramSessionId;
        } else {
            throw badParams("An ACP Session is required.");
        }
        if (resolved.length() > 64) {
            throw badParams("The ACP Session ID is too long.");
        }
        return resolved;
    }

    private static void requireMatchingSessionParam(String sessionId, JsonNode params) {
        if (!sessionId.equals(params.path("sessionId").asText())) {
            throw badParams("The request requires a matching Session ID.");
        }
    }

    private void runSessionRequest(Connection connection, String sessionId, String rpcIdJson,
            String method, SessionRequestAction action) throws IOException {
        store.requireOpenBinding(connection.hash(), sessionId);
        ControlReservation reservation = store.reserveSessionPending(connection.hash(), rpcIdJson, method, sessionId);
        try {
            JsonNode result = action.execute(reservation.requestKey());
            store.completeControlRequest(reservation.id(), sessionId, mapper.writeValueAsString(result));
        } catch (ManagedAgentException refused) {
            store.failControlRequest(reservation.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP {} failed", method, failure);
            store.failControlRequest(reservation.id(), 500, "acp_request_failed", "The ACP request failed.");
        }
    }

    private void applyModelChange(TenantContext tenant, String sessionId, String key, String modelId) {
        WebShellSessionModels current = sessions.queryWebShellSessionModels(
                tenant.tenantId(), tenant.actorId(), sessionId);
        if (current == null) {
            throw new ManagedAgentException(409, "unsupported_feature", "Model selection is unavailable.");
        }
        long expectedRevision = current.modelSelection() == null ? 0L : current.modelSelection().revision();
        sessions.changeWebShellSessionModel(tenant.tenantId(), tenant.actorId(),
                sessionId, key, modelId, expectedRevision);
    }

    private void applyModeChange(TenantContext tenant, String sessionId, String key, String modeId) {
        WebShellSessionApproval current = sessions.queryWebShellSessionApproval(
                tenant.tenantId(), tenant.actorId(), sessionId);
        if (current == null) {
            throw new ManagedAgentException(409, "unsupported_feature", "Approval mode selection is unavailable.");
        }
        String baseMode = StringUtils.isNotBlank(current.approvalMode()) ? current.approvalMode() : "default";
        if ("plan".equals(modeId)) {
            sessions.changeWebShellSessionApproval(tenant.tenantId(), tenant.actorId(),
                    sessionId, key, baseMode, current.approvalRevision(), Boolean.TRUE);
        } else {
            Boolean planMode = current.planMode() ? Boolean.FALSE : null;
            sessions.changeWebShellSessionApproval(tenant.tenantId(), tenant.actorId(),
                    sessionId, key, modeId, current.approvalRevision(), planMode);
        }
    }

    private ArrayNode loadConfigOptions(TenantContext tenant, String sessionId) {
        WebShellSessionApproval approval = null;
        try {
            approval = sessions.queryWebShellSessionApproval(tenant.tenantId(), tenant.actorId(), sessionId);
        } catch (ManagedAgentException refused) {
            if (isSessionRevocation(refused)) {
                throw refused;
            }
            if (refused.getStatus() != 400 && refused.getStatus() != 409) {
                LOG.debug("Ignoring transient approval query error for ACP session {}", sessionId);
            }
        }
        WebShellSessionModels models = null;
        try {
            models = sessions.queryWebShellSessionModels(tenant.tenantId(), tenant.actorId(), sessionId);
        } catch (ManagedAgentException refused) {
            if (isSessionRevocation(refused)) {
                throw refused;
            }
            if (refused.getStatus() != 400 && refused.getStatus() != 409) {
                LOG.debug("Ignoring transient model query error for ACP session {}", sessionId);
            }
        }
        return ManagedAcpFrames.configOptions(approval, models);
    }

    private void handleSessionPrompt(Connection connection, String sessionId, String rpcIdJson, JsonNode params) {
        if (!sessionId.equals(params.path("sessionId").asText())) {
            throw badParams("The prompt requires a matching Session ID.");
        }
        JsonNode content = params.path("prompt");
        if (!content.isArray() || content.isEmpty() || content.size() > 100) {
            throw badParams("A non-empty prompt array is required.");
        }
        List<InputBlock> input = new ArrayList<>();
        for (JsonNode block : content) {
            input.add(toInputBlock(block));
        }
        TenantContext tenant = connection.tenant();
        String promptKey = store.reservePrompt(connection.hash(), sessionId, rpcIdJson);
        String admittedTurnId = null;
        try {
            var admission = sessions.submitTurn(tenant.tenantId(), tenant.actorId(), promptKey, sessionId, input);
            admittedTurnId = admission.turnId();
            TrackingResult tracked = store.markPromptTracking(connection.hash(), sessionId, promptKey, admittedTurnId);
            if (tracked != TrackingResult.TRACKING) {
                cancelOrphanedTurn(tenant, sessionId, promptKey, admittedTurnId);
            }
        } catch (ManagedAgentException refused) {
            if (admittedTurnId != null) {
                cancelOrphanedTurn(tenant, sessionId, promptKey, admittedTurnId);
            }
            store.markPromptError(connection.hash(), sessionId, promptKey,
                    refused.getStatus(), refused.getCode(), refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP session/prompt failed", failure);
            if (admittedTurnId != null) {
                cancelOrphanedTurn(tenant, sessionId, promptKey, admittedTurnId);
            }
            store.markPromptError(connection.hash(), sessionId, promptKey,
                    500, "acp_request_failed", "The ACP request failed.");
        }
    }

    private void cancelOrphanedTurn(TenantContext tenant, String sessionId, String promptKey, String turnId) {
        try {
            sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + promptKey, sessionId, turnId);
        } catch (RuntimeException ignored) {
            LOG.debug("Best-effort cancel of orphaned ACP Turn {} failed", turnId);
        }
    }

    void serveControlStream(ControlAttachment attachment, Long resumeAfter, FrameSink sink) {
        Connection connection = attachment.connection();
        String connHash = connection.hash();
        long gen = attachment.generation();
        long cursorId = resumeAfter != null ? resumeAfter : connection.controlLastEmittedId();
        long heartbeatNanos = settings.getEvents().getHeartbeatInterval().toNanos();
        long nextHeartbeat = System.nanoTime() + heartbeatNanos;
        long nextRenew = System.nanoTime() + LEASE_RENEW_NANOS;
        long maxIdleMs = Math.min(Math.max(settings.getEvents().getPollInterval().toMillis() * 5L,
                CONTROL_POLL_MILLIS), MAX_CONTROL_IDLE_POLL_MILLIS);
        long idleWaitMs = CONTROL_POLL_MILLIS;
        boolean flushed = false;
        String signalKey = "c:" + connHash;
        LocalSignal signal = retainSignal(signalKey);
        try {
            while (store.isControlWriterActive(connHash, gen)) {
                long now = System.nanoTime();
                if (now >= nextRenew) {
                    if (!store.renewControlLease(connHash, gen)) {
                        return;
                    }
                    nextRenew = now + LEASE_RENEW_NANOS;
                }
                List<ControlRequest> rows = store.listControlRequestsForStream(connHash, cursorId);
                boolean wrote = false;
                boolean waitingSyncPending = false;
                boolean waitingAsyncPending = false;
                for (ControlRequest row : rows) {
                    if (row.emittedEventId() != null && row.emittedEventId() <= cursorId) {
                        continue;
                    }
                    if ("session/load".equals(row.method())) {
                        Long replyId = row.emittedEventId() != null
                                ? row.emittedEventId()
                                : store.assignControlRequestEventId(connHash, gen, row.id());
                        if (replyId == null) {
                            return;
                        }
                        if (replyId <= cursorId) {
                            continue;
                        }
                        cursorId = deliverSessionLoad(connection, gen, row, replyId, cursorId, sink);
                    } else if ("PENDING".equals(row.state())) {
                        if (ManagedAcpStore.ASYNC_CONTROL_METHODS.contains(row.method())) {
                            ControlRequest settled = pollAsyncControlRequest(connection, row);
                            if (settled == null) {
                                waitingAsyncPending = true;
                                continue;
                            }
                            row = settled;
                        } else if (store.databaseNowMillis() - row.gmtModified() > admittingStaleMillis) {
                            ControlRequest timedOut = failPendingControlRow(row, 500, "acp_request_failed",
                                    "The ACP request timed out.");
                            if (timedOut == null) {
                                waitingSyncPending = true;
                                continue;
                            }
                            row = timedOut;
                        } else {
                            waitingSyncPending = true;
                            continue;
                        }
                        Long replyId = row.emittedEventId() != null
                                ? row.emittedEventId()
                                : store.assignControlRequestEventId(connHash, gen, row.id());
                        if (replyId == null) {
                            return;
                        }
                        if (replyId <= cursorId) {
                            continue;
                        }
                        cursorId = deliverControlReply(row, replyId, sink);
                    } else {
                        Long replyId = row.emittedEventId() != null
                                ? row.emittedEventId()
                                : store.assignControlRequestEventId(connHash, gen, row.id());
                        if (replyId == null) {
                            return;
                        }
                        if (replyId <= cursorId) {
                            continue;
                        }
                        cursorId = deliverControlReply(row, replyId, sink);
                    }
                    // Checkpoint per row so a mid-batch crash resumes after the last flushed reply.
                    store.recordControlEmittedId(connHash, gen, cursorId);
                    flushed = true;
                    wrote = true;
                    idleWaitMs = CONTROL_POLL_MILLIS;
                    nextHeartbeat = System.nanoTime() + heartbeatNanos;
                }
                if (!wrote) {
                    if (!flushed || System.nanoTime() >= nextHeartbeat) {
                        sink.keepalive();
                        flushed = true;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    long remainingMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(nextHeartbeat - System.nanoTime()));
                    long waitMs = waitingSyncPending
                            ? ADMITTING_WAIT_MILLIS
                            : (waitingAsyncPending ? asyncPollMillis : idleWaitMs);
                    signal.await(Math.min(waitMs, remainingMs));
                    if (!waitingSyncPending && !waitingAsyncPending) {
                        idleWaitMs = Math.min(idleWaitMs * 2L, maxIdleMs);
                    }
                }
            }
        } catch (ManagedAgentException failure) {
            if (isControlRevocation(failure)) {
                LOG.debug("ACP control stream access revoked");
                closeControlForRevocation(connection, gen);
            } else {
                LOG.debug("ACP control stream interrupted by transient error: {}", failure.getCode());
            }
        } catch (IOException disconnected) {
            LOG.debug("ACP control stream closed before completing delivery");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } finally {
            releaseSignal(signalKey, signal);
            store.releaseControlLease(connHash, gen);
        }
    }

    private long deliverControlReply(ControlRequest row, long replyId, FrameSink sink) throws IOException {
        sink.send(replyId, controlReplyFrame(row));
        if ("COMPLETED".equals(row.state()) && row.sessionId() != null) {
            if ("session/new".equals(row.method()) || "session/resume".equals(row.method())) {
                sink.onSessionReady(row.sessionId());
            } else if ("session/close".equals(row.method()) || "_qwen/session/detach".equals(row.method())) {
                sink.onSessionClosed(row.sessionId());
            }
        }
        return replyId;
    }

    private JsonNode controlReplyFrame(ControlRequest row) throws IOException {
        JsonNode rpcId = mapper.readTree(row.rpcIdJson());
        if ("COMPLETED".equals(row.state())) {
            return ManagedAcpFrames.result(rpcId, mapper.readTree(row.resultJson()));
        }
        return errorFrame(rpcId,
                row.errorStatus() == null ? 500 : row.errorStatus(),
                row.errorCode() == null ? "acp_request_failed" : row.errorCode(),
                row.errorMessage() == null ? "The ACP request failed." : row.errorMessage());
    }

    private long deliverSessionLoad(Connection connection, long gen, ControlRequest row, long replyId, long cursorId,
            FrameSink sink) throws IOException, InterruptedException {
        long blockBase = replyId - CONTROL_REPLY_SLOT;
        JsonNode rpcId = mapper.readTree(row.rpcIdJson());
        if ("FAILED".equals(row.state())) {
            sink.send(replyId, errorFrame(rpcId,
                    row.errorStatus() == null ? 500 : row.errorStatus(),
                    row.errorCode() == null ? "acp_request_failed" : row.errorCode(),
                    row.errorMessage() == null ? "The ACP request failed." : row.errorMessage()));
            return replyId;
        }
        TenantContext tenant = connection.tenant();
        String sessionId = row.sessionId();
        long currentCursor = cursorId;
        try {
            var stored = sessions.getPublicSessionMetadata(tenant.tenantId(), tenant.actorId(), sessionId).workspace();
            if (stored == null || !row.workspaceId().equals(stored.workspaceId())
                    || !row.cwdRelative().equals(stored.cwdRelative())) {
                throw badParams("The ACP working directory does not match the Session.");
            }
            String pageCursor = null;
            long snapshotSequence = 0L;
            String snapshotActiveTurnId = null;
            boolean firstPage = true;
            Set<String> tools = new HashSet<>();
            long frameOffset = 0L;
            do {
                MessageHandoffPage page = loadItemsPage(tenant, sessionId, connection.hash(), gen, pageCursor);
                if (firstPage) {
                    snapshotSequence = page.throughSequence();
                    snapshotActiveTurnId = page.activeTurnId();
                    firstPage = false;
                }
                for (var item : page.items()) {
                    List<JsonNode> frames = new ArrayList<>();
                    ManagedAcpFrames.item(item, page.usage().get(item.itemId()), tools, mapper, frames::add);
                    for (JsonNode update : frames) {
                        if (frameOffset >= CONTROL_REPLY_SLOT) {
                            break;
                        }
                        long frameId = blockBase + frameOffset++;
                        if (frameId <= currentCursor) {
                            continue;
                        }
                        requireReadable(tenant, sessionId);
                        sink.send(frameId, update);
                        currentCursor = frameId;
                    }
                }
                pageCursor = page.nextCursor();
            } while (pageCursor != null);
            JsonNode resultNode;
            if ("PENDING".equals(row.state())) {
                String activeTurnId = snapshotActiveTurnId != null
                        ? snapshotActiveTurnId : findActiveTurnId(tenant, sessionId);
                boolean bound = store.bindSession(connection.hash(), sessionId, snapshotSequence,
                        activeTurnId, snapshotSequence);
                ArrayNode configOptions = loadConfigOptions(tenant, sessionId);
                resultNode = ManagedAcpFrames.loadResult(activeTurnId != null || !bound, configOptions);
                store.completeControlRequest(row.id(), sessionId, mapper.writeValueAsString(resultNode));
            } else {
                resultNode = mapper.readTree(row.resultJson());
            }
            sink.send(replyId, ManagedAcpFrames.result(rpcId, resultNode));
            sink.onSessionReady(sessionId);
            return replyId;
        } catch (ManagedAgentException refused) {
            if (currentCursor > cursorId && refused.getStatus() != 404 && refused.getStatus() != 429) {
                store.recordControlEmittedId(connection.hash(), gen, currentCursor);
                throw refused;
            }
            if ("PENDING".equals(row.state())) {
                store.failControlRequest(row.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
            }
            sink.send(replyId,
                    errorFrame(rpcId, refused.getStatus(), refused.getCode(), refused.getMessage()));
            return replyId;
        }
    }

    void serveSessionStream(SessionAttachment attachment, Long resumeAfter, FrameSink sink) {
        Connection connection = attachment.connection();
        SessionBinding initial = attachment.binding();
        TenantContext tenant = connection.tenant();
        String connHash = connection.hash();
        String sessionId = initial.sessionId();
        long gen = attachment.generation();
        long lastSentId;
        long eventCursor;
        if (resumeAfter != null) {
            lastSentId = resumeAfter;
            eventCursor = resumeAfter == 0L
                    ? initial.streamFloorSeq()
                    : Math.max(initial.streamFloorSeq(), Math.max(0L, (resumeAfter / SESSION_STRIDE) - 1L));
        } else if (initial.lastEmittedId() > 0L) {
            lastSentId = initial.lastEmittedId();
            eventCursor = Math.max(initial.streamFloorSeq(), Math.max(0L, (lastSentId / SESSION_STRIDE) - 1L));
        } else {
            lastSentId = initial.streamFloorSeq() * SESSION_STRIDE;
            eventCursor = initial.streamFloorSeq();
        }
        long heartbeatNanos = settings.getEvents().getHeartbeatInterval().toNanos();
        long nextHeartbeat = System.nanoTime() + heartbeatNanos;
        long nextRenew = System.nanoTime() + LEASE_RENEW_NANOS;
        long activePollMs = Math.max(1L, Math.min(settings.getEvents().getPollInterval().toMillis(),
                MAX_SESSION_POLL_MILLIS));
        long maxIdleMs = Math.min(Math.max(settings.getEvents().getPollInterval().toMillis() * 5L,
                activePollMs), MAX_SESSION_IDLE_POLL_MILLIS);
        long idleWaitMs = activePollMs;
        boolean flushed = false;
        Set<String> seenTools = new HashSet<>();
        Set<String> presentedActions = new HashSet<>();
        boolean revoked = false;
        try (var subscription = events.subscribe(tenant.tenantId(), sessionId)) {
            if ("TRACKING".equals(initial.promptState()) && initial.promptRpcIdJson() == null
                    && initial.promptTurnId() != null
                    && lastSentId < (initial.adoptCursor() + 1L) * SESSION_STRIDE) {
                long before = lastSentId;
                lastSentId = surfacePendingActions(attachment, lastSentId, seenTools, presentedActions, sink);
                if (lastSentId > before) {
                    store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                    flushed = true;
                    nextHeartbeat = System.nanoTime() + heartbeatNanos;
                }
            }
            SessionBinding binding;
            while ((binding = store.findActiveSessionBinding(connHash, sessionId, gen)) != null) {
                long now = System.nanoTime();
                if (now >= nextRenew) {
                    if (!store.renewSessionLease(connHash, sessionId, gen)) {
                        return;
                    }
                    nextRenew = now + LEASE_RENEW_NANOS;
                }
                if ("ERROR".equals(binding.promptState()) && binding.promptRpcIdJson() != null) {
                    requireReadable(tenant, sessionId);
                    long strideBase = Math.max(lastSentId / SESSION_STRIDE,
                            Math.max(eventCursor, binding.streamFloorSeq())) * SESSION_STRIDE;
                    long errId = Math.max(lastSentId + 1L, strideBase + ERROR_SLOT_START);
                    if (errId > strideBase + ERROR_SLOT_MAX) {
                        store.closeSessionStream(connHash, sessionId, gen);
                        return;
                    }
                    JsonNode frame = promptErrorFrame(binding);
                    // Transition to DONE before flushing so an immediate follow-up session/prompt does not race 409.
                    if (!store.completePromptError(connHash, sessionId, gen, binding.promptKey(), errId)) {
                        continue;
                    }
                    sink.send(errId, frame);
                    lastSentId = Math.max(lastSentId, errId);
                    flushed = true;
                    idleWaitMs = activePollMs;
                    nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                    continue;
                }
                if ("ADMITTING".equals(binding.promptState())) {
                    if (!flushed) {
                        requireReadable(tenant, sessionId);
                        sink.keepalive();
                        flushed = true;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    idleWaitMs = activePollMs;
                    Long admittedAt = binding.promptAdmittedAt();
                    if (admittedAt == null || store.databaseNowMillis() - admittedAt > ADMITTING_STALE_MILLIS) {
                        store.markPromptError(connHash, sessionId, binding.promptKey(),
                                500, "acp_request_failed", "The ACP prompt admission timed out.");
                    } else {
                        Thread.sleep(ADMITTING_WAIT_MILLIS);
                    }
                    continue;
                }
                var page = sessions.sessionEvents(tenant.tenantId(), tenant.actorId(), sessionId, eventCursor, 100);
                if (!page.data().isEmpty()) {
                    // Re-read binding after publicEvents so a concurrent cross-node submitTurn is always visible.
                    binding = waitPastAdmitting(connHash, sessionId);
                    if (binding == null || binding.streamClosedAt() != null) {
                        return;
                    }
                    idleWaitMs = activePollMs;
                }
                long batchStartId = lastSentId;
                List<ControlRequest> sessionRequestRows = page.data().isEmpty()
                        ? null
                        : store.listSessionRequests(connHash, sessionId, lastSentId);
                List<ControlRequest> assignedSessionReplies = sessionRequestRows == null
                        ? List.of()
                        : assignedSessionReplies(sessionRequestRows, lastSentId);
                int assignedIndex = 0;
                for (EventRecord event : page.data()) {
                    long seq = event.sequence();
                    if ("stream.reconciled".equals(event.type())) {
                        sendSyntheticQuietly(sink,
                                ManagedAcpFrames.stateResyncRequiredNotify(sessionId, "stream_reconciled"));
                        store.closeSessionStream(connHash, sessionId, gen);
                        return;
                    }
                    long seqStartId = seq * SESSION_STRIDE;
                    while (assignedIndex < assignedSessionReplies.size()
                            && assignedSessionReplies.get(assignedIndex).emittedEventId() < seqStartId) {
                        ControlRequest replayRow = assignedSessionReplies.get(assignedIndex++);
                        long replayId = replayRow.emittedEventId();
                        lastSentId = maybeReplayCompletedPromptError(tenant, sessionId, binding,
                                lastSentId, replayId, sink);
                        if (replayId > lastSentId) {
                            requireReadable(tenant, sessionId);
                            sink.send(replayId, controlReplyFrame(replayRow));
                            lastSentId = replayId;
                        }
                    }
                    lastSentId = maybeReplayCompletedPromptError(tenant, sessionId, binding,
                            lastSentId, seqStartId, sink);
                    lastSentId = handleSessionEvent(tenant, sessionId, event, lastSentId, sink);
                    if ("session.deleted".equals(event.type())) {
                        if (lastSentId > batchStartId) {
                            store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                        }
                        revoked = true;
                        return;
                    }
                    if ("action.updated".equals(event.type())) {
                        lastSentId = handleActionEvent(tenant, connHash, sessionId, gen, binding, event,
                                lastSentId, seenTools, presentedActions, sink);
                    }
                    if (binding.promptTurnId() != null && binding.promptTurnId().equals(event.turnId())) {
                        TerminalOutcome outcome = terminalOutcome(event);
                        if (outcome != null) {
                            lastSentId = emitTurnTerminal(connection, sessionId, gen, binding, event,
                                    outcome, lastSentId, sink);
                            if ("TRACKING".equals(binding.promptState())) {
                                store.markPromptDone(connHash, sessionId, binding.promptKey());
                                binding = store.findBinding(connHash, sessionId).stream().findFirst().orElse(binding);
                            }
                            presentedActions.clear();
                            seenTools.clear();
                        } else {
                            List<JsonNode> frames = new ArrayList<>(2);
                            ManagedAcpFrames.event(event, connection.notices(), seenTools, mapper, frames::add);
                            if (!frames.isEmpty()) {
                                lastSentId = emitEventFrames(tenant, sessionId, seq, frames, lastSentId, sink);
                            }
                        }
                    }
                    eventCursor = seq;
                }
                if (lastSentId > batchStartId) {
                    store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                    flushed = true;
                    idleWaitMs = activePollMs;
                    nextHeartbeat = System.nanoTime() + heartbeatNanos;
                }
                if (!page.hasMore()) {
                    long beforeSynthetic = lastSentId;
                    SessionRequestDrain drainedRequests = deliverSessionRequests(
                            tenant, connHash, sessionId, gen, binding, eventCursor, lastSentId,
                            sessionRequestRows, sink);
                    lastSentId = drainedRequests.lastSentId();
                    if (drainedRequests.overflowed()) {
                        if (lastSentId > beforeSynthetic) {
                            store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                        }
                        store.closeSessionStream(connHash, sessionId, gen);
                        return;
                    }
                    long afterErrorReplay = maybeReplayCompletedPromptError(tenant, sessionId, binding,
                            lastSentId, Long.MAX_VALUE, sink);
                    if (afterErrorReplay > lastSentId) {
                        lastSentId = afterErrorReplay;
                    }
                    if (lastSentId > beforeSynthetic) {
                        store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                        flushed = true;
                        idleWaitMs = activePollMs;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    if ("TRACKING".equals(binding.promptState()) && binding.promptRpcIdJson() == null
                            && binding.promptTurnId() != null) {
                        TerminalOutcome settled = checkAdoptedTurnSettled(tenant, sessionId, binding.promptTurnId());
                        if (settled != null) {
                            long beforeDrain = lastSentId;
                            var drained = drainAdoptedAfterSettled(connection, sessionId, gen, binding,
                                    eventCursor, lastSentId, seenTools, sink);
                            eventCursor = drained.cursor();
                            lastSentId = drained.lastSentId();
                            if (!drained.terminalEmitted()) {
                                long strideBase = Math.max(lastSentId / SESSION_STRIDE,
                                        Math.max(eventCursor, binding.streamFloorSeq())) * SESSION_STRIDE;
                                long termId = Math.max(lastSentId + 1L, strideBase + ADOPTED_TERMINAL_SLOT);
                                if (termId > strideBase + ERROR_SLOT_MAX) {
                                    if (lastSentId > beforeDrain) {
                                        store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                                    }
                                    store.closeSessionStream(connHash, sessionId, gen);
                                    return;
                                }
                                requireReadable(tenant, sessionId);
                                settleTrackingPromptBeforeSend(connHash, sessionId, gen, binding, termId);
                                emitTerminal(connection, sessionId, binding, settled, termId, sink);
                                lastSentId = Math.max(lastSentId, termId);
                            }
                            if (lastSentId > beforeDrain) {
                                store.recordSessionEmittedId(connHash, sessionId, gen, lastSentId);
                                flushed = true;
                                nextHeartbeat = System.nanoTime() + heartbeatNanos;
                            }
                            store.markPromptDone(connHash, sessionId, binding.promptKey());
                            presentedActions.clear();
                            seenTools.clear();
                            continue;
                        }
                    }
                    if (!flushed || System.nanoTime() >= nextHeartbeat) {
                        requireReadable(tenant, sessionId);
                        sink.keepalive();
                        flushed = true;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    boolean idleBinding = ("IDLE".equals(binding.promptState()) || "DONE".equals(binding.promptState()))
                            && !drainedRequests.waitingPending();
                    long remainingMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(nextHeartbeat - System.nanoTime()));
                    long waitBase = drainedRequests.waitingPending()
                            ? ADMITTING_WAIT_MILLIS
                            : (idleBinding ? idleWaitMs : activePollMs);
                    long waitMs = Math.min(waitBase, remainingMs);
                    subscription.await(eventCursor, Duration.ofMillis(Math.max(1L, waitMs)));
                    idleWaitMs = idleBinding ? Math.min(idleWaitMs * 2L, maxIdleMs) : activePollMs;
                }
            }
        } catch (ReplayCursorExpired expired) {
            sendSyntheticQuietly(sink,
                    ManagedAcpFrames.stateResyncRequiredNotify(sessionId, "replay_cursor_expired"));
            store.closeSessionStream(connHash, sessionId, gen);
        } catch (ManagedAgentException failure) {
            if (isSessionRevocation(failure)) {
                revoked = true;
                LOG.debug("ACP session stream access revoked");
            } else {
                LOG.debug("ACP session stream interrupted by transient error: {}", failure.getCode());
                sendSyntheticQuietly(sink,
                        ManagedAcpFrames.streamErrorNotify(sessionId, safeStreamErrorMessage(failure)));
            }
        } catch (IOException disconnected) {
            LOG.debug("ACP session stream closed before completing delivery");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (RuntimeException failure) {
            LOG.warn("ACP session stream failed unexpectedly for {}", sessionId, failure);
            sendSyntheticQuietly(sink,
                    ManagedAcpFrames.streamErrorNotify(sessionId, "The ACP session stream was interrupted."));
        } finally {
            if (revoked) {
                store.closeSessionStream(connHash, sessionId, gen);
            } else {
                store.releaseSessionLease(connHash, sessionId, gen);
            }
        }
    }

    private SessionBinding waitPastAdmitting(String connHash, String sessionId) throws InterruptedException {
        for (int attempt = 0; attempt < 50; attempt++) {
            List<SessionBinding> rows = store.findBinding(connHash, sessionId);
            if (rows.isEmpty()) {
                return null;
            }
            SessionBinding binding = rows.getFirst();
            if (!"ADMITTING".equals(binding.promptState())) {
                return binding;
            }
            Thread.sleep(20L);
        }
        return store.findBinding(connHash, sessionId).stream().findFirst().orElse(null);
    }

    private long maybeReplayCompletedPromptError(TenantContext tenant, String sessionId, SessionBinding binding,
            long lastSentId, long upperExclusiveId, FrameSink sink) throws IOException {
        Long errorEventId = binding.promptErrorEventId();
        if (!"DONE".equals(binding.promptState()) || errorEventId == null || binding.promptRpcIdJson() == null
                || errorEventId <= lastSentId || errorEventId >= upperExclusiveId) {
            return lastSentId;
        }
        requireReadable(tenant, sessionId);
        sink.send(errorEventId, promptErrorFrame(binding));
        return errorEventId;
    }

    private JsonNode promptErrorFrame(SessionBinding binding) throws IOException {
        JsonNode rpcId = mapper.readTree(binding.promptRpcIdJson());
        return errorFrame(rpcId,
                binding.promptErrorStatus() == null ? 500 : binding.promptErrorStatus(),
                binding.promptErrorCode() == null ? "acp_request_failed" : binding.promptErrorCode(),
                binding.promptErrorMessage() == null ? "The ACP request failed." : binding.promptErrorMessage());
    }

    private long surfacePendingActions(SessionAttachment attachment, long lastSentId, Set<String> seenTools,
            Set<String> presentedActions, FrameSink sink) throws IOException {
        TenantContext tenant = attachment.connection().tenant();
        String connHash = attachment.connection().hash();
        SessionBinding binding = attachment.binding();
        String sessionId = binding.sessionId();
        String turnId = binding.promptTurnId();
        long adoptStrideBase = binding.adoptCursor() * SESSION_STRIDE;
        boolean hasPersistedAdoptIds = binding.adoptActionsJson() != null;
        List<JsonNode> pending = new ArrayList<>();
        String cursor = null;
        int maxPages = hasPersistedAdoptIds ? 1 : MAX_ADOPT_LIST_PAGES;
        for (int pageNum = 0; pageNum < maxPages
                && pending.size() < ManagedAcpStore.MAX_PENDING_APPROVALS; pageNum++) {
            var page = actions.listWebShell(tenant.tenantId(), tenant.actorId(), sessionId, cursor,
                    ManagedAcpStore.MAX_PENDING_APPROVALS);
            if (page == null || page.data() == null || page.data().isEmpty()) {
                if (pageNum == 0) {
                    return lastSentId;
                }
                break;
            }
            for (JsonNode action : page.data()) {
                if (isSupportedTurnAction(action, turnId)) {
                    pending.add(action);
                    if (pending.size() >= ManagedAcpStore.MAX_PENDING_APPROVALS) {
                        break;
                    }
                }
            }
            if (!page.hasMore() || page.nextCursor() == null || page.nextCursor().isEmpty()) {
                break;
            }
            cursor = page.nextCursor();
        }
        Collections.reverse(pending);
        Map<String, JsonNode> pendingById = new HashMap<>();
        List<String> candidateIds = new ArrayList<>();
        for (JsonNode action : pending) {
            String actionId = action.path("actionId").asText();
            if (!actionId.isEmpty() && pendingById.putIfAbsent(actionId, action) == null) {
                candidateIds.add(actionId);
            }
        }
        if (candidateIds.isEmpty() && !hasPersistedAdoptIds) {
            return lastSentId;
        }
        List<String> adoptedIds = store.getOrRegisterAdoptActions(connHash, sessionId, attachment.generation(),
                binding.promptKey(), candidateIds);
        long firstSlot = adoptStrideBase + ADOPT_SLOT_START;
        long maxAdoptSlot = adoptStrideBase + ADOPT_SLOT_MAX;
        long current = lastSentId;
        for (int index = 0; index < adoptedIds.size() && index < ManagedAcpStore.MAX_PENDING_APPROVALS; index++) {
            String actionId = adoptedIds.get(index);
            long toolSlot = firstSlot + index * 2L;
            long permSlot = toolSlot + 1L;
            if (permSlot > maxAdoptSlot) {
                break;
            }
            JsonNode action = pendingById.get(actionId);
            if (action == null) {
                action = fetchRequestedAdoptedPermission(tenant, sessionId, turnId, actionId);
            }
            if (action == null) {
                continue;
            }
            presentedActions.add(actionId);
            String toolId = EventIdentity.toolCallItemId(turnId, action.path("functionCallId").asText());
            if (toolSlot <= lastSentId) {
                seenTools.add(toolId);
            } else if (seenTools.add(toolId)) {
                requireReadable(tenant, sessionId);
                List<JsonNode> toolFrames = new ArrayList<>(1);
                String toolName = action.path("toolName").asText("");
                String fallbackTitle = "question".equals(action.path("kind").asText())
                        ? "ask_user_question" : "Tool";
                ManagedAcpFrames.tool(sessionId, toolId,
                        toolName.isBlank() ? fallbackTitle : toolName,
                        toolName.isBlank() ? null : toolName,
                        "pending", null, new HashSet<>(), toolFrames::add);
                sink.send(toolSlot, toolFrames.getFirst());
                current = Math.max(current, toolSlot);
            }
            if (permSlot > lastSentId) {
                requireReadable(tenant, sessionId);
                sink.send(permSlot,
                        ManagedAcpFrames.permission(sessionId, PERMISSION_PREFIX + actionId, toolId, action));
                current = Math.max(current, permSlot);
            }
        }
        return current;
    }

    private JsonNode fetchRequestedAdoptedPermission(TenantContext tenant, String sessionId,
            String turnId, String actionId) {
        JsonNode action = fetchActionIfPresent(tenant, sessionId, actionId);
        return isSupportedTurnAction(action, turnId) ? action : null;
    }

    private JsonNode fetchActionIfPresent(TenantContext tenant, String sessionId, String actionId) {
        try {
            return actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
        } catch (ManagedAgentException missing) {
            if (missing.getStatus() == 404 && "action_not_found".equals(missing.getCode())) {
                return null;
            }
            throw missing;
        }
    }

    private JsonNode fetchCandidateActionIfPresent(TenantContext tenant, String sessionId, String actionId) {
        try {
            return fetchActionIfPresent(tenant, sessionId, actionId);
        } catch (ManagedAgentException gone) {
            if (isSessionRevocation(gone)) {
                return null;
            }
            throw gone;
        }
    }

    private static boolean isSupportedTurnAction(JsonNode action, String turnId) {
        if (action == null
                || !"requested".equals(action.path("state").asText())
                || !turnId.equals(action.path("turnId").asText())) {
            return false;
        }
        String kind = action.path("kind").asText();
        if ("permission".equals(kind)) {
            return true;
        }
        return "question".equals(kind)
                && action.path("questions").isArray()
                && !action.path("questions").isEmpty();
    }

    private long handleActionEvent(TenantContext tenant, String connHash, String sessionId, long gen,
            SessionBinding binding, EventRecord event, long lastSentId, Set<String> seenTools,
            Set<String> presentedActions, FrameSink sink) throws IOException {
        if (!(event.data().get("actionId") instanceof String actionId) || actionId.isBlank()) {
            return lastSentId;
        }
        String state = event.data().get("state") instanceof String text ? text : null;
        if (!"requested".equals(state)) {
            presentedActions.remove(actionId);
            if (binding.promptKey() != null) {
                store.removeAnsweredAction(connHash, sessionId, binding.promptKey(), actionId);
            }
            if (StringUtils.isNotBlank(state)) {
                long resolvedId = event.sequence() * SESSION_STRIDE;
                if (resolvedId > lastSentId) {
                    requireReadable(tenant, sessionId);
                    sink.send(resolvedId, ManagedAcpFrames.permissionResolvedNotify(sessionId, actionId, state));
                    return resolvedId;
                }
            }
            return lastSentId;
        }
        if (binding.promptTurnId() == null) {
            return lastSentId;
        }
        JsonNode action = actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
        if (!binding.promptTurnId().equals(action.path("turnId").asText())
                || !"requested".equals(action.path("state").asText())) {
            return lastSentId;
        }
        boolean adopted = binding.promptRpcIdJson() == null;
        if (!isSupportedTurnAction(action, binding.promptTurnId())
                || presentedActions.size() >= ManagedAcpStore.MAX_PENDING_APPROVALS) {
            if (adopted) {
                LOG.debug("Ignoring unsupported Action {} on adopted ACP Turn", actionId);
                return lastSentId;
            }
            sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + binding.promptKey(),
                    sessionId, binding.promptTurnId());
            long errId = event.sequence() * SESSION_STRIDE;
            if (errId > lastSentId) {
                requireReadable(tenant, sessionId);
                settleTrackingPromptBeforeSend(connHash, sessionId, gen, binding, errId);
                sink.send(errId, errorFrame(mapper.readTree(binding.promptRpcIdJson()),
                        409, "acp_action_unsupported", "This Action cannot be handled over ACP."));
                return errId;
            }
            return lastSentId;
        }
        long current = lastSentId;
        String toolId = EventIdentity.toolCallItemId(binding.promptTurnId(), action.path("functionCallId").asText());
        long toolFrameId = event.sequence() * SESSION_STRIDE;
        long permFrameId = toolFrameId + 1L;
        if (seenTools.add(toolId) && toolFrameId > current) {
            requireReadable(tenant, sessionId);
            List<JsonNode> toolFrames = new ArrayList<>(1);
            String toolName = action.path("toolName").asText("");
            String fallbackTitle = "question".equals(action.path("kind").asText())
                    ? "ask_user_question" : "Tool";
            ManagedAcpFrames.tool(sessionId, toolId,
                    toolName.isBlank() ? fallbackTitle : toolName,
                    toolName.isBlank() ? null : toolName,
                    "pending", null, new HashSet<>(), toolFrames::add);
            sink.send(toolFrameId, ManagedAcpFrames.at(toolFrames.getFirst(), event.createdAt()));
            current = toolFrameId;
        }
        if (presentedActions.add(actionId) && permFrameId > current) {
            requireReadable(tenant, sessionId);
            sink.send(permFrameId,
                    ManagedAcpFrames.permission(sessionId, PERMISSION_PREFIX + actionId, toolId, action));
            current = permFrameId;
        }
        return current;
    }

    private DrainResult drainAdoptedAfterSettled(Connection connection, String sessionId, long gen,
            SessionBinding binding, long initialCursor, long initialSentId, Set<String> seenTools,
            FrameSink sink) throws IOException {
        TenantContext tenant = connection.tenant();
        long cursor = initialCursor;
        long lastSentId = initialSentId;
        while (true) {
            var page = sessions.sessionEvents(tenant.tenantId(), tenant.actorId(), sessionId, cursor, 100);
            for (EventRecord event : page.data()) {
                long seq = event.sequence();
                if ("stream.reconciled".equals(event.type())) {
                    sendSyntheticQuietly(sink,
                            ManagedAcpFrames.stateResyncRequiredNotify(sessionId, "stream_reconciled"));
                    store.closeSessionStream(connection.hash(), sessionId, gen);
                    return new DrainResult(seq, lastSentId, true);
                }
                lastSentId = handleSessionEvent(tenant, sessionId, event, lastSentId, sink);
                if (binding.promptTurnId().equals(event.turnId())) {
                    TerminalOutcome outcome = terminalOutcome(event);
                    if (outcome != null) {
                        lastSentId = emitTurnTerminal(connection, sessionId, gen, binding, event,
                                outcome, lastSentId, sink);
                        return new DrainResult(seq, lastSentId, true);
                    }
                    List<JsonNode> frames = new ArrayList<>(2);
                    ManagedAcpFrames.event(event, connection.notices(), seenTools, mapper, frames::add);
                    if (!frames.isEmpty()) {
                        lastSentId = emitEventFrames(tenant, sessionId, seq, frames, lastSentId, sink);
                    }
                }
                cursor = seq;
            }
            if (!page.hasMore()) {
                return new DrainResult(cursor, lastSentId, false);
            }
        }
    }

    private long emitTurnTerminal(Connection connection, String sessionId, long gen, SessionBinding binding,
            EventRecord event, TerminalOutcome outcome, long lastSentId, FrameSink sink) throws IOException {
        TenantContext tenant = connection.tenant();
        long baseId = event.sequence() * SESSION_STRIDE;
        long current = lastSentId;
        if ("DONE".equals(binding.promptState()) && lastSentId >= baseId && lastSentId == binding.lastEmittedId()) {
            // The terminal frame was the last one sent, whichever slot it took.
            return current;
        }
        JsonNode turnUsage = ManagedAcpFrames.turnUsage(event);
        if (turnUsage != null) {
            if (baseId > current) {
                requireReadable(tenant, sessionId);
                sink.send(baseId, turnUsage);
                current = baseId;
            }
            baseId++;
        }
        TurnUsage usage = "turn.completed".equals(event.type())
                ? loadTurnUsage(tenant, sessionId, binding.promptTurnId())
                : null;
        if (usage != null) {
            if (baseId > current) {
                requireReadable(tenant, sessionId);
                sink.send(baseId, ManagedAcpFrames.usageUpdate(sessionId, usage.used(), usage.size()));
                current = baseId;
            }
            long termId = baseId + 1L;
            if (termId > current) {
                requireReadable(tenant, sessionId);
                settleTrackingPromptBeforeSend(connection.hash(), sessionId, gen, binding, termId);
                emitTerminal(connection, sessionId, binding, outcome, termId, sink);
                current = termId;
            }
            return current;
        }
        if (baseId > current) {
            requireReadable(tenant, sessionId);
            settleTrackingPromptBeforeSend(connection.hash(), sessionId, gen, binding, baseId);
            emitTerminal(connection, sessionId, binding, outcome, baseId, sink);
            current = baseId;
        } else if (lastSentId == baseId && ("TRACKING".equals(binding.promptState())
                || ("DONE".equals(binding.promptState()) && binding.lastEmittedId() == baseId + 1L))) {
            // Reconnect resumed right after usage_update at baseId while diagnostics later went stale.
            long termId = baseId + 1L;
            requireReadable(tenant, sessionId);
            settleTrackingPromptBeforeSend(connection.hash(), sessionId, gen, binding, termId);
            emitTerminal(connection, sessionId, binding, outcome, termId, sink);
            current = termId;
        }
        return current;
    }

    private void settleTrackingPromptBeforeSend(String connHash, String sessionId, long gen,
            SessionBinding binding, long termId) {
        if ("TRACKING".equals(binding.promptState())) {
            // Persist last_emitted_id and DONE before flushing the terminal frame so
            // an immediate follow-up prompt cannot race 409 acp_busy, while a failed
            // send still replays on reconnect via lastEmittedId.
            store.recordSessionEmittedId(connHash, sessionId, gen, termId);
            store.markPromptDone(connHash, sessionId, binding.promptKey());
        }
    }

    private TurnUsage loadTurnUsage(TenantContext tenant, String sessionId, String turnId) {
        if (turnId == null || turnId.isEmpty()) {
            return null;
        }
        try {
            JsonNode envelope = diagnostics.context(tenant.tenantId(), tenant.actorId(), sessionId);
            if (envelope == null || envelope.path("stale").asBoolean()) {
                return null;
            }
            JsonNode context = envelope.path("context");
            if (!context.isObject() || !turnId.equals(context.path("turnId").asText())) {
                return null;
            }
            JsonNode usedNode = context.path("inputTokens");
            JsonNode sizeNode = context.path("contextWindowSize");
            if (!usedNode.isIntegralNumber() || !sizeNode.isIntegralNumber()) {
                return null;
            }
            long used = usedNode.longValue();
            long size = sizeNode.longValue();
            if (used < 0L || size <= 0L) {
                return null;
            }
            return new TurnUsage(used, size);
        } catch (ManagedAgentException refused) {
            if (isSessionRevocation(refused)) {
                throw refused;
            }
            LOG.debug("Ignoring diagnostics context error for ACP session {}", sessionId);
            return null;
        } catch (RuntimeException failure) {
            LOG.debug("Ignoring unexpected diagnostics context error for ACP session {}", sessionId);
            return null;
        }
    }

    private void emitTerminal(Connection connection, String sessionId, SessionBinding binding,
            TerminalOutcome outcome, long frameId, FrameSink sink) throws IOException {
        if (binding.promptRpcIdJson() != null) {
            JsonNode rpcId = mapper.readTree(binding.promptRpcIdJson());
            JsonNode frame = outcome.failed()
                    ? errorFrame(rpcId, 500, "acp_turn_failed", "The Managed Agent Turn failed.")
                    : ManagedAcpFrames.result(rpcId, ManagedAcpFrames.object().put("stopReason", outcome.stopReason()));
            sink.send(frameId, frame);
        } else if (connection.notices()) {
            String status = outcome.failed() ? "failed"
                    : "cancelled".equals(outcome.stopReason()) ? "cancelled" : "completed";
            sink.send(frameId,
                    ManagedAcpFrames.adoptedTurnSettled(sessionId, status, outcome.failed() ? null : outcome.stopReason()));
        }
    }

    private String acceptApproval(TenantContext tenant, Connection connection, String sessionId, JsonNode response) {
        String rpcId = response.path("id").asText();
        if (!rpcId.startsWith(PERMISSION_PREFIX)) {
            return null;
        }
        String actionId = rpcId.substring(PERMISSION_PREFIX.length());
        if (actionId.isEmpty()) {
            return null;
        }
        ResolvedAction resolved = resolveActionForReply(tenant, connection, sessionId, actionId);
        if (resolved == null) {
            return null;
        }
        JsonNode result = response.path("result");
        JsonNode outcome = result.path("outcome");
        JsonNode rawAnswers = result.has("answers") ? result.get("answers") : outcome.get("answers");
        applyActionDecision(tenant, connection, resolved.binding(), actionId, resolved.action(),
                response.has("error"), outcome, rawAnswers);
        return resolved.binding().sessionId();
    }

    private ResolvedAction resolveActionForReply(TenantContext tenant, Connection connection,
            String sessionId, String actionId) {
        if (sessionId != null) {
            SessionBinding binding = store.requireBinding(connection.hash(), sessionId);
            if (!"TRACKING".equals(binding.promptState()) || binding.promptTurnId() == null) {
                return null;
            }
            JsonNode action = fetchActionIfPresent(tenant, sessionId, actionId);
            return isSupportedTurnAction(action, binding.promptTurnId()) ? new ResolvedAction(binding, action) : null;
        }
        for (SessionBinding candidate : store.listTrackingBindings(connection.hash())) {
            JsonNode action = fetchCandidateActionIfPresent(tenant, candidate.sessionId(), actionId);
            if (isSupportedTurnAction(action, candidate.promptTurnId())) {
                return new ResolvedAction(candidate, action);
            }
        }
        return null;
    }

    private ResolvedAction resolveActionForPermissionRpc(TenantContext tenant, Connection connection,
            String explicitSessionId, String actionId) {
        if (explicitSessionId != null) {
            List<SessionBinding> rows = store.findBinding(connection.hash(), explicitSessionId);
            if (rows.isEmpty() || rows.getFirst().streamClosedAt() != null) {
                throw new ManagedAgentException(403, "acp_session_not_bound",
                        "The Session is not bound to this ACP connection.");
            }
            SessionBinding binding = rows.getFirst();
            if (!"TRACKING".equals(binding.promptState()) || binding.promptTurnId() == null) {
                throw missingPermission();
            }
            JsonNode action = fetchActionIfPresent(tenant, explicitSessionId, actionId);
            if (action == null || !binding.promptTurnId().equals(action.path("turnId").asText())) {
                throw missingPermission();
            }
            if (!"requested".equals(action.path("state").asText())) {
                throw alreadyResolvedPermission();
            }
            if (!isSupportedTurnAction(action, binding.promptTurnId())) {
                throw missingPermission();
            }
            return new ResolvedAction(binding, action);
        }
        boolean foundResolved = false;
        for (SessionBinding candidate : store.listTrackingBindings(connection.hash())) {
            JsonNode action = fetchCandidateActionIfPresent(tenant, candidate.sessionId(), actionId);
            if (action == null || !candidate.promptTurnId().equals(action.path("turnId").asText())) {
                continue;
            }
            if (!"requested".equals(action.path("state").asText())) {
                foundResolved = true;
                continue;
            }
            if (isSupportedTurnAction(action, candidate.promptTurnId())) {
                return new ResolvedAction(candidate, action);
            }
        }
        if (foundResolved) {
            throw alreadyResolvedPermission();
        }
        throw missingPermission();
    }

    private boolean applyActionDecision(TenantContext tenant, Connection connection, SessionBinding binding,
            String actionId, JsonNode action, boolean isErrorResponse, JsonNode outcome, JsonNode rawAnswers) {
        String sessionId = binding.sessionId();
        if (isErrorResponse || "cancelled".equals(outcome.path("outcome").asText())) {
            sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + binding.promptKey(),
                    sessionId, binding.promptTurnId());
            return true;
        }
        String option = outcome.path("optionId").asText();
        if ("question".equals(action.path("kind").asText())) {
            if ("selected".equals(outcome.path("outcome").asText()) && "cancel".equals(option)) {
                sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + binding.promptKey(),
                        sessionId, binding.promptTurnId());
                return true;
            }
            if (!"selected".equals(outcome.path("outcome").asText()) || !"proceed_once".equals(option)) {
                throw badParams("The question reply must select proceed_once or cancel.");
            }
            List<JsonNode> canonical = ManagedAcpFrames.buildCanonicalQuestionAnswers(
                    action.path("questions"), rawAnswers);
            if (canonical == null || canonical.isEmpty()) {
                throw badParams("The question reply requires valid answers.");
            }
            ArrayNode answersNode = ManagedAcpFrames.array();
            canonical.forEach(answersNode::add);
            if (!store.tryRecordAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId)) {
                return false;
            }
            try {
                actions.respond(tenant.tenantId(), tenant.actorId(), sessionId, actionId,
                        "acp-" + DigestUtils.sha256Hex(binding.promptKey() + ":" + actionId),
                        "question", action.get("inputRevision"),
                        action.path("policyRevision").asText(), null, answersNode, false);
                return true;
            } catch (RuntimeException refused) {
                store.removeAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId);
                throw refused;
            }
        }
        if (!"selected".equals(outcome.path("outcome").asText()) || !offered(action, option)) {
            throw badParams("The permission reply must select an offered option.");
        }
        if (!store.tryRecordAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId)) {
            return false;
        }
        try {
            actions.respond(tenant.tenantId(), tenant.actorId(), sessionId, actionId,
                    "acp-" + DigestUtils.sha256Hex(binding.promptKey() + ":" + actionId),
                    "permission", action.get("inputRevision"),
                    action.path("policyRevision").asText(), option, null, false);
            return true;
        } catch (RuntimeException refused) {
            store.removeAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId);
            throw refused;
        }
    }

    private void cancelActiveTurn(TenantContext tenant, Connection connection, String sessionId) {
        SessionBinding binding = store.requireBinding(connection.hash(), sessionId);
        if ("ADMITTING".equals(binding.promptState())) {
            if (store.requestAdmittingCancel(connection.hash(), sessionId, binding.promptKey())) {
                return;
            }
            binding = store.requireBinding(connection.hash(), sessionId);
        }
        if ("TRACKING".equals(binding.promptState()) && binding.promptTurnId() != null) {
            sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + binding.promptKey(),
                    sessionId, binding.promptTurnId());
        }
    }

    private MessageHandoffPage loadItemsPage(TenantContext tenant, String sessionId, String connHash,
            long gen, String cursor) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
        while (true) {
            try {
                MessageHandoffPage page = sessions.listPublicItemsForHandoff(
                        tenant.tenantId(), tenant.actorId(), sessionId, cursor, 50);
                if (StringUtils.isBlank(cursor) && !isAcpSuffixComposable(page)) {
                    throw new ManagedAgentException(503, "message_projection_pending",
                            "Retry after pending messages have been projected.");
                }
                return page;
            } catch (ManagedAgentException pending) {
                if (!"message_projection_pending".equals(pending.getCode())
                        || !store.isControlWriterActive(connHash, gen)
                        || System.nanoTime() >= deadline) {
                    throw pending;
                }
                Thread.sleep(50L);
            }
        }
    }

    static boolean isAcpSuffixComposable(MessageHandoffPage page) {
        if (page.coveredSequence() >= page.lastSequence()) {
            return true;
        }
        if (page.activeTurnId() == null || page.unprojectedTail().truncated()) {
            return false;
        }
        for (String type : page.unprojectedTail().eventTypes()) {
            if (ACP_BLOCKING_TAIL_EVENTS.contains(type)) {
                return false;
            }
        }
        for (String turnId : page.unprojectedTail().turnIds()) {
            if (!page.activeTurnId().equals(turnId)) {
                return false;
            }
        }
        return true;
    }

    private String findActiveTurnId(TenantContext tenant, String sessionId) {
        var turns = sessions.listPublicTurns(tenant.tenantId(), tenant.actorId(), sessionId, null, 20);
        if (turns == null || turns.data() == null) {
            return null;
        }
        for (PublicTurn turn : turns.data()) {
            if (turn != null && ACTIVE_TURN_STATUSES.contains(turn.status())) {
                return turn.turnId();
            }
        }
        return null;
    }

    private TerminalOutcome checkAdoptedTurnSettled(TenantContext tenant, String sessionId, String turnId) {
        PublicTurn turn = sessions.getPublicTurn(tenant.tenantId(), tenant.actorId(), sessionId, turnId);
        if (turn == null || ACTIVE_TURN_STATUSES.contains(turn.status())) {
            return null;
        }
        if ("failed".equals(turn.status())) {
            return new TerminalOutcome(true, null);
        }
        return new TerminalOutcome(false, "cancelled".equals(turn.status()) ? "cancelled" : "end_turn");
    }

    private void closeControlForRevocation(Connection connection, long controlGeneration) {
        store.closeConnectionForControlWriter(connection.hash(), controlGeneration);
    }

    private static boolean isControlRevocation(ManagedAgentException error) {
        int status = error.getStatus();
        return status == 401 || status == 403;
    }

    private static boolean isSessionRevocation(ManagedAgentException error) {
        int status = error.getStatus();
        return status == 401 || status == 403 || status == 404;
    }

    private FrameSink sseSink(OutputStream output) {
        return new FrameSink() {
            @Override
            public void send(long id, JsonNode frame) throws IOException {
                writeSseFrame(output, id, frame);
            }

            @Override
            public void sendSynthetic(JsonNode frame) throws IOException {
                writeSseSyntheticFrame(output, frame);
            }

            @Override
            public void keepalive() throws IOException {
                output.write(KEEPALIVE);
                output.flush();
            }
        };
    }

    private void writeSseFrame(OutputStream output, long id, JsonNode frame) throws IOException {
        output.write(("id: " + id + "\ndata: ").getBytes(StandardCharsets.UTF_8));
        output.write(mapper.writeValueAsBytes(frame));
        output.write('\n');
        output.write('\n');
        output.flush();
    }

    private void writeSseSyntheticFrame(OutputStream output, JsonNode frame) throws IOException {
        output.write("data: ".getBytes(StandardCharsets.UTF_8));
        output.write(mapper.writeValueAsBytes(frame));
        output.write('\n');
        output.write('\n');
        output.flush();
    }

    private static void sendSyntheticQuietly(FrameSink sink, JsonNode frame) {
        try {
            sink.sendSynthetic(frame);
        } catch (IOException ignored) {
            LOG.debug("ACP session stream closed before synthetic notification could be sent");
        }
    }

    private static String safeStreamErrorMessage(ManagedAgentException failure) {
        if (failure.getStatus() < 500 && StringUtils.isNotBlank(failure.getMessage())) {
            return failure.getMessage();
        }
        return "The ACP session stream was interrupted.";
    }

    SessionRecord requireReadable(TenantContext tenant, String sessionId) {
        return sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId);
    }

    private LocalSignal retainSignal(String key) {
        return localSignals.compute(key, (ignored, existing) -> {
            LocalSignal signal = existing == null ? new LocalSignal() : existing;
            signal.retain();
            return signal;
        });
    }

    private void releaseSignal(String key, LocalSignal signal) {
        localSignals.computeIfPresent(key, (ignored, existing) ->
                existing == signal && existing.release() ? null : existing);
    }

    void signalControl(String connectionHash) {
        LocalSignal signal = localSignals.get("c:" + connectionHash);
        if (signal != null) {
            signal.wake();
        }
    }

    private static TerminalOutcome terminalOutcome(EventRecord event) {
        return switch (event.type()) {
            case "turn.completed" -> {
                String reason = String.valueOf(event.data().get("stopReason"));
                yield new TerminalOutcome(false, STOP_REASONS.contains(reason) ? reason : "end_turn");
            }
            case "turn.cancelled" -> new TerminalOutcome(false, "cancelled");
            case "turn.failed" -> new TerminalOutcome(true, null);
            default -> null;
        };
    }

    private static ResponseEntity<JsonNode> jsonRpcErrorResponse(JsonNode id, ManagedAgentException refused) {
        int status = refused.getStatus();
        var builder = ResponseEntity.status(status);
        if (status == 503) {
            builder.header("Retry-After", "5");
        }
        return builder.body(errorFrame(id, status, refused.getCode(), refused.getMessage()));
    }

    static JsonNode errorFrame(JsonNode id, int status, String code, String message) {
        int rpcCode = switch (status) {
            case 400 -> switch (code == null ? "" : code) {
                case "acp_parse_error" -> -32700;
                case "acp_invalid_request", "acp_connection_required", "acp_not_initialized" -> -32600;
                case "acp_method_not_found" -> -32601;
                default -> -32602;
            };
            case 404 -> -32002;
            case 405 -> -32601;
            case 413, 501 -> -32600;
            default -> -32603;
        };
        String safeMessage = status >= 500 && status != 501 && status != 503 && status != 504
                ? "The Managed Agent request failed." : message;
        ObjectNode frame = ManagedAcpFrames.error(id, rpcCode, safeMessage);
        ObjectNode data = frame.withObject("/error").putObject("data");
        if (code != null) {
            data.put("code", code);
        }
        data.put("httpStatus", status);
        return frame;
    }

    private static boolean offered(JsonNode action, String selected) {
        for (JsonNode option : action.path("options")) {
            if (selected.equals(option.path("id").asText())) {
                return true;
            }
        }
        return false;
    }

    private long emitEventFrames(TenantContext tenant, String sessionId, long seq, List<JsonNode> frames,
            long lastSentId, FrameSink sink) throws IOException {
        long current = lastSentId;
        int limit = Math.min(frames.size(), (int) ADOPT_SLOT_START);
        for (int index = 0; index < limit; index++) {
            long frameId = seq * SESSION_STRIDE + index;
            if (frameId > current) {
                requireReadable(tenant, sessionId);
                sink.send(frameId, frames.get(index));
                current = frameId;
            }
        }
        return current;
    }

    private long handleSessionEvent(TenantContext tenant, String sessionId, EventRecord event,
            long lastSentId, FrameSink sink) throws IOException {
        if (event.sequence() * SESSION_STRIDE + (ADOPT_SLOT_START - 1L) <= lastSentId) {
            return lastSentId;
        }
        List<JsonNode> frames = new ArrayList<>(2);
        switch (event.type()) {
            case "session.model.changed" -> {
                ArrayNode configOptions = loadConfigOptions(tenant, sessionId);
                if (!configOptions.isEmpty()) {
                    frames.add(ManagedAcpFrames.configOptionUpdate(sessionId, configOptions));
                }
            }
            case "session.approval.changed" -> {
                String modeId = Boolean.TRUE.equals(event.data().get("planMode"))
                        ? "plan"
                        : (event.data().get("mode") instanceof String mode && !mode.isBlank() ? mode : null);
                if (modeId != null) {
                    frames.add(ManagedAcpFrames.currentModeUpdate(sessionId, modeId));
                }
                ArrayNode configOptions = loadConfigOptions(tenant, sessionId);
                if (!configOptions.isEmpty()) {
                    frames.add(ManagedAcpFrames.configOptionUpdate(sessionId, configOptions));
                }
            }
            case "session.updated" -> {
                if (event.data().get("metadata") instanceof Map<?, ?> metadata
                        && metadata.get("title") instanceof String title) {
                    frames.add(ManagedAcpFrames.sessionInfoUpdate(sessionId, title, event.createdAt() / 1000));
                }
            }
            case "session.closed" -> frames.add(ManagedAcpFrames.sessionClosedNotify(sessionId, "closed"));
            case "session.archived" -> frames.add(ManagedAcpFrames.sessionClosedNotify(sessionId, "archived"));
            case "session.deleted" -> {
                long deletedId = event.sequence() * SESSION_STRIDE;
                if (deletedId > lastSentId) {
                    sink.send(deletedId, ManagedAcpFrames.sessionClosedNotify(sessionId, "deleted"));
                    return deletedId;
                }
                return lastSentId;
            }
            default -> {
                return lastSentId;
            }
        }
        return frames.isEmpty() ? lastSentId
                : emitEventFrames(tenant, sessionId, event.sequence(), frames, lastSentId, sink);
    }

    private static List<ControlRequest> assignedSessionReplies(List<ControlRequest> rows, long lastSentId) {
        List<ControlRequest> assigned = new ArrayList<>();
        for (ControlRequest row : rows) {
            if (row.emittedEventId() != null && row.emittedEventId() > lastSentId) {
                assigned.add(row);
            }
        }
        assigned.sort(Comparator.comparingLong(ControlRequest::emittedEventId));
        return assigned;
    }

    private SessionRequestDrain deliverSessionRequests(TenantContext tenant, String connHash, String sessionId,
            long gen, SessionBinding binding, long eventCursor, long lastSentId,
            List<ControlRequest> prefetchedRows, FrameSink sink)
            throws IOException {
        List<ControlRequest> rows = prefetchedRows != null
                ? prefetchedRows
                : store.listSessionRequests(connHash, sessionId, lastSentId);
        long current = lastSentId;
        boolean waitingPending = false;
        boolean checkedUnseenEvents = false;
        for (ControlRequest row : rows) {
            if ("PENDING".equals(row.state())) {
                if (store.databaseNowMillis() - row.gmtModified() > admittingStaleMillis) {
                    store.failControlRequest(row.id(), 500, "acp_request_failed", "The ACP request timed out.");
                }
                waitingPending = true;
                break;
            }
            Long assignedId = row.emittedEventId();
            if (assignedId != null) {
                current = maybeReplayCompletedPromptError(tenant, sessionId, binding, current, assignedId, sink);
                if (assignedId > current) {
                    requireReadable(tenant, sessionId);
                    sink.send(assignedId, controlReplyFrame(row));
                    current = assignedId;
                }
                continue;
            }
            // Replay any settled prompt error before allocating a new synthetic SSE ID so it is never overshadowed.
            current = maybeReplayCompletedPromptError(tenant, sessionId, binding, current, Long.MAX_VALUE, sink);
            if (!checkedUnseenEvents) {
                // A request can settle after this pass captured publicEvents; deliver those earlier events first.
                if (!sessions.sessionEvents(tenant.tenantId(), tenant.actorId(), sessionId, eventCursor, 100)
                        .data().isEmpty()) {
                    return new SessionRequestDrain(current, waitingPending, false);
                }
                checkedUnseenEvents = true;
            }
            requireReadable(tenant, sessionId);
            long strideBase = Math.max(current / SESSION_STRIDE,
                    Math.max(eventCursor, binding.streamFloorSeq())) * SESSION_STRIDE;
            long replyId = Math.max(current + 1L, strideBase + ERROR_SLOT_START);
            if (replyId > strideBase + ERROR_SLOT_MAX) {
                return new SessionRequestDrain(current, false, true);
            }
            if (!store.assignSessionRequestEventId(connHash, sessionId, gen, row.id(), replyId)) {
                break;
            }
            sink.send(replyId, controlReplyFrame(row));
            current = Math.max(current, replyId);
        }
        return new SessionRequestDrain(current, waitingPending, false);
    }

    private static InputBlock toInputBlock(JsonNode block) {
        String type = block.path("type").asText();
        return switch (type) {
            case "text" -> {
                if (!block.path("text").isTextual()) {
                    throw badParams("Text prompt blocks require a string text field.");
                }
                yield new InputBlock("input_text", block.path("text").asText());
            }
            case "image" -> {
                if (!block.path("data").isTextual() || !block.path("mimeType").isTextual()) {
                    throw badParams("Image prompt blocks require string data and mimeType fields.");
                }
                yield new InputBlock("input_image", null, block.path("mimeType").asText(),
                        block.path("data").asText(), null);
            }
            case "resource" -> {
                JsonNode resource = block.path("resource");
                if (!resource.isObject() || !resource.path("text").isTextual()) {
                    throw badParams("Resource prompt blocks require a text resource.");
                }
                String mimeType = resource.path("mimeType").isTextual()
                        && !resource.path("mimeType").asText().isBlank()
                        ? resource.path("mimeType").asText() : "text/plain";
                String name = deriveResourceName(resource.path("uri").asText(""));
                yield new InputBlock("input_file", resource.path("text").asText(), mimeType, null, name);
            }
            default -> throw badParams("Only text, image, and text resource prompt blocks are supported.");
        };
    }

    private static String deriveResourceName(String uri) {
        if (StringUtils.isBlank(uri)) {
            return "context.txt";
        }
        String path;
        try {
            URI parsed = URI.create(uri.trim());
            if (parsed.isOpaque()) {
                return "context.txt";
            }
            path = parsed.getPath();
        } catch (IllegalArgumentException invalid) {
            String trimmed = uri.trim();
            int queryIdx = trimmed.indexOf('?');
            if (queryIdx >= 0) {
                trimmed = trimmed.substring(0, queryIdx);
            }
            int hashIdx = trimmed.indexOf('#');
            if (hashIdx >= 0) {
                trimmed = trimmed.substring(0, hashIdx);
            }
            path = trimmed;
        }
        if (StringUtils.isBlank(path)) {
            return "context.txt";
        }
        int slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
        String segment = slash >= 0 ? path.substring(slash + 1) : path;
        segment = segment.replaceAll("[/\\\\\\p{Cc}]", "").trim();
        if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
            return "context.txt";
        }
        return segment.length() > 255 ? segment.substring(segment.length() - 255) : segment;
    }

    private static String optionalApprovalMode(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual() || !APPROVAL_MODES.contains(node.asText())) {
            throw badParams("Invalid approvalMode.");
        }
        return node.asText();
    }

    private static String optionalNonEmptyString(JsonNode node, String field) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual() || node.asText().isBlank()) {
            throw badParams("Invalid " + field + ".");
        }
        return node.asText();
    }

    private static String parseListArchiveState(JsonNode params) {
        JsonNode raw = params.has("archiveState") ? params.get("archiveState")
                : params.path("_meta").get("archiveState");
        if (raw == null || raw.isNull()) {
            return null;
        }
        if (!raw.isTextual()) {
            throw badParams("Invalid archiveState.");
        }
        return switch (raw.asText()) {
            case "active", "unarchived" -> "unarchived";
            case "archived" -> "archived";
            case "all" -> "all";
            default -> throw badParams("Invalid archiveState.");
        };
    }

    private static int parseListSize(JsonNode params) {
        JsonNode raw = params.path("_meta").get("size");
        if (raw == null || raw.isNull()) {
            return DEFAULT_SESSION_LIST_SIZE;
        }
        if (!raw.isIntegralNumber() || !raw.canConvertToInt()) {
            throw badParams("Invalid _meta.size.");
        }
        int size = raw.intValue();
        if (size < 1 || size > 100) {
            throw badParams("_meta.size must be between 1 and 100.");
        }
        return size;
    }

    private static boolean matchesWorkspace(PublicWorkspace workspace, WorkspaceSelection filter) {
        if (workspace == null || !filter.workspaceId().equals(workspace.workspaceId())) {
            return false;
        }
        String wsRel = StringUtils.isBlank(workspace.cwdRelative()) ? "." : workspace.cwdRelative();
        String filterRel = StringUtils.isBlank(filter.cwdRelative()) ? "." : filter.cwdRelative();
        return filterRel.equals(wsRel);
    }

    private static WorkspaceSelection parseOptionalListWorkspace(JsonNode params) {
        JsonNode cwdNode = params.get("cwd");
        JsonNode workspaceCwdNode = params.get("workspaceCwd");
        WorkspaceSelection cwd = cwdNode != null && !cwdNode.isNull() ? parseCwd(cwdNode) : null;
        WorkspaceSelection workspaceCwd = workspaceCwdNode != null && !workspaceCwdNode.isNull()
                ? parseCwd(workspaceCwdNode) : null;
        if (cwd != null && workspaceCwd != null && !cwd.equals(workspaceCwd)) {
            throw badParams("The ACP working directory parameters differ.");
        }
        return cwd != null ? cwd : workspaceCwd;
    }

    private static WorkspaceSelection workspace(JsonNode params) {
        JsonNode mcp = params.get("mcpServers");
        if (mcp != null && !mcp.isNull() && (!mcp.isArray() || !mcp.isEmpty())) {
            throw badParams("Use an empty mcpServers array with a Managed Agent Workspace.");
        }
        return parseCwd(params.path("cwd"));
    }

    private static WorkspaceSelection parseCwd(JsonNode cwdNode) {
        if (cwdNode == null || !cwdNode.isTextual()) {
            throw badParams("Use /workspaces/<workspaceId> as the ACP working directory.");
        }
        String cwd = cwdNode.asText();
        if (!cwd.startsWith(WORKSPACES) || cwd.length() == WORKSPACES.length() || cwd.contains("\\")) {
            throw badParams("Use /workspaces/<workspaceId> as the ACP working directory.");
        }
        String[] path = cwd.substring(WORKSPACES.length()).split("/", 2);
        if (".".equals(path[0]) || "..".equals(path[0]) || path.length == 2 && path[1].startsWith("/")) {
            throw badParams("The ACP working directory is invalid.");
        }
        return new WorkspaceSelection(path[0], path.length == 1 || path[1].isEmpty() ? "." : path[1]);
    }

    private static Long parseLastEventId(String value) {
        if (value == null || value.isEmpty()) {
            return null;
        }
        if (value.length() > 19) {
            throw badParams("The Last-Event-ID header is invalid.");
        }
        for (int index = 0; index < value.length(); index++) {
            char ch = value.charAt(index);
            if (ch < '0' || ch > '9') {
                throw badParams("The Last-Event-ID header is invalid.");
            }
        }
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException overflow) {
            throw badParams("The Last-Event-ID header is invalid.");
        }
    }

    static boolean validInitializeParams(JsonNode id, JsonNode params) {
        if (id == null) {
            return false;
        }
        if (params == null || params.isMissingNode() || params.isNull()) {
            return true;
        }
        if (!params.isObject()) {
            return false;
        }
        JsonNode version = params.get("protocolVersion");
        return version == null || version.isNull() || version.isIntegralNumber();
    }

    static boolean validFrame(JsonNode frame) {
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

    private static ManagedAgentException missingPermission() {
        return new ManagedAgentException(404, "acp_permission_not_found", "No pending permission request was found.");
    }

    private static ManagedAgentException alreadyResolvedPermission() {
        return new ManagedAgentException(409, "acp_permission_already_resolved",
                "The permission request was already resolved.");
    }

    interface FrameSink {
        void send(long id, JsonNode frame) throws IOException;

        default void sendSynthetic(JsonNode frame) throws IOException {
            send(0L, frame);
        }

        void keepalive() throws IOException;

        default void onSessionReady(String sessionId) {
        }

        default void onSessionClosed(String sessionId) {
        }
    }

    private record ResolvedAction(SessionBinding binding, JsonNode action) {
    }

    private record TurnUsage(long used, long size) {
    }

    private record TerminalOutcome(boolean failed, String stopReason) {
    }

    private record DrainResult(long cursor, long lastSentId, boolean terminalEmitted) {
    }

    @FunctionalInterface
    private interface SessionRequestAction {
        JsonNode execute(String requestKey) throws IOException;
    }

    @FunctionalInterface
    private interface ControlRequestAction {
        JsonNode execute(ControlReservation reservation) throws IOException;
    }

    private record SessionRequestDrain(long lastSentId, boolean waitingPending, boolean overflowed) {
    }

    private record VirtualWorkspacePath(String rawPath, WorkspaceSelection selection) {
    }

    private record SideQueryOutcome(ObjectNode result, int errorStatus, String errorCode, String errorMessage) {
    }

    private static final class LocalSignal {
        private final ReentrantLock lock = new ReentrantLock();
        private final Condition changed = lock.newCondition();
        private int references;
        private long version;

        void retain() {
            lock.lock();
            try {
                references++;
            } finally {
                lock.unlock();
            }
        }

        boolean release() {
            lock.lock();
            try {
                references--;
                return references <= 0;
            } finally {
                lock.unlock();
            }
        }

        void wake() {
            lock.lock();
            try {
                version++;
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        void await(long millis) throws InterruptedException {
            lock.lock();
            try {
                long seen = version;
                long nanos = TimeUnit.MILLISECONDS.toNanos(Math.max(1L, millis));
                while (version == seen && nanos > 0L) {
                    nanos = changed.awaitNanos(nanos);
                }
            } finally {
                lock.unlock();
            }
        }
    }
}
