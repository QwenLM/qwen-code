package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.notFound;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

/** Process-local Binding and Session ownership; repositories remain authoritative. */
final class RuntimeBindingRegistry {
    private final ConcurrentMap<String, LiveBinding> liveBindings = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, CompletableFuture<BindingContext>> bindingOperations = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, CompletableFuture<SessionContext>> sessions = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, Long> observationClaims = new ConcurrentHashMap<>();
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeProvisioner provisioner;
    private final RuntimeSessionRepository sessionRepository;
    private final HarnessSessionResolver sessionResolver;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;
    private volatile Duration confirmFreshness = Duration.ZERO;
    private volatile DeploymentEvidence evidence;
    private Consumer<String> workerFailure = ignored -> {};

    synchronized DeploymentEvidence requireDeploymentEvidence(DeploymentEvidence.Scope deployment) {
        if (evidence != null) {
            throw new IllegalStateException("Runtime deployment already bound");
        }
        evidence = new DeploymentEvidence(deployment, clock);
        return evidence;
    }

    DeploymentEvidence deploymentEvidence() {
        return evidence;
    }

    void configureConfirmFreshness(Duration freshness) {
        if (freshness == null || freshness.isNegative()) {
            throw new IllegalArgumentException("confirmFreshness must be non-negative");
        }
        confirmFreshness = freshness;
    }

    boolean isConfirmFreshnessEnabled() {
        return !confirmFreshness.isZero();
    }

    boolean isDeploymentCurrent() {
        DeploymentEvidence selected = evidence;
        if (selected == null) {
            return true;
        }
        try {
            selected.requireCurrent();
            return true;
        } catch (RuntimeException denied) {
            return false;
        }
    }

    void checkDeployment() {
        DeploymentEvidence selected = evidence;
        if (selected != null) {
            selected.requireCurrent();
        }
    }

    <T> T handoffDeployment(Supplier<T> send) {
        return handoffDeployment(true, send);
    }

    <T> T handoffDeployment(boolean enforce, Supplier<T> send) {
        DeploymentEvidence selected = evidence;
        return !enforce || selected == null ? send.get() : selected.handoff(send);
    }

    void handleFailedConfirm(BindingContext context, boolean invalidate, Throwable cause) {
        if (!invalidate) {
            try {
                invalidate = !provisioner.canRetryFailedConfirm(context.lease());
            } catch (RuntimeException checkFailure) {
                cause.addSuppressed(checkFailure);
                invalidate = true;
            }
        }
        if (invalidate) {
            try {
                invalidateBinding(context.record());
            } catch (RuntimeException invalidationFailure) {
                cause.addSuppressed(invalidationFailure);
            }
        }
    }

    BindingContext admitted(BindingContext context) {
        checkDeployment();
        return context;
    }

    RuntimeBindingRegistry(RuntimeBindingRepository bindingRepository,
            RuntimeProvisioner provisioner, RuntimeSessionRepository sessionRepository,
            HarnessSessionResolver sessionResolver, String brokerOwnerId,
            Duration operationLeaseDuration, Clock clock) {
        this.bindingRepository = bindingRepository;
        this.provisioner = provisioner;
        this.sessionRepository = sessionRepository;
        this.sessionResolver = sessionResolver;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
    }

    void setWorkerFailure(Consumer<String> workerFailure) {
        this.workerFailure = workerFailure;
    }

    void workerFailed(String bindingId) {
        workerFailure.accept(bindingId);
    }

    RuntimeBindingRecord findLatestBindingByHarnessSession(
            String tenantId, String harnessSessionId, boolean readyOnly) {
        String after = null;
        RuntimeBindingRecord best = null;
        for (;;) {
            List<RuntimeBindingRecord> page = bindingRepository
                    .findByHarnessSession(tenantId, harnessSessionId, after, 100);
            if (page.isEmpty()) {
                return best;
            }
            for (RuntimeBindingRecord candidate : page) {
                if ((!readyOnly || candidate.getState() == RuntimeBindingRecord.State.READY)
                        && (best == null || candidate.getBindingId().compareTo(best.getBindingId()) > 0)) {
                    best = candidate;
                }
            }
            if (page.size() < 100) {
                return best;
            }
            after = page.get(page.size() - 1).getBindingId();
        }
    }

