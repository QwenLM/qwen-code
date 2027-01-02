package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import org.apache.commons.codec.digest.DigestUtils;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/**
 * Atomically fences and transitions owner-confirmed {@code external-workspace}
 * bindings to {@code LOST} with durable {@link RuntimeRecoveryEvidence}, then
 * releases holders and retires the slot so the next Turn can reattach cleanly.
 *
 * <p>Always fences a {@code READY} binding to {@code RECOVERY_BLOCKED} before
 * checking active/unsettled tool executions, so no new admission can race past
 * the loss declaration and no {@code UNKNOWN} execution is ever silently
 * replayed.
 */
public final class RuntimeOwnerLossDeclaration implements ExternalOwnerLossDeclarer {
    private static final String EVIDENCE_SOURCE = "owner-confirmed-reattach";
    private static final int PAGE_SIZE = 100;
    private static final int MAX_PAGES = 20;
    private static final int MAX_FINISH_PASSES = 16;
    private static final Duration WORKER_ASK_TIMEOUT = Duration.ofSeconds(10);

    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeProvisioner provisioner;
    private final Consumer<RuntimeBindingRecord> holderReleaser;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;

    public RuntimeOwnerLossDeclaration(RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, RuntimeProvisioner provisioner,
            String brokerOwnerId, Duration operationLeaseDuration, Clock clock) {
        this(bindingRepository, sessionRepository, executionRepository, provisioner,
                lost -> provisioner.recoverResources(lost).toCompletableFuture().join(),
                brokerOwnerId, operationLeaseDuration, clock);
    }

