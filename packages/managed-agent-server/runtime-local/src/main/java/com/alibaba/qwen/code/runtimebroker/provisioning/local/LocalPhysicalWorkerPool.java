package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;

/**
 * Manages shared local physical {@code managed-runtime-worker} processes that
 * each host multiple isolated Managed Context Workspace bindings up to a fixed
 * per-process slot cap.
 *
 * <p>The pool control token stays strictly in Broker memory and is never
 * persisted to {@link LocalRuntimeStore} or exposed to Harness callers.
 */
final class LocalPhysicalWorkerPool {
    static final String ATTEST_PATH = "/internal/managed-runtime-pool/v1/attest";
    static final String REGISTER_PATH = "/internal/managed-runtime-pool/v1/contexts/register";
    static final String UNREGISTER_PATH = "/internal/managed-runtime-pool/v1/contexts/unregister";
    static final int MAX_SLOTS_PER_WORKER = 16;
    private static final int MAX_REGISTER_ROUNDS = 6;
    private static final int IDENTITY_CLOSING_RETRIES = 10;
    private static final int CONTROL_BODY_LIMIT = 32 * 1024;
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(5);
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(15);
    private static final SecureRandom RANDOM = new SecureRandom();

    private final Supplier<ProcessBuilder> processFactory;
    private final Path workingDirectory;
    private final boolean durable;
    private final ExecutorService readers;
    private final HttpClient client;
    private final ReentrantLock lock = new ReentrantLock();
    private final ConcurrentLinkedQueue<ActiveWorker> workers = new ConcurrentLinkedQueue<>();
    private volatile boolean closed;

    LocalPhysicalWorkerPool(Supplier<ProcessBuilder> processFactory,
            Path workingDirectory, boolean durable, ExecutorService readers) {
        this.processFactory = processFactory;
        this.workingDirectory = workingDirectory;
        this.durable = durable;
        this.readers = readers;
        this.client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(CONNECT_TIMEOUT)
                .build();
    }

    ActiveWorker registerContext(Map<String, Object> bootDocument, RuntimeProvisionSeed seed) {
        List<ActiveWorker> excludedWorkers = new ArrayList<>();
        List<ActiveWorker> attemptedWorkers = new ArrayList<>();
        try {
            int identityClosingAttempts = 0;
            for (int round = 0; round < MAX_REGISTER_ROUNDS; round++) {
                ActiveWorker worker = selectWorker(excludedWorkers);
                attemptedWorkers.add(worker);
                try {
                    postRegister(worker, bootDocument, seed);
                    return worker;
                } catch (PoolSlotFullException full) {
                    worker.activeSlots.set(MAX_SLOTS_PER_WORKER);
                    excludedWorkers.add(worker);
                } catch (PoolWorkerClosingException closing) {
                    workers.remove(worker);
                    excludedWorkers.add(worker);
                } catch (PoolIdentityClosingException identityClosing) {
                    identityClosingAttempts++;
                    if (identityClosingAttempts >= IDENTITY_CLOSING_RETRIES) {
                        break;
                    }
                    if (!sleepQuietly(100)) {
                        break;
                    }
                    round--;
                } catch (IOException transportError) {
                    // The slot may or may not have been created before the transport
                    // failure; exclude this worker for placement and move to another.
                    excludedWorkers.add(worker);
                    if (!worker.isAlive()) {
                        workers.remove(worker);
                    }
                }
            }
            throw new RuntimeBrokerException(503, "runtime_pool_slot_refused",
                    "Managed Runtime pool workers could not confirm a new context.", true);
        } catch (RuntimeException error) {
            cleanupAttemptedWorkers(attemptedWorkers, seed);
            throw error;
        }
    }

    private void cleanupAttemptedWorkers(List<ActiveWorker> attemptedWorkers, RuntimeProvisionSeed seed) {
        for (ActiveWorker worker : attemptedWorkers) {
            try {
                if (worker.isAlive()) {
                    postControl(worker, UNREGISTER_PATH, unregisterPayload(seed));
                }
            } catch (IOException | RuntimeException ignored) {
                // Best-effort cleanup of unconfirmed pool registrations.
            }
        }
    }

