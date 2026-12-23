package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.java.exception.BadRequestException;
import org.apache.rocketmq.client.java.exception.ForbiddenException;
import org.apache.rocketmq.client.java.exception.LiteSubscriptionQuotaExceededException;
import org.apache.rocketmq.client.java.exception.LiteTopicQuotaExceededException;
import org.apache.rocketmq.client.java.exception.NotFoundException;
import org.apache.rocketmq.client.java.exception.PayloadEmptyException;
import org.apache.rocketmq.client.java.exception.PayloadTooLargeException;
import org.apache.rocketmq.client.java.exception.PaymentRequiredException;
import org.apache.rocketmq.client.java.exception.RequestHeaderFieldsTooLargeException;
import org.apache.rocketmq.client.java.exception.UnauthorizedException;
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
    public static final int MAX_CAPACITY = 65536;
    private static final int DEFAULT_MAX_IN_FLIGHT = 32;
    private static final int WARN_BURST_LIMIT = 5;
    private static final long WARN_SAMPLE_INTERVAL = 50L;
    private static final Logger LOG = LoggerFactory.getLogger(ProducerRetryBuffer.class);

    private record PendingEnvelope(
            String liteTopic,
            ManagedEventEnvelope envelope,
            ManagedTracer tracer,
            TraceContext traceContext) {
    }

    private record Batch(List<PendingEnvelope> items, boolean probe) {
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
    private volatile boolean dropEpisodeActive;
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
        TraceContext captured = activeTracer.currentContext().orElse(null);
        if (capacity == 0) {
            Producer current = producerSupplier.get();
            if (current == null) {
                recordDroppedWithoutBuffer(liteTopic, envelope, "event-transport degraded; broker not connected", null);
                return;
            }
            sendDirectNoBuffer(current, liteTopic, envelope, activeTracer, captured);
            return;
        }
        Producer current = producerSupplier.get();
        if (current != null && !buffering) {
            sendDirect(current, liteTopic, envelope, activeTracer, captured);
            return;
        }
        enqueueIncoming(new PendingEnvelope(liteTopic, envelope, activeTracer, captured));
    }

    void onProducerConnected() {
        if (capacity == 0) {
            if (dropEpisodeActive) {
                synchronized (lock) {
                    episodeDropped = 0L;
                    dropEpisodeActive = false;
                }
            }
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
                Batch batch;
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
                    if (batch.items().isEmpty()) {
                        flushing = false;
                        return;
                    }
                }
                List<PendingEnvelope> items = batch.items();
                for (int i = 0; i < items.size(); i++) {
                    boolean dispatched = false;
                    try {
                        sendRetry(current, items.get(i), batch.probe());
                        dispatched = true;
                    } finally {
                        if (!dispatched) {
                            rollbackUnsent(items, i);
                        }
                    }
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
                    || current instanceof IllegalArgumentException
                    || current instanceof UnauthorizedException
                    || current instanceof PaymentRequiredException
                    || current instanceof ForbiddenException
                    || current instanceof NotFoundException
                    || current instanceof PayloadTooLargeException
                    || current instanceof PayloadEmptyException
                    || current instanceof RequestHeaderFieldsTooLargeException
                    || current instanceof LiteTopicQuotaExceededException
                    || current instanceof LiteSubscriptionQuotaExceededException) {
                return false;
            }
        }
        return true;
    }

    private void sendDirectNoBuffer(
            Producer current, String liteTopic, ManagedEventEnvelope envelope,
            ManagedTracer tracer, TraceContext traceContext) {
        RocketMqMessages.publishAsync(current, provider, topic, liteTopic, envelope, tracer, traceContext, false,
                this::onDirectSuccess,
                failure -> recordDroppedWithoutBuffer(liteTopic, envelope, "message build failed", failure),
                failure -> recordDroppedWithoutBuffer(liteTopic, envelope, "send failed", failure));
    }

    private void sendDirect(
            Producer current, String liteTopic, ManagedEventEnvelope envelope,
            ManagedTracer tracer, TraceContext traceContext) {
        PendingEnvelope pending = new PendingEnvelope(liteTopic, envelope, tracer, traceContext);
        RocketMqMessages.publishAsync(current, provider, topic, liteTopic, envelope, tracer, traceContext, false,
                this::onDirectSuccess,
                failure -> recordPermanentDrop(pending, "message build failed", failure),
                failure -> onDirectSendFailure(pending, failure));
    }

    private void onDirectSuccess() {
        if (!dropEpisodeActive) {
            return;
        }
        synchronized (lock) {
            if (!buffering) {
                episodeDropped = 0L;
                dropEpisodeActive = false;
            }
        }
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
            sendDirect(sendNow, item.liteTopic(), item.envelope(), item.tracer(), item.traceContext());
        } else if (accepted) {
            logBuffered(item, buffered, countInEpisode,
                    degraded ? "event-transport degraded; broker not connected" : "retry buffer draining", null);
        } else {
            logOverflowDrop(item, buffered, countInEpisode, null);
        }
    }

    private Batch pollBatchLocked() {
        if (queue.isEmpty()) {
            return new Batch(List.of(), false);
        }
        if (consecutiveFailures > 0) {
            if (inFlight > 0 || nanoClock.getAsLong() - nextRetryNanos < 0L) {
                return new Batch(List.of(), false);
            }
            PendingEnvelope probe = queue.pollFirst();
            inFlight++;
            updateBufferingLocked();
            return new Batch(List.of(probe), true);
        }
        int budget = Math.min(maxInFlight - inFlight, queue.size());
        if (budget <= 0) {
            return new Batch(List.of(), false);
        }
        List<PendingEnvelope> batch = new ArrayList<>(budget);
        for (int i = 0; i < budget; i++) {
            batch.add(queue.pollFirst());
        }
        inFlight += batch.size();
        updateBufferingLocked();
        return new Batch(batch, false);
    }

    private void rollbackUnsent(List<PendingEnvelope> items, int failedIndex) {
        int remaining = items.size() - failedIndex;
        synchronized (lock) {
            inFlight -= remaining;
            if (closed) {
                droppedCount += remaining;
            } else {
                for (int j = items.size() - 1; j >= failedIndex; j--) {
                    queue.addFirst(items.get(j));
                }
            }
            updateBufferingLocked();
        }
    }

    private void sendRetry(Producer current, PendingEnvelope item, boolean probe) {
        RocketMqMessages.publishAsync(current, provider, topic, item.liteTopic(), item.envelope(),
                item.tracer(), item.traceContext(), true,
                () -> onRetrySuccess(probe),
                failure -> onRetryPermanentFailure(item, probe, "message build failed", failure),
                failure -> onRetrySendFailure(item, probe, failure));
    }

    private void onRetrySuccess(boolean probe) {
        boolean more;
        synchronized (lock) {
            inFlight--;
            if (probe || (queue.isEmpty() && inFlight == 0)) {
                consecutiveFailures = 0;
                backoffNanos = initialBackoffNanos;
                nextRetryNanos = 0L;
            }
            more = !closed && !queue.isEmpty() && consecutiveFailures == 0;
            updateBufferingLocked();
            if (!buffering) {
                episodeBuffered = 0L;
                episodeDropped = 0L;
                dropEpisodeActive = false;
            }
        }
        if (more) {
            flush();
        }
    }

    private void onRetryPermanentFailure(PendingEnvelope item, boolean probe, String reason, Throwable failure) {
        boolean more;
        long countInEpisode;
        synchronized (lock) {
            inFlight--;
            droppedCount++;
            episodeDropped++;
            countInEpisode = episodeDropped;
            dropEpisodeActive = true;
            if (probe || (queue.isEmpty() && inFlight == 0)) {
                consecutiveFailures = 0;
                backoffNanos = initialBackoffNanos;
                nextRetryNanos = 0L;
            }
            more = !closed && !queue.isEmpty() && consecutiveFailures == 0;
            updateBufferingLocked();
            if (!buffering) {
                episodeBuffered = 0L;
                episodeDropped = 0L;
                dropEpisodeActive = false;
            }
        }
        logPermanentDrop(item, countInEpisode, reason, failure);
        if (more) {
            flush();
        }
    }

    private void onRetrySendFailure(PendingEnvelope item, boolean probe, Throwable failure) {
        if (!isRetryableSendFailure(failure)) {
            onRetryPermanentFailure(item, probe, "non-retryable send refusal", failure);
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
        long countInEpisode;
        synchronized (lock) {
            droppedCount++;
            episodeDropped++;
            countInEpisode = episodeDropped;
            dropEpisodeActive = true;
        }
        logPermanentDrop(item, countInEpisode, reason, failure);
    }

    private void recordDroppedWithoutBuffer(
            String liteTopic, ManagedEventEnvelope envelope, String reason, Throwable failure) {
        long countInEpisode;
        synchronized (lock) {
            droppedCount++;
            episodeDropped++;
            countInEpisode = episodeDropped;
            dropEpisodeActive = true;
        }
        if (shouldWarn(countInEpisode)) {
            if (failure == null) {
                LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), liteTopic, reason);
            } else {
                LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                        envelope.stream(), envelope.eventId(), envelope.sessionId(), liteTopic, reason, failure);
            }
        } else {
            LOG.debug("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), liteTopic, reason);
        }
    }

    private void logPermanentDrop(PendingEnvelope item, long countInEpisode, String reason, Throwable failure) {
        ManagedEventEnvelope envelope = item.envelope();
        if (shouldWarn(countInEpisode)) {
            LOG.warn("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(), reason, failure);
        } else {
            LOG.debug("dropped {} envelope eventId={} sessionId={} liteTopic={} ({})",
                    envelope.stream(), envelope.eventId(), envelope.sessionId(), item.liteTopic(), reason);
        }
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
