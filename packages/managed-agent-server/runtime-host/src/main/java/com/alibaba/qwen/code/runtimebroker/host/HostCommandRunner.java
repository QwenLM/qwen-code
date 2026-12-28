package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.io.Closeable;
import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

public final class HostCommandRunner {
    private static final int RECORD_LIMIT = 64 * 1024;

    // Default cap for listVerified callers without an explicit budget; WorkspaceGitHubListCache clamps to remaining request time.
    static final Duration GITHUB_LIST_TIMEOUT = Duration.ofSeconds(26);

    private static final Set<String> PREVIEW_NETWORK_KEYS = Set.of(
            "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
            "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy");

    enum Mode {
        DEFAULT, GIT_IDENTITY, GITHUB_PREVIEW
    }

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

    static Result runGitHubPreview(List<String> command, byte[] input) {
        return run(command, input, Duration.ofSeconds(15), true, WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES,
                Mode.GITHUB_PREVIEW);
    }

    static Result runGitHubList(List<String> command, byte[] input, Duration timeout) {
        Duration budget = timeout != null ? timeout : GITHUB_LIST_TIMEOUT;
        return run(command, input, budget, true, WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES,
                Mode.GITHUB_PREVIEW);
    }

    static Result runGitIdentity(List<String> command, byte[] input) {
        return run(command, input, Duration.ofSeconds(5), true, RECORD_LIMIT, Mode.GIT_IDENTITY);
    }

    private static Result run(List<String> command, byte[] input, Duration timeout, boolean captureOutput, int maxOutputBytes) {
        return run(command, input, timeout, captureOutput, maxOutputBytes, Mode.DEFAULT);
    }

    private static Result run(List<String> command, byte[] input, Duration timeout, boolean captureOutput,
                              int maxOutputBytes, Mode mode) {
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
            if (mode != Mode.DEFAULT) {
                builder.environment().keySet().removeIf(key -> !"PATH".equalsIgnoreCase(key)
                        && !"HOME".equalsIgnoreCase(key) && !"SystemRoot".equalsIgnoreCase(key)
                        && !(mode == Mode.GITHUB_PREVIEW && PREVIEW_NETWORK_KEYS.contains(
                                java.io.File.separatorChar == '\\' ? key.toUpperCase(java.util.Locale.ROOT) : key)));
            }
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
            cleanup(process, mode);
        }
    }

    static void cleanup(Process process, Mode mode) {
        if (process == null) {
            return;
        }
        if (process.isAlive()) {
            if (mode != Mode.DEFAULT) {
                process.descendants().forEach(ProcessHandle::destroyForcibly);
                try {
                    // Let Node reap the Git children before forcing the worker to exit.
                    process.waitFor(250, TimeUnit.MILLISECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            process.destroyForcibly();
        }
        closeQuietly(process.getInputStream());
        closeQuietly(process.getOutputStream());
    }

    private static void closeQuietly(Closeable stream) {
        if (stream != null) {
            try {
                stream.close();
            } catch (IOException ignored) {
                // Best-effort release of pipes held open by orphaned grandchildren.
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
