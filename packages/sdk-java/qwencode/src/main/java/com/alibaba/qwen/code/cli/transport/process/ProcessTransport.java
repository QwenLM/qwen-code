package com.alibaba.qwen.code.cli.transport.process;

import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import java.io.Closeable;
import java.io.EOFException;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BooleanSupplier;
import java.util.concurrent.locks.ReentrantLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.ProcessBuilder.Redirect;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Implementation of the Transport interface that communicates with the Qwen CLI via a process.
 *
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class ProcessTransport implements Transport {
    private static final Logger log = LoggerFactory.getLogger(ProcessTransport.class);
    private final TransportOptions transportOptions;
    protected Timeout turnTimeout;
    protected Timeout messageTimeout;

    protected Process process;
    private CompletableFuture<Instant> launcherExit;
    private String sessionMarker;
    protected BufferedWriter processInput;
    protected BufferedReader processOutput;
    protected BufferedReader processError;
    protected final Consumer<String> errorHandler;

    static final long STARTUP_SECONDS = 25;
    Timeout startupTimeout = new Timeout(STARTUP_SECONDS, TimeUnit.SECONDS);
    private final ReentrantLock writeLock = new ReentrantLock();
    private final AtomicBoolean reading = new AtomicBoolean(false);
    private final Set<ProcessHandle> trackedDescendants = ConcurrentHashMap.newKeySet();

    /**
     * Constructs a new ProcessTransport with default options.
     *
     * @throws java.io.IOException if starting the process fails
     */
    public ProcessTransport() throws IOException {
        this(new TransportOptions());
    }

    /**
     * Constructs a new ProcessTransport with the specified options.
     *
     * @param transportOptions The transport options to use
     * @throws java.io.IOException if starting the process fails
     */
    public ProcessTransport(TransportOptions transportOptions) throws IOException {
        this(transportOptions, (line) -> log.error("process error: {}", line));
    }

    /**
     * Constructs a new ProcessTransport with the specified options and error handler.
     *
     * @param transportOptions The transport options to use
     * @param errorHandler The error handler to use
     * @throws java.io.IOException if starting the process fails
     */
    public ProcessTransport(TransportOptions transportOptions, Consumer<String> errorHandler) throws IOException {
        this.transportOptions = transportOptions;
        this.errorHandler = errorHandler;
        start();
    }

    /** {@inheritDoc} */
    @Override
    public TransportOptions getTransportOptions() {
        return transportOptions;
    }

    /** {@inheritDoc} */
    @Override
    public boolean isReading() {
        return reading.get();
    }

    /** {@inheritDoc} */
    @Override
    public void start() throws IOException {
        TransportOptionsAdapter transportOptionsAdapter = new TransportOptionsAdapter(transportOptions);
        Timeout nextTurnTimeout = transportOptionsAdapter.getHandledTransportOptions().getTurnTimeout();
        Timeout nextMessageTimeout = transportOptionsAdapter.getHandledTransportOptions().getMessageTimeout();

        String[] commandArgs = transportOptionsAdapter.buildCommandArgs();
        log.debug("trans to command args: {}", transportOptionsAdapter);

        ProcessBuilder processBuilder = new ProcessBuilder(commandArgs)
                .redirectOutput(Redirect.PIPE)
                .redirectInput(Redirect.PIPE)
                .redirectError(Redirect.PIPE)
                .redirectErrorStream(false)
                .directory(new File(transportOptionsAdapter.getCwd()));

        Map<String, String> env = transportOptionsAdapter.getHandledTransportOptions().getEnv();
        if (env != null) {
            Map<String, String> processEnv = processBuilder.environment();
            processEnv.clear();
            processEnv.putAll(env);
        }

        // A launcher can exit between snapshots, reparenting its children before descendants() sees them.
        boolean isolate = isolateLauncher(processBuilder);
        String marker = isolate ? java.util.UUID.randomUUID().toString() : null;
        if (isolate) {
            processBuilder.environment().put("QWEN_SDK_SESSION_MARKER", marker);
        }
        Process nextProcess = processBuilder.start();
        sessionMarker = marker;
        launcherExit = isolate ? nextProcess.onExit().thenApply(ignored -> Instant.now()) : null;
        Output previousStdout = clearStdout();
        this.turnTimeout = nextTurnTimeout;
        this.messageTimeout = nextMessageTimeout;
        process = nextProcess;
        trackedDescendants.clear();
        trackDescendants(nextProcess);
        processInput = new BufferedWriter(new OutputStreamWriter(nextProcess.getOutputStream(), StandardCharsets.UTF_8));
        processOutput = new BufferedReader(new InputStreamReader(nextProcess.getInputStream(), StandardCharsets.UTF_8));
        processError = new BufferedReader(new InputStreamReader(nextProcess.getErrorStream(), StandardCharsets.UTF_8));
        startErrorReading(nextProcess, processError);
        if (previousStdout != null) {
            previousStdout.drain();
        }
    }

    /** {@inheritDoc} */
    @Override
    public void close() throws IOException {
        // Signal EOF before terminating a launcher (e.g. qwen.cmd) that owns CLI children.
        Process current = process;
        BufferedReader output = processOutput;
        BufferedReader error = processError;
        boolean forced = false;
        try {
            // A blocked pipe writer holds the BufferedWriter lock. Stop the child first in that case.
            if (writeLock.tryLock()) {
                try {
                    if (processInput != null) {
                        processInput.close();
                    }
                } finally {
                    writeLock.unlock();
                }
            } else if (current != null) {
                forced = true;
                forceDestroyTree(current);
            }
        } finally {
            try {
                if (stdout != null || (current != null && current.isAlive())) {
                    output().drain();
                }
            } finally {
                try {
                    if (current != null && !forced) {
                        stopProcess(current);
                    }
                } finally {
                    if (current != null) {
                        stopOrphans(current);
                        // Close raw pipes without synchronizing on BufferedReader monitors held by blocked readers.
                        closeQuietly(current.getInputStream());
                        closeQuietly(current.getErrorStream());
                    } else if (stdout == null) {
                        closeQuietly(output);
                        closeQuietly(error);
                    }
                }
            }
        }
    }

    private static boolean isolateLauncher(ProcessBuilder builder) {
        Path setsid = Path.of("/usr/bin/setsid");
        if (!"Linux".equals(System.getProperty("os.name")) || !Files.isExecutable(setsid) || !Files.isDirectory(Path.of("/proc/self"))) {
            return false;
        }
        // Keep ProcessBuilder's synchronous failure for missing executables.
        String command = builder.command().get(0);
        String[] dirs = command.contains("/") ? new String[] {""} : System.getenv().getOrDefault("PATH", "").split(":");
        for (String dir : dirs) {
            Path executable = builder.directory().toPath().resolve(dir).resolve(command);
            if (Files.isRegularFile(executable) && Files.isExecutable(executable)) {
                builder.command().set(0, executable.toAbsolutePath().toString());
                builder.command().add(0, setsid.toString());
                return true;
            }
        }
        return false;
    }

    private void stopOrphans(Process target) {
        if (launcherExit == null || target.isAlive()) {
            return;
        }
        Instant exited = launcherExit.getNow(Instant.now());
        launcherExit = null;
        String marker = "QWEN_SDK_SESSION_MARKER=" + sessionMarker;
        String session = Long.toString(target.pid());
        if (ProcessHandle.of(target.pid()).isPresent()) {
            return;
        }
        try (java.util.stream.Stream<ProcessHandle> processes = ProcessHandle.allProcesses()) {
            processes.forEach(handle -> {
                try {
                    // /proc stat fields after the final ')' are state, parent, group, session.
                    String stat = Files.readString(Path.of("/proc", Long.toString(handle.pid()), "stat"));
                    String[] fields = stat.substring(stat.lastIndexOf(')') + 2).split(" ", 5);
                    if (fields.length >= 4 && session.equals(fields[3])) {
                        // Late descendants must prove ownership even if the numeric session ID was reused.
                        if (handle.info().startInstant().filter(start -> !start.isAfter(exited)).isPresent()
                                || java.util.Arrays.asList(Files.readString(Path.of("/proc", Long.toString(handle.pid()), "environ"),
                                        StandardCharsets.ISO_8859_1).split("\0")).contains(marker)) {
                            handle.destroyForcibly();
                        }
                    }
                } catch (IOException ignored) {
                    // Process exited or is not visible to this user.
                }
            });
        }
    }

    private void trackDescendants(Process target) {
        if (target != null && target.isAlive()) {
            target.descendants().forEach(trackedDescendants::add);
        }
    }

    private void forceDestroyTree(Process target) {
        trackDescendants(target);
        trackedDescendants.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroyForcibly);
        if (target.isAlive()) {
            target.toHandle().destroyForcibly();
            try {
                target.waitFor(500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void stopProcess(Process target) {
        trackDescendants(target);
        List<ProcessHandle> children = trackedDescendants.stream().collect(Collectors.toList());
        try {
            if (target.isAlive()) {
                if (target.waitFor(3, TimeUnit.SECONDS) && children.stream().noneMatch(ProcessHandle::isAlive)) {
                    return;
                }
                trackDescendants(target);
                children = trackedDescendants.stream().collect(Collectors.toList());
                children.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroy);
                target.destroy();
                target.waitFor(500, TimeUnit.MILLISECONDS);
            } else if (children.stream().anyMatch(ProcessHandle::isAlive)) {
                children.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroy);
                for (ProcessHandle child : children) {
                    if (child.isAlive()) {
                        try {
                            child.onExit().get(500, TimeUnit.MILLISECONDS);
                        } catch (ExecutionException | TimeoutException ignored) {
                            // Fall through to forcible termination below.
                        }
                    }
                }
            } else {
                return;
            }
            for (ProcessHandle child : children) {
                if (child.isAlive()) {
                    child.destroyForcibly();
                }
            }
            if (target.isAlive()) {
                target.waitFor(500, TimeUnit.MILLISECONDS);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            children.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroyForcibly);
            if (target.isAlive()) {
                target.destroyForcibly();
                try {
                    target.waitFor(500, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }

    private static void closeQuietly(Closeable closeable) {
        if (closeable != null) {
            try {
                closeable.close();
            } catch (IOException ignored) {
                // Best-effort cleanup during close.
            }
        }
    }

    /** {@inheritDoc} */
    @Override
    public boolean isAvailable() {
        return process != null && process.isAlive();
    }

    // One reader owns stdout, including the drain after stdin closes.
    private static final class Output {
        private final ArrayBlockingQueue<Object> lines = new ArrayBlockingQueue<>(64);
        private volatile boolean draining;

        Output(BufferedReader source, Runnable onLine) {
            Thread reader = new Thread(() -> {
                try {
                    for (String line = source.readLine(); line != null; line = source.readLine()) {
                        onLine.run();
                        if (!draining) {
                            lines.put(line);
                        }
                    }
                    lines.put(new EOFException("CLI stdout closed before response"));
                } catch (IOException e) {
                    try {
                        lines.put(e);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                } finally {
                    closeQuietly(source);
                }
            }, "sdk-cli-stdout");
            reader.setDaemon(true);
            reader.start();
        }

        void drain() {
            draining = true;
            lines.clear();
            lines.offer(new EOFException("CLI closed"));
        }

        String next(long nanos) throws IOException, InterruptedException, TimeoutException {
            Object next = lines.poll(nanos, TimeUnit.NANOSECONDS);
            if (next == null) {
                throw new TimeoutException("CLI response deadline exceeded");
            }
            if (next instanceof IOException) {
                lines.offer(next);
                throw (IOException) next;
            }
            return (String) next;
        }
    }

    private volatile Output stdout;

    private synchronized Output clearStdout() {
        Output previous = stdout;
        stdout = null;
        return previous;
    }

    private synchronized Output output() {
        if (stdout == null) {
            Process current = process;
            stdout = new Output(processOutput, () -> trackDescendants(current));
        }
        return stdout;
    }

    private void beginRead() throws IOException {
        if (!reading.compareAndSet(false, true)) {
            throw new IOException("CLI stdout already has a reader");
        }
    }

    @Override
    public String inputWaitForOneLine(String message) throws IOException, ExecutionException, InterruptedException, TimeoutException {
        beginRead();
        try {
            inputNoWaitResponse(message);
            return output().next(turnTimeout.getUnit().toNanos(turnTimeout.getValue()));
        } finally {
            reading.set(false);
        }
    }

    @Override
    public void inputWaitForMultiLine(String message, Function<String, Boolean> callback) throws IOException {
        inputWaitForTurn(message, callback, () -> false);
    }

    @Override
    public void inputWaitForTurn(String message, Function<String, Boolean> callback, BooleanSupplier toolRunning) throws IOException {
        readUntil(message, callback, messageTimeout.getUnit().toNanos(messageTimeout.getValue()), Long.MAX_VALUE, toolRunning);
    }

    @Override
    public void exchangeControl(String message, Function<String, Boolean> callback, boolean initialize) throws IOException {
        long limit = initialize ? startupTimeout.getUnit().toNanos(startupTimeout.getValue()) : Long.MAX_VALUE;
        readUntil(message, callback, Long.MAX_VALUE, limit, () -> false);
    }

    private void readUntil(String message, Function<String, Boolean> callback, long perMessage, long limit, BooleanSupplier toolRunning) throws IOException {
        beginRead();
        try {
            long budget = Math.min(limit, turnTimeout.getUnit().toNanos(turnTimeout.getValue()));
            long start = System.nanoTime();
            inputNoWaitResponse(message);
            for (;;) {
                long remaining = budget - (System.nanoTime() - start);
                if (remaining <= 0) {
                    throw new TimeoutException("CLI turn deadline exceeded");
                }
                String line;
                boolean busy = toolRunning.getAsBoolean();
                try {
                    line = output().next(Math.min(remaining, perMessage));
                } catch (TimeoutException e) {
                    if (busy) {
                        continue;
                    }
                    throw e;
                }
                if (callback.apply(line)) {
                    return;
                }
            }
        } catch (TimeoutException e) {
            throw new IOException("Timed out waiting for CLI response", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Interrupted waiting for CLI response", e);
        } finally {
            reading.set(false);
        }
    }

    /** {@inheritDoc} */
    @Override
    public void inputNoWaitResponse(String message) throws IOException {
        log.debug("input message to process: {}", message);
        trackDescendants(process);
        BufferedWriter writer = processInput;
        writeLock.lock();
        try {
            writer.write(message);
            writer.newLine();
            writer.flush();
        } finally {
            writeLock.unlock();
        }
    }

    private void startErrorReading(Process target, BufferedReader errorReader) {
        MyConcurrentUtils.asyncRun(() -> {
            try {
                for (;;) {
                    final String line = errorReader.readLine();
                    if (line == null) {
                        break;
                    }
                    trackDescendants(target);
                    if (errorHandler != null) {
                        try {
                            MyConcurrentUtils.runAndWait(() -> errorHandler.accept(line), messageTimeout);
                        } catch (Exception e) {
                            log.warn("error handler error", e);
                        }
                    }
                }
            } catch (IOException e) {
                log.warn("Failed read error {}, caused by {}", e.getMessage(), e.getCause(), e);
            } finally {
                closeQuietly(errorReader);
            }
        }, (e, t) -> log.warn("read error {}", t.getMessage(), t));
    }
}
