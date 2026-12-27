package com.alibaba.qwen.code.managedagent.contracts.event;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;

@FunctionalInterface
public interface EventMessageListener {
    void consume(byte[] body, String messageId);

    default void consume(byte[] body, String messageId, ManagedTracer.SpanHandle span) {
        consume(body, messageId);
    }
}
