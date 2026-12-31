package com.alibaba.qwen.code.managedagent.contracts.session;

/** The additional instructions that the host of a Session supplies. */
public interface HostInstructionsStore {
    /** The Session's text, empty for none; revision zero means that the Session never had one. */
    record SessionInstructions(long revision, String text) { }

    SessionInstructions read(String tenantId, String sessionId);

    /** Replaces the text, or answers the recorded result of the same idempotency key. */
    SessionInstructions replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, String text, boolean harnessSupported);
}
