package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.OperatorRuntimeRecovery;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Starts the merged attestation worker over stdin and returns a lease only
 * after that process attests as the same identity.
 */
public final class LocalProcessRuntimeProvisioner
        implements OperatorRuntimeRecovery, com.alibaba.qwen.code.runtimebroker.spi.ConfinedWorkspaceHandbackVerifier {
    public static final String KIND = "local-process";
    public static final Duration READY_TIMEOUT = Duration.ofSeconds(30);
    private static final Duration GRACE_BEFORE_FORCE = Duration.ofSeconds(5);
    private static final long[] DURABLE_READY_POLL_MS = {5L, 10L, 20L, 50L};
    private static final long[] STOP_POLL_MS = {5L, 10L, 25L};
    private static final int READY_RECORD_LIMIT = 32 * 1024;
    private static final int MAXIMUM_OPERATIONS = 16;
    private static final int MAXIMUM_PROBES = 64;
    // Each live ephemeral worker keeps a blocking stdout pipe reader open for its
    // lifetime. On JDK 21 Process.PipeInputStream performs blocking native read(2)
    // that occupies a virtual-thread carrier (compensating up to maxPoolSize), so
    // isolating readers on a dedicated bounded platform pool prevents silent workers
    // from exhausting carriers shared with CoordinationScheduler while raising the
    // effective per-host ephemeral worker ceiling from 64 to 256 with fail-closed
    // 503 runtime_local_capacity backpressure before spawn (0 idle threads, 60s TTL).
    private static final int MAXIMUM_READERS = 256;
    private static final int MAXIMUM_STOPS = 4;
    private static final Pattern CAPABILITY_DIGEST =
            Pattern.compile("sha256:[0-9a-f]{64}");
    private static final SecureRandom RANDOM = new SecureRandom();
    // Workers run model-directed tools. The control plane's own settings,
    // its credentials among them, stay out of their environment, and so do
    // the Hosted Harness's Broker URL and token and the OTLP collector
    // credentials; Spring also binds lower-case variable names.
    private static final List<String> CONTROL_PLANE_ENV_PREFIXES = List.of("QWEN_MANAGED_AGENT_",
            "QWEN_MANAGEDAGENT_", "QWEN_MANAGED_RUNTIME_BROKER_", "SPRING_", "OSS_", "OTEL_");

    private final String ownerDomain = UUID.randomUUID().toString();
    private final List<String> command;
    private final Path workingDirectory;
    private final HttpRuntimeTransport transport;
    private final Function<RuntimeScope, String> storageResolver;
    private final LocalRuntimeStore store;
    private final boolean trustedRebootRecovery;
    private String managedExtensionCacheDirectory;
    private String managedExtensionCgroupRoot;
    private boolean physicalWorkerPoolEnabled;
    private LocalPhysicalWorkerPool physicalWorkerPool;
    private static final long QUEUE_WAIT_NANOS = TimeUnit.SECONDS.toNanos(5);
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(MAXIMUM_OPERATIONS, MAXIMUM_OPERATIONS,
            60, TimeUnit.SECONDS, new ArrayBlockingQueue<>(MAXIMUM_OPERATIONS),
            Thread.ofPlatform().daemon().name("runtime-provisioner-", 0).factory());
    private final ScheduledThreadPoolExecutor expiry = new ScheduledThreadPoolExecutor(1,
            Thread.ofPlatform().daemon().name("runtime-admission-", 0).factory());
    private final ExecutorService probes = pool("runtime-probe-", MAXIMUM_PROBES);
    private final ExecutorService readers = pool("runtime-ready-", MAXIMUM_READERS);
    private final ExecutorService stops = pool("runtime-stop-", MAXIMUM_STOPS);
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private final ConcurrentMap<List<Object>, OwnedProcess> owned =
            new ConcurrentHashMap<>();
    // Tombstones need only equality: store the SHA-256 of the canonical
    // identity encoding rather than the lease material itself.
    private static final int MAX_ISSUED_TOMBSTONES = 16_384;
    private final java.util.LinkedHashSet<String> issued = new java.util.LinkedHashSet<>();
    // A reaped worker's facts (pid), keyed by the same digest so no lease
    // material is retained: observe() is a read callers may discard, so the
    // NOT_FOUND verdict must stay reproducible after the entry is gone.
    private final ConcurrentMap<String, Long> reaped =
            new ConcurrentHashMap<>();
    // Workers the exit hook and close() must see that `owned` does not
    // cover: one still in its ready handshake (spawned, not yet issued —
    // that can take READY_TIMEOUT), and one already released but inside its
    // grace window (no longer owned, its escalation running on a daemon
    // thread that dies with the JVM).
    private final Set<OwnedProcess> starting = ConcurrentHashMap.newKeySet();
    // Serialize spawn-and-register, and the release-side move out of
    // `owned`, against the exit snapshot, so a worker can never exist unseen
    // by terminateAll.
    private final ReentrantLock lifecycle = new ReentrantLock();
    private volatile boolean terminated;
    private volatile boolean applyDefaultNodeHeapLimit;
    private final Thread exitHook;
    private volatile LocalWarmWorkerPool warmPool;

    private static ExecutorService pool(String name, int maximum) {
        return new ThreadPoolExecutor(0, maximum, 60, TimeUnit.SECONDS,
                new SynchronousQueue<>(), Thread.ofPlatform().daemon().name(name, 0).factory(),
                new ThreadPoolExecutor.AbortPolicy());
    }

    @Override
    public void configureTracer(ManagedTracer value) {
        ManagedTracer resolved = value == null ? ManagedTracer.NOOP : value;
        this.tracer = resolved;
        this.transport.withTracer(resolved);
    }

    private <T> CompletionStage<T> submit(Supplier<T> operation) {
        var task = new Startup<>(tracer.wrap(operation));
        try {
            executor.execute(task);
        } catch (RejectedExecutionException rejected) {
            if (terminated) {
                // Keep the closed guard's refusal for callers racing close().
                return CompletableFuture.failedFuture(failed(
                        "Managed Runtime provisioner is closed."));
            }
            return CompletableFuture.failedFuture(capacity(
                    "Managed Runtime provisioner is at capacity or closed.", rejected));
        }
        if (executor.getQueue().contains(task)) {
            try {
                var timeout = expiry.schedule(() -> {
                    // Only the owner of a still-queued task can report pre-start refusal.
                    if (executor.remove(task)) {
                        task.refuse();
                    }
                }, task.deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
                task.result.whenComplete((value, error) -> {
                    timeout.cancel(false);
                    if (error != null) {
                        executor.remove(task);
                    }
                });
            } catch (RejectedExecutionException closed) {
                // close drains the startup queue before shutting down expiry.
            }
        }
        return task.result;
    }

    private final class Startup<T> implements Runnable {
        private final long deadline = System.nanoTime() + QUEUE_WAIT_NANOS;
        private final CompletableFuture<T> result = new CompletableFuture<>();
        private final Supplier<T> operation;

        Startup(Supplier<T> operation) {
            this.operation = operation;
        }

        @Override
        public void run() {
            if (executor.isShutdown() || deadline - System.nanoTime() <= 0) {
                refuse();
            } else {
                result.completeAsync(operation, Runnable::run);
            }
        }

        void refuse() {
            // Completing a stage runs dependent callbacks inline, including Broker JDBC work.
            // Keep that work off both the expiry timer and the queue-draining close thread.
            Thread.ofVirtual().name("runtime-startup-refusal").start(() -> result.completeExceptionally(
                    capacity("Managed Runtime provisioner is at capacity or closed.",
                            new RejectedExecutionException("Local Runtime startup expired or closed"))));
        }
    }

    private <T> CompletionStage<T> submitProbe(Supplier<T> operation) {
        return submit(probes, operation);
    }

    private <T> CompletionStage<T> submit(ExecutorService pool, Supplier<T> operation) {
        try {
            return CompletableFuture.supplyAsync(tracer.wrap(operation), pool);
        } catch (RejectedExecutionException rejected) {
            return CompletableFuture.failedFuture(capacity(
                    "Managed Runtime provisioner is at capacity or closed.", rejected));
        }
    }

    public LocalProcessRuntimeProvisioner(List<String> command,
            Path workingDirectory, HttpRuntimeTransport transport) {
        this(command, workingDirectory, transport, null);
    }

    /** The optional resolver must come from trusted storage configuration. */
    public LocalProcessRuntimeProvisioner(List<String> command,
            Path workingDirectory, HttpRuntimeTransport transport,
            Function<RuntimeScope, String> storageResolver) {
        this(command, workingDirectory, transport, storageResolver, null);
    }

    public static LocalProcessRuntimeProvisioner durable(List<String> command,
            Path stateDirectory, HttpRuntimeTransport transport) {
        return durable(command, stateDirectory, transport, false);
    }

    public static LocalProcessRuntimeProvisioner durable(List<String> command,
            Path stateDirectory, HttpRuntimeTransport transport, boolean trustedRebootRecovery) {
        return durable(command, stateDirectory, transport, trustedRebootRecovery, null);
    }

    static LocalProcessRuntimeProvisioner durable(List<String> command, Path stateDirectory,
            HttpRuntimeTransport transport, boolean trustedRebootRecovery, Path cgroupRoot) {
        return durable(command, stateDirectory, transport, trustedRebootRecovery, cgroupRoot, null);
    }

    static LocalProcessRuntimeProvisioner durable(List<String> command, Path stateDirectory,
            HttpRuntimeTransport transport, boolean trustedRebootRecovery, Path cgroupRoot, Path privateRootfs) {
        LocalRuntimeStore.HostIdentity identity = LocalRuntimeStore.HostIdentity.current();
        var store = new LocalRuntimeStore(stateDirectory, identity, cgroupRoot, privateRootfs);
        if (privateRootfs != null) {
            transport.withPrivateRoot(store::currentPrivateRoot);
        }
        return new LocalProcessRuntimeProvisioner(command, stateDirectory, transport, null, store, trustedRebootRecovery);
    }

    LocalProcessRuntimeProvisioner(List<String> command, Path workingDirectory,
            HttpRuntimeTransport transport, Function<RuntimeScope, String> storageResolver, LocalRuntimeStore store) {
        this(command, workingDirectory, transport, storageResolver, store, false);
    }

    LocalProcessRuntimeProvisioner(List<String> command, Path workingDirectory,
            HttpRuntimeTransport transport, Function<RuntimeScope, String> storageResolver, LocalRuntimeStore store,
            boolean trustedRebootRecovery) {
        if (command == null || command.isEmpty() || workingDirectory == null
                || transport == null) {
            throw new IllegalArgumentException(
                    "worker command, directory, and transport are required");
        }
        executor.allowCoreThreadTimeOut(true);
        expiry.setRemoveOnCancelPolicy(true);
        this.command = List.copyOf(command);
        this.workingDirectory = workingDirectory;
        this.transport = transport;
        this.storageResolver = storageResolver;
        this.store = store;
        this.trustedRebootRecovery = trustedRebootRecovery;
        // Non-durable workers have no recovery path, so a Broker exit must
        // not strand them.
        exitHook = store == null ? registerExitHook() : null;
    }

    public LocalProcessRuntimeProvisioner withManagedExtensionCacheDirectory(String directory, String cgroupRoot) {
        if (directory == null || !Path.of(directory).isAbsolute()) {
            throw new IllegalArgumentException("Extension cache must be absolute");
        }
        this.managedExtensionCacheDirectory = directory;
        this.managedExtensionCgroupRoot = cgroupRoot;
        transport.withManagedExtensionCacheDirectory(directory, cgroupRoot);
        return this;
    }

    public LocalProcessRuntimeProvisioner withPhysicalWorkerPool(boolean enabled) {
        lifecycle.lock();
        try {
            if (enabled && store != null && store.hasConfinement()) {
                throw new IllegalArgumentException(
                        "physical-worker-pool-enabled cannot be combined with cgroup-root or private-rootfs confinement.");
            }
            if (enabled && managedExtensionCacheDirectory != null) {
                throw new IllegalArgumentException(
                        "physical-worker-pool-enabled cannot be combined with managed-extension execution.");
            }
            if (enabled && physicalWorkerPool == null) {
                physicalWorkerPool = new LocalPhysicalWorkerPool(
                        () -> workerProcess(true), workingDirectory, store != null, readers);
            }
            physicalWorkerPoolEnabled = enabled;
        } finally {
            lifecycle.unlock();
        }
        return this;
    }

    private boolean usesPhysicalWorkerPool(RuntimeProvisionRequest request) {
        return physicalWorkerPoolEnabled
                && physicalWorkerPool != null
                && request != null
                && request.isManagedContext()
                && !WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                && !WorkspaceExecutionProfile.isConfined(request.getScope().getCapabilityDigest())
                && managedExtensionCacheDirectory == null
                && (store == null || !store.hasConfinement());
    }

    public LocalProcessRuntimeProvisioner withDefaultNodeHeapLimit(boolean enabled) {
        this.applyDefaultNodeHeapLimit = enabled;
        return this;
    }

    /**
     * Enables a bounded pool of anonymous {@code --standby} workers for
     * non-durable provisioning. Durable mode ({@code store != null}) always
     * bypasses the pool because it requires per-resource stdout file
     * redirection and optional pre-spawn Linux cgroup enrollment.
     */
    public LocalProcessRuntimeProvisioner withWarmPoolSize(int poolSize) {
        if (poolSize < 0 || poolSize > LocalWarmWorkerPool.MAX_POOL_SIZE) {
            throw new IllegalArgumentException("Warm worker pool size must be between 0 and "
                    + LocalWarmWorkerPool.MAX_POOL_SIZE);
        }
        if (store != null) {
            return this;
        }
        if (poolSize == 0) {
            return installWarmPool(null);
        }
        return installWarmPool(new LocalWarmWorkerPool(this::workerProcess, poolSize));
    }

    int warmPoolReadyCount() {
        LocalWarmWorkerPool pool = this.warmPool;
        return pool == null ? 0 : pool.readyCount();
    }

    private LocalProcessRuntimeProvisioner installWarmPool(LocalWarmWorkerPool pool) {
        LocalWarmWorkerPool previous;
        lifecycle.lock();
        try {
            if (terminated) {
                if (pool != null) {
                    pool.close();
                }
                throw new IllegalStateException("Managed Runtime provisioner is closed.");
            }
            previous = this.warmPool;
            this.warmPool = pool;
        } finally {
            lifecycle.unlock();
        }
        if (previous != null && previous != pool) {
            previous.close();
        }
        return this;
    }
    private Thread registerExitHook() {
        Thread hook = new Thread(this::terminateAll, "runtime-provisioner-exit");
        Runtime.getRuntime().addShutdownHook(hook);
        return hook;
    }

    private void terminateAll() {
        List<Process> all;
        LocalPhysicalWorkerPool pool;
        lifecycle.lock();
        try {
            terminated = true;
            all = new ArrayList<>(starting.size() + owned.size() + 1);
            for (OwnedProcess process : starting) {
                all.add(process.process);
            }
            for (OwnedProcess process : owned.values()) {
                if (process.process != null && !process.pooled) {
                    all.add(process.process);
                }
            }
            pool = physicalWorkerPool;
        } finally {
            lifecycle.unlock();
        }
        if (pool != null) {
            all.addAll(pool.snapshotProcessesAndClose());
        }
        all.forEach(Process::destroy);
        forceAllAfterGrace(all);
    }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope,
            String isolationKey) {
        return storageResolver == null
                ? OperatorRuntimeRecovery.super.createRequest(scope, isolationKey)
                : new RuntimeProvisionRequest(scope, isolationKey, kind(),
                        ManagedContextProtocol.storageId(storageResolver.apply(scope)));
    }

    @Override
    public String kind() {
        return KIND;
    }

    @Override
    public CompletionStage<RuntimeLease> provision(
            RuntimeProvisionRequest request) {
        return submit(() -> start(request, null).lease());
    }

    @Override
    public CompletionStage<RuntimeLease> provision(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (seed == null) {
            throw new IllegalArgumentException("seed is required");
        }
        return submit(() -> start(request, seed).lease());
    }

    @Override
    public CompletionStage<ProvisionedRuntime> provisionAttested(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (seed == null) {
            throw new IllegalArgumentException("seed is required");
        }
        return submit(() -> start(request, seed));
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle knownHandle) {
        if (store != null) {
            return submit(() -> store.locked(request, seed, knownHandle, true,
                    (resource, registration) -> registration.handle()));
        }
        if (WorkspaceExecutionProfile.isConfined(request.getScope().getCapabilityDigest())) {
            return CompletableFuture.failedFuture(WorkspaceExecutionProfile.confinementUnavailable());
        }
        if (knownHandle != null) {
            if (!KIND.equals(knownHandle.getKind())
                    || knownHandle.getVersion() != 1) {
                CompletableFuture<RuntimeResourceHandle> failed =
                        new CompletableFuture<>();
                failed.completeExceptionally(new RuntimeBrokerException(409,
                        "runtime_broker_resource_conflict",
                        "Managed Runtime resource identity conflicts.",
                        false));
                return failed;
            }
            return CompletableFuture.completedFuture(knownHandle);
        }
        return CompletableFuture.completedFuture(new RuntimeResourceHandle(
                KIND, 1, Map.of("provider", KIND)));
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return store != null && LocalRuntimeStore.supported(handle);
    }

    /** Local operator attestation requires the exact registered worker to be gone. */
    @Override
    public RuntimeObservation attestOperatorStop(RuntimeBindingRecord binding, String recoveryId) {
        if (store == null || binding == null || !binding.getRequest().isManagedContext()
                || !LocalRuntimeStore.supported(binding.getResourceHandle())
                || binding.getProvisionSeed() == null || binding.getLease() == null
                || recoveryId == null || !recoveryId.matches("[0-9a-f-]{36}")) {
            throw LocalRuntimeStore.blocked();
        }
        return store.locked(binding.getRequest(), binding.getProvisionSeed(),
                binding.getResourceHandle(), false, (resource, registration) -> {
                    boolean sameBoot = store.sameBoot(registration);
                    boolean processStopped = sameBoot && registration.processAbsent();
                    boolean pooledSlotFenced = registration.pooled() && sameBoot
                            && isPooledSlotFenced(binding, registration);
                    if ((!sameBoot && !store.rebooted(registration))
                            || (registration.state() != LocalRuntimeStore.State.READY
                                    && registration.state() != LocalRuntimeStore.State.RETIRED)
                            || (sameBoot && !processStopped && !pooledSlotFenced)) {
                        throw LocalRuntimeStore.blocked();
                    }
                    if (registration.state() != LocalRuntimeStore.State.RETIRED) {
                        if (sameBoot && RuntimeProviderKinds.isLocalProcessCgroup(registration.handle())) {
                            var unit = LinuxRuntimeCgroup.saved(registration.handle());
                            if (!unit.empty()) {
                                throw LocalRuntimeStore.blocked();
                            }
                            recordCgroupStop(resource, registration, unit);
                        } else {
                            resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                        }
                    }
                    RuntimeProvisionSeed seed = binding.getProvisionSeed();
                    RuntimeResourceHandle handle = binding.getResourceHandle();
                    return RuntimeObservation.notFound(
                            binding.getLossEvidence() == null
                                    ? localEvidence(seed, handle,
                                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                                            "registered-process-exit")
                                    : binding.getLossEvidence(),
                            localEvidence(seed, handle,
                                    RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                                    "operator-attested:" + recoveryId));
                });
    }

    private boolean isPooledSlotFenced(RuntimeBindingRecord binding, LocalRuntimeStore.Registration registration) {
        if (registration.state() == LocalRuntimeStore.State.RETIRED) {
            return true;
        }
        if (binding.getLease() == null) {
            return false;
        }
        try {
            transport.attest(binding.getLease(), binding.getRequest(), binding.getProvisionSeed())
                    .toCompletableFuture().get(15, TimeUnit.SECONDS);
            return false;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw LocalRuntimeStore.blocked();
        } catch (ExecutionException | TimeoutException error) {
            Throwable cause = error;
            for (int depth = 0; depth < 4 && cause != null; depth++) {
                if (cause instanceof RuntimeBrokerException brokerError
                        && "managed_runtime_unauthorized".equals(brokerError.getCode())) {
                    return true;
                }
                cause = cause.getCause();
            }
            return false;
        }
    }

    /** Read-only preflight of the original durable registration. */
    @Override
    public void verifyOperatorRegistration(RuntimeBindingRecord binding) {
        if (store == null || binding == null || !binding.getRequest().isManagedContext()
                || !LocalRuntimeStore.supported(binding.getResourceHandle())
                || binding.getProvisionSeed() == null || binding.getLease() == null) {
            throw LocalRuntimeStore.blocked();
        }
        store.locked(binding.getRequest(), binding.getProvisionSeed(),
                binding.getResourceHandle(), false, (resource, registration) -> {
                    if ((!store.sameBoot(registration) && !store.rebooted(registration))
                            || (registration.state() != LocalRuntimeStore.State.READY
                                    && registration.state() != LocalRuntimeStore.State.RETIRED)) {
                        throw LocalRuntimeStore.blocked();
                    }
                    return null;
                });
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return submitProbe(() -> observe(request, seed, handle, lastLease));
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        return submitProbe(() -> {
            attestOwned(request, lease);
            return null;
        });
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        return isUsable(lease);
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        if (store == null) {
            try {
                stop(lease);
            } catch (RuntimeException error) {
                return CompletableFuture.failedFuture(error);
            }
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public boolean supportsDrainedStop() {
        return store != null;
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        // The Broker commits the handle before launch; its drain claim fences late startup.
        boolean createIntent = binding.getResourceHandle() == null && binding.getLease() == null
                && binding.getAttestationGeneration() == 0;
        if (!createIntent && WorkspaceExecutionProfile.isConfined(binding.getRequest().getScope().getCapabilityDigest())
                && !RuntimeProviderKinds.isLocalProcessCgroup(binding.getResourceHandle())) {
            return CompletableFuture.failedFuture(LocalRuntimeStore.blocked());
        }
        if (store == null || !binding.isDrainRequested() || !binding.getRequest().isManagedContext()
                || !(WorkspaceExecutionProfile.admitsIsolationClass(binding.getRequest().getScope().getIsolationClass())
                        || HarnessOwnership.sharesRuntimeSessions(binding.getRequest()))
                || !WorkspaceExecutionProfile.admitsCapabilityDigest(binding.getRequest().getScope().getCapabilityDigest())
                || binding.getProvisionSeed() == null) {
            return OperatorRuntimeRecovery.super.stopDrained(binding);
        }
        return submitProbe(() -> store.locked(binding.getRequest(),
                binding.getProvisionSeed(), binding.getResourceHandle(), createIntent, (resource, registration) -> {
                boolean originalBootStopped = trustedRebootRecovery && store.rebooted(registration);
                if (!originalBootStopped && (!store.sameBoot(registration)
                        || registration.state() == LocalRuntimeStore.State.LAUNCHING
                        || registration.pid() == 0 && registration.state() != LocalRuntimeStore.State.INTENT
                                && registration.state() != LocalRuntimeStore.State.RETIRING
                                && registration.state() != LocalRuntimeStore.State.RETIRED)) {
                    throw LocalRuntimeStore.blocked();
                }
                boolean neverStarted = registration.pid() == 0;
                if (RuntimeProviderKinds.isLocalProcessCgroup(registration.handle())) {
                    if (createIntent && !neverStarted) {
                        throw LocalRuntimeStore.blocked();
                    }
                    stopCgroup(resource, registration, originalBootStopped);
                    return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                            binding.getProvisionSeed().getProvisionRequestId(), registration.handle(), Instant.now());
                }
                var worker = originalBootStopped ? null : registration.process();
                if (!originalBootStopped && !neverStarted && worker == null && !registration.processAbsent()) {
                    throw LocalRuntimeStore.blocked();
                }
                boolean extended = ManagedExtensionExecutionProfile.admits(binding.getRequest().getScope().getCapabilityDigest());
                String mode = extended ? ManagedExtensionExecutionProfile.mode(binding.getRequest().getScope().getCapabilityDigest()) : null;
                String proofScope = extended ? ("linux-cgroup".equals(mode) ? "process_tree" : "process_group") : null;
                if (extended && !neverStarted && !originalBootStopped) {
                    if (binding.getLease() == null || worker == null) {
                        throw LocalRuntimeStore.blocked();
                    }
                    String retirementId = UUID.nameUUIDFromBytes(("managed-extension-retire/1:" + binding.getBindingId() + ":" + binding.getGeneration()).getBytes(StandardCharsets.UTF_8)).toString();
                    Map<String, Object> proof = transport.extensionStop(binding.getLease(), retirementId).toCompletableFuture().join();
                    if (!proof.keySet().equals(Set.of("protocolVersion", "retirementId", "executionMode", "scope", "state", "runtimeInstanceId", "runtimeIncarnation", "leaseId", "epoch"))
                            || BrokerValues.exactLong(proof.get("protocolVersion")) != 1
                            || !retirementId.equals(proof.get("retirementId")) || !mode.equals(proof.get("executionMode")) || !proofScope.equals(proof.get("scope"))
                            || !"stopped".equals(proof.get("state")) || !binding.getLease().getRuntimeInstanceId().equals(proof.get("runtimeInstanceId"))
                            || !binding.getProvisionSeed().getGatewayIncarnation().equals(proof.get("runtimeIncarnation"))
                            || !binding.getLease().getLeaseId().equals(proof.get("leaseId")) || BrokerValues.exactLong(proof.get("epoch")) != binding.getLease().getEpoch()) {
                        throw LocalRuntimeStore.blocked();
                    }
                }
                boolean pooledActive = !originalBootStopped && !neverStarted
                        && physicalWorkerPool != null
                        && physicalWorkerPool.matchesActiveWorker(
                                registration.pid(), registration.started(), registration.endpoint());
                if (pooledActive) {
                    physicalWorkerPool.unregisterContext(registration.endpoint(), binding.getProvisionSeed());
                    RuntimeProvisionSeed seed = binding.getProvisionSeed();
                    owned.remove(List.of(seed.getProvisionalRuntimeId(), registration.endpoint(),
                            seed.getLeaseId(), seed.getEpoch(), seed.getToken()));
                    resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                    return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                            binding.getProvisionSeed().getProvisionRequestId(), registration.handle(),
                            Instant.now(), mode, proofScope);
                }
                boolean pooledSlot = registration.pooled() || pooledActive;
                if (pooledSlot) {
                    // A pooled physical process may host sibling Workspace slots; never
                    // terminate its OS PID from a single binding's drain.
                    if (registration.state() == LocalRuntimeStore.State.RETIRED
                            || neverStarted || originalBootStopped || registration.processAbsent()) {
                        if (registration.state() != LocalRuntimeStore.State.RETIRED) {
                            resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                        }
                        RuntimeProvisionSeed seed = binding.getProvisionSeed();
                        if (registration.endpoint() != null) {
                            owned.remove(List.of(seed.getProvisionalRuntimeId(), registration.endpoint(),
                                    seed.getLeaseId(), seed.getEpoch(), seed.getToken()));
                        }
                        return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                                binding.getProvisionSeed().getProvisionRequestId(), registration.handle(),
                                Instant.now(), mode, proofScope);
                    }
                    throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                            "Shared Runtime pool worker is alive but not controlled by this Broker instance.",
                            true);
                }
                resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                if (worker != null) {
                    worker.destroy();
                    waitForStop(registration, 5);
                    worker = registration.process();
                    if (worker != null) {
                        worker.destroyForcibly();
                        waitForStop(registration, 5);
                    }
                }
                if (!originalBootStopped && !neverStarted && !registration.processAbsent()) {
                    throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                            "Original worker has not stopped.", true);
                }
                return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                        binding.getProvisionSeed().getProvisionRequestId(), registration.handle(), Instant.now(), mode, proofScope);
            }));
    }

    private static void stopCgroup(LocalRuntimeStore.Resource resource, LocalRuntimeStore.Registration registration,
            boolean rebooted) throws IOException {
        if (registration.state() == LocalRuntimeStore.State.RETIRED) {
            if (!rebooted) {
                LinuxRuntimeCgroup.saved(registration.handle()).removeEmpty();
            }
            return;
        }
        if (rebooted) {
            resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
            return;
        }
        var unit = LinuxRuntimeCgroup.saved(registration.handle());
        try {
            unit.killAndWait(GRACE_BEFORE_FORCE);
            if (registration.pid() != 0) {
                waitForStop(registration, 5);
                if (!registration.processAbsent()) {
                    throw new IOException("The original Runtime PID still exists.");
                }
            }
        } catch (IOException failure) {
            throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                    "Original Runtime cgroup stop could not be verified.", true, failure);
        }
        recordCgroupStop(resource, registration, unit);
    }

    private static void recordCgroupStop(LocalRuntimeStore.Resource resource,
            LocalRuntimeStore.Registration registration, LinuxRuntimeCgroup unit) throws IOException {
        resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
        unit.removeEmpty();
    }

    private static void waitForStop(LocalRuntimeStore.Registration registration, int seconds) {
        long until = System.nanoTime() + Duration.ofSeconds(seconds).toNanos();
        int attempt = 0;
        while (!registration.processAbsent()) {
            long remainingNanos = until - System.nanoTime();
            if (remainingNanos <= 0L) {
                break;
            }
            long delayMs = pollDelayMillis(STOP_POLL_MS, attempt++);
            long sleepMs = Math.min(delayMs, Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos)));
            try {
                Thread.sleep(sleepMs);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new RuntimeBrokerException(503, "workspace_close_stop_unconfirmed",
                        "Worker stop was interrupted.", true, error);
            }
        }
    }

    private static long pollDelayMillis(long[] schedule, int attempt) {
        return schedule[Math.min(attempt, schedule.length - 1)];
    }

    @Override
    public boolean isUsable(RuntimeLease lease) {
        OwnedProcess process = owned.get(ownershipKey(lease));
        return process != null && process.alive();
    }

    void stop(RuntimeLease lease) {
        List<Object> key = ownershipKey(lease);
        OwnedProcess current;
        lifecycle.lock();
        try {
            current = owned.get(key);
        } finally {
            lifecycle.unlock();
        }
        if (current != null && current.pooled) {
            LocalPhysicalWorkerPool pool = physicalWorkerPool;
            if (pool != null && !terminated) {
                pool.unregisterContext(lease, current.seed);
            }
            lifecycle.lock();
            try {
                if (owned.get(key) == current) {
                    owned.remove(key);
                    reaped.remove(tombstone(key));
                }
            } finally {
                lifecycle.unlock();
            }
            return;
        }

        OwnedProcess process;
        lifecycle.lock();
        try {
            // Move the worker from owned to starting under the same lock
            // terminateAll() snapshots with, so an exit can never find it in
            // neither set. Once terminated, that snapshot already covered it.
            // Like spawn-and-register in start(), this is structural: the
            // window it closes is inside the lock, so no test can reach the
            // interleaving from outside it.
            process = owned.remove(key);
            reaped.remove(tombstone(key));
            if (process != null && !terminated) {
                starting.add(process);
            }
        } finally {
            lifecycle.unlock();
        }
        if (process != null) {
            process.process.destroy();
            // A worker that ignores SIGTERM must not outlive its release;
            // escalate after the grace window without blocking the caller.
            // That escalation runs on a daemon thread which dies with the
            // JVM, so the worker stays in `starting` until it finishes.
            try {
                stops.execute(() -> {
                    try {
                        forceAfterGrace(process.process);
                    } finally {
                        starting.remove(process);
                    }
                });
            } catch (RejectedExecutionException saturatedOrClosing) {
                starting.remove(process);
                process.process.destroyForcibly();
            }
        }
    }

    private static void forceAfterGrace(Process process) {
        try {
            if (!process.waitFor(GRACE_BEFORE_FORCE.toMillis(),
                    TimeUnit.MILLISECONDS)) {
                process.destroyForcibly();
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            process.destroyForcibly();
        }
    }

    /**
     * All destroys are already sent; the grace windows overlap, so the total
     * wait is one bounded window — and zero when nothing ignores it.
     */
    private static void forceAllAfterGrace(Iterable<Process> processes) {
        long deadline = System.nanoTime() + GRACE_BEFORE_FORCE.toNanos();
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

    private static void refuseQueued(List<Runnable> pending) {
        for (Runnable task : pending) {
            if (task instanceof Startup<?> startup) {
                startup.refuse();
            }
        }
    }

    @Override
    public void close() {
        executor.shutdown();
        List<Runnable> queued = new ArrayList<>();
        executor.getQueue().drainTo(queued);
        refuseQueued(queued);
        if (store == null) {
            terminateAll();
        } else if (physicalWorkerPool != null) {
            physicalWorkerPool.closeSharedWorkersGracefully();
        }
        refuseQueued(executor.shutdownNow());
        expiry.shutdown();
        LocalWarmWorkerPool pool;
        lifecycle.lock();
        try {
            pool = this.warmPool;
            this.warmPool = null;
        } finally {
            lifecycle.unlock();
        }
        if (pool != null) {
            pool.close();
        }
        owned.clear();
        reaped.clear();
        lifecycle.lock();
        try {
            issued.clear();
        } finally {
            lifecycle.unlock();
        }
        probes.shutdownNow();
        readers.shutdownNow();
        stops.shutdownNow();
        starting.clear();
        if (exitHook != null) {
            try {
                Runtime.getRuntime().removeShutdownHook(exitHook);
            } catch (IllegalStateException ignored) {
                // The VM is already shutting down and the hook is running.
            }
        }
    }

    private ProvisionedRuntime start(RuntimeProvisionRequest request,
            RuntimeProvisionSeed provided) {
        if (store != null) {
            RuntimeProvisionSeed seed = provided == null ? newSeed() : provided;
            if (provided == null) {
                store.locked(request, seed, null, true, (resource, registration) -> registration.handle());
            }
            return startDurable(request, seed);
        }
        if (usesPhysicalWorkerPool(request)) {
            return startPooled(request, provided);
        }
        CompletableFuture<Process> readerProcess = new CompletableFuture<>();
        CompletableFuture<String> ready = new CompletableFuture<>();
        try {
            // Reserve the lifetime reader before spawn; readers must never queue behind live workers.
            readers.execute(() -> readOutput(readerProcess, ready));
        } catch (RejectedExecutionException rejected) {
            throw capacity("Managed Runtime readers are at capacity or closed.", rejected);
        }
        OwnedProcess ownedProcess = null;
        boolean adopted = false;
        RuntimeBrokerException closedRefusal = null;
        try {
            RuntimeProvisionSeed seed = provided != null
                    ? provided : newSeed();
            Map<String, Object> document = boot(request, seed);
            byte[] encoded = JsonCodec.encode(document);
            Process process;
            lifecycle.lock();
            try {
                if (terminated) {
                    closedRefusal = failed(
                            "Managed Runtime provisioner is closed.");
                    throw closedRefusal;
                }
                LocalWarmWorkerPool pool = this.warmPool;
                process = pool != null ? pool.acquire() : null;
                if (process == null) {
                    process = workerProcess().start();
                }
                ownedProcess = new OwnedProcess(process, null, seed, false);
                starting.add(ownedProcess);
            } finally {
                lifecycle.unlock();
            }
            readerProcess.complete(process);
            process.getOutputStream().write(encoded);
            process.getOutputStream().close();
            String readyLine = readReadyLine(process, ready);
            RuntimeLease lease = readyLease(request, seed, document,
                    readyLine.getBytes(StandardCharsets.UTF_8));
            RuntimeAttestation attestation = attest(request, ownedProcess.seed, lease);
            List<Object> key = ownershipKey(lease);
            // A dead worker's port can be reused, but its old lease may still
            // arrive for release. Never issue that identity again.
            if (!recordIssuedTombstone(tombstone(key))) {
                throw new RuntimeBrokerException(409,
                        "runtime_broker_resource_conflict",
                        "Managed Runtime lease identity was already issued.",
                        false);
            }
            owned.put(key, ownedProcess);
            starting.remove(ownedProcess);
            adopted = true;
            return new ProvisionedRuntime(lease, attestation);
        } catch (IOException | RuntimeException exception) {
            if (exception == closedRefusal) {
                // A closed provisioner is not a managed-context startup
                // failure, and recovery is not blocked by it: keep the
                // refusal's own message and retryable flag for callers that
                // provision directly. Through RuntimeBrokerOperations a
                // managed-context provision failure blocks recovery either
                // way, so this changes the surfaced error, not that outcome.
                throw closedRefusal;
            }
            if (request.isManagedContext()) {
                throw new RuntimeBrokerException(503, "runtime_provision_failed",
                        "Managed context startup failed; recovery is blocked.",
                        false, exception);
            }
            if (exception instanceof RuntimeException failure) {
                throw failure;
            }
            throw failed("Managed Runtime worker failed to start.", exception);
        } finally {
            readerProcess.cancel(false);
            if (!adopted && ownedProcess != null) {
                starting.remove(ownedProcess);
                ownedProcess.process.destroyForcibly();
            }
        }
    }

    private ProvisionedRuntime startPooled(RuntimeProvisionRequest request,
            RuntimeProvisionSeed provided) {
        RuntimeProvisionSeed seed = provided != null ? provided : newSeed();
        Map<String, Object> document = boot(request, seed);
        LocalPhysicalWorkerPool pool;
        lifecycle.lock();
        try {
            if (terminated) {
                throw failed("Managed Runtime provisioner is closed.");
            }
            pool = physicalWorkerPool;
        } finally {
            lifecycle.unlock();
        }
        RuntimeLease registeredLease = null;
        boolean adopted = false;
        try {
            LocalPhysicalWorkerPool.ActiveWorker worker = pool.registerContext(document, seed);
            RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    worker.url(), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            registeredLease = lease;
            RuntimeAttestation attestation = attest(request, seed, lease);
            List<Object> key = ownershipKey(lease);
            lifecycle.lock();
            try {
                if (terminated) {
                    throw failed("Managed Runtime provisioner is closed.");
                }
                OwnedProcess existingOwned = owned.get(key);
                if (existingOwned != null && existingOwned.pooled) {
                    adopted = true;
                    return new ProvisionedRuntime(lease, attestation);
                }
                if (!recordIssuedTombstone(tombstone(key))) {
                    throw new RuntimeBrokerException(409,
                            "runtime_broker_resource_conflict",
                            "Managed Runtime lease identity was already issued.",
                            false);
                }
                owned.put(key, new OwnedProcess(worker.process(), null, seed, true));
            } finally {
                lifecycle.unlock();
            }
            adopted = true;
            return new ProvisionedRuntime(lease, attestation);
        } catch (RuntimeException exception) {
            if (exception instanceof RuntimeBrokerException brokerException) {
                if ("Managed Runtime provisioner is closed.".equals(brokerException.getMessage())
                        || "runtime_pool_slot_refused".equals(brokerException.getCode())) {
                    throw brokerException;
                }
            }
            throw new RuntimeBrokerException(503, "runtime_provision_failed",
                    "Managed context startup failed; recovery is blocked.",
                    false, exception);
        } finally {
            if (!adopted && registeredLease != null) {
                pool.unregisterContextBestEffort(registeredLease, seed);
            }
        }
    }

    private Map<String, Object> boot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        String runtimeInstanceId = seed.getProvisionalRuntimeId();
        String runtimeIncarnation = seed.getGatewayIncarnation();
        String leaseId = seed.getLeaseId();
        String provisionRequestId = seed.getProvisionRequestId();
        String token = seed.getToken();
        long epoch = seed.getEpoch();
        RuntimeScope scope = request.getScope();
        if (!CAPABILITY_DIGEST.matcher(scope.getCapabilityDigest())
                .matches()) {
            throw new RuntimeBrokerException(400,
                "runtime_provision_failed",
                "capabilityDigest is not a sha256 digest.", false);
        }
        JSONObject boot = new JSONObject();
        boot.put("capabilityDigest", scope.getCapabilityDigest());
        boot.put("epoch", epoch);
        boot.put("isolationClass", scope.getIsolationClass());
        boot.put("leaseId", leaseId);
        boot.put("provisionRequestId", provisionRequestId);
        boot.put("runtimeIncarnation", runtimeIncarnation);
        boot.put("runtimeInstanceId", runtimeInstanceId);
        boot.put("tenantId", scope.getTenantId());
        boot.put("token", token);
        boot.put("type", "boot");
        boot.put("version", 1);
        boot.put("workspaceCwd", scope.getCanonicalCwd());
        boot.put("workspaceGeneration", scope.getWorkspaceGeneration());
        boot.put("workspaceId", scope.getWorkspaceId());
        Map<String, Object> document = request.isManagedContext()
                ? ManagedContextProtocol.boot(request, seed,
                        ManagedExtensionExecutionProfile.admits(scope.getCapabilityDigest())
                                ? ManagedExtensionExecutionProfile.configuration(scope.getCapabilityDigest(),
                                        managedExtensionCacheDirectory, managedExtensionCgroupRoot)
                                : null,
                        WorkspaceExecutionProfile.isConfined(scope.getCapabilityDigest())
                                ? store.currentPrivateRoot() : null).toWire()
                : boot;
        byte[] encoded = JsonCodec.encode(document);
        if (encoded.length > READY_RECORD_LIMIT) {
            throw new IllegalArgumentException("Managed Runtime boot exceeds 32 KiB.");
        }
        return document;
    }

    private static RuntimeLease readyLease(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> document, byte[] readyBytes) {
        if (readyBytes.length > READY_RECORD_LIMIT) {
            throw failed("Managed Runtime ready record exceeds 32 KiB.");
        }
        Map<String, Object> ready = request.isManagedContext()
                ? ManagedContextProtocol.parse(readyBytes)
                : JsonCodec.parseObject(readyBytes,
                    "Managed Runtime ready record");
        URI endpoint;
        if (request.isManagedContext()) {
            try {
                endpoint = ManagedContextProtocol.ready(ready,
                        ManagedContextProtocol.parseBoot(document)).url();
            } catch (IllegalArgumentException exception) {
                // A rejected record is a provision failure in both store
                // modes; the durable store would retype it as a 409.
                throw new RuntimeBrokerException(503, "runtime_provision_failed",
                        "Managed context startup failed; recovery is blocked.",
                        false, exception);
            }
        } else {
            if (!"ready".equals(ready.get("type"))
                    || !Long.valueOf(1L).equals(
                        BrokerValues.exactLong(ready.get("version")))
                    || !seed.getProvisionalRuntimeId().equals(
                        ready.get("runtimeInstanceId"))
                    || !seed.getGatewayIncarnation().equals(
                        ready.get("runtimeIncarnation"))
                    || !seed.getLeaseId().equals(ready.get("leaseId"))
                    || !Long.valueOf(seed.getEpoch()).equals(
                        BrokerValues.exactLong(ready.get("epoch")))) {
                throw failed("Managed Runtime ready record is invalid.");
            }
            endpoint = URI.create(String.valueOf(ready.get("url")));
            if (!"http".equals(endpoint.getScheme())
                    || !"127.0.0.1".equals(endpoint.getHost())) {
                throw failed("Managed Runtime ready record is invalid.");
            }
        }
        return new RuntimeLease(seed.getProvisionalRuntimeId(),
                endpoint, seed.getToken(), seed.getLeaseId(), seed.getEpoch());
    }

    private ProcessBuilder workerProcess() {
        return workerProcess(false);
    }

    private ProcessBuilder workerProcess(boolean poolWorker) {
        // The ephemeral provisioner has no durable store to create the state
        // directory, and ProcessBuilder.start fails on a missing working
        // directory. Ensure it here, immediately before spawn, so create()
        // stays side-effect-free while a deployment that never pre-created
        // the directory can still start a Runtime.
        try {
            // Create a missing directory owner-private (rwx------), matching
            // the durable store's convention; an existing directory is not
            // re-moded. The attestation worker does not inspect its cwd, but
            // the workspace-upload bootstrap requires the state directory to
            // be canonical and owner-private. Fall back to default attributes
            // where POSIX is unsupported.
            if (workingDirectory.getFileSystem().supportedFileAttributeViews().contains("posix")) {
                Files.createDirectories(workingDirectory, PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));
            } else {
                Files.createDirectories(workingDirectory);
            }
        } catch (IOException error) {
            throw new IllegalStateException(
                    "Runtime Broker state directory is unavailable: " + workingDirectory, error);
        }
        ProcessBuilder builder = new ProcessBuilder(command).directory(workingDirectory.toFile())
                .redirectError(ProcessBuilder.Redirect.DISCARD);
        removeControlPlaneEnvironment(builder.environment());
        builder.command(buildWorkerCommand(command, builder.environment(),
                applyDefaultNodeHeapLimit, poolWorker));
        return builder;
    }

    static final String WORKER_MAX_OLD_SPACE_SIZE_FLAG = "--max-old-space-size=512";
    static final String POOL_WORKER_MAX_OLD_SPACE_SIZE_FLAG = "--max-old-space-size=2048";

    static List<String> buildWorkerCommand(List<String> baseCommand, Map<String, String> environment,
            boolean applyDefaultHeapLimit) {
        return buildWorkerCommand(baseCommand, environment, applyDefaultHeapLimit, false);
    }

    static List<String> buildWorkerCommand(List<String> baseCommand, Map<String, String> environment,
            boolean applyDefaultHeapLimit, boolean poolWorker) {
        if (baseCommand.size() < 2) {
            return baseCommand;
        }
        boolean addDefaultHeapLimit = applyDefaultHeapLimit
                && !hasExplicitOldSpaceLimit(baseCommand, environment);
        if (!addDefaultHeapLimit) {
            return baseCommand;
        }
        List<String> resolved = new ArrayList<>(baseCommand.size() + 1);
        resolved.add(baseCommand.get(0));
        resolved.add(poolWorker ? POOL_WORKER_MAX_OLD_SPACE_SIZE_FLAG : WORKER_MAX_OLD_SPACE_SIZE_FLAG);
        resolved.addAll(baseCommand.subList(1, baseCommand.size()));
        return resolved;
    }

    private static boolean hasExplicitOldSpaceLimit(List<String> baseCommand, Map<String, String> environment) {
        for (String arg : baseCommand) {
            if (arg.contains("--max-old-space-size") || arg.contains("--max_old_space_size")) {
                return true;
            }
        }
        String existing = environment == null ? null : environment.get("NODE_OPTIONS");
        return existing != null
                && (existing.contains("--max-old-space-size")
                        || existing.contains("--max_old_space_size"));
    }

    static void removeControlPlaneEnvironment(Map<String, String> environment) {
        environment.keySet().removeIf(name -> {
            String upper = name.toUpperCase(Locale.ROOT);
            return CONTROL_PLANE_ENV_PREFIXES.stream().anyMatch(upper::startsWith);
        });
    }

    private ProvisionedRuntime startDurable(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        Map<String, Object> document = boot(request, seed);
        return store.locked(request, seed, null, false, (resource, original) -> {
            if (!store.sameBoot(original)) {
                throw LocalRuntimeStore.blocked();
            }
            if (original.state() == LocalRuntimeStore.State.RETIRING) {
                stopCgroup(resource, original, false);
                throw LocalRuntimeStore.blocked();
            }
            requireLaunchRecipe(request, document, original);
            LocalRuntimeStore.Registration registration = original;
            if (registration.state() == LocalRuntimeStore.State.INTENT) {
                var unit = RuntimeProviderKinds.isLocalProcessCgroup(original.handle())
                        ? LinuxRuntimeCgroup.saved(original.handle()) : null;
                if (unit == null && usesPhysicalWorkerPool(request)) {
                    LocalPhysicalWorkerPool.ActiveWorker worker = null;
                    try {
                        worker = physicalWorkerPool.registerContext(document, seed);
                        String started = worker.started();
                        if (started == null) {
                            throw LocalRuntimeStore.blocked();
                        }
                        registration = new LocalRuntimeStore.Registration(original.handle(),
                                LocalRuntimeStore.State.REGISTERED, worker.pid(), started, worker.url(), true);
                        resource.save(registration);
                    } catch (IOException | RuntimeException error) {
                        // Pooled INTENT records never enter LAUNCHING, so an unconfirmed
                        // registration can be rolled back to INTENT and retried cleanly.
                        if (worker != null) {
                            try {
                                physicalWorkerPool.unregisterContext(worker.url(), seed);
                            } catch (RuntimeException cleanupError) {
                                error.addSuppressed(cleanupError);
                            }
                        }
                        try {
                            resource.save(original);
                        } catch (IOException saveError) {
                            error.addSuppressed(saveError);
                        }
                        if (error instanceof RuntimeBrokerException brokerError) {
                            throw brokerError;
                        }
                        throw new RuntimeBrokerException(503, "runtime_pool_slot_refused",
                                "Managed context pool startup could not be confirmed.", true, error);
                    }
                } else {
                    resource.save(registration.withState(LocalRuntimeStore.State.LAUNCHING));
                    // Durable launches intentionally bypass LocalWarmWorkerPool: stdout must
                    // point directly at the per-resource .ready file for crash-safe adoption
                    // and Broker-restart survival, and cgroup launches must enroll before exec.
                    Path output = resource.createReady();
                    var builder = workerProcess().redirectOutput(output.toFile());
                    Process process = (unit == null ? builder : unit.prepare(builder)).start();
                    try {
                        if (unit != null) {
                            unit.awaitMember(process, GRACE_BEFORE_FORCE);
                        }
                        String started = LocalRuntimeStore.startIdentity(process.toHandle());
                        if (started == null) {
                            throw LocalRuntimeStore.blocked();
                        }
                        registration = new LocalRuntimeStore.Registration(original.handle(),
                                LocalRuntimeStore.State.REGISTERED, process.pid(), started, null);
                        resource.save(registration);
                    } catch (IOException | RuntimeException error) {
                        // No boot byte was sent; this process cannot have accepted work.
                        process.destroyForcibly();
                        if (unit != null) {
                            retireFailedLaunch(resource, original, process, error);
                        }
                        throw error;
                    }
                    try (var input = process.getOutputStream()) {
                        if (unit != null) {
                            input.write("start\n".getBytes(StandardCharsets.US_ASCII));
                        }
                        input.write(JsonCodec.encode(document));
                    }
                }
            }
            if (registration.state() != LocalRuntimeStore.State.REGISTERED
                    && registration.state() != LocalRuntimeStore.State.READY) {
                throw LocalRuntimeStore.blocked();
            }
            long deadline = System.nanoTime() + READY_TIMEOUT.toNanos();
            int attempt = 0;
            while (true) {
                ProvisionedRuntime provisioned = adoptDurable(request, seed, document, resource, registration);
                if (provisioned != null) {
                    return provisioned;
                }
                long remainingNanos = deadline - System.nanoTime();
                if (remainingNanos <= 0L) {
                    throw failed("Registered Runtime has not become ready.");
                }
                long sleepMs = Math.min(durableReadyPollMillis(attempt++),
                        Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos)));
                try {
                    Thread.sleep(sleepMs);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw failed("Local Runtime observation was interrupted.", error);
                }
            }
        });
    }

    static long durableReadyPollMillis(int attempt) {
        return pollDelayMillis(DURABLE_READY_POLL_MS, attempt);
    }

    private static void retireFailedLaunch(LocalRuntimeStore.Resource resource,
            LocalRuntimeStore.Registration original, Process trampoline, Exception failure) {
        try {
            // An empty unit alone cannot rule out a trampoline still joining it.
            if (trampoline.waitFor(GRACE_BEFORE_FORCE.toMillis(), TimeUnit.MILLISECONDS)) {
                var retiring = original.withState(LocalRuntimeStore.State.RETIRING);
                resource.save(retiring);
                stopCgroup(resource, retiring, false);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            failure.addSuppressed(interrupted);
        } catch (IOException | RuntimeException cleanup) {
            failure.addSuppressed(cleanup);
        }
    }

    private ProvisionedRuntime adoptDurable(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> document, LocalRuntimeStore.Resource resource,
            LocalRuntimeStore.Registration registration) throws IOException {
        requireLaunchRecipe(request, document, registration);
        boolean contained = RuntimeProviderKinds.isLocalProcessCgroup(registration.handle());
        if (registration.processAbsent()) {
            if (!contained) {
                resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
            }
            throw LocalRuntimeStore.blocked();
        }
        ProcessHandle process = registration.process();
        if (process == null) {
            return null;
        }
        if (contained && !LinuxRuntimeCgroup.saved(registration.handle()).contains(process.pid())) {
            throw LocalRuntimeStore.blocked();
        }
        RuntimeLease lease;
        if (registration.endpoint() == null) {
            byte[] ready = resource.readReady();
            if (ready == null) {
                return null;
            }
            try {
                lease = readyLease(request, seed, document, ready);
            } catch (RuntimeException rejection) {
                if (contained) {
                    // Persist the stop intent before killing the group so recovery
                    // can finish proving retirement even after the leader exits.
                    var retiring = registration.withState(LocalRuntimeStore.State.RETIRING);
                    resource.save(retiring);
                    stopCgroup(resource, retiring, false);
                } else {
                    ProcessHandle worker = registration.process();
                    if (worker != null) {
                        worker.destroyForcibly();
                    }
                    resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                }
                throw rejection;
            }
        } else {
            lease = new RuntimeLease(seed.getProvisionalRuntimeId(), registration.endpoint(),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        }
        RuntimeAttestation attestation = attest(request, seed, lease);
        if (registration.process() == null) {
            return null;
        }
        boolean pooled = registration.pooled() || (physicalWorkerPool != null
                && physicalWorkerPool.matchesActiveWorker(
                        registration.pid(), registration.started(), lease.getEndpoint()));
        if (registration.state() != LocalRuntimeStore.State.READY || registration.pooled() != pooled) {
            registration = new LocalRuntimeStore.Registration(registration.handle(), LocalRuntimeStore.State.READY,
                    registration.pid(), registration.started(), lease.getEndpoint(), pooled);
            resource.save(registration);
        }
        owned.put(ownershipKey(lease), new OwnedProcess(null, registration, seed, pooled));
        return new ProvisionedRuntime(lease, attestation);
    }

    private static void requireLaunchRecipe(RuntimeProvisionRequest request, Map<String, Object> boot,
            LocalRuntimeStore.Registration registration) {
        if (WorkspaceExecutionProfile.isConfined(request.getScope().getCapabilityDigest())
                && !Objects.equals(boot.get("privateRoot"), registration.handle().getValue().get("privateRoot"))) {
            throw WorkspaceExecutionProfile.confinementUnavailable();
        }
    }

    @Override
    public CompletionStage<Void> verifyConfinedHandback(RuntimeBindingRecord binding) {
        if (store == null || binding.getProvisionSeed() == null
                || !RuntimeProviderKinds.isLocalProcessCgroup(binding.getResourceHandle())) {
            return CompletableFuture.failedFuture(LocalRuntimeStore.blocked());
        }
        return submitProbe(() -> store.locked(binding.getRequest(), binding.getProvisionSeed(),
                binding.getResourceHandle(), false, (resource, registration) -> {
                    if (!store.sameBoot(registration) || registration.state() != LocalRuntimeStore.State.READY
                            || registration.process() == null
                            || !LinuxRuntimeCgroup.saved(registration.handle()).onlyMember(registration.pid())
                            || registration.process() == null) {
                        throw new RuntimeBrokerException(409, "workspace_writer_unproven",
                                "The original confined Runtime did not prove Workspace handback.", false);
                    }
                    return null;
                }));
    }

    private RuntimeObservation observeDurable(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lastLease) {
        if (seed == null || !LocalRuntimeStore.supported(handle)) {
            return RuntimeObservation.unknown(handle);
        }
        try {
            return store.locked(request, seed, handle, false, (resource, registration) -> {
                if (trustedRebootRecovery && store.rebooted(registration)) {
                    resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                    return RuntimeObservation.notFound(localEvidence(seed, handle,
                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "trusted-host-reboot"),
                            localEvidence(seed, handle, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                                    "trusted-host-reboot"));
                }
                if (!store.sameBoot(registration)) {
                    return RuntimeObservation.unknown(handle);
                }
                boolean retired = registration.state() == LocalRuntimeStore.State.RETIRED;
                if (registration.state() == LocalRuntimeStore.State.RETIRING) {
                    stopCgroup(resource, registration, false);
                    retired = true;
                }
                if (retired || registration.processAbsent()) {
                    boolean contained = RuntimeProviderKinds.isLocalProcessCgroup(handle);
                    if (!retired) {
                        if (contained) {
                            var unit = LinuxRuntimeCgroup.saved(handle);
                            if (observedEmpty(unit)) {
                                recordCgroupStop(resource, registration, unit);
                                retired = true;
                            }
                        } else {
                            resource.save(registration.withState(LocalRuntimeStore.State.RETIRED));
                        }
                    }
                    if (lastLease == null) {
                        return RuntimeObservation.conflict(handle);
                    }
                    return RuntimeObservation.notFound(localEvidence(seed, handle,
                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "registered-process-exit"),
                            contained && retired ? localEvidence(seed, handle,
                                    RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, "original-cgroup-stopped") : null);
                }
                if (registration.state() == LocalRuntimeStore.State.INTENT
                        || registration.state() == LocalRuntimeStore.State.LAUNCHING) {
                    return RuntimeObservation.conflict(handle);
                }
                if (registration.state() != LocalRuntimeStore.State.REGISTERED
                        && registration.state() != LocalRuntimeStore.State.READY) {
                    return RuntimeObservation.unknown(handle);
                }
                ProvisionedRuntime provisioned = adoptDurable(request, seed, boot(request, seed), resource, registration);
                if (provisioned == null) {
                    return RuntimeObservation.starting(handle);
                }
                RuntimeLease lease = provisioned.lease();
                if (lastLease != null && !ownershipKey(lastLease).equals(ownershipKey(lease))) {
                    return RuntimeObservation.conflict(handle);
                }
                return RuntimeObservation.ready(handle, lease.getEndpoint(), lease.getRuntimeInstanceId(),
                        lease.getLeaseId(), lease.getEpoch());
            });
        } catch (RuntimeBrokerException error) {
            return error.isRetryable() ? RuntimeObservation.unknown(handle) : RuntimeObservation.conflict(handle);
        }
    }

    private static boolean observedEmpty(LinuxRuntimeCgroup unit) {
        try {
            return unit.empty();
        } catch (IOException unverified) {
            return false;
        }
    }

    private static RuntimeRecoveryEvidence localEvidence(RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeRecoveryEvidence.Fact fact, String source) {
        String domain = handle.getValue().get("hostId") + ":" + handle.getValue().get("bootId")
                + ":" + handle.getValue().get("resourceId");
        return new RuntimeRecoveryEvidence(seed.getProvisionRequestId() + (fact == RuntimeRecoveryEvidence.Fact.JOURNAL_LOST
                ? ":journal-lost" : ":writers-stopped"), fact, source,
                Instant.now(), domain, seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
    }

    private RuntimeObservation observe(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeLease lastLease) {
        if (store != null) {
            return observeDurable(request, seed, handle, lastLease);
        }
        if (handle != null && (!KIND.equals(handle.getKind())
                || handle.getVersion() != 1)) {
            return RuntimeObservation.conflict(handle);
        }
        if (lastLease == null || seed == null) {
            return RuntimeObservation.unknown(handle);
        }
        OwnedProcess process = owned.get(ownershipKey(lastLease));
        if (process == null) {
            Long reapedPid = reaped.get(tombstone(ownershipKey(lastLease)));
            if (reapedPid == null) {
                return RuntimeObservation.unknown(handle);
            }
            if (handle == null) {
                return RuntimeObservation.notFound();
            }
            return RuntimeObservation.notFound(new RuntimeRecoveryEvidence(
                    seed.getProvisionRequestId() + ":journal-lost",
                    RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "owned-process-exit",
                    Instant.now(), ownerDomain + ":" + reapedPid,
                    seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                    seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle), null);
        }
        if (!process.seed.equals(seed)) {
            return RuntimeObservation.conflict(handle);
        }
        if (!process.process.isAlive()) {
            // The worker is provably gone; holding its entry would leak the
            // ownership record for the broker's lifetime, while dropping the
            // fact entirely would make the NOT_FOUND verdict one-shot. Reap
            // under stop()'s lock, and only when the remove lands: a
            // release that already moved the entry out also cleared the
            // tombstone, and re-putting one here would outlive that clear.
            lifecycle.lock();
            try {
                if (owned.remove(ownershipKey(lastLease), process)) {
                    reaped.put(tombstone(ownershipKey(lastLease)),
                            process.process.pid());
                }
            } finally {
                lifecycle.unlock();
            }
            if (handle == null) {
                return RuntimeObservation.notFound();
            }
            return RuntimeObservation.notFound(new RuntimeRecoveryEvidence(
                    seed.getProvisionRequestId() + ":journal-lost",
                    RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "owned-process-exit",
                    Instant.now(), ownerDomain + ":" + process.process.pid(),
                    seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                    seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle), null);
        }
        try {
            attest(request, seed, lastLease);
        } catch (RuntimeBrokerException failure) {
            if ("managed_runtime_identity_conflict".equals(failure.getCode())
                    || "managed_runtime_unauthorized".equals(
                            failure.getCode())) {
                return RuntimeObservation.conflict(handle);
            }
            return RuntimeObservation.unknown(handle);
        }
        RuntimeResourceHandle readyHandle = handle != null ? handle
                : new RuntimeResourceHandle(KIND, 1, Map.of("provider", KIND));
        return RuntimeObservation.ready(readyHandle, lastLease.getEndpoint(),
                lastLease.getRuntimeInstanceId(), lastLease.getLeaseId(),
                lastLease.getEpoch());
    }

    private static RuntimeProvisionSeed newSeed() {
        String runtimeInstanceId = UUID.randomUUID().toString();
        String runtimeIncarnation = UUID.randomUUID().toString();
        String leaseId = UUID.randomUUID().toString();
        String provisionRequestId = UUID.randomUUID().toString();
        byte[] tokenBytes = new byte[32];
        RANDOM.nextBytes(tokenBytes);
        String token = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(tokenBytes);
        return new RuntimeProvisionSeed(provisionRequestId, runtimeInstanceId,
                runtimeIncarnation, leaseId, 1, token);
    }

    private void attestOwned(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        OwnedProcess process = owned.get(ownershipKey(lease));
        if (process == null || !process.alive()) {
            throw failed("Managed Runtime process is not alive.");
        }
        attest(request, process.seed, lease);
    }

    private static List<Object> ownershipKey(RuntimeLease lease) {
        // A binding id survives generations; even the same seed can start
        // distinct workers. The attested endpoint distinguishes those attempts.
        return List.of(lease.getRuntimeInstanceId(), lease.getEndpoint(),
                lease.getLeaseId(), lease.getEpoch(), lease.getToken());
    }

    static String tombstone(List<Object> key) {
        StringBuilder canonical = new StringBuilder();
        for (Object component : key) {
            canonical.append(String.valueOf(component)).append('\0');
        }
        return DigestUtils.sha256Hex(canonical.toString().getBytes(StandardCharsets.UTF_8));
    }

    private RuntimeAttestation attest(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeLease lease) {
        try {
            return transport.attest(lease, request, seed).toCompletableFuture()
                    .get(READY_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
        } catch (ExecutionException exception) {
            if (exception
                    .getCause() instanceof RuntimeBrokerException failure) {
                throw failure;
            }
            throw failed("Managed Runtime attestation failed.", exception);
        } catch (Exception exception) {
            throw failed("Managed Runtime attestation failed.", exception);
        }
    }

    static void readOutput(CompletableFuture<Process> process, CompletableFuture<String> line) {
        try (BufferedReader input = new BufferedReader(new InputStreamReader(
                process.join().getInputStream(), StandardCharsets.UTF_8.newDecoder()))) {
            line.complete(readLine(input, true));
            // The worker treats a closed stdout pipe as fatal, so keep the
            // pipe open and drained for the worker's lifetime.
            while (readLine(input, false) != null) {
                // Discard everything the worker prints after ready.
            }
        } catch (Throwable failure) {
            line.completeExceptionally(failure);
        }
    }

    static String readReadyLine(Process process, CompletableFuture<String> line) {
        String ready;
        try {
            ready = line.get(READY_TIMEOUT.toMillis(),
                    TimeUnit.MILLISECONDS);
        } catch (Exception exception) {
            process.destroyForcibly();
            if (exception instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            if (exception instanceof ExecutionException
                    && exception
                            .getCause() instanceof RuntimeBrokerException failure) {
                throw failure;
            }
            throw failed("Managed Runtime worker did not become ready.",
                    exception);
        }
        if (ready == null) {
            process.destroyForcibly();
            throw failed("Managed Runtime worker closed before ready.");
        }
        return ready;
    }

    private static String readLine(BufferedReader input, boolean bounded)
            throws IOException {
        StringBuilder builder = new StringBuilder();
        boolean any = false;
        while (true) {
            int value = input.read();
            if (value == -1) {
                return any ? builder.toString() : null;
            }
            any = true;
            if (value == '\n') {
                return builder.toString();
            }
            if (builder.length() >= READY_RECORD_LIMIT) {
                if (bounded) {
                    throw failed("Managed Runtime ready record exceeds the "
                            + "32 KiB limit.");
                }
                continue;
            }
            builder.append((char) value);
        }
    }

    private boolean recordIssuedTombstone(String digest) {
        lifecycle.lock();
        try {
            if (!issued.add(digest)) {
                return false;
            }
            if (issued.size() > MAX_ISSUED_TOMBSTONES) {
                var iterator = issued.iterator();
                if (iterator.hasNext()) {
                    iterator.next();
                    iterator.remove();
                }
            }
            return true;
        } finally {
            lifecycle.unlock();
        }
    }

    private static RuntimeBrokerException failed(String message) {
        return failed(message, null);
    }

    private static RuntimeBrokerException capacity(String message, RejectedExecutionException cause) {
        return new RuntimeBrokerException(503, "runtime_local_capacity", message, true, cause);
    }

    private static RuntimeBrokerException failed(String message,
            Throwable cause) {
        return new RuntimeBrokerException(503, "runtime_provision_failed",
                message, true, cause);
    }

    private record OwnedProcess(Process process, LocalRuntimeStore.Registration registration,
            RuntimeProvisionSeed seed, boolean pooled) {
        OwnedProcess(Process process, LocalRuntimeStore.Registration registration,
                RuntimeProvisionSeed seed) {
            this(process, registration, seed, false);
        }

        boolean alive() {
            return process != null ? process.isAlive() : !registration.processAbsent();
        }
    }
}
