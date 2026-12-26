package com.alibaba.qwen.code.cli.session;

import java.io.IOException;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.cli.session.exception.SessionControlException;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@org.junit.jupiter.api.Timeout(10)
class McpRuntimeTest {
    private final Wire wire = new Wire();
    private final SdkMcpServer server = new SdkMcpServer("local");
    private final JSONObject schema = JSON.parseObject("{'type':'object'}");

    @Test
    void blockedReplyDoesNotFreezeRuntime() throws Exception {
        assertTrue(McpRuntime.DEFAULT_CALL_TIMEOUT_MILLIS <= 25000L);
        CountDownLatch writing = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        Wire blocked = new Wire() {
            @Override
            public void inputNoWaitResponse(String message) throws IOException {
                writing.countDown();
                try {
                    release.await();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        };
        server.tool("echo", "Echo", schema, args -> "ok");
        CountDownLatch stopped = new CountDownLatch(2);
        server.tool("wait", "Wait", schema, args -> {
            try {
                release.await();
            } finally {
                stopped.countDown();
            }
            return "late";
        });
        McpRuntime runtime = new McpRuntime(blocked, new SdkMcpServer[] {server}, 750L);
        try {
            runtime.dispatch(call("echo"));
            assertTrue(writing.await(3, TimeUnit.SECONDS));
            assertFalse(java.util.concurrent.CompletableFuture.supplyAsync(runtime::hasPending).get(2, TimeUnit.SECONDS));
            for (int i = 1; i <= 2; i++) {
                JSONObject frame = call("wait");
                frame.put("request_id", "wait-" + i);
                frame.getJSONObject("request").getJSONObject("message").put("id", i);
                assertTrue(runtime.dispatch(frame));
            }
            assertTrue(stopped.await(3, TimeUnit.SECONDS));
        } finally {
            release.countDown();
            runtime.close();
        }
    }

    @Test
    void restartAfterProcessLossStopsPreviousRuntime() throws Exception {
        CountDownLatch started = new CountDownLatch(1);
        CountDownLatch stopped = new CountDownLatch(1);
        server.tool("echo", "Echo", schema, args -> {
            started.countDown();
            try {
                new CountDownLatch(1).await();
            } finally {
                stopped.countDown();
            }
            return "late";
        });
        Wire lost = new Wire() {
            @Override
            public void inputWaitForMultiLine(String message, Function<String, Boolean> read) {
                if (handshakes == 0) {
                    JSONObject active = call("echo");
                    active.put("request_id", "old-call");
                    assertFalse(read.apply(active.toJSONString()));
                }
                super.inputWaitForMultiLine(message, read);
            }
        };
        Session session = new Session(lost, server);
        try {
            assertTrue(started.await(3, TimeUnit.SECONDS));
            lost.closed = true;
            session.start();
            assertTrue(stopped.await(2, TimeUnit.SECONDS));
            assertEquals(2, lost.handshakes);
        } finally {
            session.close();
        }
    }

    @Test
    void closedRuntimeIsReinitializedEvenWhenTransportStaysAvailable() throws Exception {
        Wire sticky = new Wire() {
            @Override
            public void close() {
                closedSignal.countDown();
            }

            @Override
            public void inputWaitForMultiLine(String message, Function<String, Boolean> read) {
                if ("user".equals(JSON.parseObject(message).getString("type"))) {
                    assertFalse(read.apply(call("echo").toJSONString()));
                    try {
                        assertEquals("hello", result().getJSONArray("content").getJSONObject(0).getString("text"));
                    } catch (InterruptedException e) {
                        throw new AssertionError(e);
                    }
                    assertTrue(read.apply("{'type':'result','subtype':'success','is_error':false}"));
                    return;
                }
                super.inputWaitForMultiLine(message, read);
            }
        };
        server.tool("echo", "Echo", schema, args -> args.getString("value"));
        Session session = new Session(sticky, server);
        try {
            assertEquals(1, sticky.handshakes);
            session.resumeSession("new");
            assertEquals(2, sticky.handshakes);
            session.close();
            session.start();
            assertEquals(3, sticky.handshakes);
            session.sendPrompt("ping", new com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers());
        } finally {
            session.close();
        }
    }

    @Test
    void switchingSessionClearsOldSystemMessage() throws Exception {
        Wire sessions = new Wire() {
            @Override
            public void inputWaitForMultiLine(String message, Function<String, Boolean> read) {
                if ("user".equals(JSON.parseObject(message).getString("type"))) {
                    read.apply("{'type':'system','subtype':'init','session_id':'old'}");
                    read.apply("{'type':'result','subtype':'success','is_error':false}");
                } else {
                    super.inputWaitForMultiLine(message, read);
                }
            }
        };
        server.tool("echo", "Echo", schema, args -> "ok");
        Session session = new Session(sessions, server);
        try {
            session.sendPrompt("identify", new com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers());
            assertEquals("old", session.getSessionId());
            session.resumeSession("new");
            org.junit.jupiter.api.Assertions.assertNull(session.getSessionId());
            assertEquals(2, sessions.handshakes);
        } finally {
            session.close();
        }
    }

    @Test
    void handshakeBeforeControlResponse() throws Exception {
        server.tool("echo", "Echo", schema, args -> args.getString("value"));
        Session session = new Session(wire, server);
        session.close();
        assertTrue(wire.closed);
    }

    @Test
    void waitsForBothServersOnlyOnceOnLiveTransport() throws Exception {
        server.tool("echo", "Echo", schema, args -> "ok");
        wire.multiple = true;
        Session session = new Session(wire, server, new SdkMcpServer("other"));
        try {
            session.start();
            assertEquals(1, wire.handshakes);
            session.resumeSession("different");
            assertEquals(2, wire.handshakes);
        } finally {
            session.close();
        }
    }

    @Test
    void successfulCallAndHandlerFailure() throws Exception {
        server.tool("echo", "Echo", schema, args -> args.getString("value"));
        server.tool("fail", "Fail", schema, args -> {
            throw new IllegalStateException("private detail");
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            runtime.dispatch(call("echo"));
            JSONObject result = wire.result();
            assertFalse(result.getBooleanValue("isError"));
            assertEquals("hello", result.getJSONArray("content").getJSONObject(0).getString("text"));
            runtime.dispatch(call("fail"));
            JSONObject error = wire.result();
            assertTrue(error.getBooleanValue("isError"));
            assertFalse(error.toString().contains("private detail"));
        } finally {
            runtime.close();
        }
    }

    @Test
    void cancellationStopsHandler() throws Exception {
        stopCall(false);
    }

    @Test
    void shutdownStopsHandler() throws Exception {
        stopCall(true);
    }

    private void stopCall(boolean close) throws Exception {
        CountDownLatch running = new CountDownLatch(1);
        CountDownLatch interrupted = new CountDownLatch(1);
        server.tool("wait", "Wait", schema, args -> {
            running.countDown();
            try {
                new CountDownLatch(1).await();
            } catch (InterruptedException e) {
                interrupted.countDown();
            }
            return "late";
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            runtime.dispatch(call("wait"));
            assertTrue(running.await(3, TimeUnit.SECONDS));
            if (close) {
                runtime.close();
            } else {
                assertTrue(runtime.dispatch(JSON.parseObject("{'type':'control_cancel_request','request_id':'outer'}")));
            }
            assertTrue(interrupted.await(3, TimeUnit.SECONDS));
            runtime.close();
            assertTrue(runtime.awaitTermination(5));
            assertTrue(wire.output.isEmpty());
        } finally {
            runtime.close();
        }
    }

    @Test
    void registrationAndUnknownToolErrors() throws Exception {
        assertThrows(IllegalArgumentException.class, () -> new SdkMcpServer(" "));
        assertThrows(IllegalArgumentException.class, () -> server.tool(" ", "description", schema, args -> ""));
        assertThrows(IllegalArgumentException.class, () -> server.tool("a", null, schema, args -> ""));
        assertThrows(IllegalArgumentException.class, () -> server.tool("a", "A", new JSONObject(), args -> ""));
        assertThrows(NullPointerException.class, () -> server.tool("a", "A", schema, null));
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            runtime.dispatch(call("unknown"));
            JSONObject result = wire.result();
            assertTrue(result.getBooleanValue("isError"));
            assertEquals("Unknown tool", result.getJSONArray("content").getJSONObject(0).getString("text"));
        } finally {
            runtime.close();
        }
        assertTrue(runtime.dispatch(call("unknown")));
        assertTrue(wire.output.isEmpty());
    }

    @Test
    void deadlineInterruptsToolAndReleasesRequest() throws Exception {
        CountDownLatch stopped = new CountDownLatch(1);
        server.tool("slow", "Slow", schema, args -> {
            try {
                new CountDownLatch(1).await();
            } finally {
                stopped.countDown();
            }
            return "late";
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server}, 500L);
        try {
            runtime.dispatch(call("slow"));
            assertTrue(wire.result().getBooleanValue("isError"));
            assertTrue(stopped.await(3, TimeUnit.SECONDS));
            assertFalse(runtime.hasPending());
        } finally {
            runtime.close();
        }
    }

    @Test
    void fatalHandlerReleasesSlot() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        server.tool("fatal", "Fatal", schema, args -> {
            entered.countDown();
            throw new StackOverflowError();
        });
        server.tool("echo", "Echo", schema, args -> "ok");
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            runtime.dispatch(call("fatal"));
            assertTrue(entered.await(3, TimeUnit.SECONDS));
            while (runtime.hasPending()) {
                Thread.sleep(10);
            }
            runtime.dispatch(call("echo"));
            assertFalse(wire.result().getBooleanValue("isError"));
        } finally {
            runtime.close();
        }
    }

    @Test
    void rejectsFailedInitialization() {
        wire.reject = true;
        SessionControlException failure = assertThrows(SessionControlException.class, () -> new Session(wire, server));
        assertEquals("CLI rejected SDK initialization: rejected", failure.getCause().getMessage());
        assertTrue(wire.closed);
    }

    @Test
    void rejectsDuplicateRegistrations() {
        server.tool("a", "A", schema, args -> "a");
        assertThrows(IllegalArgumentException.class, () -> server.tool("a", "A", schema, args -> "b"));
        assertThrows(IllegalArgumentException.class, () -> new McpRuntime(wire, new SdkMcpServer[] {server, server}));
    }

    @Test
    void missingCapabilityClosesTransport() {
        wire.unsupported = true;
        SessionControlException failure = assertThrows(SessionControlException.class, () -> new Session(wire, server));
        assertEquals("CLI does not advertise can_handle_mcp_message", failure.getCause().getMessage());
        assertTrue(wire.closed);
    }

    @Test
    void eofDuringHandshakeClosesTransport() {
        wire.eof = true;
        assertThrows(SessionControlException.class, () -> new Session(wire, server));
        assertTrue(wire.closed);
    }

    @Test
    void negotiatesVersionAndRejectsMalformedFramesWithoutLosingSession() throws Exception {
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            JSONObject bad = call("missing");
            bad.getJSONObject("request").put("message", "invalid");
            runtime.dispatch(bad);
            JSONObject rpc = wire.output.remove().getJSONObject("response").getJSONObject("mcp_response");
            assertTrue(rpc.containsKey("id"));
            assertEquals(-32600, rpc.getJSONObject("error").getIntValue("code"));
            runtime.dispatch(request("initialize", Map.of("protocolVersion", "unsupported")));
            JSONObject result = wire.result();
            assertEquals("2025-11-25", result.getString("protocolVersion"));
            assertEquals(Map.of("tools", Map.of()), result.getJSONObject("capabilities"));
            runtime.dispatch(request("resources/list", Map.of()));
            JSONObject error = wire.output.remove().getJSONObject("response").getJSONObject("mcp_response").getJSONObject("error");
            assertEquals(-32601, error.getIntValue("code"));
        } finally {
            runtime.close();
        }
    }