    RuntimeBindingRecord findChildDispatchBinding(String tenantId, String child, String promptId,
            boolean turnDispatched, boolean historical, boolean soleTurn) {
        RuntimeSessionRecord member = sessionRepository.findHistorical(tenantId, child, promptId);
        if (member == null) {
            if (!soleTurn) {
                return null;
            }
            // Older text-only children warmed a private binding without acquiring a member.
            // A workspace binding is never indexed by child, and a replacement generation
            // cannot identify the original dispatch even after its predecessor was collected.
            var privateBindings = bindingRepository.findByHarnessSession(tenantId, child, null, 2);
            if (privateBindings.size() != 1) {
                return null;
            }
            var binding = privateBindings.getFirst();
            return binding.getGeneration() == 1 && tenantId.equals(binding.getRequest().getScope().getTenantId())
                    && "session".equals(binding.getRequest().getScope().getIsolationClass())
                    && child.equals(binding.getRequest().getIsolationKey())
                    && (historical
                            ? binding.getState() != RuntimeBindingRecord.State.FAILED
                                    && binding.getState() != RuntimeBindingRecord.State.PROVISIONING
                                    && (binding.getLease() != null
                                            || binding.getAttestationGeneration() > 0)
                            : binding.getState() == RuntimeBindingRecord.State.READY)
                    ? binding : null;
        }
        if (!turnDispatched || member.getState() == RuntimeSessionRecord.State.ACQUIRING
                || member.getState() == RuntimeSessionRecord.State.FAILED) {
            return null;
        }
        var binding = bindingRepository.findById(member.getBindingId());
        var session = member.getSession();
        if (binding == null || !member.getBindingId().equals(binding.getBindingId())
                || binding.getGeneration() != member.getRuntimeGeneration()
                || !session.getScope().equals(binding.getRequest().getScope())
                || !tenantId.equals(session.getScope().getTenantId()) || !child.equals(session.getHarnessSessionId())
                || !promptId.equals(session.getRuntimeSessionId()) || !"bootstrap".equals(session.getTurnKind())
                || !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        && !child.equals(binding.getRequest().getIsolationKey())) {
            throw conflict("runtime_session_conflict", "Original child Turn Runtime identity differs");
        }
        return historical || binding.getState() == RuntimeBindingRecord.State.READY ? binding : null;
    }

    RuntimeBindingRecord recordedChildDispatchBinding(String tenant, String bindingId, long generation) {
        var binding = bindingRepository.findById(bindingId);
        if (binding == null || binding.getGeneration() != generation
                || !tenant.equals(binding.getRequest().getScope().getTenantId())
                || !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
            throw conflict("runtime_binding_changed", "Child dispatch Runtime is no longer identifiable");
        }
        return binding;
    }

    CompletionStage<RuntimeBindingRecord> selectedBinding(String harnessSessionId, String bindingId, long generation,
            RuntimeLifecycleAuthority authority) {
        return RuntimeBrokerSupport.resolveScope(sessionResolver, harnessSessionId, true, authority).thenApply(scope -> {
            RuntimeBindingRecord binding = bindingRepository.findById(bindingId);
            if (binding == null || !bindingId.equals(binding.getBindingId()) || binding.getGeneration() != generation
                    || !RuntimeBrokerSupport.provisionRequest(provisioner, scope, harnessSessionId).equals(binding.getRequest())
                    || binding.getState() != RuntimeBindingRecord.State.READY || binding.isDrainRequested()) {
                throw conflict("runtime_binding_changed", "The selected Runtime binding no longer admits this Session");
            }
            checkDeployment();
            return binding;
        });
    }

