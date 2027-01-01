package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.HarnessConflictCodes;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessPreparationFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.function.Predicate;

/** A submitted compression is reconciled from its native record, never blindly sent again. */
@Component
public class ContextCompressionCoordinator {
    private static final Logger LOG = LoggerFactory.getLogger(ContextCompressionCoordinator.class);
    private static final long RETRY_DELAY_MILLIS = 1_000L;

    private final SessionLifecycleStore store;
    private final ManagedExtensionRecordStore records;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    private final Clock clock;
    private final Duration lease;
    private final Duration claimDeadline;
    private final String owner = UUID.randomUUID().toString();
    private final Set<String> active = ConcurrentHashMap.newKeySet();

    public ContextCompressionCoordinator(SessionLifecycleStore store, ManagedExtensionRecordStore records,
            HarnessConnector harness, @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock,
            ManagedAgentSettings properties) {
        this.store = store;
        this.records = records;
        this.harness = harness;
        this.executor = executor;
        this.clock = clock;
        this.lease = properties.getDispatch().getLeaseDuration();
        Duration configuredDeadline = properties.getHarness().getClaimDeadline();
        this.claimDeadline = configuredDeadline == null
                ? ManagedAgentSettings.Harness.DEFAULT_CLAIM_DEADLINE : configuredDeadline;
        if (claimDeadline.isNegative() || claimDeadline.isZero()) {
            throw new IllegalStateException("Hosted Harness claim deadline must be positive");
        }
    }