    @Test
    void cancellationIsScopedToServerAndDoesNotReplacePendingCall() throws Exception {
        CountDownLatch started = new CountDownLatch(2);
        CountDownLatch release = new CountDownLatch(1);
        CountDownLatch stopped = new CountDownLatch(1);
        server.tool("wait", "Wait", schema, args -> {
            started.countDown();
            try {
                release.await();
            } catch (InterruptedException e) {
                stopped.countDown();
            }
            return "cancelled";
        });
        SdkMcpServer other = new SdkMcpServer("other").tool("wait", "Wait", schema, args -> {
            started.countDown();
            release.await();
            return "ok";
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server, other});
        try {
            runtime.dispatch(call("wait"));
            JSONObject second = call("wait");
            second.put("request_id", "second");
            second.getJSONObject("request").put("server_name", "other");
            runtime.dispatch(second);
            assertTrue(started.await(5, TimeUnit.SECONDS));
            runtime.dispatch(call("wait"));
            JSONObject cancel = request("notifications/cancelled", Map.of("requestId", 0));
            cancel.put("request_id", "cancel");
            cancel.getJSONObject("request").getJSONObject("message").remove("id");
            runtime.dispatch(cancel);
            assertEquals("cancel", wire.output.remove().getString("request_id"));
            assertTrue(stopped.await(5, TimeUnit.SECONDS));
            release.countDown();
            JSONObject response = wire.output.poll(5, TimeUnit.SECONDS);
            assertNotNull(response);
            assertEquals("second", response.getString("request_id"));
            assertTrue(response.toJSONString().contains("ok"));
            assertTrue(wire.output.isEmpty());
        } finally {
            release.countDown();
            runtime.close();
        }
    }

