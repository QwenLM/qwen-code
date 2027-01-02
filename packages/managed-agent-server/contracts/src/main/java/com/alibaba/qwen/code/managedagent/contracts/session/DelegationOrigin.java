package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Set;

/**
 * The delegation behind a new Session or a new Turn of an existing one: the
 * delegating Session, its child run, and the people besides the acting one
 * whose access to the destination a creation must confirm.
 */
public record DelegationOrigin(String sessionId, String childRunId,
        Set<String> otherPeople) {
    public DelegationOrigin {
        otherPeople = Set.copyOf(otherPeople);
    }
}
