package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Set;

/**
 * The delegation that asks for a new Session: the delegating Session, its
 * child run, and the people besides the new Session's creator whose access to
 * the destination the creation must confirm.
 */
public record DelegationOrigin(String sessionId, String childRunId,
        Set<String> otherPeople) {
    public DelegationOrigin {
        otherPeople = Set.copyOf(otherPeople);
    }
}