    public void dispatch(String tenantId, String sessionId, String operationId) {
        String key = LeaseRenewalRunner.scopedKey(tenantId, sessionId, operationId);
        if (!active.add(key)) {
            return;
        }
        executor.execute(() -> {
            try {
                deliver(tenantId, sessionId, operationId);
            } finally {
                active.remove(key);
            }
        });
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recover() {
        for (var target : store.findContextCompressions(50)) {
            dispatch(target.tenantId(), target.sessionId(), target.operationId());
        }
    }

    private void deliver(String tenantId, String sessionId, String operationId) {
        OperationRecord operation = store.claimContextCompression(tenantId, sessionId,
                operationId, owner, lease).orElse(null);
        if (operation == null) {
            return;
        }
        JsonNode evidence = evidence(operation);
        boolean submitted = !"JAVA_DURABLE".equals(operation.admissionStage());
        try {
            if (evidence == null && "JAVA_DURABLE".equals(operation.admissionStage())) {
                var submission = harness.prepareContextCompression(tenantId, sessionId,
                        store.contextCompressionRequest(tenantId, sessionId, operationId));
                if (!store.markContextCompressionSubmitted(operation, owner)) {
                    return;
                }
                submitted = true;
                submission.submit();
            } else if (evidence != null && !"settled".equals(evidence.path("phase").asText())) {
                harness.readContextCompression(tenantId, sessionId, operationId);
            }
        } catch (RuntimeException error) {
            if (evidence == null && evidence(operation) == null) {
                if (error instanceof HarnessPreparationFailure preparation) {
                    error = preparation.failure();
                    submitted = false;
                }
                if (isPreExecutionWait(error)) {
                    long remaining = claimWaitLeft(operation, error);
                    if (remaining <= 0) {
                        LOG.warn("Context compression found no Hosted Harness capacity in time"
                                + " tenant={} session={} operation={}", tenantId, sessionId, operationId);
                        operation = settlePreExecutionFailure(operation, "hosted_harness_capacity_unavailable");
                    } else {
                        operation = retryPreparation(operation,
                                clock.millis() + Math.max(1L, Math.min(RETRY_DELAY_MILLIS, remaining)));
                    }
                    if (operation == null) {
                        return;
                    }
                } else if (error instanceof HarnessHttpFailure refusal
                        && refusal.getStatusCode() >= 400 && refusal.getStatusCode() < 500) {
                    operation = settlePreExecutionFailure(operation,
                            refusal.getErrorCode() == null ? "context_compression_refused" : refusal.getErrorCode());
                    if (operation == null) {
                        return;
                    }
                } else if (!submitted) {
                    if (error instanceof ManagedAgentException refusal) {
                        operation = settlePreExecutionFailure(operation, refusal.getCode());
                    } else if (error instanceof HostedHarnessRecoveryDeclinedException) {
                        operation = settlePreExecutionFailure(operation,
                                HostedHarnessRecoveryDeclinedException.CODE);
                    } else if (operation.createdAt() > 0
                            && clock.millis() - operation.createdAt() >= claimDeadline.toMillis()) {
                        operation = settlePreExecutionFailure(operation, "context_compression_unavailable");
                    } else {
                        operation = retryPreparation(operation, clock.millis() + RETRY_DELAY_MILLIS);
                    }
                    if (operation == null) {
                        return;
                    }
                }
            }
            LOG.debug("Context compression waits for durable evidence tenant={} session={} operation={} failure={}",
                    tenantId, sessionId, operationId, error.getMessage());
        }
        evidence = evidence(operation);
        if (evidence != null && "settled".equals(evidence.path("phase").asText())) {
            JsonNode revision = evidence.path("compactionRevision");
            String outcome = evidence.path("outcome").asText();
            Long validRevision = revision.isIntegralNumber() ? revision.longValue() : null;
            Map<String, Object> contextCompression = "compressed".equals(outcome) && validRevision != null
                    ? contextCompactionMeta(operation, evidence) : null;
            store.settleContextCompression(operation, owner, outcome, validRevision,
                    evidence.path("failureCode").textValue(), contextCompression);
            return;
        }
        String blocked = evidence != null && "recovery_blocked".equals(evidence.path("run").path("state").asText())
                ? "context_compression_recovery_blocked" : null;
        store.awaitContextCompression(operation, owner, evidence != null, blocked, clock.millis() + RETRY_DELAY_MILLIS);
    }

    private OperationRecord retryPreparation(OperationRecord operation, long retryAt) {
        if (store.retryContextCompressionPreparation(operation, owner, retryAt)) {
            return null;
        }
        return reclaimAndHandle(operation, reclaimed ->
                store.retryContextCompressionPreparation(reclaimed, owner, retryAt));
    }

    private OperationRecord settlePreExecutionFailure(OperationRecord operation, String failureCode) {
        if (store.settleContextCompression(operation, owner, "failed", null, failureCode)) {
            return null;
        }
        return reclaimAndHandle(operation, reclaimed ->
                store.settleContextCompression(reclaimed, owner, "failed", null, failureCode));
    }

    private OperationRecord reclaimAndHandle(OperationRecord operation, Predicate<OperationRecord> action) {
        Optional<OperationRecord> reclaimed = store.claimContextCompression(
                operation.tenantId(), operation.sessionId(), operation.operationId(), owner, lease);
        if (reclaimed.isEmpty()) {
            return null;
        }
        OperationRecord current = reclaimed.get();
        if (current.claimGeneration() <= operation.claimGeneration()) {
            return null;
        }
        if (evidence(current) != null) {
            return current;
        }
        if (current.claimGeneration() == operation.claimGeneration() + 1
                && !"context_compression_acceptance_unknown".equals(current.failureCode())
                && ("JAVA_DURABLE".equals(current.admissionStage())
                        || "HARNESS_SUBMITTED".equals(current.admissionStage()))) {
            action.test(current);
            return null;
        }
        if ("JAVA_DURABLE".equals(current.admissionStage())) {
            store.retryContextCompressionPreparation(current, owner, clock.millis() + RETRY_DELAY_MILLIS);
            return null;
        }
        return current;
    }

    private static boolean isPreExecutionWait(RuntimeException error) {
        if (error instanceof HarnessClaimWait || error instanceof HarnessAttachmentLostFailure) {
            return true;
        }
        if (error instanceof ManagedAgentException refusal
                && refusal.getStatus() == 409
                && HarnessConflictCodes.isPoolOwnershipWait(refusal.getCode())) {
            return true;
        }
        return error instanceof HarnessHttpFailure http
                && http.getErrorCode() != null
                && ((http.getStatusCode() == 409
                                && ("hosted_harness_quiescing".equals(http.getErrorCode())
                                        || HarnessConflictCodes.isTransient(http.getErrorCode())))
                        || (http.getStatusCode() == 404 && "hosted_session_not_found".equals(http.getErrorCode())));
    }

    private long claimWaitLeft(OperationRecord operation, RuntimeException error) {
        long now = clock.millis();
        long deadlineMillis = claimDeadline.toMillis();
        if (error instanceof HarnessClaimWait wait) {
            long start = operation.createdAt() > 0
                    ? Math.max(operation.createdAt(), now - wait.demandAgeMillis())
                    : now - wait.demandAgeMillis();
            return start + deadlineMillis - now;
        }
        if (operation.createdAt() > 0) {
            return operation.createdAt() + deadlineMillis - now;
        }
        return deadlineMillis;
    }

    private Map<String, Object> contextCompactionMeta(OperationRecord operation, JsonNode evidence) {
        JsonNode reference = evidence.path("candidateRef");
        if (reference.isMissingNode() || reference.isNull()) {
            return null;
        }
        try {
            JsonNode candidate = recordResourceContent(operation, reference);
            if (candidate == null) {
                return null;
            }
            JsonNode info = candidate.path("info");
            JsonNode original = info.path("originalTokenCount");
            JsonNode next = info.path("newTokenCount");
            if (!original.isIntegralNumber() || original.longValue() < 0
                    || !next.isIntegralNumber() || next.longValue() < 0) {
                return null;
            }
            Map<String, Object> meta = new LinkedHashMap<>();
            meta.put("phase", "done");
            meta.put("originalTokenCount", original.longValue());
            meta.put("newTokenCount", next.longValue());
            meta.put("originalTokenCountIsEstimated", info.path("originalTokenCountIsEstimated").asBoolean(false));
            meta.put("newTokenCountIsEstimated", info.path("newTokenCountIsEstimated").asBoolean(false));
            JsonNode warning = info.path("warning");
            if (warning.isTextual() && !warning.textValue().isEmpty()) {
                meta.put("warning", warning.textValue());
            }
            return meta;
        } catch (RuntimeException error) {
            LOG.debug("Context compaction marker could not be read tenant={} session={} operation={} failure={}",
                    operation.tenantId(), operation.sessionId(), operation.operationId(), error.getMessage());
            return null;
        }
    }

    private JsonNode recordResourceContent(OperationRecord operation, JsonNode reference) {
        StoredResource resource = records.readCommittedResource(operation.tenantId(), operation.sessionId(), reference);
        return ManagedExtensionRecordStore.parseReassembled(resource,
                part -> records.readCommittedResource(operation.tenantId(), operation.sessionId(), part),
                failure -> LOG.debug("Context compaction candidate ignored tenant={} session={} operation={} reason={}",
                        operation.tenantId(), operation.sessionId(), operation.operationId(), failure));
    }

    private JsonNode evidence(OperationRecord operation) {
        return records.findRecord(operation.tenantId(), operation.sessionId(),
                "history_maintenance", operation.operationId()).orElse(null);
    }
}
