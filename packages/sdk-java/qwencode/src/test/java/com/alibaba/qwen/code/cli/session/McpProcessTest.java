package com.alibaba.qwen.code.cli.session;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.StringReader;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException;
import com.alibaba.qwen.code.cli.transport.process.ProcessTransport;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@org.junit.jupiter.api.Timeout(10)
class McpProcessTest {
    private final SdkMcpServer server = new SdkMcpServer("local").tool("echo", "Echo",
            JSON.parseObject("{'type':'object'}"), args -> "ok");

    @Test
    void liveResumeDoesNotRequireDiscovery() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            cli.lines.add("{'type':'system','subtype':'init','session_id':'live'}");
            cli.lines.add("{'type':'result','subtype':'success','is_error':false}");
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
            assertEquals("live", session.getSessionId());
            cli.noRediscovery = true;
            session.continueSession();
            session.resumeSession(null);
            assertEquals(1, cli.initializations);
            assertTrue(session.isAvailable());
        } finally {
            session.close();
        }
    }

    @Test
    void plainSessionClosesOnTimeoutOrInterruption() throws Exception {
        for (boolean interrupt : new boolean[] {false, true}) {
            Cli cli = new Cli();
            cli.noRediscovery = true;
            Session session = new Session(cli);
            cli.shortTimeout();
            try {
                if (interrupt) {
                    Thread.currentThread().interrupt();
                }
                assertThrows(SessionSendPromptException.class,
                        () -> session.sendPrompt("silent", new SessionEventSimpleConsumers()));
                assertTrue(cli.closed);
            } finally {
                Thread.interrupted();
                session.close();
            }
        }
    }

    @Test
    void eachLineGetsItsOwnIdleBudget() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            cli.shortTimeout();
            cli.lineDelay = 75;
            for (int i = 0; i < 6; i++) {
                cli.lines.add("{'type':'system','subtype':'init','session_id':'chatty'}");
            }
            cli.lines.add("{'type':'result','subtype':'success','is_error':false}");
            session.sendPrompt("chatty", new SessionEventSimpleConsumers());
            assertEquals("chatty", session.getSessionId());
        } finally {
            session.close();
        }
    }

    @Test
    void lateResultCannotCompleteRetry() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            cli.shortTimeout();
            assertThrows(SessionSendPromptException.class, () -> session.sendPrompt("first", new SessionEventSimpleConsumers()));
            cli.lines.add("{'type':'result','subtype':'success','uuid':'first','is_error':false}");
            cli.lines.add("{'type':'result','subtype':'success','uuid':'second','is_error':false}");
            assertThrows(com.alibaba.qwen.code.cli.session.exception.SessionControlException.class,
                    () -> session.sendPrompt("second", new SessionEventSimpleConsumers()));
        } finally {
            session.close();
        }
    }

    @Test
    void discoveryAfterInitializeDoesNotNeedPrompt() throws Exception {
        Cli cli = new Cli();
        cli.responseFirst = true;
        Session session = new Session(cli, server);
        try {
            assertTrue(cli.discovered, "CLI is still waiting for tools/list");
        } finally {
            session.close();
        }
    }

    @Test
    @org.junit.jupiter.api.Timeout(3)
    void idleDeadlineExpiresBeforeTurnDeadline() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            cli.shortTimeout();
            SessionSendPromptException error = assertThrows(SessionSendPromptException.class,
                    () -> session.sendPrompt("silent", new SessionEventSimpleConsumers()));
            assertTrue(cli.closed);
            assertTrue(error.getCause().getCause() instanceof TimeoutException);
        } finally {
            session.close();
        }
    }

    @Test
    void callerInterruptionPreservesFlagAndRejectsReuse() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            Thread.currentThread().interrupt();
            SessionSendPromptException error = assertThrows(SessionSendPromptException.class,
                    () -> session.sendPrompt("interrupted", new SessionEventSimpleConsumers()));
            assertTrue(Thread.currentThread().isInterrupted());
            assertTrue(error.getCause().getCause() instanceof InterruptedException);
            assertTrue(cli.closed);
        } finally {
            Thread.interrupted();
            session.close();
        }
    }

    @Test
    void concurrentReaderIsRejectedAndTurnBudgetBoundsChattyOutput() throws Exception {
        Cli cli = new Cli();
        cli.turnTimeoutMillis(400);
        cli.lines.add("first");
        cli.shortTimeout();
        try {
            IOException timeout = assertThrows(IOException.class, () -> cli.inputWaitForMultiLine("{}", line -> {
                try {
                    IOException error = assertThrows(IOException.class, () -> cli.inputWaitForOneLine("{}"));
                    assertTrue(error.getMessage().contains("already has a reader"));
                    Thread.sleep(40);
                    cli.lines.add("next");
                    return false;
                } catch (InterruptedException e) {
                    throw new AssertionError(e);
                }
            }));
            assertTrue(timeout.getCause() instanceof TimeoutException);
        } finally {
            cli.close();
        }
    }

    @Test
    void successfulToolCallIsAnsweredDuringPrompt() throws Exception {
        Cli cli = new Cli();
        SdkMcpServer slow = new SdkMcpServer("local").tool("echo", "Echo", JSON.parseObject("{'type':'object'}"), args -> {
            Thread.sleep(350);
            return "ok";
        });
        Session session = new Session(cli, slow);
        cli.shortTimeout();
        try {
            cli.lines.add("{'type':'control_request','request_id':'tool','request':{'subtype':'mcp_message',"
                    + "'server_name':'local','message':{'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'echo'}}}}");
            session.sendPrompt("call", new SessionEventSimpleConsumers());
            assertEquals("ok", cli.toolText);
        } finally {
            session.close();
        }
    }

    @Test
    void controlWaitsBeyondMessageTimeoutAndRoutesOtherRequests() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        try {
            cli.shortTimeout();
            cli.delay = 350;
            assertTrue(session.setModel("test").orElse(false));
            assertTrue(cli.discovered);
        } finally {
            session.close();
        }
    }

    @Test
    void actualEofClosesMcpSession() throws Exception {
        Cli cli = new Cli();
        Session session = new Session(cli, server);
        cli.lines.add("");
        SessionSendPromptException error = assertThrows(SessionSendPromptException.class,
                () -> session.sendPrompt("eof", new SessionEventSimpleConsumers()));
        assertTrue(error.getCause() instanceof java.io.EOFException);
        assertTrue(cli.closed);
    }

    @Test
    void turnEndInterruptAndCloseCancelActiveCalls() throws Exception {
        for (String action : new String[] {"result", "interrupt", "close"}) {
            Cli cli = new Cli();
            java.util.concurrent.CountDownLatch running = new java.util.concurrent.CountDownLatch(1);
            java.util.concurrent.CountDownLatch stopped = new java.util.concurrent.CountDownLatch(1);
            SdkMcpServer local = new SdkMcpServer("local").tool("echo", "Echo", JSON.parseObject("{'type':'object'}"), args -> {
                running.countDown();
                try {
                    new java.util.concurrent.CountDownLatch(1).await();
                } finally {
                    stopped.countDown();
                }
                return "late";
            });
            Session session = new Session(cli, local);
            try {
                cli.lines.add("{'type':'control_request','request_id':'tool','request':{'subtype':'mcp_message',"
                        + "'server_name':'local','message':{'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'echo'}}}}");
                java.util.concurrent.CompletableFuture<Void> turn = java.util.concurrent.CompletableFuture.runAsync(() -> {
                    try {
                        session.sendPrompt("test", new SessionEventSimpleConsumers());
                    } catch (Exception e) {
                        if (!"close".equals(action)) {
                            throw new AssertionError(e);
                        }
                    }
                });
                assertTrue(running.await(3, TimeUnit.SECONDS));
                if ("interrupt".equals(action)) {
                    session.interrupt();
                } else if ("close".equals(action)) {
                    cli.deferEof = true;
                    session.close();
                }
                if ("result".equals(action)) {
                    cli.lines.add("{'type':'result','subtype':'success','is_error':false}");
                }
                assertTrue(stopped.await(3, TimeUnit.SECONDS));
                if ("close".equals(action)) {
                    cli.lines.add("");
                }
                if ("interrupt".equals(action)) {
                    cli.lines.add("{'type':'result','subtype':'success','is_error':false}");
                }
                turn.get(5, TimeUnit.SECONDS);
                org.junit.jupiter.api.Assertions.assertNull(cli.toolText);
            } finally {
                session.close();
            }
        }
    }

    // Exercise the production read loop with deterministic CLI input and no shell dependency.
    private static final class Cli extends ProcessTransport {
        final BlockingQueue<String> lines = new LinkedBlockingQueue<>();
        volatile String toolText;
        int lineDelay;
        int delay;
        boolean deferEof;
        int initializations;
        boolean noRediscovery;
        boolean responseFirst;
        boolean discovered;
        boolean closed;

        Cli() throws IOException {
            super();
        }

        @Override
        public void start() {
            messageTimeout = new Timeout(2000L, TimeUnit.MILLISECONDS);
            turnTimeout = new Timeout(5L, TimeUnit.SECONDS);
            processOutput = new BufferedReader(new StringReader("")) {
                @Override
                public String readLine() throws IOException {
                    try {
                        String line = lines.take();
                        Thread.sleep(delay + lineDelay);
                        delay = 0;
                        return line.isEmpty() ? null : line;
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IOException(e);
                    }
                }
            };
        }

        void turnTimeoutMillis(long value) {
            turnTimeout = new Timeout(value, TimeUnit.MILLISECONDS);
        }

        void shortTimeout() {
            messageTimeout = new Timeout(200L, TimeUnit.MILLISECONDS);
        }

        @Override
        public boolean isAvailable() {
            return !closed;
        }

        @Override
        public void close() {
            closed = true;
            if (!deferEof) {
                lines.add("");
            }
        }

        @Override
        public void inputNoWaitResponse(String message) {
            JSONObject frame = JSON.parseObject(message);
            if ("control_request".equals(frame.getString("type"))) {
                if ("interrupt".equals(frame.getJSONObject("request").getString("subtype"))) {
                    return;
                }
                initializations++;
                String response = "{'type':'control_response','response':{'request_id':'" + frame.getString("request_id")
                        + "','subtype':'success','response':{'subtype':'initialize','capabilities':{'can_handle_mcp_message':true}}}}";
                if (noRediscovery) {
                    lines.add(response);
                    return;
                }
                discovered = false;
                if (responseFirst) {
                    lines.add(response);
                }
                for (String method : new String[] {"initialize", "notifications/initialized", "tools/list"}) {
                    JSONObject rpc = JSON.parseObject("{'jsonrpc':'2.0'}");
                    rpc.put("method", method);
                    if (!method.startsWith("notifications")) {
                        rpc.put("id", method);
                    }
                    lines.add(JSON.toJSONString(Map.of("type", "control_request", "request_id", method, "request",
                            Map.of("subtype", "mcp_message", "server_name", "local", "message", rpc))));
                }
                if (!responseFirst) {
                    lines.add(response);
                }
            } else if ("control_response".equals(frame.getString("type"))) {
                JSONObject response = frame.getJSONObject("response");
                assertEquals("success", response.getString("subtype"));
                if ("tool".equals(response.getString("request_id"))) {
                    toolText = response.getJSONObject("response").getJSONObject("mcp_response").getJSONObject("result")
                            .getJSONArray("content").getJSONObject(0).getString("text");
                    lines.add("{'type':'result','subtype':'success','is_error':false}");
                }
                if ("tools/list".equals(response.getString("request_id"))) {
                    discovered = message.contains("echo");
                }
            }
        }
    }
}
