package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

final class ManagedAcpConnection {
    private static final int MAX_SESSIONS = 16;
    private static final int MAX_REQUESTS = 32;
    private final Map<String, Binding> sessions = new HashMap<>();
    private final Set<JsonNode> requests = new HashSet<>();
    final TenantContext tenant;
    final boolean notices;
    final long createdAt = System.nanoTime();
    private Stream connectionStream;
    private boolean closed;

    ManagedAcpConnection(TenantContext tenant, boolean notices) {
        this.tenant = tenant;
        this.notices = notices;
    }

    synchronized Stream open(String sessionId) {
        if (closed) {
            throw missingConnection();
        }
        if (sessionId == null) {
            if (connectionStream != null) {
                throw busyStream();
            }
            connectionStream = new Stream();
            return connectionStream;
        }
        Binding binding = binding(sessionId);
        if (binding.stream != null) {
            throw busyStream();
        }
        binding.stream = new Stream();
        return binding.stream;
    }

    synchronized Binding binding(String sessionId) {
        Binding binding = sessions.get(sessionId);
        if (binding == null || closed) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return binding;
    }

    synchronized Stream stream(String sessionId) {
        Stream stream = sessionId == null ? connectionStream : binding(sessionId).stream;
        if (closed || stream == null || !stream.open) {
            throw new ManagedAgentException(409, "acp_stream_required", "Open the ACP return stream first.");
        }
        return stream;
    }

    synchronized void bind(String sessionId) {
        if (closed) {
            throw missingConnection();
        }
        if (sessions.size() >= MAX_SESSIONS && !sessions.containsKey(sessionId)) {
            throw new ManagedAgentException(429, "acp_session_limit", "The ACP connection has too many Sessions.");
        }
        sessions.computeIfAbsent(sessionId, ignored -> new Binding());
    }

    synchronized void requireSpace() {
        if (closed) {
            throw missingConnection();
        }
        if (sessions.size() >= MAX_SESSIONS) {
            throw new ManagedAgentException(429, "acp_session_limit", "The ACP connection has too many Sessions.");
        }
    }

    synchronized void reserve(JsonNode id) {
        if (closed) {
            throw missingConnection();
        }
        if (requests.size() >= MAX_REQUESTS || !requests.add(id)) {
            throw new ManagedAgentException(409, "acp_request_pending", "The ACP request is already pending or at capacity.");
        }
    }

    synchronized void release(JsonNode id) {
        requests.remove(id);
    }

    synchronized boolean unclaimedBefore(long deadline) {
        return connectionStream == null && createdAt < deadline;
    }

    synchronized void detach(String sessionId, Stream stream) {
        Binding binding = sessions.get(sessionId);
        if (binding != null && binding.stream == stream) {
            sessions.remove(sessionId);
        }
        stream.close();
    }

    synchronized void close() {
        closed = true;
        if (connectionStream != null) {
            connectionStream.close();
        }
        for (Binding binding : sessions.values()) {
            if (binding.stream != null) {
                binding.stream.close();
            }
        }
        sessions.clear();
        requests.clear();
    }

    static ManagedAgentException missingConnection() {
        return new ManagedAgentException(404, "acp_connection_not_found", "The ACP connection was not found.");
    }

    private static ManagedAgentException busyStream() {
        return new ManagedAgentException(409, "acp_stream_open", "An ACP stream is already open.");
    }

    static final class Binding {
        volatile Stream stream;
        volatile Prompt prompt;

        synchronized boolean start(Prompt next) {
            if (prompt != null) {
                return false;
            }
            prompt = next;
            return true;
        }
    }

    static final class Prompt {
        final String key;
        final Set<String> tools = new HashSet<>();
        final Map<String, Approval> approvals = new ConcurrentHashMap<>();
        final AtomicBoolean cancelling = new AtomicBoolean();
        volatile String turnId;

        Prompt(String key) {
            this.key = key;
        }
    }

    record Approval(String actionId, JsonNode action, AtomicBoolean submitted) {
        Approval(String actionId, JsonNode action) {
            this(actionId, action, new AtomicBoolean());
        }
    }

    static final class Stream {
        private final SynchronousQueue<Outbound> frames = new SynchronousQueue<>();
        final AtomicBoolean loading = new AtomicBoolean();
        volatile boolean open = true;

        void send(JsonNode frame) {
            send(frame, null);
        }

        void send(JsonNode frame, Runnable beforeWrite) {
            try {
                if (open && frames.offer(new Outbound(frame, beforeWrite), 5, TimeUnit.SECONDS)) {
                    return;
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            close();
            throw new IllegalStateException("The ACP stream is closed.");
        }

        void write(OutputStream output, ObjectMapper mapper, Duration heartbeat,
                Consumer<JsonNode> authorizeFrame) throws IOException {
            byte[] keepalive = ": keepalive\n\n".getBytes(StandardCharsets.UTF_8);
            long tick = System.nanoTime();
            try {
                while (open) {
                    Outbound frame = frames.poll(1, TimeUnit.SECONDS);
                    if (!open) {
                        return;
                    }
                    if (frame != null) {
                        authorizeFrame.accept(frame.message());
                        if (frame.beforeWrite() != null) {
                            frame.beforeWrite().run();
                        }
                        output.write("data: ".getBytes(StandardCharsets.UTF_8));
                        output.write(mapper.writeValueAsBytes(frame.message()));
                        output.write('\n');
                        output.write('\n');
                        output.flush();
                    } else if (System.nanoTime() >= tick) {
                        authorizeFrame.accept(null);
                        output.write(keepalive);
                        output.flush();
                        tick = System.nanoTime() + heartbeat.toNanos();
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                close();
            }
        }

        void close() {
            open = false;
        }

        private record Outbound(JsonNode message, Runnable beforeWrite) {
        }
    }
}
