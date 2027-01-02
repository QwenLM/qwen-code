package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.net.URI;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Properties;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Session-exclusive scratch workers placed by an operator-run HTTP provider.
 *
 * <p>The provider receives the Broker-minted boot document, echoes the logical
 * request handle and reports the worker's HTTP(S) origin. The Broker keeps every
 * identity decision: the handle is bound to a digest of the token-free boot
 * document, and every endpoint is attested before use. {@link #release} is
 * never treated as authority to stop a worker another Broker may own.
 *
 * <p>This class also owns the transport, identity and recovery mechanics shared
 * by the external kind family ({@link ExternalRuntimeKinds}). The default
 * profile is {@code external-scratch}: it refuses managed-context (registered
 * Workspace) requests. {@link ExternalWorkspaceProvisioner} overrides only the
 * profile hooks — the boot document, the profile admission rules and the
 * storage evidence — so the two kinds cannot drift apart in placement,
 * recovery, idempotency or release semantics.
 */
public class ExternalRuntimeProvisioner implements RuntimeProvisioner {
    public static final String KIND = "external-scratch";
    static final int MAX_PLACEMENTS = 1024;
    protected static final int HANDLE_VERSION = 1;
    private static final int BOOT_LIMIT = 32 * 1024;
    private static final Pattern CAPABILITY_DIGEST_PATTERN = Pattern.compile("sha256:[0-9a-f]{64}");
    private static final Pattern IDENTITY_HEX_PATTERN = Pattern.compile("[0-9a-f]{64}");
    // This build's Maven version. The Managed runtime release sets it to the
    // CLI version, so the provider can start the worker from the same release.
    static final String WORKER_VERSION = workerVersion();
    private final ExternalRuntimeClient client;
    private final String providerId;
    private final Duration startupTimeout;
    private final RuntimeBindingRepository bindings;
    protected final RuntimeTransport transport;
    private final boolean ownsClient;
    private final boolean ownsTransport;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private final ExecutorService executor = Executors.newThreadPerTaskExecutor(
            Thread.ofVirtual().name("runtime-external-", 0).factory());
    private final ReentrantLock reclaimLock = new ReentrantLock();
    // Both maps and reclaimEpoch are guarded by the placements monitor.
    private final Map<RuntimeProvisionSeed, Placement> placements = new HashMap<>();
    private final Map<List<Object>, Placement> placementsByLease = new HashMap<>();
    private long reclaimEpoch;

    public ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout) {
        this(client, providerId, startupTimeout, new HttpRuntimeTransport(), null, true);
    }

    public ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout,
            RuntimeTransport transport) {
        this(client, providerId, startupTimeout, transport, null, false);
    }

    public ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout,
            RuntimeBindingRepository bindings) {
        this(client, providerId, startupTimeout, new HttpRuntimeTransport(), bindings, true);
    }

    public ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout,
            RuntimeTransport transport, RuntimeBindingRepository bindings) {
        this(client, providerId, startupTimeout, transport, bindings, false);
    }

    ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout,
            RuntimeTransport transport, RuntimeBindingRepository bindings, boolean ownsTransport) {
        this(client, providerId, startupTimeout, transport, bindings, false, ownsTransport);
    }

    ExternalRuntimeProvisioner(ExternalRuntimeClient client, String providerId, Duration startupTimeout,
            RuntimeTransport transport, RuntimeBindingRepository bindings, boolean ownsClient, boolean ownsTransport) {
        if (client == null || transport == null || startupTimeout == null || startupTimeout.isNegative()
                || startupTimeout.isZero()) {
            throw new IllegalArgumentException("Client, transport and positive startup timeout are required");
        }
        this.transport = transport;
        this.ownsClient = ownsClient;
        this.ownsTransport = ownsTransport;
        this.client = client;
        this.providerId = BrokerValues.requireId(providerId, "providerId");
        this.startupTimeout = startupTimeout;
        this.bindings = bindings;
    }

    @Override
    public void configureTracer(ManagedTracer value) {
        ManagedTracer resolved = value == null ? ManagedTracer.NOOP : value;
        this.tracer = resolved;
        if (this.transport instanceof HttpRuntimeTransport httpTransport) {
            httpTransport.withTracer(resolved);
        }
        if (this.client instanceof ExternalHttpRuntimeClient httpClient) {
            httpClient.withTracer(resolved);
        }
    }

    protected final ManagedTracer tracer() {
        return tracer;
    }

    private <T> CompletionStage<T> supplyAsync(Supplier<T> task) {
        return CompletableFuture.supplyAsync(tracer.wrap(task), executor);
    }

    @Override
    public String kind() {
        return KIND;
    }

    /**
     * The resource-handle version minted for this request. Profiles with a
     * separate capability override it so a handle minted for one profile can
     * never be adopted as another's, even under the same provider and storage.
     */
    protected int handleVersion(RuntimeProvisionRequest request) {
        return HANDLE_VERSION;
    }

    /**
     * Whether a saved handle version is recoverable at startup, where only the
     * handle is available. {@link #validateHandle} still checks the version the
     * request itself demands, so this wider predicate never adopts a handle
     * across profiles.
     */
    protected boolean admitsHandleVersion(int version) {
        return version == HANDLE_VERSION;
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
        return CompletableFuture.failedFuture(conflict());
    }

    @Override
    public void reserveResource(RuntimeBindingRecord binding) {
        if (binding == null || binding.getState() != RuntimeBindingRecord.State.PROVISIONING
                || binding.isDrainRequested() || binding.getOperationOwner() == null) {
            throw conflict();
        }
        Map<String, Object> boot = validate(binding.getRequest(), binding.getProvisionSeed());
        if (binding.getResourceHandle() != null) {
            validateHandle(binding.getRequest(), binding.getProvisionSeed(), binding.getResourceHandle(), boot);
        }
        admitPlacement(binding.getRequest(), binding.getProvisionSeed(), binding.getResourceHandle(), false);
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
        return supplyAsync(() -> {
            Map<String, Object> boot = validate(request, seed);
            if (knownHandle != null) {
                validateHandle(request, seed, knownHandle, boot);
            }
            Placement retained = admitPlacement(request, seed, knownHandle, true);
            RuntimeResourceHandle original = knownHandle != null ? knownHandle : retained.handle();
            RuntimeResourceHandle handle = original != null ? original
                    : new RuntimeResourceHandle(kind(), handleVersion(request),
                            resourceHandleValue(request, seed, boot));
            savePlacement(new Placement(request, seed, handle, retained.endpoint()));
            return handle;
        });
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return handle != null && kind().equals(handle.getKind()) && admitsHandleVersion(handle.getVersion());
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return supplyAsync(() -> {
            Map<String, Object> boot = validate(request, seed);
            Placement saved;
            synchronized (placements) {
                saved = placements.get(seed);
            }
            if (saved == null || saved.handle() == null || !saved.request().equals(request)) {
                throw conflict();
            }
            String expectedIdentity = identity(request, boot);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("protocolVersion", 1);
            body.put("provisionRequestId", seed.getProvisionRequestId());
            body.put("identity", expectedIdentity);
            body.put("scope", scope(request));
            body.put("boot", boot);
            body.put("handle", saved.handle().getValue().get("provider"));
            body.put("workerVersion", WORKER_VERSION);
            Map<String, Object> response;
            try {
                response = call(client.provision(Map.copyOf(body)));
            } catch (RuntimeBrokerException error) {
                // A permanent outcome frees this seed's bounded retry slot; a
                // retryable one keeps it so the original resource stays recoverable.
                if (!error.isRetryable()) {
                    forgetPlacement(saved);
                }
                throw error;
            }
            if (!saved.handle().getValue().get("provider").equals(response.get("handle"))) {
                forgetPlacement(saved);
                throw conflict();
            }
            long deadline = System.nanoTime() + startupTimeout.toNanos();
            long pause = 200;
            try {
                while (deadline - System.nanoTime() > 0L) {
                    RuntimeObservation observed = observe(
                            request, seed, saved.handle(), expectedIdentity, true);
                    if (observed.getOutcome() == RuntimeObservation.Outcome.READY) {
                        savePlacement(new Placement(request, seed, saved.handle(), observed.getEndpoint()));
                        return lease(seed, observed.getEndpoint());
                    }
                    if (observed.getOutcome() != RuntimeObservation.Outcome.STARTING
                            && observed.getOutcome() != RuntimeObservation.Outcome.UNKNOWN) {
                        throw conflict();
                    }
                    try {
                        Thread.sleep(pause);
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw unavailable();
                    }
                    pause = Math.min(pause * 2, 2_000);
                }
            } catch (RuntimeBrokerException error) {
                // A permanent outcome frees this seed's bounded retry slot; a
                // retryable one keeps it so the original resource stays recoverable.
                if (!error.isRetryable()) {
                    forgetPlacement(saved);
                }
                throw error;
            }
            throw unavailable();
        });
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return reconcile(request, seed, handle, lastLease, true);
    }

    /**
     * {@code establishing} is false only for the confirm of an already live
     * binding, which re-runs the provider observe without the profile's extra
     * establishment probe. Everything that brings a placement up or repairs one
     * keeps the full evidence rule.
     */
    private CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease,
            boolean establishing) {
        return supplyAsync(() -> {
            Placement retained = null;
            try {
                Map<String, Object> boot = validate(request, seed);
                String expectedIdentity = validateHandle(request, seed, handle, boot);
                if (lastLease != null && !seed.matches(lastLease)) {
                    throw conflict();
                }
                retained = admitPlacement(request, seed, handle, true);
                URI originalEndpoint = retained.endpoint() != null ? retained.endpoint()
                        : lastLease == null ? null : lastLease.getEndpoint();
                // The endpoint-evidence guard runs before any provider call:
                // a lease that disagrees with the saved endpoint is a
                // permanent conflict, not something reattach may "repair".
                if (lastLease != null && !lastLease.getEndpoint().equals(originalEndpoint)) {
                    throw conflict();
                }
                RuntimeObservation observation = observe(
                        request, seed, handle, expectedIdentity, establishing);
                // UNKNOWN means the provider lost its process-local attachment,
                // not that the Worker is gone. Reattach only the exact original
                // endpoint; never enter provisioning or mint a replacement.
                if (observation.getOutcome() == RuntimeObservation.Outcome.UNKNOWN
                        && lastLease != null && supportsReattach(request)) {
                    try {
                        observation = reattach(request, seed, handle, boot, expectedIdentity, originalEndpoint);
                    } catch (RuntimeBrokerException failure) {
                        if ("runtime_broker_resource_conflict".equals(failure.getCode())) {
                            // A GONE reattach answer is an identity verdict
                            // (the worker is provably gone), not a transient
                            // failure: keep it on the permanent-conflict path.
                            throw failure;
                        }
                        // Any other non-retryable refusal is an evidence
                        // verdict (for example a continuity denial), not a
                        // transport failure: keep it on the permanent arm
                        // instead of retrying until the reconcile timeout.
                        if (!failure.isRetryable()
                                && !"runtime_external_provider_failed".equals(failure.getCode())) {
                            throw failure;
                        }
                        // A retryable failing reattach proves nothing about
                        // identity: the observed worker may still be running,
                        // so this must stay retryable and never reach the
                        // conflict arm that permanently fences the binding.
                        // Assign instead of returning so the endpoint
                        // bookkeeping below still runs, keeping the lease
                        // usable for a later confirm.
                        observation = RuntimeObservation.unknown(handle);
                    }
                }
                if (observation.getOutcome() == RuntimeObservation.Outcome.READY
                        && originalEndpoint != null && !originalEndpoint.equals(observation.getEndpoint())) {
                    throw conflict();
                }
                // UNKNOWN loses readiness evidence, not ownership of the original endpoint.
                savePlacement(new Placement(request, seed, handle,
                        observation.getEndpoint() == null ? originalEndpoint : observation.getEndpoint()));
                return observation;
            } catch (RuntimeBrokerException error) {
                if (retained != null && !error.isRetryable()) {
                    forgetPlacement(retained);
                }
                return error.isRetryable() ? RuntimeObservation.unknown(handle) : RuntimeObservation.conflict(handle);
            }
        });
    }

    @Override
    public CompletionStage<Boolean> isTerminated(RuntimeBindingRecord binding) {
        return supplyAsync(() -> {
            validatedSavedBoot(binding);
            RuntimeResourceHandle handle = binding.getResourceHandle();
            return observe(binding.getRequest(), binding.getProvisionSeed(), handle,
                    (String) handle.getValue().get("identity"), false).getStopEvidence() != null;
        });
    }

    @Override
    public CompletionStage<Boolean> isRunning(RuntimeBindingRecord binding) {
        return supplyAsync(() -> {
            validatedSavedBoot(binding);
            RuntimeResourceHandle handle = binding.getResourceHandle();
            return "RUNNING".equals(observe(binding.getProvisionSeed(), handle,
                    (String) handle.getValue().get("identity")).get("state"));
        });
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
        Placement saved = placement(lease);
        if (saved == null || !saved.request().equals(request) || !lease.getEndpoint().equals(saved.endpoint())) {
            return CompletableFuture.failedFuture(executor.isShutdown() ? unavailable() : conflict());
        }
        Executor inCaller = tracer.inCurrentContext();
        return reconcile(request, saved.seed(), saved.handle(), lease, false).thenComposeAsync(observation -> {
            if (observation.getOutcome() == RuntimeObservation.Outcome.UNKNOWN
                    || observation.getOutcome() == RuntimeObservation.Outcome.STARTING) {
                throw unavailable();
            }
            if (observation.getStopEvidence() != null) {
                forgetPlacement(saved);
                throw terminated();
            }
            if (observation.getOutcome() != RuntimeObservation.Outcome.READY
                    || !lease.getEndpoint().equals(observation.getEndpoint())) {
                forgetPlacement(saved);
                throw conflict();
            }
            return transport.attest(lease, request, saved.seed()).thenApply(ignored -> null);
        }, inCaller);
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        return executor.isShutdown() || isUsable(lease);
    }

    @Override
    public boolean isUsable(RuntimeLease lease) {
        Placement saved = placement(lease);
        return saved != null && lease.getEndpoint().equals(saved.endpoint());
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        // Also called when an operation loses its CAS or attestation fails, so it
        // cannot authorize a physical stop of a worker the winner may be using.
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public void forgetPlacement(RuntimeBindingRecord binding) {
        if (binding == null || binding.isActive() || binding.getProvisionSeed() == null
                || !kind().equals(binding.getRequest().getProvisionerKind())) {
            return;
        }
        forgetPlacement(binding.getRequest(), binding.getProvisionSeed());
    }

    protected final void forgetPlacement(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (request == null || seed == null) {
            return;
        }
        synchronized (placements) {
            forgetPlacementLocked(request, seed);
        }
    }

    @Override
    public void close() {
        executor.shutdownNow();
        synchronized (placements) {
            placements.clear();
            placementsByLease.clear();
        }
        if (ownsTransport && transport instanceof HttpRuntimeTransport http) {
            http.close();
        }
        if (ownsClient && client instanceof AutoCloseable closable) {
            try {
                closable.close();
            } catch (Exception ignored) {
                // Best-effort cleanup on provisioner shutdown.
            }
        }
    }

    /**
     * One provider observe, mapped by the profile's own evidence rule.
     * {@code establishing} is true only while the placement is being brought up
     * or reconciled; the confirm of an already live binding passes false, so an
     * extra readiness probe never adds an exchange to every dispatch.
     */
    private RuntimeObservation observe(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, String expectedIdentity, boolean establishing) {
        validateHandleWithIdentity(request, seed, handle, expectedIdentity);
        return observation(request, seed, handle, observe(seed, handle, expectedIdentity), establishing);
    }

    private Map<String, Object> observe(RuntimeProvisionSeed seed, RuntimeResourceHandle handle, String expectedIdentity) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 1);
        body.put("provisionRequestId", seed.getProvisionRequestId());
        body.put("identity", expectedIdentity);
        body.put("handle", handle.getValue().get("provider"));
        return call(client.observe(Map.copyOf(body)));
    }

    private RuntimeObservation reattach(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> boot, String expectedIdentity, URI endpoint) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 1);
        body.put("provisionRequestId", seed.getProvisionRequestId());
        body.put("identity", expectedIdentity);
        body.put("scope", scope(request));
        body.put("boot", boot);
        body.put("handle", handle.getValue().get("provider"));
        body.put("endpoint", endpoint.toString());
        Map<String, Object> response = call(client.reattach(Map.copyOf(body)));
        return observation(request, seed, handle, response, true);
    }

    /**
     * Whether UNKNOWN may be followed by an explicit provider reattach. Profiles
     * that have a durable binding opt in; provider-process-local scratch workers
     * retain their existing fail-closed observation semantics.
     */
    protected boolean supportsReattach(RuntimeProvisionRequest request) {
        return false;
    }

    /**
     * Maps one provider observe response onto a Broker observation. Profiles that
     * carry extra evidence override this and delegate the state mapping here.
     *
     * <p>{@code establishing} tells the override whether this observation is
     * bringing a placement up or reconciling one, as opposed to confirming an
     * already live binding. An extra probe belongs only to the former.
     */
    protected RuntimeObservation observation(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> response, boolean establishing) {
        Object state = response.get("state");
        if ("RUNNING".equals(state)) {
            return RuntimeObservation.ready(handle, endpoint(response.get("endpoint")),
                    seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch());
        }
        if ("STARTING".equals(state)) {
            return RuntimeObservation.starting(handle);
        }
        if ("UNKNOWN".equals(state)) {
            return RuntimeObservation.unknown(handle);
        }
        // GONE, or anything the contract does not name, blocks adoption: a vanished
        // external worker is never silently replaced under the original identity.
        throw conflict();
    }

    private static String workerVersion() {
        Properties properties = new Properties();
        try (InputStream in = ExternalRuntimeProvisioner.class.getResourceAsStream("worker-version.properties")) {
            properties.load(in);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        }
        return properties.getProperty("version");
    }

    /**
     * Builds the boot document sent to the provider. The default is the shipped
     * boot-v1 scratch document; profiles add their own closed members.
     */
    protected Map<String, Object> bootDocument(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return boot(request, seed);
    }

    /**
     * Profile-specific admission rules, evaluated inside {@link #validate} before
     * the boot size bound. The default refuses managed-context requests.
     */
    protected void validateProfile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (request.isManagedContext()) {
            throw conflict();
        }
    }

    private Placement admitPlacement(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, boolean retain) {
        long seenEpoch;
        synchronized (placements) {
            Placement admitted = tryAdmitPlacementLocked(request, seed, handle, retain);
            if (admitted != null) {
                return admitted;
            }
            if (bindings == null) {
                throw capacityExhausted();
            }
            seenEpoch = reclaimEpoch;
        }
        reclaimRetiredPlacements(seenEpoch);
        synchronized (placements) {
            Placement admitted = tryAdmitPlacementLocked(request, seed, handle, retain);
            if (admitted != null) {
                return admitted;
            }
            throw capacityExhausted();
        }
    }

    private Placement tryAdmitPlacementLocked(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, boolean retain) {
        if (executor.isShutdown()) {
            throw unavailable();
        }
        Placement saved = placements.get(seed);
        if (saved != null) {
            if (!saved.request().equals(request) || (saved.handle() != null && handle != null
                    && !saved.handle().equals(handle))) {
                throw conflict();
            }
            return saved;
        }
        if (placementsByLease.containsKey(ownershipKey(seed))) {
            throw conflict();
        }
        if (placements.size() >= MAX_PLACEMENTS) {
            return null;
        }
        Placement pending = new Placement(request, seed, handle, null);
        if (retain) {
            placements.put(seed, pending);
            placementsByLease.put(ownershipKey(seed), pending);
        }
        return pending;
    }

    private void reclaimRetiredPlacements(long seenEpoch) {
        reclaimLock.lock();
        try {
            List<Placement> snapshot;
            synchronized (placements) {
                if (executor.isShutdown() || reclaimEpoch != seenEpoch
                        || placements.size() < MAX_PLACEMENTS) {
                    return;
                }
                snapshot = List.copyOf(placements.values());
            }
            Map<String, String> active;
            try {
                Set<String> bindingIds = new LinkedHashSet<>(snapshot.size());
                for (Placement placement : snapshot) {
                    bindingIds.add(placement.seed().getProvisionalRuntimeId());
                }
                active = bindings.findActiveProvisionRequests(bindingIds);
            } catch (RuntimeException ignored) {
                // Keep every retained placement on a transient catalog read error.
                synchronized (placements) {
                    reclaimEpoch++;
                }
                return;
            }
            synchronized (placements) {
                if (active != null) {
                    for (Placement placement : snapshot) {
                        RuntimeProvisionSeed seed = placement.seed();
                        if (!seed.getProvisionRequestId().equals(
                                active.get(seed.getProvisionalRuntimeId()))) {
                            forgetPlacementLocked(placement.request(), seed);
                        }
                    }
                }
                reclaimEpoch++;
            }
        } finally {
            reclaimLock.unlock();
        }
    }

    private static RuntimeBrokerException capacityExhausted() {
        return new RuntimeBrokerException(503, "runtime_external_capacity",
                "External Runtime placement capacity is exhausted.", true);
    }

    private void savePlacement(Placement value) {
        synchronized (placements) {
            if (executor.isShutdown()) {
                throw unavailable();
            }
            Placement current = placements.get(value.seed());
            if (current == null || !current.request().equals(value.request())
                    || (current.handle() != null && !current.handle().equals(value.handle()))) {
                throw conflict();
            }
            placements.put(value.seed(), value);
            placementsByLease.put(ownershipKey(value.seed()), value);
        }
    }

    private void forgetPlacement(Placement observed) {
        synchronized (placements) {
            Placement current = placements.get(observed.seed());
            if (current != null && current.request().equals(observed.request())
                    && Objects.equals(current.handle(), observed.handle())) {
                placements.remove(observed.seed());
                placementsByLease.remove(ownershipKey(observed.seed()));
            }
        }
    }

    private void forgetPlacementLocked(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        Placement current = placements.get(seed);
        if (current != null && current.request().equals(request)) {
            placements.remove(seed);
            placementsByLease.remove(ownershipKey(seed));
        }
    }

    private Placement placement(RuntimeLease lease) {
        if (lease == null) {
            return null;
        }
        synchronized (placements) {
            return placementsByLease.get(List.of(lease.getRuntimeInstanceId(), lease.getLeaseId(),
                    lease.getEpoch(), lease.getToken()));
        }
    }

    private static List<Object> ownershipKey(RuntimeProvisionSeed seed) {
        return List.of(seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch(), seed.getToken());
    }

    private Map<String, Object> validate(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (request == null || seed == null || !kind().equals(request.getProvisionerKind())
                || !("session".equals(request.getScope().getIsolationClass())
                        || ExternalWorkspaceProvisioner.isWorkspaceRequest(request))) {
            throw conflict();
        }
        String cwd = request.getScope().getCanonicalCwd();
        if (!cwd.startsWith("/") || Arrays.stream(cwd.substring(1).split("/", -1))
                .anyMatch(part -> part.isEmpty() || part.equals(".") || part.equals(".."))
                || !CAPABILITY_DIGEST_PATTERN.matcher(request.getScope().getCapabilityDigest()).matches()
                || seed.getEpoch() > 9_007_199_254_740_991L) {
            throw conflict();
        }
        validateProfile(request, seed);
        Map<String, Object> boot = bootDocument(request, seed);
        if (JsonCodec.encode(boot).length > BOOT_LIMIT) {
            throw conflict();
        }
        return boot;
    }

    /**
     * Validates saved terminal identity, never execution admission. A historical
     * boot cannot safely be reconstructed from today's profile. The caller must
     * independently prove either termination of the matching original allocation
     * or cancellation of a never-allocated request with future allocation fenced.
     * This structural check itself requires no host resource receipt.
     */
    public final void validateTerminalOriginal(RuntimeBindingRecord binding) {
        if (binding == null) {
            throw conflict();
        }
        if (executor.isShutdown()) {
            throw unavailable();
        }
        var request = binding.getRequest();
        var seed = binding.getProvisionSeed();
        if (WorkspaceExecutionProfile.isExternalWorkspaceRetirementRequest(request)
                && (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                        || WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(request))) {
            String cwd = request.getScope().getCanonicalCwd();
            if (seed == null || !kind().equals(request.getProvisionerKind())
                    || seed.getEpoch() > 9_007_199_254_740_991L
                    || !cwd.startsWith("/") || Arrays.stream(cwd.substring(1).split("/", -1))
                            .anyMatch(part -> part.isEmpty() || part.equals(".") || part.equals(".."))) {
                throw conflict();
            }
            var handle = binding.getResourceHandle();
            validateHandleFields(request, seed, handle);
            if (!hasHistoricalHandleShape(request, handle)
                    || !(handle.getValue().get("identity") instanceof String identity)
                    || !IDENTITY_HEX_PATTERN.matcher(identity).matches()) {
                throw conflict();
            }
        } else {
            Map<String, Object> boot = validate(request, seed);
            validateHandle(request, seed, binding.getResourceHandle(), boot);
        }
        if (binding.getLease() != null
                && !seed.matches(binding.getLease())) {
            throw conflict();
        }
    }

    private static boolean hasHistoricalHandleShape(RuntimeProvisionRequest request, RuntimeResourceHandle handle) {
        var values = handle.getValue();
        if (values.size() == 4) {
            return true;
        }
        if (values.size() != 5 || !ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(
                request.getScope().getCapabilityDigest())
                || !(values.get("managedExtensions") instanceof Map<?, ?> extensions)
                || !(extensions.get("cacheDirectory") instanceof String cacheDirectory)) {
            return false;
        }
        try {
            // The saved cache belongs to the Worker. A POSIX root stays absolute on a Windows Broker.
            boolean absolute = cacheDirectory.startsWith("/") || Path.of(cacheDirectory).isAbsolute();
            return absolute && cacheDirectory.indexOf('\0') < 0 && extensions.equals(Map.of("enabled", true,
                    "mode", ManagedExtensionExecutionProfile.mode(request.getScope().getCapabilityDigest()),
                    "cacheDirectory", cacheDirectory));
        } catch (InvalidPathException invalidPath) {
            return false;
        }
    }

    /** Exports the original boot only to the trusted local recovery host. */
    public final Map<String, Object> recoveryProviderRequest(
            RuntimeBindingRecord binding) {
        Map<String, Object> boot = validatedSavedBoot(binding);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 1);
        body.put("provisionRequestId",
                binding.getProvisionSeed().getProvisionRequestId());
        body.put("identity",
                binding.getResourceHandle().getValue().get("identity"));
        body.put("scope", Collections.unmodifiableMap(
                scope(binding.getRequest())));
        body.put("boot", boot);
        body.put("handle",
                binding.getResourceHandle().getValue().get("provider"));
        return Collections.unmodifiableMap(body);
    }

    /** Validates durable originals without observing, allocating or adopting a placement. */
    protected final Map<String, Object> validatedSavedBoot(RuntimeBindingRecord binding) {
        if (binding == null || binding.getLease() == null) {
            throw conflict();
        }
        if (executor.isShutdown()) {
            throw unavailable();
        }
        RuntimeProvisionRequest request = binding.getRequest();
        RuntimeProvisionSeed seed = binding.getProvisionSeed();
        Map<String, Object> boot = validate(request, seed);
        if (!seed.matches(binding.getLease())) {
            throw conflict();
        }
        validateHandle(request, seed, binding.getResourceHandle(), boot);
        synchronized (placements) {
            for (Placement saved : placements.values()) {
                if ((saved.seed().getProvisionRequestId().equals(seed.getProvisionRequestId())
                        || saved.seed().getLeaseId().equals(seed.getLeaseId()))
                        && (!saved.request().equals(request) || !saved.seed().equals(seed)
                            || !Objects.equals(saved.handle(), binding.getResourceHandle())
                            || saved.endpoint() != null && !saved.endpoint().equals(binding.getLease().getEndpoint()))) {
                    throw conflict();
                }
            }
        }
        return boot;
    }

    private String validateHandle(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> boot) {
        String expectedIdentity = identity(request, boot);
        validateHandleWithIdentity(request, seed, handle, expectedIdentity);
        return expectedIdentity;
    }

    private void validateHandleWithIdentity(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, String expectedIdentity) {
        validateHandleFields(request, seed, handle);
        var configuration = handleConfiguration(request);
        if (handle.getValue().size() != 4 + configuration.size()
                || !handle.getValue().entrySet().containsAll(configuration.entrySet())
                || !expectedIdentity.equals(handle.getValue().get("identity"))) {
            throw conflict();
        }
    }

    private void validateHandleFields(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle) {
        if (!supportsStartupRecovery(handle) || handle.getVersion() != handleVersion(request)
                || !providerId.equals(handle.getValue().get("providerId"))
                || !seed.getProvisionRequestId().equals(handle.getValue().get("provisionRequestId"))) {
            throw conflict();
        }
        if (!Map.of("requestId", seed.getProvisionRequestId()).equals(handle.getValue().get("provider"))) {
            throw conflict();
        }
    }

    protected Map<String, Object> handleConfiguration(RuntimeProvisionRequest request) {
        return Map.of();
    }

    private Map<String, Object> resourceHandleValue(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            Map<String, Object> boot) {
        Map<String, Object> value = new LinkedHashMap<>(handleConfiguration(request));
        value.put("providerId", providerId);
        value.put("provisionRequestId", seed.getProvisionRequestId());
        value.put("identity", identity(request, boot));
        value.put("provider", Map.of("requestId", seed.getProvisionRequestId()));
        return Map.copyOf(value);
    }

    private String identity(RuntimeProvisionRequest request, Map<String, Object> originalBoot) {
        Map<String, Object> boot = new LinkedHashMap<>(originalBoot);
        boot.remove("token");
        Map<String, Object> identity = new LinkedHashMap<>();
        identity.put("version", 1);
        identity.put("providerId", providerId);
        identity.put("isolationKey", request.getIsolationKey());
        identity.put("boot", boot);
        return digest(identity);
    }

    private static Map<String, Object> scope(RuntimeProvisionRequest request) {
        RuntimeScope scope = request.getScope();
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("tenantId", scope.getTenantId());
        fields.put("workspaceId", scope.getWorkspaceId());
        fields.put("workspaceGeneration", scope.getWorkspaceGeneration());
        fields.put("workspaceCwd", scope.getCanonicalCwd());
        fields.put("isolationClass", scope.getIsolationClass());
        fields.put("isolationKey", request.getIsolationKey());
        return fields;
    }

    static Map<String, Object> boot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        RuntimeScope scope = request.getScope();
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("type", "boot");
        value.put("version", 1);
        value.put("runtimeInstanceId", seed.getProvisionalRuntimeId());
        value.put("runtimeIncarnation", seed.getGatewayIncarnation());
        value.put("leaseId", seed.getLeaseId());
        value.put("provisionRequestId", seed.getProvisionRequestId());
        value.put("token", seed.getToken());
        value.put("epoch", seed.getEpoch());
        value.put("tenantId", scope.getTenantId());
        value.put("workspaceId", scope.getWorkspaceId());
        value.put("workspaceGeneration", scope.getWorkspaceGeneration());
        value.put("workspaceCwd", scope.getCanonicalCwd());
        value.put("capabilityDigest", scope.getCapabilityDigest());
        value.put("isolationClass", scope.getIsolationClass());
        return value;
    }

    private static URI endpoint(Object value) {
        if (!(value instanceof String text)) {
            throw conflict();
        }
        try {
            return BrokerValues.requireOrigin(URI.create(text), "External Runtime endpoint");
        } catch (IllegalArgumentException error) {
            throw conflict();
        }
    }

    private Map<String, Object> call(CompletionStage<Map<String, Object>> stage) {
        try {
            Map<String, Object> response = stage.toCompletableFuture().join();
            if (response == null || !Long.valueOf(1).equals(BrokerValues.exactLong(response.get("protocolVersion")))) {
                throw conflict();
            }
            return response;
        } catch (CompletionException error) {
            if (error.getCause() instanceof RuntimeBrokerException failure) {
                throw failure;
            }
            throw unavailable();
        }
    }

    /** Canonical-JSON SHA-256, the digest discipline every external identity uses. */
    protected static String canonicalDigest(Object value) {
        return digest(value);
    }

    private static String digest(Object value) {
        return DigestUtils.sha256Hex(JsonCodec.encode(canonical(value)));
    }

    private static Object canonical(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> sorted = new TreeMap<>();
            map.forEach((key, child) -> sorted.put((String) key, canonical(child)));
            return sorted;
        }
        if (value instanceof List<?> list) {
            return list.stream().map(ExternalRuntimeProvisioner::canonical).toList();
        }
        return value;
    }

    private static RuntimeLease lease(RuntimeProvisionSeed seed, URI endpoint) {
        return new RuntimeLease(seed.getProvisionalRuntimeId(), endpoint, seed.getToken(), seed.getLeaseId(),
                seed.getEpoch());
    }

    static RuntimeBrokerException conflict() {
        return new RuntimeBrokerException(409, "runtime_broker_resource_conflict",
                "External Runtime identity or lifecycle is not safe to adopt.", false);
    }

    static RuntimeBrokerException terminated() {
        return new RuntimeBrokerException(503, "runtime_broker_runtime_lost",
                "External Runtime was terminated.", true);
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(503, "runtime_external_unavailable",
                "External Runtime provider is unavailable.", true);
    }

    private record Placement(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, URI endpoint) { }
}
