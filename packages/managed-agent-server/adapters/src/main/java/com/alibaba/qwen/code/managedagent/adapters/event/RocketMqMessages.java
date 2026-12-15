package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import org.apache.commons.lang3.StringUtils;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.message.MessageBuilder;
import org.apache.rocketmq.client.apis.message.MessageView;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.SendReceipt;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;

public final class RocketMqMessages {
    private static final String SYSTEM = "rocketmq";

    private RocketMqMessages() {
    }

    static void publishAsync(Producer producer, ClientServiceProvider provider, String topic,
            String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer,
            Consumer<Throwable> onBuildFailure, Consumer<Throwable> onSendFailure) {
        publishAsync(producer, provider, topic, liteTopic, envelope, tracer,
                () -> {}, onBuildFailure, onSendFailure);
    }

    static void publishAsync(Producer producer, ClientServiceProvider provider, String topic,
            String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer,
            Runnable onSuccess, Consumer<Throwable> onBuildFailure, Consumer<Throwable> onSendFailure) {
        publishAsync(producer, provider, topic, liteTopic, envelope, tracer, null, false,
                onSuccess, onBuildFailure, onSendFailure);
    }

    static void publishAsync(Producer producer, ClientServiceProvider provider, String topic,
            String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer,
            TraceContext capturedParent, boolean retry,
            Runnable onSuccess, Consumer<Throwable> onBuildFailure, Consumer<Throwable> onSendFailure) {
        var builderSpan = tracer.spanBuilder("managed_agent.event_transport.publish")
                .kind(ManagedTracer.SpanKind.PRODUCER)
                .attribute("messaging.system", SYSTEM)
                .attribute("messaging.destination.name", StringUtils.stripToNull(topic))
                .attribute("messaging.operation.type", "send")
                .attribute("managed_agent.event_transport.stream", StringUtils.stripToNull(envelope.stream()))
                .attribute("managed_agent.event_transport.kind", StringUtils.stripToNull(envelope.kind()))
                .attribute("managed_agent.tenant_id", StringUtils.stripToNull(envelope.tenantId()))
                .attribute("session.id", StringUtils.stripToNull(envelope.sessionId()));
        if (retry) {
            builderSpan.attribute("managed_agent.event_transport.retry", true);
        }
        if (capturedParent != null && tracer.currentContext().isEmpty()) {
            builderSpan.parent(capturedParent);
        }
        ManagedTracer.SpanHandle span = builderSpan.startDetached();
        Message message;
        try {
            MessageBuilder builder = provider.newMessageBuilder()
                    .setTopic(topic)
                    .setLiteTopic(liteTopic)
                    .setKeys(envelope.eventId())
                    .setBody(ManagedEventEnvelopes.toJson(envelope).getBytes(StandardCharsets.UTF_8));
            span.traceContext().ifPresent(trace -> tracer.inject(trace, builder::addProperty));
            message = builder.build();
        } catch (RuntimeException | Error failure) {
            span.recordSafeError(failure);
            span.end();
            if (failure instanceof Error fatal) {
                throw fatal;
            }
            onBuildFailure.accept(failure);
            return;
        }
        CompletableFuture<SendReceipt> future;
        try {
            future = Objects.requireNonNull(producer.sendAsync(message), "producer returned no send future");
        } catch (RuntimeException | Error failure) {
            span.recordSafeError(failure);
            span.end();
            if (failure instanceof Error fatal) {
                throw fatal;
            }
            onSendFailure.accept(failure);
            return;
        }
        future.whenComplete((receipt, failure) -> {
            boolean succeeded = false;
            try {
                if (failure != null) {
                    span.recordSafeError(failure);
                } else {
                    if (receipt != null && receipt.getMessageId() != null) {
                        span.setAttribute("messaging.message.id", receipt.getMessageId().toString());
                    }
                    succeeded = true;
                }
            } finally {
                span.end();
            }
            if (succeeded) {
                onSuccess.run();
            } else {
                onSendFailure.accept(failure);
            }
        });
    }

    public static ConsumeResult consume(EventMessageListener listener, MessageView message) {
        return consume(listener, message, ManagedTracer.NOOP, null);
    }

    public static ConsumeResult consume(EventMessageListener listener, MessageView message,
            ManagedTracer tracer, String consumerGroup) {
        ManagedTracer active = Objects.requireNonNull(tracer, "tracer");
        Map<String, String> properties = message.getProperties();
        TraceContext remote = properties == null ? null : active.extract(properties::get);
        String messageId = message.getMessageId() == null ? null : message.getMessageId().toString();
        var spanBuilder = active.spanBuilder("managed_agent.event_transport.consume")
                .root()
                .parent(remote)
                .kind(ManagedTracer.SpanKind.CONSUMER)
                .attribute("messaging.system", SYSTEM)
                .attribute("messaging.destination.name", StringUtils.stripToNull(message.getTopic()))
                .attribute("messaging.operation.type", "process")
                .attribute("messaging.consumer.group.name", StringUtils.stripToNull(consumerGroup))
                .attribute("messaging.message.id", StringUtils.stripToNull(messageId));
        int deliveryAttempt = message.getDeliveryAttempt();
        if (deliveryAttempt > 0) {
            spanBuilder.attribute("messaging.rocketmq.delivery_attempt", deliveryAttempt);
        }
        long bornTimestamp = message.getBornTimestamp();
        if (bornTimestamp > 0) {
            spanBuilder.attribute("managed_agent.event_transport.lag_ms",
                    Math.max(0L, System.currentTimeMillis() - bornTimestamp));
        }
        return spanBuilder.call(span -> {
            var buffer = message.getBody().duplicate();
            byte[] bytes = new byte[buffer.remaining()];
            buffer.get(bytes);
            listener.consume(bytes, messageId, span);
            return ConsumeResult.SUCCESS;
        });
    }

    public static EventSubscriptions subscriptions(LitePushConsumer consumer) {
        return new EventSubscriptions() {
            public Set<String> getLiteTopicSet() { return consumer.getLiteTopicSet(); }
            public void subscribeLite(String topic) throws Exception { consumer.subscribeLite(topic); }
            public void unsubscribeLite(String topic) throws Exception { consumer.unsubscribeLite(topic); }
            public void close() throws IOException { consumer.close(); }
        };
    }
}
