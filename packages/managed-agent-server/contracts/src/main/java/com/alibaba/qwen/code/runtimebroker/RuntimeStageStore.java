package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/**
 * Durable Broker staging ledger and single-puller binding claims for Phase 3b
 * runtime-owned background observation.
 */
public interface RuntimeStageStore {
    int MAX_ENTRY_JSON_BYTES = 16_777_215;

    static String encodeEntryJson(Map<String, Object> entry) {
        if (entry == null) {
            throw new IllegalArgumentException("runtime stage entry is required");
        }
        BrokerValues.requireJsonUtf8BytesWithinLimit(
                entry, MAX_ENTRY_JSON_BYTES, false, "entry_json");
        String encoded = JSON.toJSONString(entry, JSONWriter.Feature.WriteNulls);
        if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_ENTRY_JSON_BYTES) {
            throw new IllegalArgumentException(
                    "entry_json exceeds " + MAX_ENTRY_JSON_BYTES + " UTF-8 bytes");
        }
        return encoded;
    }

    public record PullerClaim(
            String bindingId,
            long runtimeGeneration,
            String ownerId,
            long pullerGeneration,
            Instant leaseUntil) {
    }

    public record PullableRun(
            String tenantId,
            String workspaceId,
            String harnessSessionId,
            String runtimeSessionId,
            String bindingId,
            long runtimeGeneration,
            String executionCallId,
            TraceContext trace) {
    }

    public record StageBatchRequest(
            PullerClaim claim,
            String tenantId,
            String workspaceId,
            String harnessSessionId,
            String executionCallId,
            List<Map<String, Object>> entries) {
    }

    public record StageOutcome(
            boolean committed,
            long stagedThrough,
            boolean terminalSettled,
            boolean wakeMarked,
            boolean hardCapReached) {
    }

    RuntimeStageStore NOOP = new RuntimeStageStore() {
    };

    public default List<PullableRun> findPullableRuns() {
        return List.of();
    }

    public default PullerClaim claimBindingPuller(
            String bindingId,
            long runtimeGeneration,
            String ownerId,
            Duration leaseDuration) {
        return new PullerClaim(
                bindingId,
                runtimeGeneration,
                ownerId,
                1L,
                Instant.now().plus(leaseDuration));
    }

    public default PullerClaim renewBindingPuller(
            PullerClaim claim,
            Duration leaseDuration) {
        return new PullerClaim(
                claim.bindingId(),
                claim.runtimeGeneration(),
                claim.ownerId(),
                claim.pullerGeneration(),
                Instant.now().plus(leaseDuration));
    }

    public default void releaseBindingPuller(PullerClaim claim) {
    }

    public default long highestStagedSequence(String executionCallId) {
        return 0L;
    }

    public default boolean isSessionAtHardCap(String tenantId, String harnessSessionId) {
        return false;
    }

    public default StageOutcome stageBatch(StageBatchRequest request) {
        long max = 0L;
        for (Map<String, Object> entry : request.entries()) {
            Object seq = entry.get("deliverySeq");
            if (seq instanceof Number number && number.longValue() > max) {
                max = number.longValue();
            }
        }
        return new StageOutcome(true, max, false, false, false);
    }

    public default List<Map<String, Object>> listStagedDeliveries(
            String tenantId,
            String harnessSessionId,
            String writerId,
            long writerGeneration) {
        return List.of();
    }

    public default void acknowledgeStagedDeliveries(
            String tenantId,
            String harnessSessionId,
            String writerId,
            long writerGeneration,
            String executionCallId,
            long throughSeq) {
    }

    public default void acknowledgeOnDetach(
            String tenantId,
            String harnessSessionId,
            long writerGeneration,
            Map<String, Long> appliedThrough) {
    }
}
