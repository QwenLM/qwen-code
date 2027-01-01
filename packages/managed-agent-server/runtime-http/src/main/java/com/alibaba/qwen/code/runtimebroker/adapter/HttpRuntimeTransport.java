package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.ManagedShellEnvironment;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionCommandProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHookProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMcpProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMonitorProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedShellProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedTerminalProtocol;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.EOFException;
import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.regex.Pattern;

/**
 * HTTP client for private Runtime attestation, context and tool routes.
 *
 * <p>Attestation plus the tool operations execute, status, and cancel, keyed
 * by the original call reference. Status and cancel answers are projected to
 * the Broker's closed state and result. Prepared provider invocations use
 * their separate Session control protocol. MCP controls have their own
 * bounded envelope.
 */
public final class HttpRuntimeTransport implements WorkspacePhysicalTransport {
    static final int BODY_LIMIT_BYTES = 16 * 1024;
    static final int TOOL_REQUEST_LIMIT_BYTES = 256 * 1024;
    static final int TOOL_RESULT_LIMIT_BYTES = 1024 * 1024;
    static final String PATH = "/internal/managed-runtime/v2/attest";
    static final String EXECUTE_PATH = "/internal/managed-runtime/v2/execute";
    static final String STATUS_PATH = "/internal/managed-runtime/v2/status";
    static final String CANCEL_PATH = "/internal/managed-runtime/v2/cancel";
    static final String ACKNOWLEDGE_PATH = "/internal/managed-runtime/v2/acknowledge";
    static final String FENCE_PATH = "/internal/managed-runtime/v2/fence";
    static final String V3_EXECUTE_PATH = "/internal/managed-runtime/v3/execute";
    static final String V3_STATUS_PATH = "/internal/managed-runtime/v3/status";
    static final String V3_CANCEL_PATH = "/internal/managed-runtime/v3/cancel";
    static final String V3_ACKNOWLEDGE_PATH = "/internal/managed-runtime/v3/acknowledge";
    static final String PUBLICATION_INSTALL_PATH = "/internal/managed-runtime/v3/publications:install";
    static final String EXTERNAL_RECEIPT_PATH = "/internal/managed-runtime/v2/publication:drain-receipt";
    static final String EXTERNAL_STOP_PATH = "/internal/managed-runtime/v2/publication:stop-drained";
    static final String EXTERNAL_PUBLICATION_BEGIN_PATH = "/internal/managed-runtime/v2/publication:begin";
    static final String EXTERNAL_PUBLICATION_READ_PATH = "/internal/managed-runtime/v2/publication:read";
    static final String EXTERNAL_PUBLICATION_RENEW_PATH = "/internal/managed-runtime/v2/publication:renew";
    static final String EXTERNAL_PUBLICATION_ACK_PATH = "/internal/managed-runtime/v2/publication:ack";
    static final String EXTERNAL_PUBLICATION_DISCARD_PATH = "/internal/managed-runtime/v2/publication:discard";
    private static final int EXTERNAL_STOP_LIMIT = 64 * 1024;
    /** The worker answers publication reads in 256 KiB blocks; the envelope adds base64 and receipts. */
    static final int EXTERNAL_READ_BYTES = 256 * 1024;
    private static final int EXTERNAL_READ_RESPONSE_LIMIT = 512 * 1024;
    private static final int EXTERNAL_PUBLICATION_LIMIT = 64 * 1024;
    private static final Set<String> EXTERNAL_BEGIN_REQUEST_FIELDS = Set.of(
            "protocolVersion", "reference", "capture", "expiresAt", "captureId");
    private static final Set<String> EXTERNAL_READ_REQUEST_FIELDS = Set.of(
            "protocolVersion", "channelId", "streamId", "sequence", "acknowledgedSequence");
    private static final Set<String> EXTERNAL_RENEW_REQUEST_FIELDS = Set.of(
            "protocolVersion", "channelId", "expiresAt");
    private static final Set<String> EXTERNAL_ACK_REQUEST_FIELDS = Set.of(
            "protocolVersion", "channelId", "acknowledged");
    private static final Set<String> EXTERNAL_DISCARD_REQUEST_FIELDS = Set.of(
            "protocolVersion", "executionCallId");
    private static final Set<String> EXTERNAL_READ_RECEIPT_FIELDS = Set.of(
            "channelId", "streamId", "sequence", "byteLength", "digest", "eof");
    private static final Set<String> EXTERNAL_READ_READY_FIELDS = Set.of(
            "protocolVersion", "state", "receipt", "bytes", "exitCode", "signal");
    private static final String CHANNEL_ID_PATTERN =
            "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
    private static final String CAPTURE_ID_PATTERN = "[a-z0-9_-]{1,128}";
    private static final Pattern EXTENSION_DIGEST_PATTERN = Pattern.compile("[a-f0-9]{64}");
    public static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(30);
    private static final Set<String> RESPONSE_FIELDS = Set.of(
            "protocolVersion", "runtimeInstanceId", "runtimeIncarnation",
            "leaseId", "epoch", "provisionRequestId", "tenantId",
            "workspaceId", "workspaceGeneration", "workspaceCwd",
            "capabilityDigest", "isolationClass");
    private static final Set<String> TOOL_RESPONSE_FIELDS = Set.of(
            "protocolVersion", "state", "result", "lastSequence");
    private static final Set<String> TOOL_STATES = Set.of("prepared",
            "executing", "cancel_requested", "settled", "acknowledged",
            "unknown");
    private static final Set<String> EXECUTION_STATUSES = Set.of(
            "not_started", "success", "error", "cancelled");
    private static final Set<String> CALLER_REFERENCE_FIELDS = Set.of(
            "sessionId", "promptId", "callId", "argsDigest", "toolName",
            "input", "payloadDigest", "publicationId");
    private static final Set<String> RESULT_FIELDS = Set.of(
            "executionStatus", "responseParts", "error", "artifacts", "createdPrs");
    private static final Set<String> CREATED_PR_FIELDS = Set.of(
            "number", "url", "state", "headRefName");
    private static final Set<String> CREATED_PR_STATES = Set.of(
            "open", "merged", "closed");
    private static final int MAX_RESULT_CREATED_PRS = 10;
    private static final Set<String> ARTIFACT_FIELDS = Set.of(
            "title", "kind", "storage", "description", "workspacePath",
            "managedId", "url", "mimeType", "sizeBytes", "metadata",
            "updateOnly");
    private static final Set<String> ARTIFACT_STRING_FIELDS = Set.of(
            "kind", "storage", "description", "workspacePath",
            "managedId", "url", "mimeType");
    private static final int MAX_RESULT_ARTIFACTS = 20;
    private static final int MAX_ARTIFACT_METADATA_ENTRIES = 64;
    private static final Set<String> ERROR_FIELDS = Set.of("message", "type");
    private static final Set<String> V3_RESPONSE_FIELDS = Set.of(
            "protocolVersion", "toolResult", "state", "result", "lastSequence");
    private static final Set<String> V3_RESULT_FIELDS = Set.of(
            "executionStatus", "responseParts", "error", "capture", "createdPrs");
    private static final Set<String> V3_CAPTURE_FIELDS = Set.of(
            "captureStatus", "captureReason", "manifest", "previewTruncated",
            "deliveryStatus");
    private static final Set<String> V3_CAPTURE_REQUEST_FIELDS = Set.of(
            "tenantId", "sessionId", "turnId", "executionCallId",
            "bindingGeneration", "capturePolicy");
    private static final Set<String> V3_MANIFEST_REF_FIELDS = Set.of(
            "resourceId", "kind", "schemaVersion", "byteLength", "digest");
    private static final Set<String> V3_RECEIPT_FIELDS = Set.of(
            "executionCallId", "manifest", "deliveryStatus", "historyRevision");

    private static final String ATTR_WORKER_PREPARE_MS = "managed_agent.runtime.worker_call.prepare_ms";
    private static final String ATTR_WORKER_DNS_MS = "managed_agent.runtime.worker_call.dns_ms";
    private static final String ATTR_WORKER_CONNECT_MS = "managed_agent.runtime.worker_call.connect_ms";
    private static final String ATTR_WORKER_TLS_MS = "managed_agent.runtime.worker_call.tls_ms";
    private static final String ATTR_WORKER_RESPONSE_HEADERS_MS =
            "managed_agent.runtime.worker_call.response_headers_ms";
    private static final String ATTR_WORKER_RESPONSE_BODY_MS =
            "managed_agent.runtime.worker_call.response_body_ms";
    private static final String ATTR_WORKER_OUTCOME = "managed_agent.runtime.worker_call.outcome";

    private final WorkerHttpAdapter adapter;
    private final HttpClient ownedClient;
    private final Duration requestTimeout;
    private final Function<RuntimeLease, URI> endpointResolver;
    private ExtensionPreparation extensionPreparation;
    private String managedExtensionCacheDirectory;
    private String managedExtensionCgroupRoot;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile Duration attestationCacheTtl = Duration.ZERO;
    private volatile ConcurrentHashMap<String, CachedAttestation> attestationCache = new ConcurrentHashMap<>();
    private static final int MAX_ATTESTATION_CACHE_ENTRIES = 1024;
    private BackgroundWorkDeclarations backgroundWork = new BackgroundWorkDeclarations();
    private java.util.function.Supplier<Map<String, Object>> privateRoot =
            () -> { throw WorkspaceExecutionProfile.confinementUnavailable(); };

    private record CachedAttestation(String leaseId, RuntimeAttestation attestation, long expiresAtNanos) {
    }

