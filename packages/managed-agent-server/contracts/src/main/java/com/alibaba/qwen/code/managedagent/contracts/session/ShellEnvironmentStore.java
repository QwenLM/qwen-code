package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Map;

/** The host-supplied Shell environment of a Session. */
public interface ShellEnvironmentStore {
    /** The Session's values; revision zero means that the Session never had any. */
    record SessionEnvironment(long revision, Map<String, String> values) { }

    /** Whether the deployment lists names that a host may set. */
    boolean enabled();

    SessionEnvironment read(String tenantId, String sessionId);

    /** Replaces all values, or answers the recorded result of the same idempotency key. */
    SessionEnvironment replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, Map<String, String> values, boolean harnessSupported);

    /**
     * The values of a Turn that the Harness started itself, or null when nothing is managed. The first answer
     * for an input is recorded, so a recovered Turn keeps its values. {@code authorize} checks the writer and
     * runs in the same transaction.
     */
    Map<String, String> bindWake(String tenantId, String sessionId, String inputId, Runnable authorize);
}
