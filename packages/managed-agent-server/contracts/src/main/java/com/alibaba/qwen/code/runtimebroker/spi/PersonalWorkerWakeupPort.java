package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.function.BiConsumer;

/**
 * Optional cross-replica wakeup SPI for Personal NAT Worker relay delivery.
 *
 * <p>Single-node and MySQL-only deployments rely on the default {@link #NOOP}
 * implementation (in-process wakeup + bounded SQL poll). Multi-tenant clusters
 * with an event bus (e.g. RocketMQ LITE) may supply an implementation to wake
 * remote replicas holding active worker polls immediately.
 */
public interface PersonalWorkerWakeupPort {
    PersonalWorkerWakeupPort NOOP = new PersonalWorkerWakeupPort() {};

    default void notifyWorkAvailable(String tenantId, String nodeId) {}

    default AutoCloseable subscribe(BiConsumer<String, String> listener) {
        return () -> {};
    }
}
