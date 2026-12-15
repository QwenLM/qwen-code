package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Registration;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Status;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ClientFilesRelayService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Bridges Daemon-compatible client-hosted MCP WebSocket frames
 * ({@code mcp_register}, {@code mcp_unregister}, {@code mcp_message}) on a
 * single {@code /acp} WebSocket onto Managed Agent's session-scoped
 * {@link ClientFilesRelayService} ({@code server = "local-files"}).
 *
 * <p>{@code mcp_register} and {@code mcp_unregister} dispatch off the WebSocket
 * reader thread while {@code mcp_message} replies execute inline so discovery
 * round-trips ({@code initialize}, {@code tools/list}) never deadlock behind an
 * in-flight registration.
 */
final class ManagedAcpClientFilesBridge {
    static final int MAX_INFLIGHT_DISPATCH = 8;
    private static final Logger LOG = LoggerFactory.getLogger(ManagedAcpClientFilesBridge.class);
    private static final int MAX_SESSION_ID_LENGTH = 128;
    private static final int MAX_REQUEST_ID_LENGTH = 128;
    private static final int MAX_SERVER_NAME_LENGTH = 256;
    private static final long DISCOVERY_POLL_MILLIS = 25L;
    private static final long STEADY_POLL_MILLIS = 100L;
    private static final Pattern SERVER_NAME_PATTERN = Pattern.compile("[A-Za-z0-9_-]{1,256}");

    interface FrameSender {
        void send(JsonNode frame) throws IOException;
    }

    private final TenantContext tenant;
    private final ClientFilesRelayService clientFiles;
    private final boolean enabled;
    private final ExecutorService executor;
    private final ObjectMapper mapper;
    private final FrameSender sender;
    private final Object lock = new Object();
    private boolean disposed;
    private int inflightDispatches;
    private RegistrationSlot activeSlot;

    ManagedAcpClientFilesBridge(TenantContext tenant, ClientFilesRelayService clientFiles, boolean enabled,
            ExecutorService executor, ObjectMapper mapper, FrameSender sender) {
        this.tenant = tenant;
        this.clientFiles = clientFiles;
        this.enabled = enabled && clientFiles != null;
        this.executor = executor;
        this.mapper = mapper;
        this.sender = sender;
    }

    static boolean isClientMcpFrame(JsonNode frame) {
        if (frame == null || !frame.isObject() || frame.has("jsonrpc")) {
            return false;
        }
        String type = frame.path("type").asText("");
        return "mcp_register".equals(type) || "mcp_unregister".equals(type) || "mcp_message".equals(type);
    }

    static ObjectNode mcpError(String server, String code, String message) {
        ObjectNode node = ManagedAcpFrames.object().put("type", "mcp_error");
        if (server != null && !server.isEmpty()) {
            node.put("server", server);
        }
        node.put("code", code).put("message", message);
        return node;
    }

    void handleFrame(JsonNode frame) {
        String type = frame.path("type").asText("");
        if (!enabled) {
            if ("mcp_register".equals(type) || "mcp_unregister".equals(type)) {
                String server = frame.path("server").isTextual() ? frame.path("server").asText() : null;
                sendQuietly(mcpError(server, "not_wired",
                        "Client-MCP over /acp WebSocket is disabled on this server."));
            }
            return;
        }
        if ("mcp_message".equals(type)) {
            handleMessage(frame);
            return;
        }
        synchronized (lock) {
            if (disposed) {
                sendQuietly(mcpError(null, "closed", "ACP WebSocket connection is closed."));
                return;
            }
            if (inflightDispatches >= MAX_INFLIGHT_DISPATCH) {
                sendQuietly(mcpError(null, "too_many_inflight",
                        "Too many concurrent client-MCP operations."));
                return;
            }
            inflightDispatches++;
        }
        try {
            executor.submit(() -> {
                try {
                    if ("mcp_register".equals(type)) {
                        handleRegister(frame);
                    } else if ("mcp_unregister".equals(type)) {
                        handleUnregister(frame);
                    }
                } catch (RuntimeException failure) {
                    LOG.warn("ACP WebSocket client-MCP operation failed", failure);
                    sendQuietly(mcpError(null, "internal_error", "Client-MCP operation failed."));
                } finally {
                    synchronized (lock) {
                        inflightDispatches--;
                    }
                }
            });
        } catch (RuntimeException rejected) {
            synchronized (lock) {
                inflightDispatches--;
            }
            sendQuietly(mcpError(null, "internal_error", "Client-MCP executor unavailable."));
        }
    }