    public RuntimeOwnerLossDeclaration(RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, RuntimeProvisioner provisioner,
            Consumer<RuntimeBindingRecord> holderReleaser,
            String brokerOwnerId, Duration operationLeaseDuration, Clock clock) {
        this.bindingRepository = Objects.requireNonNull(bindingRepository, "bindingRepository");
        this.sessionRepository = Objects.requireNonNull(sessionRepository, "sessionRepository");
        this.executionRepository = Objects.requireNonNull(executionRepository, "executionRepository");
        this.provisioner = Objects.requireNonNull(provisioner, "provisioner");
        this.holderReleaser = Objects.requireNonNull(holderReleaser, "holderReleaser");
        this.brokerOwnerId = BrokerValues.requireId(brokerOwnerId, "brokerOwnerId");
        this.operationLeaseDuration = Objects.requireNonNull(operationLeaseDuration, "operationLeaseDuration");
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    @Override
    public boolean hasRecoverableExternalBinding(String tenantId, String sessionId,
            String workspaceId, String storageId) {
        if (tenantId == null || sessionId == null || workspaceId == null || storageId == null) {
            return false;
        }
        CandidateScan scan = findCandidates(tenantId, workspaceId, storageId);
        if (!scan.complete()) {
            // Cannot prove absence while the bounded scan is capped: advertise
            // the recovery action and let confirm re-run the enumeration.
            return true;
        }
        return scan.candidates().stream().anyMatch(binding -> isStalled(binding)
                || binding.getState() == RuntimeBindingRecord.State.READY && canProveLoss(binding));
    }

    @Override
    public boolean hasStalledExternalBinding(String tenantId, String sessionId,
            String workspaceId, String storageId) {
        return findCandidates(tenantId, workspaceId, storageId).candidates().stream()
                .anyMatch(binding -> (binding.getRequest().getIsolationKey() == null
                        || binding.getRequest().getIsolationKey().equals(sessionId)) && isStalled(binding));
    }

    private boolean isStalled(RuntimeBindingRecord binding) {
        return canProveLoss(binding) && switch (binding.getState()) {
            case RECOVERY_BLOCKED, LOST -> true;
            case DRAINING -> !binding.hasLiveOperationAt(clock.instant());
            default -> false;
        };
    }

    private static boolean canProveLoss(RuntimeBindingRecord binding) {
        boolean hasSeedAndHandle = binding.getProvisionSeed() != null
                && binding.getResourceHandle() != null;
        return (binding.getLossEvidence() != null || hasSeedAndHandle)
                && (binding.getStopEvidence() != null || hasSeedAndHandle);
    }

    @Override
    public List<BindingTarget> findTargets(String tenantId, String sessionId,
            String workspaceId, String storageId) {
        if (tenantId == null || sessionId == null || workspaceId == null || storageId == null) {
            return List.of();
        }
        CandidateScan scan = findCandidates(tenantId, workspaceId, storageId);
        if (!scan.complete()) {
            // Never persist an empty "already_clear" result for an enumeration
            // that could not prove it saw every active binding.
            throw incompleteScan();
        }
        List<BindingTarget> targets = new ArrayList<>();
        for (RuntimeBindingRecord candidate : scan.candidates()) {
            if (candidate.getState() == RuntimeBindingRecord.State.RELEASED
                    || candidate.getState() == RuntimeBindingRecord.State.FAILED) {
                continue;
            }
            targets.add(new BindingTarget(candidate.getBindingId(), candidate.getGeneration()));
        }
        return List.copyOf(targets);
    }

    @Override
    public List<ClearedBinding> declareOwnerConfirmedLoss(String tenantId, String sessionId,
            String workspaceId, String storageId, String operationId,
            List<BindingTarget> targets) {
        BrokerValues.requireId(operationId, "operationId");
        if (targets == null || targets.isEmpty()) {
            return List.of();
        }
        requireNoRunningWorker(targets);
        // Claims are reentrant for the same owner. Concurrent confirmations on
        // one broker must not share or release each other's operation leases.
        String owner = DigestUtils.sha256Hex(brokerOwnerId + ":" + UUID.randomUUID());
        List<RuntimeBindingRecord> claims = new ArrayList<>();
        List<RuntimeBindingRecord> pending = new ArrayList<>();
        List<ClearedBinding> cleared = new ArrayList<>();
        try {
            for (BindingTarget target : targets) {
                if (target == null || target.bindingId() == null) {
                    continue;
                }
                RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                        target.bindingId(), owner, operationLeaseDuration);
                if (claimed != null) {
                    claims.add(claimed);
                }
                RuntimeBindingRecord binding = claimed != null
                        ? claimed : bindingRepository.findById(target.bindingId());
                if (binding == null || binding.getGeneration() != target.generation()
                        || !matchesScope(binding, tenantId, workspaceId, storageId)
                        || binding.getState() == RuntimeBindingRecord.State.FAILED) {
                    continue;
                }
                if (binding.getState() == RuntimeBindingRecord.State.RELEASED) {
                    if (matchesRetirement(binding, operationId)) {
                        cleared.add(new ClearedBinding(binding.getBindingId(), binding.getGeneration(),
                                binding.getLossEvidence().evidenceId()));
                    }
                    continue;
                }
                if (claimed == null) {
                    throw busy();
                }
                requireRecoverable(claimed);
                pending.add(claimed);
            }
            // A conflict on the last peer must be detected before the first
            // irreversible loss declaration or storage handback.
            pending.replaceAll(this::fence);
            for (RuntimeBindingRecord binding : pending) {
                if (executionRepository.hasActiveNonTerminalByBinding(binding.getBindingId(), binding.getGeneration())) {
                    throw conflict("external_owner_recovery_active_execution",
                            "External Workspace binding has active or unsettled tool executions.");
                }
            }
            for (RuntimeBindingRecord binding : pending) {
                cleared.add(markLost(binding, storageId, operationId));
            }
            return List.copyOf(cleared);
        } finally {
            for (RuntimeBindingRecord claim : claims) {
                try {
                    bindingRepository.releaseOperation(claim.getBindingId(), owner, claim.getOperationGeneration());
                } catch (RuntimeException ignored) {
                    // Operation lease lapses automatically if release fails.
                }
            }
        }
    }

    /** Only an explicit answer refuses: a computer that is switched off cannot answer. */
    private void requireNoRunningWorker(List<BindingTarget> targets) {
        List<CompletableFuture<Boolean>> answers = new ArrayList<>();
        for (BindingTarget target : targets) {
            RuntimeBindingRecord binding = target == null || target.bindingId() == null
                    ? null : bindingRepository.findById(target.bindingId());
            if (binding != null && binding.getGeneration() == target.generation()
                    && binding.isActive() && !binding.hasStoppedWriters()) {
                answers.add(RuntimeBrokerSupport.safeStage(() -> provisioner.isRunning(binding)).toCompletableFuture()
                        .completeOnTimeout(false, WORKER_ASK_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)
                        .exceptionally(error -> false));
            }
        }
        if (answers.stream().anyMatch(CompletableFuture::join)) {
            throw conflict("external_owner_recovery_worker_running",
                    "The original External Worker still runs; close the Session instead.");
        }
    }

