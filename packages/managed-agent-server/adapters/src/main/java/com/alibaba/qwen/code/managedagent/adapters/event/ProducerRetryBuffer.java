package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.java.exception.BadRequestException;
import org.apache.rocketmq.client.java.exception.UnsupportedException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * Non-blocking bounded retry buffer for EventTransport producers (#14250).
 *
 * <p>When the broker is healthy and nothing is buffered, {@link #publish}
 * hands envelopes straight to {@link RocketMqMessages#publishAsync} without
 * acquiring the buffer lock so the post-commit hot path pays zero contention.
 * When the producer is detached ({@code null}, degraded startup under #14249)
 * or an asynchronous send fails transiently, envelopes are buffered up to
 * {@code capacity} (drop-newest on overflow) and drained asynchronously with
 * probe-first exponential backoff once the broker responds again.
 *
 * <p>Capacity invariant: {@code queue.size() + inFlight <= capacity} holds at
 * all times, so transiently failed in-flight retries can always return to the
 * front of the queue without dropping already-accepted envelopes.
 */
final class ProducerRetryBuffer {
    public static final int DEFAULT_CAPACITY = 1024;
    public static final int MAX_CAPACITY = 65536;
    private static final int DEFAULT_MAX_IN_FLIGHT = 32;
    private static final int WARN_BURST_LIMIT = 5;
    private static final long WARN_SAMPLE_INTERVAL = 50L;
    private static final Logger LOG = LoggerFactory.getLogger(ProducerRetryBuffer.class);

    private record PendingEnvelope(
            String liteTopic,
            ManagedEventEnvelope envelope,
            ManagedTracer tracer) {
    }

    private final Supplier<Producer> producerSupplier;
    private final ClientServiceProvider provider;
    private final String topic;
    private final int capacity;
    private final int maxInFlight;
    private final LongSupplier nanoClock;
    private final long initialBackoffNanos;
    private final long maxBackoffNanos;

    private final Object lock = new Object();
    private final ArrayDeque<PendingEnvelope> queue;
    private volatile boolean buffering;
    private int inFlight;
    private long droppedCount;
    private long episodeBuffered;
    private long episodeDropped;
    private int consecutiveFailures;
    private long backoffNanos;
    private long nextRetryNanos;
    private boolean flushing;
    private boolean flushRequested;
    private boolean closed;

    ProducerRetryBuffer(
            Supplier<Producer> producerSupplier,
            ClientServiceProvider provider,
            String topic,
            int capacity,
            LongSupplier nanoClock,
            Duration initialBackoff,
            Duration maxBackoff) {
        this(producerSupplier, provider, topic, capacity, DEFAULT_MAX_IN_FLIGHT,
                nanoClock, initialBackoff, maxBackoff);
    }

    ProducerRetryBuffer(
            Supplier<Producer> producerSupplier,
            ClientServiceProvider provider,
            String topic,
            int capacity,
            int maxInFlight,
            LongSupplier nanoClock,
            Duration initialBackoff,
            Duration maxBackoff) {
        validateCapacity(capacity);
        this.producerSupplier = Objects.requireNonNull(producerSupplier, "producerSupplier");
        this.provider = Objects.requireNonNull(provider, "provider");
        this.topic = Objects.requireNonNull(topic, "topic");
        this.capacity = capacity;
        this.maxInFlight = Math.max(1, maxInFlight);
        this.nanoClock = Objects.requireNonNull(nanoClock, "nanoClock");
        this.initialBackoffNanos = Math.max(0L, Objects.requireNonNull(initialBackoff, "initialBackoff").toNanos());
        this.maxBackoffNanos = Math.max(this.initialBackoffNanos,
                Objects.requireNonNull(maxBackoff, "maxBackoff").toNanos());
        this.queue = new ArrayDeque<>(Math.min(capacity, 256));
    }

    static void validateCapacity(int capacity) {
        if (capacity < 0 || capacity > MAX_CAPACITY) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.producer-retry-buffer-capacity must be between 0 and "
                            + MAX_CAPACITY + " (got " + capacity + ")");
        }
    }

    void publish(String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer) {
        ManagedTracer activeTracer = tracer == null ? ManagedTracer.NOOP : tracer;
        if (capacity == 0) {
            Producer current = producerSupplier.get();
            if (current == null) {
                recordDroppedWithoutBuffer(liteTopic, envelope, "event-transport degraded; broker not connected", null);
                return;
            }
            sendDirectNoBuffer(current, liteTopic, envelope, activeTracer);
            return;
        }
        Producer current = producerSupplier.get();
        if (current != null && !buffering) {
            sendDirect(current, liteTopic, envelope, activeTracer);
            return;
        }
        enqueueIncoming(new PendingEnvelope(liteTopic, envelope, activeTracer));
    }

    void onProducerConnected() {
        if (capacity == 0) {
            return;
        }
        boolean hasWork;
        synchronized (lock) {
            if (closed) {
                return;
            }
            consecutiveFailures = 0;
            backoffNanos = initialBackoffNanos;
            nextRetryNanos = 0L;
            updateBufferingLocked();
            hasWork = !queue.isEmpty();
        }
        if (hasWork) {
            flush();
        }
    }

    void flush() {
        if (capacity == 0 || !buffering) {
            return;
        }
        synchronized (lock) {
            if (closed) {
                return;
            }
            if (flushing) {
                flushRequested = true;
                return;
            }
            flushing = true;
        }
        try {
            while (true) {
                Producer current;
                List<PendingEnvelope> batch;
                synchronized (lock) {
                    flushRequested = false;
                    if (closed || queue.isEmpty()) {
                        updateBufferingLocked();
                        flushing = false;
                        return;
                    }
                    current = producerSupplier.get();
                    if (current == null) {
                        flushing = false;
                        return;
                    }
                    batch = pollBatchLocked();
                    if (batch.isEmpty()) {
                        flushing = false;
                        return;
                    }
                }
                for (PendingEnvelope item : batch) {
                    sendRetry(current, item);
                }
                synchronized (lock) {
                    if (!flushRequested) {
                        flushing = false;
                        return;
                    }
                }
            }
        } catch (Throwable fatal) {
            synchronized (lock) {
                flushing = false;
            }
            throw fatal;
        }
    }

    void close() {
        int discarded;
        synchronized (lock) {
            if (closed) {
                return;
            }
            closed = true;
            discarded = queue.size();
            queue.clear();
            droppedCount += discarded;
            buffering = false;
        }
        if (discarded > 0) {
            LOG.warn("discarded {} buffered event-transport envelope(s) on shutdown", discarded);
        }
    }

    int bufferedCount() {
        synchronized (lock) {
            return queue.size() + inFlight;
        }
    }

    long droppedCount() {
        synchronized (lock) {
            return droppedCount;
        }
    }

    static boolean isRetryableSendFailure(Throwable failure) {
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        for (Throwable current = failure; current != null && visited.add(current); current = current.getCause()) {
            if (current instanceof BadRequestException
                    || current instanceof UnsupportedException
                    || current instanceof IllegalArgumentException) {
                return false;
            }
        }
        return true;
    }

    private void sendDirectNoBuffer(
            Producer current, String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer) {
        RocketMqMessages.publishAsync(current, provider, topic, liteTopic, envelope, tracer,
                () -> {},
                failure -> recordDroppedWithoutBuffer(liteTopic, envelope, "message build failed", failure),
                failure -> recordDroppedWithoutBuffer(liteTopic, envelope, "send failed", failure));
    }

    private void sendDirect(
            Producer current, String liteTopic, ManagedEventEnvelope envelope, ManagedTracer tracer) {
        PendingEnvelope pending = new PendingEnvelope(liteTopic, envelope, tracer);
        RocketMqMessages.publishAsync(current, provider, topic, liteTopic, envelope, tracer,
                () -> {},
                failure -> recordPermanentDrop(pending, "message build failed", failure),
                failure -> onDirectSendFailure(pending, failure));
    }

    private void onDirectSendFailure(PendingEnvelope item, Throwable failure) {
        if (!isRetryableSendFailure(failure)) {
            recordPermanentDrop(item, "non-retryable send refusal", failure);
            return;
        }
        boolean accepted;
        int buffered;
        long countInEpisode;
        synchronized (lock) {
            if (closed || queue.size() + inFlight >= capacity) {
                droppedCount++;
                episodeDropped++;
                countInEpisode = episodeDropped;
                accepted = false;
                buffered = queue.size() + inFlight;
            } else {
                long now = nanoClock.getAsLong();
                if (consecutiveFailures == 0) {
                    if (queue.isEmpty() && inFlight == 0) {
                        episodeBuffered = 0L;
                        episodeDropped = 0L;
                    }
                    consecutiveFailures = 1;
                    nextRetryNanos = now + initialBackoffNanos;
                    backoffNanos = nextBackoff(initialBackoffNanos);
                }
                queue.addLast(item);
                episodeBuffered++;
                countInEpisode = episodeBuffered;
                updateBufferingLocked();
                accepted = true;
                buffered = queue.size() + inFlight;
            }
        }
        if (accepted) {
            logBuffered(item, buffered, countInEpisode, "send failed", failure);
        } else {
            logOverflowDrop(item, buffered, countInEpisode, failure);
        }
    }

    private void enqueueIncoming(PendingEnvelope item) {
        Producer sendNow = null;
        boolean accepted = false;
        boolean degraded = false;
        int buffered = 0;
        long countInEpisode = 0L;
        synchronized (lock) {
            if (!closed) {
                Producer current = producerSupplier.get();
                if (current != null && !buffering) {
                    sendNow = current;
                } else if (queue.size() + inFlight < capacity) {
                    queue.addLast(item);
                    episodeBuffered++;
                    countInEpisode = episodeBuffered;
                    updateBufferingLocked();
                    accepted = true;
                    degraded = current == null;
                    buffered = queue.size() + inFlight;
                } else {
                    droppedCount++;
                    episodeDropped++;
                    countInEpisode = episodeDropped;
                    buffered = queue.size() + inFlight;
                }
            } else {
                droppedCount++;
                episodeDropped++;
                countInEpisode = episodeDropped;
            }
        }
        if (sendNow != null) {
            sendDirect(sendNow, item.liteTopic(), item.envelope(), item.tracer());
        } else if (accepted) {
            logBuffered(item, buffered, countInEpisode,
                    degraded ? "event-transport degraded; broker not connected" : "retry buffer draining", null);
        } else {
            logOverflowDrop(item, buffered, countInEpisode, null);
        }
    }

    private List<PendingEnvelope> pollBatchLocked() {
        if (queue.isEmpty()) {
            return List.of();
        }
        if (consecutiveFailures > 0) {
            if (inFlight > 0 || nanoClock.getAsLong() - nextRetryNanos < 0L) {
                return List.of();
            }
            PendingEnvelope probe = queue.pollFirst();
            inFlight++;
            updateBufferingLocked();
            return List.of(probe);
        }
        int budget = Math.min(maxInFlight - inFlight, queue.size());
        if (budget <= 0) {
            return List.of();
        }
        List<PendingEnvelope> batch = new ArrayList<>(budget);
        for (int i = 0; i < budget; i++) {
            batch.add(queue.pollFirst());
        }
        inFlight += batch.size();
        updateBufferingLocked();
        return batch;
    }

    private void sendRetry(Producer current, PendingEnvelope item) {
        RocketMqMessages.publishAsync(current, provider, topic, item.liteTopic(), item.envelope(), item.tracer(),
                this::onRetrySuccess,
                failure -> onRetryPermanentFailure(item, "message build failed", failure),
                failure -> onRetrySendFailure(item, failure));
    }

    private void onRetrySuccess() {
        boolean more;
        synchronized (lock) {
            inFlight--;
            consecutiveFailures = 0;
            backoffNanos = initialBackoffNanos;
            nextRetryNanos = 0L;
            more = !closed && !queue.isEmpty();
            updateBufferingLocked();
            if (!buffering) {
                episodeBuffered = 0L;
                episodeDropped = 0L;
            }
        }
        if (more) {
            flush();
        }
    }

    private void onRetryPermanentFailure(PendingEnvelope item, String reason, Throwable failure) {
        boolean more;
        synchronized (lock) {
            inFlight--;
            droppedCount++;
            consecutiveFailures = 0;
            backoffNanos = initialBackoffNanos;
            nextRetryNanos = 0L;
            more = !closed && !queue.isEmpty();
            updateBufferingLocked();
            if (!buffering) {
                episodeBuffered = 0L;
                episodeDropped = 0L;
            }
        }
        logPermanentDrop(item, reason, failure);
        if (more) {
            flush();
        }
    }

    private void onRetrySendFailure(PendingEnvelope item, Throwable failure) {
        if (!isRetryableSendFailure(failure)) {
            onRetryPermanentFailure(item, "non-retryable send refusal", failure);
            return;
        }
        long delayMs = -1L;
        int attempt = 0;
        int buffered = 0;
        synchronized (lock) {
            inFlight--;
            if (closed) {
                droppedCount++;
                updateBufferingLocked();
                return;
            }
            queue.addFirst(item);
            long now = nanoClock.getAsLong();
            if (consecutiveFailures == 0 || now - nextRetryNanos >= 0L) {
                consecutiveFailures++;
                long delayNanos = backoffNanos <= 0L ? initialBackoffNanos : backoffNanos;
                nextRetryNanos = now + delayNanos;
                backoffNanos = nextBackoff(delayNanos);
                delayMs = TimeUnit.NANOSECONDS.toMillis(delayNanos);
                attempt = consecutiveFailures;
            }
            buffered = queue.size() + inFlight;
            updateBufferingLocked();
        }
        if (delayMs >= 0L) {
            if (attempt == 1 || attempt % 5 == 0) {
                LOG.warn("event-transport producer retry probe failed (attempt {}, retrying in {} ms, buffered={}/{}):"
                        + " {}", attempt, delayMs, buffered, capacity, failure.toString());
            } else {
                LOG.debug("event-transport producer retry probe failed (attempt {}, retrying in {} ms, buffered={}/{}):"
                        + " {}", attempt, delayMs, buffered, capacity, failure.toString());
            }
        }
    }

    private void recordPermanentDrop(PendingEnvelope item, String reason, Throwable failure) {
        synchronized (lock) {
            droppedCount++;
        }
        logPermanentDrop(item, reason, failure);
    }

    private void recordDroppedWithoutBuffer(
            String liteTopic, ManagedEventEnvelope envelope, String reason, Throwable failure) {
        synchronized (lock) {
            droppedCount++;
        }
        if (failure == null) {
            LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), liteTopic, reason);
        } else {
            LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), liteTopic, reason, failure);
        }
    }

    private void logPermanentDrop(PendingEnvelope item, String reason, Throwable failure) {
        ManagedEventEnvelope envelope = item.envelope();
        LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(), reason, failure);
    }

    private void logBuffered(
            PendingEnvelope item, int buffered, long countInEpisode, String reason, Throwable failure) {
        ManagedEventEnvelope envelope = item.envelope();
        if (shouldWarn(countInEpisode)) {
            if (failure == null) {
                LOG.warn("buffered {} envelope eventId={} sessionId={} liteTopic={} for retry"
                        + " (buffered={}/{}, reason={})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                        buffered, capacity, reason);
            } else {
                LOG.warn("buffered {} envelope eventId={} sessionId={} liteTopic={} for retry"
                        + " (buffered={}/{}, reason={})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                        buffered, capacity, reason, failure);
            }
        } else {
            LOG.debug("buffered {} envelope eventId={} sessionId={} liteTopic={} for retry"
                    + " (buffered={}/{}, reason={})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                    buffered, capacity, reason);
        }
    }

    private void logOverflowDrop(
            PendingEnvelope item, int buffered, long countInEpisode, Throwable failure) {
        ManagedEventEnvelope envelope = item.envelope();
        if (shouldWarn(countInEpisode)) {
            if (failure == null) {
                LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={}"
                        + " (producer retry buffer full or closed: {}/{})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                        buffered, capacity);
            } else {
                LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={}"
                        + " (producer retry buffer full or closed: {}/{})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                        buffered, capacity, failure);
            }
        } else {
            LOG.debug("dropped {} envelope eventId={} sessionId={} liteTopic={}"
                    + " (producer retry buffer full or closed: {}/{})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(),
                    buffered, capacity);
        }
    }

    private static boolean shouldWarn(long countInEpisode) {
        return countInEpisode <= WARN_BURST_LIMIT || countInEpisode % WARN_SAMPLE_INTERVAL == 0L;
    }

    private void updateBufferingLocked() {
        buffering = !closed && (!queue.isEmpty() || inFlight > 0 || consecutiveFailures > 0);
    }

    private long nextBackoff(long currentNanos) {
        if (currentNanos <= 0L) {
            return initialBackoffNanos;
        }
        return currentNanos >= maxBackoffNanos / 2L ? maxBackoffNanos : currentNanos * 2L;
    }
}
