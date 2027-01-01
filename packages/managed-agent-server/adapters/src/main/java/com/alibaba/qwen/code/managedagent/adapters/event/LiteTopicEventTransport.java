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

import java.io.Closeable;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/**
 * Publishes {@code authoritative_journal} envelopes to per-Session LiteTopics
 * (design 2026-10-04-managed-agent-event-transport, phase MQ2b). The committed
 * journal facts arrive as the raw record bytes on the committing thread; this
 * adapter copies the bytes onto a bounded single-thread queue so JSON
 * parsing, envelope derivation and RocketMQ client request preparation never
 * block or contend on the committing thread. Delivery is best-effort — a full
 * queue drops the record and failures never propagate, because consumers
 * reconcile against SQL and a dropped notice only delays a wake or a
 * materialization.
 *
 * <p>A {@code wake.requested} envelope is also sent to the shared wake
 * bootstrap LiteTopic (phase MQ2c, the §11 routing decision): a Session whose
 * wake nobody owns yet has no subscriber on its own LiteTopic, so the
 * bootstrap lane is how any node learns of it and attempts activation
 * through the fence.
 */
public class LiteTopicEventTransport implements JournalEventTransport, Closeable {
    private static final Logger LOG = LoggerFactory.getLogger(
            LiteTopicEventTransport.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    // The managed_session_commit_v1 marker and any non-event record carry a
    // different subtype and are not events.
    private static final String EVENT_SUBTYPE = "managed_session_event_v1";
    private static final int QUEUE_CAPACITY = 1024;

    private final ProducerRetryBuffer buffer;
    private final String wakeBootstrapLiteTopic;
    private final int wakeBootstrapShards;
    private final Executor executor;
    private final ExecutorService ownedExecutor;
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
        ExecutorService owned = defaultExecutor();
        this.executor = owned;
        this.ownedExecutor = owned;
    }

    LiteTopicEventTransport(Producer producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards,
            Executor executor) {
        this(() -> producer, provider, topic, wakeBootstrapLiteTopic,
                wakeBootstrapShards, executor);
    }

    LiteTopicEventTransport(Supplier<Producer> producer,
            ClientServiceProvider provider, String topic,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards,
            Executor executor) {
        this(new ProducerRetryBuffer(producer, provider, topic, 0,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15)),
                wakeBootstrapLiteTopic, wakeBootstrapShards, executor);
    }

    LiteTopicEventTransport(ProducerRetryBuffer buffer,
            String wakeBootstrapLiteTopic, int wakeBootstrapShards,
            Executor executor) {
        WakeBootstrapLanes.validate(wakeBootstrapLiteTopic, wakeBootstrapShards);
        this.buffer = Objects.requireNonNull(buffer, "buffer");
        this.wakeBootstrapLiteTopic = wakeBootstrapLiteTopic.trim();
        this.wakeBootstrapShards = wakeBootstrapShards;
        this.executor = Objects.requireNonNull(executor, "executor");
        this.ownedExecutor = null;
    }

    private static ExecutorService defaultExecutor() {
        return new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(QUEUE_CAPACITY),
                Thread.ofPlatform().daemon().name("event-transport-journal").factory(),
                new ThreadPoolExecutor.AbortPolicy());
    }

    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    /** Stops the distribution thread; the shared producer is the config's. */
    @Override
    public void close() {
        if (ownedExecutor != null) {
            ownedExecutor.shutdown();
            try {
                ownedExecutor.awaitTermination(2, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /** Publish one envelope per event in a committed journal record. */
    @Override
    public void publishCommitted(byte[] recordBytes) {
        if (recordBytes == null || recordBytes.length == 0) {
            return;
        }
        byte[] copy = recordBytes.clone();
        ManagedTracer activeTracer = this.tracer;
        try {
            executor.execute(activeTracer.wrap(() -> distribute(copy, activeTracer)));
        } catch (RejectedExecutionException full) {
            LOG.warn("authoritative_journal distribution refused the record"
                    + " (queue full or shutting down); dropped committed"
                    + " journal record ({} bytes)", copy.length);
        }
    }

    private void distribute(byte[] recordBytes, ManagedTracer activeTracer) {
        List<ManagedEventEnvelope> envelopes;
        try {
            envelopes = envelopesOf(recordBytes);
        } catch (RuntimeException failure) {
            LOG.error("could not read a committed journal record; its events"
                    + " are not published", failure);
            return;
        }
        for (ManagedEventEnvelope envelope : envelopes) {
            publish(envelope, envelope.sessionId(), activeTracer);
            if (ManagedEventEnvelopes.KIND_WAKE_REQUESTED.equals(
                    envelope.kind())) {
                publish(envelope, WakeBootstrapLanes.liteTopicForValidated(
                        wakeBootstrapLiteTopic, wakeBootstrapShards,
                        envelope.sessionId()), activeTracer);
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

    private void publish(ManagedEventEnvelope envelope, String liteTopic,
            ManagedTracer activeTracer) {
        buffer.publish(liteTopic, envelope, activeTracer);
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
