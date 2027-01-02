package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.Connection;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.ControlAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionAttachment;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpStore.SessionBinding;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.managedagent.session.ClientFilesRelayService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.scheduling.TaskScheduler;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.PingMessage;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;

/**
 * Multiplexed ACP v1 WebSocket transport on {@code /acp}. Coexists with the
 * HTTP POST + SSE surface, reuses the same SQL-backed connection/session state
 * and frame codecs, enforces {@code initialize} as the first message, and maps
 * socket closure to immediate SQL connection cleanup.
 */
@Component
public class ManagedAcpWebSocketHandler extends TextWebSocketHandler implements SubProtocolCapable {
    /** Non-secret subprotocol echoed on ticket-authenticated browser upgrades; never the bearer ticket. */
    public static final String WS_SUBPROTOCOL = "qwen-ws";
    private static final Logger LOG = LoggerFactory.getLogger(ManagedAcpWebSocketHandler.class);
    static final Duration INIT_TIMEOUT = Duration.ofSeconds(30);
    static final int MAX_PRE_INIT_SOCKETS = 128;
    static final int MAX_PRE_INIT_PER_TENANT = 32;
    private static final long PUMP_DRAIN_WAIT_MILLIS = 2_000L;

    private final ConcurrentHashMap<String, SocketState> sockets = new ConcurrentHashMap<>();
    private final ReentrantLock preInitLock = new ReentrantLock();
    private final Map<String, Integer> preInitByTenant = new HashMap<>();
    private int preInitTotal;
    private final ManagedAcpController controller;
    private final ManagedAcpStore store;
    private final ObjectProvider<ClientFilesRelayService> clientFilesProvider;
    private final ManagedAgentSettings settings;
    private final ExecutorService executor;
    private final TaskScheduler scheduler;
    private final ObjectMapper mapper;
    volatile Duration initTimeout = INIT_TIMEOUT;

    public ManagedAcpWebSocketHandler(ManagedAcpController controller, ManagedAcpStore store,
            ObjectProvider<ClientFilesRelayService> clientFilesProvider, ManagedAgentSettings settings,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentScheduler") TaskScheduler scheduler,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.controller = controller;
        this.store = store;
        this.clientFilesProvider = clientFilesProvider;
        this.settings = settings;
        this.executor = executor;
        this.scheduler = scheduler;
        this.mapper = mapper;
    }

