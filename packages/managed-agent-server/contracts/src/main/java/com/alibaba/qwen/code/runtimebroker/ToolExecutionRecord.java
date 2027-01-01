package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Durable identity, ownership, and result for one Tool execution. */
public final class ToolExecutionRecord {
    public static final int MAX_JSON_BYTES = 16_777_215;
    // Persisted for drain replay. The Worker result protocol does not admit this field.
    public static final String REFUSED_BEFORE_DISPATCH = "refusedBeforeDispatch";
    private static final Set<String> EXECUTION_STATUSES = Set.of(
            "not_started", "success", "error", "cancelled");

    public static String encodeJsonWithinLimit(Map<String, Object> value, String fieldName) {
        if (value == null) {
            return null;
        }
        BrokerValues.requireJsonUtf8BytesWithinLimit(value, MAX_JSON_BYTES, true, fieldName);
        String encoded = JSON.toJSONString(value, JSONWriter.Feature.WriteNulls,
                JSONWriter.Feature.WriteBigDecimalAsPlain);
        if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_JSON_BYTES) {
            throw new IllegalArgumentException(
                    fieldName + " exceeds " + MAX_JSON_BYTES + " UTF-8 bytes");
        }
        return encoded;
    }

    /**
     * Whether the original Runtime can still answer for this execution after
     * its dispatch answer was lost: tool v3 and provider references can be
     * observed and cancelled there, a tool v2 reference cannot.
     */
    public boolean observableAfterLoss() {
        return Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                || ProviderRuntimeProtocol.isReference(reference);
    }

    public Map<String, Object> cancellationBeforeDispatch() {
        if (!Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                && !"deferred_v3".equals(reference.get("dispatchMode"))) {
            return Map.of("executionStatus", "cancelled");
        }
        return cancelledBeforeV3Start();
    }

    public enum State {
        PREPARED,
        DISPATCHING,
        EXECUTING,
        CANCEL_REQUESTED,
        SETTLED,
        UNKNOWN,
        ABANDONED
    }

    private final String executionCallId;
    private final String idempotencyKey;
    private final String bindingId;
    private final long runtimeGeneration;
    private final String harnessSessionId;
    private final String runtimeSessionId;
    private final String turnId;
    private final String toolCallId;
    private final String requestDigest;
    private final Map<String, Object> reference;
    private final State state;
    private final String executionStatus;
    private final Map<String, Object> result;
    private final long lastSequence;
    private final boolean cancelRequested;
    private final String dispatchOwner;
    private final Instant dispatchLeaseUntil;
    private final long dispatchGeneration;
    private final long version;
    private final Instant settledAt;
    private final Instant abandonedAt;
    private final String lossEvidenceId;
    private final Long authorizedDispatchGeneration;
    private final Long authorizedBindingVersion;

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest,
            Map<String, Object> reference, State state,
            String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested,
            String dispatchOwner, Instant dispatchLeaseUntil,
            long dispatchGeneration, long version, Instant settledAt) {
        this(executionCallId, idempotencyKey, bindingId, runtimeGeneration,
                harnessSessionId, runtimeSessionId, turnId, toolCallId,
                requestDigest, reference, state, executionStatus, result,
                lastSequence, cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, settledAt, null, null);
    }

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest, Map<String, Object> reference,
            State state, String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested, String dispatchOwner,
            Instant dispatchLeaseUntil, long dispatchGeneration, long version,
            Instant settledAt, Instant abandonedAt, String lossEvidenceId) {
        this(executionCallId, idempotencyKey, bindingId, runtimeGeneration,
                harnessSessionId, runtimeSessionId, turnId, toolCallId,
                requestDigest, reference, state, executionStatus, result,
                lastSequence, cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, settledAt, abandonedAt, lossEvidenceId,
                null, null);
    }

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest, Map<String, Object> reference,
            State state, String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested, String dispatchOwner,
            Instant dispatchLeaseUntil, long dispatchGeneration, long version,
            Instant settledAt, Instant abandonedAt, String lossEvidenceId,
            Long authorizedDispatchGeneration, Long authorizedBindingVersion) {
        this(executionCallId, idempotencyKey, bindingId, runtimeGeneration,
                harnessSessionId, runtimeSessionId, turnId, toolCallId,
                requestDigest, reference, state, executionStatus, result,
                lastSequence, cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, settledAt, abandonedAt, lossEvidenceId,
                authorizedDispatchGeneration, authorizedBindingVersion, true, true);
    }

    private ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest, Map<String, Object> reference,
            State state, String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested, String dispatchOwner,
            Instant dispatchLeaseUntil, long dispatchGeneration, long version,
            Instant settledAt, Instant abandonedAt, String lossEvidenceId,
            Long authorizedDispatchGeneration, Long authorizedBindingVersion,
            boolean validateReference, boolean validateResult) {
        this.executionCallId = BrokerValues.requireChildRunId(executionCallId,
                "executionCallId");
        this.idempotencyKey = BrokerValues.requireId(idempotencyKey,
                "idempotencyKey");
        this.bindingId = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        this.harnessSessionId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        this.runtimeSessionId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        this.turnId = BrokerValues.requireId(turnId, "turnId");
        this.toolCallId = BrokerValues.requireToolCallId(toolCallId, "toolCallId");
        this.requestDigest = BrokerValues.requireId(requestDigest,
                "requestDigest");
        if (reference == null || state == null) {
            throw new IllegalArgumentException(
                    "reference and state are required");
        }
        if (!runtimeSessionId.equals(reference.get("sessionId"))
                || !turnId.equals(reference.get("promptId"))
                || !toolCallId.equals(reference.get("callId"))
                || !requestDigest.equals("deferred_v3".equals(reference.get("dispatchMode"))
                        ? reference.get("payloadDigest") : reference.get("argsDigest"))) {
            throw new IllegalArgumentException(
                    "reference identity does not match execution identity");
        }
        if (executionStatus != null
                && !EXECUTION_STATUSES.contains(executionStatus)) {
            throw new IllegalArgumentException("executionStatus is invalid");
        }
        if (lastSequence < 0 || dispatchGeneration < 0 || version < 0) {
            throw new IllegalArgumentException(
                    "sequence, generation, and version must be non-negative");
        }
        if ((dispatchOwner == null) != (dispatchLeaseUntil == null)) {
            throw new IllegalArgumentException(
                    "dispatch owner and lease must be set together");
        }
        if (state == State.CANCEL_REQUESTED && !cancelRequested) {
            throw new IllegalArgumentException(
                    "CANCEL_REQUESTED requires cancelRequested");
        }
        if (dispatchOwner != null) {
            BrokerValues.requireId(dispatchOwner, "dispatchOwner");
            if (dispatchGeneration <= 0) {
                throw new IllegalArgumentException(
                        "claimed dispatch generation must be positive");
            }
        }
        if (state == State.SETTLED
                && (executionStatus == null || result == null
                        || settledAt == null)) {
            throw new IllegalArgumentException(
                    "settled execution requires status, result, and time");
        }
        if (state == State.SETTLED
                && !executionStatus.equals(result.get("executionStatus"))) {
            throw new IllegalArgumentException(
                    "result executionStatus does not match record status");
        }
        if (state != State.SETTLED
                && (executionStatus != null || result != null
                        || settledAt != null)) {
            throw new IllegalArgumentException(
                    "non-settled execution must not have a result");
        }
        this.runtimeGeneration = runtimeGeneration;
        if (validateReference) {
            this.reference = BrokerValues.immutableMap(reference);
            BrokerValues.requireJsonUtf8BytesWithinLimit(
                    this.reference, MAX_JSON_BYTES, true, "reference");
        } else {
            this.reference = reference;
        }
        this.state = state;
        this.executionStatus = executionStatus;
        if (result == null) {
            this.result = null;
        } else if (validateResult) {
            this.result = BrokerValues.immutableMap(result);
            BrokerValues.requireJsonUtf8BytesWithinLimit(
                    this.result, MAX_JSON_BYTES, true, "result");
        } else {
            this.result = result;
        }
        this.lastSequence = lastSequence;
        this.cancelRequested = cancelRequested;
        this.dispatchOwner = dispatchOwner;
        this.dispatchLeaseUntil = dispatchLeaseUntil;
        this.dispatchGeneration = dispatchGeneration;
        this.version = version;
        this.settledAt = settledAt;
        if (state == State.ABANDONED) {
            BrokerValues.requireId(lossEvidenceId, "lossEvidenceId");
            if (abandonedAt == null) {
                throw new IllegalArgumentException("Abandonment time is required");
            }
        } else if (abandonedAt != null || lossEvidenceId != null) {
            throw new IllegalArgumentException("Only abandonment carries loss evidence");
        }
        this.abandonedAt = abandonedAt;
        this.lossEvidenceId = lossEvidenceId;
        if ((authorizedDispatchGeneration == null) != (authorizedBindingVersion == null)
                || authorizedDispatchGeneration != null
                        && (authorizedDispatchGeneration <= 0
                                || authorizedDispatchGeneration != dispatchGeneration
                                || authorizedBindingVersion < 0
                                || dispatchOwner == null
                                || state == State.PREPARED || state == State.DISPATCHING)) {
            throw new IllegalArgumentException("Dispatch authorization evidence is invalid");
        }
        this.authorizedDispatchGeneration = authorizedDispatchGeneration;
        this.authorizedBindingVersion = authorizedBindingVersion;
    }

    public static ToolExecutionRecord prepared(String executionCallId,
            String idempotencyKey, String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest,
            Map<String, Object> reference) {
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId,
                runtimeSessionId, turnId, toolCallId, requestDigest,
                reference, State.PREPARED, null, null, 0, false, null, null,
                0, 0, null);
    }

    public String getExecutionCallId() {
        return executionCallId;
    }

    public String getIdempotencyKey() {
        return idempotencyKey;
    }

    public String getBindingId() {
        return bindingId;
    }

    public long getRuntimeGeneration() {
        return runtimeGeneration;
    }

    public String getHarnessSessionId() {
        return harnessSessionId;
    }

    public String getRuntimeSessionId() {
        return runtimeSessionId;
    }

    public String getTurnId() {
        return turnId;
    }

    public String getToolCallId() {
        return toolCallId;
    }

    public String getRequestDigest() {
        return requestDigest;
    }

    public Map<String, Object> getReference() {
        return reference;
    }

    public State getState() {
        return state;
    }

    public String getExecutionStatus() {
        return executionStatus;
    }

    public Map<String, Object> getResult() {
        return result;
    }

    public boolean refusedBeforeDispatch() {
        return "not_started".equals(executionStatus) && Boolean.TRUE.equals(result.get(REFUSED_BEFORE_DISPATCH));
    }

    public Map<String, Object> resultForWire() {
        if (!refusedBeforeDispatch()) {
            return result;
        }
        var wire = new LinkedHashMap<>(result);
        wire.remove(REFUSED_BEFORE_DISPATCH);
        return wire;
    }

    public long getLastSequence() {
        return lastSequence;
    }

    public boolean isCancelRequested() {
        return cancelRequested;
    }

    public String getDispatchOwner() {
        return dispatchOwner;
    }

    public Instant getDispatchLeaseUntil() {
        return dispatchLeaseUntil;
    }

    public long getDispatchGeneration() {
        return dispatchGeneration;
    }

    public long getVersion() {
        return version;
    }

    public Instant getSettledAt() {
        return settledAt;
    }

    public Instant getAbandonedAt() {
        return abandonedAt;
    }

    public String getLossEvidenceId() {
        return lossEvidenceId;
    }

    public String getAbandonmentReason() {
        return state == State.ABANDONED ? "runtime_lost" : null;
    }

    public boolean isTerminal() {
        return isSettled() || state == State.ABANDONED;
    }

    public boolean needsReconciliation() {
        return state == State.EXECUTING || state == State.CANCEL_REQUESTED
                || state == State.UNKNOWN;
    }

    public boolean belongsTo(RuntimeSessionRecord session) {
        return bindingId.equals(session.getBindingId())
                && runtimeGeneration == session.getRuntimeGeneration()
                && harnessSessionId.equals(session.getSession().getHarnessSessionId())
                && runtimeSessionId.equals(session.getRuntimeSessionId());
    }

    public ToolExecutionRecord abandon(RuntimeBindingRecord binding, Instant time) {
        if (isTerminal() || binding.getState() != RuntimeBindingRecord.State.LOST
                || !bindingId.equals(binding.getBindingId())
                || runtimeGeneration != binding.getGeneration()
                || binding.getLossEvidence() == null) {
            throw new IllegalArgumentException("Execution cannot be abandoned");
        }
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId, runtimeSessionId,
                turnId, toolCallId, requestDigest, reference, State.ABANDONED,
                null, null, lastSequence, cancelRequested, dispatchOwner,
                dispatchLeaseUntil, dispatchGeneration, version, null,
                time, binding.getLossEvidence().evidenceId(),
                authorizedDispatchGeneration, authorizedBindingVersion,
                false, false);
    }

    /**
     * Whether a fence may give this execution up. A background process is never dispatched itself, so its row is
     * still PREPARED when the Runtime process that ran it is gone.
     */
    public boolean isFenceable() {
        return state == State.UNKNOWN || state == State.PREPARED && isBackgroundProcess();
    }

    /** The row that lives as long as a background Shell or a Monitor watch. */
    public boolean isBackgroundProcess() {
        ManagedHoldFamily family = ManagedHoldFamily.of(this);
        return family == ManagedHoldFamily.SHELL || family == ManagedHoldFamily.MONITOR;
    }

    /**
     * Gives up an unknown outcome on evidence of the same Runtime generation: the process that ran the call and
     * everything it started are gone, and the current process refuses the call.
     */
    public ToolExecutionRecord abandonFenced(String evidenceId, Instant time) {
        if (!isFenceable()) {
            throw new IllegalArgumentException("Only an UNKNOWN execution can be abandoned on a fence");
        }
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId, runtimeSessionId,
                turnId, toolCallId, requestDigest, reference, State.ABANDONED,
                null, null, lastSequence, cancelRequested, dispatchOwner,
                dispatchLeaseUntil, dispatchGeneration, version, null,
                time, evidenceId, authorizedDispatchGeneration, authorizedBindingVersion,
                false, false);
    }

    public boolean isSettled() {
        return state == State.SETTLED;
    }

    public Long getAuthorizedDispatchGeneration() {
        return authorizedDispatchGeneration;
    }

    public Long getAuthorizedBindingVersion() {
        return authorizedBindingVersion;
    }

    public boolean wasDispatchAuthorizedBefore(long sealedBindingVersion) {
        return authorizedDispatchGeneration != null
                && authorizedDispatchGeneration == dispatchGeneration
                && authorizedBindingVersion < sealedBindingVersion;
    }

    public ToolExecutionRecord authorizeDispatch(long bindingVersion) {
        if (state != State.DISPATCHING || cancelRequested || dispatchOwner == null
                || authorizedDispatchGeneration != null) {
            throw new IllegalArgumentException("Dispatch authorization requires an unmarked claim");
        }
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId, runtimeSessionId,
                turnId, toolCallId, requestDigest, reference, State.EXECUTING,
                null, null, lastSequence, false, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, null, null, null,
                dispatchGeneration, bindingVersion, false, false);
    }

    public boolean sameAuthorization(ToolExecutionRecord other) {
        return other != null
                && Objects.equals(authorizedDispatchGeneration, other.authorizedDispatchGeneration)
                && Objects.equals(authorizedBindingVersion, other.authorizedBindingVersion);
    }

    public ToolExecutionRecord withState(State nextState,
            boolean requested) {
        return copy(nextState, null, null, lastSequence, requested,
                dispatchOwner, dispatchLeaseUntil, dispatchGeneration,
                version, null);
    }

    public ToolExecutionRecord withResult(Map<String, Object> nextResult,
            long sequence, Instant completionTime) {
        if (nextResult == null) {
            throw new IllegalArgumentException("result is required");
        }
        Object status = nextResult.get("executionStatus");
        if (!(status instanceof String)) {
            throw new IllegalArgumentException(
                    "result executionStatus is required");
        }
        if (sequence < lastSequence) {
            throw new IllegalArgumentException(
                    "result sequence must not move backwards");
        }
        return copy(State.SETTLED, (String) status, nextResult, sequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, completionTime);
    }

    public ToolExecutionRecord withMeasurements(RuntimeToolMeasurements.Metadata metadata) {
        if (!isSettled() || !RuntimeToolMeasurements.selected(reference) || result == null) {
            throw new IllegalStateException(
                    "Only a measured settled execution accepts observations");
        }
        if (result.containsKey(RuntimeToolMeasurements.FIELD)) {
            if (!BrokerValues.sameJsonMap(RuntimeToolMeasurements.metadata(result).wireValue(),
                    metadata.wireValue())) {
                throw new IllegalArgumentException("Measured result metadata conflicts");
            }
            return this;
        }
        Map<String, Object> enriched = new LinkedHashMap<>(result);
        enriched.put(RuntimeToolMeasurements.FIELD, metadata.wireValue());
        return withResult(enriched, lastSequence, settledAt);
    }

    public static Map<String, Object> cancelledBeforeV3Start() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "not_started");
        result.put("responseParts", List.of());
        result.put("capture", null);
        return result;
    }

    public ToolExecutionRecord withUnknown() {
        // The last claim stays on the record so recovery can attest which
        // dispatcher and lease may still be executing physically.
        return copy(State.UNKNOWN, null, null, lastSequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, null);
    }

    public ToolExecutionRecord resolveUnknown(
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        if (state != State.UNKNOWN) {
            throw new IllegalStateException("execution is not unknown");
        }
        return resolveUnsettled(resolutionResult, resolutionTime);
    }

    public ToolExecutionRecord resolveUnsettled(
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        if (!needsReconciliation()) {
            throw new IllegalStateException("execution does not require reconciliation");
        }
        if (resolutionTime == null) {
            throw new IllegalArgumentException("resolutionTime is required");
        }
        Object status = resolutionResult == null ? null
                : resolutionResult.get("executionStatus");
        if (!(status instanceof String)) {
            throw new IllegalArgumentException(
                    "resolution executionStatus is required");
        }
        return copy(State.SETTLED, (String) status, resolutionResult,
                lastSequence, cancelRequested, dispatchOwner,
                dispatchLeaseUntil, dispatchGeneration, version,
                resolutionTime);
    }

    public ToolExecutionRecord withDispatch(String owner, Instant leaseUntil,
            long nextDispatchGeneration, State nextState) {
        return copy(nextState, executionStatus, result, lastSequence,
                cancelRequested, owner, leaseUntil, nextDispatchGeneration,
                version, settledAt);
    }

    public ToolExecutionRecord withVersion(long nextVersion) {
        return copy(state, executionStatus, result, lastSequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, nextVersion, settledAt);
    }

    public boolean sameIdentity(ToolExecutionRecord other) {
        return other != null
                && executionCallId.equals(other.executionCallId)
                && idempotencyKey.equals(other.idempotencyKey)
                && bindingId.equals(other.bindingId)
                && runtimeGeneration == other.runtimeGeneration
                && harnessSessionId.equals(other.harnessSessionId)
                && runtimeSessionId.equals(other.runtimeSessionId)
                && turnId.equals(other.turnId)
                && toolCallId.equals(other.toolCallId)
                && requestDigest.equals(other.requestDigest)
                && BrokerValues.sameJsonMap(reference, other.reference);
    }

    public boolean sameDispatch(ToolExecutionRecord other) {
        return other != null
                && Objects.equals(dispatchOwner, other.dispatchOwner)
                && Objects.equals(dispatchLeaseUntil,
                        other.dispatchLeaseUntil)
                && dispatchGeneration == other.dispatchGeneration;
    }

    public boolean hasLiveDispatchAt(Instant now) {
        return dispatchOwner != null && dispatchLeaseUntil.isAfter(now);
    }

    public boolean sameRequest(ToolExecutionRecord other) {
        return other != null
                && idempotencyKey.equals(other.idempotencyKey)
                && bindingId.equals(other.bindingId)
                && runtimeGeneration == other.runtimeGeneration
                && harnessSessionId.equals(other.harnessSessionId)
                && runtimeSessionId.equals(other.runtimeSessionId)
                && turnId.equals(other.turnId)
                && toolCallId.equals(other.toolCallId)
                && requestDigest.equals(other.requestDigest)
                && BrokerValues.sameJsonMap(reference, other.reference);
    }

    private ToolExecutionRecord copy(State nextState, String nextStatus,
            Map<String, Object> nextResult, long sequence, boolean requested,
            String owner, Instant leaseUntil, long nextDispatchGeneration,
            long nextVersion, Instant completionTime) {
        boolean validateResult = nextResult != null && nextResult != this.result;
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId,
                runtimeSessionId, turnId, toolCallId, requestDigest,
                reference, nextState, nextStatus, nextResult, sequence,
                requested, owner, leaseUntil, nextDispatchGeneration,
                nextVersion, completionTime, abandonedAt, lossEvidenceId,
                authorizedDispatchGeneration, authorizedBindingVersion,
                false, validateResult);
    }
}
