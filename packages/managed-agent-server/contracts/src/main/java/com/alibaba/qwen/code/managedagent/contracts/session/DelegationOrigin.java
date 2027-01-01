package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.Set;

/**
 * The delegation behind a new Session or a new Turn of an existing one: the
 * delegating Session, its child run, and the people besides the acting one
 * whose access to the destination a creation must confirm.
 */
public record DelegationOrigin(String sessionId, String childRunId,
        Set<String> otherPeople, Binding binding, ContextBinding localProject) {
    public DelegationOrigin(String sessionId, String childRunId, Set<String> otherPeople, Binding binding) {
        this(sessionId, childRunId, otherPeople, binding, null);
    }

    public record Binding(String sourcePromptId, String sourceMode, long sourceRevision,
            String targetWorkspaceId, String targetSessionId, String targetMode,
            long targetRevision, boolean targetPlan) {}

    /** Ledger-only identity; not sufficient for admission. */
    public DelegationOrigin(String sessionId, String childRunId, Set<String> otherPeople) {
        this(sessionId, childRunId, otherPeople, null);
    }

    public DelegationOrigin {
        otherPeople = Set.copyOf(otherPeople);
    }
}