    private static void requireRecoverable(RuntimeBindingRecord binding) {
        // A claimed DRAINING binding has no stop in progress: its operation lease would have refused the claim.
        RuntimeBindingRecord.State state = binding.getState();
        if (state == RuntimeBindingRecord.State.PROVISIONING
                || state == RuntimeBindingRecord.State.OPERATOR_RECOVERY) {
            throw conflict("external_owner_recovery_in_progress",
                    "External Workspace binding operation is currently in progress.");
        }
        if (!canProveLoss(binding)) {
            throw conflict("external_owner_recovery_incomplete_evidence",
                    "External Workspace binding lacks a durable resource handle or provision seed.");
        }
    }

    private RuntimeBindingRecord fence(RuntimeBindingRecord claimed) {
        if (claimed.getState() != RuntimeBindingRecord.State.READY) {
            return claimed;
        }
        RuntimeBindingRecord fenced = bindingRepository.compareAndSet(claimed, claimed.withState(
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, claimed.getLease(), clock.instant()));
        if (fenced == null) {
            throw busy();
        }
        return fenced;
    }

    private ClearedBinding markLost(RuntimeBindingRecord fenced, String storageId, String operationId) {
        Instant now = clock.instant();
        RuntimeRecoveryEvidence lossEvidence = fenced.getLossEvidence() != null
                ? fenced.getLossEvidence()
                : buildEvidence(fenced, storageId, evidenceId("owner-loss-", operationId, fenced),
                        RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, now);
        RuntimeRecoveryEvidence stopEvidence = fenced.getStopEvidence() != null
                ? fenced.getStopEvidence()
                : buildEvidence(fenced, storageId, evidenceId("owner-stop-", operationId, fenced),
                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, now);
        RuntimeBindingRecord lost = fenced;
        if (fenced.getState() != RuntimeBindingRecord.State.LOST
                || fenced.getLossEvidence() == null
                || fenced.getStopEvidence() == null) {
            RuntimeBindingRecord replacement = fenced.withRecoveryEvidence(lossEvidence, stopEvidence, now)
                    .withState(RuntimeBindingRecord.State.LOST, fenced.getLease(), now);
            lost = bindingRepository.compareAndSet(fenced, replacement);
            if (lost == null) {
                throw busy();
            }
        }
        holderReleaser.accept(lost);
        RuntimeBindingRecord retired = finishLostDrain(lost);
        if (retired.getState() != RuntimeBindingRecord.State.RELEASED) {
            throw busy();
        }
        try {
            provisioner.forgetPlacement(retired);
        } catch (RuntimeException ignored) {
            // Local cache eviction is best-effort once durable state is retired.
        }
        return new ClearedBinding(retired.getBindingId(), retired.getGeneration(),
                lossEvidence.evidenceId());
    }

    private static boolean matchesRetirement(RuntimeBindingRecord record, String operationId) {
        if (record.getLossEvidence() == null) {
            return false;
        }
        String id = record.getLossEvidence().evidenceId();
        // A retry can resume an operation started before IDs included the binding.
        return id.equals(evidenceId("owner-loss-", operationId, record))
                || id.equals("owner-loss-" + operationId + "-" + record.getGeneration());
    }

    private RuntimeBindingRecord finishLostDrain(RuntimeBindingRecord lost) {
        RuntimeBindingRecord current = lost;
        for (int pass = 0; pass < MAX_FINISH_PASSES; pass++) {
            RuntimeBindingRecord renewed = bindingRepository.renewOperation(
                    current.getBindingId(), current.getOperationOwner(),
                    current.getOperationGeneration(), operationLeaseDuration);
            if (renewed == null) {
                throw busy();
            }
            RuntimeBindingRecord next = bindingRepository.finishLostRecovery(
                    sessionRepository, executionRepository, renewed);
            if (next == null) {
                throw busy();
            }
            if (next.getState() != RuntimeBindingRecord.State.LOST) {
                return next;
            }
            current = next;
        }
        return current;
    }

