package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.Set;

/**
 * Sanitized, topology-free phase timing breakdown for a Managed Tool execution.
 *
 * <p>Only non-negative millisecond durations are permitted. Missing phases stay {@code null}
 * and are omitted from JSON serialization rather than being fabricated as {@code 0}.
 */
public record ToolPhaseTimings(
        Long approvalWaitMs,
        Long runtimeWaitMs,
        Long brokerDispatchMs,
        Long deliveryMs) {
    public static final int MAX_JSON_BYTES = PhaseTimingsJson.MAX_JSON_BYTES;
    public static final ToolPhaseTimings EMPTY = new ToolPhaseTimings(null, null, null, null);

    public static final String KEY_APPROVAL_WAIT_MS = "approvalWaitMs";
    public static final String KEY_RUNTIME_WAIT_MS = "runtimeWaitMs";
    public static final String KEY_BROKER_DISPATCH_MS = "brokerDispatchMs";
    public static final String KEY_DELIVERY_MS = "deliveryMs";

    private static final Set<String> ALLOWED_KEYS = Set.of(
            KEY_APPROVAL_WAIT_MS,
            KEY_RUNTIME_WAIT_MS,
            KEY_BROKER_DISPATCH_MS,
            KEY_DELIVERY_MS);

    public ToolPhaseTimings {
        PhaseTimingsJson.requireNonNegative(approvalWaitMs, KEY_APPROVAL_WAIT_MS);
        PhaseTimingsJson.requireNonNegative(runtimeWaitMs, KEY_RUNTIME_WAIT_MS);
        PhaseTimingsJson.requireNonNegative(brokerDispatchMs, KEY_BROKER_DISPATCH_MS);
        PhaseTimingsJson.requireNonNegative(deliveryMs, KEY_DELIVERY_MS);
    }

    public boolean isEmpty() {
        return approvalWaitMs == null
                && runtimeWaitMs == null
                && brokerDispatchMs == null
                && deliveryMs == null;
    }

    /**
     * Merges a non-null incremental update into this value. Non-null fields in {@code update}
     * replace existing values while absent fields retain their previously recorded values.
     */
    public ToolPhaseTimings merge(ToolPhaseTimings update) {
        if (update == null || update.isEmpty()) {
            return this;
        }
        if (isEmpty()) {
            return update;
        }
        return new ToolPhaseTimings(
                update.approvalWaitMs != null ? update.approvalWaitMs : this.approvalWaitMs,
                update.runtimeWaitMs != null ? update.runtimeWaitMs : this.runtimeWaitMs,
                update.brokerDispatchMs != null ? update.brokerDispatchMs : this.brokerDispatchMs,
                update.deliveryMs != null ? update.deliveryMs : this.deliveryMs);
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
        PhaseTimingsJson.putIfPresent(node, KEY_APPROVAL_WAIT_MS, approvalWaitMs);
        PhaseTimingsJson.putIfPresent(node, KEY_RUNTIME_WAIT_MS, runtimeWaitMs);
        PhaseTimingsJson.putIfPresent(node, KEY_BROKER_DISPATCH_MS, brokerDispatchMs);
        PhaseTimingsJson.putIfPresent(node, KEY_DELIVERY_MS, deliveryMs);
        return PhaseTimingsJson.serialize(node);
    }

    /**
     * Strictly parses a serialized Tool phase timings JSON object using a closed allowlist.
     * Returns {@code null} for {@code null}/blank input or an all-null object; throws
     * {@link IllegalArgumentException} for unknown keys, negative values, wrong types, or
     * payloads exceeding {@link #MAX_JSON_BYTES}.
     */
    public static ToolPhaseTimings parse(String rawJson) {
        ObjectNode object = PhaseTimingsJson.parseAllowlistedObject(
                rawJson, ALLOWED_KEYS, "tool phase timings");
        if (object == null) {
            return null;
        }
        ToolPhaseTimings parsed = new ToolPhaseTimings(
                PhaseTimingsJson.readNonNegativeLong(object, KEY_APPROVAL_WAIT_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_RUNTIME_WAIT_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_BROKER_DISPATCH_MS),
                PhaseTimingsJson.readNonNegativeLong(object, KEY_DELIVERY_MS));
        return parsed.isEmpty() ? null : parsed;
    }

    /**
     * Parses a persisted JSON value, returning {@code null} instead of throwing when the stored
     * payload is malformed so diagnostic reads never disrupt primary execution paths.
     */
    public static ToolPhaseTimings parseOrNull(String rawJson) {
        try {
            return parse(rawJson);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }
}
