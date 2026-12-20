package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;

import java.util.List;
import java.util.Optional;

public interface WakeRecoveryStore {
    /** {@code stamped}: a clean suspension certified a due deliverable input at this revision. */
    public record Candidate(String tenantId, String workspaceId, String sessionId,
            long journalRevision, long committedSequence, long compactedThroughRevision,
            String parentSessionId, String parentChildRunId, boolean stamped) {
    }

    public List<Candidate> findPending(String defaultWorkspace, int limit);

    public boolean claim(Candidate candidate);

    public Optional<Boolean> hasPendingInput(Candidate candidate);

    public boolean recordPending(Candidate candidate, boolean pending);

    /** The admission context of the Session's latest traced Turn, which the wake continues; null when none. */
    public TraceContext latestTurnTraceContext(Candidate candidate);
}