    private CandidateScan findCandidates(String tenantId, String workspaceId, String storageId) {
        Map<String, RuntimeBindingRecord> matched = new LinkedHashMap<>();
        String cursor = null;
        boolean complete = false;
        for (int page = 0; page < MAX_PAGES; page++) {
            List<RuntimeBindingRecord> batch = bindingRepository.findActiveByStorage(
                    tenantId, storageId, cursor, PAGE_SIZE);
            if (batch == null || batch.isEmpty()) {
                complete = true;
                break;
            }
            collectMatching(matched, batch, tenantId, workspaceId, storageId);
            if (batch.size() < PAGE_SIZE) {
                complete = true;
                break;
            }
            cursor = batch.get(batch.size() - 1).getBindingId();
        }
        if (!complete) {
            // One bounded probe decides whether the last full page was the end.
            List<RuntimeBindingRecord> probe = bindingRepository.findActiveByStorage(
                    tenantId, storageId, cursor, 1);
            complete = probe == null || probe.isEmpty();
        }
        List<RuntimeBindingRecord> ordered = new ArrayList<>(matched.values());
        ordered.sort(Comparator.comparing(RuntimeBindingRecord::getBindingId));
        return new CandidateScan(List.copyOf(ordered), complete);
    }

    private record CandidateScan(List<RuntimeBindingRecord> candidates, boolean complete) {
    }

    private static void collectMatching(Map<String, RuntimeBindingRecord> target,
            List<RuntimeBindingRecord> batch, String tenantId,
            String workspaceId, String storageId) {
        if (batch == null) {
            return;
        }
        for (RuntimeBindingRecord binding : batch) {
            if (binding != null && matchesScope(binding, tenantId, workspaceId, storageId)) {
                target.putIfAbsent(binding.getBindingId(), binding);
            }
        }
    }

    private static boolean matchesScope(RuntimeBindingRecord binding, String tenantId,
            String workspaceId, String storageId) {
        RuntimeProvisionRequest request = binding.getRequest();
        if (request == null || !RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(request.getProvisionerKind())) {
            return false;
        }
        var scope = request.getScope();
        if (!tenantId.equals(scope.getTenantId())
                || !workspaceId.equals(scope.getWorkspaceId())
                || !storageId.equals(request.getStorageId())) {
            return false;
        }
        if ("workspace".equals(scope.getIsolationClass()) && request.getIsolationKey() == null) {
            return true;
        }
        // Placement recovery and physical storage ownership block across all
        // sessions sharing the same private external storage, so owner-confirmed
        // reattach must clear any session-isolated binding on that storage.
        return "session".equals(scope.getIsolationClass()) && request.getIsolationKey() != null;
    }

    private static RuntimeRecoveryEvidence buildEvidence(RuntimeBindingRecord binding,
            String storageId, String evidenceId, RuntimeRecoveryEvidence.Fact fact, Instant now) {
        RuntimeProvisionSeed seed = binding.getProvisionSeed();
        RuntimeResourceHandle handle = binding.getResourceHandle();
        RuntimeLease lease = binding.getLease();
        String runtimeId = lease != null ? lease.getRuntimeInstanceId() : seed.getProvisionalRuntimeId();
        String leaseId = lease != null ? lease.getLeaseId() : seed.getLeaseId();
        long epoch = lease != null ? lease.getEpoch() : seed.getEpoch();
        return new RuntimeRecoveryEvidence(
                evidenceId,
                fact,
                EVIDENCE_SOURCE,
                now,
                storageId,
                seed.getProvisionRequestId(),
                runtimeId,
                seed.getGatewayIncarnation(),
                leaseId,
                epoch,
                handle);
    }

    private static String evidenceId(String prefix, String operationId, RuntimeBindingRecord binding) {
        return prefix + DigestUtils.sha256Hex(
                operationId + "\0" + binding.getBindingId() + "\0" + binding.getGeneration());
    }

    private static RuntimeBrokerException conflict(String code, String message) {
        return new RuntimeBrokerException(409, code, message, false);
    }

    private static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(503, "runtime_broker_busy",
                "External Workspace binding is busy; retry shortly.", true);
    }

    private static RuntimeBrokerException incompleteScan() {
        return new RuntimeBrokerException(503, "runtime_broker_busy",
                "External Workspace bindings could not be fully enumerated; retry shortly.", true);
    }
}
