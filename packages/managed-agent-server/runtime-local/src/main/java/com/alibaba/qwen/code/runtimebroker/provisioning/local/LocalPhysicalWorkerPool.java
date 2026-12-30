package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import org.apache.commons.codec.digest.HmacAlgorithms;
import org.apache.commons.codec.digest.HmacUtils;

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
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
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
    private final Map<RuntimeProvisionSeed, ActiveWorker> placements = new HashMap<>();
    private final Set<RuntimeProvisionSeed> unrecordedPlacements = new HashSet<>();
    private final ConcurrentMap<RuntimeProvisionSeed, SeedLock> seedLocks = new ConcurrentHashMap<>();
    private final List<byte[]> recoveryKeys;
    private final Integer maxIdle;
    private CompletableFuture<ActiveWorker> pendingSpawn;
    private volatile boolean closed;

    LocalPhysicalWorkerPool(Supplier<ProcessBuilder> processFactory,
            Path workingDirectory, boolean durable, ExecutorService readers, List<byte[]> recoveryKeys, Integer maxIdle) {
        this.maxIdle = maxIdle;
        this.recoveryKeys = recoveryKeys;
        this.processFactory = processFactory;
        this.workingDirectory = workingDirectory;
        this.durable = durable;
        this.readers = readers;
        this.client = newClient();
    }

    private static HttpClient newClient() {
        return HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(CONNECT_TIMEOUT)
                .build();
    }

    @FunctionalInterface
    interface PlacementRecorder {
        void save(ActiveWorker worker) throws IOException;
    }

    ActiveWorker registerContext(Map<String, Object> bootDocument, RuntimeProvisionSeed seed) {
        return registerContext(bootDocument, seed, worker -> {});
    }

    // Durable requests are already serialized by LocalRuntimeStore. For ephemeral
    // leases serialize adoption, rollback and release per seed without blocking
    // unrelated workspaces or the whole pool.
    <T> T withSeed(RuntimeProvisionSeed seed, Supplier<T> operation) {
        SeedLock guard = seedLocks.compute(seed, (key, existing) -> {
            SeedLock entry = existing != null ? existing : new SeedLock();
            entry.waiters++;
            return entry;
        });
        guard.lock.lock();
        try {
            return operation.get();
        } finally {
            guard.lock.unlock();
            seedLocks.computeIfPresent(seed, (key, existing) -> --existing.waiters == 0 ? null : existing);
        }
    }

    int seedLockCount() {
        return seedLocks.size();
    }

    ActiveWorker registerContext(Map<String, Object> bootDocument, RuntimeProvisionSeed seed,
            PlacementRecorder recorder) {
        ActiveWorker prior;
        lock.lock();
        try {
            prior = placements.get(seed);
        } finally {
            lock.unlock();
        }
        ActiveWorker unconfirmed = null;
        ActiveWorker lastWorker = null;
        for (int round = 0; round < MAX_REGISTER_ROUNDS; round++) {
            ActiveWorker worker = reserve(seed, recorder);
            lastWorker = worker;
            try {
                if (maxIdle != null) {
                    lock.lock();
                    try {
                        worker.registrationGeneration++;
                        worker.emptyConfirmed = false;
                    } finally {
                        lock.unlock();
                    }
                }
                postRegister(worker, bootDocument, seed);
                return worker;
            } catch (PoolSlotFullException full) {
                forget(seed, worker, true);
                lastWorker = null;
                if (round + 1 == MAX_REGISTER_ROUNDS) {
                    throw new RuntimeBrokerException(503, "runtime_pool_capacity",
                            "Managed Runtime pool workers are full.", true);
                }
            } catch (PoolWorkerClosingException closing) {
                forget(seed, worker, true);
                lastWorker = null;
            } catch (PoolIdentityClosingException closing) {
                if (!sleepQuietly(100)) {
                    break;
                }
            } catch (IOException transportError) {
                // Only replay an ambiguous registration on its original worker.
                if (!worker.isAlive()) {
                    forget(seed, worker, false);
                    lastWorker = null;
                } else if (worker == unconfirmed || round + 1 == MAX_REGISTER_ROUNDS) {
                    if (!durable && worker != prior) {
                        unregisterContextBestEffort(worker.url(), seed);
                    }
                    throw provisionFailed("Managed Runtime pool registration is unconfirmed.", transportError);
                } else {
                    unconfirmed = worker;
                }
            }
        }
        if (lastWorker != null && lastWorker != prior) {
            forget(seed, lastWorker, false);
        }
        throw new RuntimeBrokerException(503, "runtime_pool_slot_refused",
                "Managed Runtime pool workers could not confirm a new context.", true);
    }

    private ActiveWorker reserve(RuntimeProvisionSeed seed, PlacementRecorder recorder) {
        while (true) {
            ActiveWorker existing = null;
            boolean existingPlacement = false;
            CompletableFuture<ActiveWorker> leaderSpawn = null;
            CompletableFuture<ActiveWorker> waitForSpawn = null;
            lock.lock();
            try {
                if (closed) {
                    throw closedRefusal();
                }
                ActiveWorker placed = placements.get(seed);
                if (placed != null && placed.isAlive()) {
                    existing = placed;
                    existingPlacement = unrecordedPlacements.contains(seed);
                } else {
                    workers.removeIf(candidate -> !candidate.isAlive());
                    placements.values().removeIf(candidate -> !candidate.isAlive());
                    unrecordedPlacements.retainAll(placements.keySet());
                    for (ActiveWorker candidate : workers) {
                        if (candidate.hasCapacity()) {
                            placements.put(seed, candidate);
                            unrecordedPlacements.add(seed);
                            candidate.reservedSlots++;
                            existing = candidate;
                            existingPlacement = true;
                            break;
                        }
                    }
                    if (existing == null) {
                        if (pendingSpawn != null) {
                            waitForSpawn = pendingSpawn;
                        } else {
                            leaderSpawn = new CompletableFuture<>();
                            pendingSpawn = leaderSpawn;
                        }
                    }
                }
            } finally {
                lock.unlock();
            }

            if (existing != null) {
                return existingPlacement ? recordPlacement(seed, existing, recorder) : existing;
            }
            if (waitForSpawn != null) {
                try {
                    waitForSpawn.join();
                } catch (CompletionException ignored) {
                    // Leader failed; re-evaluate under lock to retry or observe shutdown.
                }
                continue;
            }

            ActiveWorker spawned = null;
            boolean published = false;
            boolean excess = false;
            try {
                spawned = spawnWorker();
                lock.lock();
                try {
                    if (pendingSpawn == leaderSpawn) {
                        pendingSpawn = null;
                    }
                    if (closed) {
                        throw closedRefusal();
                    }
                    workers.add(spawned);
                    published = true;
                    ActiveWorker placed = placements.get(seed);
                    if (placed != null && placed.isAlive()) {
                        existing = placed;
                        existingPlacement = unrecordedPlacements.contains(seed);
                        excess = removeExcessIdle(spawned);
                    } else {
                        placements.put(seed, spawned);
                        unrecordedPlacements.add(seed);
                        spawned.reservedSlots++;
                        existing = spawned;
                        existingPlacement = true;
                    }
                } finally {
                    lock.unlock();
                }
                if (excess) {
                    spawned.process.destroy();
                }
                leaderSpawn.complete(spawned);
            } catch (RuntimeException | Error error) {
                lock.lock();
                try {
                    if (pendingSpawn == leaderSpawn) {
                        pendingSpawn = null;
                    }
                } finally {
                    lock.unlock();
                }
                if (!published && spawned != null && spawned.process.isAlive()) {
                    spawned.process.destroyForcibly();
                }
                leaderSpawn.completeExceptionally(error);
                throw error;
            }
            return existingPlacement ? recordPlacement(seed, existing, recorder) : existing;
        }
    }

    private ActiveWorker recordPlacement(RuntimeProvisionSeed seed, ActiveWorker worker,
            PlacementRecorder recorder) {
        if (durable && maxIdle != null) {
            lock.lock();
            try {
                worker.registrationGeneration++;
                worker.emptyConfirmed = false;
            } finally {
                lock.unlock();
            }
        }
        try {
            recorder.save(worker);
            lock.lock();
            try {
                unrecordedPlacements.remove(seed);
            } finally {
                lock.unlock();
            }
            return worker;
        } catch (IOException error) {
            if (maxIdle == null || !durable) {
                forget(seed, worker, false);
            }
            throw provisionFailed("Managed Runtime pool placement could not be recorded.",
                    new PlacementWriteException(error));
        }
    }

    boolean isPlacementWriteFailure(RuntimeBrokerException failure) {
        return durable && maxIdle != null && failure.getCause() instanceof PlacementWriteException;
    }

    void forgetUnstartedPlacement(RuntimeProvisionSeed seed) {
        ActiveWorker worker;
        lock.lock();
        try {
            worker = placements.get(seed);
        } finally {
            lock.unlock();
        }
        if (worker != null) {
            forget(seed, worker, false, true);
        }
    }

    void finishRetirement(RuntimeProvisionSeed seed, LocalRuntimeStore.Registration registration) {
        if (maxIdle == null) {
            return;
        }
        ActiveWorker worker;
        lock.lock();
        try {
            worker = placements.get(seed);
        } finally {
            lock.unlock();
        }
        if (worker != null && worker.matches(registration.pid(), registration.started(), registration.endpoint())) {
            forget(seed, worker, false);
        }
    }

    private void forget(RuntimeProvisionSeed seed, ActiveWorker worker, boolean refused) {
        forget(seed, worker, refused, false);
    }

    private void forget(RuntimeProvisionSeed seed, ActiveWorker worker, boolean refused, boolean confirmedEmpty) {
        lock.lock();
        try {
            if (!placements.remove(seed, worker)) {
                return;
            }
            unrecordedPlacements.remove(seed);
            worker.refused = refused;
            if (--worker.reservedSlots != 0) {
                return;
            }
            if (confirmedEmpty) {
                worker.emptyConfirmed = true;
            }
            if (refused || closed) {
                workers.remove(worker);
            } else if (!removeExcessIdle(worker)) {
                return;
            }
        } finally {
            lock.unlock();
        }
        worker.process.destroy();
    }

    private boolean removeExcessIdle(ActiveWorker worker) {
        if (maxIdle == null || !worker.idle()) {
            return false;
        }
        int idle = 0;
        for (ActiveWorker candidate : workers) {
            if (candidate.idle() && ++idle > maxIdle) {
                return workers.remove(worker);
            }
        }
        return false;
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

    void trimIdleWorker(URI endpoint) {
        trimIdleWorker(endpoint, null);
    }

    void trimIdleWorker(URI endpoint, LocalRuntimeStore.Registration registration) {
        ActiveWorker removed = null;
        lock.lock();
        try {
            for (ActiveWorker worker : workers) {
                if (worker.reservedSlots == 0 && worker.url().equals(endpoint)
                        && (registration == null || worker.matches(
                                registration.pid(), registration.started(), endpoint))
                        && (maxIdle == null || worker.idle()) && workers.remove(worker)) {
                    removed = worker;
                    break;
                }
            }
        } finally {
            lock.unlock();
        }
        if (removed != null) {
            removed.process.destroy();
        }
    }

    void unregisterContext(RuntimeLease lease, RuntimeProvisionSeed seed) {
        unregisterContext(lease.getEndpoint(), seed, null);
    }

    void unregisterContext(URI endpoint, RuntimeProvisionSeed seed, LocalRuntimeStore.Registration registration) {
        // A retry may follow a successful unregister whose RETIRED write failed.
        ActiveWorker worker;
        long generation;
        lock.lock();
        try {
            worker = workers.stream().filter(candidate -> candidate.url().equals(endpoint)
                    && (registration == null || candidate.matches(registration.pid(), registration.started(), endpoint)))
                    .findFirst().orElseThrow(() -> stopUnconfirmed(null));
            if (maxIdle != null && placements.get(seed) != worker) {
                // A REGISTERED rename can survive a failed directory sync before the register RPC.
                if (registration == null || placements.putIfAbsent(seed, worker) != null) {
                    throw stopUnconfirmed(null);
                }
                worker.reservedSlots++;
            }
            generation = worker.registrationGeneration;
        } finally {
            lock.unlock();
        }
        try {
            if (worker.isAlive()) {
                int remaining = confirmUnregister(postControl(worker, UNREGISTER_PATH, unregisterPayload(seed)), seed);
                if (maxIdle != null && remaining == 0) {
                    lock.lock();
                    try {
                        // Sibling unregister replies can arrive out of order, but a new registration invalidates zero.
                        if (generation == worker.registrationGeneration) {
                            worker.emptyConfirmed = true;
                        }
                    } finally {
                        lock.unlock();
                    }
                }
            }
        } catch (IOException error) {
            if (worker.isAlive()) {
                throw stopUnconfirmed(error);
            }
        }
        if (!durable || maxIdle == null) {
            forget(seed, worker, false);
        }
    }

    static void retireDetached(LocalRuntimeStore.Registration registration,
            RuntimeProvisionSeed seed, List<byte[]> keys) {
        Map<String, Object> payload = unregisterPayload(seed);
        payload.put("closeIfEmpty", true);
        try (HttpClient client = newClient()) {
            for (byte[] key : keys) {
                String token = controlToken(key, registration.pid(), registration.started());
                ControlResponse response = postControl(client, registration.endpoint(), token, UNREGISTER_PATH, payload);
                if (response.status() != 401) {
                    confirmUnregister(response, seed);
                    return;
                }
            }
        } catch (IOException error) {
            throw stopUnconfirmed(error);
        }
        throw stopUnconfirmed(null);
    }

    private static int confirmUnregister(ControlResponse response, RuntimeProvisionSeed seed) {
        if (response.status() != 200) {
            throw stopUnconfirmed(null);
        }
        Map<String, Object> parsed = JsonCodec.parseObject(response.body(), "Managed Runtime pool unregister response");
        Long remaining = BrokerValues.exactLong(parsed.get("remainingContexts"));
        if (!Long.valueOf(1L).equals(BrokerValues.exactLong(parsed.get("protocolVersion")))
                || !Boolean.TRUE.equals(parsed.get("stopped"))
                || !seed.getProvisionalRuntimeId().equals(parsed.get("runtimeInstanceId"))
                || !seed.getGatewayIncarnation().equals(parsed.get("runtimeIncarnation"))
                || !seed.getLeaseId().equals(parsed.get("leaseId"))
                || !Long.valueOf(seed.getEpoch()).equals(BrokerValues.exactLong(parsed.get("epoch")))
                || remaining == null || remaining < 0 || remaining > MAX_SLOTS_PER_WORKER) {
            throw stopUnconfirmed(null);
        }
        return remaining.intValue();
    }

    private static RuntimeBrokerException stopUnconfirmed(Throwable cause) {
        return new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                "Pooled worker context unregister was not confirmed.", true, cause);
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

    void unregisterContextBestEffort(URI endpoint, RuntimeProvisionSeed seed) {
        try {
            unregisterContext(endpoint, seed, null);
        } catch (RuntimeException ignored) {
            // Retain an uncertain placement so the next retry cannot switch workers.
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
        CompletableFuture<ActiveWorker> inFlight;
        List<Process> processes;
        lock.lock();
        try {
            closed = true;
            inFlight = pendingSpawn;
            pendingSpawn = null;
            Map<ActiveWorker, Integer> unrecorded = new HashMap<>();
            for (RuntimeProvisionSeed seed : unrecordedPlacements) {
                ActiveWorker worker = placements.get(seed);
                if (worker != null) {
                    unrecorded.merge(worker, 1, Integer::sum);
                }
            }
            processes = workers.stream()
                    .filter(ActiveWorker::isAlive)
                    .filter(worker -> !durable || worker.reservedSlots <= unrecorded.getOrDefault(worker, 0))
                    .map(ActiveWorker::process)
                    .toList();
            workers.clear();
            placements.entrySet().removeIf(entry -> !durable
                    || entry.getValue().reservedSlots <= unrecorded.getOrDefault(entry.getValue(), 0)
                    || !entry.getValue().isAlive());
            unrecordedPlacements.retainAll(placements.keySet());
        } finally {
            lock.unlock();
        }
        if (inFlight != null) {
            inFlight.completeExceptionally(closedRefusal());
        }
        return processes;
    }

    private ActiveWorker spawnWorker() {
        String workerId = UUID.randomUUID().toString();
        String incarnation = UUID.randomUUID().toString();
        if (durable) {
            return spawnDurableWorker(workerId, incarnation);
        }
        String token = randomToken();
        return spawnEphemeralWorker(workerId, incarnation, token, boot(workerId, incarnation, token));
    }

    private static byte[] boot(String workerId, String incarnation, String token) {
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
        return encoded;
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

    private ActiveWorker spawnDurableWorker(String workerId, String incarnation) {
        ProcessBuilder builder = processFactory.get();
        Path readyFile = null;
        Process process = null;
        boolean adopted = false;
        try {
            readyFile = createReadyFile();
            process = builder.redirectOutput(readyFile.toFile()).start();
            String started = LocalRuntimeStore.startIdentity(process.toHandle());
            if (started == null) {
                throw provisionFailed("Managed Runtime pool worker exited before startup completed.", null);
            }
            String token = recoveryKeys.isEmpty() ? randomToken()
                    : controlToken(recoveryKeys.getFirst(), process.pid(), started);
            try (var input = process.getOutputStream()) {
                input.write(boot(workerId, incarnation, token));
            }
            byte[] readyBytes = waitForReadyFile(process, readyFile);
            URI url = parsePoolReady(readyBytes, workerId, incarnation);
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
        Long count = BrokerValues.exactLong(parsed.get("contextCount"));
        if (count == null || count < 1 || count > MAX_SLOTS_PER_WORKER) {
            throw provisionFailed("Managed Runtime pool context count is invalid.", null);
        }
    }

    private ControlResponse postControl(ActiveWorker worker, String path,
            Map<String, Object> payload) throws IOException {
        return postControl(client, worker.url(), worker.token(), path, payload);
    }

    private static ControlResponse postControl(HttpClient client, URI endpoint, String token,
            String path, Map<String, Object> payload) throws IOException {
        byte[] encoded = JsonCodec.encode(payload);
        HttpRequest request = HttpRequest.newBuilder(endpoint.resolve(path))
                .timeout(REQUEST_TIMEOUT)
                .header("Authorization", "Bearer " + token)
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

    private static String controlToken(byte[] key, long pid, String started) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
                new HmacUtils(HmacAlgorithms.HMAC_SHA_256, key).hmac(pid + ":" + started));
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

    private static final class SeedLock {
        private final ReentrantLock lock = new ReentrantLock();
        private int waiters;
    }

    private record ControlResponse(int status, byte[] body) {}

    private static final class PlacementWriteException extends IOException {
        PlacementWriteException(IOException cause) {
            super(cause);
        }
    }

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
        int reservedSlots;
        boolean refused;
        long registrationGeneration;
        boolean emptyConfirmed = true;

        boolean idle() {
            return reservedSlots == 0 && emptyConfirmed && isAlive();
        }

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
            return !refused && reservedSlots < MAX_SLOTS_PER_WORKER;
        }

        boolean matches(long candidatePid, String candidateStarted, URI candidateEndpoint) {
            return pid == candidatePid
                    && started != null && started.equals(candidateStarted)
                    && url.equals(candidateEndpoint);
        }
    }
}
