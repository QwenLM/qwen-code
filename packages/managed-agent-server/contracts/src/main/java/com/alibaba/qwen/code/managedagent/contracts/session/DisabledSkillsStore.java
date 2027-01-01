package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.List;

/** The Skills that the host of a Session disabled. */
public interface DisabledSkillsStore {
    /** The Session's sorted names, empty for none; revision zero means that the Session never had any. */
    record SessionDisabledSkills(long revision, List<String> names) { }

    /** Whether the deployment lets a host disable Skills. */
    boolean enabled();

    SessionDisabledSkills read(String tenantId, String sessionId);

    /** Replaces the whole list, or answers the recorded result of the same idempotency key. */
    SessionDisabledSkills replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, List<String> names, boolean harnessSupported);
}
