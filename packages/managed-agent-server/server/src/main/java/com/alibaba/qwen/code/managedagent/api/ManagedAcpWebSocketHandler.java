package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.Connection;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionAttachment;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.scheduling.TaskScheduler;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Multiplexed ACP v1 WebSocket transport on {@code /acp}. Coexists with the
 * HTTP POST + SSE surface, reuses the same SQL-backed connection/session state
 * and frame codecs, enforces {@code initialize} as the first message, and maps
 * socket closure to immediate SQL connection cleanup.
 */
@Component
public class ManagedAcpWebSocketHandler extends TextWebSocketHandler {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedAcpWebSocketHandler.class);
    static final Duration INIT_TIMEOUT = Duration.ofSeconds(30);
    private static final long PUMP_DRAIN_WAIT_MILLIS = 2_000L;

    private final ConcurrentHashMap<String, SocketState> sockets = new ConcurrentHashMap<>();
    private final ManagedAcpController controller;
    private final ManagedAcpStore store;
    private final ExecutorService executor;
    private final TaskScheduler scheduler;
    private final ObjectMapper mapper;

    public ManagedAcpWebSocketHandler(ManagedAcpController controller, ManagedAcpStore store,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentScheduler") TaskScheduler scheduler,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.controller = controller;
        this.store = store;
        this.executor = executor;
        this.scheduler = scheduler;
        this.mapper = mapper;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        Object attr = session.getAttributes().get(AcpHandshakeInterceptor.TENANT_ATTRIBUTE);
        if (!(attr instanceof TenantContext tenant)) {
            closeQuietly(session, CloseStatus.POLICY_VIOLATION);
            return;
        }
        SocketState state = new SocketState(session, tenant);
        sockets.put(session.getId(), state);
        ScheduledFuture<?> timer = scheduler.schedule(() -> {
            if (state.connection.get() == null && state.closed.compareAndSet(false, true)) {
                closeQuietly(session, new CloseStatus(1008, "ACP initialize timeout."));
            }
        }, Instant.now().plus(INIT_TIMEOUT));
        state.initTimeout.set(timer);
        if (state.closed.get()) {
            cancelInitTimeout(state);
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) {
        closeQuietly(session, new CloseStatus(CloseStatus.NOT_ACCEPTABLE.getCode(),
                "Binary ACP frames are not supported."));
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        SocketState state = sockets.get(session.getId());
        if (state == null || state.closed.get()) {
            return;
        }
        String payload = message.getPayload();
        if (payload.getBytes(StandardCharsets.UTF_8).length > ManagedAcpController.MAX_REQUEST_BYTES) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    null, 413, "acp_payload_too_large", "ACP message too large."));
            return;
        }
        JsonNode frame;
        try {
            frame = controller.parseFrame(payload);
        } catch (IOException invalid) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    null, 400, "acp_parse_error", "Invalid JSON."));
            return;
        }
        if (frame != null && frame.isArray()) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    null, 501, "acp_batch_unsupported", "JSON-RPC batch requests are not supported."));
            return;
        }
        if (!ManagedAcpController.validFrame(frame)) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    null, 400, "acp_invalid_request", "Invalid ACP message."));
            return;
        }
        JsonNode id = frame.get("id");
        String method = frame.path("method").asText();
        JsonNode params = frame.path("params");
        Connection existing = state.connection.get();
        if (existing == null) {
            handleInitialFrame(session, state, id, method, params);
            return;
        }
        if ("initialize".equals(method)) {
            if (id != null) {
                sendErrorQuietly(state, ManagedAcpController.errorFrame(
                        id, 400, "acp_invalid_request", "ACP connection is already initialized."));
            }
            return;
        }
        try {
            controller.dispatchMessage(state.tenant, existing, null, frame);
        } catch (ManagedAgentException refused) {
            if (id != null) {
                sendErrorQuietly(state, ManagedAcpController.errorFrame(
                        id, refused.getStatus(), refused.getCode(), refused.getMessage()));
            }
        } catch (IOException | RuntimeException failure) {
            LOG.warn("ACP WebSocket message failed", failure);
            if (id != null) {
                sendErrorQuietly(state, ManagedAcpController.errorFrame(
                        id, 500, "acp_request_failed", "The ACP request failed."));
            }
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        LOG.debug("ACP WebSocket transport error: {}", exception.getMessage());
        cleanup(session);
        closeQuietly(session, CloseStatus.SERVER_ERROR);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        cleanup(session);
    }

    private void handleInitialFrame(WebSocketSession session, SocketState state,
            JsonNode id, String method, JsonNode params) {
        if (!"initialize".equals(method)) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    id, 400, "acp_not_initialized", "The first ACP WebSocket message must be initialize."));
            closeQuietly(session, new CloseStatus(1008, "Expected initialize."));
            return;
        }
        if (id == null || !params.path("protocolVersion").isIntegralNumber()) {
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    id, 400, "acp_invalid_params", "Invalid initialization."));
            closeQuietly(session, new CloseStatus(1008, "Invalid initialization."));
            return;
        }
        boolean notices = params.path("clientCapabilities").path("session").path("notices").isObject();
        String connId = null;
        ControlAttachment attachment;
        try {
            connId = store.createConnection(state.tenant, notices);
            attachment = store.openControlStream(state.tenant, connId, null);
        } catch (ManagedAgentException refused) {
            if (connId != null) {
                store.closeConnectionByHash(ManagedAcpStore.hash(connId));
            }
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    id, refused.getStatus(), refused.getCode(), refused.getMessage()));
            CloseStatus closeStatus = refused.getStatus() == 503
                    ? CloseStatus.SERVICE_RESTARTED : CloseStatus.POLICY_VIOLATION;
            closeQuietly(session, closeStatus);
            return;
        }
        state.connectionId.set(connId);
        state.connectionHash.set(attachment.connection().hash());
        state.connection.set(attachment.connection());
        cancelInitTimeout(state);
        if (state.closed.get()) {
            store.closeConnectionByHash(attachment.connection().hash());
            return;
        }
        try {
            sendFrame(state, ManagedAcpFrames.result(id, ManagedAcpFrames.initializeResult()));
        } catch (IOException disconnected) {
            cleanup(session);
            return;
        }
        startControlPump(state, attachment);
    }

    private void startControlPump(SocketState state, ControlAttachment attachment) {
        ManagedAcpController.FrameSink sink = new ManagedAcpController.FrameSink() {
            @Override
            public void send(long id, JsonNode frame) throws IOException {
                sendFrame(state, frame);
            }

            @Override
            public void keepalive() throws IOException {
                ensureOpen(state);
            }

            @Override
            public void onSessionReady(String sessionId) {
                ensureSessionPump(state, sessionId);
            }

            @Override
            public void onSessionClosed(String sessionId) {
                stopSessionPump(state, sessionId);
            }
        };
        try {
            Future<?> future = executor.submit(() -> {
                try {
                    controller.serveControlStream(attachment, null, sink);
                } finally {
                    if (state.closed.compareAndSet(false, true)) {
                        closeQuietly(state.ws, CloseStatus.NORMAL);
                    }
                }
            });
            state.controlPump.set(future);
            if (state.closed.get()) {
                future.cancel(true);
            }
        } catch (RuntimeException rejected) {
            store.releaseControlLease(attachment.connection().hash(), attachment.generation());
            cleanup(state.ws);
            closeQuietly(state.ws, CloseStatus.SERVER_ERROR);
        }
    }

    private void ensureSessionPump(SocketState state, String sessionId) {
        if (state.closed.get() || !state.ws.isOpen()) {
            return;
        }
        SessionPump existing = state.sessionPumps.get(sessionId);
        if (existing != null) {
            if (!existing.cancelled.get()) {
                return;
            }
            awaitPumpExit(existing);
        }
        String connId = state.connectionId.get();
        if (connId == null) {
            return;
        }
        SessionAttachment attachment;
        try {
            long lastSequence = controller.requireReadable(state.tenant, sessionId).lastSequence();
            attachment = store.openSessionStream(state.tenant, connId, sessionId, null, lastSequence);
        } catch (ManagedAgentException refused) {
            if (!"acp_stream_open".equals(refused.getCode())) {
                LOG.debug("Skipping ACP WebSocket session pump attach for {}: {}", sessionId, refused.getCode());
            }
            return;
        }
        SessionPump pump = new SessionPump();
        state.sessionPumps.put(sessionId, pump);
        ManagedAcpController.FrameSink sink = new ManagedAcpController.FrameSink() {
            @Override
            public void send(long id, JsonNode frame) throws IOException {
                sendFrame(state, frame);
            }

            @Override
            public void keepalive() throws IOException {
                ensureOpen(state);
            }
        };
        try {
            Future<?> future = executor.submit(() -> {
                try {
                    controller.serveSessionStream(attachment, null, sink);
                } finally {
                    state.sessionPumps.remove(sessionId, pump);
                    pump.done.countDown();
                }
            });
            pump.future.set(future);
            if (state.closed.get() || pump.cancelled.get()) {
                future.cancel(true);
            }
        } catch (RuntimeException rejected) {
            state.sessionPumps.remove(sessionId, pump);
            store.releaseSessionLease(attachment.connection().hash(), sessionId, attachment.generation());
            pump.done.countDown();
            LOG.warn("Failed to submit ACP WebSocket session pump for {}", sessionId, rejected);
        }
    }

    private void stopSessionPump(SocketState state, String sessionId) {
        SessionPump pump = state.sessionPumps.get(sessionId);
        if (pump != null) {
            pump.cancel();
        }
    }

    private static void awaitPumpExit(SessionPump pump) {
        try {
            boolean exited = pump.done.await(PUMP_DRAIN_WAIT_MILLIS, TimeUnit.MILLISECONDS);
            if (!exited) {
                LOG.debug("Previous ACP WebSocket session pump did not exit within drain window");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private void cleanup(WebSocketSession session) {
        SocketState state = sockets.remove(session.getId());
        if (state == null) {
            return;
        }
        state.closed.set(true);
        cancelInitTimeout(state);
        Future<?> control = state.controlPump.getAndSet(null);
        if (control != null) {
            control.cancel(true);
        }
        for (SessionPump pump : state.sessionPumps.values()) {
            pump.cancel();
        }
        state.sessionPumps.clear();
        String connHash = state.connectionHash.getAndSet(null);
        if (connHash != null) {
            try {
                store.closeConnectionByHash(connHash);
            } finally {
                controller.signalControl(connHash);
            }
        }
    }

    private static void cancelInitTimeout(SocketState state) {
        ScheduledFuture<?> timer = state.initTimeout.getAndSet(null);
        if (timer != null) {
            timer.cancel(false);
        }
    }

    private static void ensureOpen(SocketState state) throws IOException {
        if (state.closed.get() || !state.ws.isOpen()) {
            throw new IOException("ACP WebSocket closed.");
        }
    }

    private void sendFrame(SocketState state, JsonNode frame) throws IOException {
        String payload = mapper.writeValueAsString(frame);
        synchronized (state.sendLock) {
            ensureOpen(state);
            state.ws.sendMessage(new TextMessage(payload));
        }
    }

    private void sendErrorQuietly(SocketState state, JsonNode frame) {
        try {
            sendFrame(state, frame);
        } catch (IOException ignored) {
            LOG.debug("ACP WebSocket closed before error frame could be sent");
        }
    }

    private static void closeQuietly(WebSocketSession session, CloseStatus status) {
        try {
            if (session.isOpen()) {
                session.close(status);
            }
        } catch (IOException ignored) {
            LOG.debug("ACP WebSocket close ignored after disconnect");
        }
    }

    private static final class SocketState {
        private final WebSocketSession ws;
        private final TenantContext tenant;
        private final Object sendLock = new Object();
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private final AtomicReference<ScheduledFuture<?>> initTimeout = new AtomicReference<>();
        private final AtomicReference<String> connectionId = new AtomicReference<>();
        private final AtomicReference<String> connectionHash = new AtomicReference<>();
        private final AtomicReference<Connection> connection = new AtomicReference<>();
        private final AtomicReference<Future<?>> controlPump = new AtomicReference<>();
        private final ConcurrentHashMap<String, SessionPump> sessionPumps = new ConcurrentHashMap<>();

        private SocketState(WebSocketSession ws, TenantContext tenant) {
            this.ws = ws;
            this.tenant = tenant;
        }
    }

    private static final class SessionPump {
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private final AtomicReference<Future<?>> future = new AtomicReference<>();
        private final CountDownLatch done = new CountDownLatch(1);

        private void cancel() {
            cancelled.set(true);
            Future<?> running = future.get();
            if (running != null) {
                running.cancel(true);
            }
        }
    }

    /**
     * Transfers the authenticated {@link TenantContext} established by the
     * public HTTP filters into the WebSocket session attributes and rejects
     * actorless upgrades with {@code 401 Unauthorized}.
     */
    public static final class AcpHandshakeInterceptor implements HandshakeInterceptor {
        public static final String TENANT_ATTRIBUTE = AcpHandshakeInterceptor.class.getName() + ".tenant";

        @Override
        public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
                WebSocketHandler wsHandler, Map<String, Object> attributes) {
            if (!(request instanceof ServletServerHttpRequest servletRequest)) {
                response.setStatusCode(HttpStatus.BAD_REQUEST);
                return false;
            }
            HttpServletRequest http = servletRequest.getServletRequest();
            Object attr = http.getAttribute(TenantContextFilter.ATTRIBUTE);
            if (!(attr instanceof TenantContext tenant)) {
                response.setStatusCode(HttpStatus.UNAUTHORIZED);
                return false;
            }
            try {
                tenant.requireActorId();
            } catch (ManagedAgentException refused) {
                response.setStatusCode(HttpStatus.valueOf(refused.getStatus()));
                return false;
            }
            attributes.put(TENANT_ATTRIBUTE, tenant);
            return true;
        }

        @Override
        public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
                WebSocketHandler wsHandler, Exception exception) {
            // Cleanup is owned by ManagedAcpWebSocketHandler.
        }
    }
}
