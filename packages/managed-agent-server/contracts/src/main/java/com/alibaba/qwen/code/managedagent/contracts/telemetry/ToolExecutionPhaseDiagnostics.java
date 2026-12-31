package com.alibaba.qwen.code.managedagent.contracts.telemetry;

/**
 * Sanitized diagnostic read projection for one Managed Tool execution row.
 *
 * <p>{@code traceId} is the validated 32-character lowercase hexadecimal W3C trace identifier
 * extracted from {@code ma_tool_execution.traceparent}; {@code tracestate} and {@code spanId}
 * are never exposed.
 */
public record ToolExecutionPhaseDiagnostics(
        String executionCallId,
        String turnId,
        String toolCallId,
        ToolPhaseTimings phaseTimings,
        String traceId) {
}
