package com.alibaba.qwen.code.cli.transport.process;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.TypeReference;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ProcessTransportTest {

    private static final Logger logger = LoggerFactory.getLogger(ProcessTransportTest.class);
    private static final String CUSTOM_ENV_NAME = "QWEN_SDK_TEST_ENV";
    private static final String CUSTOM_ENV_VALUE = "from-set-env";

    @TempDir
    Path tempDir;

    @Test
    @Tag("integration")
    void shouldStartAndCloseSuccessfully() throws IOException {
        TransportOptions transportOptions = new TransportOptions();
        Transport transport = new ProcessTransport(transportOptions);
        transport.close();
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void shouldPassCustomEnvToProcess() throws IOException {
        Path executable = createEnvPrinter();
        Map<String, String> environment = new HashMap<>(System.getenv());
        environment.put(CUSTOM_ENV_NAME, CUSTOM_ENV_VALUE);
        TransportOptions transportOptions = new TransportOptions()
                .setPathToQwenExecutable(executable.toString())
                .setEnv(environment);

        ProcessTransport transport = new ProcessTransport(transportOptions);
        try {
            assertEquals(CUSTOM_ENV_VALUE, transport.processOutput.readLine());
        } finally {
            transport.close();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(value = 10, unit = TimeUnit.SECONDS)
    void propagatesControlResponseWriteFailureWithoutConsumingResult() throws Exception {
        Path executable = tempDir.resolve("control-request.sh");
        String script = "#!/bin/sh\n"
                + "IFS= read -r initialize\n"
                + "printf '%s\\n' '{\"type\":\"control_response\",\"response\":{\"request_id\":\"init\","
                + "\"subtype\":\"success\",\"response\":{\"subtype\":\"initialize\",\"capabilities\":{}}}}'\n"
                + "IFS= read -r prompt\n"
                + "printf '%s\\n' '{\"type\":\"control_request\",\"request_id\":\"permission-request-1\","
                + "\"request\":{\"subtype\":\"can_use_tool\",\"tool_name\":\"run_shell_command\",\"input\":{}}}'\n"
                + "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}'\n"
                + "IFS= read -r response || :\n";
        Files.write(executable, script.getBytes(StandardCharsets.UTF_8));
        assertTrue(executable.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions()
                .setPathToQwenExecutable(executable.toString())
                .setTurnTimeout(new Timeout(5L, TimeUnit.SECONDS))
                .setMessageTimeout(new Timeout(3L, TimeUnit.SECONDS)));
        AtomicBoolean inputClosed = new AtomicBoolean();
        AtomicBoolean resultConsumed = new AtomicBoolean();
        try {
            Session session = new Session(transport);
            assertThrows(com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException.class, () -> session.sendPrompt("test", new SessionEventSimpleConsumers() {
                @Override
                public CLIControlResponse<? extends ControlResponsePayload> onControlRequest(
                        Session currentSession, CLIControlRequest<?> request) {
                    try {
                        transport.processInput.close();
                        inputClosed.set(true);
                    } catch (IOException e) {
                        throw new UncheckedIOException(e);
                    }
                    return null;
                }

                @Override
                public void onResultMessage(Session currentSession, SDKResultMessage resultMessage) {
                    resultConsumed.set(true);
                }
            }));
            assertTrue(inputClosed.get());
            assertFalse(resultConsumed.get());
            assertFalse(transport.isReading());
        } finally {
            transport.close();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void closeBreaksBlockedStdinPipe() throws Exception {
        Path script = tempDir.resolve("no-stdin.sh");
        Files.writeString(script, "#!/bin/sh\necho ready\nexec sleep 60\n");
        assertTrue(script.toFile().setExecutable(true));
        CountDownLatch writing = new CountDownLatch(1);
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        assertEquals("ready", transport.processOutput.readLine());
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newSingleThreadExecutor();
        try {
            java.util.concurrent.Future<?> writer = pool.submit(() -> {
                writing.countDown();
                assertThrows(IOException.class, () -> transport.inputNoWaitResponse("x".repeat(1024 * 1024)));
            });
            assertTrue(writing.await(2, TimeUnit.SECONDS));
            assertThrows(TimeoutException.class, () -> writer.get(300, TimeUnit.MILLISECONDS));
            long closeStart = System.nanoTime();
            transport.close();
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - closeStart) < 2000L);
            writer.get(3, TimeUnit.SECONDS);
            assertTrue(transport.process.waitFor(2, TimeUnit.SECONDS));
        } finally {
            transport.process.toHandle().destroyForcibly();
            pool.shutdownNow();
        }
    }

    @Test
    void blockedWriteDoesNotStopReadDeadline() throws Exception {
        CountDownLatch writing = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        java.io.PipedWriter pipe = new java.io.PipedWriter();
        ProcessTransport transport = new ProcessTransport() {
            @Override
            public void start() throws IOException {
                turnTimeout = new Timeout(5L, TimeUnit.SECONDS);
                messageTimeout = new Timeout(200L, TimeUnit.MILLISECONDS);
                processOutput = new java.io.BufferedReader(new java.io.PipedReader(pipe));
                processInput = new java.io.BufferedWriter(new java.io.StringWriter()) {
                    @Override
                    public void write(String value, int offset, int length) throws IOException {
                        if ("blocked".equals(value)) {
                            writing.countDown();
                            try {
                                release.await();
                            } catch (InterruptedException e) {
                                throw new IOException(e);
                            }
                        }
                    }
                };
            }
        };
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            pipe.write("ready\n");
            pipe.flush();
            java.util.concurrent.Future<IOException> read = pool.submit(() -> assertThrows(IOException.class,
                    () -> transport.inputWaitForMultiLine("start", line -> {
                        pool.submit(() -> {
                            transport.inputNoWaitResponse("blocked");
                            return null;
                        });
                        try {
                            assertTrue(writing.await(2, TimeUnit.SECONDS));
                        } catch (InterruptedException e) {
                            throw new AssertionError(e);
                        }
                        return false;
                    })));
            assertTrue(writing.await(3, TimeUnit.SECONDS));
            assertTrue(read.get(2, TimeUnit.SECONDS).getCause() instanceof TimeoutException);
        } finally {
            release.countDown();
            pipe.close();
            pool.shutdownNow();
            transport.close();
        }
    }

    @Test
    @org.junit.jupiter.api.Timeout(5)
    void startupUsesShorterTurnBudgetAndEofStaysTerminal() throws Exception {
        assertEquals(25, ProcessTransport.STARTUP_SECONDS);
        java.io.PipedWriter pipe = new java.io.PipedWriter();
        ProcessTransport transport = new ProcessTransport() {
            @Override
            public void start() throws IOException {
                turnTimeout = new Timeout(2L, TimeUnit.SECONDS);
                startupTimeout = new Timeout(200L, TimeUnit.MILLISECONDS);
                processOutput = new java.io.BufferedReader(new java.io.PipedReader(pipe));
                processInput = new java.io.BufferedWriter(new java.io.StringWriter());
            }
        };
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newSingleThreadExecutor();
        try {
            long started = System.nanoTime();
            IOException failure = assertThrows(IOException.class, () -> transport.exchangeControl("init", line -> true, true));
            assertTrue(failure.getCause() instanceof TimeoutException);
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 1500L);

            java.util.concurrent.atomic.AtomicReference<String> received = new java.util.concurrent.atomic.AtomicReference<>();
            pool.submit(() -> {
                try {
                    Thread.sleep(350);
                    pipe.write("ok\n");
                    pipe.flush();
                } catch (Exception ignored) {
                    // Best-effort delayed response for non-initialize control exchange.
                }
            });
            transport.exchangeControl("ctrl", line -> {
                received.set(line);
                return true;
            }, false);
            assertEquals("ok", received.get());

            pipe.close();
            for (int i = 0; i < 2; i++) {
                assertThrows(java.io.EOFException.class, () -> transport.inputWaitForOneLine("read"));
            }
        } finally {
            pool.shutdownNow();
            pipe.close();
            transport.close();
        }
    }

    @Test
    @org.junit.jupiter.api.Timeout(5)
    void closeReleasesReaderWhenQueueIsFullAfterExit() throws Exception {
        CountDownLatch full = new CountDownLatch(1);
        java.util.concurrent.atomic.AtomicReference<Thread> reader = new java.util.concurrent.atomic.AtomicReference<>();
        ProcessTransport transport = new ProcessTransport() {
            @Override
            public void start() {
                turnTimeout = new Timeout(2L, TimeUnit.SECONDS);
                processInput = new java.io.BufferedWriter(new java.io.StringWriter());
                processOutput = new java.io.BufferedReader(new java.io.StringReader("")) {
                    int count;

                    @Override
                    public String readLine() {
                        reader.set(Thread.currentThread());
                        if (++count == 66) {
                            full.countDown();
                        }
                        return count <= 70 ? "line" : null;
                    }
                };
            }
        };
        try {
            assertEquals("line", transport.inputWaitForOneLine("read"));
            assertTrue(full.await(2, TimeUnit.SECONDS));
        } finally {
            transport.close();
        }
        reader.get().join(1000);
        assertFalse(reader.get().isAlive());
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(5)
    void closeDoesNotDeadlockWhenLauncherExitsWithPipeHoldingDescendant() throws Exception {
        Path script = tempDir.resolve("launcher.sh");
        Files.writeString(script, "#!/bin/sh\nIFS= read -r _\nsleep 30 &\necho $!\nIFS= read -r _\necho ready\nexit 0\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions()
                .setPathToQwenExecutable(script.toString())
                .setTurnTimeout(new Timeout(3L, TimeUnit.SECONDS)));
        ProcessHandle child = null;
        try {
            String pid = transport.inputWaitForOneLine("spawn");
            child = ProcessHandle.of(Long.parseLong(pid)).orElseThrow();
            assertEquals("ready", transport.inputWaitForOneLine("exit"));
            assertTrue(transport.process.waitFor(2, TimeUnit.SECONDS));
            assertFalse(transport.process.isAlive());
            assertTrue(child.isAlive());
            transport.close();
            child.onExit().get(2, TimeUnit.SECONDS);
            assertFalse(child.isAlive());
        } finally {
            if (child != null) {
                child.destroyForcibly();
            }
            transport.close();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @org.junit.jupiter.api.Timeout(10)
    void closeReapsChildAfterLauncherExitsBetweenSnapshots() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(Files.isExecutable(Path.of("/usr/bin/setsid")));
        Path script = tempDir.resolve("fast-launcher.sh");
        Files.writeString(script, "#!/bin/sh\nwhile [ ! -f \"$0.go\" ]; do sleep 0.02; done\n"
                + "sleep 30 &\necho $! > \"$0.pid\"\nexit 0\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        ProcessHandle child = null;
        try {
            // No protocol traffic between the initial snapshot and launcher exit.
            Files.createFile(Path.of(script + ".go"));
            assertTrue(transport.process.waitFor(3, TimeUnit.SECONDS));
            child = ProcessHandle.of(Long.parseLong(Files.readString(Path.of(script + ".pid")).trim())).orElseThrow();
            assertTrue(child.isAlive());
            transport.close();
            child.onExit().get(2, TimeUnit.SECONDS);
            assertFalse(child.isAlive());
        } finally {
            if (child != null && child.isAlive()) {
                child.destroyForcibly();
            }
            transport.close();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @org.junit.jupiter.api.Timeout(15)
    void sessionCloseReapsLateGrandchild() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(Files.isExecutable(Path.of("/usr/bin/setsid")));
        Path script = tempDir.resolve("launcher.sh");
        Files.writeString(script, "#!/bin/sh\nIFS= read -r init\n"
                + "echo '{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"response\":{}}}'\n"
                + "IFS= read -r go\n"
                + "(while [ ! -f \"$0.spawn\" ]; do sleep 0.02; done\n"
                + "sleep 30 & echo $! > \"$0.pid\"; wait) </dev/null >/dev/null 2>&1 &\necho $! > \"$0.cli\"\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        Process control = new ProcessBuilder("sleep", "30").start();
        ProcessHandle cli = null;
        ProcessHandle child = null;
        try {
            Session session = new Session(transport);
            transport.inputNoWaitResponse("go");
            assertTrue(transport.process.waitFor(3, TimeUnit.SECONDS));
            cli = ProcessHandle.of(Long.parseLong(Files.readString(Path.of(script + ".cli")).trim())).orElseThrow();
            Thread.sleep(1500);
            Files.createFile(Path.of(script + ".spawn"));
            Path pid = Path.of(script + ".pid");
            for (int i = 0; i < 100 && (!Files.exists(pid) || Files.size(pid) == 0); i++) {
                Thread.sleep(20);
            }
            child = ProcessHandle.of(Long.parseLong(Files.readString(pid).trim())).orElseThrow();
            assertTrue(child.isAlive());
            session.close();
            assertTrue(control.isAlive());
            cli.onExit().get(2, TimeUnit.SECONDS);
            child.onExit().get(2, TimeUnit.SECONDS);
        } finally {
            control.destroyForcibly();
            if (child != null) {
                child.destroyForcibly();
            }
            if (cli != null) {
                cli.destroyForcibly();
            }
            transport.close();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void failedRestartPreservesLiveTransport() throws Exception {
        Path script = tempDir.resolve("echo-loop.sh");
        Files.writeString(script, "#!/bin/sh\nwhile IFS= read -r value; do echo \"$value\"; done\n");
        assertTrue(script.toFile().setExecutable(true));
        TransportOptions options = new TransportOptions()
                .setPathToQwenExecutable(script.toString())
                .setTurnTimeout(new Timeout(2L, TimeUnit.SECONDS));
        ProcessTransport transport = new ProcessTransport(options);
        try {
            assertEquals("first", transport.inputWaitForOneLine("first"));
            options.setPathToQwenExecutable(tempDir.resolve("missing-executable").toString());
            assertThrows(IOException.class, transport::start);
            assertTrue(transport.isAvailable());
            assertEquals("second", transport.inputWaitForOneLine("second"));
        } finally {
            transport.close();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void restartReadsFromNewProcess() throws Exception {
        Path script = tempDir.resolve("restart.sh");
        Files.writeString(script, "#!/bin/sh\nread value\necho \"$value\"\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        try {
            assertEquals("first", transport.inputWaitForOneLine("first"));
            transport.close();
            transport.start();
            assertEquals("second", transport.inputWaitForOneLine("second"));
        } finally {
            transport.close();
        }
    }

    @Test
    void writesWholeFramesUnderContention() throws Exception {
        java.io.StringWriter sink = new java.io.StringWriter();
        ProcessTransport transport = new ProcessTransport() {
            @Override
            public void start() {
                processInput = new java.io.BufferedWriter(sink) {
                    @Override
                    public void newLine() throws IOException {
                        Thread.yield();
                        super.newLine();
                    }
                };
            }
        };
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(4);
        try {
            for (int i = 0; i < 100; i++) {
                String value = "frame-" + i + "-" + "x".repeat(9000);
                pool.submit(() -> {
                    transport.inputNoWaitResponse(value);
                    return null;
                });
            }
            pool.shutdown();
            assertTrue(pool.awaitTermination(5, TimeUnit.SECONDS));
            assertEquals(100, sink.toString().lines().distinct().filter(line -> line.matches("frame-[0-9]+-x{9000}")).count());
        } finally {
            pool.shutdownNow();
            transport.close();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void honorsGracefulTermination() throws Exception {
        Path script = tempDir.resolve("graceful.sh");
        Files.writeString(script, "#!/bin/sh\ntrap 'exit 42' TERM\necho ready\nwhile true; do sleep 1; done\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        assertEquals("ready", transport.processOutput.readLine());
        transport.close();
        assertEquals(42, transport.process.exitValue());
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void terminatesUnresponsiveProcessAndChild() throws Exception {
        Path script = tempDir.resolve("ignore-eof.sh");
        Files.writeString(script, "#!/bin/sh\ntrap '' TERM\nsleep 300 &\necho $!\nwait\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        ProcessHandle child = ProcessHandle.of(Long.parseLong(transport.processOutput.readLine())).orElseThrow();
        try {
            transport.close();
            assertTrue(transport.process.waitFor(5, TimeUnit.SECONDS));
            child.onExit().get(5, TimeUnit.SECONDS);
        } finally {
            child.destroyForcibly();
            transport.process.destroyForcibly();
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(10)
    void drainsFullPipeOnClose() throws Exception {
        Path script = tempDir.resolve("full-pipe.sh");
        Files.writeString(script, "#!/bin/sh\ndd if=/dev/zero bs=65536 count=32 2>/dev/null || exit 9\nexit 7\n");
        assertTrue(script.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions().setPathToQwenExecutable(script.toString()));
        transport.close();
        assertEquals(7, transport.process.exitValue());
    }

    @Test
    @EnabledOnOs(OS.WINDOWS)
    void shouldStartAndCloseNativeWindowsProcess() throws IOException {
        TransportOptions transportOptions = new TransportOptions()
                .setPathToQwenExecutable("where.exe");
        Transport transport = new ProcessTransport(transportOptions);
        transport.close();
    }

    @Test
    @Tag("integration")
    void shouldInputWaitForOneLineSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        TransportOptions transportOptions = new TransportOptions();
        Transport transport = new ProcessTransport(transportOptions);

        String message = "{\"type\": \"control_request\", \"request_id\": \"1\", \"request\": {\"subtype\": \"initialize\"} }";
        System.out.println(transport.inputWaitForOneLine(message));
    }

    @Test
    @Tag("integration")
    void shouldInitializeSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        Transport transport = new ProcessTransport();

        String message = CLIControlRequest.create(new CLIControlInitializeRequest()).toString();
        String responseMsg = transport.inputWaitForOneLine(message);
        logger.info("responseMsg: {}", responseMsg);
        CLIControlResponse<CLIControlInitializeResponse> response = JSON.parseObject(responseMsg,
                new TypeReference<CLIControlResponse<CLIControlInitializeResponse>>() {});
        logger.info("response: {}", response);
    }

    @Test
    @Tag("integration")
    void shouldSdkMessageSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        Transport transport = new ProcessTransport();
        String message = CLIControlRequest.create(new CLIControlInitializeRequest()).toString();
        transport.inputWaitForOneLine(message);

        String sessionId = "session-" + UUID.randomUUID().toString();
        String userMessage = new SDKUserMessage().setSessionId(sessionId).setContent("hello world").toString();
        transport.inputWaitForMultiLine(userMessage, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        String userMessage2 = new SDKUserMessage().setSessionId(sessionId).setContent("Please respond in Chinese").toString();
        transport.inputWaitForMultiLine(userMessage2, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });


        String userMessage3 = new SDKUserMessage().setSessionId(sessionId).setContent("How many files are there in the current workspace").toString();
        transport.inputWaitForMultiLine(userMessage3, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        String userMessage4 = new SDKUserMessage().setSessionId("session-sec" + UUID.randomUUID()).setContent("How many XML files are there").toString();
        transport.inputWaitForMultiLine(userMessage4, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        transport.inputWaitForOneLine(CLIControlRequest.create(new CLIControlInitializeRequest()).toString());
        transport.inputWaitForMultiLine(new SDKUserMessage().setContent("您好").toString(),
                line -> "result".equals(JSON.parseObject(line).getString("type")));
    }

    private Path createEnvPrinter() throws IOException {
        boolean isWindows = System.getProperty("os.name").toLowerCase().contains("win");
        Path executable = tempDir.resolve(isWindows ? "print-env.cmd" : "print-env.sh");
        String script = isWindows
                ? "@echo off\r\necho %" + CUSTOM_ENV_NAME + "%\r\n"
                : "#!/bin/sh\nprintf '%s\\n' \"$" + CUSTOM_ENV_NAME + "\"\n";
        Files.write(executable, script.getBytes(StandardCharsets.UTF_8));
        executable.toFile().setExecutable(true);
        return executable;
    }

}
