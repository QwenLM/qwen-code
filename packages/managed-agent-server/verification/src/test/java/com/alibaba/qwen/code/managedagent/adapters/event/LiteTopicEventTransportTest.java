package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.SendReceipt;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

public class LiteTopicEventTransportTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "t1";
    private static final String WORKSPACE = "w1";
    private static final String SESSION = "s1";
    private static final String BOOTSTRAP = "wake-bootstrap";
    private static final Executor DIRECT = Runnable::run;

    private static String eventRecord(long sequence, String eventId,
            String kind) {
        return "{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\""
                + SESSION + "\",\"managedSession\":{\"v\":1,\"sequence\":"
                + sequence + ",\"eventId\":\"" + eventId + "\",\"sessionKey\":"
                + "{\"tenantId\":\"" + TENANT + "\",\"workspaceId\":\""
                + WORKSPACE + "\",\"sessionId\":\"" + SESSION + "\"},\"kind\":\""
                + kind + "\",\"occurredAt\":1760000000000,\"payload\":{}}}";
    }

    private static String commitMarker() {
        return "{\"subtype\":\"managed_session_commit_v1\",\"sessionId\":\""
                + SESSION + "\",\"managedSession\":{}}";
    }

    private static byte[] journalRecord(String... records) {
        return (String.join("\n", records) + "\n")
                .getBytes(StandardCharsets.UTF_8);
    }

    private static String body(Message message) {
        java.nio.ByteBuffer buffer = message.getBody();
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    @Test
    public void envelopesOfExtractsEventsAndSkipsTheCommitMarker() {
        byte[] recordBytes = journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "wake.requested"),
                commitMarker());
        List<ManagedEventEnvelope> envelopes =
                LiteTopicEventTransport.envelopesOf(recordBytes);
        assertEquals(2, envelopes.size());
        assertEquals("evt-1", envelopes.get(0).eventId());
        assertEquals(1, envelopes.get(0).sequence());
        assertEquals("input.accepted", envelopes.get(0).kind());
        assertEquals(SESSION, envelopes.get(0).sessionId());
        assertEquals(TENANT, envelopes.get(0).tenantId());
        assertEquals(WORKSPACE, envelopes.get(0).workspaceId());
        assertEquals("evt-2", envelopes.get(1).eventId());
        assertEquals("wake.requested", envelopes.get(1).kind());
    }

    @Test
    public void envelopeSerializesToTheCanonicalWireForm() throws Exception {
        byte[] recordBytes = journalRecord(
                eventRecord(7, "evt-7", "input.accepted"), commitMarker());
        ManagedEventEnvelope envelope =
                LiteTopicEventTransport.envelopesOf(recordBytes).get(0);
        String json = ManagedEventEnvelopes.toJson(envelope);
        // canonical form: keys sorted, no spaces.
        assertTrue(json.startsWith("{\"eventId\":\"evt-7\""), json);
        assertTrue(json.contains("\"stream\":\"authoritative_journal\""), json);
        assertTrue(json.contains("\"workspaceId\":\"" + WORKSPACE + "\""), json);
        // the wire form round-trips through the contract parser unchanged.
        assertEquals(envelope,
                ManagedEventEnvelopes.parse(JSON.readTree(json)));
    }

    @Test
    public void publishCommittedSendsOneMessagePerEventToTheSessionLiteTopic() {
        Producer producer = mock(Producer.class);
        CompletableFuture<SendReceipt> ok = CompletableFuture.completedFuture(null);
        when(producer.sendAsync(any())).thenReturn(ok);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "model.attempt"),
                commitMarker()));
        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(captor.capture());
        List<Message> sent = captor.getAllValues();
        assertEquals("journal-parent", sent.get(0).getTopic());
        assertEquals(SESSION, sent.get(0).getLiteTopic().orElseThrow());
        assertEquals(List.of("evt-1"), List.copyOf(sent.get(0).getKeys()));
        String body = body(sent.get(0));
        assertTrue(body.contains("\"eventId\":\"evt-1\""), body);
        assertTrue(body.contains("\"stream\":\"authoritative_journal\""), body);
        assertEquals("evt-2", sent.get(1).getKeys().iterator().next());
        assertEquals(SESSION, sent.get(1).getLiteTopic().orElseThrow());
    }

    // MQ2c: a wake nobody owns has no subscriber on its Session's LiteTopic,
    // so the same envelope also rides the shared bootstrap lane.
    @Test
    public void aWakeAlsoRidesTheBootstrapLiteTopic() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "wake.requested"),
                commitMarker()));
        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(3)).sendAsync(captor.capture());
        List<Message> sent = captor.getAllValues();
        assertEquals(List.of(SESSION, SESSION, BOOTSTRAP), sent.stream()
                .map(message -> message.getLiteTopic().orElseThrow())
                .toList());
        assertEquals("evt-2", sent.get(2).getKeys().iterator().next());
        assertEquals(body(sent.get(1)), body(sent.get(2)));
    }

    @Test
    public void aSynchronouslyRefusedSendNeitherPropagatesNorSkipsTheRest() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenThrow(new IllegalStateException("producer closing"))
                .thenReturn(CompletableFuture.completedFuture(null));
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "wake.requested"), commitMarker()));
        // the session-lane send threw; the bootstrap send still went out.
        verify(producer, times(2)).sendAsync(any());
    }

    @Test
    public void publishCommittedIsolatesASendFailure() {
        Producer producer = mock(Producer.class);
        CompletableFuture<SendReceipt> failed = new CompletableFuture<>();
        failed.completeExceptionally(new IllegalStateException("broker down"));
        when(producer.sendAsync(any())).thenReturn(failed);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        // must not throw even though every send fails.
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"), commitMarker()));
        verify(producer, times(1)).sendAsync(any());
    }

    @Test
    public void publishCommittedNeverThrowsOnAMalformedRecord() {
        Producer producer = mock(Producer.class);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        // A record that is not valid JSON must not propagate — a transport
        // failure never blocks the commit path (#12380).
        transport.publishCommitted("not json".getBytes(StandardCharsets.UTF_8));
        verify(producer, never()).sendAsync(any());
    }

    @Test
    public void publishCommittedDropsWhileDegradedAndSendsOnceProducerAttaches() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        AtomicReference<Producer> holder = new AtomicReference<>();
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                holder::get, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, DIRECT);
        byte[] record = journalRecord(
                eventRecord(1, "evt-1", "wake.requested"), commitMarker());

        // Degraded (no producer yet): drops cleanly without throwing.
        transport.publishCommitted(record);
        verify(producer, never()).sendAsync(any());

        // Once background reconnect attaches a producer, both session and bootstrap sends go out.
        holder.set(producer);
        transport.publishCommitted(record);
        verify(producer, times(2)).sendAsync(any());
    }

    @Test
    public void aFullQueueDropsTheRecordWithoutBlockingTheCommitter() {
        Producer producer = mock(Producer.class);
        Executor full = command -> {
            throw new RejectedExecutionException("queue full");
        };
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, full);

        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"), commitMarker()));

        verify(producer, never()).sendAsync(any());
    }

    @Test
    public void publishCommittedIgnoresNullAndEmptyRecords() {
        Producer producer = mock(Producer.class);
        List<Runnable> queued = new ArrayList<>();
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, queued::add);

        transport.publishCommitted(null);
        transport.publishCommitted(new byte[0]);

        assertTrue(queued.isEmpty());
        verify(producer, never()).sendAsync(any());
    }

    @Test
    public void theRecordBytesAreCopiedBeforeTheCommitterCanMutateThem() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        List<Runnable> queued = new ArrayList<>();
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 1, queued::add);
        byte[] mutable = journalRecord(
                eventRecord(1, "evt-1", "input.accepted"), commitMarker());

        transport.publishCommitted(mutable);
        Arrays.fill(mutable, (byte) 'x');
        queued.forEach(Runnable::run);

        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(1)).sendAsync(captor.capture());
        assertTrue(body(captor.getValue()).contains("\"eventId\":\"evt-1\""));
    }

    @Test
    public void defaultExecutorPublishesAsynchronouslyAndCloseDrainsQueuedRecords()
            throws Exception {
        Producer producer = mock(Producer.class);
        CountDownLatch workerEntered = new CountDownLatch(1);
        CountDownLatch releaseWorker = new CountDownLatch(1);
        CountDownLatch postCloseRan = new CountDownLatch(1);
        AtomicInteger invocations = new AtomicInteger();
        AtomicInteger completed = new AtomicInteger();
        AtomicReference<String> workerThreadName = new AtomicReference<>();
        when(producer.sendAsync(any())).thenAnswer(invocation -> {
            int call = invocations.incrementAndGet();
            if (call == 1) {
                workerThreadName.set(Thread.currentThread().getName());
                workerEntered.countDown();
                assertTrue(releaseWorker.await(5, TimeUnit.SECONDS));
            } else if (call >= 3) {
                postCloseRan.countDown();
            }
            completed.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        });

        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        Thread caller = Thread.currentThread();
        Thread releaser = null;
        try {
            transport.publishCommitted(journalRecord(
                    eventRecord(1, "evt-1", "input.accepted"), commitMarker()));
            assertTrue(workerEntered.await(5, TimeUnit.SECONDS));
            // A second commit returns immediately even while the worker is blocked on the first.
            transport.publishCommitted(journalRecord(
                    eventRecord(2, "evt-2", "input.accepted"), commitMarker()));
            // Release the blocked worker only once close() is actually waiting to drain.
            releaser = Thread.ofPlatform().daemon().start(() -> {
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                while (System.nanoTime() < deadline
                        && !Thread.currentThread().isInterrupted()
                        && caller.getState() != Thread.State.TIMED_WAITING) {
                    LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(2));
                }
                if (caller.getState() == Thread.State.TIMED_WAITING) {
                    releaseWorker.countDown();
                }
            });
            transport.close();
            // close() must drain both the in-flight and queued records before returning.
            assertEquals(2, completed.get());
        } finally {
            releaseWorker.countDown();
            if (releaser != null) {
                releaser.interrupt();
                releaser.join(5_000);
            }
            transport.close();
        }

        assertEquals("event-transport-journal", workerThreadName.get());
        assertNotEquals(Thread.currentThread().getName(), workerThreadName.get());
        verify(producer, times(2)).sendAsync(any());

        // Publishing after close must be rejected by the shut-down executor, never run asynchronously.
        transport.publishCommitted(journalRecord(
                eventRecord(3, "evt-3", "input.accepted"), commitMarker()));
        assertFalse(postCloseRan.await(150, TimeUnit.MILLISECONDS));
        verify(producer, times(2)).sendAsync(any());
    }

    @Test
    public void shardedWakeRoutesDeterministicallyAcrossBootstrapShards() {
        assertEquals(List.of(BOOTSTRAP), WakeBootstrapLanes.liteTopics(BOOTSTRAP, 1));
        assertEquals(BOOTSTRAP, WakeBootstrapLanes.liteTopicFor(BOOTSTRAP, 1, SESSION));

        List<String> shards = WakeBootstrapLanes.liteTopics(" " + BOOTSTRAP + " ", 16);
        assertEquals(16, shards.size());
        assertEquals(BOOTSTRAP + "-0", shards.getFirst());
        assertEquals(BOOTSTRAP + "-15", shards.getLast());

        // "polygenelubricants".hashCode() == Integer.MIN_VALUE; must stay in bounds.
        assertEquals(Integer.MIN_VALUE, "polygenelubricants".hashCode());
        String minHashShard = WakeBootstrapLanes.liteTopicFor(BOOTSTRAP, 16, "polygenelubricants");
        assertTrue(shards.contains(minHashShard), minHashShard);

        Set<String> seen = new HashSet<>();
        for (int i = 0; i < 128; i++) {
            String id = UUID.nameUUIDFromBytes(("session-" + i).getBytes(StandardCharsets.UTF_8)).toString();
            String routed = WakeBootstrapLanes.liteTopicFor(BOOTSTRAP, 16, id);
            assertEquals(routed, WakeBootstrapLanes.liteTopicFor(BOOTSTRAP, 16, id));
            assertTrue(shards.contains(routed), routed);
            seen.add(routed);
        }
        assertTrue(seen.size() >= 12, "expected wakes to spread across shards, got " + seen.size());

        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP, 16, DIRECT);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "wake.requested"), commitMarker()));
        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(captor.capture());
        assertEquals(List.of(SESSION, WakeBootstrapLanes.liteTopicFor(BOOTSTRAP, 16, SESSION)),
                captor.getAllValues().stream().map(message -> message.getLiteTopic().orElseThrow()).toList());

        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics(BOOTSTRAP, 0));
        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics(BOOTSTRAP, -1));
        assertThrows(IllegalStateException.class,
                () -> WakeBootstrapLanes.liteTopics(BOOTSTRAP, WakeBootstrapLanes.MAX_SHARDS + 1));
        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics("   ", 16));
        // Longest derived shard name must stay within the 64-character RocketMQ LiteTopic limit.
        assertEquals(16, WakeBootstrapLanes.liteTopics("a".repeat(61), 16).size());
        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics("a".repeat(62), 16));
        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics("a".repeat(64), 16));
        assertEquals(List.of("a".repeat(64)), WakeBootstrapLanes.liteTopics("a".repeat(64), 1));
        assertThrows(IllegalStateException.class, () -> WakeBootstrapLanes.liteTopics("a".repeat(65), 1));
    }
}
