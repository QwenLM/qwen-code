package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.Supplier;

/**
 * Publishes {@code authoritative_journal} envelopes to per-Session LiteTopics
 * (design 2026-10-04-managed-agent-event-transport, phase MQ2b). The committed
 * journal facts arrive as the raw record bytes; this adapter derives one
 * envelope per committed event through the frozen-contract mirror and forwards
 * it over RocketMQ. Delivery is best-effort — it never blocks the committing
 * thread and never propagates a failure, because consumers reconcile against
 * SQL and a dropped notice only delays a wake or a materialization.
 *
 * <p>A {@code wake.requested} envelope is also sent to the shared wake
 * bootstrap LiteTopic (phase MQ2c, the §11 routing decision): a Session whose
 * wake nobody owns yet has no subscriber on its own LiteTopic, so the
 * bootstrap lane is how any node learns of it and attempts activation
 * through the fence.
 */
public class LiteTopicEventTransport implements JournalEventTransport {
    private static final Logger LOG = LoggerFactory.getLogger(
            LiteTopicEventTransport.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    // The managed_session_commit_v1 marker and any non-event record carry a
    // different subtype and are not events.
    private static final String EVENT_SUBTYPE = "managed_session_event_v1";

    private final ProducerRetryBuffer buffer;
    private final String wakeBootstrapLiteTopic;
    private final int wakeBootstrapShards;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    public LiteTopicEventTransport(Producer producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic) {
        this(() -> producer, provider, topic, wakeBootstrapLiteTopic, 1);
    }

    public LiteTopicEventTransport(Producer producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards) {
        this(() -> producer, provider, topic, wakeBootstrapLiteTopic, wakeBootstrapShards);
    }

    LiteTopicEventTransport(Supplier<Producer> producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic) {
        this(producer, provider, topic, wakeBootstrapLiteTopic, 1);
    }

    LiteTopicEventTransport(Supplier<Producer> producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards) {
        this(new ProducerRetryBuffer(producer, provider, topic, 0,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15)),
                wakeBootstrapLiteTopic, wakeBootstrapShards);
    }

    LiteTopicEventTransport(ProducerRetryBuffer buffer,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards) {
        WakeBootstrapLanes.validate(wakeBootstrapLiteTopic, wakeBootstrapShards);
        this.buffer = Objects.requireNonNull(buffer, "buffer");
        this.wakeBootstrapLiteTopic = wakeBootstrapLiteTopic.trim();
        this.wakeBootstrapShards = wakeBootstrapShards;
    }

    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    /** Publish one envelope per event in a committed journal record. */
    @Override
    public void publishCommitted(byte[] recordBytes) {
        List<ManagedEventEnvelope> envelopes;
        try {
            envelopes = envelopesOf(recordBytes);
        } catch (RuntimeException failure) {
            LOG.error("could not read a committed journal record; its events"
                    + " are not published", failure);
            return;
        }
        for (ManagedEventEnvelope envelope : envelopes) {
            publish(envelope, envelope.sessionId());
            if (ManagedEventEnvelopes.KIND_WAKE_REQUESTED.equals(
                    envelope.kind())) {
                publish(envelope, WakeBootstrapLanes.liteTopicForValidated(
                        wakeBootstrapLiteTopic, wakeBootstrapShards,
                        envelope.sessionId()));
            }
        }
    }

    /**
     * The committed events of a journal record as envelopes. The record is
     * UTF-8 JSON Lines; each line is a record envelope and the events are the
     * lines whose subtype is a managed-session event.
     */
    static List<ManagedEventEnvelope> envelopesOf(byte[] recordBytes) {
        List<ManagedEventEnvelope> envelopes = new ArrayList<>();
        for (String line : new String(recordBytes, StandardCharsets.UTF_8)
                .split("\n")) {
            if (line.isBlank()) {
                continue;
            }
            JsonNode record = readLine(line);
            if (EVENT_SUBTYPE.equals(record.path("subtype").asText())) {
                envelopes.add(ManagedEventEnvelopes.from(
                        record.required("managedSession")));
            }
        }
        return envelopes;
    }

    private void publish(ManagedEventEnvelope envelope, String liteTopic) {
        buffer.publish(liteTopic, envelope, tracer);
    }

    private static JsonNode readLine(String line) {
        try {
            return JSON.readTree(line);
        } catch (Exception error) {
            throw new IllegalStateException(
                    "journal record line is not valid JSON", error);
        }
    }
}