    @Override
    public List<String> getSubProtocols() {
        return List.of(WS_SUBPROTOCOL);
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        Object attr = session.getAttributes().get(AcpHandshakeInterceptor.TENANT_ATTRIBUTE);
        Object slotAttr = session.getAttributes().get(AcpHandshakeInterceptor.PRE_INIT_SLOT_ATTRIBUTE);
        AtomicBoolean preInitSlot = slotAttr instanceof AtomicBoolean token ? token : null;
        if (!(attr instanceof TenantContext tenant)) {
            closeQuietly(session, CloseStatus.POLICY_VIOLATION);
            return;
        }
        // Scope the 10 MiB (+1 byte for 413 detection) text ceiling per ACP session without widening other endpoints.
        try {
            session.setTextMessageSizeLimit(ManagedAcpController.MAX_REQUEST_BYTES + 1);
        } catch (RuntimeException closed) {
            releasePreInitSlot(tenant.tenantId(), preInitSlot);
            closeQuietly(session, CloseStatus.SERVER_ERROR);
            return;
        }
        SocketState state = new SocketState(session, tenant, preInitSlot);
        sockets.put(session.getId(), state);
        ScheduledFuture<?> timer = scheduler.schedule(() -> {
            boolean timedOut;
            state.initLock.lock();
            try {
                timedOut = state.connection.get() == null && state.closed.compareAndSet(false, true);
            } finally {
                state.initLock.unlock();
            }
            if (timedOut) {
                closeQuietly(session, new CloseStatus(1008, "ACP initialize timeout."));
            }
        }, Instant.now().plus(initTimeout));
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
        if (payload.length() > ManagedAcpController.MAX_REQUEST_BYTES / 3
                && payload.getBytes(StandardCharsets.UTF_8).length > ManagedAcpController.MAX_REQUEST_BYTES) {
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
        if (ManagedAcpClientFilesBridge.isClientMcpFrame(frame)) {
            if (state.connection.get() == null) {
                sendErrorQuietly(state, ManagedAcpClientFilesBridge.mcpError(
                        null, "not_initialized", "Initialize the ACP connection before client-MCP frames."));
                return;
            }
            clientMcpBridge(state).handleFrame(frame);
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
            String targetSession = controller.dispatchMessage(state.tenant, existing, null, frame);
            if (targetSession != null && !targetSession.isBlank() && !state.sessionPumps.containsKey(targetSession)) {
                ensureSessionPump(state, targetSession);
            }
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
        if (!ManagedAcpController.validInitializeParams(id, params)) {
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
        } catch (RuntimeException failure) {
            if (connId != null) {
                store.closeConnectionByHash(ManagedAcpStore.hash(connId));
            }
            LOG.warn("ACP WebSocket initialize failed", failure);
            sendErrorQuietly(state, ManagedAcpController.errorFrame(
                    id, 500, "acp_request_failed", "The ACP request failed."));
            closeQuietly(session, CloseStatus.SERVER_ERROR);
            return;
        }
        boolean stillOpen;
        state.initLock.lock();
        try {
            stillOpen = !state.closed.get();
            if (stillOpen) {
                state.connectionId.set(connId);
                state.connectionHash.set(attachment.connection().hash());
                state.connection.set(attachment.connection());
            }
        } finally {
            state.initLock.unlock();
        }
        cancelInitTimeout(state);
        releasePreInitSlot(state);
        if (!stillOpen) {
            store.closeConnectionByHash(attachment.connection().hash());
            return;
        }
        try {
            sendFrame(state, ManagedAcpFrames.result(id, controller.initializeResult()));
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
                sendPing(state);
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
        AtomicBoolean leased = new AtomicBoolean(true);
        try {
            Future<?> future = executor.submit(() -> {
                if (!leased.compareAndSet(true, false)) {
                    return;
                }
                boolean cleanExit = false;
                try {
                    controller.serveControlStream(attachment, null, sink);
                    cleanExit = true;
                } catch (RuntimeException failure) {
                    LOG.warn("ACP WebSocket control stream failed", failure);
                } finally {
                    if (state.closed.compareAndSet(false, true)) {
                        closeQuietly(state.ws, cleanExit ? CloseStatus.NORMAL : CloseStatus.SERVER_ERROR);
                    }
                }
            });
            Runnable cancelControl = () -> {
                future.cancel(true);
                if (leased.compareAndSet(true, false)) {
                    store.releaseControlLease(attachment.connection().hash(), attachment.generation());
                }
            };
            state.controlPump.set(cancelControl);
            if (state.closed.get()) {
                cancelControl.run();
            }
        } catch (RuntimeException rejected) {
            if (leased.compareAndSet(true, false)) {
                store.releaseControlLease(attachment.connection().hash(), attachment.generation());
            }
            cleanup(state.ws);
            closeQuietly(state.ws, CloseStatus.SERVER_ERROR);
        }
    }

    private void ensureSessionPump(SocketState state, String sessionId) {
        state.pumpLock.lock();
        try {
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
            String connHash = state.connectionHash.get();
            if (connId == null || connHash == null) {
                return;
            }
            SessionAttachment attachment;
            Long resumeAfter;
            try {
                long lastSequence = controller.requireReadable(state.tenant, sessionId).lastSequence();
                List<SessionBinding> rows = store.findBinding(connHash, sessionId);
                resumeAfter = !rows.isEmpty() && rows.getFirst().streamGen() > 0L
                        && rows.getFirst().lastEmittedId() > 0L
                        ? rows.getFirst().lastEmittedId()
                        : null;
                attachment = store.openSessionStream(state.tenant, connId, sessionId, resumeAfter, lastSequence);
            } catch (ManagedAgentException refused) {
                if (!"acp_stream_open".equals(refused.getCode())) {
                    LOG.debug("Skipping ACP WebSocket session pump attach for {}: {}", sessionId, refused.getCode());
                }
                return;
            } catch (RuntimeException failure) {
                LOG.warn("Failed to attach ACP WebSocket session pump for {}", sessionId, failure);
                return;
            }
            if (state.closed.get() || !state.ws.isOpen()) {
                store.releaseSessionLease(attachment.connection().hash(), sessionId, attachment.generation());
                return;
            }
            AtomicBoolean leased = new AtomicBoolean(true);
            BooleanSupplier releaseIfUnstarted = () -> {
                if (leased.compareAndSet(true, false)) {
                    store.releaseSessionLease(attachment.connection().hash(), sessionId, attachment.generation());
                    return true;
                }
                return false;
            };
            SessionPump pump = new SessionPump(releaseIfUnstarted,
                    self -> state.sessionPumps.remove(sessionId, self));
            state.sessionPumps.put(sessionId, pump);
            ManagedAcpController.FrameSink sink = new ManagedAcpController.FrameSink() {
                @Override
                public void send(long id, JsonNode frame) throws IOException {
                    sendFrame(state, frame);
                }

                @Override
                public void sendSynthetic(JsonNode frame) throws IOException {
                    sendFrame(state, frame);
                }

                @Override
                public void keepalive() throws IOException {
                    sendPing(state);
                }
            };
            Long initialCursor = resumeAfter;
            try {
                Future<?> future = executor.submit(() -> {
                    if (!leased.compareAndSet(true, false)) {
                        state.sessionPumps.remove(sessionId, pump);
                        pump.done.countDown();
                        return;
                    }
                    try {
                        controller.serveSessionStream(attachment, initialCursor, sink);
                    } catch (RuntimeException failure) {
                        LOG.warn("ACP WebSocket session stream failed for {}", sessionId, failure);
                    } finally {
                        state.sessionPumps.remove(sessionId, pump);
                        pump.done.countDown();
                    }
                });
                pump.future.set(future);
                if (state.closed.get() || pump.cancelled.get()) {
                    pump.cancel();
                }
            } catch (RuntimeException rejected) {
                state.sessionPumps.remove(sessionId, pump);
                releaseIfUnstarted.getAsBoolean();
                pump.done.countDown();
                LOG.warn("Failed to submit ACP WebSocket session pump for {}", sessionId, rejected);
            }
        } finally {
            state.pumpLock.unlock();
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
        state.initLock.lock();
        try {
            state.closed.set(true);
        } finally {
            state.initLock.unlock();
        }
        cancelInitTimeout(state);
        releasePreInitSlot(state);
        Runnable control = state.controlPump.getAndSet(null);
        if (control != null) {
            control.run();
        }
        for (SessionPump pump : state.sessionPumps.values()) {
            pump.cancel();
        }
        state.sessionPumps.clear();
        ManagedAcpClientFilesBridge bridge = state.clientMcp.getAndSet(null);
        if (bridge != null) {
            bridge.dispose();
        }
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

    private static void sendPing(SocketState state) throws IOException {
        state.sendLock.lock();
        try {
            ensureOpen(state);
            state.ws.sendMessage(new PingMessage());
        } finally {
            state.sendLock.unlock();
        }
    }

    private AtomicBoolean tryAcquirePreInitSlot(String tenantId) {
        preInitLock.lock();
        try {
            int tenantCount = preInitByTenant.getOrDefault(tenantId, 0);
            if (preInitTotal >= MAX_PRE_INIT_SOCKETS || tenantCount >= MAX_PRE_INIT_PER_TENANT) {
                return null;
            }
            preInitTotal++;
            preInitByTenant.put(tenantId, tenantCount + 1);
            return new AtomicBoolean(true);
        } finally {
            preInitLock.unlock();
        }
    }

    private void releasePreInitSlot(SocketState state) {
        releasePreInitSlot(state.tenant.tenantId(), state.preInitSlot);
    }

    private void releasePreInitSlot(String tenantId, AtomicBoolean slot) {
        if (slot == null || !slot.compareAndSet(true, false)) {
            return;
        }
        preInitLock.lock();
        try {
            if (preInitTotal > 0) {
                preInitTotal--;
            }
            Integer count = preInitByTenant.get(tenantId);
            if (count != null) {
                if (count <= 1) {
                    preInitByTenant.remove(tenantId);
                } else {
                    preInitByTenant.put(tenantId, count - 1);
                }
            }
        } finally {
            preInitLock.unlock();
        }
    }

    private ManagedAcpClientFilesBridge clientMcpBridge(SocketState state) {
        ManagedAcpClientFilesBridge existing = state.clientMcp.get();
        if (existing != null) {
            return existing;
        }
        boolean enabled = settings.getClientFiles().isEnabled();
        ClientFilesRelayService service = enabled ? clientFilesProvider.getIfAvailable() : null;
        ManagedAcpClientFilesBridge created = new ManagedAcpClientFilesBridge(
                state.tenant, service, enabled, executor, mapper, frame -> sendFrame(state, frame));
        if (state.clientMcp.compareAndSet(null, created)) {
            if (state.closed.get()) {
                created.dispose();
            }
            return created;
        }
        created.dispose();
        return state.clientMcp.get();
    }

    private void sendFrame(SocketState state, JsonNode frame) throws IOException {
        String payload = mapper.writeValueAsString(frame);
        state.sendLock.lock();
        try {
            ensureOpen(state);
            state.ws.sendMessage(new TextMessage(payload));
        } finally {
            state.sendLock.unlock();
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
        private final AtomicBoolean preInitSlot;
        private final ReentrantLock initLock = new ReentrantLock();
        private final ReentrantLock pumpLock = new ReentrantLock();
        private final ReentrantLock sendLock = new ReentrantLock();
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private final AtomicReference<ScheduledFuture<?>> initTimeout = new AtomicReference<>();
        private final AtomicReference<String> connectionId = new AtomicReference<>();
        private final AtomicReference<String> connectionHash = new AtomicReference<>();
        private final AtomicReference<Connection> connection = new AtomicReference<>();
        private final AtomicReference<Runnable> controlPump = new AtomicReference<>();
        private final AtomicReference<ManagedAcpClientFilesBridge> clientMcp = new AtomicReference<>();
        private final ConcurrentHashMap<String, SessionPump> sessionPumps = new ConcurrentHashMap<>();

        private SocketState(WebSocketSession ws, TenantContext tenant, AtomicBoolean preInitSlot) {
            this.ws = ws;
            this.tenant = tenant;
            this.preInitSlot = preInitSlot;
        }
    }

    private static final class SessionPump {
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private final AtomicReference<Future<?>> future = new AtomicReference<>();
        private final CountDownLatch done = new CountDownLatch(1);
        private final BooleanSupplier releaseIfUnstarted;
        private final java.util.function.Consumer<SessionPump> removeSelf;

        private SessionPump(BooleanSupplier releaseIfUnstarted,
                java.util.function.Consumer<SessionPump> removeSelf) {
            this.releaseIfUnstarted = releaseIfUnstarted;
            this.removeSelf = removeSelf;
        }

        private void cancel() {
            cancelled.set(true);
            Future<?> running = future.get();
            if (running != null && running.cancel(true) && releaseIfUnstarted.getAsBoolean()) {
                removeSelf.accept(this);
                done.countDown();
            }
        }
    }

    /**
     * Authenticates {@code GET /acp} WebSocket upgrades using either the
     * {@link TenantContext} established by the public HTTP filters or a
     * single-use browser upgrade ticket offered via
     * {@code Sec-WebSocket-Protocol: qwen-bearer.<ticket>}. Rejects actorless
     * or invalid-ticket upgrades with {@code 401 Unauthorized}.
     */
    public static final class AcpHandshakeInterceptor implements HandshakeInterceptor {
        public static final String TENANT_ATTRIBUTE = AcpHandshakeInterceptor.class.getName() + ".tenant";
        static final String PRE_INIT_SLOT_ATTRIBUTE = AcpHandshakeInterceptor.class.getName() + ".preInitSlot";

        private final ManagedAcpWebSocketHandler handler;
        private final AcpTicketStore tickets;

        public AcpHandshakeInterceptor(ManagedAcpWebSocketHandler handler) {
            this(handler, null);
        }

        public AcpHandshakeInterceptor(ManagedAcpWebSocketHandler handler, AcpTicketStore tickets) {
            this.handler = handler;
            this.tickets = tickets;
        }

        @Override
        public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
                WebSocketHandler wsHandler, Map<String, Object> attributes) {
            if (!(request instanceof ServletServerHttpRequest servletRequest)) {
                response.setStatusCode(HttpStatus.BAD_REQUEST);
                return false;
            }
            HttpServletRequest http = servletRequest.getServletRequest();
            TenantContext tenant;
            if (PublicSurface.acpTicketUpgrade(http)) {
                if (tickets == null) {
                    response.setStatusCode(HttpStatus.UNAUTHORIZED);
                    return false;
                }
                String ticket = PublicSurface.singleBearerSubprotocolTicket(http);
                AcpTicketStore.Admission admission = tickets.consume(ticket);
                if (admission == null) {
                    response.setStatusCode(HttpStatus.UNAUTHORIZED);
                    return false;
                }
                tenant = new TenantContext(admission.tenantId(), admission.actorId());
            } else {
                Object attr = http.getAttribute(TenantContextFilter.ATTRIBUTE);
                if (!(attr instanceof TenantContext resolved)) {
                    response.setStatusCode(HttpStatus.UNAUTHORIZED);
                    return false;
                }
                tenant = resolved;
            }
            try {
                tenant.requireActorId();
            } catch (ManagedAgentException refused) {
                response.setStatusCode(HttpStatus.valueOf(refused.getStatus()));
                return false;
            }
            AtomicBoolean slot = handler.tryAcquirePreInitSlot(tenant.tenantId());
            if (slot == null) {
                response.setStatusCode(HttpStatus.SERVICE_UNAVAILABLE);
                response.getHeaders().set("Retry-After", "5");
                return false;
            }
            attributes.put(TENANT_ATTRIBUTE, tenant);
            attributes.put(PRE_INIT_SLOT_ATTRIBUTE, slot);
            http.setAttribute(TENANT_ATTRIBUTE, tenant);
            http.setAttribute(PRE_INIT_SLOT_ATTRIBUTE, slot);
            return true;
        }

        @Override
        public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
                WebSocketHandler wsHandler, Exception exception) {
            if (exception != null && request instanceof ServletServerHttpRequest servletRequest) {
                HttpServletRequest http = servletRequest.getServletRequest();
                Object tenantAttr = http.getAttribute(TENANT_ATTRIBUTE);
                if (!(tenantAttr instanceof TenantContext)) {
                    tenantAttr = http.getAttribute(TenantContextFilter.ATTRIBUTE);
                }
                Object slotAttr = http.getAttribute(PRE_INIT_SLOT_ATTRIBUTE);
                if (tenantAttr instanceof TenantContext tenant && slotAttr instanceof AtomicBoolean slot) {
                    handler.releasePreInitSlot(tenant.tenantId(), slot);
                }
            }
        }
    }
}
