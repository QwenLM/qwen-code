package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Validated W3C Trace Context carrier ({@code traceparent} and optional {@code tracestate}).
 *
 * <p>Trace-only metadata: must never enter idempotency digests, canonical payloads, or journal hashes.
 */
public record TraceContext(String traceparent, String tracestate) {
    public static final String TRACEPARENT = "traceparent";
    public static final String TRACESTATE = "tracestate";
    public static final int MAX_TRACEPARENT_LENGTH = 128;
    public static final int MAX_TRACESTATE_BYTES = 512;

    private static final String ZERO_TRACE_ID = "00000000000000000000000000000000";
    private static final String ZERO_SPAN_ID = "0000000000000000";
    private static final Pattern TRACEPARENT_PATTERN = Pattern.compile(
            "^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-[\\x21-\\x7E]+)?$");

    public TraceContext {
        String normalized = normalizeTraceparent(traceparent);
        if (normalized == null) {
            throw new IllegalArgumentException("Invalid W3C traceparent");
        }
        traceparent = normalized;
        tracestate = normalizeTracestate(tracestate);
    }

    /**
     * Parses and validates W3C {@code traceparent} and optional {@code tracestate}.
     * Returns {@code null} when {@code traceparent} is absent or invalid.
     * Malformed {@code tracestate} values are dropped while preserving a valid {@code traceparent}.
     */
    public static TraceContext parse(String rawTraceparent, String rawTracestate) {
        String normalized = normalizeTraceparent(rawTraceparent);
        if (normalized == null) {
            return null;
        }
        return new TraceContext(normalized, normalizeTracestate(rawTracestate));
    }

    public String traceId() {
        return traceparent.substring(3, 35);
    }

    public String spanId() {
        return traceparent.substring(36, 52);
    }

    public boolean isSampled() {
        int flags = Integer.parseInt(traceparent.substring(53, 55), 16);
        return (flags & 1) != 0;
    }

    public TraceContext forceSampled() {
        int flags = Integer.parseInt(traceparent.substring(53, 55), 16);
        if ((flags & 1) != 0) {
            return this;
        }
        String sampledFlags = String.format(Locale.ROOT, "%02x", flags | 1);
        String updated = traceparent.substring(0, 53) + sampledFlags + traceparent.substring(55);
        return new TraceContext(updated, tracestate);
    }

    private static String normalizeTraceparent(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_TRACEPARENT_LENGTH) {
            return null;
        }
        String normalized = trimmed.toLowerCase(Locale.ROOT);
        var matcher = TRACEPARENT_PATTERN.matcher(normalized);
        if (!matcher.matches()) {
            return null;
        }
        String version = matcher.group(1);
        if ("ff".equals(version)) {
            return null;
        }
        if ("00".equals(version) && normalized.length() != 55) {
            return null;
        }
        if (ZERO_TRACE_ID.equals(matcher.group(2)) || ZERO_SPAN_ID.equals(matcher.group(3))) {
            return null;
        }
        return normalized;
    }

    private static String normalizeTracestate(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        byte[] bytes = trimmed.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_TRACESTATE_BYTES) {
            return null;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (ch < 0x20 || ch > 0x7E) {
                return null;
            }
        }
        return trimmed;
    }
}