    public HttpRuntimeTransport withTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
        return this;
    }

    public HttpRuntimeTransport withAttestationCacheTtl(Duration ttl) {
        if (ttl == null || ttl.isNegative()) {
            throw new IllegalArgumentException("attestationCacheTtl must be non-negative");
        }
        this.attestationCacheTtl = ttl;
        if (ttl.isZero()) {
            this.attestationCache.clear();
        }
        return this;
    }

    private void shareAttestationCacheFrom(HttpRuntimeTransport source) {
        this.attestationCacheTtl = source.attestationCacheTtl;
        this.attestationCache = source.attestationCache;
        this.backgroundWork = source.backgroundWork;
    }

    @Override
    public boolean supportsBackgroundWork(RuntimeLease lease) {
        return backgroundWork.contains(lease.getLeaseId());
    }

    public void invalidateAttestationCache(String leaseId) {
        if (leaseId == null) {
            return;
        }
        if (!attestationCache.isEmpty()) {
            attestationCache.entrySet().removeIf(entry -> leaseId.equals(entry.getValue().leaseId()));
        }
        ExtensionPreparation preparation = this.extensionPreparation;
        if (preparation != null) {
            preparation.invalidateConfirmedDigests(leaseId);
        }
    }

    public void withPrivateRoot(java.util.function.Supplier<Map<String, Object>> recipe) {
        privateRoot = Objects.requireNonNull(recipe, "recipe");
    }

    public HttpRuntimeTransport withManagedExtensionCacheDirectory(String directory, String cgroupRoot) {
        if (directory == null || !Path.of(directory).isAbsolute()) {
            throw new IllegalArgumentException("Extension cache must be absolute");
        }
        this.managedExtensionCacheDirectory = directory;
        this.managedExtensionCgroupRoot = cgroupRoot;
        return this;
    }

    private ManagedContextProtocol.Boot contextBoot(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        String digest = request.getScope().getCapabilityDigest();
        return ManagedContextProtocol.boot(request, seed,
                ManagedExtensionExecutionProfile.admits(digest)
                        ? ManagedExtensionExecutionProfile.configuration(digest,
                                managedExtensionCacheDirectory, managedExtensionCgroupRoot) : null,
                WorkspaceExecutionProfile.isConfined(digest) ? privateRoot.get() : null);
    }

    public void configureExtensionPreparation(ExtensionPreparation preparation) {
        this.extensionPreparation = Objects.requireNonNull(preparation, "preparation");
    }

    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime, String harnessSessionId,
            ContextBinding binding, Map<String, Object> operation) {
        ManagedExtensionProtocol.validateOperation(operation);
        Map<String, Object> immutable = BrokerValues.immutableMap(operation);
        boolean isPrepare = "extension-prepare".equals(immutable.get("kind"));
        ExtensionPreparation preparation = this.extensionPreparation;
        String leaseId = runtime.getLease() == null ? null : runtime.getLease().getLeaseId();
        long observedCacheEpoch = -1L;
        CompletionStage<Map<String, Object>> prepared;
        if (isPrepare) {
            if (preparation == null) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                        "managed_extension_unavailable", "Managed extension package preparation is unavailable.", false));
            }
            observedCacheEpoch = leaseId == null ? 0L : preparation.confirmedDigestsEpoch(leaseId);
            prepared = preparation.prepare(runtime, harnessSessionId, immutable);
        } else {
            prepared = CompletableFuture.completedFuture(immutable);
        }
        var scope = runtime.getRequest().getScope();
        Map<String, Object> sessionKey = Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                "sessionId", harnessSessionId);
        Map<String, Object> context = Map.of("tenantId", binding.getTenantId(), "workspaceId", binding.getWorkspaceId(),
                "workspaceGeneration", Long.toString(binding.getWorkspaceGeneration()), "storageId", binding.getStorageId(),
                "cwdRelative", binding.getCwdRelative(), "contextConfigRef", binding.getContextConfigRef(),
                "contextRevision", Long.toString(binding.getContextRevision()));
        CompletionStage<byte[]> response = prepared.thenCompose(privateOperation -> post(runtime.getLease(),
                ManagedExtensionProtocol.PATH,
                encodeToolRequest(Map.of("protocolVersion", 1, "sessionKey", sessionKey, "contextBinding", context,
                        "operation", privateOperation), ManagedExtensionProtocol.REQUEST_LIMIT),
                ManagedExtensionProtocol.RESPONSE_LIMIT));
        if (isPrepare) {
            long prePrepareEpoch = observedCacheEpoch;
            response = response.handle((bytes, failure) -> {
                if (failure == null) {
                    return CompletableFuture.completedFuture(bytes);
                }
                Throwable cause = failure instanceof CompletionException wrapped && wrapped.getCause() != null
                        ? wrapped.getCause() : failure;
                boolean shouldRetry = cause instanceof RuntimeBrokerException brokerError
                        && brokerError.getStatusCode() == 409
                        && "managed_extension_configuration_unavailable".equals(brokerError.getCode())
                        && leaseId != null
                        && (prePrepareEpoch < 0L
                                ? preparation.invalidateConfirmedDigests(leaseId)
                                : (prePrepareEpoch > 0L && preparation.invalidateConfirmedDigests(leaseId, prePrepareEpoch)));
                if (shouldRetry) {
                    return preparation.prepare(runtime, harnessSessionId, immutable)
                            .thenCompose(privateOperation -> post(runtime.getLease(), ManagedExtensionProtocol.PATH,
                                    encodeToolRequest(Map.of("protocolVersion", 1, "sessionKey", sessionKey,
                                            "contextBinding", context, "operation", privateOperation),
                                            ManagedExtensionProtocol.REQUEST_LIMIT),
                                    ManagedExtensionProtocol.RESPONSE_LIMIT));
                }
                return CompletableFuture.<byte[]>failedFuture(cause);
            }).thenCompose(stage -> stage);
        }
        return response.thenApply(bytes -> ManagedExtensionProtocol.response(bytes, scope, harnessSessionId, immutable));
    }

    public CompletionStage<Map<String, Object>> extensionStop(RuntimeLease lease, String retirementId) {
        BrokerValues.requireId(retirementId, "retirementId");
        return post(lease, ManagedExtensionProtocol.PATH + "/retire",
                encodeToolRequest(Map.of("protocolVersion", 1, "retirementId", retirementId), BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenApply(ManagedContextProtocol::parse);
    }

    public HttpRuntimeTransport() {
        this(defaultHttpClient(), REQUEST_TIMEOUT, RuntimeLease::getEndpoint, true);
    }

    public HttpRuntimeTransport(HttpClient client) {
        this(client, REQUEST_TIMEOUT);
    }

    public HttpRuntimeTransport(WorkerHttpAdapter adapter) {
        this(adapter, REQUEST_TIMEOUT, RuntimeLease::getEndpoint);
    }

    public HttpRuntimeTransport(Function<RuntimeLease, URI> endpointResolver) {
        this(defaultHttpClient(), REQUEST_TIMEOUT, endpointResolver, true);
    }

    public HttpRuntimeTransport(WorkerHttpAdapter adapter, Function<RuntimeLease, URI> endpointResolver) {
        this(adapter, REQUEST_TIMEOUT, endpointResolver);
    }

    HttpRuntimeTransport(HttpClient client, Duration requestTimeout) {
        this(client, requestTimeout, RuntimeLease::getEndpoint);
    }

    HttpRuntimeTransport(HttpClient client, Duration requestTimeout, Function<RuntimeLease, URI> endpointResolver) {
        this(client, requestTimeout, endpointResolver, false);
    }

    private HttpRuntimeTransport(HttpClient client, Duration requestTimeout,
            Function<RuntimeLease, URI> endpointResolver, boolean ownsClient) {
        this(requireClientAdapter(client), ownsClient ? client : null, requestTimeout, endpointResolver);
    }

    HttpRuntimeTransport(WorkerHttpAdapter adapter, Duration requestTimeout,
            Function<RuntimeLease, URI> endpointResolver) {
        this(adapter, null, requestTimeout, endpointResolver);
    }

    private HttpRuntimeTransport(WorkerHttpAdapter adapter, HttpClient ownedClient, Duration requestTimeout,
            Function<RuntimeLease, URI> endpointResolver) {
        if (adapter == null) {
            throw new IllegalArgumentException("adapter is required");
        }
        if (requestTimeout == null || requestTimeout.isNegative()
                || requestTimeout.isZero()) {
            throw new IllegalArgumentException("requestTimeout is required");
        }
        this.adapter = adapter;
        this.ownedClient = ownedClient;
        this.requestTimeout = requestTimeout;
        this.endpointResolver = Objects.requireNonNull(endpointResolver, "endpointResolver");
    }

    private static HttpClient defaultHttpClient() {
        return HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofSeconds(5))
                .build();
    }

    public void close() {
        if (ownedClient != null) {
            ownedClient.shutdownNow();
        }
    }

    private static WorkerHttpAdapter requireClientAdapter(HttpClient client) {
        if (client == null) {
            throw new IllegalArgumentException("client is required");
        }
        return WorkerHttpAdapter.fromHttpClient(client);
    }

    @Override
    public CompletionStage<Map<String, String>> observeWorkerEnvironment(RuntimeBindingRecord runtime) {
        var request = runtime.getRequest();
        var seed = runtime.getProvisionSeed();
        var lease = runtime.getLease();
        if (runtime.getState() != RuntimeBindingRecord.State.READY || runtime.isDrainRequested()
                || !request.isManagedContext() || seed == null || lease == null || !seed.matches(lease)) {
            return CompletableFuture.completedFuture(Map.of());
        }
        // A cached proof cannot establish a live observation. Never populate or invalidate it here.
        var boot = contextBoot(request, seed).toWire();
        var body = ManagedContextProtocol.attestationRequest(boot);
        Duration timeout = requestTimeout.compareTo(Duration.ofSeconds(2)) < 0 ? requestTimeout : Duration.ofSeconds(2);
        return post(lease, ManagedContextProtocol.ATTEST_PATH, encodeToolRequest(body, BODY_LIMIT_BYTES),
                BODY_LIMIT_BYTES, null, timeout, true, null, true)
                .thenApply(bytes -> ManagedContextProtocol.verifyWorkerEnvironment(
                        ManagedContextProtocol.parse(bytes), ManagedContextProtocol.attestationResponse(boot)));
    }

    @Override
    public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return attest(lease, request, seed, false);
    }

    private CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, boolean cancelExchange) {
        if (lease == null || request == null || seed == null) {
            throw new IllegalArgumentException(
                    "lease, request, and seed are required");
        }
        if (!seed.matches(lease)) {
            throw new IllegalArgumentException(
                    "seed must bind the lease");
        }
        if (request.isManagedContext()) {
            ManagedContextProtocol.Boot boot = contextBoot(request, seed);
            Map<String, Object> body = ManagedContextProtocol.attestationRequest(boot.toWire());
            String path = ManagedContextProtocol.ATTEST_PATH;
            byte[] encoded = encodeToolRequest(body, BODY_LIMIT_BYTES);
            Duration cacheTtl = this.attestationCacheTtl;
            String cacheKey = cacheTtl.isPositive()
                    ? attestationCacheKey(lease, request, seed, encoded) : null;
            if (cacheKey != null) {
                CachedAttestation cached = attestationCache.get(cacheKey);
                if (cached != null) {
                    if (cached.expiresAtNanos() - System.nanoTime() > 0L) {
                        return CompletableFuture.completedFuture(cached.attestation());
                    }
                    attestationCache.remove(cacheKey, cached);
                }
            }
            long started = System.nanoTime();
            var cancelled = new AtomicBoolean();
            var pending = new AtomicReference<>(
                    post(lease, path, encoded, BODY_LIMIT_BYTES, null).toCompletableFuture());
            var attested = pending.get()
                    .exceptionallyCompose(error -> {
                        long remaining = requestTimeout.toNanos() - (System.nanoTime() - started);
                        // Read-only confirmation can race an idle SSH connection closing.
                        if (remaining > 0 && causedByEof(error)) {
                            var retry = post(lease, path, encoded, BODY_LIMIT_BYTES, null,
                                    Duration.ofNanos(remaining)).toCompletableFuture();
                            pending.set(retry);
                            if (cancelled.get()) {
                                retry.cancel(true);
                            }
                            return retry;
                        }
                        return CompletableFuture.failedFuture(unwrap(error));
                    })
                    .thenApply(bytes -> {
                        var actual = ManagedContextProtocol.parse(bytes);
                        ManagedContextProtocol.verify(actual,
                                ManagedContextProtocol.attestationResponse(boot.toWire()));
                        RuntimeAttestation result = new RuntimeAttestation(seed.getProvisionalRuntimeId(),
                                seed.getGatewayIncarnation(), seed.getLeaseId(),
                                seed.getEpoch(), request.getScope(),
                                seed.getProvisionRequestId(), request.getStorageId());
                        if (cacheKey != null) {
                            long nowNanos = System.nanoTime();
                            if (attestationCache.size() >= MAX_ATTESTATION_CACHE_ENTRIES) {
                                attestationCache.entrySet().removeIf(
                                        entry -> entry.getValue().expiresAtNanos() - nowNanos <= 0L);
                                if (attestationCache.size() >= MAX_ATTESTATION_CACHE_ENTRIES) {
                                    int toRemove = MAX_ATTESTATION_CACHE_ENTRIES / 4;
                                    var keys = attestationCache.keySet().iterator();
                                    while (toRemove > 0 && keys.hasNext()) {
                                        keys.next();
                                        keys.remove();
                                        toRemove--;
                                    }
                                }
                            }
                            attestationCache.put(cacheKey, new CachedAttestation(
                                    lease.getLeaseId(), result, nowNanos + cacheTtl.toNanos()));
                        }
                        return result;
                    });
            attested.whenCompleteAsync((value, error) -> {
                if (error != null && cacheKey != null) {
                    invalidateAttestationCache(lease.getLeaseId());
                }
                if (cancelExchange && attested.isCancelled()) {
                    cancelled.set(true);
                    pending.get().cancel(true);
                }
            });
            return attested;
        }
        RuntimeScope scope = request.getScope();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("provisionRequestId", seed.getProvisionRequestId());
        body.put("tenantId", scope.getTenantId());
        body.put("workspaceId", scope.getWorkspaceId());
        body.put("workspaceGeneration", scope.getWorkspaceGeneration());
        body.put("workspaceCwd", scope.getCanonicalCwd());
        body.put("capabilityDigest", scope.getCapabilityDigest());
        body.put("isolationClass", scope.getIsolationClass());
        CompletableFuture<RuntimeAttestation> result =
                new CompletableFuture<>();
        CompletableFuture<HttpResponse<BoundedBody>> exchange = adapter
                .sendAsync(request(lease, body), BODY_LIMIT_BYTES,
                        WorkerHttpAdapter.PhaseObserver.NOOP);
        // Resume the caller's trace on the HTTP client thread that completes this.
        exchange.whenCompleteAsync((response, error) -> {
            if (error != null) {
                result.completeExceptionally(unavailable(unwrap(error)));
                return;
            }
            try {
                result.complete(parse(response, response.body(), lease,
                        request, seed));
            } catch (RuntimeException exception) {
                result.completeExceptionally(exception);
            }
        }, tracer.inCurrentContext());
        CompletableFuture<RuntimeAttestation> returned = result
                .orTimeout(requestTimeout.toMillis(), TimeUnit.MILLISECONDS)
                .handle((value, error) -> {
                    if (error == null) {
                        return value;
                    }
                    Throwable cause = unwrap(error);
                    if (cause instanceof RuntimeBrokerException failure) {
                        throw failure;
                    }
                    throw unavailable(cause);
                });
        // A deadline completes the stage on the shared CompletableFuture delay
        // thread, and cancelling the exchange closes a socket: keep that off
        // the caller's completion path and off the timer thread.
        returned.whenCompleteAsync((value, error) -> {
            if (error != null || returned.isCancelled()) {
                exchange.cancel(true);
                result.cancel(false);
            }
        });
        return returned;
    }

    @Override
    public CompletionStage<Boolean> recoverExternalFileDrain(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        if (!WorkspaceExecutionProfile.isSessionFilesRequest(request)) {
            throw new IllegalArgumentException("A session-isolated external file Runtime is required.");
        }
        HttpRequest receipt = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_RECEIPT_PATH, encodeToolRequest(
                        Map.of("protocolVersion", 2, "channel", "all"), EXTERNAL_STOP_LIMIT));
        return externalExchange(lease, request, seed, receipt, EXTERNAL_STOP_LIMIT, true, bytes -> {
            validateExternalDrain(bytes, true);
            return true;
        }).thenApply(Boolean.TRUE::equals);
    }

    /** Attests and retires only the saved external worker; the private proof bytes are not fetched. */
    @Override
    public CompletionStage<Void> stopExternalWorkspaceDrained(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        HttpRequest stop = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_STOP_PATH, encodeToolRequest(
                        Map.of("protocolVersion", 2, "channel", "all"), EXTERNAL_STOP_LIMIT));
        return externalExchange(lease, request, seed, stop, EXTERNAL_STOP_LIMIT, true, bytes -> {
            validateExternalDrain(bytes, false);
            return null;
        });
    }

    /**
     * Opens the original worker's own capture channel for one foreground Shell
     * execution. The Broker, not the worker, is the producer towards the
     * control plane, so this returns the worker-local channel the Broker reads
     * from; it never installs a control-plane grant on the worker.
     */
    @Override
    public CompletionStage<String> externalPublicationBegin(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            Map<String, Object> reference, Map<String, Object> capture, long expiresAt,
            String captureId) {
        requireClosed(reference, Set.of("sessionId", "promptId", "callId", "argsDigest"), "reference");
        requireClosed(capture, V3_CAPTURE_REQUEST_FIELDS, "capture");
        if (!"complete_required".equals(capture.get("capturePolicy"))
                || captureId == null || !captureId.matches(CAPTURE_ID_PATTERN)
                || expiresAt <= 0 || expiresAt > 9_007_199_254_740_991L) {
            throw new IllegalArgumentException("External publication capture is invalid.");
        }
        for (String key : List.of("tenantId", "sessionId", "turnId", "executionCallId", "bindingGeneration")) {
            if (!(capture.get(key) instanceof String text) || text.isEmpty()) {
                throw new IllegalArgumentException("capture " + key + " is invalid");
            }
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("reference", referenceIdentity(reference));
        body.put("capture", capture);
        body.put("expiresAt", expiresAt);
        body.put("captureId", captureId);
        requireClosed(body, EXTERNAL_BEGIN_REQUEST_FIELDS, "publication begin");
        HttpRequest begin = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_PUBLICATION_BEGIN_PATH, encodeToolRequest(body, EXTERNAL_PUBLICATION_LIMIT));
        return externalExchange(lease, request, seed, begin, EXTERNAL_PUBLICATION_LIMIT, false, bytes -> {
            Map<String, Object> response = parseExternalPublication(bytes);
            if (!response.keySet().equals(Set.of("protocolVersion", "channelId"))
                    || !(response.get("channelId") instanceof String channelId)
                    || !channelId.matches(CHANNEL_ID_PATTERN)) {
                throw protocol("External publication channel was not confirmed.");
            }
            return channelId;
        });
    }

    /**
     * Reads one bounded block of the original capture, acknowledging every
     * sequence up to {@code acknowledgedSequence}. The final block of a stream
     * carries {@code eof: true} directly (or an empty block with {@code eof: true}
     * for an empty stream).
     */
    @Override
    public CompletionStage<Map<String, Object>> externalPublicationRead(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, String streamId, long sequence, long acknowledgedSequence) {
        return externalPublicationRead(lease, request, seed, registrationRevision, channelId,
                streamId, sequence, acknowledgedSequence, false);
    }

    private CompletionStage<Map<String, Object>> externalPublicationRead(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, String streamId, long sequence, long acknowledgedSequence,
            boolean attestFirst) {
        requireExternalPublicationIdentity(lease, request, seed, registrationRevision, false);
        if (channelId == null || !channelId.matches(CHANNEL_ID_PATTERN)
                || !("stdout".equals(streamId) || "stderr".equals(streamId))
                    || sequence < 0 || sequence > 9_007_199_254_740_991L
                    || acknowledgedSequence < -1 || acknowledgedSequence > sequence) {
            throw new IllegalArgumentException("External publication cursor is invalid.");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("channelId", channelId);
        body.put("streamId", streamId);
        body.put("sequence", sequence);
        body.put("acknowledgedSequence", acknowledgedSequence);
        requireClosed(body, EXTERNAL_READ_REQUEST_FIELDS, "publication read");
        HttpRequest read = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_PUBLICATION_READ_PATH, encodeToolRequest(body, EXTERNAL_PUBLICATION_LIMIT));
        return externalExchange(lease, request, seed, read, EXTERNAL_READ_RESPONSE_LIMIT, attestFirst, bytes -> {
            Map<String, Object> response = parseExternalPublication(bytes, EXTERNAL_READ_RESPONSE_LIMIT);
            if (response.keySet().equals(Set.of("protocolVersion", "state"))
                    && "pending".equals(response.get("state"))) {
                return Map.of("state", "pending");
            }
            if (!response.keySet().equals(EXTERNAL_READ_READY_FIELDS)
                    || !"ready".equals(response.get("state"))
                    || !(response.get("bytes") instanceof String encoded)
                    || !(response.get("receipt") instanceof Map<?, ?> raw)) {
                throw protocol("External publication read was not confirmed.");
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> receipt = (Map<String, Object>) raw;
            byte[] block;
            try {
                block = Base64.getDecoder().decode(encoded);
            } catch (IllegalArgumentException invalid) {
                throw protocol("External publication block is invalid.", invalid);
            }
            Long length = BrokerValues.exactLong(receipt.get("byteLength"));
            Long delivered = BrokerValues.exactLong(receipt.get("sequence"));
            if (!receipt.keySet().equals(EXTERNAL_READ_RECEIPT_FIELDS)
                    || !channelId.equals(receipt.get("channelId"))
                    || !streamId.equals(receipt.get("streamId"))
                    || delivered == null || delivered != sequence
                    || length == null || length != block.length || block.length > EXTERNAL_READ_BYTES
                    || !(receipt.get("digest") instanceof String digest)
                    || !digest.matches("[0-9a-f]{64}")
                    || !DigestUtils.sha256Hex(block).equals(digest)
                    || !(receipt.get("eof") instanceof Boolean eof)
                    || (block.length == 0 && !eof)) {
                throw protocol("External publication receipt is invalid.");
            }
            Map<String, Object> ready = new LinkedHashMap<>();
            ready.put("state", "ready");
            ready.put("bytes", block);
            ready.put("eof", eof);
            ready.put("exitCode", exitCode(response.get("exitCode")));
            ready.put("signal", signal(response.get("signal")));
            return Collections.unmodifiableMap(ready);
        });
    }

    /**
     * Acknowledges the delivered final sequences of both streams in one exchange
     * without re-reading payload bytes.
     */
    @Override
    public CompletionStage<Void> externalPublicationAck(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long stdoutSequence, long stderrSequence) {
        requireExternalPublicationIdentity(lease, request, seed, registrationRevision, false);
        if (channelId == null || !channelId.matches(CHANNEL_ID_PATTERN)
                || stdoutSequence < -1 || stdoutSequence > 9_007_199_254_740_991L
                || stderrSequence < -1 || stderrSequence > 9_007_199_254_740_991L) {
            throw new IllegalArgumentException("External publication acknowledgement is invalid.");
        }
        Map<String, Object> acknowledged = new LinkedHashMap<>();
        acknowledged.put("stdout", stdoutSequence);
        acknowledged.put("stderr", stderrSequence);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("channelId", channelId);
        body.put("acknowledged", acknowledged);
        requireClosed(body, EXTERNAL_ACK_REQUEST_FIELDS, "publication ack");
        HttpRequest ack = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_PUBLICATION_ACK_PATH, encodeToolRequest(body, EXTERNAL_PUBLICATION_LIMIT));
        return externalExchange(lease, request, seed, ack, EXTERNAL_PUBLICATION_LIMIT, false, bytes -> {
            Map<String, Object> response = parseExternalPublication(bytes);
            if (!response.keySet().equals(Set.of("protocolVersion", "acknowledged"))
                    || !Boolean.TRUE.equals(response.get("acknowledged"))) {
                throw protocol("External publication acknowledgement was not confirmed.");
            }
            return null;
        });
    }

    private static Long exitCode(Object value) {
        if (value == null) {
            return null;
        }
        Long code = BrokerValues.exactLong(value);
        if (code == null || code < -(1L << 31) || code > (1L << 32) - 1) {
            throw protocol("External publication exit code is invalid.");
        }
        return code;
    }

    private static String signal(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof String name) || !name.matches("SIG[A-Z0-9]{1,16}")) {
            throw protocol("External publication signal is invalid.");
        }
        return name;
    }

    /**
     * Readiness evidence for the external foreground-Shell lane: a worker that
     * answers its own publication protocol for this exact lease, storage
     * revision and incarnation. The probe names a channel that cannot exist,
     * so the worker's own closed-lane refusal is the positive answer; a
     * transport, identity or protocol failure is absence of evidence, never
     * evidence that the worker is gone.
     */
    @Override
    public CompletionStage<Boolean> externalPublicationReady(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        try {
            return externalPublicationRead(lease, request, seed, registrationRevision,
                    "00000000-0000-4000-8000-000000000000", "stdout", 0, -1, true)
                    .<Boolean>thenApply(ignored -> true)
                    .exceptionally(error -> unwrap(error) instanceof RuntimeBrokerException failure
                            && failure.getStatusCode() == 409
                            && "managed_runtime_publication_closed".equals(failure.getCode()));
        } catch (RuntimeException failure) {
            return CompletableFuture.completedFuture(false);
        }
    }

    /**
     * Extends one worker channel to the current grant horizon. The grant is
     * bounded by the writer lease, which the Harness renews, while a foreground
     * Shell may run longer than one lease; a channel frozen at its opening
     * horizon would close mid-command and no drain could ever complete.
     */
    @Override
    public CompletionStage<Void> externalPublicationRenew(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long expiresAt) {
        if (channelId == null || !channelId.matches(CHANNEL_ID_PATTERN)
                || expiresAt <= 0 || expiresAt > 9_007_199_254_740_991L) {
            throw new IllegalArgumentException("External publication renewal is invalid.");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("channelId", channelId);
        body.put("expiresAt", expiresAt);
        requireClosed(body, EXTERNAL_RENEW_REQUEST_FIELDS, "publication renew");
        HttpRequest renew = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_PUBLICATION_RENEW_PATH, encodeToolRequest(body, EXTERNAL_PUBLICATION_LIMIT));
        return externalExchange(lease, request, seed, renew, EXTERNAL_PUBLICATION_LIMIT, false, bytes -> {
            Map<String, Object> response = parseExternalPublication(bytes);
            if (!response.keySet().equals(Set.of("protocolVersion", "renewed"))
                    || !Boolean.TRUE.equals(response.get("renewed"))) {
                throw protocol("External publication renewal was not confirmed.");
            }
            return null;
        });
    }

    @Override
    public CompletionStage<Void> externalPublicationDiscard(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String executionCallId) {
        requireExternalPublicationIdentity(lease, request, seed, registrationRevision, false);
        if (executionCallId == null || executionCallId.isEmpty()) {
            throw new IllegalArgumentException("External publication execution is invalid.");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("executionCallId", executionCallId);
        requireClosed(body, EXTERNAL_DISCARD_REQUEST_FIELDS, "publication discard");
        HttpRequest discard = externalPublicationRequest(lease, request, seed, registrationRevision,
                EXTERNAL_PUBLICATION_DISCARD_PATH, encodeToolRequest(body, EXTERNAL_PUBLICATION_LIMIT));
        return externalExchange(lease, request, seed, discard, EXTERNAL_PUBLICATION_LIMIT, false, bytes -> {
            Map<String, Object> response = parseExternalPublication(bytes);
            if (!response.keySet().equals(Set.of("protocolVersion", "discarded"))
                    || !Boolean.TRUE.equals(response.get("discarded"))) {
                throw protocol("External publication discard was not confirmed.");
            }
            return null;
        });
    }

    private void requireExternalPublicationIdentity(RuntimeLease lease, RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, long registrationRevision, boolean sharedFilesStop) {
        if (lease == null || seed == null || !seed.matches(lease) || request == null
                || !"external-workspace".equals(request.getProvisionerKind()) || !request.isManagedContext()
                || !("session".equals(request.getScope().getIsolationClass()) || sharedFilesStop
                        || WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(request)
                                && "workspace".equals(request.getScope().getIsolationClass())
                                && managedExtensionCacheDirectory != null)
                || !WorkspaceExecutionProfile.admitsExternalWorkspaceDigest(request.getScope().getCapabilityDigest())
                || registrationRevision <= 0 || registrationRevision > 9_007_199_254_740_991L
                || adapter.followsRedirects()
                || !lease.getEndpoint().equals(endpoint(lease))) {
            throw new IllegalArgumentException("Original external Workspace publication identity is required.");
        }
    }

    private HttpRequest externalPublicationRequest(RuntimeLease lease, RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, long registrationRevision, String path, byte[] body) {
        boolean sharedFilesStop = EXTERNAL_STOP_PATH.equals(path)
                && WorkspaceExecutionProfile.isExternalWorkspaceRetirementRequest(request)
                && WorkspaceExecutionProfile.CAPABILITY_DIGEST.equals(request.getScope().getCapabilityDigest());
        requireExternalPublicationIdentity(lease, request, seed, registrationRevision, sharedFilesStop);
        HttpRequest.Builder builder = HttpRequest.newBuilder(lease.getEndpoint().resolve(path))
                .timeout(requestTimeout)
                .header("Authorization", "Bearer " + lease.getToken())
                .header("Cache-Control", "no-store")
                .header("Content-Type", "application/json")
                .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                .header("X-Qwen-Managed-Lease-Epoch", Long.toString(lease.getEpoch()))
                .header("X-Qwen-Managed-Storage-Revision", Long.toString(registrationRevision))
                .header("X-Qwen-Managed-Runtime-Incarnation", seed.getGatewayIncarnation());
        tracer.inject(builder::header);
        return builder
                .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                .build();
    }

    private static Map<String, Object> parseExternalPublication(byte[] bytes) {
        return parseExternalPublication(bytes, EXTERNAL_PUBLICATION_LIMIT);
    }

    private static Map<String, Object> parseExternalPublication(byte[] bytes, int limit) {
        // Reuse only the strict JSON reader, not the protocol validators.
        Map<String, Object> response;
        try {
            response = ManagedContextProtocol.parseCanonical(bytes, limit);
        } catch (RuntimeException invalid) {
            throw protocol("External publication response is invalid.", invalid);
        }
        if (!Long.valueOf(2).equals(BrokerValues.exactLong(response.get("protocolVersion")))) {
            throw protocol("External publication response is invalid.");
        }
        return response;
    }

    /**
     * Performs a publication exchange on the saved lease origin, optionally
     * running a pinned attestation first (used for readiness probes and drained
     * retirement). Hot-path channel operations rely on the worker's own
     * authentication and pinned identity headers (bearer token, lease id/epoch,
     * storage revision and runtime incarnation).
     */
    private <T> CompletionStage<T> externalExchange(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, HttpRequest exchangeRequest,
            int responseLimit, boolean attestFirst, Function<byte[], T> parse) {
        var active = new AtomicReference<CompletableFuture<?>>();
        CompletableFuture<T> result = new CompletableFuture<>();
        // Keep the overall deadline in the same retryable error contract as the HTTP deadline.
        var deadline = new CompletableFuture<Void>();
        deadline.orTimeout(requestTimeout.toMillis(), TimeUnit.MILLISECONDS).exceptionally(error -> {
            result.completeExceptionally(unavailable(unwrap(error)));
            return null;
        });
        result.whenComplete((ignored, error) -> deadline.complete(null));
        result.whenCompleteAsync((ignored, error) -> {
            if (error != null || result.isCancelled()) {
                CompletableFuture<?> running = active.get();
                if (running != null) {
                    running.cancel(true);
                }
            }
        });
        Executor inCaller = tracer.inCurrentContext();
        java.util.function.Consumer<HttpRequest> sendExchange = target -> {
            if (result.isDone()) {
                return;
            }
            try {
                var exchange = adapter.sendAsync(target, responseLimit,
                        WorkerHttpAdapter.PhaseObserver.NOOP);
                active.set(exchange);
                if (result.isDone()) {
                    exchange.cancel(true);
                    return;
                }
                exchange.whenCompleteAsync((response, failure) -> {
                    if (failure != null) {
                        result.completeExceptionally(unavailable(unwrap(failure)));
                        return;
                    }
                    try {
                        if ((EXTERNAL_PUBLICATION_BEGIN_PATH.equals(exchangeRequest.uri().getPath())
                                || EXTERNAL_PUBLICATION_READ_PATH.equals(exchangeRequest.uri().getPath())
                                || EXTERNAL_PUBLICATION_RENEW_PATH.equals(exchangeRequest.uri().getPath())
                                || EXTERNAL_PUBLICATION_ACK_PATH.equals(exchangeRequest.uri().getPath())
                                || EXTERNAL_PUBLICATION_DISCARD_PATH.equals(exchangeRequest.uri().getPath()))
                                && response.statusCode() == 409 && !response.body().overflow()
                                && externalPublicationRefused(response)) {
                            throw error(409, "managed_runtime_publication_closed",
                                    "Managed Runtime publication lane is closed.", false);
                        }
                        if (response.statusCode() != 200 || response.body().overflow()
                                || !"no-store".equals(response.headers().firstValue("Cache-Control").orElse(""))
                                || !jsonContentType(response.headers().firstValue("Content-Type").orElse(""))
                                || response.headers().firstValue("Content-Encoding").isPresent()) {
                            throw protocol("External publication exchange was not confirmed.");
                        }
                        result.complete(parse.apply(response.body().bytes()));
                    } catch (RuntimeException invalid) {
                        result.completeExceptionally(invalid);
                    }
                }, inCaller);
            } catch (RuntimeException failure) {
                result.completeExceptionally(failure);
            }
        };
        if (attestFirst) {
            // Pin the attestation too: a resolver must not switch origins between the two requests.
            var pinned = new HttpRuntimeTransport(adapter, requestTimeout, RuntimeLease::getEndpoint)
                    .withTracer(tracer);
            if (managedExtensionCacheDirectory != null) {
                pinned.withManagedExtensionCacheDirectory(managedExtensionCacheDirectory, managedExtensionCgroupRoot);
            }
            boolean receiptOnly = EXTERNAL_RECEIPT_PATH.equals(exchangeRequest.uri().getPath());
            boolean stop = EXTERNAL_STOP_PATH.equals(exchangeRequest.uri().getPath());
            if (!stop && !receiptOnly) {
                pinned.shareAttestationCacheFrom(this);
            }
            var attestation = pinned.attest(lease, request, seed, true)
                    .toCompletableFuture();
            active.set(attestation);
            attestation.whenComplete((ignored, error) -> {
                if (result.isDone()) {
                    return;
                }
                if (error == null && receiptOnly) {
                    // A live worker still needs all file results acknowledged before a stop.
                    result.complete(null);
                } else if (error == null) {
                    sendExchange.accept(exchangeRequest);
                } else if ((stop || receiptOnly) && WorkspaceExecutionProfile.isSessionFilesRequest(request)
                        && unwrap(error) instanceof RuntimeBrokerException failure
                        && "drain_receipt_available".equals(failure.getCode())) {
                    try {
                        sendExchange.accept(HttpRequest.newBuilder(exchangeRequest, (name, header) -> true)
                                .uri(lease.getEndpoint().resolve(EXTERNAL_RECEIPT_PATH))
                                .build());
                    } catch (RuntimeException invalid) {
                        result.completeExceptionally(invalid);
                    }
                } else {
                    result.completeExceptionally(unwrap(error));
                }
            });
        } else {
            sendExchange.accept(exchangeRequest);
        }
        return result;
    }

    private static boolean externalPublicationRefused(HttpResponse<BoundedBody> response) {
        if (!"no-store".equals(response.headers().firstValue("Cache-Control").orElse(""))
                || !jsonContentType(response.headers().firstValue("Content-Type").orElse(""))
                || response.headers().firstValue("Content-Encoding").isPresent()) {
            return false;
        }
        try {
            Map<String, Object> fields = ManagedContextProtocol.parseCanonical(
                    response.body().bytes(), EXTERNAL_PUBLICATION_LIMIT);
            return fields.keySet().equals(Set.of("code", "error"))
                    && "managed_runtime_publication_closed".equals(fields.get("code"))
                    && fields.get("error") instanceof String message && !message.isEmpty();
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static void validateExternalDrain(byte[] bytes, boolean receiptOnly) {
        Map<String, Object> response = parseExternalPublication(bytes);
        if ("unknown".equals(response.get("state"))
                && response.keySet().equals(Set.of("protocolVersion", "state"))) {
            throw unavailable(null);
        }
        if ("undrained".equals(response.get("state"))
                && response.keySet().equals(Set.of("protocolVersion", "state", "channels"))
                && response.get("channels") instanceof List<?> channels && !channels.isEmpty()
                && channels.stream().allMatch(channel -> channel instanceof String id
                        && id.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"))) {
            throw unavailable(null);
        }
        if (!response.keySet().equals(Set.of("protocolVersion", "state", "proof", "receipts"))
                || !"drained".equals(response.get("state"))
                || !(response.get("receipts") instanceof List<?> receipts)
                || receiptOnly && !receipts.isEmpty()) {
            throw protocol("External Workspace drain was not confirmed.");
        }
        validateExternalDrainReference(response.get("proof"));
        for (Object value : receipts) {
            if (!(value instanceof Map<?, ?> receipt)
                    || !receipt.keySet().equals(Set.of("channelId", "receipt"))
                    || !(receipt.get("channelId") instanceof String channelId)
                    || !channelId.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")) {
                throw protocol("External Workspace drain receipt is invalid.");
            }
            validateExternalDrainReference(receipt.get("receipt"));
        }
    }

    private static void validateExternalDrainReference(Object value) {
        if (!(value instanceof Map<?, ?> proof)
                || !proof.keySet().equals(V3_MANIFEST_REF_FIELDS)
                || !(proof.get("resourceId") instanceof String resourceId)
                || !resourceId.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
                || !"external-publication".equals(proof.get("kind"))
                || !Long.valueOf(1).equals(BrokerValues.exactLong(proof.get("schemaVersion")))
                || !(proof.get("digest") instanceof String digest) || !digest.matches("[0-9a-f]{64}")) {
            throw protocol("External Workspace drain was not confirmed.");
        }
        Long length = BrokerValues.exactLong(proof.get("byteLength"));
        if (length == null || length <= 0 || length > 64 * 1024 * 1024) {
            throw protocol("External Workspace drain proof reference is invalid.");
        }
    }

    @Override
    public CompletionStage<Map<String, Object>> installContext(
            RuntimeBindingRecord runtime, RuntimeSessionRecord sessionRecord,
            String operationId, ContextBinding binding) {
        if (runtime == null || sessionRecord == null) {
            throw new IllegalArgumentException("runtime and session are required");
        }
        // The record ties the lease and seed to the placement they serve.
        RuntimeProvisionRequest request = runtime.getRequest();
        RuntimeLease lease = runtime.getLease();
        RuntimeProvisionSeed seed = runtime.getProvisionSeed();
        RuntimeSession session = sessionRecord.getSession();
        String isolationKey = "session".equals(
                session.getScope().getIsolationClass())
                        ? session.getHarnessSessionId() : null;
        // Acquisition installs the context while the Session is still
        // ACQUIRING. A Session being released takes none, and neither does
        // a binding asked to drain, which admits no new Session either.
        if (!sessionRecord.isAcquirable()) {
            throw new IllegalArgumentException(
                    "session must be acquiring or ready");
        }
        if (runtime.getState() != RuntimeBindingRecord.State.READY
                || runtime.isDrainRequested()
                || lease == null || seed == null
                || !runtime.getBindingId().equals(sessionRecord.getBindingId())
                || runtime.getGeneration() != sessionRecord.getRuntimeGeneration()
                || !request.getScope().equals(session.getScope())
                || !Objects.equals(request.getIsolationKey(),
                        isolationKey)) {
            throw new IllegalArgumentException(
                    "session must belong to a READY Runtime binding");
        }
        String sessionId = session.getRuntimeSessionId();
        contextBoot(request, seed);
        Map<String, Object> body = ManagedContextProtocol.installation(request,
                operationId, sessionId, binding);
        Map<String, Object> expected = ManagedContextProtocol.receipt(seed,
                operationId, sessionId, binding);
        return post(lease, ManagedContextProtocol.CONTEXT_PATH,
                encodeToolRequest(body, BODY_LIMIT_BYTES),
                BODY_LIMIT_BYTES, null)
                .thenApply(bytes -> {
                    Map<String, Object> receipt = ManagedContextProtocol.parse(bytes);
                    ManagedContextProtocol.verifyReceipt(receipt, expected);
                    return receipt;
                });
    }

    /** Activates or closes the installed fixed-profile Session gate. */
    public CompletionStage<Void> activateWorkspace(RuntimeBindingRecord runtime,
            RuntimeSessionRecord sessionRecord, ContextBinding binding, boolean active) {
        RuntimeSession session = sessionRecord.getSession();
        RuntimeProvisionSeed seed = runtime.getProvisionSeed();
        RuntimeProvisionRequest request = runtime.getRequest();
        if (seed == null || runtime.getLease() == null
                || !runtime.getBindingId().equals(sessionRecord.getBindingId())
                || runtime.getGeneration() != sessionRecord.getRuntimeGeneration()
                || !request.isManagedContext()
                || !request.getScope().equals(session.getScope())
                || !((HarnessOwnership.sharesRuntimeSessions(request)
                                || session.getHarnessSessionId().equals(request.getIsolationKey()))
                            && WorkspaceExecutionProfile.admitsCapabilityDigest(session.getScope().getCapabilityDigest()))
                || !WorkspaceExecutionProfile.CONTEXT_CONFIG_REF.equals(
                        binding.getContextConfigRef())) {
            throw new IllegalArgumentException("Workspace activation identity is invalid");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 1);
        body.put("operation", active ? "activate" : "release");
        body.put("sessionId", session.getRuntimeSessionId());
        body.put("contextDigest", binding.getContextDigest());
        body.put("contextConfigRef", binding.getContextConfigRef());
        body.put("profile", WorkspaceExecutionProfile.isMeasured(
                        session.getScope().getCapabilityDigest())
                ? WorkspaceExecutionProfile.MEASURED_PROFILE
                : WorkspaceExecutionProfile.PROFILE);
        Map<String, Object> expected = new LinkedHashMap<>(body);
        expected.put("runtimeInstanceId", seed.getProvisionalRuntimeId());
        expected.put("runtimeIncarnation", seed.getGatewayIncarnation());
        expected.put("epoch", seed.getEpoch());
        expected.put("active", active);
        return post(runtime.getLease(), "/internal/managed-runtime/v3/activation",
                encodeToolRequest(body, BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenAccept(bytes -> ManagedContextProtocol.verify(
                        ManagedContextProtocol.parse(bytes), expected));
    }

    /**
     * Runs one tool call to settlement. Two reference shapes select two
     * protocols: the caller reference (the identity four plus
     * {@code toolName} and {@code input}) dispatches over Tool v2 and settles
     * to an {@code executionStatus}/{@code responseParts}/{@code error} map,
     * while a prepared reference of exactly the seven fields in
     * {@code ProviderRuntimeProtocol.REFERENCE_FIELDS} ({@code sessionId},
     * {@code promptId}, {@code callId}, {@code capabilityDigest},
     * {@code policyRevision}, {@code invocationId} and {@code argsDigest})
     * dispatches over the provider control protocol and settles to an
     * {@code executionStatus}/{@code result}/{@code error}/{@code postHook}/
     * {@code failureHook} map. Nothing else may ride along in either mode.
     */
    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException(
                    "lease and session are required");
        }
        if (ProviderRuntimeProtocol.isReference(reference)) {
            ProviderRuntimeProtocol.reference(reference, session.getRuntimeSessionId());
            return provider(lease, session, Map.of("kind", "execute", "reference", reference))
                    .thenApply(value -> providerResult(value, "execute"));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("reference", referenceIdentity(reference));
        body.put("toolName", referenceToolName(reference));
        Object input = referenceInput(reference);
        ManagedExtensionProtocol.requireBoundInput(session, input);
        body.put("input", input);
        return postTool(lease, EXECUTE_PATH, body, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> {
                    if (bytes == null) {
                        return shellEnvironmentUnsupported(false);
                    }
                    Map<String, Object> response = parseToolResponse(bytes,
                            "execute");
                    if (!"settled".equals(response.get("state"))) {
                        throw protocol("Managed Runtime execute did not "
                                + "settle.");
                    }
                    @SuppressWarnings("unchecked")
                    Map<String, Object> result =
                            (Map<String, Object>) response.get("result");
                    return result;
                });
    }

    @Override
    public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        if (lease == null || session == null || ProviderRuntimeProtocol.isReference(reference)) {
            throw new IllegalArgumentException("Original Tool v2 identity is required");
        }
        Map<String, Object> identity = referenceIdentity(reference);
        if (!session.getRuntimeSessionId().equals(identity.get("sessionId"))) {
            throw new IllegalArgumentException("Tool v2 acknowledgement belongs to another Session");
        }
        return post(lease, ACKNOWLEDGE_PATH,
                encodeToolRequest(Map.of("protocolVersion", 2, "reference", identity), BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenAccept(bytes -> {
                    Map<String, Object> response = parseToolResponse(bytes, "acknowledge");
                    if (!Set.of("acknowledged", "unknown").contains(response.get("state"))) {
                        throw protocol("Managed Runtime did not acknowledge the persisted Tool v2 result.");
                    }
                });
    }

    /**
     * Read-only lookup of one call by its original reference. An
     * {@code unknown} state is a valid answer and never evidence that the
     * call did not run.
     */
    public CompletionStage<Map<String, Object>> status(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException(
                    "lease and session are required");
        }
        if (afterSequence < 0) {
            throw new IllegalArgumentException(
                    "afterSequence must be non-negative");
        }
        if (ProviderRuntimeProtocol.isReference(reference)) {
            ProviderRuntimeProtocol.reference(reference, session.getRuntimeSessionId());
            return provider(lease, session, Map.of("kind", "status", "reference", reference,
                    "afterSequence", afterSequence))
                    .thenApply(value -> providerStatus(value, "status"));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("reference", referenceIdentity(reference));
        body.put("afterSequence", afterSequence);
        byte[] encoded = encodeToolRequest(body, BODY_LIMIT_BYTES);
        return post(lease, STATUS_PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> projectClosedStatus(
                        parseToolResponse(bytes, "status"), "status"));
    }

    @Override
    public CompletionStage<String> fence(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return post(lease, FENCE_PATH,
                encodeToolRequest(Map.of("protocolVersion", 2, "reference", referenceIdentity(reference)),
                        BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenApply(bytes -> {
                    Map<String, Object> answer = ManagedContextProtocol.parse(bytes);
                    requireProtocol(answer, "fence");
                    if ("unknown".equals(answer.get("state")) && answer.size() == 2) {
                        return null;
                    }
                    if (!"lost".equals(answer.get("state")) || answer.size() != 3
                            || !(answer.get("evidenceId") instanceof String evidenceId)) {
                        throw protocol("Managed Runtime fence response is invalid.");
                    }
                    return BrokerValues.requireId(evidenceId, "evidenceId");
                });
    }

    /** Asks the Runtime to cancel one call by its original reference. */
    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException(
                    "lease and session are required");
        }
        if (ProviderRuntimeProtocol.isReference(reference)) {
            ProviderRuntimeProtocol.reference(reference, session.getRuntimeSessionId());
            return provider(lease, session, Map.of("kind", "cancel", "reference", reference))
                    .thenApply(value -> providerStatus(value, "cancel"));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 2);
        body.put("reference", referenceIdentity(reference));
        byte[] encoded = encodeToolRequest(body, BODY_LIMIT_BYTES);
        return post(lease, CANCEL_PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> projectClosedStatus(
                        parseToolResponse(bytes, "cancel"), "cancel"));
    }

    public CompletionStage<Map<String, Object>> installPublisherV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration) {
        requireV3Context(lease, session);
        requireClosed(publisher, Set.of("url", "token"), "publisher");
        if (!(publisher.get("url") instanceof String url)
                || !url.matches("http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}/internal/hosted-shell-publisher/v1")
                || URI.create(url).getPort() > 65535
                || !(publisher.get("token") instanceof String token)
                || !token.matches("[A-Za-z0-9_-]{43}")) {
            throw new IllegalArgumentException("Output publisher descriptor is invalid");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 3);
        body.put("toolResult", "managed-tool-result/1");
        body.put("sessionId", session.getRuntimeSessionId());
        body.put("publisher", publisher);
        if (writerGeneration != null) {
            body.put("writerGeneration", writerGeneration);
        }
        Map<String, Object> expected = Map.of("protocolVersion", 3,
                "toolResult", "managed-tool-result/1", "sessionId", session.getRuntimeSessionId(),
                "installed", true);
        return post(lease, "/internal/managed-runtime/v3/publisher",
                encodeToolRequest(body, BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenApply(bytes -> {
                    // Phase 3b: the worker may signal observation ownership;
                    // it is optional, so verify the closed core without it.
                    Map<String, Object> parsed =
                            new LinkedHashMap<>(ManagedContextProtocol.parse(bytes));
                    Object observation = parsed.remove("observation");
                    Object observedRuns = parsed.remove("observedRuns");
                    ManagedContextProtocol.verify(parsed, expected);
                    Map<String, Object> extra = new LinkedHashMap<>();
                    if (observation != null) {
                        extra.put("observation", observation);
                    }
                    if (observedRuns instanceof Map<?, ?> runsMap) {
                        extra.put("observedRuns", runsMap);
                    }
                    return extra.isEmpty() ? Map.<String, Object>of() : Map.copyOf(extra);
                });
    }

    @Override
    public CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return detachPublisherV3(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Void> detachPublisherV3(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        requireV3Context(lease, session);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 3);
        body.put("toolResult", "managed-tool-result/1");
        body.put("sessionId", session.getRuntimeSessionId());
        if (writerGeneration != null) {
            if (writerGeneration < 1) {
                throw new IllegalArgumentException("writerGeneration must be positive");
            }
            body.put("writerGeneration", writerGeneration);
        }
        Map<String, Object> expected = Map.of(
                "protocolVersion", 3,
                "toolResult", "managed-tool-result/1",
                "sessionId", session.getRuntimeSessionId(),
                "detached", true);
        return post(lease, ManagedContextProtocol.PUBLISHER_DETACH_PATH,
                encodeToolRequest(body, BODY_LIMIT_BYTES), BODY_LIMIT_BYTES)
                .thenAccept(bytes -> ManagedContextProtocol.verify(
                        ManagedContextProtocol.parse(bytes), expected));
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return pullObservationsV3(lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservationsV3(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        if (lease == null || executionCallId == null || executionCallId.isEmpty()
                || afterSeq < 0 || ackThrough < 0 || waitMs < 0 || maxEntries < 1) {
            throw new IllegalArgumentException("observation pull arguments are invalid");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 3);
        body.put("toolResult", "managed-tool-result/1");
        body.put("executionCallId", executionCallId);
        body.put("afterSeq", afterSeq);
        body.put("ackThrough", ackThrough);
        body.put("waitMs", waitMs);
        body.put("maxEntries", maxEntries);
        Duration timeout = requestTimeout.plusMillis(Math.max(0, waitMs));
        return post(lease, ManagedContextProtocol.OBSERVATION_PULL_PATH,
                encodeToolRequest(body, BODY_LIMIT_BYTES),
                16 * 1024 * 1024,
                null,
                timeout,
                false)
                .thenApply(bytes -> {
                    Map<String, Object> parsed = JsonCodec.parseObject(bytes, "observation pull response");
                    if (!Integer.valueOf(3).equals(parsed.get("protocolVersion"))
                            || !"managed-tool-result/1".equals(parsed.get("toolResult"))
                            || !executionCallId.equals(parsed.get("executionCallId"))
                            || !(parsed.get("status") instanceof String status)
                            || !Set.of("held", "attached", "missing", "superseded").contains(status)) {
                        throw protocol("Runtime observation pull response is invalid.");
                    }
                    return parsed;
                });
    }

    /** Explicit Tool v3 call; selection belongs to the saved Broker reference. */
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> capture) {
        requireV3Context(lease, session);
        requireClosed(capture, V3_CAPTURE_REQUEST_FIELDS, "capture");
        if (!"complete_required".equals(capture.get("capturePolicy"))) {
            throw new IllegalArgumentException("capture policy is invalid");
        }
        for (String key : List.of("tenantId", "sessionId", "turnId",
                "executionCallId", "bindingGeneration")) {
            if (!(capture.get(key) instanceof String text) || text.isEmpty()) {
                throw new IllegalArgumentException("capture " + key + " is invalid");
            }
        }
        Map<String, Object> body = v3Body(reference);
        body.put("toolName", referenceToolName(reference));
        Object input = referenceInput(reference);
        ManagedExtensionProtocol.requireBoundInput(session, input);
        body.put("input", input);
        body.put("capture", capture);
        return postTool(lease, V3_EXECUTE_PATH, body, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> bytes == null
                        ? Map.of("state", "settled", "result", shellEnvironmentUnsupported(true))
                        : parseV3Response(bytes, "execute"));
    }

    @Override
    public CompletionStage<Void> installPublication(RuntimeLease lease,
            RuntimeSession session, RuntimePublicationGrant grant) {
        requireV3Context(lease, session);
        if (grant.serviceBaseUrl() == null || grant.serviceBaseUrl().isBlank()) {
            throw new IllegalArgumentException("Publication serviceBaseUrl is required");
        }
        Map<String, Object> body = Map.of("protocolVersion", 3,
                "publication", "managed-tool-publication/1",
                "publicationId", grant.publicationId(),
                "publicationToken", grant.token(),
                "serviceBaseUrl", grant.serviceBaseUrl(),
                "binding", grant.binding());
        return post(lease, PUBLICATION_INSTALL_PATH,
                encodeToolRequest(body, 64 * 1024), BODY_LIMIT_BYTES)
                .thenApply(bytes -> {
                    Map<String, Object> response = JsonCodec.parseObject(bytes,
                            "publication installation response");
                    if (!Integer.valueOf(3).equals(response.get("protocolVersion"))
                            || !"managed-tool-publication/1".equals(response.get("publication"))
                            || !Boolean.TRUE.equals(response.get("installed"))) {
                        throw protocol("Publication installation was not confirmed.");
                    }
                    return null;
                });
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        requireV3Context(lease, session);
        requireClosed(capture, V3_CAPTURE_REQUEST_FIELDS, "capture");
        Map<String, Object> body = v3Body(reference);
        body.put("toolName", payload.get("toolName"));
        ManagedExtensionProtocol.requireBoundInput(session, payload.get("input"));
        body.put("input", payload.get("input"));
        body.put("capture", capture);
        return postTool(lease, V3_EXECUTE_PATH, body, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> bytes == null
                        ? Map.of("state", "settled", "result", shellEnvironmentUnsupported(true))
                        : parseV3Response(bytes, "execute"));
    }

    /** Read-only Tool v3 lookup by the original invocation reference. */
    public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        requireV3Context(lease, session);
        if (afterSequence < 0) {
            throw new IllegalArgumentException("afterSequence must be non-negative");
        }
        Map<String, Object> body = v3Body(reference);
        body.put("afterSequence", afterSequence);
        return post(lease, V3_STATUS_PATH,
                encodeToolRequest(body, BODY_LIMIT_BYTES),
                TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> parseV3Response(bytes, "status"));
    }

    /** Requests cancellation without assuming the physical call was undone. */
    public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        requireV3Context(lease, session);
        return post(lease, V3_CANCEL_PATH,
                encodeToolRequest(v3Body(reference), BODY_LIMIT_BYTES),
                TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> parseV3Response(bytes, "cancel"));
    }

    /** Replays the exact Session receipt; a changed ACK is a conflict. */
    public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        requireV3Context(lease, session);
        requireClosed(receipt, V3_RECEIPT_FIELDS, "receipt");
        if (!(receipt.get("executionCallId") instanceof String callId)
                || callId.isEmpty()) {
            throw new IllegalArgumentException("receipt executionCallId is invalid");
        }
        Object delivery = receipt.get("deliveryStatus");
        Object revision = receipt.get("historyRevision");
        boolean noCaptureReceipt = receipt.get("manifest") == null && revision == null;
        if (!(delivery instanceof String status)
                || !("committed".equals(status) || "blocked".equals(status))
                || ("committed".equals(status)
                    ? !noCaptureReceipt && (!(revision instanceof Number number)
                            || new BigDecimal(number.toString()).compareTo(BigDecimal.ONE) < 0
                            || new BigDecimal(number.toString()).stripTrailingZeros().scale() > 0)
                    : revision != null)) {
            throw new IllegalArgumentException("receipt decision is invalid");
        }
        Map<String, Object> body = v3Body(reference);
        body.put("receipt", receipt);
        return post(lease, V3_ACKNOWLEDGE_PATH,
                encodeToolRequest(body, BODY_LIMIT_BYTES),
                TOOL_RESULT_LIMIT_BYTES)
                .thenApply(bytes -> parseV3Response(bytes, "acknowledge"));
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        RuntimeToolMeasurements.requireProfile(session);
        Map<String, Object> merged = new LinkedHashMap<>(reference);
        if (payload != null) {
            merged.putAll(payload);
        }
        Map<String, Object> body = v4Body(reference);
        body.put("toolName", referenceToolName(merged));
        Object input = referenceInput(merged);
        ManagedExtensionProtocol.requireBoundInput(session, input);
        body.put("input", input);
        if (capture != null) {
            body.put("capture", capture);
        }
        return postTool(
                        lease,
                        "/internal/managed-runtime/v4/execute",
                        body,
                        TOOL_RESULT_LIMIT_BYTES + 4096)
                .thenApply(
                        bytes -> bytes == null
                                ? Map.of("state", "settled", "result", RuntimeToolMeasurements.unmeasured(
                                        RuntimeToolMeasurements.executionProtocol(reference),
                                        shellEnvironmentUnsupported(capture != null)))
                                : parseV4Response(
                                        bytes,
                                        "execute",
                                        RuntimeToolMeasurements
                                                .executionProtocol(reference)));
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        RuntimeToolMeasurements.requireProfile(session);
        if (afterSequence < 0) {
            throw new IllegalArgumentException("Invalid sequence.");
        }
        Map<String, Object> body = v4Body(reference);
        body.put("afterSequence", afterSequence);
        return post(
                        lease,
                        "/internal/managed-runtime/v4/status",
                        encodeToolRequest(body, BODY_LIMIT_BYTES),
                        TOOL_RESULT_LIMIT_BYTES + 4096)
                .thenApply(
                        bytes ->
                                parseV4Response(
                                        bytes,
                                        "status",
                                        RuntimeToolMeasurements
                                                .executionProtocol(reference)));
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        RuntimeToolMeasurements.requireProfile(session);
        return post(
                        lease,
                        "/internal/managed-runtime/v4/cancel",
                        encodeToolRequest(v4Body(reference), BODY_LIMIT_BYTES),
                        TOOL_RESULT_LIMIT_BYTES + 4096)
                .thenApply(
                        bytes ->
                                parseV4Response(
                                        bytes,
                                        "cancel",
                                        RuntimeToolMeasurements
                                                .executionProtocol(reference)));
    }

    @Override
    public CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        RuntimeToolMeasurements.requireProfile(session);
        Map<String, Object> body = v4Body(reference);
        body.put(
                "resultDigest",
                RuntimeToolMeasurements.metadata(result)
                        .resultDigest());
        if (RuntimeToolMeasurements.executionProtocol(reference)
                == 3) {
            body.put("receipt", receipt);
        }
        return post(
                        lease,
                        "/internal/managed-runtime/v4/acknowledge",
                        encodeToolRequest(body, BODY_LIMIT_BYTES),
                        TOOL_RESULT_LIMIT_BYTES + 4096)
                .thenAccept(
                        bytes -> {
                            Map<String, Object> answer =
                                    parseV4Response(
                                            bytes,
                                            "acknowledge",
                                            RuntimeToolMeasurements.executionProtocol(
                                                    reference));
                            if (!Set.of("acknowledged", "settled", "unknown")
                                    .contains(answer.get("state"))) {
                                throw protocol(
                                        "Runtime did not acknowledge its original measured"
                                            + " result.");
                            }
                        });
    }

    private static Map<String, Object> v4Body(Map<String, Object> reference) {
        if (!RuntimeToolMeasurements.selected(reference)) {
            throw new IllegalArgumentException(
                    "Measured protocol must be reserved before dispatch.");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 4);
        body.put(
                "executionProtocol",
                RuntimeToolMeasurements.executionProtocol(
                        reference));
        Map<String, Object> legacy = new LinkedHashMap<>(reference);
        // Tool v3 local-capture reservations bind the outer {toolName, input}
        // digest in argsDigest and the input-only digest in inputDigest, while
        // the worker verifies reference.argsDigest against input alone.
        if (Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                && reference.containsKey("inputDigest")) {
            legacy.put("argsDigest", referenceString(reference, "inputDigest"));
        }
        legacy.remove("resultProtocol");
        legacy.remove("runtimeProtocol");
        legacy.remove("inputDigest");
        legacy.remove("executionCallId");
        body.put("reference", referenceIdentity(legacy));
        return body;
    }

    private static Map<String, Object> parseV4Response(
            byte[] bytes, String operation, int executionProtocol) {
        Map<String, Object> fields = ManagedContextProtocol.parse(bytes);
        if (!Set.of(
                                "protocolVersion",
                                "executionProtocol",
                                "state",
                                "lastSequence",
                                "result",
                                "measurements",
                                "resultDigest")
                        .containsAll(fields.keySet())
                || !Integer.valueOf(4).equals(fields.get("protocolVersion"))
                || !Integer.valueOf(executionProtocol).equals(fields.get("executionProtocol"))
                || !(fields.get("state") instanceof String state)
                || !TOOL_STATES.contains(state)) {
            throw protocol("Invalid measured Runtime response.");
        }
        Map<String, Object> legacy = new LinkedHashMap<>(fields);
        if ("acknowledged".equals(state)) {
            if (fields.containsKey("result")
                    || fields.containsKey("measurements")
                    || fields.containsKey("resultDigest")) {
                throw protocol("Acknowledged result still contains payload.");
            }
            return Map.of("state", state);
        }
        legacy.keySet().removeAll(Set.of("executionProtocol", "measurements", "resultDigest"));
        legacy.put("protocolVersion", executionProtocol);
        if (!"status".equals(operation)) {
            legacy.remove("lastSequence");
        }
        if (executionProtocol == 3) {
            legacy.put("toolResult", "managed-tool-result/1");
            parseV3Response(JsonCodec.encode(legacy), operation);
        } else {
            parseToolResponse(JsonCodec.encode(legacy), operation);
        }
        if (!"settled".equals(state)) {
            if (fields.containsKey("measurements") || fields.containsKey("resultDigest")) {
                throw protocol("Unsettled response contains a measurement.");
            }
            return fields.containsKey("lastSequence")
                    ? Map.of("state", state, "lastSequence", fields.get("lastSequence"))
                    : Map.of("state", state);
        }
        if (!(fields.get("result") instanceof Map<?, ?> raw)
                || !fields.containsKey("measurements")) {
            throw protocol("Settled measured result is incomplete.");
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) raw;
        return Map.of(
                "state",
                state,
                "result",
                RuntimeToolMeasurements.attach(
                        executionProtocol,
                        result,
                        fields.get("measurements"),
                        fields.get("resultDigest")));
    }

    private static void requireV3Context(RuntimeLease lease,
            RuntimeSession session) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException("lease and session are required");
        }
    }

    private static Map<String, Object> v3Body(Map<String, Object> reference) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 3);
        body.put("toolResult", "managed-tool-result/1");
        body.put("reference", referenceIdentity(reference));
        return body;
    }

    private static void requireClosed(Map<String, Object> value,
            Set<String> fields, String name) {
        if (value == null || !value.keySet().equals(fields)) {
            throw new IllegalArgumentException(name + " fields are invalid");
        }
    }

    private static Map<String, Object> parseV3Response(byte[] bytes,
            String operation) {
        Map<String, Object> fields;
        try {
            fields = BrokerValues.immutableMap(JSON.parseObject(
                    new String(bytes, StandardCharsets.UTF_8),
                    JSONReader.Feature.DisableReferenceDetect,
                    JSONReader.Feature.UseBigDecimalForDoubles,
                    JSONReader.Feature.UseBigDecimalForFloats));
        } catch (RuntimeException exception) {
            throw protocol("Managed Runtime " + operation + " response is invalid.");
        }
        Object rawState = fields.get("state");
        if (!V3_RESPONSE_FIELDS.containsAll(fields.keySet())
                || !Integer.valueOf(3).equals(fields.get("protocolVersion"))
                || !"managed-tool-result/1".equals(fields.get("toolResult"))
                || !(rawState instanceof String state)
                || !TOOL_STATES.contains(state)) {
            throw protocol("Managed Runtime " + operation + " response is invalid.");
        }
        if ("acknowledge".equals(operation)
                && !("settled".equals(state) || "unknown".equals(state))) {
            throw protocol("Managed Runtime " + operation + " response is invalid.");
        }
        Object result = fields.get("result");
        if ("settled".equals(state)) {
            if (!(result instanceof Map<?, ?> envelope)
                    || !V3_RESULT_FIELDS.containsAll(envelope.keySet())
                    || !envelope.containsKey("capture")
                    || !(envelope.get("executionStatus") instanceof String outcome)
                    || !EXECUTION_STATUSES.contains(outcome)
                    || !(envelope.get("responseParts") instanceof List)) {
                throw protocol("Managed Runtime " + operation + " result is invalid.");
            }
            if (envelope.containsKey("error")) {
                Object error = envelope.get("error");
                if (!(error instanceof Map<?, ?> details)
                        || !ERROR_FIELDS.containsAll(details.keySet())
                        || !(details.get("message") instanceof String message)
                        || message.isEmpty()
                        || details.containsKey("type")
                            && (!(details.get("type") instanceof String type)
                                || type.isEmpty())) {
                    throw protocol("Managed Runtime " + operation
                            + " result is invalid.");
                }
            }
            if (envelope.containsKey("createdPrs")) {
                requireCreatedPrs(envelope.get("createdPrs"), operation);
            }
            Object capture = envelope.get("capture");
            if (!"not_started".equals(envelope.get("executionStatus"))) {
                if (!(capture instanceof Map<?, ?> data)
                        || !data.keySet().equals(V3_CAPTURE_FIELDS)
                        || !(data.get("captureStatus") instanceof String captureStatus)
                        || !Set.of("complete", "partial", "unavailable",
                                "detached").contains(captureStatus)
                        || !(data.get("previewTruncated") instanceof Boolean)
                        || !(data.get("deliveryStatus") instanceof String deliveryStatus)
                        || !Set.of("pending", "committed", "blocked")
                                .contains(deliveryStatus)
                        || ("complete".equals(captureStatus)
                                || "detached".equals(captureStatus))
                            != (data.get("captureReason") == null)
                        || data.get("captureReason") != null
                            && (!(data.get("captureReason") instanceof String reason)
                                || !Set.of("quota_exhausted", "size_limit",
                                        "producer_lost", "storage_failed",
                                        "cancelled").contains(reason))
                        || data.get("manifest") == null
                            && !"unavailable".equals(captureStatus)
                            && !"detached".equals(captureStatus)
                        || data.get("manifest") != null
                            && ("detached".equals(captureStatus)
                                || !validV3ManifestRef(data.get("manifest")))) {
                    throw protocol("Managed Runtime " + operation
                            + " capture is invalid.");
                }
            } else if (capture != null) {
                throw protocol("Managed Runtime " + operation
                        + " capture is invalid.");
            }
        } else if (fields.containsKey("result")) {
            throw protocol("Managed Runtime " + operation + " response is invalid.");
        }
        if (fields.containsKey("lastSequence")) {
            BigDecimal sequence = BrokerValues.exactInteger(
                    fields.get("lastSequence"));
            if (!"status".equals(operation) || sequence == null
                    || sequence.signum() < 0) {
                throw protocol("Managed Runtime " + operation
                        + " sequence is invalid.");
            }
        }
        return fields;
    }

    private static boolean validV3ManifestRef(Object value) {
        if (!(value instanceof Map<?, ?> ref)) {
            return false;
        }
        Long byteLength = BrokerValues.exactLong(ref.get("byteLength"));
        if (!ref.keySet().equals(V3_MANIFEST_REF_FIELDS)
                || !(ref.get("resourceId") instanceof String resourceId)
                || resourceId.isEmpty()
                || !"managed-tool-result-manifest".equals(ref.get("kind"))
                || !Integer.valueOf(1).equals(ref.get("schemaVersion"))
                || byteLength == null || byteLength <= 0
                || byteLength > 64 * 1024
                || !(ref.get("digest") instanceof String digest)
                || !digest.matches("[0-9a-f]{64}")) {
            return false;
        }
        return true;
    }

    @Override
    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        var scope = runtime.getRequest().getScope();
        byte[] request = encodeToolRequest(Map.of("protocolVersion", 1,
                "tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId()), TOOL_REQUEST_LIMIT_BYTES);
        return post(runtime.getLease(), ManagedMcpProtocol.DEFINITIONS_PATH, request, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(ManagedMcpProtocol::definitions);
    }

    @Override
    public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        byte[] request = encodeToolRequest(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId()), TOOL_REQUEST_LIMIT_BYTES);
        return post(lease, ManagedMcpProtocol.RECLAIM_PATH, request, TOOL_RESULT_LIMIT_BYTES)
                .thenApply(ignored -> null);
    }

    @Override
    public CompletionStage<Map<String, Object>> installExtensionPackage(RuntimeBindingRecord runtime,
            String digest, Path archive) {
        var request = extensionPackageRequest(runtime, digest, "");
        HttpRequest.BodyPublisher body;
        try {
            long length = Files.size(archive);
            if (length < 1 || length > 100L * 1024 * 1024
                    || !Files.isRegularFile(archive, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("Extension archive exceeds its limit");
            }
            body = HttpRequest.BodyPublishers.ofFile(archive);
        } catch (IOException error) {
            return CompletableFuture.failedFuture(unavailable(error));
        }
        return sendExtensionPackage(request.header("Content-Type", "application/gzip").PUT(body),
                runtime.getLease(), digest);
    }

    @Override
    public CompletionStage<Set<String>> probeExtensionPackages(
            RuntimeBindingRecord runtime, Collection<String> digests, boolean prematerialize) {
        if (runtime == null || runtime.getLease() == null) {
            throw new IllegalArgumentException("An original Runtime is required");
        }
        if (digests == null || digests.isEmpty()) {
            return CompletableFuture.completedFuture(Set.of());
        }
        Set<String> unique = new LinkedHashSet<>();
        for (String digest : digests) {
            if (digest == null || !EXTENSION_DIGEST_PATTERN.matcher(digest).matches()) {
                throw new IllegalArgumentException("Valid extension archive digests are required");
            }
            unique.add(digest);
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("protocolVersion", 1);
        payload.put("digests", new ArrayList<>(unique));
        if (prematerialize) {
            payload.put("prematerialize", true);
        }
        byte[] body = encodeToolRequest(payload, 64 * 1024);
        Duration timeout = prematerialize ? Duration.ofMinutes(2) : requestTimeout;
        var builder = extensionPackageRequest(runtime.getLease(), "probe")
                .timeout(timeout)
                .header("Content-Type", "application/json");
        tracer.inject(builder::header);
        var request = builder.POST(HttpRequest.BodyPublishers.ofByteArray(body)).build();
        CompletableFuture<HttpResponse<BoundedBody>> exchange = Objects.requireNonNull(
                adapter.sendAsync(request, 64 * 1024, WorkerHttpAdapter.PhaseObserver.NOOP),
                "HTTP adapter returned no exchange future");
        var result = exchange.orTimeout(timeout.toMillis(), TimeUnit.MILLISECONDS)
                .handle((response, error) -> {
                    if (error != null) {
                        Throwable cause = unwrap(error);
                        if (cause instanceof RuntimeBrokerException failure) {
                            throw failure;
                        }
                        throw unavailable(cause);
                    }
                    int status = response.statusCode();
                    if (status == 404 || status == 405) {
                        return Set.<String>of();
                    }
                    if (status != 200) {
                        throw failure(status);
                    }
                    if (response.body().overflow()) {
                        throw protocol("Extension package probe response exceeded its limit.");
                    }
                    Map<String, Object> parsed = ManagedContextProtocol.parse(response.body().bytes());
                    if (!Integer.valueOf(1).equals(parsed.get("protocolVersion"))
                            || !(parsed.get("present") instanceof List<?> presentList)) {
                        throw protocol("Invalid extension package probe response.");
                    }
                    Set<String> present = new LinkedHashSet<>();
                    for (Object item : presentList) {
                        if (item instanceof String digest && unique.contains(digest)) {
                            present.add(digest);
                        }
                    }
                    return Collections.unmodifiableSet(present);
                });
        result.whenComplete((value, error) -> {
            if (error != null || result.isCancelled()) {
                exchange.cancel(true);
            }
        });
        return result;
    }

    private String attestationCacheKey(RuntimeLease lease, RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, byte[] encoded) {
        return endpoint(lease) + "|" + lease.getLeaseId() + "|" + lease.getEpoch() + "|"
                + seed.getProvisionalRuntimeId() + "|" + seed.getGatewayIncarnation() + "|"
                + seed.getProvisionRequestId() + "|" + request.getStorageId() + "|"
                + Base64.getEncoder().encodeToString(DigestUtils.sha256(encoded));
    }

    private HttpRequest.Builder extensionPackageRequest(RuntimeBindingRecord runtime, String digest, String suffix) {
        if (runtime == null || runtime.getLease() == null || digest == null
                || !EXTENSION_DIGEST_PATTERN.matcher(digest).matches()) {
            throw new IllegalArgumentException("An original Runtime and extension archive digest are required");
        }
        return extensionPackageRequest(runtime.getLease(), digest + suffix);
    }

    private HttpRequest.Builder extensionPackageRequest(RuntimeLease lease, String path) {
        HttpRequest.Builder builder = HttpRequest.newBuilder(
                endpoint(lease).resolve(ManagedExtensionProtocol.PATH + "/packages/" + path))
                .timeout(Duration.ofMinutes(5))
                .header("Authorization", "Bearer " + lease.getToken())
                .header("Cache-Control", "no-store")
                .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                .header("X-Qwen-Managed-Lease-Epoch", Long.toString(lease.getEpoch()));
        return builder;
    }

    private CompletionStage<Map<String, Object>> sendExtensionPackage(HttpRequest.Builder requestBuilder,
            RuntimeLease lease, String digest) {
        Executor inCaller = tracer.inCurrentContext();
        ManagedTracer.SpanHandle span = tracer.spanBuilder("managed_agent.runtime.worker_call")
                .kind(ManagedTracer.SpanKind.CLIENT)
                .attribute("http.request.method", "PUT")
                .attribute("http.route", ManagedExtensionProtocol.PATH + "/packages/{digest}")
                .attribute("managed_agent.runtime.lease_id", lease.getLeaseId())
                .startDetached();
        CompletableFuture<HttpResponse<BoundedBody>> exchange;
        try (var ignored = span.makeCurrent()) {
            tracer.inject(requestBuilder::header);
            HttpRequest request = requestBuilder.build();
            exchange = Objects.requireNonNull(
                    adapter.sendAsync(request, BODY_LIMIT_BYTES, WorkerHttpAdapter.PhaseObserver.NOOP),
                    "HTTP adapter returned no exchange future");
        } catch (RuntimeException | Error error) {
            span.recordSafeError(error);
            span.end();
            throw error;
        }
        AtomicBoolean spanEnded = new AtomicBoolean();
        var result = exchange.orTimeout(5, TimeUnit.MINUTES).handleAsync((response, error) -> {
            try {
                if (error != null) {
                    Throwable cause = unwrap(error);
                    if (cause instanceof RuntimeBrokerException failure) {
                        throw failure;
                    }
                    throw unavailable(cause);
                }
                span.setAttribute("http.response.status_code", (long) response.statusCode());
                if (response.statusCode() == 413) {
                    throw error(413, "managed_extension_upload_too_large",
                            "Managed Runtime refused the extension package archive as too large.", false);
                }
                if (response.statusCode() >= 500) {
                    throw error(response.statusCode(), "managed_runtime_unavailable",
                            "Managed Runtime extension package upload is unavailable.", true);
                }
                if (response.statusCode() != 200 || response.body().overflow()
                        || !"no-store".equals(response.headers().firstValue("Cache-Control").orElse(""))
                        || !jsonContentType(response.headers().firstValue("Content-Type").orElse(""))
                        || response.headers().firstValue("Content-Encoding").isPresent()) {
                    throw protocol("Extension package installation was not confirmed.");
                }
                Map<String, Object> receipt = JsonCodec.parseObject(
                        response.body().bytes(), "extension package receipt");
                if (!receipt.keySet().equals(Set.of("protocolVersion", "packageDigest"))
                        || !Integer.valueOf(1).equals(receipt.get("protocolVersion"))
                        || !digest.equals(receipt.get("packageDigest"))) {
                    throw protocol("Extension package installation digest conflicts.");
                }
                return receipt;
            } catch (RuntimeException failure) {
                if (spanEnded.compareAndSet(false, true)) {
                    span.recordSafeError(failure);
                    span.end();
                }
                throw failure;
            } finally {
                if (spanEnded.compareAndSet(false, true)) {
                    span.end();
                }
            }
        }, inCaller);
        result.whenComplete((value, error) -> {
            if (error != null || result.isCancelled()) {
                if (spanEnded.compareAndSet(false, true)) {
                    if (error != null) {
                        span.recordSafeError(error);
                    }
                    span.end();
                }
                exchange.cancel(true);
            }
        });
        return result;
    }

    /** Session acquisition is Broker-local until the provider is used. */
    @Override
    public CompletionStage<Void> acquire(RuntimeLease lease,
            RuntimeSession session) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException("lease and session are required");
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public CompletionStage<Object> control(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> operation) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException("lease and session are required");
        }
        Map<String, Object> immutable = BrokerValues.immutableMap(operation);
        if (ManagedExtensionProtocol.isOperation(immutable)) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(400,
                    "runtime_control_operation_invalid", "Extensions require the metadata control route.", false));
        }
        if (ManagedExtensionCommandProtocol.isOperation(immutable)) {
            ManagedExtensionCommandProtocol.validateSession(session, immutable);
            return post(lease, ManagedExtensionCommandProtocol.PATH,
                    encodeToolRequest(Map.of("protocolVersion", 1, "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable),
                            TOOL_REQUEST_LIMIT_BYTES), TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedExtensionCommandProtocol.response(bytes, session, immutable));
        }
        if (ManagedMcpProtocol.isOperation(immutable)) {
            ManagedMcpProtocol.validateSession(session, immutable);
            Map<String, Object> body = Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable);
            byte[] encoded;
            try {
                encoded = encodeToolRequest(body, TOOL_REQUEST_LIMIT_BYTES);
            } catch (IllegalArgumentException tooLarge) {
                throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                        "Runtime MCP operation exceeds its size limit.", false);
            }
            return post(lease, ManagedMcpProtocol.PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedMcpProtocol.response(bytes, session, immutable));
        }
        if (ManagedHookProtocol.isOperation(immutable)) {
            ManagedHookProtocol.validateSession(session, immutable);
            Map<String, Object> body = Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable);
            byte[] encoded;
            try {
                encoded = encodeToolRequest(body, 8 * 1024 * 1024);
            } catch (IllegalArgumentException tooLarge) {
                throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                        "Runtime Hook operation exceeds its size limit.", false);
            }
            return post(lease, ManagedHookProtocol.PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedHookProtocol.response(bytes, session, immutable));
        }
        if (ManagedShellProtocol.isOperation(immutable)) {
            ManagedShellProtocol.validateSession(session, immutable);
            Map<String, Object> body = Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable);
            byte[] encoded;
            try {
                encoded = encodeToolRequest(body, 16 * 1024);
            } catch (IllegalArgumentException tooLarge) {
                throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                        "Runtime Shell operation exceeds its size limit.", false);
            }
            return post(lease, ManagedShellProtocol.PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedShellProtocol.response(bytes, session, immutable));
        }
        if (ManagedMonitorProtocol.isOperation(immutable)) {
            ManagedMonitorProtocol.validateSession(session, immutable);
            Map<String, Object> body = Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable);
            byte[] encoded;
            try {
                encoded = encodeToolRequest(body, 16 * 1024);
            } catch (IllegalArgumentException tooLarge) {
                throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                        "Runtime Monitor operation exceeds its size limit.", false);
            }
            return post(lease, ManagedMonitorProtocol.PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedMonitorProtocol.response(bytes, session, immutable));
        }
        if (ManagedTerminalProtocol.isOperation(immutable)) {
            ManagedTerminalProtocol.validateSession(session, immutable);
            Map<String, Object> body = Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", immutable);
            byte[] encoded;
            try {
                encoded = encodeToolRequest(body, 16 * 1024);
            } catch (IllegalArgumentException tooLarge) {
                throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                        "Runtime Terminal operation exceeds its size limit.", false);
            }
            return post(lease, ManagedTerminalProtocol.PATH, encoded, TOOL_RESULT_LIMIT_BYTES)
                    .thenApply(bytes -> ManagedTerminalProtocol.response(bytes, session, immutable));
        }
        ProviderRuntimeProtocol.control(immutable, session.getHarnessSessionId(), session.getRuntimeSessionId());
        // History and deliverable file reads need no provider Session acquired first.
        if (Set.of("history", "raw-file-history", "deliverable-file-chunk").contains(immutable.get("kind"))) {
            return provider(lease, session, immutable);
        }
        return provider(lease, session, Map.of("kind", "acquire"))
                .thenCompose(value -> {
                    if (!Boolean.TRUE.equals(value)) {
                        throw protocol("Managed Runtime acquire response is invalid.");
                    }
                    return provider(lease, session, immutable);
                });
    }

    @Override
    public CompletionStage<Boolean> release(RuntimeLease lease,
            RuntimeSession session) {
        return provider(lease, session, Map.of("kind", "release"))
                .thenApply(value -> {
                    if (!Boolean.TRUE.equals(value)) {
                        throw protocol("Managed Runtime did not confirm Session release.");
                    }
                    return true;
                });
    }

    private CompletionStage<Object> provider(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> operation) {
        if (lease == null || session == null) {
            throw new IllegalArgumentException("lease and session are required");
        }
        Map<String, Object> identity = Map.of("harnessSessionId", session.getHarnessSessionId(),
                "runtimeSessionId", session.getRuntimeSessionId(), "turnKind", session.getTurnKind());
        Map<String, Object> body = Map.of("protocolVersion", 1,
                "providerProtocol", ProviderRuntimeProtocol.NAME, "session", identity,
                "operation", operation);
        String kind = (String) operation.get("kind");
        int limit = ProviderRuntimeProtocol.limit(kind);
        byte[] encoded;
        try {
            encoded = encodeToolRequest(body, limit);
        } catch (IllegalArgumentException tooLarge) {
            // An oversized operation can never succeed; answer the definitive
            // 413 shape instead of letting a runtime exception degrade to a
            // retryable 503 downstream.
            throw new RuntimeBrokerException(413, "runtime_control_operation_too_large",
                    "Runtime provider operation exceeds its size limit.", false);
        }
        return post(lease, ProviderRuntimeProtocol.PATH, encoded, limit)
                .thenApply(bytes -> {
                    Map<String, Object> response;
                    try {
                        response = BrokerValues.immutableMap(JSON.parseObject(
                                new String(bytes, StandardCharsets.UTF_8),
                                JSONReader.Feature.DisableReferenceDetect,
                                JSONReader.Feature.UseBigDecimalForDoubles,
                                JSONReader.Feature.UseBigDecimalForFloats));
                    } catch (RuntimeException exception) {
                        throw protocol("Managed Runtime provider response is invalid.");
                    }
                    if (!response.keySet().equals(Set.of("protocolVersion", "providerProtocol",
                            "session", "result"))
                            || !Integer.valueOf(1).equals(response.get("protocolVersion"))
                            || !ProviderRuntimeProtocol.NAME.equals(response.get("providerProtocol"))
                            || !identity.equals(response.get("session"))) {
                        throw protocol("Managed Runtime provider response identity is invalid.");
                    }
                    Object result = response.get("result");
                    if (("begin-turn".equals(kind) || "confirm".equals(kind)) && result != null) {
                        throw protocol("Managed Runtime provider void response is invalid.");
                    }
                    if (!Set.of("acquire", "release", "begin-turn", "confirm").contains(kind)
                            && !(result instanceof Map)) {
                        throw protocol("Managed Runtime provider result is invalid.");
                    }
                    return result;
                });
    }

    private static Map<String, Object> providerResult(Object value, String operation) {
        if (!(value instanceof Map<?, ?> result)
                || !Set.of("executionStatus", "result", "error", "postHook", "failureHook")
                        .containsAll(result.keySet())
                || !(result.get("executionStatus") instanceof String status)
                || !EXECUTION_STATUSES.contains(status)
                || "success".equals(status) && !(result.get("result") instanceof Map)) {
            throw protocol("Managed Runtime provider " + operation + " result is invalid.");
        }
        return ProviderRuntimeProtocol.object(value);
    }

    private static Map<String, Object> providerStatus(Object value, String operation) {
        if (!(value instanceof Map<?, ?> status)
                || !Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq",
                        "progressGap", "progress", "result").containsAll(status.keySet())) {
            throw protocol("Managed Runtime provider " + operation + " status is invalid.");
        }
        Map<String, Object> result = ProviderRuntimeProtocol.object(value);
        if ("unknown".equals(result.get("state"))) {
            if (!result.keySet().equals(Set.of("state"))) {
                throw protocol("Managed Runtime provider unknown status is invalid.");
            }
        } else if (!(result.get("cancelRequested") instanceof Boolean)
                || !(result.get("progressGap") instanceof Boolean)
                || !(result.get("progress") instanceof List)
                || !providerSequence(result.get("lastSeq"))
                || !providerSequence(result.get("firstAvailableSeq"))) {
            throw protocol("Managed Runtime provider status cursor is invalid.");
        }
        if ("settled".equals(result.get("state"))) {
            providerResult(result.get("result"), operation);
        }
        return projectClosedStatus(result, operation);
    }

    private static boolean providerSequence(Object value) {
        Long sequence = BrokerValues.exactLong(value);
        return sequence != null && sequence >= 0 && sequence <= 9007199254740991L;
    }

    /**
     * The Broker accepts only {@code state}, plus {@code result} when the
     * state is {@code settled}. Wire fields such as {@code protocolVersion}
     * and {@code lastSequence} stay on the HTTP response and are validated
     * before this projection.
     */
    private static Map<String, Object> projectClosedStatus(
            Map<String, Object> response, String operation) {
        Object state = response.get("state");
        if (!(state instanceof String text) || !TOOL_STATES.contains(text)) {
            throw protocol("Managed Runtime " + operation
                    + " returned an invalid state.");
        }
        boolean settled = "settled".equals(text);
        if (settled != response.containsKey("result")) {
            throw protocol("Managed Runtime " + operation
                    + " result does not match its state.");
        }
        Map<String, Object> projected = new LinkedHashMap<>();
        projected.put("state", text);
        if (settled) {
            projected.put("result", response.get("result"));
        }
        return Map.copyOf(projected);
    }

    private static Map<String, Object> referenceIdentity(
            Map<String, Object> reference) {
        if (reference == null) {
            throw new IllegalArgumentException("reference is required");
        }
        for (Object key : reference.keySet()) {
            if (!CALLER_REFERENCE_FIELDS.contains(key) && !"dispatchMode".equals(key)) {
                throw new IllegalArgumentException(
                        "reference " + key + " is not allowed");
            }
        }
        Map<String, Object> identity = new LinkedHashMap<>();
        for (String field : List.of("sessionId", "promptId", "callId",
                "argsDigest")) {
            identity.put(field, BrokerValues.requireWellFormed(
                    referenceString(reference, field), "reference " + field));
        }
        return Map.copyOf(identity);
    }

    private static String referenceString(Map<String, Object> reference,
            String field) {
        Object value = reference.get(field);
        if (!(value instanceof String text) || text.isEmpty()) {
            throw new IllegalArgumentException(
                    "reference " + field + " is required");
        }
        return text;
    }

    // The writer would send an unpaired surrogate as '?', and the Worker
    // would run that tool name or input instead of the caller's.
    private static String referenceToolName(Map<String, Object> reference) {
        return BrokerValues.requireWellFormed(
                referenceString(reference, "toolName"), "reference toolName");
    }

    private static Object referenceInput(Map<String, Object> reference) {
        Object input = reference.get("input");
        if (!(input instanceof Map)) {
            throw new IllegalArgumentException("reference input is required");
        }
        if (!BrokerValues.isWellFormedJson(input)) {
            throw new IllegalArgumentException(
                    "reference input must be JSON with well-formed text");
        }
        return input;
    }

    private static byte[] encodeToolRequest(Map<String, Object> body,
            int limit) {
        byte[] encoded = JSON.toJSONBytes(body, JSONWriter.Feature.WriteNulls);
        if (encoded.length > limit) {
            throw new IllegalArgumentException(
                    "Managed Runtime tool request exceeds "
                            + limit / 1024 + " KiB.");
        }
        return encoded;
    }

    private static Map<String, Object> parseToolResponse(byte[] bytes,
            String operation) {
        Map<String, Object> fields;
        try {
            // Keep fractional cursors exact before validating integer fields.
            fields = BrokerValues.immutableMap(JSON.parseObject(
                    new String(bytes, StandardCharsets.UTF_8),
                    JSONReader.Feature.DisableReferenceDetect,
                    JSONReader.Feature.UseBigDecimalForDoubles,
                    JSONReader.Feature.UseBigDecimalForFloats));
        } catch (RuntimeException exception) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        if (!TOOL_RESPONSE_FIELDS.containsAll(fields.keySet())) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        requireProtocol(fields, operation);
        Object rawState = fields.get("state");
        if (!(rawState instanceof String state)
                || !TOOL_STATES.contains(state)) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        Object result = fields.get("result");
        if ("settled".equals(state)) {
            if (result == null) {
                throw protocol("Managed Runtime " + operation
                        + " settled without a result.");
            }
            requireResult(result, operation);
        } else if (fields.containsKey("result")) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        if (fields.containsKey("lastSequence")) {
            BigDecimal sequence = BrokerValues.exactInteger(
                    fields.get("lastSequence"));
            if (!"status".equals(operation) || sequence == null
                    || sequence.signum() < 0) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
        }
        return fields;
    }

    private static void requireResult(Object result, String operation) {
        if (!(result instanceof Map<?, ?> resultMap)
                || !RESULT_FIELDS.containsAll(resultMap.keySet())) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        Object status = resultMap.get("executionStatus");
        if (!(status instanceof String)
                || !EXECUTION_STATUSES.contains(status)) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        if (!(resultMap.get("responseParts") instanceof List)) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        Object error = resultMap.get("error");
        if (resultMap.containsKey("error")) {
            if (!(error instanceof Map<?, ?> errorMap)
                    || !ERROR_FIELDS.containsAll(errorMap.keySet())
                    || !(errorMap.get("message") instanceof String message)
                    || message.isEmpty()) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
            Object type = errorMap.get("type");
            if (errorMap.containsKey("type")
                    && (!(type instanceof String text)
                    || text.isEmpty())) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
        }
        if (resultMap.containsKey("artifacts")) {
            requireArtifacts(resultMap.get("artifacts"), operation);
        }
        if (resultMap.containsKey("createdPrs")) {
            requireCreatedPrs(resultMap.get("createdPrs"), operation);
        }
    }

    private static void requireCreatedPrs(Object rawCreatedPrs, String operation) {
        if (!(rawCreatedPrs instanceof List<?> list)
                || list.size() > MAX_RESULT_CREATED_PRS) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> pr)
                    || !CREATED_PR_FIELDS.containsAll(pr.keySet())
                    || !(pr.get("url") instanceof String url)
                    || url.isEmpty()
                    || !(pr.get("state") instanceof String state)
                    || !CREATED_PR_STATES.contains(state)) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
            BigDecimal number = BrokerValues.exactInteger(pr.get("number"));
            if (number == null || number.signum() <= 0) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
            if (pr.containsKey("headRefName")
                    && !(pr.get("headRefName") instanceof String)) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
        }
    }

    private static void requireArtifacts(Object rawArtifacts, String operation) {
        if (!(rawArtifacts instanceof List<?> list)
                || list.size() > MAX_RESULT_ARTIFACTS) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> artifact)
                    || !ARTIFACT_FIELDS.containsAll(artifact.keySet())
                    || !(artifact.get("title") instanceof String title)
                    || title.isEmpty()) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
            for (String key : ARTIFACT_STRING_FIELDS) {
                if (artifact.containsKey(key)
                        && !(artifact.get(key) instanceof String)) {
                    throw protocol("Managed Runtime " + operation
                            + " response is invalid.");
                }
            }
            if (artifact.containsKey("sizeBytes")) {
                BigDecimal size = BrokerValues.exactInteger(
                        artifact.get("sizeBytes"));
                if (size == null || size.signum() < 0) {
                    throw protocol("Managed Runtime " + operation
                            + " response is invalid.");
                }
            }
            if (artifact.containsKey("updateOnly")
                    && !(artifact.get("updateOnly") instanceof Boolean)) {
                throw protocol("Managed Runtime " + operation
                        + " response is invalid.");
            }
            if (artifact.containsKey("metadata")) {
                Object rawMetadata = artifact.get("metadata");
                if (!(rawMetadata instanceof Map<?, ?> metadata)
                        || metadata.size() > MAX_ARTIFACT_METADATA_ENTRIES) {
                    throw protocol("Managed Runtime " + operation
                            + " response is invalid.");
                }
                for (Map.Entry<?, ?> entry : metadata.entrySet()) {
                    Object value = entry.getValue();
                    if (!(entry.getKey() instanceof String)
                            || (value != null
                                && !(value instanceof String)
                                && !(value instanceof Boolean)
                                && !(value instanceof Number))) {
                        throw protocol("Managed Runtime " + operation
                                + " response is invalid.");
                    }
                    if (value instanceof Double d && !Double.isFinite(d)
                            || value instanceof Float f && !Float.isFinite(f)) {
                        throw protocol("Managed Runtime " + operation
                                + " response is invalid.");
                    }
                }
            }
        }
    }

    /**
     * Sends one Tool call. A call with host Shell variables also carries a
     * marker that an older Worker refuses, so its command never runs without
     * them. Completes with null after that refusal: nothing was started.
     */
    private CompletionStage<byte[]> postTool(RuntimeLease lease, String path,
            Map<String, Object> body, int responseLimit) {
        if (!(body.get("input") instanceof Map<?, ?> input)
                || !input.containsKey(ManagedShellEnvironment.FIELD)) {
            return post(lease, path, encodeToolRequest(body, TOOL_REQUEST_LIMIT_BYTES), responseLimit);
        }
        body.put(ManagedShellEnvironment.REQUEST_MARKER, true);
        AtomicBoolean refused = new AtomicBoolean();
        return post(lease, path, encodeToolRequest(body, TOOL_REQUEST_LIMIT_BYTES), responseLimit,
                null, requestTimeout, true, refused)
                .exceptionallyCompose(error -> refused.get()
                        ? CompletableFuture.completedFuture(null)
                        : CompletableFuture.failedFuture(unwrap(error)));
    }

    private static Map<String, Object> shellEnvironmentUnsupported(boolean capture) {
        Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started",
                "responseParts", List.of(), "error", Map.of(
                        "type", ManagedShellEnvironment.UNSUPPORTED_BY_WORKER,
                        "message", "This Runtime Worker does not accept host Shell environment variables. "
                                + "The command was not started.")));
        if (capture) {
            result.put("capture", null);
        }
        return result;
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit) {
        return post(lease, path, encoded, responseLimit, null);
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit, String expectedIncarnation) {
        return post(lease, path, encoded, responseLimit, expectedIncarnation, requestTimeout);
    }

    private static boolean causedByEof(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof EOFException) {
                return true;
            }
        }
        return false;
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit, String expectedIncarnation, Duration timeout) {
        return post(lease, path, encoded, responseLimit, expectedIncarnation, timeout, true);
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit, String expectedIncarnation, Duration timeout,
            boolean emitSpan) {
        return post(lease, path, encoded, responseLimit, expectedIncarnation, timeout, emitSpan, null);
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit, String expectedIncarnation, Duration timeout,
            boolean emitSpan, AtomicBoolean refused) {
        return post(lease, path, encoded, responseLimit, expectedIncarnation, timeout, emitSpan, refused, false);
    }

    private CompletionStage<byte[]> post(RuntimeLease lease, String path,
            byte[] encoded, int responseLimit, String expectedIncarnation, Duration timeout,
            boolean emitSpan, AtomicBoolean refused, boolean observeEnvironment) {
        // Dependent stages run on the HTTP client thread that completes the
        // exchange; resume the caller's trace there, not this call's span.
        Executor inCaller = tracer.inCurrentContext();
        long prepareStartedAt = System.nanoTime();
        ManagedTracer.SpanHandle span = emitSpan
                ? tracer.spanBuilder("managed_agent.runtime.worker_call")
                        .kind(ManagedTracer.SpanKind.CLIENT)
                        .attribute("http.request.method", "POST")
                        .attribute("http.route", path)
                        .attribute("managed_agent.runtime.lease_id", lease.getLeaseId())
                        .startDetached()
                : null;
        WorkerCallTimings timings = new WorkerCallTimings();
        CompletableFuture<HttpResponse<BoundedBody>> exchange;
        boolean prepared = false;
        try (ManagedTracer.Scope ignored = span != null ? span.makeCurrent() : () -> {}) {
            URI target = endpoint(lease).resolve(path);
            HttpRequest.Builder requestBuilder = HttpRequest.newBuilder(target)
                    .timeout(timeout)
                    .header("Authorization", "Bearer " + lease.getToken())
                    .header("Cache-Control", "no-store")
                    .header("Content-Type", "application/json")
                    .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                    .header("X-Qwen-Managed-Lease-Epoch",
                            Long.toString(lease.getEpoch()));
            if (observeEnvironment || ManagedContextProtocol.CONTEXT_PATH.equals(path)) {
                requestBuilder.header("X-Qwen-Managed-Worker-Environment", "1");
            }
            tracer.inject(requestBuilder::header);
            HttpRequest httpRequest = requestBuilder
                    .POST(HttpRequest.BodyPublishers.ofByteArray(encoded))
                    .build();
            if (span != null) {
                timings.recordPrepare(Math.max(0L, System.nanoTime() - prepareStartedAt));
            }
            prepared = true;
            exchange = Objects.requireNonNull(
                    adapter.sendAsync(httpRequest, responseLimit,
                            span != null ? timings : WorkerHttpAdapter.PhaseObserver.NOOP),
                    "HTTP adapter returned no exchange future");
        } catch (RuntimeException | Error error) {
            if (span != null) {
                if (!prepared) {
                    timings.recordPrepare(Math.max(0L, System.nanoTime() - prepareStartedAt));
                }
                timings.applyTo(span, prepared ? "transport_error" : "prepare_error");
                span.recordSafeError(error);
                span.end();
            }
            throw error;
        }
        AtomicReference<String> outcome = new AtomicReference<>();
        CompletableFuture<byte[]> result = new CompletableFuture<>();
        exchange.whenCompleteAsync((response, error) -> {
            if (error != null) {
                Throwable cause = unwrap(error);
                outcome.compareAndSet(null, classifyTransportFailure(cause));
                result.completeExceptionally(unavailable(cause));
                return;
            }
            if (span != null) {
                span.setAttribute("http.response.status_code", (long) response.statusCode());
            }
            BoundedBody responseBody = response.body();
            String operation = path.substring(path.lastIndexOf('/') + 1);
            if (response.statusCode() != 200) {
                outcome.compareAndSet(null, "http_error");
                if (refused != null && response.statusCode() == 400
                        && response.headers().firstValue(ManagedShellEnvironment.WORKER_HEADER).isEmpty()) {
                    refused.set(true);
                }
                RuntimeBrokerException providerError =
                        ProviderRuntimeProtocol.PATH.equals(path)
                                ? providerFailure(response, responseBody) : null;
                if (providerError != null) {
                    result.completeExceptionally(providerError);
                    return;
                }
                RuntimeBrokerException classified =
                        contextFailure(response, responseBody, path);
                result.completeExceptionally(error(classified.getStatusCode(),
                        classified.getCode(), "Managed Runtime " + operation
                                + " request failed (HTTP "
                                + response.statusCode()
                                + ").", classified.isRetryable()));
                return;
            }
            if (responseBody.overflow()) {
                outcome.compareAndSet(null, "overflow");
                result.completeExceptionally(error(413,
                        "managed_runtime_attestation_too_large",
                        "Managed Runtime " + operation
                                + " response exceeds "
                                + (responseLimit >= 1024 * 1024
                                        ? responseLimit / (1024 * 1024) + " MiB."
                                        : responseLimit / 1024 + " KiB."), false));
                return;
            }
            if (!"no-store".equals(response.headers()
                    .firstValue("Cache-Control").orElse(""))
                    || !jsonContentType(response.headers()
                            .firstValue("Content-Type").orElse(""))
                    || response.headers().firstValue("Content-Encoding").isPresent()
                    || expectedIncarnation != null && !expectedIncarnation.equals(response.headers()
                            .firstValue("X-Qwen-Managed-Runtime-Incarnation").orElse(""))) {
                outcome.compareAndSet(null, "protocol_error");
                result.completeExceptionally(protocol(
                        "Managed Runtime " + operation
                                + " response is invalid."));
                return;
            }
            outcome.compareAndSet(null, "ok");
            if (ManagedContextProtocol.ATTEST_PATH.equals(path) || ManagedContextProtocol.CONTEXT_PATH.equals(path)) {
                backgroundWork.record(lease.getLeaseId(), response.headers());
            }
            result.complete(responseBody.bytes());
        }, inCaller);
        AtomicBoolean spanEnded = new AtomicBoolean();
        CompletableFuture<byte[]> returned = result
                .orTimeout(timeout.toMillis(), TimeUnit.MILLISECONDS)
                .handleAsync((value, error) -> {
                    if (span != null && spanEnded.compareAndSet(false, true)) {
                        try {
                            timings.applyTo(span, resolveOutcome(outcome.get(), error, false));
                            if (error != null) {
                                span.recordSafeError(error);
                            }
                        } finally {
                            span.end();
                        }
                    }
                    if (error == null) {
                        return value;
                    }
                    Throwable cause = unwrap(error);
                    if (cause instanceof RuntimeBrokerException failure) {
                        throw failure;
                    }
                    throw unavailable(cause);
                }, inCaller);
        // A deadline completes the stage on the shared CompletableFuture delay
        // thread, and cancelling the exchange closes a socket: keep that off
        // the caller's completion path and off the timer thread.
        returned.whenCompleteAsync((value, error) -> {
            if (error != null || returned.isCancelled()) {
                if (span != null && spanEnded.compareAndSet(false, true)) {
                    try {
                        timings.applyTo(span, resolveOutcome(outcome.get(), error, returned.isCancelled()));
                        if (error != null) {
                            span.recordSafeError(error);
                        }
                    } finally {
                        span.end();
                    }
                }
                exchange.cancel(true);
                result.cancel(false);
            }
        });
        return returned;
    }

    private static String classifyTransportFailure(Throwable cause) {
        if (isTimeout(cause)) {
            return "timed_out";
        }
        if (cause instanceof CancellationException) {
            return "cancelled";
        }
        return "transport_error";
    }

    private static String resolveOutcome(String recorded, Throwable error, boolean cancelled) {
        if (recorded != null) {
            return recorded;
        }
        if (cancelled) {
            return "cancelled";
        }
        if (error == null) {
            return "ok";
        }
        Throwable cause = unwrap(error);
        if (isTimeout(cause)) {
            return "timed_out";
        }
        if (cause instanceof CancellationException) {
            return "cancelled";
        }
        return "transport_error";
    }

    private static boolean isTimeout(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof TimeoutException || cause instanceof HttpTimeoutException) {
                return true;
            }
        }
        return false;
    }

    private static RuntimeBrokerException providerFailure(
            HttpResponse<BoundedBody> response, BoundedBody body) {
        if (body.overflow()
                || !"no-store".equals(response.headers().firstValue("Cache-Control").orElse(""))
                || !jsonContentType(response.headers().firstValue("Content-Type").orElse(""))
                || response.headers().firstValue("Content-Encoding").isPresent()) {
            return null;
        }
        try {
            Map<String, Object> fields = ManagedContextProtocol.parse(body.bytes());
            if (!fields.keySet().equals(Set.of("code", "error"))
                    || !(fields.get("code") instanceof String code)
                    || !(fields.get("error") instanceof String message)
                    || message.isEmpty() || message.length() > 4096 || message.indexOf('\0') >= 0) {
                return null;
            }
            int expectedStatus = switch (code) {
                case "managed_runtime_provider_invalid", "managed_runtime_tool_invalid" -> 400;
                case "managed_runtime_identity_conflict", "managed_context_unavailable",
                        "managed_context_conflict", "managed_runtime_provider_operation_failed",
                        "managed_runtime_provider_incompatible", "managed_runtime_owner_hold_pending",
                        "managed_runtime_release_timeout" -> 409;
                case "managed_runtime_provider_too_large" -> 413;
                case "managed_runtime_provider_unsupported" -> 501;
                default -> 0;
            };
            if (response.statusCode() == expectedStatus) {
                boolean retryable = "managed_runtime_owner_hold_pending".equals(code)
                        || "managed_runtime_release_timeout".equals(code);
                return error(expectedStatus, code,
                        BrokerValues.requireWellFormed(message, "provider error"), retryable);
            }
        } catch (RuntimeBrokerException | IllegalArgumentException ignored) {
            // Unrecognized responses supply no provider-specific error evidence.
        }
        return null;
    }

    private static RuntimeBrokerException contextFailure(
            HttpResponse<BoundedBody> response, BoundedBody body, String path) {
        if (response.statusCode() == 403 && ManagedContextProtocol.ATTEST_PATH.equals(path)
                && response.headers().allValues("X-Qwen-Drain-Receipt").equals(List.of("available"))) {
            return error(403, "drain_receipt_available", "Runtime is stopped.", false);
        }
        if (response.statusCode() == 501 && path.startsWith("/internal/managed-runtime/v4/")) {
            return error(501, "runtime_tool_v4_unsupported",
                    "Managed Runtime does not support Tool v4.", false);
        }
        if (response.statusCode() == 501
                && (V3_EXECUTE_PATH.equals(path) || V3_STATUS_PATH.equals(path))) {
            return error(501, "runtime_tool_v3_unsupported",
                    "Managed Runtime does not support Tool v3.", false);
        }
        if (response.statusCode() == 409 && !body.overflow()
                && ManagedContextProtocol.ATTEST_PATH.equals(path)
                && "no-store".equals(response.headers().firstValue("Cache-Control").orElse(""))
                && jsonContentType(response.headers().firstValue("Content-Type").orElse(""))
                && response.headers().firstValue("Content-Encoding").isEmpty()) {
            try {
                if (ManagedContextProtocol.parse(body.bytes()).equals(
                        Map.of("code", WorkspaceExecutionProfile.CONFINEMENT_UNAVAILABLE))) {
                    return WorkspaceExecutionProfile.confinementUnavailable();
                }
            } catch (RuntimeBrokerException ignored) {
                // Unknown responses are handled by the generic transport error.
            }
        }
        if (response.statusCode() == 409 && !body.overflow()
                && !path.endsWith("/attest")
                && "no-store".equals(response.headers()
                        .firstValue("Cache-Control").orElse(""))
                && jsonContentType(response.headers()
                        .firstValue("Content-Type").orElse(""))) {
            try {
                Map<String, Object> fields = ManagedContextProtocol.parse(body.bytes());
                Object code = fields.get("code");
                if (ManagedExtensionProtocol.PATH.equals(path)
                        && fields.keySet().equals(Set.of("code"))
                        && "managed_extension_configuration_unavailable".equals(code)
                        && response.headers().firstValue("Content-Encoding").isEmpty()) {
                    return error(409, (String) code,
                            "Managed Runtime extension configuration failed.", false);
                }
                if (ManagedExtensionProtocol.PATH.equals(path) && fields.keySet().equals(Set.of("code"))
                        && code instanceof String skillCode
                        && Set.of("source_changed", "skill_source_unavailable", "skill_source_busy",
                                "skill_snapshot_unavailable", "skill_snapshot_capacity", "skill_snapshot_pending",
                                "skill_snapshot_conflict", "skill_source_limit", "skill_candidate_limit").contains(skillCode)
                        && response.headers().firstValue("Content-Encoding").isEmpty()) {
                    return error(409, skillCode, "Runtime Skill source was refused.", false);
                }
                if (fields.keySet().equals(Set.of("code", "error"))
                        && fields.get("error") instanceof String
                        && ("managed_context_unavailable".equals(code)
                                || "managed_context_conflict".equals(code)
                                || "managed_runtime_owner_hold_pending".equals(code)
                                || "managed_runtime_release_timeout".equals(code))) {
                    boolean retryable = "managed_runtime_owner_hold_pending".equals(code)
                            || "managed_runtime_release_timeout".equals(code);
                    return error(409, (String) code,
                            retryable ? "Managed Runtime Session still owns work."
                                    : "Managed Session context is unavailable or conflicts.",
                            retryable);
                }
            } catch (RuntimeBrokerException ignored) {
                // An unrecognized error body supplies no Session-scoped evidence.
            }
        }
        return failure(response.statusCode());
    }

    private static Throwable unwrap(Throwable error) {
        Throwable cause = error;
        while (cause instanceof CompletionException
                && cause.getCause() != null) {
            cause = cause.getCause();
        }
        return cause;
    }

    static String classificationFor(int status) {
        if (status == 200) {
            return "ok";
        }
        if (status == 401 || status == 403) {
            return "credentials";
        }
        if (status == 400 || status == 413) {
            return "protocol";
        }
        if (status == 409) {
            return "identity";
        }
        if (status == 404 || status == 405) {
            return "incompatible";
        }
        return "incompatible";
    }

    private HttpRequest request(RuntimeLease lease, Map<String, Object> body) {
        URI target = endpoint(lease).resolve(PATH);
        HttpRequest.Builder builder = HttpRequest.newBuilder(target)
                .timeout(requestTimeout)
                .header("Authorization", "Bearer " + lease.getToken())
                .header("Cache-Control", "no-store")
                .header("Content-Type", "application/json")
                .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                .header("X-Qwen-Managed-Lease-Epoch",
                        Long.toString(lease.getEpoch()));
        tracer.inject(builder::header);
        return builder
                .POST(HttpRequest.BodyPublishers.ofByteArray(
                        JsonCodec.encode(body)))
                .build();
    }

    private URI endpoint(RuntimeLease lease) {
        return BrokerValues.requireOrigin(endpointResolver.apply(lease), "transport endpoint");
    }

    private static RuntimeAttestation parse(HttpResponse<BoundedBody> response,
            BoundedBody body, RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        int status = response.statusCode();
        if (body.overflow()) {
            if (status >= 500) {
                throw failure(status);
            }
            throw tooLarge();
        }
        byte[] bytes = body.bytes();
        if (status != 200) {
            throw failure(status);
        }
        String cacheControl = response.headers()
                .firstValue("Cache-Control").orElse("");
        String contentType = response.headers()
                .firstValue("Content-Type").orElse("");
        if (!"no-store".equals(cacheControl)
                || !jsonContentType(contentType)) {
            throw protocol("Managed Runtime attestation response is invalid.");
        }
        Map<String, Object> fields;
        try {
            fields = JsonCodec.parseObject(bytes,
                    "Managed Runtime attestation");
        } catch (RuntimeBrokerException | IllegalArgumentException exception) {
            throw protocol("Managed Runtime attestation response is invalid.",
                    exception);
        }
        if (!fields.keySet().equals(RESPONSE_FIELDS)) {
            throw protocol("Managed Runtime attestation response is invalid.");
        }
        requireProtocol(fields, "attestation");
        RuntimeAttestation attestation = readAttestation(fields);
        if (!matches(attestation, lease, request, seed)) {
            throw conflict(
                    "Managed Runtime attestation identity conflicts.");
        }
        return attestation;
    }

    private static RuntimeAttestation readAttestation(
            Map<String, Object> fields) {
        try {
            RuntimeScope scope = new RuntimeScope(
                    JsonCodec.requiredString(fields, "tenantId",
                            "attestation"),
                    JsonCodec.requiredString(fields, "workspaceId",
                            "attestation"),
                    JsonCodec.requiredString(fields, "workspaceGeneration",
                            "attestation"),
                    JsonCodec.requiredString(fields, "workspaceCwd",
                            "attestation"),
                    JsonCodec.requiredString(fields, "capabilityDigest",
                            "attestation"),
                    JsonCodec.requiredString(fields, "isolationClass",
                            "attestation"));
            return new RuntimeAttestation(
                    JsonCodec.requiredString(fields, "runtimeInstanceId",
                            "attestation"),
                    JsonCodec.requiredString(fields, "runtimeIncarnation",
                            "attestation"),
                    JsonCodec.requiredString(fields, "leaseId",
                            "attestation"),
                    requiredPositiveLong(fields, "epoch"),
                    scope,
                    JsonCodec.requiredString(fields, "provisionRequestId",
                            "attestation"));
        } catch (RuntimeBrokerException | IllegalArgumentException exception) {
            throw protocol("Managed Runtime attestation response is invalid.");
        }
    }

    /**
     * The preview broker accepts a proof only when the seed's gateway
     * incarnation is the runtime incarnation echoed by attestation.
     */
    private static boolean matches(RuntimeAttestation attestation,
            RuntimeLease lease, RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed) {
        return lease.getRuntimeInstanceId().equals(
                        attestation.getRuntimeInstanceId())
                && seed.getGatewayIncarnation().equals(
                        attestation.getRuntimeIncarnation())
                && lease.getLeaseId().equals(attestation.getLeaseId())
                && lease.getEpoch() == attestation.getEpoch()
                && request.getScope().equals(attestation.getScope())
                && seed.getProvisionRequestId().equals(
                        attestation.getProvisionRequestId());
    }

    private static void requireProtocol(Map<String, Object> response,
            String operation) {
        if (!Long.valueOf(2L).equals(
                BrokerValues.exactLong(response.get("protocolVersion")))) {
            throw protocol("Managed Runtime " + operation
                    + " response is invalid.");
        }
    }

    private static long requiredPositiveLong(Map<String, Object> response,
            String field) {
        Long value = BrokerValues.exactLong(response.get(field));
        if (value == null || value <= 0) {
            throw protocol("Managed Runtime attestation response is invalid.");
        }
        return value;
    }

    private static boolean jsonContentType(String value) {
        String[] parts = value.split(";");
        if (parts.length == 0
                || !"application/json".equalsIgnoreCase(parts[0].trim())) {
            return false;
        }
        for (int index = 1; index < parts.length; index++) {
            if (!"charset=utf-8".equalsIgnoreCase(parts[index].trim())) {
                return false;
            }
        }
        return true;
    }

    private static RuntimeBrokerException failure(int status) {
        String classification = classificationFor(status);
        if ("credentials".equals(classification)) {
            return error(status, "managed_runtime_unauthorized",
                    "Managed Runtime credentials are invalid.", false);
        }
        if ("protocol".equals(classification)) {
            if (status == 413) {
                return tooLarge();
            }
            return protocol(
                    "Managed Runtime attestation response is invalid.");
        }
        if ("identity".equals(classification)) {
            return conflict(
                    "Managed Runtime attestation identity conflicts.");
        }
        if (status == 404 || status == 405) {
            return error(status, "managed_runtime_incompatible",
                    "Managed Runtime attestation endpoint is incompatible.",
                    false);
        }
        if (status >= 500) {
            return error(status, "managed_runtime_unavailable",
                    "Managed Runtime attestation endpoint is unavailable.",
                    true);
        }
        return error(502, "managed_runtime_incompatible",
                "Managed Runtime attestation endpoint is incompatible.",
                false);
    }

    private static RuntimeBrokerException tooLarge() {
        return error(413, "managed_runtime_attestation_too_large",
                "Managed Runtime attestation response exceeds 16 KiB.",
                false);
    }

    private static RuntimeBrokerException protocol(String message) {
        return protocol(message, null);
    }

    private static RuntimeBrokerException protocol(String message,
            Throwable cause) {
        return new RuntimeBrokerException(400,
                "managed_runtime_attestation_invalid", message, false, cause);
    }

    private static RuntimeBrokerException conflict(String message) {
        return error(409, "managed_runtime_identity_conflict", message,
                false);
    }

    private static RuntimeBrokerException unavailable(Throwable cause) {
        return new RuntimeBrokerException(503, "managed_runtime_unavailable",
                "Managed Runtime request failed.", true, cause);
    }

    private static RuntimeBrokerException error(int status, String code,
            String message, boolean retryable) {
        return new RuntimeBrokerException(status, code, message, retryable);
    }

    private static final class WorkerCallTimings implements WorkerHttpAdapter.PhaseObserver {
        private static final long UNSET = -1L;
        private final AtomicLong prepareNanos = new AtomicLong(UNSET);
        private final AtomicLong dnsNanos = new AtomicLong(UNSET);
        private final AtomicLong connectNanos = new AtomicLong(UNSET);
        private final AtomicLong tlsNanos = new AtomicLong(UNSET);
        private final AtomicLong responseHeadersNanos = new AtomicLong(UNSET);
        private final AtomicLong responseBodyNanos = new AtomicLong(UNSET);

        void recordPrepare(long durationNanos) {
            record(prepareNanos, durationNanos);
        }

        @Override
        public void recordDns(long durationNanos) {
            record(dnsNanos, durationNanos);
        }

        @Override
        public void recordConnect(long durationNanos) {
            record(connectNanos, durationNanos);
        }

        @Override
        public void recordTls(long durationNanos) {
            record(tlsNanos, durationNanos);
        }

        @Override
        public void recordResponseHeaders(long durationNanos) {
            record(responseHeadersNanos, durationNanos);
        }

        @Override
        public void recordResponseBody(long durationNanos) {
            record(responseBodyNanos, durationNanos);
        }

        void applyTo(ManagedTracer.SpanHandle span, String outcome) {
            setMillisIfPresent(span, ATTR_WORKER_PREPARE_MS, prepareNanos.get());
            setMillisIfPresent(span, ATTR_WORKER_DNS_MS, dnsNanos.get());
            setMillisIfPresent(span, ATTR_WORKER_CONNECT_MS, connectNanos.get());
            setMillisIfPresent(span, ATTR_WORKER_TLS_MS, tlsNanos.get());
            setMillisIfPresent(span, ATTR_WORKER_RESPONSE_HEADERS_MS, responseHeadersNanos.get());
            setMillisIfPresent(span, ATTR_WORKER_RESPONSE_BODY_MS, responseBodyNanos.get());
            if (outcome != null) {
                span.setAttribute(ATTR_WORKER_OUTCOME, outcome);
            }
        }

        private static void record(AtomicLong target, long durationNanos) {
            if (durationNanos >= 0L) {
                target.compareAndSet(UNSET, durationNanos);
            }
        }

        private static void setMillisIfPresent(ManagedTracer.SpanHandle span, String key, long durationNanos) {
            if (durationNanos >= 0L) {
                span.setAttribute(key, TimeUnit.NANOSECONDS.toMillis(durationNanos));
            }
        }
    }

    public static final class BoundedBody {
        private final byte[] bytes;
        private final boolean overflow;

        private BoundedBody(byte[] bytes, boolean overflow) {
            this.bytes = bytes;
            this.overflow = overflow;
        }

        static BoundedBody of(byte[] bytes, boolean overflow) {
            byte[] copy = bytes == null ? new byte[0] : Arrays.copyOf(bytes, bytes.length);
            return new BoundedBody(copy, overflow);
        }

        public byte[] bytes() {
            return bytes;
        }

        public boolean overflow() {
            return overflow;
        }
    }

    /**
     * Stops reading once the cap is crossed. The buffer grows with the body,
     * so a small answer under a large cap stays small. A body that stalls
     * after the response headers is bounded by the stage deadline
     * ({@code orTimeout}), not by {@code HttpRequest.timeout}.
     */
    public static final class BoundedBodySubscriber
            implements HttpResponse.BodySubscriber<BoundedBody> {
        private final int limit;
        private final Runnable onBodyComplete;
        private final AtomicBoolean completed = new AtomicBoolean();
        private byte[] bytes;
        private int size;
        private final CompletableFuture<BoundedBody> body =
                new CompletableFuture<>();
        private Flow.Subscription subscription;

        public BoundedBodySubscriber(int limit) {
            this(limit, null);
        }

        BoundedBodySubscriber(int limit, Runnable onBodyComplete) {
            this.limit = limit;
            this.onBodyComplete = onBodyComplete;
            this.bytes = new byte[Math.min(limit, 8192)];
        }

        int capacity() {
            return bytes.length;
        }

        @Override
        public CompletionStage<BoundedBody> getBody() {
            return body;
        }

        @Override
        public void onSubscribe(Flow.Subscription newSubscription) {
            if (subscription != null) {
                newSubscription.cancel();
                return;
            }
            subscription = newSubscription;
            newSubscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            if (body.isDone()) {
                return;
            }
            for (ByteBuffer buffer : buffers) {
                int remaining = limit - size;
                if (buffer.remaining() > remaining) {
                    copy(buffer, remaining);
                    subscription.cancel();
                    notifyComplete();
                    body.complete(new BoundedBody(copyOf(size), true));
                    return;
                }
                copy(buffer, buffer.remaining());
            }
        }

        @Override
        public void onError(Throwable throwable) {
            body.completeExceptionally(throwable);
        }

        @Override
        public void onComplete() {
            if (body.isDone()) {
                return;
            }
            notifyComplete();
            body.complete(new BoundedBody(copyOf(size), false));
        }

        private void notifyComplete() {
            if (onBodyComplete != null && completed.compareAndSet(false, true)) {
                onBodyComplete.run();
            }
        }

        private void copy(ByteBuffer buffer, int count) {
            if (count <= 0) {
                return;
            }
            // onNext never passes more than limit - size.
            if (count > bytes.length - size) {
                bytes = Arrays.copyOf(bytes, (int) Math.min(limit,
                        Math.max(2L * bytes.length, (long) size + count)));
            }
            buffer.get(bytes, size, count);
            size += count;
        }

        private byte[] copyOf(int length) {
            byte[] payload = new byte[length];
            System.arraycopy(bytes, 0, payload, 0, length);
            return payload;
        }
    }
}
