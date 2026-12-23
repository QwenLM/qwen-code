package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.Set;

/**
 * Sanitized, topology-free phase timing breakdown for a Managed Turn.
 *
 * <p>Only non-negative millisecond durations and bounded attempt counts are permitted.
 * Missing phases stay {@code null} and are omitted from JSON serialization rather than
 * being fabricated as {@code 0}.
 */
public record TurnPhaseTimings(
        Long claimWaitMs,
        Long harnessQueueWaitMs,
        Long harnessExecutionMs,
        Long environmentProvisionMs,
        Integer dispatchAttempts) {
    public static final int MAX_JSON_BYTES = PhaseTimingsJson.MAX_JSON_BYTES;
    public static final TurnPhaseTimings EMPTY = new TurnPhaseTimings(null, null, null, null, null);

    public static final String KEY_CLAIM_WAIT_MS = "claimWaitMs";
    public static final String KEY_HARNESS_QUEUE_WAIT_MS = "harnessQueueWaitMs";
    public static final String KEY_HARNESS_EXECUTION_MS = "harnessExecutionMs";
    public static final String KEY_ENVIRONMENT_PROVISION_MS = "environmentProvisionMs";
    public static final String KEY_DISPATCH_ATTEMPTS = "dispatchAttempts";

    private static final Set<String> ALLOWED_KEYS = Set.of(
            KEY_CLAIM_WAIT_MS,
            KEY_HARNESS_QUEUE_WAIT_MS,
            KEY_HARNESS_EXECUTION_MS,
            KEY_ENVIRONMENT_PROVISION_MS,
            KEY_DISPATCH_ATTEMPTS);

    public TurnPhaseTimings {
        PhaseTimingsJson.requireNonNegative(claimWaitMs, KEY_CLAIM_WAIT_MS);
        PhaseTimingsJson.requireNonNegative(harnessQueueWaitMs, KEY_HARNESS_QUEUE_WAIT_MS);
        PhaseTimingsJson.requireNonNegative(harnessExecutionMs, KEY_HARNESS_EXECUTION_MS);
        PhaseTimingsJson.requireNonNegative(environmentProvisionMs, KEY_ENVIRONMENT_PROVISION_MS);
        PhaseTimingsJson.requireNonNegative(dispatchAttempts, KEY_DISPATCH_ATTEMPTS);
    }

    public boolean isEmpty() {
        return claimWaitMs == null
                && harnessQueueWaitMs == null
                && harnessExecutionMs == null
                && environmentProvisionMs == null
                && dispatchAttempts == null;
    }

    /**
     * Merges a non-null incremental update into this value. Non-null fields in {@code update}
     * replace existing values; {@code dispatchAttempts} retains the monotonic maximum.
     */
    public TurnPhaseTimings merge(TurnPhaseTimings update) {
        if (update == null || update.isEmpty()) {
            return this;
        }
        if (isEmpty()) {
            return update;
        }
        Integer mergedAttempts;
        if (update.dispatchAttempts == null) {
            mergedAttempts = this.dispatchAttempts;
        } else if (this.dispatchAttempts == null) {
            mergedAttempts = update.dispatchAttempts;
        } else {
            mergedAttempts = Math.max(this.dispatchAttempts, update.dispatchAttempts);
        }
        return new TurnPhaseTimings(
                update.claimWaitMs != null ? update.claimWaitMs : this.claimWaitMs,
                update.harnessQueueWaitMs != null ? update.harnessQueueWaitMs : this.harnessQueueWaitMs,
                update.harnessExecutionMs != null ? update.harnessExecutionMs : this.harnessExecutionMs,
                update.environmentProvisionMs != null
                        ? update.environmentProvisionMs
                        : this.environmentProvisionMs,
                mergedAttempts);
    }

    /**
     * Serializes non-null fields into a compact JSON object bounded by {@link #MAX_JSON_BYTES}.
     * Returns {@code null} when all fields are absent.
     */
    public String toJson() {
        if (isEmpty()) {
            return null;
        }
        ObjectNode node = PhaseTimingsJson.newObject();
        PhaseTimingsJson.putIfPresent(node, KEY_CLAIM_WAIT_MS, claimWaitMs);
        PhaseTimingsJson.putIfPresent(node, KEY_HARNESS_QUEUE_WAIT_MS, harnessQueueWaitMs);
        PhaseTimingsJson.putIfPresent(node, KEY_HARNESS_EXECUTION_MS, harnessExecutionMs);
        PhaseTimingsJson.putIfPresent(node, KEY_ENVIRONMENT_PROVISION_MS, environmentProvisionMs);
        PhaseTimingsJson.putIfPresent(node, KEY_DISPATCH_ATTEMPTS, dispatchAttempts);
        return PhaseTimingsJson.serialize(node);
    }

    /**
     * Strictly parses a serialized Turn phase timings JSON object using a closed allowlist.
     * Returns {@code null} for {@code null}/blank input or an all-null object; throws
     * {@link IllegalArgumentException} for unknown keys, negative values, wrong types, or
     * payloads exceeding {@link #MAX_JSON_BYTES}.
     */
    public static TurnPhaseTimings parse(String rawJson) {
        ObjectNode object = PhaseTimingsJson.parseAllowlistedObject(
                rawJson, ALLOWED_KEYS, "turn phase timings");
        if (object == null) {
            return null;
        }
        TurnPhaseTimings parsed = new TurnPhaseTimings(
                PhaseTimingsJson.readNonNegativeLong(object, KEY_CLAIM_WAIT_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_HARNESS_QUEUE_WAIT_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_HARNESS_EXECUTION_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_ENVIRONMENT_PROVISION_MS),
                PhaseTimingsJson.readNonNegativeInt(object, KEY_DISPATCH_ATTEMPTS));
        return parsed.isEmpty() ? null : parsed;
    }

    /**
     * Parses a persisted JSON value, returning {@code null} instead of throwing when the stored
     * payload is malformed so diagnostic reads never disrupt primary execution paths.
     */
    public static TurnPhaseTimings parseOrNull(String rawJson) {
        try {
            return parse(rawJson);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }
}