    @Test
    void asynchronousWriteErrorTakesPrecedenceOverResultAndControlSuccess() throws Exception {
        server.tool("echo", "Echo", schema, args -> "ok");
        for (boolean prompt : new boolean[] {true, false}) {
            Wire failing = new Wire();
            Session session = new Session(failing, server);
            failing.failWrites = true;
            Exception failure;
            if (prompt) {
                failure = assertThrows(com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException.class,
                        () -> session.sendPrompt("call", new com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers()));
            } else {
                failure = assertThrows(SessionControlException.class, () -> session.setModel("model"));
            }
            assertEquals("write failed", failure.getCause().getMessage());
            assertTrue(failing.closed);
        }
    }

    @Test
    void asyncWriteFailureClosesTransportAndRemainsObservable() throws Exception {
        wire.failWrites = true;
        server.tool("echo", "Echo", schema, args -> "ok");
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            runtime.dispatch(call("echo"));
            assertTrue(wire.closedSignal.await(5, TimeUnit.SECONDS));
            assertTrue(runtime.awaitTermination(5));
            assertEquals("write failed", assertThrows(IOException.class, runtime::checkWrite).getMessage());
        } finally {
            runtime.close();
        }
    }

    @Test
    void validatesFramesAndPreservesVersionAndSnapshot() throws Exception {
        server.tool("echo", "Echo", schema, args -> "ok");
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            schema.put("changed", true);
            server.tool("later", "Later", JSON.parseObject("{'type':'object'}"), args -> "later");
            assertFalse(runtime.dispatch(JSON.parseObject("{'type':'control_request'}")));
            assertFalse(runtime.dispatch(JSON.parseObject("{'type':'control_request','request':{'subtype':'can_use_tool'}}")));
            assertTrue(runtime.dispatch(request("initialize", Map.of("protocolVersion", "2024-11-05"))));
            assertEquals("2024-11-05", wire.result().getString("protocolVersion"));
            assertTrue(runtime.dispatch(request("tools/list", Map.of())));
            assertEquals(java.util.List.of(Map.of("name", "echo", "description", "Echo", "inputSchema", Map.of("type", "object"))),
                    wire.result().getJSONArray("tools"));
            assertTrue(runtime.dispatch(request("ping", Map.of())));
            assertTrue(wire.result().isEmpty());
            for (String field : new String[] {"jsonrpc", "method", "id", "params"}) {
                JSONObject invalid = call("echo");
                invalid.getJSONObject("request").getJSONObject("message").put(field, false);
                assertError(runtime, invalid, "params".equals(field) ? -32602 : -32600);
            }
            JSONObject unknown = call("echo");
            unknown.getJSONObject("request").put("server_name", "unknown");
            assertError(runtime, unknown, -32602);
            JSONObject absent = call("echo");
            absent.getJSONObject("request").getJSONObject("message").remove("params");
            assertError(runtime, absent, -32602);
            assertError(runtime, request("tools/call", Map.of()), -32602);
            assertError(runtime, request("tools/call", Map.of("name", 1)), -32602);
            assertError(runtime, request("tools/call", Map.of("name", "echo", "arguments", 1)), -32602);
        } finally {
            runtime.close();
        }
    }

    private void assertError(McpRuntime runtime, JSONObject request, int code) {
        assertTrue(runtime.dispatch(request));
        JSONObject frame = wire.output.remove();
        assertEquals(request.get("request_id"), frame.get("request_id"));
        JSONObject rpc = frame.getJSONObject("response").getJSONObject("mcp_response");
        JSONObject message = request.getJSONObject("request").getJSONObject("message");
        boolean invalid = !"2.0".equals(message.get("jsonrpc")) || !(message.get("method") instanceof String)
                || message.get("id") instanceof Boolean;
        assertTrue(rpc.containsKey("id"));
        assertEquals(invalid ? null : message.get("id"), rpc.get("id"));
        assertEquals(code, rpc.getJSONObject("error").getIntValue("code"));
    }

    @Test
    void assertionErrorReleasesSlot() throws Exception {
        server.tool("broken", "Broken", schema, args -> {
            throw new AssertionError("private");
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            for (int i = 0; i < 2; i++) {
                assertTrue(runtime.dispatch(call("broken")));
                assertTrue(wire.result().getBooleanValue("isError"));
            }
        } finally {
            runtime.close();
        }
    }

    @Test
    void boundsCallsAndRejectsDuplicateRpcIds() throws Exception {
        CountDownLatch started = new CountDownLatch(4);
        java.util.concurrent.atomic.AtomicInteger count = new java.util.concurrent.atomic.AtomicInteger();
        server.tool("wait", "Wait", schema, args -> {
            count.incrementAndGet();
            started.countDown();
            new CountDownLatch(1).await();
            return "late";
        });
        McpRuntime runtime = new McpRuntime(wire, new SdkMcpServer[] {server});
        try {
            for (int i = 0; i < 64; i++) {
                JSONObject frame = call("wait");
                frame.put("request_id", "call-" + i);
                frame.getJSONObject("request").getJSONObject("message").put("id", i);
                assertTrue(runtime.dispatch(frame));
            }
            assertTrue(started.await(5, TimeUnit.SECONDS));
            assertError(runtime, call("wait"), -32600);
            JSONObject excess = call("wait");
            excess.getJSONObject("request").getJSONObject("message").put("id", 64);
            assertError(runtime, excess, -32000);
            assertEquals(4, count.get());
        } finally {
            runtime.close();
        }
    }

    private static JSONObject call(String name) {
        return request("tools/call", Map.of("name", name, "arguments", Map.of("value", "hello")));
    }

    private static JSONObject request(String method, Object params) {
        return JSON.parseObject(JSON.toJSONString(Map.of("type", "control_request", "request_id", "outer",
                "request", Map.of("subtype", "mcp_message", "server_name", "local", "message",
                Map.of("method", method, "id", 0, "jsonrpc", "2.0", "params", params)))));
    }

    private static class Wire implements Transport {
        final BlockingQueue<JSONObject> output = new LinkedBlockingQueue<>();
        boolean closed;
        boolean multiple;
        int handshakes;
        boolean reject;
        boolean unsupported;
        boolean eof;
        boolean failWrites;
        final CountDownLatch closedSignal = new CountDownLatch(1);

        JSONObject result() throws InterruptedException {
            JSONObject response = output.poll(3, TimeUnit.SECONDS);
            assertNotNull(response);
            assertEquals("outer", response.getString("request_id"));
            JSONObject rpc = response.getJSONObject("response").getJSONObject("mcp_response");
            assertEquals(0, rpc.get("id"));
            return rpc.getJSONObject("result");
        }

        @Override
        public void exchangeControl(String message, Function<String, Boolean> read, boolean initialize) {
            assertEquals(!failWrites, initialize);
            inputWaitForMultiLine(message, read);
        }

        @Override
        public void inputWaitForMultiLine(String message, Function<String, Boolean> read) {
            if (eof) {
                return;
            }
            JSONObject init = JSON.parseObject(message);
            if (failWrites) {
                assertFalse(read.apply(call("echo").toJSONString()));
                try {
                    assertTrue(closedSignal.await(3, TimeUnit.SECONDS));
                } catch (InterruptedException e) {
                    throw new AssertionError(e);
                }
                String id = init.getString("request_id");
                assertTrue(read.apply(id == null ? "{'type':'result','subtype':'success','is_error':false}"
                        : "{'type':'control_response','response':{'subtype':'success','request_id':'" + id + "'}}"));
                return;
            }
            JSONObject config = init.getJSONObject("request").getJSONObject("sdkMcpServers");
            assertEquals("sdk", config.getJSONObject("local").getString("type"));
            if (reject || unsupported) {
                String payload = reject ? "'subtype':'error','error':'rejected'" : "'subtype':'success','response':{'capabilities':{}}";
                assertTrue(read.apply("{'type':'control_response','response':{'request_id':'" + init.getString("request_id")
                        + "'," + payload + "}}"));
                return;
            }
            assertFalse(read.apply(request("initialize", Map.of("protocolVersion", "2025-11-25")).toString()));
            assertTrue(output.remove().toJSONString().contains("2025-11-25"));
            JSONObject notification = request("notifications/initialized", Map.of());
            notification.getJSONObject("request").getJSONObject("message").remove("id");
            assertFalse(read.apply(notification.toString()));
            assertTrue(output.remove().getJSONObject("response").getJSONObject("mcp_response").isEmpty());
            assertFalse(read.apply(request("tools/list", Map.of()).toString()));
            assertTrue(output.remove().toString().contains("echo"));
            String reply = "{'type':'control_response','response':{'request_id':'%s','subtype':'success',"
                    + "'response':{'subtype':'initialize','capabilities':{'can_handle_mcp_message':true}}}}";

            assertFalse(read.apply(String.format(reply, "unrelated")));
            boolean done = read.apply(String.format(reply, init.getString("request_id")));
            if (multiple) {
                assertEquals(Map.of("type", "sdk", "name", "other"), config.getJSONObject("other"));
                assertFalse(done);
                JSONObject list = request("tools/list", Map.of());
                list.getJSONObject("request").put("server_name", "other");
                done = read.apply(list.toJSONString());
                assertTrue(output.remove().getJSONObject("response").getJSONObject("mcp_response")
                        .getJSONObject("result").getJSONArray("tools").isEmpty());
            }
            assertTrue(done);
            handshakes++;
        }

        @Override
        public void inputNoWaitResponse(String message) throws IOException {
            if (failWrites) {
                throw new IOException("write failed");
            }
            JSONObject frame = JSON.parseObject(message);
            assertEquals("control_response", frame.getString("type"));
            JSONObject response = frame.getJSONObject("response");
            assertEquals("success", response.getString("subtype"));
            output.add(response);
        }

        @Override
        public String inputWaitForOneLine(String message) {
            throw new AssertionError("Single-line read during handshake");
        }

        @Override
        public TransportOptions getTransportOptions() {
            return new TransportOptions();
        }

        @Override
        public boolean isReading() {
            return false;
        }

        @Override
        public boolean isAvailable() {
            return !closed;
        }

        @Override
        public void start() {
            closed = false;
        }

        @Override
        public void close() {
            closed = true;
            closedSignal.countDown();
        }
    }
}
