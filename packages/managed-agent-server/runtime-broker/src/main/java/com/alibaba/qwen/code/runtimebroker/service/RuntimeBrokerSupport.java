package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeExecutionStatus;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.StoreFailureException;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.time.Clock;
import java.time.Duration;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

final class RuntimeBrokerSupport {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeBrokerSupport.class);

    private RuntimeBrokerSupport() { }

    static final int MAX_CAS_ATTEMPTS = 16;

    /** Tool v3 publication dispatch: a payload digest and publication grant. */
    static boolean isPublicationV3(Map<String, Object> reference) {
        return "deferred_v3".equals(reference.get("dispatchMode"));
    }

    /** Tool v3 provider protocol: an input digest in the reference itself. */
    static boolean isProtocolV3(Map<String, Object> reference) {
        return Integer.valueOf(3).equals(reference.get("runtimeProtocol"));
    }

    /** Either v3 encoding; a reference carries at most one of the two. */
    static boolean isV3Family(Map<String, Object> reference) {
        return isProtocolV3(reference) || isPublicationV3(reference);
    }

    static void requireConfinedExecutionReference(RuntimeScope scope, Map<String, Object> reference, boolean dispatch) {
        if (WorkspaceExecutionProfile.isConfined(scope.getCapabilityDigest())
                && (dispatch || !"deferred".equals(reference.get("dispatchMode"))
                    || reference.containsKey("publicationId") || reference.containsKey("runtimeProtocol")
                    || ProviderRuntimeProtocol.isReference(reference))) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
    }

    static void requireSameSession(RuntimeSession actual,
            RuntimeSession requested) {
        if (!actual.getHarnessSessionId().equals(
                requested.getHarnessSessionId())
                || !actual.getTurnKind().equals(requested.getTurnKind())
                || !actual.getScope().equals(requested.getScope())) {
            throw conflict("runtime_session_conflict",
                    "runtimeSessionId belongs to another Session identity");
        }
    }

    static CompletionStage<Map<String, Object>> prepareExecutionReference(String runtimeSessionId,
            Map<String, Object> reference, String payloadDigest, String publicationId) {
        Map<String, Object> immutable = immutableMap(reference, "reference");
        if (ProviderRuntimeProtocol.isReference(immutable)) {
            ProviderRuntimeProtocol.reference(immutable, runtimeSessionId);
        } else {
            boolean measured = RuntimeToolMeasurements.selected(immutable);
            boolean v3 = isProtocolV3(immutable);
            if (v3 && payloadDigest != null) {
                throw invalid("runtime_reference_invalid", "Tool v3 publication modes conflict");
            }
            Set<String> fields = new HashSet<>(v3
                    ? Set.of("sessionId", "promptId", "callId", "argsDigest", "runtimeProtocol", "inputDigest")
                    : Set.of("sessionId", "promptId", "callId", "argsDigest"));
            if (measured) {
                fields.add("resultProtocol");
            }
            if (!immutable.keySet().equals(fields)
                    || !(immutable.get("argsDigest") instanceof String digest)
                    || !digest.matches("sha256:[0-9a-f]{64}")
                    || v3 && (!(immutable.get("inputDigest") instanceof String inputDigest)
                        || !inputDigest.matches("[0-9a-f]{64}"))) {
                throw invalid("runtime_reference_invalid", "Deferred execution reference is invalid");
            }
            Map<String, Object> deferred = new LinkedHashMap<>(immutable);
            if (payloadDigest == null) {
                deferred.put("dispatchMode", "deferred");
            } else {
                if (!payloadDigest.matches("sha256:[0-9a-f]{64}")
                        || publicationId == null
                        || !publicationId.matches("[a-z0-9_-]{1,128}")) {
                    throw invalid("runtime_reference_invalid", "Payload digest or publication ID is invalid");
                }
                deferred.put("dispatchMode", "deferred_v3");
                deferred.put("payloadDigest", payloadDigest);
                deferred.put("publicationId", publicationId);
            }
            if (deferred.containsValue(null)) {
                // immutableMap admits null values; keep the rejection on the
                // stage channel as a 400 rather than a synchronous NPE.
                return CompletableFuture.failedFuture(invalid("runtime_reference_invalid",
                        "Deferred execution reference is invalid"));
            }
            immutable = Map.copyOf(deferred);
        }
        return CompletableFuture.completedFuture(immutable);
    }

    static <T> CompletionStage<T> safeStage(
            Supplier<CompletionStage<T>> supplier) {
        try {
            CompletionStage<T> stage = supplier.get();
            if (stage == null) {
                return failed(new IllegalStateException(
                        "operation returned no CompletionStage"));
            }
            return stage;
        } catch (RuntimeException | Error exception) {
            return failed(exception);
        }
    }

    static <T> CompletionStage<T> mapFailure(
            CompletionStage<T> stage, String code, String message) {
        return stage.handle((value, error) -> {
            if (error == null) {
                return value;
            }
            Throwable cause = unwrap(error);
            if (cause instanceof RuntimeBrokerException) {
                throw new CompletionException(cause);
            }
            throw new CompletionException(
                    unavailable(code, message, cause));
        });
    }

    /**
     * Only a genuine store outage maps to a retryable 503 here: client-input
     * errors, permanent invariant violations, and JVM errors keep the
     * non-retryable mapping the HTTP layer gives them.
     */
    static <T> CompletionStage<T> mapStoreFailure(
            CompletionStage<T> stage) {
        return stage.handle((value, error) -> {
            if (error == null) {
                return value;
            }
            Throwable cause = unwrap(error);
            if (cause instanceof RuntimeBrokerException) {
                throw new CompletionException(cause);
            }
            if (cause instanceof StoreFailureException) {
                throw new CompletionException(unavailable(
                        "runtime_broker_store_unavailable",
                        "Managed Runtime execution store is unavailable.",
                        cause));
            }
            throw new CompletionException(cause);
        });
    }

    static boolean workerRefusedRelease(Throwable error) {
        Throwable cause = unwrap(error);
        return cause instanceof RuntimeBrokerException failure
                && ("managed_runtime_owner_hold_pending".equals(failure.getCode())
                        || "managed_runtime_release_timeout".equals(failure.getCode()));
    }

    static Throwable unwrap(Throwable error) {
        Throwable current = error;
        while ((current instanceof CompletionException)
                && current.getCause() != null) {
            current = current.getCause();
        }
        return current;
    }

    static <T> CompletableFuture<T> failed(Throwable error) {
        return CompletableFuture.failedFuture(error);
    }

    static RuntimeBrokerException invalid(String code,
            String message) {
        return new RuntimeBrokerException(400, code, message, false);
    }

    static RuntimeBrokerException notFound(String code,
            String message) {
        return new RuntimeBrokerException(404, code, message, false);
    }

    static RuntimeBrokerException conflict(String code,
            String message) {
        return new RuntimeBrokerException(409, code, message, false);
    }

    static RuntimeBrokerException conflict(String code,
            String message, Throwable cause) {
        return new RuntimeBrokerException(409, code, message, false, cause);
    }

    /** Whether the binding is the Runtime, in the named generation if any, that this Harness Session may use. */
    static boolean ownsRuntime(RuntimeBindingRecord binding, Long generation, String harnessId) {
        return binding != null && (generation == null || binding.getGeneration() == generation)
                && (HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        || harnessId.equals(binding.getRequest().getIsolationKey())
                                && "session".equals(binding.getRequest().getScope().getIsolationClass()));
    }

    /** Whether the binding is the Runtime, in the named generation if any, that holds the extensions of this Harness Session. */
    static boolean ownsExtensionRuntime(RuntimeBindingRecord binding, Long generation, RuntimeScope scope, String harnessId) {
        return ownsRuntime(binding, generation, harnessId) && binding.getRequest().getScope().equals(scope);
    }

    static RuntimeBrokerException unavailable(String code,
            String message) {
        return new RuntimeBrokerException(503, code, message, true);
    }

    static RuntimeBrokerException unavailable(String code,
            String message, Throwable cause) {
        return new RuntimeBrokerException(503, code, message, true, cause);
    }

    static String referenceString(Map<String, Object> reference,
            String field) {
        Object value = reference == null ? null : reference.get(field);
        if (!(value instanceof String)) {
            throw invalid("runtime_reference_invalid",
                    "reference " + field + " is required");
        }
        try {
            return BrokerValues.requireWellFormed(BrokerValues.requireId(
                    (String) value, "reference." + field),
                    "reference." + field);
        } catch (IllegalArgumentException exception) {
            throw invalid("runtime_reference_invalid",
                    "reference " + field + " is invalid");
        }
    }

    static Map<String, Object> immutableMap(Object value,
            String name) {
        if (!(value instanceof Map<?, ?>)) {
            throw invalid("runtime_payload_invalid",
                    name + " must be an object");
        }
        @SuppressWarnings("unchecked")
        Map<String, ?> source = (Map<String, ?>) value;
        try {
            return BrokerValues.immutableMap(source);
        } catch (IllegalArgumentException exception) {
            throw invalid("runtime_payload_invalid",
                    name + " is invalid");
        }
    }

    static Map<String, Object> runtimeMap(Object value,
            String name) {
        if (!(value instanceof Map<?, ?>)) {
            throw unavailable("runtime_execution_cancel_failed",
                    name + " must be an object");
        }
        @SuppressWarnings("unchecked")
        Map<String, ?> source = (Map<String, ?>) value;
        try {
            return BrokerValues.immutableMap(source);
        } catch (IllegalArgumentException exception) {
            throw unavailable("runtime_execution_cancel_failed",
                    name + " is invalid", exception);
        }
    }

    static Map<String, Object> projectV3Status(Map<String, Object> response) {
        Object state = response.get("state");
        if (!(state instanceof String name) || !RuntimeExecutionStatus.State.supports(name)
                || "settled".equals(name) != (response.get("result") instanceof Map)) {
            throw conflict("runtime_execution_conflict", "Tool v3 returned an invalid status");
        }
        return "settled".equals(name)
                ? Map.of("state", name, "result", response.get("result"))
                : Map.of("state", name);
    }

    static CompletionStage<HarnessSessionResolver.Capabilities> resolveCapabilities(
            HarnessSessionResolver sessionResolver, String harnessSessionId, RuntimeLifecycleAuthority authority) {
        String id = BrokerValues.requirePathSafe(BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"), "harnessSessionId");
        return mapFailure(safeStage(() -> sessionResolver.resolveCapabilities(id, authority)),
                "runtime_scope_resolution_failed", "Runtime scope resolution failed").thenApply(value -> {
                    if (value == null || value.scope() == null) {
                        throw unavailable("runtime_scope_resolution_failed", "Runtime scope resolver returned no scope");
                    }
                    return value;
                });
    }

    static CompletionStage<RuntimeScope> resolveScope(HarnessSessionResolver sessionResolver,
            String harnessSessionId, boolean admission,
            RuntimeLifecycleAuthority authority) {
        return mapFailure(safeStage(
                () -> admission
                        ? sessionResolver.resolveAdmission(harnessSessionId,
                                authority)
                        : sessionResolver.resolve(harnessSessionId, authority)),
                "runtime_scope_resolution_failed",
                "Runtime scope resolution failed").thenApply(scope -> {
                    if (scope == null) {
                        throw unavailable("runtime_scope_resolution_failed",
                                "Runtime scope resolver returned no scope");
                    }
                    return scope;
                });
    }

    static RuntimeProvisionRequest provisionRequest(RuntimeProvisioner provisioner,
            RuntimeScope scope, String harnessSessionId) {
        try {
            return provisioner.createRequest(scope,
                    "session".equals(scope.getIsolationClass())
                            ? harnessSessionId : null,
                    harnessSessionId);
        } catch (IllegalArgumentException exception) {
            // A managed-context provisioner refuses a scope it cannot place,
            // such as one without a storage ID, rather than fall back.
            throw new RuntimeBrokerException(400, "runtime_placement_invalid",
                    "Runtime placement is invalid", false, exception);
        }
    }

    static RuntimeProvisionRequest provisionExternalWorkspaceRequest(
            RuntimeProvisioner provisioner, RuntimeScope scope) {
        RuntimeProvisionRequest request = provisionRequest(provisioner, scope, null);
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                || !scope.equals(request.getScope())
                || !"workspace".equals(request.getScope().getIsolationClass())
                || request.getIsolationKey() != null
                || !scope.getWorkspaceId().equals(request.getStorageId())) {
            throw conflict("workspace_unavailable",
                    "External Workspace placement is unavailable.");
        }
        return request;
    }

    static CompletionStage<RuntimeBindingRegistry.BindingContext> selectBinding(
            RuntimeBindingProvisioning bindingProvisioning, RuntimeBindingRegistry bindingRegistry,
            RuntimeProvisionRequest request, RuntimeBindingRecord pinned) {
        if (pinned == null) {
            return bindingProvisioning.ensureBinding(request);
        }
        RuntimeBindingRegistry.BindingContext live = bindingRegistry.matchingLiveBinding(pinned);
        return live != null ? CompletableFuture.completedFuture(live)
                : bindingProvisioning.recoverBinding(pinned.getBindingId(), pinned.getGeneration(), true)
                        .thenApply(bindingRegistry::requireLiveBinding);
    }

    static ScheduledExecutorService newScheduler() {
        return new CoordinationScheduler("qwen-runtime-broker-coordination");
    }

    static ScheduledExecutorService newRenewalScheduler() {
        // Renewals run their synchronous JDBC on their own pool, keeping lease
        // refreshes isolated from coordination virtual threads while absorbing
        // one slow call on the second thread. The tick still holds its claim's
        // monitor while parked, so a stalled renewal can delay the fence or
        // settlement for that same binding (#13275) without blocking unrelated
        // bindings.
        ScheduledThreadPoolExecutor executor =
                new ScheduledThreadPoolExecutor(2,
                        runnable -> {
                            Thread thread = new Thread(runnable,
                                    "qwen-runtime-broker-lease-renewal");
                            thread.setDaemon(true);
                            return thread;
                        });
        executor.setRemoveOnCancelPolicy(true);
        return executor;
    }

    static Duration requireDuration(Duration duration,
            String name) {
        if (duration == null || duration.isZero() || duration.isNegative()) {
            throw new IllegalArgumentException(name + " must be positive");
        }
        return duration;
    }

    static void requireOpen(AtomicBoolean closed) {
        if (closed.get()) {
            throw new IllegalStateException("Runtime Broker is closed");
        }
    }

    static void requireAcquireIds(AtomicBoolean closed, String harnessSessionId, String runtimeSessionId) {
        requireOpen(closed);
        BrokerValues.requirePathSafe(BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"), "harnessSessionId");
        BrokerValues.requirePathSafe(BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId"), "runtimeSessionId");
    }

    static boolean sameReceipt(Map<String, Object> expected,
            Map<String, Object> actual) {
        if (actual == null || !actual.keySet().equals(Set.of("executionCallId", "manifest",
                "deliveryStatus", "historyRevision"))
                || !Objects.equals(expected.get("executionCallId"), actual.get("executionCallId"))
                || !Objects.equals(expected.get("deliveryStatus"), actual.get("deliveryStatus"))) {
            return false;
        }
        Object leftRevision = expected.get("historyRevision");
        Object rightRevision = actual.get("historyRevision");
        if (leftRevision == null ? rightRevision != null
                : !(rightRevision instanceof Number number)
                        || ((Number) leftRevision).longValue() != number.longValue()) {
            return false;
        }
        Object left = expected.get("manifest");
        Object right = actual.get("manifest");
        if (left == null || right == null) {
            return left == right;
        }
        if (!(left instanceof Map<?, ?> saved) || !(right instanceof Map<?, ?> received)
                || !saved.keySet().equals(received.keySet())) {
            return false;
        }
        for (String field : List.of("resourceId", "kind", "digest")) {
            if (!Objects.equals(saved.get(field), received.get(field))) {
                return false;
            }
        }
        for (String field : List.of("schemaVersion", "byteLength")) {
            if (!(saved.get(field) instanceof Number a) || !(received.get(field) instanceof Number b)
                    || a.longValue() != b.longValue()) {
                return false;
            }
        }
        return true;
    }

    static CompletionStage<ToolExecutionRecord> discardUnusedChannel(ExternalShellPublication shell,
            SessionContext context, ToolExecutionRecord record, ToolExecutionRecord current,
            RuntimePublicationGrant grant, Object channel) {
        ToolExecutionRecord result = current == null ? record : current;
        if (RuntimeExecutionExternalShell.unusedChannel(current)
                && channel instanceof String && shell != null) {
            return safeStage(() -> shell.discard(
                    context.lease(), context.binding(), record, grant))
                    .whenComplete((ignored, error) -> RuntimeExecutionExternalShell.logDiscardFailure(record, error))
                    .handle((ignored, error) -> result);
        }
        return CompletableFuture.completedFuture(result);
    }

    static ToolExecutionRecord settleClosedPrepared(ToolExecutionRepository executionRepository,
            Clock clock, RuntimeExecutionState executionState, String executionId) {
        ToolExecutionRecord latest = executionRepository.findByExecutionCallId(executionId);
        if (latest == null) {
            return null;
        }
        if (latest.getState() == ToolExecutionRecord.State.PREPARED) {
            ToolExecutionRecord settled = executionRepository.settlePrepared(
                    latest, skippedDispatch(latest), clock.instant());
            if (settled != null) {
                executionState.settleUnstartedBackgroundSiblings(executionId, skippedDispatch(latest));
                return settled;
            }
            latest = executionRepository.findByExecutionCallId(executionId);
        }
        return latest;
    }

    static void markUnknown(AtomicBoolean closed, RuntimeExecutionState executionState,
            SessionContext context, ToolExecutionRecord executing) {
        if (!closed.get() || !RuntimeExecutionExternalShell.lane(context, executing)) {
            executionState.markUnknown(executing);
        }
    }

    static boolean ownsCurrentDispatch(ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration dispatchLeaseDuration, ToolExecutionRecord executing) {
        // Only the repository clock can fence a lapsed EXECUTING claim, even without a competing Broker.
        ToolExecutionRecord current = executionRepository.claimDispatch(
                executing.getExecutionCallId(), brokerOwnerId, dispatchLeaseDuration);
        return current != null && current.getState() == ToolExecutionRecord.State.EXECUTING
                && current.sameIdentity(executing) && current.sameAuthorization(executing)
                && ownsDispatch(current, executing);
    }

    static Object dispatchGate(boolean closed, boolean pendingChannel, BooleanSupplier owned) {
        if (closed) {
            return Boolean.FALSE;
        }
        if (!pendingChannel) {
            return Boolean.TRUE;
        }
        try {
            return owned.getAsBoolean();
        } catch (RuntimeBrokerException failure) {
            if (!failure.isRetryable()) {
                throw failure;
            }
            return failure;
        } catch (StoreFailureException failure) {
            return failure;
        }
    }

    static CompletionStage<Map<String, Object>> invokeRaw(RuntimeTransport transport,
            SessionContext context, ToolExecutionRecord executing, Map<String, Object> payload,
            RuntimePublicationGrant grant, AtomicLong rpcStartNanos) {
        long rpcStart = System.nanoTime();
        rpcStartNanos.set(rpcStart);
        boolean measured = RuntimeToolMeasurements.selected(executing.getReference());
        var reference = measured || grant == null && payload != null
                ? dispatchReference(executing) : executing.getReference();
        var capture = grant == null ? null : capture(grant);
        Supplier<CompletionStage<Map<String, Object>>> send = measured
                ? () -> transport.executeV4(context.lease(), context.session(), reference, payload, capture)
                : grant != null
                ? () -> transport.executeV3(context.lease(), context.session(), reference, payload, capture)
                : payload == null
                ? () -> transport.execute(context.lease(), context.session(), reference)
                : () -> transport.execute(context.lease(), context.session(), reference, payload);
        // Keep transport failures inside the stage: only the local check proves no handoff.
        return safeStage(send);
    }

    static boolean nonRetryableToolV3(Throwable error) {
        return error != null && unwrap(error) instanceof RuntimeBrokerException failure
                && !failure.isRetryable();
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> capture(RuntimePublicationGrant grant) {
        Map<String, Object> binding = grant.binding();
        Map<String, Object> key = (Map<String, Object>) binding.get("sessionKey");
        return Map.of("tenantId", key.get("tenantId"), "sessionId", key.get("sessionId"),
                "turnId", binding.get("turnId"), "executionCallId", binding.get("executionCallId"),
                "bindingGeneration", binding.get("bindingGeneration"),
                "capturePolicy", "complete_required");
    }

    static ToolExecutionRecord claimDispatchForPayload(ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration dispatchLeaseDuration, SessionContext context,
            ToolExecutionRecord prepared, VerifiedDispatchPayload payload) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(context.binding().getRequest())
                || !HarnessOwnership.sharesRuntimeSessions(context.binding().getRequest())) {
            return executionRepository.claimDispatch(
                    prepared.getExecutionCallId(), brokerOwnerId, dispatchLeaseDuration);
        }
        return executionRepository.claimValidatedDispatch(
                prepared.getExecutionCallId(), brokerOwnerId, dispatchLeaseDuration, payload);
    }

    static boolean ownsDispatch(ToolExecutionRecord current, ToolExecutionRecord claimed) {
        return claimed.getDispatchGeneration() == current.getDispatchGeneration()
                && claimed.getDispatchOwner().equals(current.getDispatchOwner());
    }

    static Map<String, Object> dispatchReference(ToolExecutionRecord record) {
        if (!isProtocolV3(record.getReference())) {
            return record.getReference();
        }
        Map<String, Object> reference = new LinkedHashMap<>(record.getReference());
        reference.put("executionCallId", record.getExecutionCallId());
        return Map.copyOf(reference);
    }

    static Map<String, Object> skippedDispatch(ToolExecutionRecord execution) {
        return notStarted(execution, conflict("runtime_execution_conflict",
                "Runtime execution changed before dispatch"));
    }

    static RuntimeException failedToSettle(ToolExecutionRecord execution, RuntimeException failure) {
        LOG.error("Failed to settle unstarted dispatch {}", execution.getExecutionCallId(), failure);
        return failure;
    }

    static boolean settleDispatch(RuntimeExecutionState state, ToolExecutionRecord execution,
            Map<String, Object> result) {
        boolean settled = state.settleExecution(execution, result);
        if (settled) {
            state.settleUnstartedBackgroundSiblings(execution.getExecutionCallId(), result);
        }
        return settled;
    }

    static Map<String, Object> notStarted(ToolExecutionRecord execution, RuntimeBrokerException denied) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "not_started");
        result.put("responseParts", List.of());
        if (isV3Family(execution.getReference())) {
            result.put("capture", null);
        }
        result.put("error", Map.of("type", denied.getCode(), "message", denied.getMessage()));
        return result;
    }

    static boolean shouldDriveDispatch(ToolExecutionRecord record) {
        // The repository judges the lease: claimDispatch leaves a live claim
        // alone and fences a lapsed EXECUTING or CANCEL_REQUESTED record.
        return !record.isTerminal()
                && record.getState() != ToolExecutionRecord.State.UNKNOWN;
    }

    static Map<String, Object> noStartReceipt(ToolExecutionRecord execution) {
        if (!execution.isSettled() || !"not_started".equals(execution.getExecutionStatus())
                || execution.getResult() == null || !execution.getResult().containsKey("capture")
                || execution.getResult().get("capture") != null
                || !isV3Family(execution.getReference())
                || ProviderRuntimeProtocol.isReference(execution.getReference())) {
            return null;
        }
        Map<String, Object> receipt = new LinkedHashMap<>();
        receipt.put("executionCallId", execution.getExecutionCallId());
        receipt.put("manifest", null);
        receipt.put("deliveryStatus", "committed");
        receipt.put("historyRevision", null);
        return BrokerValues.immutableMap(receipt);
    }

    static Map<String, Object> sshNoStartReceipt(RuntimeBindingRecord binding, ToolExecutionRecord execution) {
        if (!RuntimeProviderKinds.SSH_PROCESS.equals(binding.getRequest().getProvisionerKind())) {
            return null;
        }
        return noStartReceipt(execution);
    }

    /** The detached capture family: success with a manifest-less capture. */
    static boolean isDetachedCapture(Map<?, ?> result) {
        return result != null && "success".equals(result.get("executionStatus"))
                && result.get("capture") instanceof Map<?, ?> capture
                && "detached".equals(capture.get("captureStatus"))
                && capture.get("manifest") == null;
    }

    static long renewalDelayMillis(Duration duration) {
        return Math.max(1, duration.toMillis() / 3);
    }

    static boolean validAttestation(RuntimeAttestation attestation, RuntimeLease lease,
            RuntimeProvisionSeed seed, RuntimeProvisionRequest request) {
        return attestation != null
                && lease.getRuntimeInstanceId().equals(attestation.getRuntimeInstanceId())
                && seed.getGatewayIncarnation().equals(attestation.getRuntimeIncarnation())
                && lease.getLeaseId().equals(attestation.getLeaseId())
                && lease.getEpoch() == attestation.getEpoch()
                && request.getScope().equals(attestation.getScope())
                && Objects.equals(request.getStorageId(), attestation.getStorageId())
                && seed.getProvisionRequestId().equals(attestation.getProvisionRequestId());
    }

    /**
     * Close owns retirement after journal settlement. Observing its retired
     * registration as journal loss would erase the clean-stop boundary.
     */
    static boolean retirementOwns(RuntimeBindingRepository repository, RuntimeBindingRecord binding) {
        RuntimeProvisionRequest request = binding.getRequest();
        String tenantId = request.getScope().getTenantId();
        if (HarnessOwnership.sharesRuntimeSessions(request)) {
            return request.getStorageId() != null && repository.isStorageFenced(tenantId, request.getStorageId(), null);
        }
        return "session".equals(request.getScope().getIsolationClass())
                && (repository.isHarnessAdmissionClosed(tenantId, request.getIsolationKey())
                        || request.getStorageId() != null && repository.isStorageFenced(tenantId, request.getStorageId(), null));
    }

    /**
     * A retryable external-workspace provision failure keeps the binding
     * recoverable instead of blocking it: the provider may answer on retry.
     */
    static boolean retryableExternalWorkspaceProvision(
            RuntimeProvisionRequest request, Throwable cause) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)) {
            return false;
        }
        if (cause instanceof RuntimeBrokerException failure) {
            return failure.isRetryable()
                    && ("runtime_external_provider_failed".equals(failure.getCode())
                            || failure.getStatusCode() == 503 && (RuntimeProvisionFailureHandler.externalRetryable(request, failure)
                                    || "runtime_broker_provision_timeout".equals(failure.getCode())
                                    || "managed_runtime_unavailable".equals(failure.getCode())));
        }
        return cause instanceof IOException || cause instanceof TimeoutException;
    }

    /**
     * An external-workspace binding that already carries a lease and
     * attestation adopts the worker through reconciliation rather than
     * re-provisioning.
     */
    static boolean shouldReconcileExternalWorkspace(
            RuntimeProvisionRequest request,
            RuntimeBindingRecord record) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                && record.getResourceHandle() != null && record.getLease() != null
                && record.getAttestationGeneration() > 0;
    }

    /**
     * A drain claim stays valid while its binding is DRAINING, or while a
     * LOST binding still belongs to the claim that captured it.
     */
    static boolean isDrainClaimStateValid(RuntimeBindingRecord binding, boolean stoppedRecovery, boolean lostClaim) {
        return binding.getState() == RuntimeBindingRecord.State.DRAINING
                || (stoppedRecovery || lostClaim) && binding.getState() == RuntimeBindingRecord.State.LOST;
    }

    /**
     * A restart-fenced external-workspace binding may still own a live worker
     * with one stale Session row. The drain marks it drain-requested, stops
     * that worker for the persisted receipt and re-checks for unsettled rows
     * before RELEASED, so refusing here would only fence the storage holder
     * with no exit. Executions in flight still refuse: nothing can settle
     * them without their worker.
     */
    static boolean isLiveWorkerStopRecoverable(RuntimeBindingRecord claimed, boolean lost,
            RuntimeRecoveryEvidence absence, boolean activeExecutions) {
        return lost && absence == null && claimed.getDrainReceipt() == null && !activeExecutions
                && WorkspaceExecutionProfile.isExternalWorkspaceRequest(claimed.getRequest());
    }

    /**
     * The external foreground-Shell lane retires only on the worker's own drain
     * proof. A vanished sandbox or a crashed worker proves the process is gone,
     * not that its captured bytes reached the control plane, so an absence or
     * LOST observation must never release this placement's storage: recovery of
     * the original worker is the only exit.
     */
    static boolean requiresExternalShellDrainProof(RuntimeBindingRecord claimed) {
        return WorkspaceExecutionProfile.isExternalShellRequest(claimed.getRequest());
    }

    /**
     * The one answer on the external Shell lane that owes no drain proof: the
     * worker proved no process ever started, so no channel holds bytes and no
     * publication will ever finish. Fencing it would strand the record with no
     * exit — the dispatch refuses an already-UNKNOWN row, and the close keeps
     * refusing an unsettled one — while there is nothing left to move.
     *
     * <p>A started call is never exempt, whatever its capture status: only the
     * drain's own finished publication proves those bytes arrived.
     */
    static boolean externalShellNoStartAnswer(Map<?, ?> result) {
        return result != null && "not_started".equals(result.get("executionStatus"))
                && result.get("capture") == null;
    }

    /**
     * Verifies that a drain receipt matches the claimed binding's identity,
     * including the external-workspace seed/lease/handle chain.
     */
    static void verifyDrainReceiptIdentity(RuntimeBindingRecord expected, RuntimeDrainReceipt receipt) {
        if (receipt == null || !receipt.matches(expected)
                || expected.getDrainReceipt() != null && !expected.getDrainReceipt().equals(receipt)
                || RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(expected.getRequest().getProvisionerKind())
                        && (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(expected.getRequest())
                                || expected.getResourceHandle() == null || expected.getProvisionSeed() == null
                                || expected.getLease() == null || !expected.getProvisionSeed().matches(expected.getLease())
                                || !expected.getResourceHandle().equals(receipt.resourceHandle()))) {
            throw conflict("workspace_close_identity_unverified", "Original stop receipt differs");
        }
    }
}
