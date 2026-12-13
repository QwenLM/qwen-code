package com.alibaba.qwen.code.managedagent.adapters.event;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.SendReceipt;
import org.apache.rocketmq.client.java.exception.BadRequestException;
import org.apache.rocketmq.client.java.exception.ProxyTimeoutException;
import org.apache.rocketmq.client.java.exception.UnsupportedException;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ProducerRetryBufferTest {
    private static final String TOPIC = "qwen-managed-events";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final ClientServiceProvider REAL_PROVIDER = ClientServiceProvider.loadService();

    private static ManagedEventEnvelope envelope(String stream, String sessionId, long sequence) {
        return new ManagedEventEnvelope(
                1, "t1", "w1", sessionId, stream, sequence, "evt-" + sequence,
                ManagedEventEnvelopes.STREAM_PUBLIC_EVENT.equals(stream) ? "turn.completed" : "wake.requested",
                1_760_000_000_000L + sequence, new ManagedEventEnvelope.PayloadRef(DIGEST));
    }

    @Test
    void healthyHotPathSendsDirectlyWithoutBuffering() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));
        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                () -> producer, REAL_PROVIDER, TOPIC, 16,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15));

        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);

        verify(producer, times(1)).sendAsync(any());
        assertEquals(0, buffer.bufferedCount());
        assertEquals(0L, buffer.droppedCount());
    }

    @Test
    void buffersWhileDegradedAndFlushesImmediatelyOnConnect() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));
        AtomicReference<Producer> holder = new AtomicReference<>();
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 16,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(15));

        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);
        buffer.publish("qwen-wake-bootstrap-0",
                envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 2), ManagedTracer.NOOP);
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT, "s1", 3),
                ManagedTracer.NOOP);

        verify(producer, never()).sendAsync(any());
        assertEquals(3, buffer.bufferedCount());
        assertEquals(0L, buffer.droppedCount());

        holder.set(producer);
        buffer.onProducerConnected();

        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(3)).sendAsync(sent.capture());
        assertEquals(List.of("evt-1", "evt-2", "evt-3"),
                sent.getAllValues().stream().map(m -> m.getKeys().iterator().next()).toList());
        assertEquals(0, buffer.bufferedCount());
        assertEquals(0L, buffer.droppedCount());
    }

    @Test
    void buffersTransientFailuresProbesWithExponentialBackoffAndDrainsOnRecovery() {
        Producer producer = mock(Producer.class);
        AtomicLong clock = new AtomicLong(10_000_000_000L);
        CompletableFuture<SendReceipt> failed1 = CompletableFuture.failedFuture(
                new ProxyTimeoutException(50400, "req-1", "proxy frozen"));
        CompletableFuture<SendReceipt> failedProbe1 = CompletableFuture.failedFuture(
                new ClientException("still frozen"));
        CompletableFuture<SendReceipt> failedProbe2 = CompletableFuture.failedFuture(
                new ClientException("still frozen"));
        when(producer.sendAsync(any())).thenReturn(
                failed1,
                failedProbe1,
                failedProbe2,
                CompletableFuture.completedFuture(null),
                CompletableFuture.completedFuture(null),
                CompletableFuture.completedFuture(null));

        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                () -> producer, REAL_PROVIDER, TOPIC, 16,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));

        // Direct send fails transiently -> enters buffer with 1s initial backoff.
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);
        // Subsequent sends while buffering go straight to the bounded buffer (non-blocking).
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 2),
                ManagedTracer.NOOP);
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT, "s1", 3),
                ManagedTracer.NOOP);
        verify(producer, times(1)).sendAsync(any());
        assertEquals(3, buffer.bufferedCount());

        // Before 1s backoff expires, flush does nothing.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        buffer.flush();
        verify(producer, times(1)).sendAsync(any());

        // At +1s, sends exactly 1 probe (not all 3). Probe fails -> backoff doubles to 2s.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        buffer.flush();
        verify(producer, times(2)).sendAsync(any());
        assertEquals(3, buffer.bufferedCount());

        // At +1.5s (< 2s), skipped.
        clock.addAndGet(Duration.ofMillis(1500).toNanos());
        buffer.flush();
        verify(producer, times(2)).sendAsync(any());

        // At +2s, probe 2 fails -> backoff doubles to 4s cap.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        buffer.flush();
        verify(producer, times(3)).sendAsync(any());
        assertEquals(3, buffer.bufferedCount());

        // At +3.9s (< 4s), skipped.
        clock.addAndGet(Duration.ofMillis(3900).toNanos());
        buffer.flush();
        verify(producer, times(3)).sendAsync(any());

        // At +4s, probe succeeds -> immediately drains the remaining 2 envelopes in the same flush.
        clock.addAndGet(Duration.ofMillis(100).toNanos());
        buffer.flush();
        verify(producer, times(6)).sendAsync(any());
        assertEquals(0, buffer.bufferedCount());
        assertEquals(0L, buffer.droppedCount());
    }

    @Test
    void enforcesCapacityBoundAcrossQueuedAndInFlightAndDropsNewestOnOverflow() {
        Producer producer = mock(Producer.class);
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        CompletableFuture<SendReceipt> pendingProbe = new CompletableFuture<>();
        when(producer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new ClientException("down")),
                pendingProbe,
                CompletableFuture.completedFuture(null),
                CompletableFuture.completedFuture(null));

        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                () -> producer, REAL_PROVIDER, TOPIC, 2,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));

        // Fill capacity (2): e1 fails into buffer, e2 queued, e3 overflows (drop-newest).
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 2),
                ManagedTracer.NOOP);
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 3),
                ManagedTracer.NOOP);
        assertEquals(2, buffer.bufferedCount());
        assertEquals(1L, buffer.droppedCount());

        // Launch probe for e1 (1 in-flight + 1 queued == capacity 2): e4 must still overflow.
        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        buffer.flush();
        assertEquals(2, buffer.bufferedCount());
        buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 4),
                ManagedTracer.NOOP);
        assertEquals(2, buffer.bufferedCount());
        assertEquals(2L, buffer.droppedCount());

        // Probe fails transiently -> e1 returns to front without dropping e1 or e2.
        pendingProbe.completeExceptionally(new ClientException("still down"));
        assertEquals(2, buffer.bufferedCount());
        assertEquals(2L, buffer.droppedCount());

        // Next probe after 2s backoff succeeds and drains e1 and e2.
        clock.addAndGet(Duration.ofSeconds(2).toNanos());
        buffer.flush();
        assertEquals(0, buffer.bufferedCount());
        assertEquals(2L, buffer.droppedCount());
        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(4)).sendAsync(sent.capture());
        List<String> finalKeys = sent.getAllValues().subList(2, 4).stream()
                .map(m -> m.getKeys().iterator().next()).toList();
        assertEquals(List.of("evt-1", "evt-2"), finalKeys);
    }

    @Test
    void dropsPermanentRefusalsAndBuildFailuresWithoutPoisonPillingQueue() {
        Producer producer = mock(Producer.class);
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        when(producer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new BadRequestException(40014, "req-bad", "bad type")),
                CompletableFuture.failedFuture(new UnsupportedException(50100, "req-unsup", "unsupported")),
                CompletableFuture.failedFuture(new IllegalArgumentException("bad arg")));

        ProducerRetryBuffer directBuffer = new ProducerRetryBuffer(
                () -> producer, REAL_PROVIDER, TOPIC, 8,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));

        for (long seq = 1; seq <= 3; seq++) {
            directBuffer.publish("s1",
                    envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", seq), ManagedTracer.NOOP);
        }
        assertEquals(0, directBuffer.bufferedCount());
        assertEquals(3L, directBuffer.droppedCount());

        // When a poison pill enters during degraded state, permanent failure during flush drops it
        // and still drains the healthy envelope behind it.
        AtomicReference<Producer> holder = new AtomicReference<>();
        Producer retryProducer = mock(Producer.class);
        when(retryProducer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new BadRequestException(40014, "req-poison", "bad message")),
                CompletableFuture.completedFuture(null));
        ProducerRetryBuffer retryBuffer = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 8, 1,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        retryBuffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 10),
                ManagedTracer.NOOP);
        retryBuffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 11),
                ManagedTracer.NOOP);

        holder.set(retryProducer);
        retryBuffer.onProducerConnected();
        verify(retryProducer, times(2)).sendAsync(any());
        assertEquals(0, retryBuffer.bufferedCount());
        assertEquals(1L, retryBuffer.droppedCount());

        // A lone poison pill that first failed transiently and then fails permanently on probe
        // must clear backoff/buffering so the next healthy envelope sends directly without waiting.
        Producer probeProducer = mock(Producer.class);
        when(probeProducer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new ProxyTimeoutException(50400, "req-t", "timeout")),
                CompletableFuture.failedFuture(new BadRequestException(40014, "req-p", "bad type")),
                CompletableFuture.completedFuture(null));
        ProducerRetryBuffer lonePoisonBuffer = new ProducerRetryBuffer(
                () -> probeProducer, REAL_PROVIDER, TOPIC, 8,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        lonePoisonBuffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 20),
                ManagedTracer.NOOP);
        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        lonePoisonBuffer.flush();
        assertEquals(0, lonePoisonBuffer.bufferedCount());
        assertEquals(1L, lonePoisonBuffer.droppedCount());
        // Next publish goes straight through sendDirect without waiting for flush().
        lonePoisonBuffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 21),
                ManagedTracer.NOOP);
        verify(probeProducer, times(3)).sendAsync(any());
        assertEquals(0, lonePoisonBuffer.bufferedCount());
    }

    @Test
    void largeSynchronousFlushDrainsIterativelyWithoutStackOverflow() {
        Producer producer = mock(Producer.class);
        AtomicInteger sentCount = new AtomicInteger();
        when(producer.sendAsync(any())).thenAnswer(invocation -> {
            sentCount.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        });
        AtomicReference<Producer> holder = new AtomicReference<>();
        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 2000, 16,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15));

        for (int i = 1; i <= 2000; i++) {
            buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT, "s1", i),
                    ManagedTracer.NOOP);
        }
        assertEquals(2000, buffer.bufferedCount());

        holder.set(producer);
        buffer.onProducerConnected();
        assertEquals(2000, sentCount.get());
        assertEquals(0, buffer.bufferedCount());
        assertEquals(0L, buffer.droppedCount());
    }

    @Test
    void zeroCapacityDisablesBufferingAndCloseDiscardsRemainingEnvelopes() {
        AtomicReference<Producer> holder = new AtomicReference<>();
        ProducerRetryBuffer disabled = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 0,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15));
        disabled.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);
        assertEquals(0, disabled.bufferedCount());
        assertEquals(1L, disabled.droppedCount());

        ProducerRetryBuffer closing = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 8,
                System::nanoTime, Duration.ofSeconds(1), Duration.ofSeconds(15));
        closing.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 1),
                ManagedTracer.NOOP);
        closing.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 2),
                ManagedTracer.NOOP);
        assertEquals(2, closing.bufferedCount());

        closing.close();
        assertEquals(0, closing.bufferedCount());
        assertEquals(2L, closing.droppedCount());

        // Publishing after close drops immediately.
        closing.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 3),
                ManagedTracer.NOOP);
        assertEquals(0, closing.bufferedCount());
        assertEquals(3L, closing.droppedCount());

        assertThrows(IllegalStateException.class, () -> ProducerRetryBuffer.validateCapacity(-1));
        assertThrows(IllegalStateException.class,
                () -> ProducerRetryBuffer.validateCapacity(ProducerRetryBuffer.MAX_CAPACITY + 1));
    }

    @Test
    void episodeWarnBurstResetsAfterCleanDrain() {
        Producer producer = mock(Producer.class);
        AtomicReference<Producer> holder = new AtomicReference<>();
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                holder::get, REAL_PROVIDER, TOPIC, 32,
                clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));

        Logger logger = (Logger) LoggerFactory.getLogger(ProducerRetryBuffer.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            // Episode 1: 10 envelopes buffered while degraded -> first 5 warn, rest debug.
            for (int i = 1; i <= 10; i++) {
                buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", i),
                        ManagedTracer.NOOP);
            }
            long episode1Warns = appender.list.stream()
                    .filter(e -> e.getLevel() == Level.WARN && e.getFormattedMessage().contains("buffered"))
                    .count();
            assertEquals(5L, episode1Warns);

            // Drain cleanly.
            when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));
            holder.set(producer);
            buffer.onProducerConnected();
            assertEquals(0, buffer.bufferedCount());

            // Episode 2: a fresh send failure warns again instead of staying suppressed by episode 1.
            List<ILoggingEvent> beforeEpisode2 = new ArrayList<>(appender.list);
            when(producer.sendAsync(any()))
                    .thenReturn(CompletableFuture.failedFuture(new ProxyTimeoutException(50400, "req", "frozen")));
            buffer.publish("s1", envelope(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL, "s1", 11),
                    ManagedTracer.NOOP);
            long episode2Warns = appender.list.subList(beforeEpisode2.size(), appender.list.size()).stream()
                    .filter(e -> e.getLevel() == Level.WARN && e.getFormattedMessage().contains("buffered"))
                    .count();
            assertTrue(episode2Warns >= 1L, "expected new outage episode to log WARN");
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }
}
