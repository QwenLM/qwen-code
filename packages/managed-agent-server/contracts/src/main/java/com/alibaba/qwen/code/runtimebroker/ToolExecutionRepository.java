package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;

import java.time.Duration;
import java.time.Instant;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** Persistence boundary for idempotent Tool execution state. */
public interface ToolExecutionRepository {
    /**
     * Adds observational metadata to the identical settled execution; cannot change its outcome.
     */
    public default ToolExecutionRecord attachMeasurements(
            ToolExecutionRecord expected, RuntimeToolMeasurements.Metadata metadata) {
        throw new RuntimeBrokerException(
                501,
                "runtime_tool_v4_unsupported",
                "Measured result persistence is unavailable.",
                false);
    }

    public ToolExecutionRecord findOrCreate(ToolExecutionRecord candidate);

    public ToolExecutionRecord findByExecutionCallId(String executionCallId);

    public ToolExecutionRecord findByIdempotencyKey(String idempotencyKey);

    /** Succeeds only while the stored record still matches {@code expected}
     * on immutable identity, dispatch claim and version, the record is
     * neither terminal nor UNKNOWN, and the caller presents the stored owner
     * and generation with an unexpired lease; returns null otherwise.
     * Implementations must compare and write atomically. */
    public ToolExecutionRecord compareAndSet(ToolExecutionRecord expected,
            ToolExecutionRecord replacement, String owner,
            long dispatchGeneration);

    /** Taking over an expired EXECUTING or CANCEL_REQUESTED claim marks the
     * record UNKNOWN and returns null rather than a claim; an expired
     * DISPATCHING claim is re-granted at the next generation. A live claim on
     * a record that is neither terminal nor UNKNOWN is never written: its
     * owner gets the stored record back and any other caller gets null. For
     * a terminal or UNKNOWN record the call returns null. */
    public ToolExecutionRecord claimDispatch(String executionCallId, String owner,
            Duration leaseDuration);

    /** Hands an expired EXECUTING or CANCEL_REQUESTED claim to {@code owner}
     * without changing its state or generation, so the invocation that
     * already runs is observed and never dispatched again. Returns null while
     * the claim is live and for every other state. */
    public ToolExecutionRecord adoptDispatch(String executionCallId, String owner,
            Duration leaseDuration);

    /**
     * Claims dispatch with evidence derived from the exact payload digest.
     * Repositories that support shared Workspace dispatch admit concurrent
     * reads while fencing writes and indeterminate operations. Existing
     * implementations retain exclusive behavior through this default.
     */
    public default ToolExecutionRecord claimValidatedDispatch(String executionCallId, String owner,
            Duration leaseDuration, VerifiedDispatchPayload payload) {
        return claimDispatch(executionCallId, owner, leaseDuration);
    }

    public ToolExecutionRecord renewDispatch(String executionCallId, String owner,
            long dispatchGeneration, Duration leaseDuration);

    /** Records cancellation intent without requiring the dispatch claim. A
     * PREPARED execution settles as cancelled immediately, since no
     * dispatcher exists to observe the intent. Returns null when the record
     * is missing, already terminal, or no longer at expectedVersion. */
    public ToolExecutionRecord requestCancel(String executionCallId,
            long expectedVersion);

    /** Evidence settlement of a PREPARED execution that was never
     * dispatched: the background-process row's physical end arrives
     * through the owner, never through a dispatch claim. Requires the
     * immutable identity, the current version and state PREPARED; returns
     * null when already terminal or the guard mismatches. */
    public ToolExecutionRecord settlePrepared(ToolExecutionRecord expected,
            Map<String, Object> result, Instant settlementTime);

    /** Settles an UNKNOWN execution through recovery reconciliation. Requires
     * the immutable identity, the current version and state UNKNOWN, but no
     * dispatch claim: a takeover-fenced record's claim is expired by
     * construction, so implementations must not add a lease predicate. */
    public ToolExecutionRecord resolveUnknown(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime);