    void dispose() {
        RegistrationSlot slot;
        synchronized (lock) {
            if (disposed) {
                return;
            }
            disposed = true;
            slot = activeSlot;
            activeSlot = null;
        }
        if (slot != null) {
            slot.cancelPump();
            teardownRelay(slot);
        }
    }

    private void handleRegister(JsonNode frame) {
        JsonNode serverNode = frame.get("server");
        String server = serverNode != null && serverNode.isTextual() ? serverNode.asText() : null;
        if (!ClientFilesRelayService.SERVER_ID.equals(server)) {
            sendQuietly(mcpError(server, "invalid_server_name",
                    "Only the 'local-files' client MCP server is supported on Managed Agent /acp."));
            return;
        }
        JsonNode sessionNode = frame.get("sessionId");
        String sessionId = sessionNode != null && sessionNode.isTextual() ? sessionNode.asText().trim() : null;
        if (StringUtils.isBlank(sessionId) || sessionId.length() > MAX_SESSION_ID_LENGTH) {
            sendQuietly(mcpError(server, "invalid_session_id",
                    "'sessionId' must be a non-empty string for session-scoped 'local-files' registration."));
            return;
        }
        RegistrationSlot slot;
        synchronized (lock) {
            if (disposed) {
                sendQuietly(mcpError(server, "closed", "ACP WebSocket connection is closed."));
                return;
            }
            if (activeSlot != null) {
                sendQuietly(mcpError(server, "already_registered",
                        "Server 'local-files' is already registered on this connection."));
                return;
            }
            slot = new RegistrationSlot(sessionId, "acp-ws-" + UUID.randomUUID());
            activeSlot = slot;
        }
        try {
            Future<?> pump = executor.submit(() -> runPump(slot));
            slot.pumpFuture.set(pump);
            if (!slot.active.get()) {
                pump.cancel(true);
            }
        } catch (RuntimeException rejected) {
            clearSlotIfSame(slot);
            slot.cancelPump();
            sendQuietly(mcpError(server, "internal_error", "Client-MCP downlink could not start."));
            return;
        }
        try {
            Registration registration = clientFiles.register(
                    tenant.tenantId(), tenant.requireActorId(), sessionId, slot.relayConnectionId);
            slot.generation.compareAndSet(0L, registration.generation());
            slot.registered.set(true);
            boolean stillActive;
            synchronized (lock) {
                stillActive = !disposed && activeSlot == slot && slot.active.get();
            }
            if (!stillActive) {
                slot.cancelPump();
                teardownRelay(slot);
                boolean sendCancelled;
                synchronized (lock) {
                    sendCancelled = !disposed;
                }
                if (sendCancelled) {
                    sendQuietly(mcpError(server, "register_failed",
                            "Client-MCP registration ended before completion."));
                }
                return;
            }
            ObjectNode ack = ManagedAcpFrames.object()
                    .put("type", "mcp_registered")
                    .put("server", server)
                    .put("toolCount", registration.toolCount());
            sendQuietly(ack);
        } catch (ManagedAgentException refused) {
            clearSlotIfSame(slot);
            slot.cancelPump();
            boolean isDisposed;
            synchronized (lock) {
                isDisposed = disposed;
            }
            if (!isDisposed) {
                sendQuietly(mcpError(server, mapRegisterCode(refused), safeRegisterMessage(refused)));
            }
        } catch (RuntimeException failure) {
            clearSlotIfSame(slot);
            slot.cancelPump();
            LOG.warn("ACP WebSocket client-MCP registration failed for session {}", sessionId, failure);
            boolean isDisposed;
            synchronized (lock) {
                isDisposed = disposed;
            }
            if (!isDisposed) {
                sendQuietly(mcpError(server, "register_failed", "Client-MCP registration failed."));
            }
        }
    }

