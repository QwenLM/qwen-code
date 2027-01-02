package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;

import java.util.List;
import java.util.Optional;
import java.util.Set;

public interface WakeRecoveryStore {
    /** {@code stamped}: a clean suspension certified a due deliverable input at this revision. */
    public record Candidate(String tenantId, String workspaceId, String sessionId,
            long journalRevision, long committedSequence, long compactedThroughRevision,
            String parentSessionId, String parentChildRunId, boolean stamped) {
    }

    /** Keyset position across the (hinted DESC, wake_retry_at, tenant_id, session_id) order. */
    public record WakeCursor(boolean hinted, long wakeRetryAt, String tenantId, String sessionId) {
    }

    /** One discovered page plus the cursor of its last row, or null when empty. */
    public record PendingPage(List<Candidate> candidates, WakeCursor nextCursor) {
    }

    /** A boot row whose lease lapsed or whose epoch advanced beyond existing heads. */
    public record SuspectBoot(String bootId, long leaseEpoch, long leaseUntil) {
    }

    public List<Candidate> findPending(String defaultWorkspace, int limit);

    /** Snapshot of suspect boots for one scan tick; simple stores have none. */
    public default List<SuspectBoot> suspectBoots() {
        return List.of();
    }

    public default PendingPage findPendingPage(String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after) {
        return new PendingPage(findPending(defaultWorkspace, limit), null);
    }

    public default PendingPage findPendingPage(String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after,
            List<SuspectBoot> suspectBoots) {
        return findPendingPage(defaultWorkspace, limit, excludedKeys, saturatedTenants, after);
    }

    public boolean claim(Candidate candidate);

    public default boolean claim(Candidate candidate, long retryMillis) {
        return claim(candidate);
    }

    public Optional<Boolean> hasPendingInput(Candidate candidate);

    /**
     * Earliest future fire time proven by the latest {@link #hasPendingInput}
     * inspection when the full head holds only deferred loop wakeups, or {@code 0}.
     */
    public default long deferredUntil(Candidate candidate) {
        return 0L;
    }

    /** Advances {@code wake_retry_at} on an unstamped deferred head to its proven due time. */
    public default boolean deferUntil(Candidate candidate, long wakeAtMillis) {
        return false;
    }

    public boolean recordPending(Candidate candidate, boolean pending);

    /** The admission context of the Session's latest traced Turn, which the wake continues; null when none. */
    public TraceContext latestTurnTraceContext(Candidate candidate);
}
