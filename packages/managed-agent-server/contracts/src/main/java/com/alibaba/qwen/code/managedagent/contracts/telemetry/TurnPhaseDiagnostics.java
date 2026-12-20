package com.alibaba.qwen.code.managedagent.contracts.telemetry;

/**
 * Sanitized diagnostic read projection for one Managed Turn.
 *
 * <p>{@code traceId} is the validated 32-character lowercase hexadecimal W3C trace identifier
 * extracted from {@code ma_turn.traceparent}; {@code tracestate} and {@code spanId} are never
 * exposed.
 */
public record TurnPhaseDiagnostics(
        String turnId,
        String promptId,
        TurnPhaseTimings phaseTimings,
        String traceId) {
}