    private void handleUnregister(JsonNode frame) {
        JsonNode serverNode = frame.get("server");
        String server = serverNode != null && serverNode.isTextual() ? serverNode.asText() : null;
        if (server == null || server.length() > MAX_SERVER_NAME_LENGTH
                || !SERVER_NAME_PATTERN.matcher(server).matches()) {
            sendQuietly(mcpError(null, "invalid_server_name", "Server name is invalid."));
            return;
        }
        RegistrationSlot removed = null;
        boolean isDisposed;
        synchronized (lock) {
            isDisposed = disposed;
            if (!disposed && ClientFilesRelayService.SERVER_ID.equals(server)) {
                removed = activeSlot;
                activeSlot = null;
            }
        }
        if (removed != null) {
            removed.cancelPump();
            teardownRelay(removed);
        }
        if (!isDisposed) {
            sendQuietly(ManagedAcpFrames.object()
                    .put("type", "mcp_unregistered")
                    .put("server", server));
        }
    }

    private void handleMessage(JsonNode frame) {
        JsonNode idNode = frame.get("id");
        String id = idNode != null && idNode.isTextual() ? idNode.asText() : null;
        if (StringUtils.isBlank(id) || id.length() > MAX_REQUEST_ID_LENGTH) {
            sendQuietly(mcpError(ClientFilesRelayService.SERVER_ID, "invalid_id",
                    "'id' must be a non-empty string."));
            return;
        }
        JsonNode payload = frame.get("payload");
        if (payload == null || !payload.isObject()) {
            sendQuietly(mcpError(ClientFilesRelayService.SERVER_ID, "invalid_payload",
                    "'payload' must be a JSON-RPC message object."));
            return;
        }
        JsonNode serverNode = frame.get("server");
        if (serverNode != null && !serverNode.isNull()) {
            if (!serverNode.isTextual() || !ClientFilesRelayService.SERVER_ID.equals(serverNode.asText())) {
                return;
            }
        }
        RegistrationSlot slot = currentSlot();
        if (slot == null || !slot.active.get()) {
            return;
        }
        long generation = slot.generation.get();
        if (generation <= 0L) {
            generation = resolveGeneration(slot);
            if (generation <= 0L) {
                return;
            }
        }
        String payloadJson;
        try {
            payloadJson = mapper.writeValueAsString(payload);
        } catch (IOException serializationFailure) {
            sendQuietly(mcpError(ClientFilesRelayService.SERVER_ID, "invalid_payload",
                    "'payload' could not be serialized."));
            return;
        }
        try {
            clientFiles.respond(tenant.tenantId(), tenant.requireActorId(), slot.sessionId, generation,
                    slot.relayConnectionId, id, payloadJson, null);
        } catch (ManagedAgentException refused) {
            String code = refused.getCode();
            if ("client_files_request_not_found".equals(code)) {
                return;
            }
            if ("client_files_payload_too_large".equals(code) || "client_files_invalid".equals(code)) {
                try {
                    clientFiles.respond(tenant.tenantId(), tenant.requireActorId(), slot.sessionId, generation,
                            slot.relayConnectionId, id, null, code);
                } catch (RuntimeException ignored) {
                    // Best-effort waiter settlement before notifying client.
                }
                sendQuietly(mcpError(ClientFilesRelayService.SERVER_ID, code, refused.getMessage()));
                return;
            }
            LOG.debug("Ignoring ACP client-MCP reply error {}: {}", code, refused.getMessage());
        } catch (RuntimeException failure) {
            LOG.warn("ACP WebSocket client-MCP reply settlement failed", failure);
        }
    }

