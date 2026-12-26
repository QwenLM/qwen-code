package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

public final class HostCommandRunner {
    private static final int RECORD_LIMIT = 64 * 1024;

    private HostCommandRunner() {
    }

    public static Result run(List<String> command, byte[] input, Duration timeout) {
        return run(command, input, timeout, input.length > 0, RECORD_LIMIT);
    }

    public static Result run(List<String> command, byte[] input, Duration timeout, int maxOutputBytes) {
        return run(command, input, timeout, input.length > 0, Math.max(RECORD_LIMIT, maxOutputBytes));
    }

    static Result probe(List<String> command, Duration timeout) {
        return run(command, new byte[0], timeout, true, RECORD_LIMIT);
    }

    private static Result run(List<String> command, byte[] input, Duration timeout, boolean captureOutput, int maxOutputBytes) {
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
            if (!captureOutput) {
                builder.redirectOutput(ProcessBuilder.Redirect.DISCARD);
            }
            process = builder.start();
            Process started = process;
            CompletableFuture<byte[]> output = !captureOutput ? CompletableFuture.completedFuture(new byte[0])
                    : CompletableFuture.supplyAsync(() -> {
                        try {
                            return started.getInputStream().readNBytes(maxOutputBytes + 1);
                        } catch (IOException failure) {
                            throw unavailable(failure);
                        }
                    }, task -> Thread.ofVirtual().start(task));
            CompletableFuture<Void> writer = CompletableFuture.runAsync(() -> {
                try (var stdin = started.getOutputStream()) {
                    if (input.length > 0) {
                        stdin.write(input);
                    }
                } catch (IOException failure) {
                    throw unavailable(failure);
                }
            }, task -> Thread.ofVirtual().start(task));
            if (!process.waitFor(timeout.toMillis(), TimeUnit.MILLISECONDS)) {
                throw unavailable(null);
            }
            writer.get(1, TimeUnit.SECONDS);
            return new Result(process.exitValue(), output.get(1, TimeUnit.SECONDS));
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw unavailable(failure);
        } catch (Exception failure) {
            throw unavailable(failure);
        } finally {
            if (process != null && process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }

    private static RuntimeBrokerException unavailable(Throwable failure) {
        return new RuntimeBrokerException(503, "ssh_runtime_unavailable", "SSH Runtime connection is unavailable.",
                true, failure);
    }

    public record Result(int exitCode, byte[] stdout) {
        public Result {
            stdout = stdout.clone();
        }

        @Override
        public byte[] stdout() {
            return stdout.clone();
        }
    }
}
