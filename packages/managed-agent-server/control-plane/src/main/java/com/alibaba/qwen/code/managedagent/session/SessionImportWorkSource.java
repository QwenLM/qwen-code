package com.alibaba.qwen.code.managedagent.session;

import java.util.List;

/**
 * Pull-only work source bridging {@link SessionImportCoordinator} and {@link HarnessWorkPoll}.
 * Keeps Session import dispatch directly backed by {@code ma_operation} without sharing the
 * unaddressed package-preparation queue.
 */
public interface SessionImportWorkSource {
    String FEATURE = "hosted-session-import/1";
    String START_PATH = "/internal/hosted-session-imports/start";
    String REQUEST_ID_PREFIX = "impdisp_";

    /** Fast check for due Session imports, used by poll ticks to wake capable Harness pollers. */
    boolean hasDueImports();

    /** Claims up to {@code maxSlots} due imports for one concrete poller boot and renders start items. */
    List<HarnessWorkPoll.RequestItem> claimForPoll(String instanceId, String bootId, int maxSlots);

    /** Returns items that failed to leave on a poll reply back to the durable queue. */
    void onUndelivered(String instanceId, String bootId, List<HarnessWorkPoll.RequestItem> items);

    /**
     * Handles a Harness reply to an import start dispatch.
     *
     * @return {@code true} if {@code requestId} belongs to Session import dispatch, {@code false} otherwise.
     */
    boolean onDispatchReply(String tenantId, String requestId, String instanceId, String bootId,
            int status, byte[] body);

    /** Registers a callback invoked when a new import is queued so idle pollers wake immediately. */
    void onWakeRequested(Runnable listener);
}
