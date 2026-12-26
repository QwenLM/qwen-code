package com.alibaba.qwen.code.cli.session;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicReference;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.cli.transport.Transport;

final class McpRuntime {
    private static final Set<String> VERSIONS = Set.of("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25");
    private final Set<String> discovered = new HashSet<>();
    private final Transport transport;
    private volatile IOException writeFailure;
    private final Map<String, SdkMcpServer> servers = new HashMap<>();
    private final Map<String, Call> pending = new HashMap<>();
    static final long DEFAULT_CALL_TIMEOUT_MILLIS = 25000L;
    private final long callTimeoutMillis;
    private final ScheduledThreadPoolExecutor deadlines = new ScheduledThreadPoolExecutor(1, task -> {
        Thread thread = new Thread(task, "sdk-mcp-deadline");
        thread.setDaemon(true);
        return thread;
    });
    private static final int MAX_PENDING = 64;
    // A blocked timeout reply must not stall the single deadline scheduler.
    private final ThreadPoolExecutor timeoutReplies = new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(MAX_PENDING), task -> {
                Thread thread = new Thread(task, "sdk-mcp-timeout-reply");
                thread.setDaemon(true);
                return thread;
            });
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(4, 4, 0, TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(MAX_PENDING), task -> {
                Thread thread = new Thread(task, "sdk-mcp-tool");
                thread.setDaemon(true);
                return thread;
            });

    McpRuntime(Transport transport, SdkMcpServer[] registrations) {
        this(transport, registrations, DEFAULT_CALL_TIMEOUT_MILLIS);
    }

    McpRuntime(Transport transport, SdkMcpServer[] registrations, long callTimeoutMillis) {
        this.callTimeoutMillis = callTimeoutMillis;
        deadlines.setRemoveOnCancelPolicy(true);
        this.transport = transport;
        for (SdkMcpServer server : registrations) {
            if (servers.putIfAbsent(server.name, server.snapshot()) != null) {
                throw new IllegalArgumentException("Duplicate server: " + server.name);
            }
        }
    }

    // The CLI can send its own MCP requests before replying to SDK initialize.
    String exchange(String request, boolean initialize) throws IOException {
        JSONObject frame = JSON.parseObject(request);
        if (initialize) {
            JSONObject config = new JSONObject();
            servers.keySet().forEach(name -> config.put(name, Map.of("type", "sdk", "name", name)));
            frame.getJSONObject("request").put("sdkMcpServers", config);
        }
        AtomicReference<String> result = new AtomicReference<>();
        transport.exchangeControl(frame.toJSONString(), line -> {
            JSONObject incoming = JSON.parseObject(line);
            if (dispatch(incoming)) {
                return result.get() != null && (!initialize || discovered.containsAll(servers.keySet()));
            }
            if (!"control_response".equals(incoming.getString("type"))) {
                return false;
            }
            JSONObject response = incoming.getJSONObject("response");
            if (!frame.getString("request_id").equals(response.getString("request_id"))) {
                return false;
            }
            result.set(line);
            if (!initialize || !"success".equals(response.getString("subtype")) || !supportsMcp(response)) {
                return true;
            }
            // The CLI can start discovery only after acknowledging SDK initialization.
            return discovered.containsAll(servers.keySet());
        }, initialize);
        checkWrite();
        if (result.get() == null) {
            throw new IOException("Missing CLI control response");
        }
        JSONObject response = JSON.parseObject(result.get()).getJSONObject("response");
        if (initialize && !"success".equals(response.getString("subtype"))) {
            throw new IOException("CLI rejected SDK initialization: " + response.getString("error"));
        }
        if (initialize && !supportsMcp(response)) {
            throw new IOException("CLI does not advertise can_handle_mcp_message");
        }
        if (initialize && !discovered.containsAll(servers.keySet())) {
            throw new IOException("CLI did not complete MCP tool discovery");
        }
        return result.get();
    }

    private static boolean supportsMcp(JSONObject response) {
        JSONObject payload = response.getJSONObject("response");
        JSONObject capabilities = payload == null ? null : payload.getJSONObject("capabilities");
        return capabilities != null && capabilities.getBooleanValue("can_handle_mcp_message");
    }

    boolean dispatch(JSONObject frame) {
        Runnable response = route(frame);
        if (response == null) {
            return false;
        }
        response.run();
        return true;
    }

    private static final Runnable CONSUMED = () -> {};

    // Select the response under the state lock, then write without holding it.
    private synchronized Runnable route(JSONObject frame) {
        String id = frame.getString("request_id");
        if ("control_cancel_request".equals(frame.getString("type"))) {
            Call call = pending.remove(id);
            if (call != null) {
                call.cancel();
            }
            return call == null ? null : CONSUMED;
        }
        if (!"control_request".equals(frame.getString("type"))) {
            return null;
        }
        JSONObject request = frame.getJSONObject("request");
        if (request == null || !"mcp_message".equals(request.getString("subtype"))) {
            return null;
        }
        if (workers.isShutdown() || id == null || pending.containsKey(id)) {
            return CONSUMED;
        }
        SdkMcpServer server = servers.get(request.getString("server_name"));
        if (!(request.get("message") instanceof JSONObject)) {
            return () -> invalid(id);
        }
        JSONObject message = request.getJSONObject("message");
        Object rpcId = message.get("id");
        String method = message.getString("method");
        if (!"2.0".equals(message.get("jsonrpc")) || !(message.get("method") instanceof String)
                || (message.containsKey("id") && !(rpcId instanceof String) && !(rpcId instanceof Integer)
                && !(rpcId instanceof Long))) {
            return () -> invalid(id);
        }
        if (message.containsKey("params") && !(message.get("params") instanceof JSONObject)) {
            if (rpcId != null) {
                return () -> error(id, rpcId, -32602, "Invalid parameters");
            } else {
                return () -> send(id, Map.of("mcp_response", Map.of()));
            }
        }
        JSONObject params = message.getJSONObject("params");
        if (rpcId == null) {
            if ("notifications/cancelled".equals(method) && params != null) {
                pending.values().removeIf(call -> {
                    if (call.server == server && call.rpcId.equals(params.get("requestId"))) {
                        call.cancel();
                        return true;
                    }
                    return false;
                });
            }
            // Acknowledge the outer control request only. JSON-RPC notifications have no reply.
            return () -> send(id, Map.of("mcp_response", Map.of()));
        } else if (server == null) {
            return () -> error(id, rpcId, -32602, "Unknown server");
        } else if ("initialize".equals(method)) {
            String version = params == null ? null : params.getString("protocolVersion");
            return () -> reply(id, rpcId, Map.of("protocolVersion", version != null && VERSIONS.contains(version) ? version : "2025-11-25",
                    "capabilities", Map.of("tools", Map.of()),
                    "serverInfo", Map.of("name", server.name, "version", "1.0.0")));
        } else if ("ping".equals(method)) {
            return () -> reply(id, rpcId, Map.of());
        } else if ("tools/list".equals(method)) {
            discovered.add(server.name);
            return () -> reply(id, rpcId, Map.of("tools", server.tools()));
        } else if ("tools/call".equals(method)) {
            if (params == null || !(params.get("name") instanceof String)
                    || (params.containsKey("arguments") && !(params.get("arguments") instanceof JSONObject))) {
                return () -> error(id, rpcId, -32602, "Invalid tool parameters");
            } else {
                if (pending.values().stream().anyMatch(c -> c.server == server && c.rpcId.equals(rpcId))) {
                    return () -> error(id, rpcId, -32600, "Duplicate request id");
                }
                if (pending.size() >= MAX_PENDING) {
                    return () -> error(id, rpcId, -32000, "Too many pending calls");
                }
                workers.purge();
                Call call = new Call(server, rpcId);
                pending.put(id, call);
                call.future = workers.submit(() -> {
                    Map<String, Object> result;
                    try {
                        result = server.invoke(params);
                    } catch (Error fatal) {
                        synchronized (McpRuntime.this) {
                            pending.remove(id, call);
                            call.deadline.cancel(false);
                        }
                        throw fatal;
                    }
                    synchronized (McpRuntime.this) {
                        if (!pending.remove(id, call)) {
                            return;
                        }
                        call.deadline.cancel(false);
                    }
                    reply(id, rpcId, result);
                });
                call.deadline = deadlines.schedule(() -> {
                    synchronized (McpRuntime.this) {
                        if (!pending.remove(id, call)) {
                            return;
                        }
                        call.future.cancel(true);
                    }
                    try {
                        timeoutReplies.execute(() -> reply(id, rpcId, Map.of("isError", true, "content",
                                java.util.List.of(Map.of("type", "text", "text", "Tool timed out")))));
                    } catch (java.util.concurrent.RejectedExecutionException e) {
                        if (!timeoutReplies.isShutdown()) {
                            failWrite(new IOException("MCP timeout reply queue full", e));
                        }
                    }
                }, callTimeoutMillis, TimeUnit.MILLISECONDS);
            }
        } else {
            return () -> error(id, rpcId, -32601, "Method not found");
        }
        return CONSUMED;
    }

    private void invalid(String id) {
        JSONObject rpc = new JSONObject();
        rpc.put("jsonrpc", "2.0");
        rpc.put("id", null);
        rpc.put("error", Map.of("code", -32600, "message", "Invalid Request"));
        send(id, Map.of("mcp_response", rpc));
    }

    private void reply(String id, Object rpcId, Object result) {
        send(id, Map.of("mcp_response", Map.of("jsonrpc", "2.0", "id", rpcId, "result", result)));
    }

    private void error(String id, Object rpcId, int code, String message) {
        send(id, Map.of("mcp_response", Map.of("jsonrpc", "2.0", "id", rpcId,
                "error", Map.of("code", code, "message", message))));
    }

    private void send(String id, Object payload) {
        try {
            transport.inputNoWaitResponse(JSON.toJSONString(Map.of("type", "control_response",
                    "response", Map.of("subtype", "success", "request_id", id, "response", payload)), JSONWriter.Feature.WriteMapNullValue));
        } catch (IOException e) {
            if (!workers.isShutdown()) {
                failWrite(e);
            }
        }
    }

    private void failWrite(IOException e) {
        writeFailure = e;
        close();
        try {
            transport.close();
        } catch (IOException cleanup) {
            e.addSuppressed(cleanup);
        }
        throw new UncheckedIOException(e);
    }

    void checkWrite() throws IOException {
        if (writeFailure != null) {
            throw writeFailure;
        }
    }

    synchronized boolean hasPending() {
        return !pending.isEmpty();
    }

    synchronized void cancelAll() {
        pending.values().forEach(Call::cancel);
        pending.clear();
        workers.purge();
    }

    boolean awaitTermination(long seconds) throws InterruptedException {
        return workers.awaitTermination(seconds, TimeUnit.SECONDS);
    }

    synchronized boolean isClosed() {
        return workers.isShutdown();
    }

    synchronized void close() {
        cancelAll();
        deadlines.shutdownNow();
        timeoutReplies.shutdownNow();
        workers.shutdownNow();
    }

    private static final class Call {
        final SdkMcpServer server;
        final Object rpcId;
        Future<?> future;
        Future<?> deadline;

        void cancel() {
            deadline.cancel(false);
            future.cancel(true);
        }

        Call(SdkMcpServer server, Object rpcId) {
            this.server = server;
            this.rpcId = rpcId;
        }
    }
}