    String runtimeProvisionerKind(RuntimeSessionRecord record) {
        RuntimeBindingRecord binding = bindingRepository.findById(record.getBindingId());
        if (binding == null || binding.getGeneration() != record.getRuntimeGeneration()) {
            throw conflict("workspace_close_identity_unverified", "Original Runtime binding is unavailable");
        }
        return binding.getRequest().getProvisionerKind();
    }

    CompletableFuture<BindingContext> bindingOperation(String bindingId) {
        return bindingOperations.get(bindingId);
    }

    CompletableFuture<BindingContext> reserveBinding(String bindingId,
            CompletableFuture<BindingContext> reservation) {
        return bindingOperations.putIfAbsent(bindingId, reservation);
    }

    void finishBindingOperation(String bindingId, CompletableFuture<BindingContext> reservation) {
        bindingOperations.remove(bindingId, reservation);
    }

    CompletableFuture<SessionContext> session(String runtimeSessionId) {
        return sessions.get(runtimeSessionId);
    }

    CompletableFuture<SessionContext> registerSession(String runtimeSessionId,
            CompletableFuture<SessionContext> context) {
        return sessions.putIfAbsent(runtimeSessionId, context);
    }

    void removeSession(String runtimeSessionId, CompletableFuture<SessionContext> context) {
        sessions.remove(runtimeSessionId, context);
    }

    void removeSession(String runtimeSessionId, RuntimeBindingRecord binding) {
        CompletableFuture<SessionContext> current = sessions.get(runtimeSessionId);
        if (current != null && current.isDone() && !current.isCompletedExceptionally()
                && current.join().binding().sameIdentity(binding)) {
            sessions.remove(runtimeSessionId, current);
        }
    }

    void removeSession(String runtimeSessionId) {
        sessions.remove(runtimeSessionId);
    }

    void registerBinding(RuntimeBindingRecord record, RuntimeLease lease) {
        liveBindings.put(record.getBindingId(), new LiveBinding(record.getGeneration(), lease, null));
    }

    void registerConfirmedBinding(RuntimeBindingRecord record, RuntimeLease lease) {
        liveBindings.put(record.getBindingId(), new LiveBinding(record.getGeneration(), lease, clock.instant()));
    }

    void markConfirmed(BindingContext context) {
        Instant now = clock.instant();
        liveBindings.computeIfPresent(context.record().getBindingId(), (id, live) ->
                live.generation() == context.record().getGeneration() && sameLease(live.lease(), context.lease())
                        ? new LiveBinding(live.generation(), live.lease(), now) : live);
    }

    void forgetConfirmation(String bindingId) {
        liveBindings.computeIfPresent(bindingId, (id, live) -> new LiveBinding(live.generation(), live.lease(), null));
    }

    boolean isConfirmedFresh(RuntimeBindingRecord record, RuntimeLease lease) {
        Duration freshness = confirmFreshness;
        if (freshness.isZero()) {
            return false;
        }
        LiveBinding live = liveBindings.get(record.getBindingId());
        if (live == null || live.confirmedAt() == null || live.generation() != record.getGeneration()
                || !sameLease(live.lease(), lease) || !provisioner.isUsable(live.lease())) {
            return false;
        }
        Duration elapsed = Duration.between(live.confirmedAt(), clock.instant());
        return !elapsed.isNegative() && elapsed.compareTo(freshness) < 0;
    }

    boolean isBindingWarm(RuntimeBindingRecord record) {
        if (record == null || record.getState() != RuntimeBindingRecord.State.READY
                || record.isDrainRequested() || bindingOperation(record.getBindingId()) != null
                || !isDeploymentCurrent()) {
            return false;
        }
        BindingContext live = matchingLiveBinding(record);
        return live != null && isConfirmedFresh(record, live.lease());
    }

    boolean hasBinding(String bindingId) {
        return liveBindings.containsKey(bindingId);
    }

    void forgetBinding(String bindingId) {
        liveBindings.remove(bindingId);
    }

    void forgetBinding(RuntimeBindingRecord binding) {
        if (binding == null) {
            return;
        }
        liveBindings.remove(binding.getBindingId());
        if (!binding.isActive()) {
            provisioner.forgetPlacement(binding);
        }
    }

