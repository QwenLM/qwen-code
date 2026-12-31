package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.PullableRun;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.PullerClaim;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageBatchRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageOutcome;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StagedDeliveries;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.immutableMap;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.notFound;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireSameSession;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/**
 * Coordinates Phase 3b durable session adoption, publisher detach, staged
 * delivery queries/acknowledgements, and per-binding single-puller background
 * observation staging.
 */
final class RuntimeObservationCoordinator {
    private static final int DEFAULT_MAX_ENTRIES = 64;
    private static final long REATTACH_PAUSE_MILLIS = 15_000L;
    private static final long UNPROVEN_LOSS_PAUSE_MILLIS = 15_000L;

    private enum SessionLookup {
        OBSERVATION, REQUEST, CLAIMED_MOUNT
    }

    private final HarnessSessionResolver sessionResolver;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingProvisioning bindingProvisioning;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final RuntimeProvisioner provisioner;
    private final RuntimeTransport transport;
    private final RuntimeExecutionRecovery executionRecovery;
    private final ExternalBackgroundRuns externalRuns;
    private final String brokerOwnerId;
    private final Clock clock;
    private final AtomicBoolean closed;
    private final ScheduledExecutorService pullerExecutor;
    private final Map<String, PullerClaim> activeClaims = new ConcurrentHashMap<>();
    private final Map<String, RunPullState> runStates = new ConcurrentHashMap<>();
    private final Map<String, Long> reattachAfterMs = new ConcurrentHashMap<>();

    private volatile RuntimeStageStore stageStore = RuntimeStageStore.NOOP;
    private volatile Duration claimDuration = Duration.ofSeconds(30);
    private volatile Duration scanInterval = Duration.ofSeconds(1);
    private volatile int pullWaitMs = 2_000;
    private volatile long attachedCooldownMs = 1_500L;
    private ScheduledFuture<?> scanTask;

    RuntimeObservationCoordinator(
            HarnessSessionResolver sessionResolver,
            RuntimeBindingRegistry bindingRegistry,
            RuntimeBindingProvisioning bindingProvisioning,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            RuntimeProvisioner provisioner,
            RuntimeTransport transport,
            RuntimeExecutionRecovery executionRecovery,
            ExternalBackgroundRuns externalRuns,
            String brokerOwnerId,
            Clock clock,
            AtomicBoolean closed) {
        this.sessionResolver = sessionResolver;
        this.bindingRegistry = bindingRegistry;
        this.bindingProvisioning = bindingProvisioning;
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.provisioner = provisioner;
        this.transport = transport;
        this.executionRecovery = executionRecovery;
        this.externalRuns = externalRuns;
        externalRuns.setPullNow(this::kick);
        this.brokerOwnerId = brokerOwnerId;
        this.clock = clock;
        this.closed = closed;
        ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(
                1,
                runnable -> {
                    Thread thread = new Thread(runnable, "qwen-runtime-observation-puller");
                    thread.setDaemon(true);
                    return thread;
                });
        executor.setRemoveOnCancelPolicy(true);
        this.pullerExecutor = executor;
    }

    synchronized void configureStageStore(
            RuntimeStageStore store,
            Duration claimLease,
            Duration pollScanInterval,
            int longPollWaitMs,
            long attachedPauseMs) {
        this.stageStore = store == null ? RuntimeStageStore.NOOP : store;
        if (claimLease != null) {
            this.claimDuration = claimLease;
        }
        if (pollScanInterval != null) {
            this.scanInterval = pollScanInterval;
        }
        if (longPollWaitMs >= 0) {
            this.pullWaitMs = longPollWaitMs;
        }
        if (attachedPauseMs >= 0) {
            this.attachedCooldownMs = attachedPauseMs;
        }
        if (scanTask != null) {
            scanTask.cancel(false);
            scanTask = null;
        }
        if (this.stageStore != RuntimeStageStore.NOOP && !closed.get()) {
            externalRuns.enable();
            long delayMs = Math.max(25L, this.scanInterval.toMillis());
            scanTask = pullerExecutor.scheduleWithFixedDelay(
                    this::safeScanAndDrive, delayMs, delayMs, TimeUnit.MILLISECONDS);
        }
    }

