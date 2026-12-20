package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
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

    private static final int MAX_TRACESTATE_MEMBERS = 32;
    private static final int MAX_TRACESTATE_VALUE_LENGTH = 256;
    private static final String ZERO_TRACE_ID = "00000000000000000000000000000000";
    private static final String ZERO_SPAN_ID = "0000000000000000";
    private static final Pattern TRACEPARENT_PATTERN = Pattern.compile(
            "^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-[\\x21-\\x7E]+)?$");
    private static final Pattern TRACESTATE_KEY_PATTERN = Pattern.compile(
            "^(?:[a-z][a-z0-9_*/-]{0,255}|[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13})$");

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

    /**
     * Extracts a validated 32-character lowercase hexadecimal W3C {@code traceId}
     * from a raw {@code traceparent} header value, or {@code null} when absent or invalid.
     * Never exposes {@code tracestate} or {@code spanId}.
     */
    public static String extractTraceId(String rawTraceparent) {
        TraceContext parsed = parse(rawTraceparent, null);
        return parsed == null ? null : parsed.traceId();
    }

    /**
     * Validates a 32-character lowercase hexadecimal non-zero W3C {@code traceId},
     * returning it as-is or {@code null} when absent or invalid.
     */
    public static String normalizeTraceId(String rawTraceId) {
        if (rawTraceId == null || rawTraceId.length() != 32 || ZERO_TRACE_ID.equals(rawTraceId)) {
            return null;
        }
        for (int i = 0; i < 32; i++) {
            char ch = rawTraceId.charAt(i);
            boolean hex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f');
            if (!hex) {
                return null;
            }
        }
        return rawTraceId;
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
        String trimmed = trimOws(raw);
        if (trimmed.isEmpty()) {
            return null;
        }
        byte[] bytes = trimmed.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_TRACESTATE_BYTES) {
            return null;
        }
        String[] parts = trimmed.split(",", -1);
        if (parts.length > MAX_TRACESTATE_MEMBERS) {
            return null;
        }
        Set<String> seenKeys = new HashSet<>(parts.length);
        for (String part : parts) {
            String member = trimOws(part);
            if (member.isEmpty()) {
                continue;
            }
            int separator = member.indexOf('=');
            if (separator <= 0 || separator >= member.length() - 1) {
                return null;
            }
            String key = member.substring(0, separator);
            String value = member.substring(separator + 1);
            if (!TRACESTATE_KEY_PATTERN.matcher(key).matches()
                    || !seenKeys.add(key)
                    || !isValidTracestateValue(value)) {
                return null;
            }
        }
        return seenKeys.isEmpty() ? null : trimmed;
    }

    private static String trimOws(String value) {
        int start = 0;
        int end = value.length();
        while (start < end && isOws(value.charAt(start))) {
            start++;
        }
        while (end > start && isOws(value.charAt(end - 1))) {
            end--;
        }
        return value.substring(start, end);
    }

    private static boolean isOws(char ch) {
        return ch == ' ' || ch == '\t';
    }

    private static boolean isValidTracestateValue(String value) {
        int length = value.length();
        if (length == 0 || length > MAX_TRACESTATE_VALUE_LENGTH) {
            return false;
        }
        for (int i = 0; i < length; i++) {
            char ch = value.charAt(i);
            if (ch < 0x20 || ch > 0x7E || ch == ',' || ch == '=') {
                return false;
            }
        }
        return value.charAt(length - 1) != ' ';
    }
}
