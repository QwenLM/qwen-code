package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Tracks active Personal NAT Worker outbound WebSocket streams on this
 * replica, pushes queued relay requests immediately (plus bounded periodic SQL
 * draining for cross-replica enqueues and credential revocation checks), and
 * multiplexes live Web Terminal PTY channels over the same WSS connection.
 */
@Component
public class PersonalWorkerStreamRegistry {
    public static final int TERMINAL_LOST_CLOSE_CODE = 4003;
    public static final int CONNECTION_REPLACED_CLOSE_CODE = 4409;
    public static final int TOKEN_REVOKED_CLOSE_CODE = 4401;
    private static final int DRAIN_BATCH_SIZE = 8;
    private static final int MAX_DRAIN_ITEMS_PER_PASS = 64;
    private static final long CROSS_REPLICA_POLL_MILLIS = 200L;

    public interface TerminalChannelListener {
        void onOpened();

        void onText(String text);

        void onBinary(byte[] bytes);

        void onClosed(int code, String reason);
    }

    public static final class StreamConnection {
        private final AuthenticatedWorkerNode worker;
        private final String connectionId;
        private final WebSocketSession session;
        private final Object sendLock = new Object();
        private final AtomicBoolean draining = new AtomicBoolean(false);
        private final Set<String> inFlightRequestIds = ConcurrentHashMap.newKeySet();

        StreamConnection(
                AuthenticatedWorkerNode worker, String connectionId, WebSocketSession session) {
            this.worker = worker;
            this.connectionId = connectionId;
            this.session = session;
        }

        public AuthenticatedWorkerNode worker() {
            return worker;
        }

        public String connectionId() {
            return connectionId;
        }

        public WebSocketSession session() {
            return session;
        }

        public boolean isOpen() {
            return session != null && session.isOpen();
        }