    void kick() {
        if (stageStore == RuntimeStageStore.NOOP || closed.get()) {
            return;
        }
        pullerExecutor.execute(() -> {
            for (RunPullState state : runStates.values()) {
                state.pauseUntilMs = 0L;
            }
            safeScanAndDrive();
        });
    }

    CompletionStage<Void> runScanOnce() {
        CompletableFuture<Void> done = new CompletableFuture<>();
        pullerExecutor.execute(() -> {
            try {
                for (RunPullState state : runStates.values()) {
                    state.pauseUntilMs = 0L;
                }
                scanAndDrive();
                done.complete(null);
            } catch (Throwable error) {
                done.completeExceptionally(error);
            }
        });
        return done;
    }

    CompletionStage<SessionContext> requireOrAdoptReadySession(
            String harnessSessionId, String runtimeSessionId) {
        return resolveReadySession(harnessSessionId, runtimeSessionId, SessionLookup.OBSERVATION);
    }

    CompletionStage<SessionContext> requireRequestSession(
            String harnessSessionId, String runtimeSessionId) {
        return resolveReadySession(harnessSessionId, runtimeSessionId, SessionLookup.REQUEST);
    }

    CompletionStage<SessionContext> requireOrAdoptClaimedMount(
            String harnessSessionId, String runtimeSessionId) {
        return resolveReadySession(harnessSessionId, runtimeSessionId, SessionLookup.CLAIMED_MOUNT);
    }

    private CompletionStage<SessionContext> resolveReadySession(
            String harnessSessionId, String runtimeSessionId, SessionLookup lookup) {
        boolean observation = lookup != SessionLookup.REQUEST;
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId");
        if (bindingRegistry.session(runtimeId) != null) {
            return bindingRegistry.requireReadySession(harnessId, runtimeId);
        }
        Executor inCaller = bindingProvisioning.tracing().tracer().inCurrentContext();
        return bindingRegistry.persistedSession(harnessId, runtimeId)
                .thenComposeAsync(saved -> {
                    RuntimeBindingRecord binding = bindingRepository.findById(saved.getBindingId());
                    if (!observation && !isExternalRequestBinding(binding)) {
                        throw notFound("runtime_session_not_found",
                                "Runtime Session is not active in this Broker process");
                    }
                    if (saved.getState() != RuntimeSessionRecord.State.READY) {
                        // A lost terminal release reply can leave a mount handback owed by the old caller.
                        if (lookup == SessionLookup.CLAIMED_MOUNT && saved.getState() == RuntimeSessionRecord.State.RELEASED) {
                            throw unavailable("runtime_reconciliation_required", "Original Runtime Session was already released");
                        }
                        throw conflict("runtime_session_not_ready", "Runtime Session is not ready");
                    }
                    if (binding == null || binding.getGeneration() != saved.getRuntimeGeneration()
                            || (binding.getState() != RuntimeBindingRecord.State.READY
                                    && binding.getState() != RuntimeBindingRecord.State.DRAINING)) {
                        throw conflict("runtime_admission_closed", "Runtime generation is no longer live");
                    }
                    return adoptBindingAndSession(saved, binding, observation);
                }, inCaller)
                .thenComposeAsync(ignored -> bindingRegistry.requireReadySession(harnessId, runtimeId), inCaller);
    }