    /** Evidence-only settlement of EXECUTING, CANCEL_REQUESTED or UNKNOWN.
     * Atomically checks identity and version, without claiming or fencing a
     * dispatch. Preserves the stored dispatch identity and cancellation intent. */
    public ToolExecutionRecord resolveUnsettled(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime);

    /**
     * Marks an unchanged UNKNOWN record ABANDONED on the evidence of a Runtime
     * fence; returns null when the record changed or is no longer UNKNOWN.
     */
    public ToolExecutionRecord abandonFenced(ToolExecutionRecord expected, String evidenceId, Instant time);

    /** At most 100 potentially dispatched executions belonging to this exact
     * Session and binding generation, ordered by execution ID hash. The
     * exclusive cursor is an execution ID, including one already settled. */
    public List<ToolExecutionRecord> findUnsettled(RuntimeSessionRecord session,
            String afterExecutionCallId, int limit);

    /** Non-terminal background-process ledger rows belonging to this exact
     * Session and binding generation, ordered by execution ID hash — the
     * same ownership fence as {@link #findUnsettled}, but found by dispatch
     * mode and non-terminal state instead of a dispatch state, because the
     * background {@code :process} row stays PREPARED between admission and
     * the process's physical end. At most 100 rows per page, and a short
     * page means the scan is exhausted; the exclusive cursor is an
     * execution ID, including one already settled. */
    public List<ToolExecutionRecord> findBackgroundProcesses(RuntimeSessionRecord session,
            String afterExecutionCallId, int limit);

    /** The hold rows (a background Shell process or a Monitor watch) of
     * this Harness Session across all of its Runtime Sessions, in ANY
     * execution state, ordered by execution ID hash — the read a reloaded
     * Harness makes to restore the close's drain obligation after a restart
     * (#13930 R1-2). A hold row's terminal settle is NOT a discharge: the
     * run exiting leaves its Runtime Session unreleased, so the caller owes
     * the release-state filter — a row stops mattering only when that
     * Session's release is durably recorded. Ownership is found by harness
     * session instead of by one Runtime Session, because the held obligation
     * outlives the process that named the turn. The answer is narrowed to
     * the identity and Runtime Session the caller reads, so a store need not
     * materialize non-hold rows it scans past (#13986 review R1-7). At most
     * 100 rows per page, and a short page means the scan is exhausted; the
     * exclusive cursor is an execution ID, including one already settled. */
    public List<ToolHoldRow> findHoldRowsByHarnessSession(String harnessSessionId,
            String afterExecutionCallId, int limit);

    /**
     * At most 100 executions in any state for this exact binding generation,
     * across all Sessions, ordered by execution ID hash. The exclusive cursor
     * is an execution ID and need not remain in any particular state.
     * A null cursor starts the scan; limit must be in [1, 100]. Cursor and
     * returned execution IDs must be well-formed text for unambiguous hashing.
     * This inventory is not a snapshot or proof that physical writers stopped.
     * Custom repositories must implement it before supporting retirement.
     */
    public default List<ToolExecutionRecord> findByBinding(String bindingId,
            long runtimeGeneration, String afterExecutionCallId, int limit) {
        throw new UnsupportedOperationException(
                "Binding execution inventory is unavailable");
    }

    public boolean hasActiveByRuntimeSession(String runtimeSessionId);

    public boolean hasActiveByRuntimeSession(String bindingId, long runtimeGeneration,
            String runtimeSessionId);

    /** Like {@link #hasActiveByRuntimeSession(String, long, String)}, but
     * skipping the named executions: the release drain asks whether anything
     * but the Session's own background processes still runs. */
    public boolean hasActiveByRuntimeSession(String bindingId, long runtimeGeneration,
            String runtimeSessionId,
            Set<String> excludingExecutionCallIds);