    void cancelPendingOperations() {
        bindingOperations.values().forEach(future -> future.cancel(false));
        sessions.values().forEach(future -> future.cancel(false));
    }

    BindingContext matchingLiveBinding(RuntimeBindingRecord record) {
        LiveBinding live = liveBindings.get(record.getBindingId());
        return live != null && live.generation() == record.getGeneration()
                && record.getLease() != null
                && sameLease(live.lease(), record.getLease())
                        ? new BindingContext(record, live.lease()) : null;
    }

    boolean isLiveBinding(RuntimeBindingRecord record) {
        return matchingLiveBinding(record) != null;
    }

    BindingContext requireLiveBinding(RuntimeBindingRecord record) {
        BindingContext live = matchingLiveBinding(record);
        if (live == null) {
            throw unavailable("runtime_reconciliation_required",
                    "persisted Runtime readiness requires adoption or "
                            + "reconciliation in this Broker process");
        }
        return live;
    }

    BindingContext requireLiveBindingForUse(RuntimeBindingRecord record) {
        checkDeployment();
        return requireLiveBinding(record);
    }

    void requireExtensionAccess(boolean recovery, RuntimeProvisionRequest request,
            RuntimeScope scope, String harnessId) {
        if (recovery) {
            bindingRepository.requireHarnessRecovery(request, scope, harnessId, null);
        } else {
            checkDeployment();
            bindingRepository.requireHarnessAdmission(request, scope, harnessId, null);
        }
    }

