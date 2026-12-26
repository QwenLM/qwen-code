package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.FaultGateBroker;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** A Broker JVM subprocess driven through {@link FaultGateBroker}. */
public final class BrokerProcess implements AutoCloseable {
    private static final Duration START_TIMEOUT = Duration.ofSeconds(60);
    private static final Duration CALL_TIMEOUT = Duration.ofSeconds(120);

    public record Reply(boolean ok, Object value, int status, String code,
            boolean retryable, String message) {
        public JSONObject object() {
            requireOk();
            return (JSONObject) value;
        }

        public Reply requireOk() {
            if (!ok) {
                throw new AssertionError("Broker call failed: " + status + " "
                        + code + " " + message);
            }
            return this;
        }
    }

    private final String name;
    private final Process process;
    private final BufferedWriter input;
    private final BlockingQueue<String> output = new LinkedBlockingQueue<>();
    private final Path log;
    private long nextId;

    private BrokerProcess(String name, Process process, Path log) {
        this.name = name;
        this.process = process;
        this.log = log;
        this.input = new BufferedWriter(new OutputStreamWriter(
                process.getOutputStream(), StandardCharsets.UTF_8));
        Thread reader = new Thread(() -> {
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(process.getInputStream(),
                            StandardCharsets.UTF_8))) {
                String line;
                while ((line = lines.readLine()) != null) {
                    output.add(line);
                }
            } catch (IOException ignored) {
                // The Broker is gone; pending calls time out.
            }
        }, "broker-" + name + "-stdout");
        reader.setDaemon(true);
        reader.start();
    }

    public static BrokerProcess start(String name, Path config, Path log, Path home)
            throws IOException, InterruptedException {
        ProcessBuilder builder = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java")
                        .toString(),
                // One refused socket per repository call; H2 would retry the
                // connect itself and inflate the relay's refused count.
                "-Dh2.socketConnectRetry=0",
                "-cp", System.getProperty("java.class.path"),
                FaultGateBroker.class.getName(), config.toString())
                .redirectError(log.toFile());
        // The Runtime workers inherit this environment.
        builder.environment().put("HOME", home.toString());
        BrokerProcess broker = new BrokerProcess(name, builder.start(), log);
        String ready = broker.output.poll(START_TIMEOUT.toMillis(),
                TimeUnit.MILLISECONDS);
        if (ready == null || !JSON.parseObject(ready).getBooleanValue(
                "ready")) {
            broker.process.destroyForcibly();
            throw new AssertionError("Broker " + name + " did not start: "
                    + broker.logTail());
        }
        return broker;
    }

    public Reply warm(String harness) {
        return call("warm", Map.of("harness", harness));
    }

    public Reply acquire(String harness, String runtimeSession) {
        return call("acquire", Map.of("harness", harness,
                "runtimeSession", runtimeSession));
    }

    public Reply create(String harness, String runtimeSession, String key,
            FaultGateRig.ToolCall toolCall) {
        return call("create", Map.of("harness", harness,
                "runtimeSession", runtimeSession, "key", key,
                "reference", toolCall.reference(), "payloadJson", toolCall.payloadJson()));
    }

    /** Creates and dispatches in one step, never reserving first. */
    public Reply createImmediate(String harness, String runtimeSession, String key,
            FaultGateRig.ToolCall toolCall) {
        return call("createImmediate", Map.of("harness", harness,
                "runtimeSession", runtimeSession, "key", key,
                "reference", toolCall.immediateReference()));
    }

    public Reply get(String harness, String runtimeSession, String execution) {
        return executionCall("get", harness, runtimeSession, execution);
    }

    public Reply cancel(String harness, String runtimeSession, String execution) {
        return executionCall("cancel", harness, runtimeSession, execution);
    }

    public Reply reconcile(String harness, String runtimeSession,
            String execution) {
        return executionCall("reconcile", harness, runtimeSession,
                execution);
    }

    public Reply release(String harness, String runtimeSession) {
        return call("release", Map.of("harness", harness,
                "runtimeSession", runtimeSession));
    }

    public long pid() {
        return process.pid();
    }

    /** The worker processes this Broker started and that are still alive. */
    public List<ProcessHandle> workers() {
        return process.children().filter(ProcessTrees::running).toList();
    }

    /** The whole tree below this Broker, for cleanup after a kill. */
    public List<ProcessHandle> descendants() {
        return process.descendants().toList();
    }

    /** SIGKILLs the Broker JVM alone; its workers become orphans. */
    public void kill() throws InterruptedException {
        process.destroyForcibly();
        if (!process.waitFor(30, TimeUnit.SECONDS)) {
            throw new AssertionError("Broker " + name + " survived SIGKILL");
        }
    }

    public void pause() {
        ProcessTrees.signal(process.pid(), "STOP");
    }

    public void resume() {
        ProcessTrees.signal(process.pid(), "CONT");
    }

    public String logTail() {
        try {
            List<String> lines = Files.readAllLines(log);
            return String.join("\n", lines.subList(
                    Math.max(0, lines.size() - 40), lines.size()));
        } catch (IOException exception) {
            return "(no log: " + exception.getMessage() + ")";
        }
    }

    @Override
    public void close() throws InterruptedException {
        if (!process.isAlive()) {
            return;
        }
        try {
            // A frozen Broker cannot read its closed input.
            ProcessTrees.signal(process.pid(), "CONT");
        } catch (IllegalStateException exited) {
            // It exited meanwhile; the wait below returns at once.
        }
        try {
            input.close();
        } catch (IOException ignored) {
            // The Broker already went away.
        }
        if (!process.waitFor(15, TimeUnit.SECONDS)) {
            process.destroyForcibly();
            process.waitFor(15, TimeUnit.SECONDS);
        }
    }

    /** A call pending when a gate kills the Broker fails at once. */
    private String awaitReply(String op) throws InterruptedException {
        long deadline = System.nanoTime() + CALL_TIMEOUT.toNanos();
        while (System.nanoTime() < deadline) {
            String line = output.poll(100, TimeUnit.MILLISECONDS);
            if (line != null) {
                return line;
            }
            if (!process.isAlive()) {
                // Standard output may still hold a reply written just
                // before the exit.
                line = output.poll(1, TimeUnit.SECONDS);
                if (line != null) {
                    return line;
                }
                throw new AssertionError("Broker " + name + " exited during "
                        + op + ": " + logTail());
            }
        }
        throw new AssertionError("Broker " + name + " did not answer " + op
                + ": " + logTail());
    }

    private Reply executionCall(String op, String harness,
            String runtimeSession, String execution) {
        return call(op, Map.of("harness", harness,
                "runtimeSession", runtimeSession, "execution", execution));
    }

    private synchronized Reply call(String op, Map<String, Object> args) {
        long id = ++nextId;
        Map<String, Object> command = new LinkedHashMap<>(args);
        command.put("id", id);
        command.put("op", op);
        try {
            input.write(JSON.toJSONString(command));
            input.newLine();
            input.flush();
            String line = awaitReply(op);
            JSONObject reply = JSON.parseObject(line);
            if (reply.getLongValue("id") != id) {
                throw new AssertionError("Broker " + name
                        + " answered out of order: " + line);
            }
            return new Reply(reply.getBooleanValue("ok"), reply.get("value"),
                    reply.getIntValue("status"), reply.getString("code"),
                    reply.getBooleanValue("retryable"),
                    reply.getString("message"));
        } catch (IOException exception) {
            throw new AssertionError("Broker " + name + " is gone: "
                    + logTail(), exception);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new AssertionError(interrupted);
        }
    }
}