    /** Any SETTLED execution of this Runtime Session whose captured output
     * never proved its producer stopped: a capture other than `complete`
     * (both streams sealed by EOF) or `detached` (the live process is its
     * own `:process` row). A `partial` or `unavailable` capture may leave an
     * escaped writer in the Workspace, which the operator-recovery family
     * fences on the mount. Settled rows never change, so this stays true
     * until that recovery runs. The default fails closed like
     * findByBinding's. */
    public default boolean hasUnprovenCaptureByRuntimeSession(String bindingId,
            long runtimeGeneration, String runtimeSessionId) {
        throw new UnsupportedOperationException(
                "Unproven-capture probe is unavailable");
    }

    public static boolean captureStopUnproven(Map<?, ?> result) {
        return result != null && result.get("capture") instanceof Map<?, ?> capture
                && !"complete".equals(capture.get("captureStatus"))
                && !"detached".equals(capture.get("captureStatus"));
    }

    /** Any nonterminal execution still points at this binding generation.
     * UNKNOWN counts as active; terminal uncertainty is not physical stop proof. */
    public boolean hasActiveByBinding(String bindingId, long runtimeGeneration);

    /**
     * Checks for non-terminal tool executions excluding interactive Web Terminal
     * PTY process holds ({@code PREPARED} {@code terminal-attach:*:process}),
     * which represent live interactive shells rather than model tool calls.
     */
    public default boolean hasActiveNonTerminalByBinding(String bindingId, long runtimeGeneration) {
        return hasActiveByBinding(bindingId, runtimeGeneration);
    }

    /**
     * Finds a non-terminal execution currently blocking a shared external
     * Workspace dispatch slot on this binding generation, prioritizing
     * {@code UNKNOWN} occupants. Returns {@code null} when no blocker exists.
     */
    public default ToolExecutionRecord findSharedSlotBlocker(String bindingId,
            long runtimeGeneration, String excludingExecutionCallId,
            boolean sharedRead) {
        return null;
    }

    /**
     * Merges sanitized Tool execution phase timings into {@code ma_tool_execution.phase_timings_json}
     * without altering execution state, version, request digest, or result.
     */
    default void mergePhaseTimings(String executionCallId, ToolPhaseTimings timings) {
    }

    /**
     * Merges sanitized Tool execution phase timings into matching rows identified by
     * {@code (harnessSessionId, turnId, toolCallId)} without altering execution state,
     * version, request digest, or result.
     */
    default int mergePhaseTimingsByToolCall(String harnessSessionId, String turnId,
            String toolCallId, ToolPhaseTimings timings) {
        return 0;
    }

    /**
     * Reads sanitized phase timings and optional validated W3C {@code traceId} (never
     * {@code tracestate} or {@code spanId}) for one Tool execution row.
     */
    default Optional<ToolExecutionPhaseDiagnostics> findPhaseDiagnostics(String executionCallId) {
        return Optional.empty();
    }

    /**
     * Lists sanitized phase timings and optional validated W3C {@code traceId} for Tool
     * executions belonging to a Harness Session ordered by {@code execution_call_id ASC}.
     */
    default List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(
            String harnessSessionId) {
        return List.of();
    }

    /**
     * Lists tenant-scoped sanitized phase timings and optional validated W3C {@code traceId}
     * for Tool executions belonging to {@code (tenantId, harnessSessionId)}.
     */
    default List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(
            String tenantId, String harnessSessionId) {
        return List.of();
    }

    /**
     * Lists sanitized phase timings and optional validated W3C {@code traceId} for Tool
     * executions belonging to a Harness Session matching the given {@code toolCallIds}.
     */
    default List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String harnessSessionId, Collection<String> toolCallIds) {
        return List.of();
    }

    /**
     * Lists tenant-scoped sanitized phase timings and optional validated W3C {@code traceId}
     * for Tool executions belonging to {@code (tenantId, harnessSessionId)} matching
     * {@code toolCallIds}.
     */
    default List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String tenantId, String harnessSessionId, Collection<String> toolCallIds) {
        return List.of();
    }
}
