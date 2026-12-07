package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.Connection;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlRequest;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlReservation;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionBinding;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.TrackingResult;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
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
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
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
    private static final int MAX_REQUEST_BYTES = 1024 * 1024;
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
    private static final Set<String> STOP_REASONS = Set.of("end_turn", "max_tokens", "max_turn_requests", "refusal");
    private static final Set<String> ACTIVE_TURN_STATUSES = Set.of("accepted", "running", "cancelling");

    private final ConcurrentHashMap<String, LocalSignal> localSignals = new ConcurrentHashMap<>();
    private final ManagedAcpStore store;
    private final ManagedAgentService sessions;
    private final ManagedActionService actions;
    private final SessionEventHub events;
    private final ManagedAgentSettings settings;
    private final ExecutorService executor;
    private final ObjectMapper mapper;
    private final ObjectReader reader;
    private final String agentId;

    public ManagedAcpController(ManagedAcpStore store, ManagedAgentService sessions, ManagedActionService actions,
            SessionEventHub events, ManagedAgentSettings settings,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Value("${qwen.managed-agent.acp.agent-id:qwen-code}") String agentId) {
        this.store = store;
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
        Connection connection = store.requireConnection(tenant, connectionId);
        if (sessionId != null && params.has("sessionId") && !sessionId.equals(params.path("sessionId").asText())) {
            return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32602, "The ACP Session IDs differ."));
        }
        if (method.isEmpty() || "session/cancel".equals(method) && id == null) {
            if (sessionId == null || "session/cancel".equals(method) && !params.hasNonNull("sessionId")) {
                return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32602, "An ACP Session is required."));
            }
            store.requireSessionStreamOpen(connection.hash(), sessionId);
            if (method.isEmpty()) {
                acceptApproval(tenant, connection, sessionId, frame);
            } else {
                cancelActiveTurn(tenant, connection, sessionId);
            }
            return ResponseEntity.accepted().build();
        }
        if (id != null) {
            return acceptRequest(connection, sessionId, id, method, params);
        }
        return ResponseEntity.accepted().build();
    }

    @GetMapping(value = "/acp", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<StreamingResponseBody> get(TenantContext tenant,
            @RequestHeader(CONNECTION) String connectionId,
            @RequestHeader(value = SESSION, required = false) String sessionId,
            @RequestHeader(value = LAST_EVENT_ID, required = false) String lastEventId,
            HttpServletRequest request) {
        Long resumeAfter = parseLastEventId(lastEventId);
        StreamingResponseBody body;
        if (sessionId == null) {
            ControlAttachment attachment = store.openControlStream(tenant, connectionId, resumeAfter);
            body = output -> serveControlStream(attachment, resumeAfter, output);
        } else {
            long lastSequence = requireReadable(tenant, sessionId).lastSequence();
            SessionAttachment attachment = store.openSessionStream(
                    tenant, connectionId, sessionId, resumeAfter, lastSequence);
            body = output -> serveSessionStream(attachment, resumeAfter, output);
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

    private ResponseEntity<JsonNode> initialize(TenantContext tenant, JsonNode id, JsonNode params) {
        boolean notices = params.path("clientCapabilities").path("session").path("notices").isObject();
        String connectionId;
        try {
            connectionId = store.createConnection(tenant, notices);
        } catch (ManagedAgentException capacity) {
            return ResponseEntity.status(capacity.getStatus())
                    .body(ManagedAcpFrames.error(id, -32603, capacity.getMessage()));
        }
        var capabilities = ManagedAcpFrames.object().put("protocolVersion", 1);
        capabilities.putObject("agentCapabilities").put("loadSession", true);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header(CONNECTION, connectionId)
                .body(ManagedAcpFrames.result(id, capabilities));
    }

    private ResponseEntity<?> acceptRequest(Connection connection, String sessionId,
            JsonNode id, String method, JsonNode params) throws IOException {
        if ("session/cancel".equals(method)) {
            throw badParams("session/cancel requires a notification.");
        }
        if (("session/new".equals(method) || "session/load".equals(method)) && sessionId != null
                || "session/prompt".equals(method) && sessionId == null) {
            throw badParams("Use the ACP stream for this method.");
        }
        String rpcIdJson = mapper.writeValueAsString(id);
        switch (method) {
            case "session/new" -> handleSessionNew(connection, rpcIdJson, params);
            case "session/load" -> handleSessionLoad(connection, rpcIdJson, params);
            case "session/prompt" -> handleSessionPrompt(connection, sessionId, rpcIdJson, params);
            default -> {
                return ResponseEntity.badRequest().body(ManagedAcpFrames.error(id, -32601, "Unknown ACP method."));
            }
        }
        return ResponseEntity.accepted().build();
    }

    private void handleSessionNew(Connection connection, String rpcIdJson, JsonNode params) throws IOException {
        store.requireControlStreamOpen(connection);
        WorkspaceSelection ws = workspace(params);
        store.requireSessionSpace(connection.hash());
        ControlReservation reservation = store.reserveControlPending(connection.hash(), rpcIdJson,
                "session/new", null, ws.workspaceId(), ws.cwdRelative());
        TenantContext tenant = connection.tenant();
        try {
            var admission = sessions.createWorkspaceSession(tenant.tenantId(), tenant.actorId(),
                    reservation.requestKey(), agentId, null, null, null, List.of(), ws);
            store.bindSession(connection.hash(), admission.sessionId(), 0L, null, 0L);
            String resultJson = mapper.writeValueAsString(
                    ManagedAcpFrames.object().put("sessionId", admission.sessionId()));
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
        store.requireControlStreamOpen(connection);
        WorkspaceSelection ws = workspace(params);
        String targetSessionId = params.path("sessionId").asText();
        if (targetSessionId.isEmpty()) {
            throw badParams("An ACP Session is required.");
        }
        store.reserveControlPending(connection.hash(), rpcIdJson, "session/load", targetSessionId,
                ws.workspaceId(), ws.cwdRelative());
        signalControl(connection.hash());
    }

    private void handleSessionPrompt(Connection connection, String sessionId, String rpcIdJson, JsonNode params) {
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

    private void serveControlStream(ControlAttachment attachment, Long resumeAfter, OutputStream output) {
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
                long minRowId = cursorId == 0L ? 1L : Math.max(1L, cursorId / CONTROL_STRIDE);
                List<ControlRequest> rows = store.listControlRequestsFrom(connHash, minRowId);
                boolean wrote = false;
                boolean waitingPending = false;
                for (ControlRequest row : rows) {
                    long replyId = row.id() * CONTROL_STRIDE + CONTROL_REPLY_SLOT;
                    if (replyId <= cursorId) {
                        continue;
                    }
                    if ("session/load".equals(row.method())) {
                        cursorId = deliverSessionLoad(connection, gen, row, cursorId, output);
                    } else if ("PENDING".equals(row.state())) {
                        if (store.databaseNowMillis() - row.gmtCreate() > ADMITTING_STALE_MILLIS) {
                            store.failControlRequest(row.id(), 500, "acp_request_failed",
                                    "The ACP request timed out.");
                        }
                        waitingPending = true;
                        break;
                    } else {
                        cursorId = deliverControlReply(row, replyId, output);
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
                        output.write(KEEPALIVE);
                        output.flush();
                        flushed = true;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    long remainingMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(nextHeartbeat - System.nanoTime()));
                    long waitMs = waitingPending ? ADMITTING_WAIT_MILLIS : idleWaitMs;
                    signal.await(Math.min(waitMs, remainingMs));
                    if (!waitingPending) {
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

    private long deliverControlReply(ControlRequest row, long replyId, OutputStream output) throws IOException {
        JsonNode rpcId = mapper.readTree(row.rpcIdJson());
        JsonNode frame;
        if ("COMPLETED".equals(row.state())) {
            frame = ManagedAcpFrames.result(rpcId, mapper.readTree(row.resultJson()));
        } else {
            frame = errorFrame(rpcId,
                    row.errorStatus() == null ? 500 : row.errorStatus(),
                    row.errorCode() == null ? "acp_request_failed" : row.errorCode(),
                    row.errorMessage() == null ? "The ACP request failed." : row.errorMessage());
        }
        writeSseFrame(output, replyId, frame);
        return replyId;
    }

    private long deliverSessionLoad(Connection connection, long gen, ControlRequest row, long cursorId,
            OutputStream output) throws IOException, InterruptedException {
        long replyId = row.id() * CONTROL_STRIDE + CONTROL_REPLY_SLOT;
        JsonNode rpcId = mapper.readTree(row.rpcIdJson());
        if ("FAILED".equals(row.state())) {
            writeSseFrame(output, replyId, errorFrame(rpcId,
                    row.errorStatus() == null ? 500 : row.errorStatus(),
                    row.errorCode() == null ? "acp_request_failed" : row.errorCode(),
                    row.errorMessage() == null ? "The ACP request failed." : row.errorMessage()));
            return replyId;
        }
        TenantContext tenant = connection.tenant();
        String sessionId = row.sessionId();
        long currentCursor = cursorId;
        try {
            var stored = sessions.getPublicSession(tenant.tenantId(), tenant.actorId(), sessionId).workspace();
            if (stored == null || !row.workspaceId().equals(stored.workspaceId())
                    || !row.cwdRelative().equals(stored.cwdRelative())) {
                throw badParams("The ACP working directory does not match the Session.");
            }
            String pageCursor = null;
            long snapshotSequence = 0L;
            boolean firstPage = true;
            Set<String> tools = new HashSet<>();
            long frameOffset = 0L;
            do {
                PublicItemList page = loadItemsPage(tenant, sessionId, connection.hash(), gen, pageCursor);
                if (firstPage) {
                    snapshotSequence = page.snapshotThroughSequence();
                    firstPage = false;
                }
                for (var item : page.data()) {
                    List<JsonNode> frames = new ArrayList<>();
                    ManagedAcpFrames.item(item, tools, frames::add);
                    for (JsonNode update : frames) {
                        if (frameOffset >= CONTROL_REPLY_SLOT) {
                            break;
                        }
                        long frameId = row.id() * CONTROL_STRIDE + frameOffset++;
                        if (frameId <= currentCursor) {
                            continue;
                        }
                        requireReadable(tenant, sessionId);
                        writeSseFrame(output, frameId, update);
                        currentCursor = frameId;
                    }
                }
                pageCursor = page.nextCursor();
            } while (pageCursor != null);
            JsonNode resultNode;
            if ("PENDING".equals(row.state())) {
                String activeTurnId = findActiveTurnId(tenant, sessionId);
                boolean bound = store.bindSession(connection.hash(), sessionId, snapshotSequence,
                        activeTurnId, snapshotSequence);
                resultNode = ManagedAcpFrames.loadResult(activeTurnId != null || !bound);
                store.completeControlRequest(row.id(), sessionId, mapper.writeValueAsString(resultNode));
            } else {
                resultNode = mapper.readTree(row.resultJson());
            }
            writeSseFrame(output, replyId, ManagedAcpFrames.result(rpcId, resultNode));
            return replyId;
        } catch (ManagedAgentException refused) {
            if (currentCursor > cursorId && refused.getStatus() != 404 && refused.getStatus() != 429) {
                store.recordControlEmittedId(connection.hash(), gen, currentCursor);
                throw refused;
            }
            if ("PENDING".equals(row.state())) {
                store.failControlRequest(row.id(), refused.getStatus(), refused.getCode(), refused.getMessage());
            }
            writeSseFrame(output, replyId,
                    errorFrame(rpcId, refused.getStatus(), refused.getCode(), refused.getMessage()));
            return replyId;
        }
    }

    private void serveSessionStream(SessionAttachment attachment, Long resumeAfter, OutputStream output) {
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
                lastSentId = surfacePendingActions(attachment, lastSentId, seenTools, presentedActions, output);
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
                    long errId = Math.min(Math.max(lastSentId + 1L, strideBase + ERROR_SLOT_START),
                            strideBase + ERROR_SLOT_MAX);
                    JsonNode frame = promptErrorFrame(binding);
                    // Transition to DONE before flushing so an immediate follow-up session/prompt does not race 409.
                    if (!store.completePromptError(connHash, sessionId, gen, binding.promptKey(), errId)) {
                        continue;
                    }
                    writeSseFrame(output, errId, frame);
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
                        output.write(KEEPALIVE);
                        output.flush();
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
                var page = sessions.publicEvents(tenant.tenantId(), tenant.actorId(), sessionId, eventCursor, 100);
                if (!page.data().isEmpty()) {
                    // Re-read binding after publicEvents so a concurrent cross-node submitTurn is always visible.
                    binding = waitPastAdmitting(connHash, sessionId);
                    if (binding == null || binding.streamClosedAt() != null) {
                        return;
                    }
                    idleWaitMs = activePollMs;
                }
                long batchStartId = lastSentId;
                for (PublicEvent event : page.data()) {
                    long seq = event.sequence();
                    if ("stream.reconciled".equals(event.type())) {
                        store.closeSessionStream(connHash, sessionId, gen);
                        return;
                    }
                    lastSentId = maybeReplayCompletedPromptError(tenant, sessionId, binding,
                            lastSentId, seq * SESSION_STRIDE, output);
                    if ("action.updated".equals(event.type()) && binding.promptTurnId() != null) {
                        lastSentId = handleActionEvent(tenant, connHash, sessionId, binding, event,
                                lastSentId, seenTools, presentedActions, output);
                    }
                    if (binding.promptTurnId() != null && binding.promptTurnId().equals(event.turnId())) {
                        TerminalOutcome outcome = terminalOutcome(event);
                        if (outcome != null) {
                            long termId = seq * SESSION_STRIDE;
                            if (termId > lastSentId) {
                                requireReadable(tenant, sessionId);
                                emitTerminal(connection, sessionId, binding, outcome, termId, output);
                                lastSentId = termId;
                            }
                            if ("TRACKING".equals(binding.promptState())) {
                                store.markPromptDone(connHash, sessionId, binding.promptKey());
                                binding = store.findBinding(connHash, sessionId).stream().findFirst().orElse(binding);
                            }
                            presentedActions.clear();
                            seenTools.clear();
                        } else {
                            List<JsonNode> frames = new ArrayList<>(1);
                            ManagedAcpFrames.event(event, connection.notices(), seenTools, frames::add);
                            if (!frames.isEmpty()) {
                                long frameId = seq * SESSION_STRIDE;
                                if (frameId > lastSentId) {
                                    requireReadable(tenant, sessionId);
                                    writeSseFrame(output, frameId, frames.getFirst());
                                    lastSentId = frameId;
                                }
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
                    long afterErrorReplay = maybeReplayCompletedPromptError(tenant, sessionId, binding,
                            lastSentId, Long.MAX_VALUE, output);
                    if (afterErrorReplay > lastSentId) {
                        lastSentId = afterErrorReplay;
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
                                    eventCursor, lastSentId, seenTools, output);
                            eventCursor = drained.cursor();
                            lastSentId = drained.lastSentId();
                            if (!drained.terminalEmitted()) {
                                long strideBase = Math.max(lastSentId / SESSION_STRIDE,
                                        Math.max(eventCursor, binding.streamFloorSeq())) * SESSION_STRIDE;
                                long termId = Math.min(Math.max(lastSentId + 1L, strideBase + ADOPTED_TERMINAL_SLOT),
                                        strideBase + ERROR_SLOT_MAX);
                                requireReadable(tenant, sessionId);
                                emitTerminal(connection, sessionId, binding, settled, termId, output);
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
                        output.write(KEEPALIVE);
                        output.flush();
                        flushed = true;
                        nextHeartbeat = System.nanoTime() + heartbeatNanos;
                    }
                    boolean idleBinding = "IDLE".equals(binding.promptState()) || "DONE".equals(binding.promptState());
                    long remainingMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(nextHeartbeat - System.nanoTime()));
                    long waitMs = Math.min(idleBinding ? idleWaitMs : activePollMs, remainingMs);
                    subscription.await(eventCursor, Duration.ofMillis(Math.max(1L, waitMs)));
                    idleWaitMs = idleBinding ? Math.min(idleWaitMs * 2L, maxIdleMs) : activePollMs;
                }
            }
        } catch (ReplayCursorExpired expired) {
            store.closeSessionStream(connHash, sessionId, gen);
        } catch (ManagedAgentException failure) {
            if (isSessionRevocation(failure)) {
                revoked = true;
                LOG.debug("ACP session stream access revoked");
            } else {
                LOG.debug("ACP session stream interrupted by transient error: {}", failure.getCode());
            }
        } catch (IOException disconnected) {
            LOG.debug("ACP session stream closed before completing delivery");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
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
            long lastSentId, long upperExclusiveId, OutputStream output) throws IOException {
        Long errorEventId = binding.promptErrorEventId();
        if (!"DONE".equals(binding.promptState()) || errorEventId == null || binding.promptRpcIdJson() == null
                || errorEventId <= lastSentId || errorEventId >= upperExclusiveId) {
            return lastSentId;
        }
        requireReadable(tenant, sessionId);
        writeSseFrame(output, errorEventId, promptErrorFrame(binding));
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
            Set<String> presentedActions, OutputStream output) throws IOException {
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
                if (isRequestedTurnPermission(action, turnId)) {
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
                ManagedAcpFrames.tool(sessionId, toolId, action.path("toolName").asText("Tool"), "pending",
                        new HashSet<>(), toolFrames::add);
                writeSseFrame(output, toolSlot, toolFrames.getFirst());
                current = Math.max(current, toolSlot);
            }
            if (permSlot > lastSentId) {
                requireReadable(tenant, sessionId);
                writeSseFrame(output, permSlot,
                        ManagedAcpFrames.permission(sessionId, PERMISSION_PREFIX + actionId, toolId, action));
                current = Math.max(current, permSlot);
            }
        }
        return current;
    }

    private JsonNode fetchRequestedAdoptedPermission(TenantContext tenant, String sessionId,
            String turnId, String actionId) {
        try {
            JsonNode action = actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
            return isRequestedTurnPermission(action, turnId) ? action : null;
        } catch (ManagedAgentException missing) {
            if (missing.getStatus() == 404 && "action_not_found".equals(missing.getCode())) {
                return null;
            }
            throw missing;
        }
    }

    private static boolean isRequestedTurnPermission(JsonNode action, String turnId) {
        return action != null
                && "requested".equals(action.path("state").asText())
                && turnId.equals(action.path("turnId").asText())
                && "permission".equals(action.path("kind").asText());
    }

    private long handleActionEvent(TenantContext tenant, String connHash, String sessionId, SessionBinding binding,
            PublicEvent event, long lastSentId, Set<String> seenTools, Set<String> presentedActions,
            OutputStream output) throws IOException {
        if (!(event.data().get("actionId") instanceof String actionId)) {
            return lastSentId;
        }
        if (!"requested".equals(event.data().get("state"))) {
            presentedActions.remove(actionId);
            if (binding.promptKey() != null) {
                store.removeAnsweredAction(connHash, sessionId, binding.promptKey(), actionId);
            }
            return lastSentId;
        }
        JsonNode action = actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
        if (!binding.promptTurnId().equals(action.path("turnId").asText())
                || !"requested".equals(action.path("state").asText())) {
            return lastSentId;
        }
        boolean adopted = binding.promptRpcIdJson() == null;
        if (!"permission".equals(action.path("kind").asText())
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
                writeSseFrame(output, errId, errorFrame(mapper.readTree(binding.promptRpcIdJson()),
                        409, "acp_action_unsupported", "This Action cannot be handled over ACP."));
                store.markPromptDone(connHash, sessionId, binding.promptKey());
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
            ManagedAcpFrames.tool(sessionId, toolId, action.path("toolName").asText("Tool"), "pending",
                    new HashSet<>(), toolFrames::add);
            writeSseFrame(output, toolFrameId, toolFrames.getFirst());
            current = toolFrameId;
        }
        if (presentedActions.add(actionId) && permFrameId > current) {
            requireReadable(tenant, sessionId);
            writeSseFrame(output, permFrameId,
                    ManagedAcpFrames.permission(sessionId, PERMISSION_PREFIX + actionId, toolId, action));
            current = permFrameId;
        }
        return current;
    }

    private DrainResult drainAdoptedAfterSettled(Connection connection, String sessionId, long gen,
            SessionBinding binding, long initialCursor, long initialSentId, Set<String> seenTools,
            OutputStream output) throws IOException {
        TenantContext tenant = connection.tenant();
        long cursor = initialCursor;
        long lastSentId = initialSentId;
        while (true) {
            var page = sessions.publicEvents(tenant.tenantId(), tenant.actorId(), sessionId, cursor, 100);
            for (PublicEvent event : page.data()) {
                long seq = event.sequence();
                if ("stream.reconciled".equals(event.type())) {
                    store.closeSessionStream(connection.hash(), sessionId, gen);
                    return new DrainResult(seq, lastSentId, true);
                }
                if (binding.promptTurnId().equals(event.turnId())) {
                    TerminalOutcome outcome = terminalOutcome(event);
                    if (outcome != null) {
                        long termId = seq * SESSION_STRIDE;
                        if (termId > lastSentId) {
                            requireReadable(tenant, sessionId);
                            emitTerminal(connection, sessionId, binding, outcome, termId, output);
                            lastSentId = termId;
                        }
                        return new DrainResult(seq, lastSentId, true);
                    }
                    List<JsonNode> frames = new ArrayList<>(1);
                    ManagedAcpFrames.event(event, connection.notices(), seenTools, frames::add);
                    if (!frames.isEmpty()) {
                        long frameId = seq * SESSION_STRIDE;
                        if (frameId > lastSentId) {
                            requireReadable(tenant, sessionId);
                            writeSseFrame(output, frameId, frames.getFirst());
                            lastSentId = frameId;
                        }
                    }
                }
                cursor = seq;
            }
            if (!page.hasMore()) {
                return new DrainResult(cursor, lastSentId, false);
            }
        }
    }

    private void emitTerminal(Connection connection, String sessionId, SessionBinding binding,
            TerminalOutcome outcome, long frameId, OutputStream output) throws IOException {
        if (binding.promptRpcIdJson() != null) {
            JsonNode rpcId = mapper.readTree(binding.promptRpcIdJson());
            JsonNode frame = outcome.failed()
                    ? errorFrame(rpcId, 500, "acp_turn_failed", "The Managed Agent Turn failed.")
                    : ManagedAcpFrames.result(rpcId, ManagedAcpFrames.object().put("stopReason", outcome.stopReason()));
            writeSseFrame(output, frameId, frame);
        } else if (connection.notices()) {
            String status = outcome.failed() ? "failed"
                    : "cancelled".equals(outcome.stopReason()) ? "cancelled" : "completed";
            writeSseFrame(output, frameId,
                    ManagedAcpFrames.adoptedTurnSettled(sessionId, status, outcome.failed() ? null : outcome.stopReason()));
        }
    }

    private void acceptApproval(TenantContext tenant, Connection connection, String sessionId, JsonNode response) {
        SessionBinding binding = store.requireBinding(connection.hash(), sessionId);
        if (!"TRACKING".equals(binding.promptState()) || binding.promptTurnId() == null) {
            return;
        }
        String rpcId = response.path("id").asText();
        if (!rpcId.startsWith(PERMISSION_PREFIX)) {
            return;
        }
        String actionId = rpcId.substring(PERMISSION_PREFIX.length());
        if (actionId.isEmpty()) {
            return;
        }
        JsonNode action;
        try {
            action = actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, true);
        } catch (ManagedAgentException missing) {
            if (missing.getStatus() == 404) {
                return;
            }
            throw missing;
        }
        if (action == null || !binding.promptTurnId().equals(action.path("turnId").asText())
                || !"requested".equals(action.path("state").asText())
                || !"permission".equals(action.path("kind").asText())) {
            return;
        }
        JsonNode outcome = response.path("result").path("outcome");
        if (response.has("error") || "cancelled".equals(outcome.path("outcome").asText())) {
            sessions.cancelTurn(tenant.tenantId(), tenant.actorId(), "cancel-" + binding.promptKey(),
                    sessionId, binding.promptTurnId());
            return;
        }
        String option = outcome.path("optionId").asText();
        if (!"selected".equals(outcome.path("outcome").asText()) || !offered(action, option)) {
            throw badParams("The permission reply must select an offered option.");
        }
        if (store.tryRecordAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId)) {
            try {
                actions.respond(tenant.tenantId(), tenant.actorId(), sessionId, actionId,
                        "acp-" + DigestUtils.sha256Hex(binding.promptKey() + ":" + actionId),
                        "permission", action.get("inputRevision"),
                        action.path("policyRevision").asText(), option, null, false);
            } catch (RuntimeException refused) {
                store.removeAnsweredAction(connection.hash(), sessionId, binding.promptKey(), actionId);
                throw refused;
            }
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

    private PublicItemList loadItemsPage(TenantContext tenant, String sessionId, String connHash,
            long gen, String cursor) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
        while (true) {
            try {
                return sessions.listPublicItems(tenant.tenantId(), tenant.actorId(), sessionId, cursor, 0, 50);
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

    private void writeSseFrame(OutputStream output, long id, JsonNode frame) throws IOException {
        output.write(("id: " + id + "\ndata: ").getBytes(StandardCharsets.UTF_8));
        output.write(mapper.writeValueAsBytes(frame));
        output.write('\n');
        output.write('\n');
        output.flush();
    }

    private SessionRecord requireReadable(TenantContext tenant, String sessionId) {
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

    private void signalControl(String connectionHash) {
        LocalSignal signal = localSignals.get("c:" + connectionHash);
        if (signal != null) {
            signal.wake();
        }
    }

    private static TerminalOutcome terminalOutcome(PublicEvent event) {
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

    private static JsonNode errorFrame(JsonNode id, int status, String code, String message) {
        int rpcCode = switch (status) {
            case 400 -> -32602;
            case 404 -> -32002;
            case 405 -> -32601;
            default -> -32603;
        };
        var frame = ManagedAcpFrames.error(id, rpcCode,
                status >= 500 ? "The Managed Agent request failed." : message);
        frame.withObject("/error").putObject("data").put("code", code);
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

    private record TerminalOutcome(boolean failed, String stopReason) {
    }

    private record DrainResult(long cursor, long lastSentId, boolean terminalEmitted) {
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