        public boolean sendJson(ObjectMapper json, Map<String, Object> payload) {
            try {
                String text = json.writeValueAsString(payload);
                byte[] utf8 = text.getBytes(StandardCharsets.UTF_8);
                if (utf8.length > 8 * 1024 * 1024) {
                    return false;
                }
                synchronized (sendLock) {
                    if (!session.isOpen()) {
                        return false;
                    }
                    session.sendMessage(new TextMessage(text));
                }
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }

    private record TerminalChannel(
            String channelId,
            String nodeKey,
            String connectionId,
            TerminalChannelListener listener) {}

    private final PersonalWorkerRelayService relayService;
    private final PersonalWorkerNodeService nodeService;
    private final ObjectMapper json;
    private final ConcurrentHashMap<String, StreamConnection> active = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, TerminalChannel> channels = new ConcurrentHashMap<>();
    private final AutoCloseable enqueueSub;
    private final AutoCloseable revokeSub;
    private final ScheduledExecutorService crossReplicaPoller;

    public PersonalWorkerStreamRegistry(
            PersonalWorkerRelayService relayService,
            PersonalWorkerNodeService nodeService,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.relayService = Objects.requireNonNull(relayService, "relayService");
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.json = Objects.requireNonNull(json, "json");
        this.enqueueSub = relayService.addEnqueueListener(this::scheduleDrain);
        this.revokeSub = nodeService.addRevocationListener(this::evictRevoked);
        this.crossReplicaPoller =
                Executors.newSingleThreadScheduledExecutor(
                        runnable -> {
                            Thread thread = new Thread(runnable, "personal-worker-stream-drain");
                            thread.setDaemon(true);
                            return thread;
                        });
        this.crossReplicaPoller.scheduleWithFixedDelay(
                this::pollActiveStreams,
                CROSS_REPLICA_POLL_MILLIS,
                CROSS_REPLICA_POLL_MILLIS,
                TimeUnit.MILLISECONDS);
    }

    @PreDestroy
    public void shutdown() {
        crossReplicaPoller.shutdownNow();
        closeQuietly(enqueueSub);
        closeQuietly(revokeSub);
    }

    public StreamConnection register(
            AuthenticatedWorkerNode worker, String connectionId, WebSocketSession session) {
        String key = nodeKey(worker.tenantId(), worker.nodeId());
        StreamConnection conn = new StreamConnection(worker, connectionId, session);
        StreamConnection previous = active.put(key, conn);
        if (previous != null && previous.session() != session) {
            closeQuietly(
                    previous.session(),
                    new CloseStatus(CONNECTION_REPLACED_CLOSE_CODE, "worker_connection_replaced"));
            closeTerminalChannelsFor(
                    key, previous.connectionId(), TERMINAL_LOST_CLOSE_CODE, "superseded");
            failInFlightRequests(previous, "personal_worker_stream_replaced");
        }
        drainOnce(conn);
        return conn;
    }

    public void unregister(StreamConnection conn) {
        if (conn == null) {
            return;
        }
        String key = nodeKey(conn.worker().tenantId(), conn.worker().nodeId());
        if (active.remove(key, conn)) {
            closeTerminalChannelsFor(
                    key, conn.connectionId(), TERMINAL_LOST_CLOSE_CODE, "worker_stream_closed");
            failInFlightRequests(conn, "personal_worker_stream_disconnected");
        }
    }

    public void evictRevoked(String tenantId, String nodeId) {
        String key = nodeKey(tenantId, nodeId);
        StreamConnection removed = active.remove(key);
        if (removed != null) {
            closeQuietly(
                    removed.session(),
                    new CloseStatus(TOKEN_REVOKED_CLOSE_CODE, "worker_token_revoked"));
            closeTerminalChannelsFor(
                    key, removed.connectionId(), TERMINAL_LOST_CLOSE_CODE, "worker_revoked");
            failInFlightRequests(removed, "worker_token_revoked");
        }
    }

    public void markRequestCompleted(StreamConnection conn, String requestId) {
        if (conn != null && requestId != null) {
            conn.inFlightRequestIds.remove(requestId);
        }
    }

    public boolean hasActiveStream(String tenantId, String nodeId) {
        StreamConnection conn = active.get(nodeKey(tenantId, nodeId));
        return conn != null && conn.isOpen();
    }

    public void scheduleDrain(String tenantId, String nodeId) {
        StreamConnection conn = active.get(nodeKey(tenantId, nodeId));
        if (conn != null) {
            drainOnce(conn);
        }
    }

    public String openTerminalChannel(
            String tenantId,
            String nodeId,
            String runtimeInstanceId,
            String leaseToken,
            String leaseId,
            long leaseEpoch,
            String sessionId,
            String terminalId,
            TerminalChannelListener listener) {
        String key = nodeKey(tenantId, nodeId);
        StreamConnection conn = active.get(key);
        if (conn == null || !conn.isOpen()) {
            return null;
        }
        if (!isCredentialStillActive(conn)) {
            evictIfStillCurrent(key, conn);
            return null;
        }
        String channelId = "pwt_" + UUID.randomUUID().toString().replace("-", "");
        TerminalChannel channel =
                new TerminalChannel(channelId, key, conn.connectionId(), listener);
        channels.put(channelId, channel);
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("type", "terminal.open");
        frame.put("channelId", channelId);
        frame.put("runtimeInstanceId", runtimeInstanceId);
        frame.put("leaseToken", leaseToken);
        frame.put("leaseId", leaseId);
        frame.put("leaseEpoch", leaseEpoch);
        frame.put("sessionId", sessionId);
        frame.put("terminalId", terminalId);
        if (!conn.sendJson(json, frame)) {
            channels.remove(channelId, channel);
            return null;
        }
        return channelId;
    }

    public boolean sendTerminalText(String channelId, String text) {
        TerminalChannel channel = channels.get(channelId);
        if (channel == null) {
            return false;
        }
        StreamConnection conn = active.get(channel.nodeKey());
        if (conn == null || !conn.connectionId().equals(channel.connectionId())) {
            return false;
        }
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("type", "terminal.data");
        frame.put("channelId", channelId);
        frame.put("encoding", "utf8");
        frame.put("data", text == null ? "" : text);
        return conn.sendJson(json, frame);
    }

    public boolean sendTerminalBinary(String channelId, byte[] bytes) {
        TerminalChannel channel = channels.get(channelId);
        if (channel == null) {
            return false;
        }
        StreamConnection conn = active.get(channel.nodeKey());
        if (conn == null || !conn.connectionId().equals(channel.connectionId())) {
            return false;
        }
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("type", "terminal.data");
        frame.put("channelId", channelId);
        frame.put("encoding", "base64");
        frame.put("data", Base64.getEncoder().encodeToString(bytes == null ? new byte[0] : bytes));
        return conn.sendJson(json, frame);
    }

    public void closeTerminalChannel(String channelId, int code, String reason) {
        TerminalChannel channel = channels.remove(channelId);
        if (channel == null) {
            return;
        }
        StreamConnection conn = active.get(channel.nodeKey());
        if (conn != null && conn.connectionId().equals(channel.connectionId())) {
            Map<String, Object> frame = new LinkedHashMap<>();
            frame.put("type", "terminal.close");
            frame.put("channelId", channelId);
            frame.put("code", code);
            frame.put("reason", reason == null ? "" : reason);
            conn.sendJson(json, frame);
        }
    }

    public void handleTerminalOpened(StreamConnection conn, String channelId) {
        TerminalChannel channel = verifyChannelOwner(conn, channelId);
        if (channel != null) {
            channel.listener().onOpened();
        }
    }

    public void handleTerminalData(
            StreamConnection conn, String channelId, String encoding, String data) {
        TerminalChannel channel = verifyChannelOwner(conn, channelId);
        if (channel == null || data == null) {
            return;
        }
        if ("base64".equalsIgnoreCase(encoding)) {
            try {
                channel.listener().onBinary(Base64.getDecoder().decode(data));
            } catch (IllegalArgumentException invalidBase64) {
                if (channels.remove(channelId, channel)) {
                    Map<String, Object> closeFrame = new LinkedHashMap<>();
                    closeFrame.put("type", "terminal.close");
                    closeFrame.put("channelId", channelId);
                    closeFrame.put("code", TERMINAL_LOST_CLOSE_CODE);
                    closeFrame.put("reason", "invalid_base64");
                    conn.sendJson(json, closeFrame);
                    channel.listener().onClosed(TERMINAL_LOST_CLOSE_CODE, "invalid_base64");
                }
            }
        } else {
            channel.listener().onText(data);
        }
    }

    public void handleTerminalClosed(
            StreamConnection conn, String channelId, int code, String reason) {
        TerminalChannel channel = verifyChannelOwner(conn, channelId);
        if (channel != null && channels.remove(channelId, channel)) {
            channel.listener().onClosed(code, reason);
        }
    }

    private void pollActiveStreams() {
        if (active.isEmpty()) {
            return;
        }
        for (Map.Entry<String, StreamConnection> item : active.entrySet()) {
            String key = item.getKey();
            StreamConnection conn = item.getValue();
            if (!conn.isOpen()) {
                unregister(conn);
                continue;
            }
            try {
                if (!isCredentialStillActive(conn)) {
                    evictIfStillCurrent(key, conn);
                    continue;
                }
                drainOnce(conn);
            } catch (RuntimeException ignored) {
                // Next scheduled pass retries cleanly.
            }
        }
    }

    private boolean isCredentialStillActive(StreamConnection conn) {
        return nodeService.isActiveTokenGeneration(
                conn.worker().tenantId(), conn.worker().nodeId(), conn.worker().tokenGeneration());
    }

    private void evictIfStillCurrent(String key, StreamConnection conn) {
        if (active.remove(key, conn)) {
            closeQuietly(
                    conn.session(),
                    new CloseStatus(TOKEN_REVOKED_CLOSE_CODE, "worker_token_revoked"));
            closeTerminalChannelsFor(
                    key, conn.connectionId(), TERMINAL_LOST_CLOSE_CODE, "worker_revoked");
            failInFlightRequests(conn, "worker_token_revoked");
        }
    }

    private TerminalChannel verifyChannelOwner(StreamConnection conn, String channelId) {
        if (conn == null || channelId == null) {
            return null;
        }
        TerminalChannel channel = channels.get(channelId);
        if (channel == null) {
            return null;
        }
        String key = nodeKey(conn.worker().tenantId(), conn.worker().nodeId());
        if (!channel.nodeKey().equals(key) || !channel.connectionId().equals(conn.connectionId())) {
            return null;
        }
        return channel;
    }

    private void drainOnce(StreamConnection conn) {
        if (!conn.isOpen()) {
            return;
        }
        if (!conn.draining.compareAndSet(false, true)) {
            return;
        }
        try {
            int dispatched = 0;
            while (conn.isOpen() && dispatched < MAX_DRAIN_ITEMS_PER_PASS) {
                if (!isCredentialStillActive(conn)) {
                    evictIfStillCurrent(
                            nodeKey(conn.worker().tenantId(), conn.worker().nodeId()), conn);
                    return;
                }
                List<RelayRequest> claimed =
                        relayService.claimQueued(
                                conn.worker(), conn.connectionId(), DRAIN_BATCH_SIZE);
                if (claimed.isEmpty()) {
                    break;
                }
                for (int i = 0; i < claimed.size(); i++) {
                    RelayRequest req = claimed.get(i);
                    conn.inFlightRequestIds.add(req.requestId());
                    Map<String, Object> frame = new LinkedHashMap<>();
                    frame.put("type", "request");
                    frame.put("request", toWireRequest(req));
                    if (!conn.sendJson(json, frame)) {
                        for (int j = i; j < claimed.size(); j++) {
                            RelayRequest failed = claimed.get(j);
                            conn.inFlightRequestIds.remove(failed.requestId());
                            relayService.failClaimedOnDisconnect(
                                    failed.tenantId(),
                                    failed.nodeId(),
                                    failed.requestId(),
                                    conn.connectionId(),
                                    "personal_worker_stream_disconnected");
                        }
                        return;
                    }
                    dispatched++;
                }
            }
        } catch (RuntimeException ignored) {
            // Leave remaining queued requests for the next push or poll pass.
        } finally {
            conn.draining.set(false);
        }
    }

    private void failInFlightRequests(StreamConnection conn, String errorCode) {
        for (String requestId : List.copyOf(conn.inFlightRequestIds)) {
            conn.inFlightRequestIds.remove(requestId);
            try {
                relayService.failClaimedOnDisconnect(
                        conn.worker().tenantId(),
                        conn.worker().nodeId(),
                        requestId,
                        conn.connectionId(),
                        errorCode);
            } catch (RuntimeException ignored) {
                // Best-effort fast failure; TTL expiry remains the backstop.
            }
        }
    }

    private Map<String, Object> toWireRequest(RelayRequest req) {
        Map<String, Object> wire = new LinkedHashMap<>();
        wire.put("requestId", req.requestId());
        wire.put("kind", req.kind());
        wire.put("method", req.method());
        wire.put("path", req.path());
        wire.put("headers", req.headers() == null ? Map.of() : req.headers());
        wire.put("body", req.bodyPayload());
        wire.put("expiresAt", req.expiresAt());
        return wire;
    }

    private void closeTerminalChannelsFor(
            String nodeKey, String connectionId, int code, String reason) {
        for (TerminalChannel channel : List.copyOf(channels.values())) {
            if (channel.nodeKey().equals(nodeKey)
                    && channel.connectionId().equals(connectionId)
                    && channels.remove(channel.channelId(), channel)) {
                try {
                    channel.listener().onClosed(code, reason);
                } catch (RuntimeException ignored) {
                    // Best-effort close.
                }
            }
        }
    }

    private static void closeQuietly(WebSocketSession session, CloseStatus status) {
        try {
            if (session != null && session.isOpen()) {
                session.close(status);
            }
        } catch (Exception ignored) {
            // Ignore close errors.
        }
    }

    private static void closeQuietly(AutoCloseable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (Exception ignored) {
            // Ignore cleanup errors.
        }
    }

    private static String nodeKey(String tenantId, String nodeId) {
        return tenantId + "\0" + nodeId;
    }
}