    private void runPump(RegistrationSlot slot) {
        String tenantId = tenant.tenantId();
        String actorId = tenant.requireActorId();
        Set<String> sent = new HashSet<>();
        try {
            while (slot.active.get() && !isDisposed() && slot.generation.get() <= 0L) {
                long resolved = resolveGeneration(slot);
                if (resolved > 0L) {
                    break;
                }
                Thread.sleep(DISCOVERY_POLL_MILLIS);
            }
            while (slot.active.get() && !isDisposed()) {
                long generation = slot.generation.get();
                if (generation <= 0L) {
                    return;
                }
                List<QueuedRequest> rows = clientFiles.requests(tenantId, actorId, slot.sessionId, generation);
                Set<String> live = new HashSet<>();
                for (QueuedRequest row : rows) {
                    live.add(row.requestId());
                    if (sent.add(row.requestId())) {
                        JsonNode payload;
                        try {
                            payload = mapper.readTree(row.payloadJson());
                        } catch (IOException malformed) {
                            LOG.warn("Skipping malformed client-MCP payload for request {}", row.requestId());
                            continue;
                        }
                        ObjectNode message = ManagedAcpFrames.object()
                                .put("type", "mcp_message")
                                .put("id", row.requestId())
                                .put("server", ClientFilesRelayService.SERVER_ID);
                        message.set("payload", payload);
                        sender.send(message);
                    }
                }
                sent.retainAll(live);
                Thread.sleep(slot.registered.get() ? STEADY_POLL_MILLIS : DISCOVERY_POLL_MILLIS);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (IOException disconnected) {
            slot.active.set(false);
            clearSlotIfSame(slot);
            long generation = slot.generation.get();
            if (generation > 0L) {
                try {
                    clientFiles.streamClosed(tenantId, actorId, slot.sessionId, generation);
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup on socket disconnect.
                }
            }
        } catch (ManagedAgentException ended) {
            slot.active.set(false);
            boolean wasCurrent = clearSlotIfSame(slot);
            if (wasCurrent && slot.registered.get() && !isDisposed()) {
                sendQuietly(mcpError(ClientFilesRelayService.SERVER_ID, "session_closed",
                        "The approved client-files binding ended."));
            }
        } catch (RuntimeException failure) {
            LOG.warn("ACP WebSocket client-MCP downlink failed for session {}", slot.sessionId, failure);
        }
    }

    private long resolveGeneration(RegistrationSlot slot) {
        try {
            Status status = clientFiles.status(tenant.tenantId(), tenant.requireActorId(),
                    slot.sessionId, slot.relayConnectionId);
            if (status != null && status.owned() && "active".equals(status.state()) && status.generation() > 0L) {
                slot.generation.compareAndSet(0L, status.generation());
                return slot.generation.get();
            }
            return 0L;
        } catch (ManagedAgentException refused) {
            if (refused.getStatus() == 403 || refused.getStatus() == 404 || refused.getStatus() == 503) {
                slot.active.set(false);
            }
            return 0L;
        }
    }

    private void teardownRelay(RegistrationSlot slot) {
        try {
            clientFiles.unregister(tenant.tenantId(), tenant.requireActorId(),
                    slot.sessionId, slot.relayConnectionId);
        } catch (RuntimeException ignored) {
            // Best-effort teardown; connectionId fencing prevents clobbering a newer binding.
        }
    }

    private RegistrationSlot currentSlot() {
        synchronized (lock) {
            return activeSlot;
        }
    }

    private boolean clearSlotIfSame(RegistrationSlot slot) {
        synchronized (lock) {
            if (activeSlot == slot) {
                activeSlot = null;
                return true;
            }
            return false;
        }
    }

    private boolean isDisposed() {
        synchronized (lock) {
            return disposed;
        }
    }

    private void sendQuietly(JsonNode frame) {
        try {
            sender.send(frame);
        } catch (IOException ignored) {
            LOG.debug("ACP WebSocket closed before client-MCP frame could be sent");
        }
    }

    private static String mapRegisterCode(ManagedAgentException error) {
        String code = error.getCode();
        if ("client_files_disabled".equals(code) || "client_files_relay_unconfigured".equals(code)) {
            return "not_wired";
        }
        if ("client_files_execution_forbidden".equals(code)) {
            return "credential_scope_violation";
        }
        return "register_failed";
    }

    private static String safeRegisterMessage(ManagedAgentException error) {
        if (error.getStatus() < 500 && StringUtils.isNotBlank(error.getMessage())) {
            return error.getMessage();
        }
        if (error.getStatus() == 503) {
            return "Client-MCP relay is unavailable.";
        }
        return "Client-MCP registration failed.";
    }

    private static final class RegistrationSlot {
        private final String sessionId;
        private final String relayConnectionId;
        private final AtomicBoolean active = new AtomicBoolean(true);
        private final AtomicLong generation = new AtomicLong(0L);
        private final AtomicBoolean registered = new AtomicBoolean(false);
        private final AtomicReference<Future<?>> pumpFuture = new AtomicReference<>();

        private RegistrationSlot(String sessionId, String relayConnectionId) {
            this.sessionId = sessionId;
            this.relayConnectionId = relayConnectionId;
        }

        private void cancelPump() {
            active.set(false);
            Future<?> running = pumpFuture.get();
            if (running != null) {
                running.cancel(true);
            }
        }
    }
}
