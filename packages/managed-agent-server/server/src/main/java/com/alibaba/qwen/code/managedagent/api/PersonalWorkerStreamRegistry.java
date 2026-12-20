package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.io.IOException;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Tracks active outbound WebSocket streams from Personal NAT Workers on this
 * replica, pushes queued relay requests immediately, and multiplexes live Web
 * Terminal PTY channels over the same outbound connection.
 */
@Component
public class PersonalWorkerStreamRegistry {
    public static final int TERMINAL_LOST_CLOSE_CODE = 4003;
    public static final int CONNECTION_REPLACED_CLOSE_CODE = 4409;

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

        public boolean sendJson(ObjectMapper json, Map<String, Object> payload) {
            synchronized (sendLock) {
                if (!session.isOpen()) {
                    return false;
                }
                try {
                    session.sendMessage(new TextMessage(json.writeValueAsString(payload)));
                    return true;
                } catch (IOException | IllegalStateException error) {
                    return false;
                }
            }
        }
    }

    private record TerminalChannel(
            String channelId,
            String nodeKey,
            String connectionId,
            TerminalChannelListener listener) {}

    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayService relayService;
    private final ObjectMapper json;
    private final ConcurrentHashMap<String, StreamConnection> connections =
            new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, TerminalChannel> terminalChannels =
            new ConcurrentHashMap<>();
    private final ExecutorService dispatchExecutor = Executors.newVirtualThreadPerTaskExecutor();
    private final AutoCloseable enqueueSubscription;
    private final AutoCloseable revocationSubscription;

    public PersonalWorkerStreamRegistry(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayService relayService,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.relayService = Objects.requireNonNull(relayService, "relayService");
        this.json = Objects.requireNonNull(json, "json");
        this.enqueueSubscription = this.relayService.addEnqueueListener(this::scheduleDrain);
        this.revocationSubscription = this.nodeService.addRevocationListener(this::evictRevoked);
    }

    public void evictRevoked(String tenantId, String nodeId) {
        String key = nodeKey(tenantId, nodeId);
        StreamConnection conn = connections.remove(key);
        if (conn == null) {
            return;
        }
        closeQuietly(conn.session(), new CloseStatus(4401, "worker_token_revoked"));
        closeTerminalChannelsFor(
                key, conn.connectionId(), TERMINAL_LOST_CLOSE_CODE, "worker_token_revoked");
    }

    public StreamConnection register(
            AuthenticatedWorkerNode worker, String connectionId, WebSocketSession session) {
        String key = nodeKey(worker.tenantId(), worker.nodeId());
        StreamConnection fresh = new StreamConnection(worker, connectionId, session);
        StreamConnection previous = connections.put(key, fresh);
        if (previous != null && previous.session() != session) {
            closeQuietly(
                    previous.session(),
                    new CloseStatus(CONNECTION_REPLACED_CLOSE_CODE, "worker_connection_replaced"));
            closeTerminalChannelsFor(key, previous.connectionId(), TERMINAL_LOST_CLOSE_CODE, "superseded");
        }
        scheduleDrain(worker.tenantId(), worker.nodeId());
        return fresh;
    }

    public void unregister(StreamConnection connection) {
        if (connection == null) {
            return;
        }
        String key = nodeKey(connection.worker().tenantId(), connection.worker().nodeId());
        connections.remove(key, connection);
        closeTerminalChannelsFor(
                key, connection.connectionId(), TERMINAL_LOST_CLOSE_CODE, "worker_disconnected");
    }

    public boolean hasActiveStream(String tenantId, String nodeId) {
        StreamConnection conn = connections.get(nodeKey(tenantId, nodeId));
        return conn != null && conn.session().isOpen();
    }

    public void scheduleDrain(String tenantId, String nodeId) {
        StreamConnection conn = connections.get(nodeKey(tenantId, nodeId));
        if (conn == null || !conn.session().isOpen()) {
            return;
        }
        dispatchExecutor.execute(() -> drainOnce(conn));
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
        StreamConnection conn = connections.get(key);
        if (conn == null || !conn.session().isOpen()) {
            return null;
        }
        String channelId = "pwt_" + UUID.randomUUID();
        TerminalChannel channel = new TerminalChannel(channelId, key, conn.connectionId(), listener);
        terminalChannels.put(channelId, channel);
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
            terminalChannels.remove(channelId, channel);
            return null;
        }
        return channelId;
    }

    public boolean sendTerminalText(String channelId, String text) {
        TerminalChannel channel = terminalChannels.get(channelId);
        if (channel == null) {
            return false;
        }
        StreamConnection conn = connections.get(channel.nodeKey());
        if (conn == null || !conn.connectionId().equals(channel.connectionId())) {
            return false;
        }
        return conn.sendJson(
                json,
                Map.of(
                        "type", "terminal.data",
                        "channelId", channelId,
                        "encoding", "utf8",
                        "data", text == null ? "" : text));
    }

    public boolean sendTerminalBinary(String channelId, byte[] bytes) {
        TerminalChannel channel = terminalChannels.get(channelId);
        if (channel == null) {
            return false;
        }
        StreamConnection conn = connections.get(channel.nodeKey());
        if (conn == null || !conn.connectionId().equals(channel.connectionId())) {
            return false;
        }
        String encoded = Base64.getEncoder().encodeToString(bytes == null ? new byte[0] : bytes);
        return conn.sendJson(
                json,
                Map.of(
                        "type", "terminal.data",
                        "channelId", channelId,
                        "encoding", "base64",
                        "data", encoded));
    }

    public void closeTerminalChannel(String channelId, int code, String reason) {
        TerminalChannel channel = terminalChannels.remove(channelId);
        if (channel == null) {
            return;
        }
        StreamConnection conn = connections.get(channel.nodeKey());
        if (conn != null && conn.connectionId().equals(channel.connectionId())) {
            Map<String, Object> frame = new LinkedHashMap<>();
            frame.put("type", "terminal.close");
            frame.put("channelId", channelId);
            frame.put("code", code);
            if (reason != null) {
                frame.put("reason", reason);
            }
            conn.sendJson(json, frame);
        }
    }

    void handleTerminalOpened(StreamConnection conn, String channelId) {
        TerminalChannel channel = terminalChannels.get(channelId);
        if (channel != null && matchesOwner(channel, conn)) {
            channel.listener().onOpened();
        }
    }

    void handleTerminalData(
            StreamConnection conn, String channelId, String encoding, String data) {
        TerminalChannel channel = terminalChannels.get(channelId);
        if (channel == null || !matchesOwner(channel, conn)) {
            return;
        }
        if ("base64".equals(encoding)) {
            byte[] decoded;
            try {
                decoded = Base64.getDecoder().decode(data == null ? "" : data);
            } catch (IllegalArgumentException malformed) {
                terminalChannels.remove(channelId, channel);
                channel.listener().onClosed(TERMINAL_LOST_CLOSE_CODE, "malformed_terminal_frame");
                return;
            }
            channel.listener().onBinary(decoded);
        } else {
            channel.listener().onText(data == null ? "" : data);
        }
    }

    void handleTerminalClosed(StreamConnection conn, String channelId, int code, String reason) {
        TerminalChannel channel = terminalChannels.get(channelId);
        if (channel != null && matchesOwner(channel, conn)) {
            terminalChannels.remove(channelId, channel);
            channel.listener().onClosed(code, reason);
        }
    }

    private void drainOnce(StreamConnection conn) {
        if (!conn.session().isOpen()) {
            return;
        }
        AuthenticatedWorkerNode worker = conn.worker();
        WorkerNode fresh = nodeService.findNodeForBroker(worker.tenantId(), worker.nodeId());
        if (fresh == null
                || !fresh.active()
                || fresh.tokenGeneration() != worker.tokenGeneration()) {
            closeQuietly(conn.session(), new CloseStatus(4401, "worker_token_revoked"));
            unregister(conn);
            return;
        }
        List<RelayRequest> claimed = relayService.claimQueued(worker, conn.connectionId(), 8);
        for (RelayRequest req : claimed) {
            Map<String, Object> wire = new LinkedHashMap<>();
            wire.put("requestId", req.requestId());
            wire.put("kind", req.kind());
            wire.put("method", req.method());
            wire.put("path", req.path());
            wire.put("headers", req.headers());
            if (req.bodyPayload() != null) {
                wire.put("body", req.bodyPayload());
            }
            if (req.bindingId() != null) {
                wire.put("bindingId", req.bindingId());
            }
            wire.put("runtimeGeneration", req.runtimeGeneration());
            wire.put("expiresAt", req.expiresAt());
            boolean sent = conn.sendJson(json, Map.of("type", "request", "request", wire));
            if (!sent) {
                break;
            }
        }
    }

    private void closeTerminalChannelsFor(
            String nodeKey, String connectionId, int code, String reason) {
        terminalChannels
                .values()
                .removeIf(
                        channel -> {
                            if (channel.nodeKey().equals(nodeKey)
                                    && channel.connectionId().equals(connectionId)) {
                                try {
                                    channel.listener().onClosed(code, reason);
                                } catch (RuntimeException ignored) {
                                    // Best-effort browser close.
                                }
                                return true;
                            }
                            return false;
                        });
    }

    private static boolean matchesOwner(TerminalChannel channel, StreamConnection conn) {
        return channel.nodeKey()
                        .equals(nodeKey(conn.worker().tenantId(), conn.worker().nodeId()))
                && channel.connectionId().equals(conn.connectionId());
    }

    private static void closeQuietly(WebSocketSession session, CloseStatus status) {
        try {
            if (session.isOpen()) {
                session.close(status);
            }
        } catch (Exception ignored) {
            // Already closed.
        }
    }

    private static String nodeKey(String tenantId, String nodeId) {
        return tenantId + "|" + nodeId;
    }

    @PreDestroy
    public void shutdown() {
        try {
            enqueueSubscription.close();
        } catch (Exception ignored) {
            // Best-effort unsubscribe.
        }
        try {
            revocationSubscription.close();
        } catch (Exception ignored) {
            // Best-effort unsubscribe.
        }
        dispatchExecutor.shutdownNow();
        connections.clear();
        terminalChannels.clear();
    }
}
