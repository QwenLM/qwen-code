package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Set;
import java.util.regex.Pattern;

/**
 * The Harness 409 codes that heal on their own: a fenced predecessor's
 * writer lease lapses, a writer whose boot lease lapsed re-acquires once its
 * boot polls again, a busy or briefly unavailable Workspace frees up,
 * a closing Session finishes, a full cold-open admission slot frees up.
 * A public route crosses them as the retryable 503, never as a conflict
 * a client reads as final.
 *
 * <p>{@code hosted_session_blocked} is deliberately excluded: a recovery
 * block can lift, but the cleanup-blocked paths may never do so, so a
 * retry cannot be promised. The scanner still re-drives this code after a
 * refused fire; the public route does not promise the same.
 * {@code hosted_session_teardown_blocked} is excluded for the same
 * reason: an uncertain teardown only an operator or the lifecycle
 * authority reconciles is a refusal, not a wait. Every other 409 stays
 * a conflict for the same reason.
 */
public final class HarnessConflictCodes {
    private static final Set<String> TRANSIENT = Set.of(
            "managed_session_writer_conflict", "managed_session_writer_boot_lapsed", "workspace_busy",
            "workspace_unavailable", "hosted_session_closing",
            "hosted_session_open_busy");

    private static final Set<String> POOL_OWNERSHIP_WAIT_CODES = Set.of(
            "harness_owner_still_live", "harness_placement_changed",
            "harness_placement_quiescing", "harness_placement_released");

    public static boolean isTransient(String code) {
        return code != null && TRANSIENT.contains(code);
    }

    public static boolean isPoolOwnershipWait(String code) {
        return code != null && POOL_OWNERSHIP_WAIT_CODES.contains(code);
    }

    // Tolerates whitespace around the colon and still matches a body
    // truncated mid-JSON, where a full parse would fail. Error codes are
    // plain identifiers, so the value never carries an escaped quote.
    private static final Pattern BODY_CODE = Pattern.compile(
            "\"code\"\\s*:\\s*\"([^\"]*)\"");

    /** The first {@code code} field named in a Harness error body, or null. */
    public static String bodyCode(String body) {
        if (body == null) {
            return null;
        }
        var matcher = BODY_CODE.matcher(body);
        return matcher.find() ? matcher.group(1) : null;
    }

    private HarnessConflictCodes() {
    }
}
