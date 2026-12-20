package com.alibaba.qwen.code.cli.transport.process;

import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import java.io.EOFException;
import java.util.concurrent.ArrayBlockingQueue;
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
    protected BufferedWriter processInput;
    protected BufferedReader processOutput;
    protected BufferedReader processError;
    protected final Consumer<String> errorHandler;

    static final long STARTUP_SECONDS = 25;
    private final ReentrantLock writeLock = new ReentrantLock();
    private final AtomicBoolean reading = new AtomicBoolean(false);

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
        this.turnTimeout = transportOptionsAdapter.getHandledTransportOptions().getTurnTimeout();
        this.messageTimeout = transportOptionsAdapter.getHandledTransportOptions().getMessageTimeout();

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

        if (stdout != null) {
            stdout.drain();
            stdout = null;
        }
        process = processBuilder.start();
        processInput = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
        processOutput = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
        processError = new BufferedReader(new InputStreamReader(process.getErrorStream(), StandardCharsets.UTF_8));
        startErrorReading();
    }

    /** {@inheritDoc} */
    @Override
    public void close() throws IOException {
        // Signal EOF before terminating a launcher (e.g. qwen.cmd) that owns CLI children.
        try (BufferedReader output = processOutput; BufferedReader error = processError) {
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
                } else if (process != null && process.isAlive()) {
                    process.descendants().forEach(ProcessHandle::destroyForcibly);
                    process.toHandle().destroyForcibly();
                }
            } finally {
                try {
                    if (stdout != null || (process != null && process.isAlive())) {
                        output().drain();
                    }
                } finally {
                    if (process != null && process.isAlive()) {
                        stopProcess();
                    }
                }
            }
        }
    }

    private void stopProcess() {
        List<ProcessHandle> children = process.descendants().collect(Collectors.toList());
        try {
            if (process.waitFor(3, TimeUnit.SECONDS) && children.stream().noneMatch(ProcessHandle::isAlive)) {
                return;
            }
            children.addAll(process.descendants().collect(Collectors.toList()));
            children.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroy);
            process.destroy();
            process.waitFor(500, TimeUnit.MILLISECONDS);
            for (ProcessHandle child : children) {
                if (child.isAlive()) {
                    child.destroyForcibly();
                }
            }
            if (process.isAlive()) {
                process.waitFor(500, TimeUnit.MILLISECONDS);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            children.stream().filter(ProcessHandle::isAlive).forEach(ProcessHandle::destroyForcibly);
            if (process.isAlive()) {
                process.destroyForcibly();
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

        Output(BufferedReader source) {
            Thread reader = new Thread(() -> {
                try {
                    for (String line = source.readLine(); line != null; line = source.readLine()) {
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

    private synchronized Output output() {
        if (stdout == null) {
            stdout = new Output(processOutput);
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
        readUntil(message, callback, Long.MAX_VALUE, initialize ? TimeUnit.SECONDS.toNanos(STARTUP_SECONDS) : Long.MAX_VALUE, () -> false);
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

    private void startErrorReading() {
        MyConcurrentUtils.asyncRun(() -> {
            try {
                for (;;) {
                    final String line = processError.readLine();
                    if (line == null) {
                        break;
                    }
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
            }
        }, (e, t) -> log.warn("read error {}", t.getMessage(), t));
    }
}