    static boolean isExternalRequestBinding(RuntimeBindingRecord binding) {
        if (binding == null) {
            return false;
        }
        RuntimeProvisionRequest request = binding.getRequest();
        if (WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)) {
            return true;
        }
        return RuntimeProviderKinds.EXTERNAL_SCRATCH.equals(request.getProvisionerKind())
                && !request.isManagedContext()
                && "session".equals(request.getScope().getIsolationClass());
    }

    CompletionStage<SessionContext> adoptExternalRelease(RuntimeSessionRecord saved, RuntimeBindingRecord binding) {
        // The binding must be locally attested before the release path can use it.
        return adoptBindingAndSession(saved, binding, false);
    }

    private CompletionStage<SessionContext> adoptBindingAndSession(
            RuntimeSessionRecord saved, RuntimeBindingRecord binding, boolean scanExecutions) {
        return bindingProvisioning.tracing().traceLifecycle("managed_agent.runtime.adopt", binding, () -> {
            Executor inAdopt = bindingProvisioning.tracing().tracer().inCurrentContext();
            return ensureLiveBinding(binding)
                    .thenComposeAsync(live -> adoptSession(saved, live, scanExecutions), inAdopt);
        });
    }

    CompletionStage<Map<String, Object>> installPublisher(
            String harnessSessionId,
            String runtimeSessionId,
            Map<String, Object> publisher,
            Long writerGeneration) {
        requireOpen(closed);
        Map<String, Object> descriptor = immutableMap(publisher, "publisher");
        CompletionStage<SessionContext> sessionStage = writerGeneration != null
                ? requireOrAdoptReadySession(harnessSessionId, runtimeSessionId)
                : requireRequestSession(harnessSessionId, runtimeSessionId);
        return sessionStage.thenCompose(context -> {
            context.lock();
            try {
                bindingRegistry.requireReadySessionRecord(context);
                context.beginControl();
            } finally {
                context.unlock();
            }
            return safeStage(() -> {
                bindingRegistry.requireUsableLease(context);
                return bindingRegistry.handoffDeployment(() -> transport.installPublisher(
                        context.lease(), context.session(), descriptor, writerGeneration));
            }).thenApply(workerResponse -> {
                kick();
                Map<String, Object> response = new LinkedHashMap<>();
                response.put("installed", true);
                response.put("bindingGeneration", Long.toString(context.binding().getGeneration()));
                if (workerResponse != null && workerResponse.get("observation") != null) {
                    response.put("observation", workerResponse.get("observation"));
                }
                if (workerResponse != null && workerResponse.get("observedRuns") != null) {
                    response.put("observedRuns", workerResponse.get("observedRuns"));
                }
                return response;
            }).whenComplete((ignored, error) -> context.endControl());
        });
    }

    CompletionStage<Void> detachPublisher(
            String harnessSessionId,
            String runtimeSessionId,
            Long writerGeneration,
            Map<String, Long> appliedThrough) {
        requireOpen(closed);
        if (writerGeneration != null && writerGeneration < 1) {
            throw new IllegalArgumentException("writerGeneration must be positive");
        }
        return requireOrAdoptReadySession(harnessSessionId, runtimeSessionId)
                .<Void>thenCompose(context -> {
                    if (writerGeneration != null && appliedThrough != null && !appliedThrough.isEmpty()) {
                        stageStore.acknowledgeOnDetach(
                                context.session().getScope().getTenantId(),
                                harnessSessionId,
                                writerGeneration,
                                appliedThrough);
                    }
                    bindingRegistry.requireUsableLease(context);
                    return mapFailure(
                            safeStage(() -> transport.detachPublisher(
                                    context.lease(), context.session(), writerGeneration)),
                            "runtime_publisher_detach_failed",
                            "Shell publisher detach failed");
                })
                .whenComplete((ignored, error) -> {
                    if (error == null) {
                        kick();
                    }
                });
    }

    CompletionStage<StagedDeliveries> listStagedDeliveries(
            String harnessSessionId, String writerId, long writerGeneration, RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        String sessionId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        String validWriter = BrokerValues.requireId(writerId, "writerId");
        if (writerGeneration < 1) {
            throw new IllegalArgumentException("writerGeneration must be positive");
        }
        return stagedDeliveryTenant(sessionId, authority)
                .thenApply(tenantId -> {
                    // Read first: whatever was staged for these runs is then among the entries.
                    List<String> givenUp = stageStore.listGivenUpRuns(tenantId, sessionId);
                    return new StagedDeliveries(stageStore.listStagedDeliveries(
                            tenantId, sessionId, validWriter, writerGeneration), givenUp);
                });
    }

    CompletionStage<Void> acknowledgeStagedDeliveries(
            String harnessSessionId,
            String writerId,
            long writerGeneration,
            String executionCallId,
            long throughSeq,
            RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        String sessionId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        String validWriter = BrokerValues.requireId(writerId, "writerId");
        String validCallId = BrokerValues.requireId(executionCallId, "executionCallId");
        if (writerGeneration < 1 || throughSeq < 0) {
            throw new IllegalArgumentException("writerGeneration and throughSeq must be valid");
        }
        return stagedDeliveryTenant(sessionId, authority)
                .thenAccept(tenantId -> {
                    stageStore.acknowledgeStagedDeliveries(
                            tenantId, sessionId, validWriter, writerGeneration, validCallId, throughSeq);
                    kick();
                });
    }

    /** A Harness that is closing the Session sends its lifecycle claim, which must be the current one. */
    private CompletionStage<String> stagedDeliveryTenant(String sessionId, RuntimeLifecycleAuthority authority) {
        return mapFailure(
                safeStage(() -> sessionResolver.resolveTenant(sessionId)),
                "runtime_scope_resolution_failed",
                "Runtime scope resolution failed").thenApply(tenantId -> {
                    if (authority != null) {
                        bindingRepository.requireHarnessCleanup(tenantId, sessionId, authority);
                    }
                    return tenantId;
                });
    }

    void close() {
        if (scanTask != null) {
            scanTask.cancel(false);
        }
        for (PullerClaim claim : new ArrayList<>(activeClaims.values())) {
            try {
                stageStore.releaseBindingPuller(claim);
            } catch (RuntimeException ignored) {
                /* best-effort shutdown release */
            }
        }
        activeClaims.clear();
        runStates.clear();
        pullerExecutor.shutdownNow();
    }

    private CompletionStage<BindingContext> ensureLiveBinding(RuntimeBindingRecord binding) {
        BindingContext existing = bindingRegistry.matchingLiveBinding(binding);
        if (existing != null) {
            return CompletableFuture.completedFuture(existing);
        }
        if (binding.getRequest().requiresDurableIdentity()) {
            return bindingProvisioning.recoverBinding(binding.getBindingId(), binding.getGeneration(), true)
                    .thenApply(recovered -> {
                        BindingContext live = bindingRegistry.matchingLiveBinding(recovered);
                        if (live == null) {
                            throw unavailable(
                                    "runtime_reconciliation_required",
                                    "Recovered Runtime binding has no usable lease");
                        }
                        return live;
                    });
        }
        RuntimeLease lease = binding.getLease();
        if (lease != null && provisioner.isUsable(lease)) {
            bindingRegistry.registerBinding(binding, lease);
            return CompletableFuture.completedFuture(new BindingContext(binding, lease));
        }
        return CompletableFuture.failedFuture(unavailable(
                "runtime_reconciliation_required",
                "Runtime binding lease is unavailable in this Broker process"));
    }

    private CompletionStage<SessionContext> adoptSession(
            RuntimeSessionRecord saved, BindingContext live, boolean scanExecutions) {
        CompletableFuture<SessionContext> adopted = new CompletableFuture<>();
        CompletableFuture<SessionContext> existing = bindingRegistry.registerSession(
                saved.getRuntimeSessionId(), adopted);
        if (existing != null) {
            return existing.thenApply(context -> {
                requireSameSession(context.session(), saved.getSession());
                if (!context.binding().sameIdentity(live.record())) {
                    throw conflict("runtime_session_conflict", "Runtime Session binding differs");
                }
                return context;
            });
        }
        SessionContext context = new SessionContext(saved.getSession(), live.record(), live.lease());
        if (!scanExecutions) {
            // A routine request attaches a route; dispatch and reconciliation still own execution state.
            adopted.complete(context);
            return adopted;
        }
        safeStage(() -> executionRecovery.scanExecutions(context, saved, null))
                .whenComplete((scanned, error) -> {
                    if (error == null) {
                        adopted.complete(scanned);
                    } else {
                        bindingRegistry.removeSession(saved.getRuntimeSessionId(), adopted);
                        adopted.completeExceptionally(unwrap(error));
                    }
                });
        return adopted;
    }

    private void safeScanAndDrive() {
        if (closed.get() || stageStore == RuntimeStageStore.NOOP) {
            return;
        }
        try {
            scanAndDrive();
        } catch (RuntimeException ignored) {
            /* transient repository/transport scan errors retry on next tick */
        }
    }

    private void scanAndDrive() {
        List<PullableRun> runs = stageStore.findPullableRuns();
        Map<String, List<PullableRun>> byBinding = new LinkedHashMap<>();
        Set<String> activeCallIds = new HashSet<>();
        for (PullableRun run : runs) {
            String key = bindingKey(run.bindingId(), run.runtimeGeneration());
            byBinding.computeIfAbsent(key, ignored -> new ArrayList<>()).add(run);
            activeCallIds.add(run.executionCallId());
        }

        for (String callId : new ArrayList<>(runStates.keySet())) {
            RunPullState state = runStates.get(callId);
            if (!activeCallIds.contains(callId) && state != null && !state.inFlight) {
                runStates.remove(callId);
            }
        }

        for (Map.Entry<String, PullerClaim> entry : new ArrayList<>(activeClaims.entrySet())) {
            String key = entry.getKey();
            PullerClaim claim = entry.getValue();
            if (!byBinding.containsKey(key) && !hasInFlightForBinding(key)) {
                activeClaims.remove(key, claim);
                stageStore.releaseBindingPuller(claim);
            }
        }

        reattachAfterMs.keySet().retainAll(byBinding.keySet());

        long nowMs = clock.millis();
        for (Map.Entry<String, List<PullableRun>> group : byBinding.entrySet()) {
            String key = group.getKey();
            PullableRun sample = group.getValue().getFirst();
            // Usability is local to this replica: claim only a binding whose
            // lease it can use, or it locks out the replica that can.
            RuntimeBindingRecord binding = bindingRepository.findById(sample.bindingId());
            if (binding == null || binding.getGeneration() != sample.runtimeGeneration()
                    || binding.getState() != RuntimeBindingRecord.State.READY
                    || binding.getLease() == null) {
                continue;
            }
            if (!provisioner.isUsable(binding.getLease())) {
                if (ExternalBackgroundRuns.owns(binding)) {
                    reattach(key, binding, nowMs);
                }
                continue;
            }
            PullerClaim claim = ensureBindingClaim(key, sample.bindingId(), sample.runtimeGeneration());
            if (claim == null) {
                continue;
            }
            for (PullableRun run : group.getValue()) {
                RunPullState state = runStates.computeIfAbsent(
                        run.executionCallId(),
                        id -> new RunPullState(key, stageStore.highestStagedSequence(id),
                                ExternalBackgroundRuns.owns(binding)));
                if (state.inFlight || nowMs < state.pauseUntilMs) {
                    continue;
                }
                if (stageStore.isSessionAtHardCap(run.tenantId(), run.harnessSessionId())) {
                    continue;
                }
                driveRun(claim, binding.getLease(), run, state);
            }
        }
    }

    /**
     * A new Broker process holds no route to an external Worker until a request needs one. Its background runs go on
     * without a request, so the puller attaches to the Worker itself. The claim comes first: while another replica
     * pulls, this one stays away.
     */
    private void reattach(String key, RuntimeBindingRecord binding, long nowMs) {
        if (nowMs < reattachAfterMs.getOrDefault(key, 0L)) {
            return;
        }
        PullerClaim claim = ensureBindingClaim(key, binding.getBindingId(), binding.getGeneration());
        if (claim == null) {
            return;
        }
        reattachAfterMs.put(key, nowMs + REATTACH_PAUSE_MILLIS);
        safeStage(() -> ensureLiveBinding(binding)).whenCompleteAsync((live, error) -> {
            if (error == null) {
                return;
            }
            if (activeClaims.remove(key, claim)) {
                stageStore.releaseBindingPuller(claim);
            }
            bindingRegistry.workerFailed(binding.getBindingId());
        }, pullerExecutor);
    }

    private void giveUp(PullerClaim claim, RuntimeLease lease, PullableRun run, RunPullState state) {
        state.inFlight = true;
        externalRuns.giveUp(stageStore, claim, lease, run, pullerExecutor).whenCompleteAsync((asked, error) -> {
            state.inFlight = false;
            state.pauseUntilMs = clock.millis()
                    + (Boolean.FALSE.equals(asked) ? attachedCooldownMs : UNPROVEN_LOSS_PAUSE_MILLIS);
        }, pullerExecutor);
    }

    private boolean hasInFlightForBinding(String key) {
        for (RunPullState state : runStates.values()) {
            if (key.equals(state.bindingKey) && state.inFlight) {
                return true;
            }
        }
        return false;
    }

    private PullerClaim ensureBindingClaim(String key, String bindingId, long generation) {
        PullerClaim current = activeClaims.get(key);
        Instant now = clock.instant();
        if (current != null) {
            Duration remaining = Duration.between(now, current.leaseUntil());
            if (remaining.compareTo(claimDuration.dividedBy(2)) > 0) {
                return current;
            }
            PullerClaim renewed = stageStore.renewBindingPuller(current, claimDuration);
            if (renewed != null) {
                activeClaims.put(key, renewed);
                return renewed;
            }
            activeClaims.remove(key, current);
        }
        PullerClaim claimed = stageStore.claimBindingPuller(
                bindingId, generation, brokerOwnerId, claimDuration);
        if (claimed != null) {
            activeClaims.put(key, claimed);
        }
        return claimed;
    }

    @SuppressWarnings("unchecked")
    private void driveRun(
            PullerClaim claim,
            RuntimeLease lease,
            PullableRun run,
            RunPullState state) {
        if (closed.get()) {
            return;
        }
        state.inFlight = true;
        long sentAck = state.pendingAck;
        pull(lease, run, state.afterSeq, sentAck, pullWaitMs, DEFAULT_MAX_ENTRIES)
                .whenCompleteAsync((response, error) -> {
                    state.inFlight = false;
                    if (closed.get()) {
                        return;
                    }
                    if (error != null || response == null) {
                        state.pauseUntilMs = clock.millis() + attachedCooldownMs;
                        if (state.external) {
                            // Without a request, nobody else notices that the container is gone.
                            bindingRegistry.workerFailed(run.bindingId());
                        }
                        return;
                    }
                    if (sentAck > state.ackedOnWorker) {
                        state.ackedOnWorker = sentAck;
                    }
                    String status = String.valueOf(response.get("status"));
                    if ("missing".equals(status) && state.external) {
                        giveUp(claim, lease, run, state);
                        return;
                    }
                    if ("attached".equals(status) || "missing".equals(status)) {
                        state.pauseUntilMs = clock.millis() + attachedCooldownMs;
                        return;
                    }
                    if ("superseded".equals(status)) {
                        return;
                    }
                    Object rawEntries = response.get("entries");
                    List<Map<String, Object>> entries = rawEntries instanceof List<?> list
                            ? (List<Map<String, Object>>) list : List.of();
                    boolean closedOnWorker = Boolean.TRUE.equals(response.get("closed"));
                    if (entries.isEmpty()) {
                        if (!closedOnWorker) {
                            PullerClaim refreshed = ensureBindingClaim(
                                    state.bindingKey, run.bindingId(), run.runtimeGeneration());
                            if (refreshed != null && !stageStore.isSessionAtHardCap(
                                    run.tenantId(), run.harnessSessionId())) {
                                driveRun(refreshed, lease, run, state);
                            }
                        } else {
                            state.pauseUntilMs = clock.millis() + attachedCooldownMs;
                        }
                        return;
                    }
                    PullerClaim active = ensureBindingClaim(
                            state.bindingKey, run.bindingId(), run.runtimeGeneration());
                    if (active == null) {
                        return;
                    }
                    StageOutcome outcome = stageStore.stageBatch(new StageBatchRequest(
                            active,
                            run.tenantId(),
                            run.workspaceId(),
                            run.harnessSessionId(),
                            run.executionCallId(),
                            entries));
                    if (!outcome.committed()) {
                        activeClaims.remove(state.bindingKey, active);
                        return;
                    }
                    if (outcome.stagedThrough() > state.afterSeq) {
                        state.afterSeq = outcome.stagedThrough();
                        state.pendingAck = outcome.stagedThrough();
                    }
                    if (outcome.terminalSettled() || closedOnWorker) {
                        long finalAck = state.pendingAck;
                        pull(lease, run, state.afterSeq, finalAck, 0, 1)
                                .whenCompleteAsync((ackRes, ackErr) -> {
                                    if (ackErr == null) {
                                        state.ackedOnWorker = finalAck;
                                    }
                                    runStates.remove(run.executionCallId(), state);
                                }, pullerExecutor);
                        return;
                    }
                    if (!outcome.hardCapReached()) {
                        driveRun(active, lease, run, state);
                    } else if (state.pendingAck > state.ackedOnWorker) {
                        long capAck = state.pendingAck;
                        pull(lease, run, state.afterSeq, capAck, 0, 1)
                                .whenCompleteAsync((ackRes, ackErr) -> {
                                    if (ackErr == null && capAck > state.ackedOnWorker) {
                                        state.ackedOnWorker = capAck;
                                    }
                                }, pullerExecutor);
                    }
                }, pullerExecutor);
    }

    /**
     * Pulls background observations from the worker. Idle empty polls,
     * empty final acks, and attached/missing/superseded cooldown ticks emit no
     * spans so long-lived background processes do not flood the trace backend;
     * meaningful polls (entries delivered or pull failure) emit a single root
     * span linked back to the originating execution's admission trace.
     */
    private CompletionStage<Map<String, Object>> pull(RuntimeLease lease, PullableRun run,
            long afterSeq, long ackThrough, int waitMs, int maxEntries) {
        long startedAt = System.nanoTime();
        CompletionStage<Map<String, Object>> pulled = safeStage(() -> transport.pullObservations(
                lease, run.executionCallId(), afterSeq, ackThrough, waitMs, maxEntries));
        return pulled.whenComplete((response, error) -> {
            int entryCount = response != null && response.get("entries") instanceof List<?> entries
                    ? entries.size() : 0;
            if (error == null && entryCount == 0) {
                return;
            }
            long durationMs = Math.max(0L, (System.nanoTime() - startedAt) / 1_000_000L);
            String status = response != null && response.get("status") instanceof String s ? s : null;
            var builder = bindingProvisioning.tracing().tracer()
                    .spanBuilder("managed_agent.runtime.observation_pull")
                    .root()
                    .link(run.trace())
                    .attribute("managed_agent.tenant_id", run.tenantId())
                    .attribute("session.id", run.harnessSessionId())
                    .attribute("managed_agent.runtime.binding_id", run.bindingId())
                    .attribute("managed_agent.runtime.generation", run.runtimeGeneration())
                    .attribute("managed_agent.execution_call_id", run.executionCallId())
                    .attribute("managed_agent.observation.entry_count", entryCount)
                    .attribute("managed_agent.observation.duration_ms", durationMs)
                    .attribute("http.route", "/internal/managed-runtime/v3/observations/pull");
            if (status != null) {
                builder.attribute("managed_agent.observation.status", status);
            }
            try (var span = builder.start()) {
                if (error != null) {
                    span.recordSafeError(error);
                }
            }
        });
    }

    private static String bindingKey(String bindingId, long generation) {
        return bindingId + "@" + generation;
    }

    private static final class RunPullState {
        private final String bindingKey;
        private final boolean external;
        private long afterSeq;
        private long pendingAck;
        private long ackedOnWorker;
        private long pauseUntilMs;
        private boolean inFlight;

        private RunPullState(String bindingKey, long initialSeq, boolean external) {
            this.bindingKey = bindingKey;
            this.external = external;
            this.afterSeq = initialSeq;
            this.pendingAck = initialSeq;
            this.ackedOnWorker = initialSeq;
        }
    }
}