    private static boolean sleepQuietly(long millis) {
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    void unregisterContext(RuntimeLease lease, RuntimeProvisionSeed seed) {
        unregisterContext(lease.getEndpoint(), seed);
    }

    void unregisterContext(URI endpoint, RuntimeProvisionSeed seed) {
        ActiveWorker worker = findWorkerByEndpoint(endpoint);
        if (worker == null) {
            throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                    "Pooled worker is no longer active.", true);
        }
        try {
            ControlResponse response = postControl(worker, UNREGISTER_PATH, unregisterPayload(seed));
            if (response.status() != 200) {
                throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                        "Pooled worker refused context unregister (" + response.status() + ").", true);
            }
            Map<String, Object> parsed = JsonCodec.parseObject(response.body(),
                    "Managed Runtime pool unregister response");
            Long remaining = BrokerValues.exactLong(parsed.get("remainingContexts"));
            if (!Long.valueOf(1L).equals(BrokerValues.exactLong(parsed.get("protocolVersion")))
                    || !Boolean.TRUE.equals(parsed.get("stopped"))) {
                throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                        "Pooled worker unregister response was invalid.", true);
            }
            if (remaining != null && remaining >= 0 && remaining <= MAX_SLOTS_PER_WORKER) {
                worker.activeSlots.set(remaining.intValue());
            } else {
                worker.activeSlots.updateAndGet(value -> Math.max(0, value - 1));
            }
        } catch (IOException error) {
            if (!worker.isAlive()) {
                workers.remove(worker);
                return;
            }
            throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                    "Pooled worker context unregister failed.", true, error);
        }
    }

    private static Map<String, Object> unregisterPayload(RuntimeProvisionSeed seed) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("epoch", seed.getEpoch());
        payload.put("leaseId", seed.getLeaseId());
        payload.put("protocolVersion", 1);
        payload.put("runtimeIncarnation", seed.getGatewayIncarnation());
        payload.put("runtimeInstanceId", seed.getProvisionalRuntimeId());
        return payload;
    }

    void unregisterContextBestEffort(RuntimeLease lease, RuntimeProvisionSeed seed) {
        if (workers.isEmpty() || lease == null || seed == null) {
            return;
        }
        try {
            unregisterContext(lease, seed);
        } catch (RuntimeException ignored) {
            // Non-durable release or failed-adopt rollback is best-effort when the worker is already down.
        }
    }

    boolean matchesActiveWorker(long pid, String started, URI endpoint) {
        for (ActiveWorker current : workers) {
            if (current.isAlive() && current.matches(pid, started, endpoint)) {
                return true;
            }
        }
        return false;
    }

    List<Process> snapshotProcessesAndClose() {
        lock.lock();
        try {
            closed = true;
            List<Process> processes = workers.stream()
                    .filter(ActiveWorker::isAlive)
                    .map(ActiveWorker::process)
                    .toList();
            workers.clear();
            return processes;
        } finally {
            lock.unlock();
        }
    }

    void closeSharedWorkersGracefully() {
        List<Process> processes = snapshotProcessesAndClose();
        if (processes.isEmpty()) {
            return;
        }
        processes.forEach(Process::destroy);
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        boolean interrupted = false;
        for (Process process : processes) {
            long remaining = deadline - System.nanoTime();
            if (remaining <= 0) {
                break;
            }
            try {
                process.waitFor(remaining, TimeUnit.NANOSECONDS);
            } catch (InterruptedException interruption) {
                interrupted = true;
                break;
            }
        }
        for (Process process : processes) {
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
        if (interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private ActiveWorker selectWorker(Collection<ActiveWorker> excluded) {
        if (closed) {
            throw closedRefusal();
        }
        for (ActiveWorker candidate : workers) {
            if (!excluded.contains(candidate) && candidate.hasCapacity() && candidate.isAlive()) {
                return candidate;
            }
        }
        ActiveWorker spawned;
        lock.lock();
        try {
            if (closed) {
                throw closedRefusal();
            }
            for (ActiveWorker candidate : workers) {
                if (!excluded.contains(candidate) && candidate.hasCapacity() && candidate.isAlive()) {
                    return candidate;
                }
            }
            workers.removeIf(candidate -> !candidate.isAlive());
        } finally {
            lock.unlock();
        }
        spawned = spawnWorker();
        boolean keepSpawned = false;
        lock.lock();
        try {
            if (closed) {
                throw closedRefusal();
            }
            for (ActiveWorker candidate : workers) {
                if (!excluded.contains(candidate) && candidate.hasCapacity() && candidate.isAlive()) {
                    return candidate;
                }
            }
            workers.add(spawned);
            keepSpawned = true;
            return spawned;
        } finally {
            lock.unlock();
            if (!keepSpawned && spawned.process.isAlive()) {
                spawned.process.destroyForcibly();
            }
        }
    }

    private ActiveWorker findWorkerByEndpoint(URI endpoint) {
        for (ActiveWorker candidate : workers) {
            if (candidate.url().equals(endpoint)) {
                return candidate;
            }
        }
        return null;
    }

    private ActiveWorker spawnWorker() {
        String workerId = UUID.randomUUID().toString();
        String incarnation = UUID.randomUUID().toString();
        String token = randomToken();
        Map<String, Object> boot = new LinkedHashMap<>();
        boot.put("physicalWorkerId", workerId);
        boot.put("physicalWorkerIncarnation", incarnation);
        boot.put("token", token);
        boot.put("type", "pool-boot");
        boot.put("version", 1);
        byte[] encoded = JsonCodec.encode(boot);
        if (encoded.length > CONTROL_BODY_LIMIT) {
            throw new IllegalArgumentException("Managed Runtime pool boot exceeds 32 KiB.");
        }
        return durable
                ? spawnDurableWorker(workerId, incarnation, token, encoded)
                : spawnEphemeralWorker(workerId, incarnation, token, encoded);
    }

    private ActiveWorker spawnEphemeralWorker(String workerId, String incarnation,
            String token, byte[] encoded) {
        CompletableFuture<Process> readerProcess = new CompletableFuture<>();
        CompletableFuture<String> ready = new CompletableFuture<>();
        try {
            readers.execute(() -> LocalProcessRuntimeProvisioner.readOutput(readerProcess, ready));
        } catch (RejectedExecutionException rejected) {
            throw new RuntimeBrokerException(503, "runtime_local_capacity",
                    "Managed Runtime readers are at capacity or closed.", true, rejected);
        }
        Process process = null;
        boolean adopted = false;
        try {
            process = processFactory.get().start();
            readerProcess.complete(process);
            try (var input = process.getOutputStream()) {
                input.write(encoded);
            }
            String readyLine = LocalProcessRuntimeProvisioner.readReadyLine(process, ready);
            URI url = parsePoolReady(readyLine.getBytes(StandardCharsets.UTF_8), workerId, incarnation);
            String started = LocalRuntimeStore.startIdentity(process.toHandle());
            ActiveWorker worker = new ActiveWorker(process, process.pid(), started, url,
                    workerId, incarnation, token);
            attestPool(worker);
            adopted = true;
            return worker;
        } catch (IOException error) {
            throw provisionFailed("Managed Runtime pool worker failed to start.", error);
        } finally {
            readerProcess.cancel(false);
            if (!adopted && process != null) {
                process.destroyForcibly();
            }
        }
    }

    private ActiveWorker spawnDurableWorker(String workerId, String incarnation,
            String token, byte[] encoded) {
        ProcessBuilder builder = processFactory.get();
        Path readyFile = null;
        Process process = null;
        boolean adopted = false;
        try {
            readyFile = createReadyFile();
            process = builder.redirectOutput(readyFile.toFile()).start();
            try (var input = process.getOutputStream()) {
                input.write(encoded);
            }
            byte[] readyBytes = waitForReadyFile(process, readyFile);
            URI url = parsePoolReady(readyBytes, workerId, incarnation);
            String started = LocalRuntimeStore.startIdentity(process.toHandle());
            if (started == null) {
                throw provisionFailed("Managed Runtime pool worker exited before startup completed.", null);
            }
            ActiveWorker worker = new ActiveWorker(process, process.pid(), started, url,
                    workerId, incarnation, token);
            attestPool(worker);
            adopted = true;
            return worker;
        } catch (IOException error) {
            throw provisionFailed("Managed Runtime pool worker failed to start.", error);
        } finally {
            if (readyFile != null) {
                try {
                    Files.deleteIfExists(readyFile);
                } catch (IOException ignored) {
                    // Best-effort cleanup of the temporary ready file.
                }
            }
            if (!adopted && process != null) {
                process.destroyForcibly();
            }
        }
    }

    private Path createReadyFile() throws IOException {
        if (workingDirectory.getFileSystem().supportedFileAttributeViews().contains("posix")) {
            return Files.createTempFile(workingDirectory, "pool-ready-", ".json",
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        }
        return Files.createTempFile(workingDirectory, "pool-ready-", ".json");
    }

    private static byte[] waitForReadyFile(Process process, Path readyFile) throws IOException {
        long deadline = System.nanoTime() + LocalProcessRuntimeProvisioner.READY_TIMEOUT.toNanos();
        while (true) {
            if (Files.size(readyFile) > CONTROL_BODY_LIMIT) {
                throw provisionFailed("Managed Runtime pool ready record exceeds 32 KiB.", null);
            }
            byte[] bytes = Files.readAllBytes(readyFile);
            if (bytes.length > CONTROL_BODY_LIMIT) {
                throw provisionFailed("Managed Runtime pool ready record exceeds 32 KiB.", null);
            }
            int newline = indexOfNewline(bytes);
            if (newline >= 0) {
                byte[] line = new byte[newline];
                System.arraycopy(bytes, 0, line, 0, newline);
                return line;
            }
            if (!process.isAlive()) {
                throw provisionFailed("Managed Runtime pool worker exited before ready.", null);
            }
            if (System.nanoTime() >= deadline) {
                throw provisionFailed("Managed Runtime pool worker did not become ready.", null);
            }
            try {
                Thread.sleep(25);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw provisionFailed("Managed Runtime pool startup was interrupted.", interrupted);
            }
        }
    }

    private static int indexOfNewline(byte[] bytes) {
        for (int index = 0; index < bytes.length; index++) {
            if (bytes[index] == '\n') {
                return index;
            }
        }
        return -1;
    }

    private static URI parsePoolReady(byte[] bytes, String expectedWorkerId,
            String expectedIncarnation) {
        if (bytes.length > CONTROL_BODY_LIMIT) {
            throw provisionFailed("Managed Runtime pool ready record exceeds 32 KiB.", null);
        }
        Map<String, Object> ready = JsonCodec.parseObject(bytes, "Managed Runtime pool ready record");
        if (!"pool-ready".equals(ready.get("type"))
                || !Long.valueOf(1L).equals(BrokerValues.exactLong(ready.get("version")))
                || !expectedWorkerId.equals(ready.get("physicalWorkerId"))
                || !expectedIncarnation.equals(ready.get("physicalWorkerIncarnation"))) {
            throw provisionFailed("Managed Runtime pool ready record is invalid.", null);
        }
        Object rawUrl = ready.get("url");
        if (!(rawUrl instanceof String urlText) || urlText.isBlank()) {
            throw provisionFailed("Managed Runtime pool ready record is missing url.", null);
        }
        URI endpoint;
        try {
            URI parsed = URI.create(urlText);
            if (!"http".equals(parsed.getScheme())
                    || !"127.0.0.1".equals(parsed.getHost())
                    || parsed.getPort() <= 0) {
                throw provisionFailed("Managed Runtime pool ready url is invalid.", null);
            }
            endpoint = BrokerValues.requireOrigin(parsed, "url");
        } catch (IllegalArgumentException invalid) {
            throw provisionFailed("Managed Runtime pool ready url is invalid.", invalid);
        }
        return endpoint;
    }

    private void attestPool(ActiveWorker worker) throws IOException {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("physicalWorkerId", worker.physicalWorkerId());
        payload.put("physicalWorkerIncarnation", worker.physicalWorkerIncarnation());
        payload.put("protocolVersion", 1);
        ControlResponse response = postControl(worker, ATTEST_PATH, payload);
        if (response.status() != 200) {
            throw provisionFailed("Managed Runtime pool attestation failed (" + response.status() + ").", null);
        }
        Map<String, Object> parsed = JsonCodec.parseObject(response.body(),
                "Managed Runtime pool attestation response");
        if (!Long.valueOf(1L).equals(BrokerValues.exactLong(parsed.get("protocolVersion")))
                || !worker.physicalWorkerId().equals(parsed.get("physicalWorkerId"))
                || !worker.physicalWorkerIncarnation().equals(parsed.get("physicalWorkerIncarnation"))) {
            throw provisionFailed("Managed Runtime pool attestation response is invalid.", null);
        }
    }

    private void postRegister(ActiveWorker worker, Map<String, Object> bootDocument,
            RuntimeProvisionSeed seed) throws IOException {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("boot", bootDocument);
        payload.put("protocolVersion", 1);
        ControlResponse response = postControl(worker, REGISTER_PATH, payload);
        if (response.status() != 200) {
            String code = null;
            try {
                code = String.valueOf(JsonCodec.parseObject(response.body(),
                        "Managed Runtime pool error response").get("code"));
            } catch (RuntimeException ignored) {
                // Non-JSON error bodies are treated as generic registration failures.
            }
            if ("managed_runtime_pool_full".equals(code)) {
                worker.activeSlots.set(MAX_SLOTS_PER_WORKER);
                throw new PoolSlotFullException();
            }
            if ("managed_runtime_pool_closing".equals(code)) {
                throw new PoolWorkerClosingException();
            }
            if ("managed_runtime_pool_identity_closing".equals(code)) {
                throw new PoolIdentityClosingException();
            }
            throw new RuntimeBrokerException(503, "runtime_provision_failed",
                    "Managed context startup failed; recovery is blocked.", false);
        }
        Map<String, Object> parsed = JsonCodec.parseObject(response.body(),
                "Managed Runtime pool register response");
        if (!Long.valueOf(1L).equals(BrokerValues.exactLong(parsed.get("protocolVersion")))
                || !seed.getProvisionalRuntimeId().equals(parsed.get("runtimeInstanceId"))
                || !seed.getGatewayIncarnation().equals(parsed.get("runtimeIncarnation"))
                || !seed.getLeaseId().equals(parsed.get("leaseId"))
                || !Long.valueOf(seed.getEpoch()).equals(BrokerValues.exactLong(parsed.get("epoch")))) {
            throw new RuntimeBrokerException(503, "runtime_provision_failed",
                    "Managed context startup failed; recovery is blocked.", false);
        }
        Long contextCount = BrokerValues.exactLong(parsed.get("contextCount"));
        if (contextCount != null && contextCount >= 0 && contextCount <= MAX_SLOTS_PER_WORKER) {
            worker.activeSlots.set(contextCount.intValue());
        } else {
            worker.activeSlots.updateAndGet(value -> Math.min(MAX_SLOTS_PER_WORKER, value + 1));
        }
    }

    private ControlResponse postControl(ActiveWorker worker, String path,
            Map<String, Object> payload) throws IOException {
        byte[] encoded = JsonCodec.encode(payload);
        HttpRequest request = HttpRequest.newBuilder(worker.url().resolve(path))
                .timeout(REQUEST_TIMEOUT)
                .header("Authorization", "Bearer " + worker.token())
                .header("Cache-Control", "no-store")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(encoded))
                .build();
        try {
            HttpResponse<byte[]> response = client.send(request, HttpResponse.BodyHandlers.ofByteArray());
            byte[] body = response.body() == null ? new byte[0] : response.body();
            if (body.length > CONTROL_BODY_LIMIT) {
                throw provisionFailed("Managed Runtime pool response exceeds 32 KiB.", null);
            }
            return new ControlResponse(response.statusCode(), body);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw provisionFailed("Managed Runtime pool control request was interrupted.", interrupted);
        }
    }

    private static String randomToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static RuntimeBrokerException closedRefusal() {
        return new RuntimeBrokerException(503, "runtime_provision_failed",
                "Managed Runtime provisioner is closed.", true);
    }

    private static RuntimeBrokerException provisionFailed(String message, Throwable cause) {
        return new RuntimeBrokerException(503, "runtime_provision_failed", message, false, cause);
    }

    private record ControlResponse(int status, byte[] body) {}

    private static final class PoolSlotFullException extends RuntimeException {
    }

    private static final class PoolWorkerClosingException extends RuntimeException {
    }

    private static final class PoolIdentityClosingException extends RuntimeException {
    }

    static final class ActiveWorker {
        final Process process;
        final long pid;
        final String started;
        final URI url;
        final String physicalWorkerId;
        final String physicalWorkerIncarnation;
        final String token;
        final AtomicInteger activeSlots = new AtomicInteger();

        ActiveWorker(Process process, long pid, String started, URI url,
                String physicalWorkerId, String physicalWorkerIncarnation, String token) {
            this.process = process;
            this.pid = pid;
            this.started = started;
            this.url = url;
            this.physicalWorkerId = physicalWorkerId;
            this.physicalWorkerIncarnation = physicalWorkerIncarnation;
            this.token = token;
        }

        Process process() {
            return process;
        }

        long pid() {
            return pid;
        }

        String started() {
            return started;
        }

        URI url() {
            return url;
        }

        String physicalWorkerId() {
            return physicalWorkerId;
        }

        String physicalWorkerIncarnation() {
            return physicalWorkerIncarnation;
        }

        String token() {
            return token;
        }

        boolean isAlive() {
            return process.isAlive();
        }

        boolean hasCapacity() {
            return activeSlots.get() < MAX_SLOTS_PER_WORKER;
        }

        boolean matches(long candidatePid, String candidateStarted, URI candidateEndpoint) {
            return pid == candidatePid
                    && started != null && started.equals(candidateStarted)
                    && url.equals(candidateEndpoint);
        }
    }
}
