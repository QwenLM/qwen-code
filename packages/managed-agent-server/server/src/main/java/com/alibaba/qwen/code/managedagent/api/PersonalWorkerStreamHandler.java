package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamRegistry.StreamConnection;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/**
 * Multiplexed WebSocket handler at {@code GET /v1/worker/v1/stream} for
 * low-latency Personal NAT Worker command delivery and Web Terminal PTY relay.
 */
@Component
public class PersonalWorkerStreamHandler extends AbstractWebSocketHandler
        implements SubProtocolCapable {
    public static final String STREAM_PATH = "/v1/worker/v1/stream";
    public static final String WS_SUBPROTOCOL = "qwen-ws";
    private static final String WORKER_ATTR = AuthenticatedWorkerNode.class.getName();
    private static final String CONNECTION_ATTR = StreamConnection.class.getName();
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayService relayService;
    private final PersonalWorkerStreamRegistry registry;
    private final ObjectMapper json;

    public PersonalWorkerStreamHandler(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayService relayService,
            PersonalWorkerStreamRegistry registry,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.relayService = Objects.requireNonNull(relayService, "relayService");
        this.registry = Objects.requireNonNull(registry, "registry");
        this.json = Objects.requireNonNull(json, "json");
    }

    @Override
    public List<String> getSubProtocols() {
        return List.of(WS_SUBPROTOCOL);
    }

    public HandshakeInterceptor handshakeInterceptor() {
        return new HandshakeInterceptor() {
            @Override
            public boolean beforeHandshake(
                    ServerHttpRequest request,
                    ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Map<String, Object> attributes) {
                if (!nodeService.enabled()) {
                    response.setStatusCode(HttpStatus.SERVICE_UNAVAILABLE);
                    return false;
                }
                AuthenticatedWorkerNode worker = null;
                if (request instanceof ServletServerHttpRequest servletRequest) {
                    HttpServletRequest http = servletRequest.getServletRequest();
                    Object existing = http.getAttribute(WorkerTokenAuthFilter.ATTRIBUTE);
                    if (existing instanceof AuthenticatedWorkerNode authenticated) {
                        worker = authenticated;
                    }
                }
                if (worker == null) {
                    String authHeader = request.getHeaders().getFirst(HttpHeaders.AUTHORIZATION);
                    if (authHeader != null && authHeader.regionMatches(true, 0, "Bearer ", 0, 7)) {
                        worker = nodeService.authenticateBearerToken(authHeader.substring(7).trim());
                    }
                }
                if (worker == null) {
                    response.setStatusCode(HttpStatus.UNAUTHORIZED);
                    return false;
                }
                attributes.put(WORKER_ATTR, worker);
                return true;
            }

            @Override
            public void afterHandshake(
                    ServerHttpRequest request,
                    ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Exception exception) {
                // No post-handshake state needed.
            }
        };
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message)
            throws Exception {
        AuthenticatedWorkerNode worker =
                (AuthenticatedWorkerNode) session.getAttributes().get(WORKER_ATTR);
        if (worker == null) {
            session.close(new CloseStatus(4401, "worker_token_invalid"));
            return;
        }
        Map<String, Object> frame;
        try {
            frame = json.readValue(message.getPayload(), MAP_TYPE);
        } catch (Exception malformed) {
            session.close(CloseStatus.BAD_DATA);
            return;
        }
        if (frame == null) {
            session.close(CloseStatus.BAD_DATA);
            return;
        }
        String type = str(frame.get("type"));
        if ("hello".equals(type) || "heartbeat".equals(type)) {
            handleHelloOrHeartbeat(session, worker, frame, "hello".equals(type));
            return;
        }
        StreamConnection conn = (StreamConnection) session.getAttributes().get(CONNECTION_ATTR);
        if (conn == null) {
            session.close(CloseStatus.POLICY_VIOLATION);
            return;
        }
        switch (type == null ? "" : type) {
            case "reply" -> {
                if (!nodeService.isActiveTokenGeneration(
                        worker.tenantId(), worker.nodeId(), worker.tokenGeneration())) {
                    registry.evictRevoked(worker.tenantId(), worker.nodeId());
                    session.close(
                            new CloseStatus(
                                    PersonalWorkerStreamRegistry.TOKEN_REVOKED_CLOSE_CODE,
                                    "worker_token_revoked"));
                    return;
                }
                handleReply(session, worker, conn, frame);
            }
            case "terminal.opened" -> {
                if (!nodeService.isActiveTokenGeneration(
                        worker.tenantId(), worker.nodeId(), worker.tokenGeneration())) {
                    registry.evictRevoked(worker.tenantId(), worker.nodeId());
                    session.close(
                            new CloseStatus(
                                    PersonalWorkerStreamRegistry.TOKEN_REVOKED_CLOSE_CODE,
                                    "worker_token_revoked"));
                    return;
                }
                registry.handleTerminalOpened(conn, str(frame.get("channelId")));
            }
            case "terminal.data" ->
                    registry.handleTerminalData(
                            conn,
                            str(frame.get("channelId")),
                            str(frame.get("encoding")),
                            str(frame.get("data")));
            case "terminal.closed" ->
                    registry.handleTerminalClosed(
                            conn,
                            str(frame.get("channelId")),
                            intOrDefault(frame.get("code"), 1000),
                            str(frame.get("reason")));
            default -> {
                // Ignore unknown non-critical frame types for forward compatibility.
            }
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        StreamConnection conn = (StreamConnection) session.getAttributes().remove(CONNECTION_ATTR);
        registry.unregister(conn);
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        StreamConnection conn = (StreamConnection) session.getAttributes().remove(CONNECTION_ATTR);
        registry.unregister(conn);
        try {
            if (session.isOpen()) {
                session.close(CloseStatus.SERVER_ERROR);
            }
        } catch (Exception ignored) {
            // Already closed.
        }
    }

    private void handleHelloOrHeartbeat(
            WebSocketSession session,
            AuthenticatedWorkerNode worker,
            Map<String, Object> frame,
            boolean isHello)
            throws Exception {
        StreamConnection existing = (StreamConnection) session.getAttributes().get(CONNECTION_ATTR);
        String connectionId = str(frame.get("connectionId"));
        if (connectionId == null || connectionId.isBlank()) {
            connectionId = existing != null ? existing.connectionId() : "pwws_" + UUID.randomUUID();
        }
        WorkerPollCommand cmd =
                new WorkerPollCommand(
                        connectionId,
                        str(frame.get("agentBootId")),
                        str(frame.get("hostBootId")),
                        intOrDefault(frame.get("protocolVersion"), 1),
                        str(frame.get("clientVersion")),
                        str(frame.get("platform")),
                        stringList(frame.get("capabilities")),
                        stringList(frame.get("allowedRoots")),
                        8,
                        0L);
        try {
            nodeService.recordHeartbeat(worker, cmd);
        } catch (ManagedAgentException refused) {
            if (existing != null) {
                registry.unregister(existing);
            }
            if (refused.getStatus() == 401) {
                registry.evictRevoked(worker.tenantId(), worker.nodeId());
            }
            int closeCode = refused.getStatus() == 426 ? 4426 : 4401;
            session.close(new CloseStatus(closeCode, refused.getCode()));
            return;
        }
        StreamConnection active = existing;
        if (active == null || !active.connectionId().equals(connectionId)) {
            active = registry.register(worker, connectionId, session);
            session.getAttributes().put(CONNECTION_ATTR, active);
        }
        if (isHello) {
            active.sendJson(
                    json,
                    Map.of(
                            "type", "welcome",
                            "nodeId", worker.nodeId(),
                            "connectionId", connectionId,
                            "serverTime", System.currentTimeMillis()));
        } else {
            registry.scheduleDrain(worker.tenantId(), worker.nodeId());
        }
    }

    private void handleReply(
            WebSocketSession session,
            AuthenticatedWorkerNode worker,
            StreamConnection conn,
            Map<String, Object> frame)
            throws Exception {
        String requestId = str(frame.get("requestId"));
        if (requestId == null || requestId.isBlank()) {
            return;
        }
        String connectionId = str(frame.get("connectionId"));
        if (connectionId == null || connectionId.isBlank()) {
            connectionId = conn.connectionId();
        }
        WorkerReplyCommand cmd =
                new WorkerReplyCommand(
                        connectionId,
                        intOrDefault(frame.get("status"), 200),
                        stringMap(frame.get("headers")),
                        str(frame.get("body")),
                        str(frame.get("errorCode")));
        try {
            relayService.reply(worker, requestId, cmd);
            registry.markRequestCompleted(conn, requestId);
        } catch (ManagedAgentException rejected) {
            if (rejected.getStatus() == 401) {
                registry.evictRevoked(worker.tenantId(), worker.nodeId());
                session.close(
                        new CloseStatus(
                                PersonalWorkerStreamRegistry.TOKEN_REVOKED_CLOSE_CODE,
                                rejected.getCode()));
                return;
            }
            conn.sendJson(
                    json,
                    Map.of(
                            "type", "error",
                            "requestId", requestId,
                            "code", rejected.getCode(),
                            "message", rejected.getMessage()));
        }
    }

    private static String str(Object value) {
        return value instanceof String s ? s : null;
    }

    private static int intOrDefault(Object value, int fallback) {
        return value instanceof Number n ? n.intValue() : fallback;
    }

    private static List<String> stringList(Object value) {
        if (!(value instanceof List<?> raw)) {
            return List.of();
        }
        return raw.stream().filter(String.class::isInstance).map(String.class::cast).toList();
    }

    private static Map<String, String> stringMap(Object value) {
        if (!(value instanceof Map<?, ?> raw)) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        raw.forEach(
                (k, v) -> {
                    if (k instanceof String ks && v instanceof String vs) {
                        result.put(ks, vs);
                    }
                });
        return result;
    }
}
