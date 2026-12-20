package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.concurrent.CompletionStage;

/**
 * Broker-side cleanup hook used after user-confirmed Personal NAT Worker
 * recovery transitions a blocked binding to {@code LOST} with complete
 * {@code JOURNAL_LOST} + {@code WRITERS_STOPPED} evidence.
 */
public interface PersonalWorkerLostBindingCleaner {
    CompletionStage<Boolean> releaseLostBinding(String bindingId, long generation);
}
