package com.alibaba.qwen.code.cli.transport.process;

import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import java.io.EOFException;
import java.util.concurrent.FutureTask;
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

        pendingLine = null;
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
                if (processInput != null) {
                    processInput.close();
                }
            } finally {
                if (process != null && process.isAlive()) {
                    // Drain a full stdout pipe without waiting for the reader lock on this thread.
                    MyConcurrentUtils.asyncRun(() -> {
                        try {
                            output.transferTo(java.io.Writer.nullWriter());
                        } catch (IOException ignored) {
                            log.debug("CLI stdout closed during shutdown");
                        }
                    }, (ignored, failure) -> {});
                    stopProcess();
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

    private FutureTask<String> pendingLine;

    // A blocked pipe read cannot be interrupted reliably. Reuse it after a timeout
    // so an abandoned reader never consumes the next request's response.
    private String readLine(long nanos) throws IOException, InterruptedException, ExecutionException, TimeoutException {
        if (pendingLine == null) {
            pendingLine = new FutureTask<>(processOutput::readLine);
            MyConcurrentUtils.asyncRun(pendingLine, (ignored, failure) -> {});
        }
        try {
            String line = pendingLine.get(nanos, TimeUnit.NANOSECONDS);
            pendingLine = null;
            if (line == null) {
                throw new EOFException("CLI stdout closed before response");
            }
            return line;
        } catch (ExecutionException e) {
            pendingLine = null;
            throw e;
        }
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
            return readLine(turnTimeout.getUnit().toNanos(turnTimeout.getValue()));
        } finally {
            reading.set(false);
        }
    }

    @Override
    public void inputWaitForMultiLine(String message, Function<String, Boolean> callback) throws IOException {
        readUntil(message, callback, messageTimeout.getUnit().toNanos(messageTimeout.getValue()), Long.MAX_VALUE);
    }

    @Override
    public void exchangeControl(String message, Function<String, Boolean> callback, boolean initialize) throws IOException {
        readUntil(message, callback, Long.MAX_VALUE, initialize ? TimeUnit.SECONDS.toNanos(25) : Long.MAX_VALUE);
    }

    private void readUntil(String message, Function<String, Boolean> callback, long perMessage, long limit) throws IOException {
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
                if (callback.apply(readLine(Math.min(remaining, perMessage)))) {
                    return;
                }
            }
        } catch (TimeoutException e) {
            throw new IOException("Timed out waiting for CLI response", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Interrupted waiting for CLI response", e);
        } catch (ExecutionException e) {
            throw new IOException("Failed to read CLI response", e.getCause());
        } finally {
            reading.set(false);
        }
    }

    /** {@inheritDoc} */
    @Override
    public synchronized void inputNoWaitResponse(String message) throws IOException {
        log.debug("input message to process: {}", message);
        processInput.write(message);
        processInput.newLine();
        processInput.flush();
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