    CompletionStage<SessionContext> requireSession(
            String harnessSessionId, String runtimeSessionId) {
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        CompletableFuture<SessionContext> context = sessions.get(runtimeId);
        if (context == null) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(404,
                    "runtime_session_not_found",
                    "Runtime Session is not active in this Broker process", false));
        }
        return context.thenApply(value -> {
            if (!value.session().getHarnessSessionId().equals(harnessId)) {
                throw new RuntimeBrokerException(409, "runtime_session_conflict",
                        "Runtime Session belongs to another Harness Session", false);
            }
            return value;
        });
    }

    /**
     * An execution permanently points at the binding generation it was
     * dispatched to. Once that generation is retired, replaced, or gone, no
     * Runtime can answer for it, so polling must stop rather than retry.
     */
    void requireAnswerableBinding(ToolExecutionRecord record) {
        RuntimeBindingRecord binding = bindingRepository.findById(
                record.getBindingId());
        if (binding == null
                || binding.getGeneration() != record.getRuntimeGeneration()
                || (binding.getState() != RuntimeBindingRecord.State.READY
                        && binding.getState()
                                != RuntimeBindingRecord.State.DRAINING)) {
            throw evidenceUnavailable();
        }
    }

    void invalidateBinding(RuntimeBindingRecord record) {
        liveBindings.remove(record.getBindingId());
        RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                record.getBindingId(), brokerOwnerId, operationLeaseDuration);
        if (claimed != null) {
            try {
                if (claimed.getState() == RuntimeBindingRecord.State.READY) {
                    bindingRepository.compareAndSet(claimed, claimed.withState(
                            RuntimeBindingRecord.State.LOST, claimed.getLease(), clock.instant()));
                }
            } finally {
                releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            }
        }
    }

    <T> CompletionStage<T> dispatchControl(RuntimeBindingRecord binding,
            Supplier<CompletionStage<T>> dispatch) {
        Runnable release = bindingRepository.beginControlDispatch(binding);
        CompletionStage<T> stage;
        try {
            stage = dispatch.get();
            if (stage == null) {
                throw new IllegalStateException("operation returned no CompletionStage");
            }
        } catch (RuntimeException | Error failure) {
            release.run();
            if (failure instanceof RuntimeBrokerException refusal
                    && "runtime_deployment_evidence_required".equals(refusal.getCode())) {
                throw refusal;
            }
            return CompletableFuture.failedFuture(failure);
        }
        // A failed exchange (including timeout or cancellation) cannot prove the Worker stopped.
        return stage.thenApply(result -> {
            release.run();
            return result;
        });
    }

    void requireUsableLease(SessionContext context) {
        if (!provisioner.isUsable(context.lease())) {
            invalidateBinding(context.binding());
            throw unavailable("runtime_provision_failed",
                    "Managed Runtime process is not alive.");
        }
    }

    /** Marks a claim whose operation only observes the Worker, so close() may free it at any point. */
    void trackObservationClaim(RuntimeBindingRecord claimed) {
        observationClaims.put(claimed.getBindingId(), claimed.getOperationGeneration());
    }

    /** The operation may change the Worker from here on, so close() must leave its claim to lapse. */
    void untrackObservationClaim(String bindingId) {
        observationClaims.remove(bindingId);
    }

    void releaseObservationClaims() {
        for (var claim : observationClaims.entrySet()) {
            try {
                bindingRepository.releaseOperation(claim.getKey(), brokerOwnerId, claim.getValue());
            } catch (RuntimeException ignored) {
                // An unreachable database must not hold up shutdown once per claim; the rest lapse.
                return;
            }
        }
    }

    void releaseOperationQuietly(String bindingId,
            long operationGeneration) {
        observationClaims.remove(bindingId, operationGeneration);
        try {
            bindingRepository.releaseOperation(bindingId, brokerOwnerId,
                    operationGeneration);
        } catch (RuntimeException ignored) {
            // The claim lapses on its own when the release cannot be written.
        }
    }

    static boolean sameLease(RuntimeLease left,
            RuntimeLease right) {
        return left.getRuntimeInstanceId().equals(
                right.getRuntimeInstanceId())
                && left.getEndpoint().equals(right.getEndpoint())
                && left.getToken().equals(right.getToken())
                && left.getLeaseId().equals(right.getLeaseId())
                && left.getEpoch() == right.getEpoch();
    }

    static RuntimeBrokerException evidenceUnavailable() {
        return new RuntimeBrokerException(409,
                "runtime_execution_evidence_unavailable",
                "The original Runtime generation cannot answer for this "
                        + "execution", false);
    }

    private static RuntimeBrokerException unavailable(String code, String message) {
        return new RuntimeBrokerException(503, code, message, true);
    }

    private record LiveBinding(long generation, RuntimeLease lease, Instant confirmedAt) {
    }

    record BindingContext(RuntimeBindingRecord record,
            RuntimeLease lease) {
    }

    static final class SessionContext {
        // One guard for the state below and every context.lock() region at
        // the callers. Like them it must not pin a virtual-thread carrier
        // when a repository call inside the guard blocks (JDK 21). Getters
        // are called only inside a caller's lock() region; the writers also
        // run from completion callbacks, so they take the guard themselves.
        private final ReentrantLock guard = new ReentrantLock();
        private final RuntimeSession session;
        private final RuntimeBindingRecord binding;
        private final RuntimeLease lease;
        // The background process rows this Broker admitted for the Session,
        // until each settles — the release sweep asks exactly these owners.
        private final Set<String> backgroundProcesses = new LinkedHashSet<>();
        private int activeControls;
        private CompletableFuture<Boolean> release;
        // One release attempt at a time per context: the sweep's controls
        // belong to whoever holds this, so a concurrent caller joins it
        // instead of sweeping against it and reading its own attempts busy.
        private CompletableFuture<Boolean> releaseAttempt;

        SessionContext(RuntimeSession session, RuntimeBindingRecord binding,
                RuntimeLease lease) {
            this.session = session;
            this.binding = binding;
            this.lease = lease;
        }

        void lock() {
            guard.lock();
        }

        void unlock() {
            guard.unlock();
        }

        RuntimeSession session() {
            return session;
        }

        RuntimeBindingRecord binding() {
            return binding;
        }

        RuntimeLease lease() {
            return lease;
        }

        Set<String> backgroundProcesses() {
            return backgroundProcesses;
        }

        void beginControl() {
            lock();
            try {
                activeControls++;
            } finally {
                unlock();
            }
        }

        void endControl() {
            lock();
            try {
                activeControls--;
            } finally {
                unlock();
            }
        }

        boolean hasActiveControl() {
            return activeControls > 0;
        }

        CompletableFuture<Boolean> release() {
            return release;
        }

        void release(CompletableFuture<Boolean> next) {
            lock();
            try {
                release = next;
            } finally {
                unlock();
            }
        }

        void clearRelease(CompletableFuture<Boolean> expected) {
            lock();
            try {
                if (release == expected) {
                    release = null;
                }
            } finally {
                unlock();
            }
        }

        CompletableFuture<Boolean> releaseAttempt() {
            return releaseAttempt;
        }

        void releaseAttempt(CompletableFuture<Boolean> next) {
            lock();
            try {
                releaseAttempt = next;
            } finally {
                unlock();
            }
        }
    }

    CompletionStage<SessionContext> requireReadySession(
            String harnessSessionId, String runtimeSessionId) {
        return requireSession(harnessSessionId, runtimeSessionId)
                .thenApply(value -> {
                    requireReadySessionRecord(value);
                    return value;
                });
    }

    RuntimeSessionRecord requireAcquireSessionRecord(SessionContext context) {
        checkDeployment();
        return requireReadySessionRecord(context);
    }

    RuntimeSessionRecord requireReadySessionRecord(
            SessionContext context) {
        RuntimeSessionRecord record = sessionRepository.findById(
                context.session().getScope(),
                context.session().getRuntimeSessionId());
        if (record == null) {
            throw notFound("runtime_session_not_found",
                    "Runtime Session was not found");
        }
        RuntimeBindingRecord parent = bindingRepository.findById(record.getBindingId());
        if (parent != null && !parent.isActive()) {
            forgetBinding(parent);
        }
        if (parent == null || parent.getGeneration() != record.getRuntimeGeneration()
                || parent.getState() != RuntimeBindingRecord.State.READY
                        && parent.getState() != RuntimeBindingRecord.State.DRAINING) {
            throw conflict("runtime_admission_closed", "Runtime generation is no longer live");
        }
        if (!record.getBindingId().equals(context.binding().getBindingId())
                || record.getRuntimeGeneration() != context.binding().getGeneration()
                || record.getState() != RuntimeSessionRecord.State.READY) {
            throw conflict("runtime_session_not_ready",
                    "Runtime Session is not ready");
        }
        return record;
    }

    CompletionStage<RuntimeSessionRecord> persistedSession(
            String harnessSessionId, String runtimeSessionId) {
        return mapFailure(safeStage(() -> sessionResolver.resolveTenant(harnessSessionId)),
                "runtime_scope_resolution_failed", "Runtime scope resolution failed").thenCompose(tenant -> {
                    RuntimeSessionRecord record = sessionRepository.findHistorical(tenant, harnessSessionId, runtimeSessionId);
                    if (record == null) {
                        throw notFound("runtime_session_not_found",
                                "Runtime Session was not found");
                    }
                    if (!record.getSession().getHarnessSessionId().equals(
                            harnessSessionId)) {
                        throw conflict("runtime_session_conflict",
                                "Runtime Session belongs to another Harness Session");
                    }
                    var parent = bindingRepository.findById(record.getBindingId());
                    if (parent == null || parent.getGeneration() != record.getRuntimeGeneration()
                            || !parent.getRequest().getScope().equals(record.getSession().getScope())) {
                        throw conflict("runtime_session_conflict", "Historical Runtime parent differs");
                    }
                    if (!parent.getRequest().isManagedContext()) {
                        return RuntimeBrokerSupport.resolveScope(sessionResolver, harnessSessionId, false, null).thenApply(scope -> {
                            if (!scope.equals(record.getSession().getScope())) {
                                throw notFound("runtime_session_not_found", "Runtime Session was not found");
                            }
                            return record;
                        });
                    }
                    return CompletableFuture.completedFuture(record);
                });
    }
}
