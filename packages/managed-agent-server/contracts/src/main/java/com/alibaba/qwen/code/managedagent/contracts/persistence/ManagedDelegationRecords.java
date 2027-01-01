package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;

import java.math.BigDecimal;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The body of a managed-child_run record of {@code kind:
 * "session_delegation"} (#22906): one Turn in an ordinary Session of another
 * Workspace. That Session is not a child of this one, so the record names it
 * and its Turn but holds no lineage, no definition and no Runtime binding.
 * managed-child-run-record.ts in packages/core holds the same rules, and the
 * shared fixtures there pin both.
 */
public final class ManagedDelegationRecords {
    public static final String KIND = "session_delegation";
    /** Why a delegation ended, by the state its run ended in. */
    public static final Map<String, List<String>> STOP_REASONS = Map.of(
            "settled", List.of("completed"),
            "failed", List.of("target_refused", "target_failed",
                    "quota_exceeded"),
            "cancelled", List.of("stop_requested"));

    private static final Set<String> KEYS = Set.of("kind", "childRunId",
            "ownerScopeId", "completion", "targetWorkspaceId", "inputRef",
            "targetSessionId", "targetTurnId", "resultVersion", "resultRef",
            "terminalReceiptRef", "stopReason", "stopRequested", "run");
    /** The fields that no revision of a delegation may change. */
    private static final List<String> FIXED = List.of("kind", "childRunId",
            "ownerScopeId", "completion", "targetWorkspaceId", "inputRef");
    // Every step of a delegation. The target runs elsewhere, so its
    // execution here is only ever known or not yet known: an unknown
    // dispatch stays at dispatch_started until the control plane's ledger
    // answers it.
    private static final Map<String, List<String>> EXECUTIONS = Map.of(
            "admitted", List.of("intent", "dispatch_started"),
            "running", List.of("running_attached"),
            "settled", List.of("settled"),
            "failed", List.of("not_started_proven", "settled"),
            "cancelled", List.of("not_started_proven", "settled"));
    /** The control plane keys the delegation's ledger row by this identity. */
    private static final int MAX_ID_CHARS = 128;
    // The Task API publishes both target IDs with these bounds.
    private static final int MAX_TARGET_WORKSPACE_ID_CHARS = 128;
    private static final int MAX_TARGET_TURN_ID_CHARS = 64;

    private ManagedDelegationRecords() {
    }

    /**
     * Checks the body. The checks run in the TypeScript validator's order,
     * so both report the same clause of a doubly broken body.
     */
    static void require(JsonNode child) {
        ManagedExtensionRecords.closed(child, KEYS, "childRun");
        // The shared check allows one physical identity, and a deliveryId only
        // for a channel delivery, so the two checks below also exclude both.
        JsonNode run = child.get("run");
        ManagedExtensionRecords.requireRun(run);
        require(!run.get("executionCallId").isNull()
                && run.get("dispatchId").isNull()
                && run.get("definition").isNull()
                && run.get("runtime").isNull(),
                "Session delegation must name its start call and nothing"
                        + " else");
        JsonNode delivery = run.get("delivery");
        require(!delivery.isNull()
                && "session".equals(delivery.get("target").textValue()),
                "Session delegation delivery must target the delegating"
                        + " session");
        String state = run.get("state").textValue();
        String execution = run.get("execution").textValue();
        require(execution != null && EXECUTIONS.getOrDefault(state, List.of())
                .contains(execution), "Session delegation cannot be " + state
                        + " with execution " + execution);
        String completion = child.get("completion").textValue();
        require("tool".equals(completion) || "sent".equals(completion),
                "Session delegation completion must be 'tool' or 'sent'");
        ManagedExtensionRecords.durableRef(child.get("inputRef"), "inputRef");
        JsonNode session = child.get("targetSessionId");
        if (!session.isNull()) {
            ManagedExtensionRecords.id(session, "targetSessionId");
        }
        JsonNode turn = child.get("targetTurnId");
        if (!turn.isNull()) {
            ManagedExtensionRecords.id(turn, "targetTurnId",
                    MAX_TARGET_TURN_ID_CHARS);
        }
        boolean targeted = "running_attached".equals(execution)
                || "settled".equals(execution);
        require(!session.isNull() == targeted && !turn.isNull() == targeted,
                "Session delegation targetSessionId and targetTurnId are set"
                        + " exactly once the target exists");
        JsonNode resultVersion = child.get("resultVersion");
        require(resultVersion.isNumber()
                && Double.isFinite(resultVersion.doubleValue())
                && resultVersion.decimalValue()
                        .compareTo(BigDecimal.ONE) == 0,
                "Session delegation resultVersion must be 1 in schema"
                        + " version 1");
        JsonNode result = child.get("resultRef");
        if (!result.isNull()) {
            ManagedExtensionRecords.durableRef(result, "resultRef");
        }
        JsonNode receipt = child.get("terminalReceiptRef");
        if (!receipt.isNull()) {
            ManagedExtensionRecords.durableRef(receipt, "terminalReceiptRef");
        }
        boolean settled = "settled".equals(state);
        require(!result.isNull() == settled && !receipt.isNull() == settled,
                "Session delegation resultRef and terminalReceiptRef are set"
                        + " exactly when the run settles");
        require(("failed".equals(state) || "cancelled".equals(state))
                == "cancelled".equals(delivery.get("state").textValue()),
                "Session delegation delivery is cancelled exactly when the"
                        + " run ends without a result");
        requireStop(child, run, state);
        require(!"failed".equals(state)
                || "target_refused".equals(child.get("stopReason").textValue())
                        == "not_started_proven".equals(execution),
                "Session delegation stopReason is target_refused exactly when"
                        + " no target ever started");
        ManagedExtensionRecords.id(child.get("childRunId"), "childRunId",
                MAX_ID_CHARS);
        ManagedExtensionRecords.id(child.get("ownerScopeId"), "ownerScopeId");
        ManagedExtensionRecords.id(child.get("targetWorkspaceId"),
                "targetWorkspaceId", MAX_TARGET_WORKSPACE_ID_CHARS);
    }

    private static void requireStop(JsonNode child, JsonNode run,
            String state) {
        JsonNode reasonNode = child.get("stopReason");
        String stopReason = reasonNode.textValue();
        require(reasonNode.isNull() || STOP_REASONS.values().stream()
                .flatMap(Collection::stream).anyMatch(
                        reason -> reason.equals(stopReason)),
                "Child run stopReason is not a closed stop reason");
        require((stopReason == null)
                != ManagedExtensionRecords.TERMINAL.contains(state),
                "Child run stopReason is set exactly when the run ends");
        require(stopReason == null
                || STOP_REASONS.get(state).contains(stopReason),
                "Child run stopReason " + stopReason + " does not fit the "
                        + state + " state");
        JsonNode stopRequested = child.get("stopRequested");
        require(stopRequested.isBoolean(),
                "Child run stopRequested must be boolean");
        require(!"stop_requested".equals(stopReason)
                || stopRequested.booleanValue(),
                "Child run stop_requested needs its stop request");
        String reason = run.get("reason").textValue();
        require("quota_exceeded".equals(stopReason) == (reason != null
                && ManagedExtensionRecords.QUOTA_REASONS.contains(reason)),
                "Child run stopReason is quota_exceeded exactly for a quota"
                        + " reason");
    }

    /** Whether {@code next} may follow {@code previous}, both checked and
     * the previous run not terminal. */
    static boolean isSuccessor(JsonNode previous, JsonNode next) {
        for (String key : FIXED) {
            if (!ManagedExtensionRecords.same(previous.get(key),
                    next.get(key))) {
                return false;
            }
        }
        return ManagedExtensionRecords.isRunSuccessor(previous.get("run"),
                next.get("run"))
                && (!previous.get("stopRequested").booleanValue()
                        || next.get("stopRequested").booleanValue())
                && ManagedExtensionRecords.setOnce(
                        previous.get("targetSessionId"),
                        next.get("targetSessionId"))
                && ManagedExtensionRecords.setOnce(
                        previous.get("targetTurnId"),
                        next.get("targetTurnId"));
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new InvalidRecordException(message + ".");
        }
    }
}
