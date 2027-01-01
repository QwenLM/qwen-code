package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.List;
import java.util.Set;

/**
 * The delegation behind a new Session or a new Turn of an existing one: the
 * delegating Session, its child run, and the people besides the acting one
 * whose access to the destination a creation must confirm.
 */
public record DelegationOrigin(String sessionId, String childRunId,
        Set<String> otherPeople, Binding binding, ContextBinding localProject, LocalStack localStack) {
    public static final int MAX_STACK_DEPENDENCIES = 16;

    public DelegationOrigin(String sessionId, String childRunId, Set<String> otherPeople, Binding binding) {
        this(sessionId, childRunId, otherPeople, binding, null, null);
    }

    public DelegationOrigin(String sessionId, String childRunId, Set<String> otherPeople, Binding binding,
            ContextBinding localProject) {
        this(sessionId, childRunId, otherPeople, binding, localProject, null);
    }

    public record Binding(String sourcePromptId, String sourceMode, long sourceRevision,
            String targetWorkspaceId, String targetSessionId, String targetMode,
            long targetRevision, boolean targetPlan) { }

    public record LocalReceipt(String targetSessionId, String childRunId, String targetTurnId, String head,
            String worktreeId, long workspaceGeneration, String commonDirectory, String commonIdentity,
            String recordResourceId) { }

    public record LocalStack(String baseSessionId, List<String> requestedDependsOn,
            List<String> dependsOnSessionIds, List<LocalReceipt> receipts, String baseCommit) {
        public LocalStack {
            requestedDependsOn = requestedDependsOn == null ? null : List.copyOf(requestedDependsOn);
            dependsOnSessionIds = List.copyOf(dependsOnSessionIds);
            receipts = List.copyOf(receipts);
        }

        public List<String> receiptHeads() {
            return receipts.stream().map(LocalReceipt::head).toList();
        }
    }

    /** Ledger-only identity; not sufficient for admission. */
    public DelegationOrigin(String sessionId, String childRunId, Set<String> otherPeople) {
        this(sessionId, childRunId, otherPeople, null);
    }

    public DelegationOrigin {
        otherPeople = Set.copyOf(otherPeople);
    }
}
