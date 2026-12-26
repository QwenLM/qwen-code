package com.alibaba.qwen.code.managedagent.adapters.event;

import apache.rocketmq.v2.Code;
import apache.rocketmq.v2.Status;
import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.rocketmq.client.apis.ClientConfiguration;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.SessionCredentials;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumerBuilder;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.ProducerBuilder;
import org.apache.rocketmq.client.java.exception.BadRequestException;
import org.apache.rocketmq.client.java.exception.ForbiddenException;
import org.apache.rocketmq.client.java.exception.InternalErrorException;
import org.apache.rocketmq.client.java.exception.LiteSubscriptionQuotaExceededException;
import org.apache.rocketmq.client.java.exception.LiteTopicQuotaExceededException;
import org.apache.rocketmq.client.java.exception.NotFoundException;
import org.apache.rocketmq.client.java.exception.ProxyTimeoutException;
import org.apache.rocketmq.client.java.exception.StatusChecker;
import org.apache.rocketmq.client.java.exception.TooManyRequestsException;
import org.apache.rocketmq.client.java.exception.UnauthorizedException;
import org.apache.rocketmq.client.java.exception.UnsupportedException;
import org.apache.rocketmq.client.java.rpc.Context;
import org.apache.rocketmq.client.java.rpc.RpcFuture;
import org.apache.rocketmq.shaded.io.grpc.StatusRuntimeException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;

import javax.net.ssl.SSLHandshakeException;

import java.net.ConnectException;
import java.net.UnknownHostException;
import java.time.Duration;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * The startup send probe tells a broker that cannot accept writes apart
 * from a topic whose message type is wrong. Only the second is a
 * deployment misconfiguration, so only it may name the mqadmin remedy.
 */
public class RocketMqEventClientsTest {
    private static final String TOPIC = "qwen-managed-events";

    private ClientServiceProvider provider;
    private Producer producer;
    private ManagedAgentSettings settings;

    @BeforeEach
    void setUp() throws Exception {
        provider = mock(ClientServiceProvider.class);
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class,
                RETURNS_SELF);
        producer = mock(Producer.class);
        when(producerBuilder.build()).thenReturn(producer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);
        // Messages are plain values: build them for real.
        ClientServiceProvider real = ClientServiceProvider.loadService();
        when(provider.newMessageBuilder()).thenAnswer(
                invocation -> real.newMessageBuilder());
        LitePushConsumerBuilder probeBuilder = mock(
                LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder);

        ManagedAgentSettings.EventTransport config =
                mock(ManagedAgentSettings.EventTransport.class);
        when(config.getEndpoints()).thenReturn("127.0.0.1:8081");
        when(config.getTopic()).thenReturn(TOPIC);
        when(config.getNamespace()).thenReturn("");
        when(config.isSslEnabled()).thenReturn(true);
        when(config.getAccessKey()).thenReturn("");
        when(config.getSecretKey()).thenReturn("");
        when(config.getCapabilityProbeGroup()).thenReturn("probe-group");
        when(config.getOwnerGroup()).thenReturn("owner-group");
        when(config.getWakeBootstrapGroup()).thenReturn("wake-group");
        when(config.getWakeBootstrapLiteTopic()).thenReturn("qwen-wake-bootstrap");
        when(config.getWakeBootstrapShards()).thenReturn(WakeBootstrapLanes.DEFAULT_SHARDS);
        when(config.getProducerRetryBufferCapacity()).thenReturn(1024);
        settings = mock(ManagedAgentSettings.class);
        when(settings.getEventTransport()).thenReturn(config);
    }

    // #15892: the broker's disk filled on the runner, so it answered the
    // probe with 50001 and refused the write. The topic was already LITE.
    @Test
    public void aBrokerThatCannotWriteNamesItselfNotTheTopicType()
            throws Exception {
        InternalErrorException unavailable = new InternalErrorException(50001,
                "req-1", "service not available now. It may be caused by one"
                        + " of the following reasons: the broker's disk is"
                        + " full [CL:  0.90 CQ:  0.90 INDEX:  0.90]");
        when(producer.send(any(Message.class))).thenThrow(unavailable);

        IllegalStateException failure = assertThrows(
                IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));

        assertTrue(failure.getMessage().contains("could not write the probe"
                + " message to topic " + TOPIC), failure.getMessage());
        assertTrue(failure.getMessage().contains("disk space"),
                failure.getMessage());
        assertTrue(failure.getMessage().contains("message store"),
                failure.getMessage());
        assertTrue(failure.getMessage().contains("HA state"),
                failure.getMessage());
        assertFalse(failure.getMessage().contains("mqadmin updateTopic"),
                failure.getMessage());
        assertFalse(failure.getMessage().contains("refused a LiteTopic"
                + " message"), failure.getMessage());
        assertSame(unavailable, failure.getCause());
        verify(producer).close();
    }

    // A master or slave store that times out on the probe write is the same
    // class of failure as a full disk: the broker answered and could not
    // persist. The client reports it as ProxyTimeoutException, a sibling of
    // InternalErrorException rather than a subclass, so the arm has to name
    // both or the stopped-store case keeps the topic remedy.
    @Test
    public void aPersistenceTimeoutNamesTheBrokerNotTheTopicType()
            throws Exception {
        ProxyTimeoutException timedOut = new ProxyTimeoutException(50401,
                "req-3", "master persistence timeout");
        when(producer.send(any(Message.class))).thenThrow(timedOut);

        IllegalStateException failure = assertThrows(
                IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));

        assertTrue(failure.getMessage().contains("could not write the probe"
                + " message to topic " + TOPIC), failure.getMessage());
        assertFalse(failure.getMessage().contains("mqadmin updateTopic"),
                failure.getMessage());
        assertFalse(failure.getMessage().contains("refused a LiteTopic"
                + " message"), failure.getMessage());
        assertSame(timedOut, failure.getCause());
        verify(producer).close();
    }

    // Throttling, lite-topic quota and ACL refusals are the same shape of
    // answer — the broker refused the write, the topic's type is fine — and
    // each is its own ClientException sibling. The sharpest is 42901: the
    // probe writes into a lite topic that already exists, so "create it as a
    // LITE topic" is a no-op remedy for an exhausted quota.
    @Test
    public void throttlingQuotaAndAclRefusalsNameTheBrokersLimits()
            throws Exception {
        List<ClientException> refusals = List.of(
                new TooManyRequestsException(42900, "req-4", "too many requests"),
                new LiteTopicQuotaExceededException(42901, "req-5",
                        "lite topic quota exceeded"),
                new LiteSubscriptionQuotaExceededException(42902, "req-6",
                        "lite subscription quota exceeded"),
                new UnauthorizedException(40100, "req-7", "unauthorized"),
                new ForbiddenException(40300, "req-8", "forbidden"));
        for (ClientException refusal : refusals) {
            when(producer.send(any(Message.class))).thenThrow(refusal);

            IllegalStateException failure = assertThrows(
                    IllegalStateException.class,
                    () -> new RocketMqEventClients(provider)
                            .producer(settings));

            assertTrue(failure.getMessage().contains("quota, flow control and"
                    + " ACL state"), failure.getMessage());
            assertFalse(failure.getMessage().contains("mqadmin updateTopic"),
                    failure.getMessage());
            assertFalse(failure.getMessage().contains("refused a LiteTopic"
                    + " message"), failure.getMessage());
            assertSame(refusal, failure.getCause());
        }
        verify(producer, times(refusals.size())).close();
    }

    // 50400 PROXY_TIMEOUT is the proxy failing to get an answer from the
    // broker, so the message must not claim the broker is reachable, and the
    // hint has to name the proxy-to-broker path rather than only the store.
    @Test
    public void aProxyTimeoutDoesNotClaimTheBrokerIsReachable()
            throws Exception {
        when(producer.send(any(Message.class))).thenThrow(
                new ProxyTimeoutException(50400, "req-9",
                        "access broker timeout"));

        IllegalStateException failure = assertThrows(
                IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));

        assertFalse(failure.getMessage().contains("is reachable"),
                failure.getMessage());
        assertTrue(failure.getMessage().contains("could not write the probe"
                + " message to topic " + TOPIC), failure.getMessage());
        assertTrue(failure.getMessage().contains("proxy-to-broker path"),
                failure.getMessage());
        assertFalse(failure.getMessage().contains("mqadmin updateTopic"),
                failure.getMessage());
        verify(producer).close();
    }

    // A NORMAL topic refuses the LITE message with 40014, which the client
    // maps to BadRequestException. That one really is a misconfiguration
    // and keeps the fail-fast remedy.
    @Test
    public void aTopicTypeConflictStillNamesTheMqadminRemedy()
            throws Exception {
        when(producer.send(any(Message.class))).thenThrow(
                new BadRequestException(40014, "req-2", "Message property"
                        + " conflict with message type, expect: NORMAL,"
                        + " actual: LITE"));

        IllegalStateException failure = assertThrows(
                IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));

        assertTrue(failure.getMessage().contains("refused a LiteTopic"
                + " message"), failure.getMessage());
        assertTrue(failure.getMessage().contains("mqadmin updateTopic"
                + " -c <cluster> -t " + TOPIC + " -a +message.type=LITE"),
                failure.getMessage());
        assertEquals(BadRequestException.class, failure.getCause().getClass());
        verify(producer).close();
    }

    // The two branch tests above construct their exceptions, so they pin the
    // probe's branch selection but not the client's code-to-type mapping the
    // selection depends on. Drive the real StatusChecker so a client upgrade
    // that remapped a type conflict onto InternalErrorException fails here,
    // at unit speed, instead of only at the real-broker gate.
    @Test
    public void theClientKeepsTypeConflictsAndWriteRefusalsOnDistinctTypes() {
        RpcFuture<?, ?> future = mock(RpcFuture.class);
        Context context = mock(Context.class);
        when(future.getContext()).thenReturn(context);
        when(context.getRequestId()).thenReturn("probe-request");

        assertEquals(BadRequestException.class, refusalType(40014, future));
        assertEquals(BadRequestException.class, refusalType(40020, future));
        assertEquals(InternalErrorException.class, refusalType(50000, future));
        assertEquals(InternalErrorException.class, refusalType(50001, future));
        assertEquals(InternalErrorException.class, refusalType(50002, future));
        assertEquals(ProxyTimeoutException.class, refusalType(50400, future));
        assertEquals(ProxyTimeoutException.class, refusalType(50401, future));
        assertEquals(ProxyTimeoutException.class, refusalType(50402, future));
        assertEquals(TooManyRequestsException.class, refusalType(42900, future));
        assertEquals(LiteTopicQuotaExceededException.class,
                refusalType(42901, future));
        assertEquals(LiteSubscriptionQuotaExceededException.class,
                refusalType(42902, future));
        assertEquals(UnauthorizedException.class, refusalType(40100, future));
        assertEquals(ForbiddenException.class, refusalType(40300, future));
    }

    private static Class<?> refusalType(int code, RpcFuture<?, ?> future) {
        Status status = Status.newBuilder()
                .setCode(Code.forNumber(code))
                .setMessage("probe")
                .build();
        try {
            StatusChecker.check(status, future);
        } catch (ClientException refusal) {
            return refusal.getClass();
        }
        throw new AssertionError("response code " + code
                + " did not refuse the probe message");
    }

    // #14249: distinguish transport unreachability from broker capability/protocol
    // refusals, failing closed when ambiguous or on TLS/protocol mismatch.
    @Test
    public void isUnreachableDistinguishesTransportOutageFromRefusal() {
        Throwable deadline = new IllegalStateException("Expected the service to be RUNNING",
                new ExecutionException(new StatusRuntimeException(
                        org.apache.rocketmq.shaded.io.grpc.Status.DEADLINE_EXCEEDED
                                .withDescription("deadline exceeded after 2.94s [waiting_for_connection]"))));
        Throwable connectRefused = new IllegalStateException("Expected the service to be RUNNING",
                new ExecutionException(new StatusRuntimeException(
                        org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE
                                .withDescription("io exception")
                                .withCause(new ConnectException("Connection refused")))));
        Throwable unknownHost = new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE
                        .withDescription("Unable to resolve host")
                        .withCause(new UnknownHostException("broker.invalid")));
        assertTrue(RocketMqEventClients.isUnreachable(deadline));
        assertTrue(RocketMqEventClients.isUnreachable(connectRefused));
        assertTrue(RocketMqEventClients.isUnreachable(unknownHost));

        // TLS mismatch (e.g. TLS client against classic non-gRPC broker) must fail closed.
        Throwable tlsMismatch = new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE
                        .withCause(new SSLHandshakeException("not an SSL/TLS record")));
        Throwable unimplemented = new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.UNIMPLEMENTED
                        .withDescription("Method not found"));
        Throwable protocolError = new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.INTERNAL
                        .withDescription("HTTP/2 frame error"));
        assertFalse(RocketMqEventClients.isUnreachable(tlsMismatch));
        assertFalse(RocketMqEventClients.isUnreachable(unimplemented));
        assertFalse(RocketMqEventClients.isUnreachable(protocolError));

        // Concrete RocketMQ protocol exceptions mean the broker/proxy answered.
        for (ClientException refusal : List.of(
                new BadRequestException(40014, "req", "expect NORMAL"),
                new NotFoundException(40401, "req", "topic not found"),
                new UnsupportedException(50100, "req", "unsupported"),
                new InternalErrorException(50001, "req", "disk full"),
                new ProxyTimeoutException(50400, "req", "proxy timeout"),
                new TooManyRequestsException(42900, "req", "throttled"),
                new LiteTopicQuotaExceededException(42901, "req", "quota"),
                new LiteSubscriptionQuotaExceededException(42902, "req", "sub quota"),
                new UnauthorizedException(40100, "req", "unauth"),
                new ForbiddenException(40300, "req", "forbidden"))) {
            assertFalse(RocketMqEventClients.isUnreachable(new ExecutionException(refusal)),
                    refusal.getClass().getSimpleName());
        }
        assertFalse(RocketMqEventClients.isUnreachable(
                new ClientException("regular group cannot use LITE mode")));
        assertFalse(RocketMqEventClients.isUnreachable(new IllegalArgumentException("bad endpoints")));

        // Cyclic causes must not hang.
        RuntimeException first = new RuntimeException("cycle-a");
        RuntimeException second = new RuntimeException("cycle-b", first);
        first.initCause(second);
        assertFalse(RocketMqEventClients.isUnreachable(first));
    }

    @Test
    public void unreachableStartupDegradesBacksOffAndReconnectsAfterProbesPass() throws Exception {
        AtomicLong clock = new AtomicLong(10_000_000_000L);
        StatusRuntimeException unreachable = new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.DEADLINE_EXCEEDED
                        .withDescription("waiting_for_connection"));

        LitePushConsumerBuilder failedProbeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(failedProbeBuilder.build()).thenThrow(
                new IllegalStateException("service failed", new ExecutionException(unreachable)));

        LitePushConsumer probeOk = mock(LitePushConsumer.class);
        LitePushConsumer ownerOk = mock(LitePushConsumer.class);
        LitePushConsumer wakeOk = mock(LitePushConsumer.class);
        when(ownerOk.getLiteTopicSet()).thenReturn(Set.of("s-1"));
        LitePushConsumerBuilder probeOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeOkBuilder.build()).thenReturn(probeOk);
        when(ownerOkBuilder.build()).thenReturn(ownerOk);
        when(wakeOkBuilder.build()).thenReturn(wakeOk);

        // Attempt 0 (startup): unreachable; Attempt 1 (reconnect): still unreachable;
        // Attempt 2 (reconnect): broker recovers and all probes + lanes build.
        when(provider.newLitePushConsumerBuilder()).thenReturn(
                failedProbeBuilder, failedProbeBuilder, probeOkBuilder, ownerOkBuilder, wakeOkBuilder);

        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        EventMessageListener listener = (body, id) -> {};
        AtomicReference<EventSubscriptions> boundOwner = new AtomicReference<>();

        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, boundOwner::set, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);

        assertFalse(clients.isConnected());
        assertNull(pub.current());
        assertSame(owner, boundOwner.get());
        assertTrue(owner.getLiteTopicSet().isEmpty());
        assertEquals(RocketMqEventClients.State.DEGRADED_UNREACHABLE, clients.status().state());
        assertTrue(clients.status().lastError().contains("event-transport broker unreachable at 127.0.0.1:8081"),
                clients.status().lastError());
        verify(provider, never()).newProducerBuilder();

        // Before initial 1s backoff expires, reconnectIfNeeded does nothing.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        assertFalse(clients.reconnectIfNeeded());
        assertEquals(0L, clients.status().reconnectAttempts());

        // At 1s, attempt 1 still fails unreachable; next backoff doubles to 2s.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        assertFalse(clients.reconnectIfNeeded());
        assertEquals(1L, clients.status().reconnectAttempts());
        assertEquals(RocketMqEventClients.State.DEGRADED_UNREACHABLE, clients.status().state());

        // At +1.5s (less than 2s backoff), skipped.
        clock.addAndGet(Duration.ofMillis(1500).toNanos());
        assertFalse(clients.reconnectIfNeeded());
        assertEquals(1L, clients.status().reconnectAttempts());

        // At +2s, attempt 2 succeeds after re-running capability + send probes.
        clock.addAndGet(Duration.ofMillis(500).toNanos());
        assertTrue(clients.reconnectIfNeeded());
        assertTrue(clients.isConnected());
        assertEquals(RocketMqEventClients.State.CONNECTED, clients.status().state());
        assertEquals(2L, clients.status().reconnectAttempts());
        assertNull(clients.status().lastError());
        assertSame(producer, pub.current());
        assertEquals(Set.of("s-1"), owner.getLiteTopicSet());
        verify(probeOk).subscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
        verify(probeOk).unsubscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
        verify(producer).send(any(Message.class));
        for (String shard : WakeBootstrapLanes.liteTopics("qwen-wake-bootstrap",
                WakeBootstrapLanes.DEFAULT_SHARDS)) {
            verify(wakeOk).subscribeLite(shard);
        }

        // Subsequent calls while connected are a fast no-op.
        assertFalse(clients.reconnectIfNeeded());

        wake.close();
        owner.close();
        pub.close();
        verify(wakeOk).close();
        verify(ownerOk).close();
        verify(producer).close();
    }

    @Test
    public void midStartupUnreachableClosesAlreadyBuiltClientsAndRecovers() throws Exception {
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        LitePushConsumer probe1 = mock(LitePushConsumer.class);
        LitePushConsumer owner1 = mock(LitePushConsumer.class);
        LitePushConsumer wake1 = mock(LitePushConsumer.class);
        doThrow(new StatusRuntimeException(org.apache.rocketmq.shaded.io.grpc.Status.DEADLINE_EXCEEDED))
                .when(wake1).subscribeLite("qwen-wake-bootstrap-3");

        LitePushConsumer probe2 = mock(LitePushConsumer.class);
        LitePushConsumer owner2 = mock(LitePushConsumer.class);
        LitePushConsumer wake2 = mock(LitePushConsumer.class);

        LitePushConsumerBuilder pb1 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ob1 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wb1 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder pb2 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ob2 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wb2 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(pb1.build()).thenReturn(probe1);
        when(ob1.build()).thenReturn(owner1);
        when(wb1.build()).thenReturn(wake1);
        when(pb2.build()).thenReturn(probe2);
        when(ob2.build()).thenReturn(owner2);
        when(wb2.build()).thenReturn(wake2);
        when(provider.newLitePushConsumerBuilder()).thenReturn(pb1, ob1, wb1, pb2, ob2, wb2);

        Producer producer2 = mock(Producer.class);
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(producer, producer2);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        EventMessageListener listener = (body, id) -> {};

        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);

        // Wake hit unreachable: previously constructed producer and owner were detached and closed.
        assertFalse(clients.isConnected());
        assertNull(pub.current());
        verify(wake1).close();
        verify(owner1).close();
        verify(producer).close();

        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        assertTrue(clients.reconnectIfNeeded());
        assertSame(producer2, pub.current());
        for (String shard : WakeBootstrapLanes.liteTopics("qwen-wake-bootstrap",
                WakeBootstrapLanes.DEFAULT_SHARDS)) {
            verify(wake2).subscribeLite(shard);
        }

        wake.close();
        owner.close();
        pub.close();
        verify(wake2).close();
        verify(owner2).close();
        verify(producer2).close();
    }

    @Test
    public void brokerReturningMisconfiguredAfterOutageStaysDegradedUntilFixed() throws Exception {
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        LitePushConsumerBuilder unreachableProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(unreachableProbe.build()).thenThrow(new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE
                        .withCause(new ConnectException("Connection refused"))));

        LitePushConsumer probeOk = mock(LitePushConsumer.class);
        LitePushConsumer ownerOk = mock(LitePushConsumer.class);
        LitePushConsumer wakeOk = mock(LitePushConsumer.class);
        LitePushConsumerBuilder probeOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeOkBuilder.build()).thenReturn(probeOk);
        when(ownerOkBuilder.build()).thenReturn(ownerOk);
        when(wakeOkBuilder.build()).thenReturn(wakeOk);
        when(provider.newLitePushConsumerBuilder()).thenReturn(
                unreachableProbe, probeOkBuilder, probeOkBuilder, ownerOkBuilder, wakeOkBuilder);

        Producer badTopicProducer = mock(Producer.class);
        when(badTopicProducer.send(any(Message.class))).thenThrow(
                new BadRequestException(40014, "req-bad", "expect: NORMAL, actual: LITE"));
        Producer goodProducer = mock(Producer.class);
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(badTopicProducer, goodProducer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        EventMessageListener listener = (body, id) -> {};

        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);
        assertEquals(RocketMqEventClients.State.DEGRADED_UNREACHABLE, clients.status().state());

        // Broker returns misconfigured (NORMAL topic): reconnect must NOT throw or carry traffic.
        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        assertFalse(clients.reconnectIfNeeded());
        assertFalse(clients.isConnected());
        assertNull(pub.current());
        assertEquals(RocketMqEventClients.State.DEGRADED_MISCONFIGURED, clients.status().state());
        assertTrue(clients.status().lastError().contains("refused a LiteTopic message"),
                clients.status().lastError());
        verify(badTopicProducer).close();

        // Once the operator fixes the topic type, the next retry activates automatically.
        clock.addAndGet(Duration.ofSeconds(2).toNanos());
        assertTrue(clients.reconnectIfNeeded());
        assertTrue(clients.isConnected());
        assertSame(goodProducer, pub.current());
        assertEquals(RocketMqEventClients.State.CONNECTED, clients.status().state());
        assertNull(clients.status().lastError());

        wake.close();
        owner.close();
        pub.close();
        verify(goodProducer).close();
    }

    @Test
    public void closingWhileReconnectIsInFlightClosesNewlyBuiltClientsWithoutAttaching() throws Exception {
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        LitePushConsumerBuilder unreachableProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(unreachableProbe.build()).thenThrow(new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.DEADLINE_EXCEEDED));

        CountDownLatch enteredBuild = new CountDownLatch(1);
        CountDownLatch allowFinish = new CountDownLatch(1);
        LitePushConsumer probeOk = mock(LitePushConsumer.class);
        LitePushConsumer ownerBuilt = mock(LitePushConsumer.class);
        LitePushConsumer wakeBuilt = mock(LitePushConsumer.class);
        LitePushConsumerBuilder probeOkBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeOkBuilder.build()).thenReturn(probeOk);
        when(ownerBuilder.build()).thenReturn(ownerBuilt);
        when(wakeBuilder.build()).thenAnswer(invocation -> {
            enteredBuild.countDown();
            assertTrue(allowFinish.await(5, TimeUnit.SECONDS));
            return wakeBuilt;
        });
        when(provider.newLitePushConsumerBuilder()).thenReturn(
                unreachableProbe, probeOkBuilder, ownerBuilder, wakeBuilder);

        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(4));
        EventMessageListener listener = (body, id) -> {};
        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);

        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<Boolean> reconnect = executor.submit(clients::reconnectIfNeeded);
            assertTrue(enteredBuild.await(5, TimeUnit.SECONDS));
            wake.close();
            owner.close();
            pub.close();
            allowFinish.countDown();

            assertFalse(reconnect.get(5, TimeUnit.SECONDS));
            assertEquals(RocketMqEventClients.State.CLOSED, clients.status().state());
            assertNull(pub.current());
            assertNotNull(clients.status());
            verify(wakeBuilt).close();
            verify(ownerBuilt).close();
            verify(producer).close();
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    public void clientConfigurationPropagatesNamespaceSslAndAclCredentials() throws Exception {
        ManagedAgentSettings.EventTransport config = settings.getEventTransport();
        when(config.getNamespace()).thenReturn("rmq-inst-prod");
        when(config.isSslEnabled()).thenReturn(false);
        when(config.getAccessKey()).thenReturn("rmq-ak-1");
        when(config.getSecretKey()).thenReturn("rmq-sk-secret");

        LitePushConsumerBuilder probeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(ownerBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(wakeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder, ownerBuilder, wakeBuilder);

        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(producer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        RocketMqEventClients clients = new RocketMqEventClients(provider);
        EventMessageListener listener = (body, id) -> {};
        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);

        ArgumentCaptor<ClientConfiguration> probeCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> producerCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> ownerCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> wakeCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        verify(probeBuilder).setClientConfiguration(probeCfg.capture());
        verify(producerBuilder).setClientConfiguration(producerCfg.capture());
        verify(ownerBuilder).setClientConfiguration(ownerCfg.capture());
        verify(wakeBuilder).setClientConfiguration(wakeCfg.capture());

        for (ClientConfiguration captured : List.of(
                probeCfg.getValue(), producerCfg.getValue(), ownerCfg.getValue(), wakeCfg.getValue())) {
            assertEquals("127.0.0.1:8081", captured.getEndpoints());
            assertEquals("rmq-inst-prod", captured.getNamespace());
            assertFalse(captured.isSslEnabled());
            assertTrue(captured.getCredentialsProvider().isPresent());
            SessionCredentials credentials = captured.getCredentialsProvider().get().getSessionCredentials();
            assertEquals("rmq-ak-1", credentials.getAccessKey());
            assertEquals("rmq-sk-secret", credentials.getAccessSecret());
        }

        wake.close();
        owner.close();
        pub.close();
    }

    @Test
    public void backgroundReconnectReusesNamespaceSslAndAclCredentials() throws Exception {
        ManagedAgentSettings.EventTransport config = settings.getEventTransport();
        when(config.getNamespace()).thenReturn("rmq-inst-reconnect");
        when(config.isSslEnabled()).thenReturn(false);
        when(config.getAccessKey()).thenReturn("rmq-ak-reconnect");
        when(config.getSecretKey()).thenReturn("rmq-sk-reconnect");

        LitePushConsumerBuilder failingProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(failingProbe.build()).thenThrow(
                new StatusRuntimeException(org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE));
        LitePushConsumerBuilder recoveredProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder recoveredOwner = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder recoveredWake = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(recoveredProbe.build()).thenReturn(mock(LitePushConsumer.class));
        when(recoveredOwner.build()).thenReturn(mock(LitePushConsumer.class));
        when(recoveredWake.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder())
                .thenReturn(failingProbe, recoveredProbe, recoveredOwner, recoveredWake);

        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(producer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        AtomicLong clock = new AtomicLong(1_000_000_000L);
        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(15));
        EventMessageListener listener = (body, id) -> {};
        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);
        assertEquals(RocketMqEventClients.State.DEGRADED_UNREACHABLE, clients.status().state());

        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        assertTrue(clients.reconnectIfNeeded());
        assertEquals(RocketMqEventClients.State.CONNECTED, clients.status().state());

        ArgumentCaptor<ClientConfiguration> probeCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> producerCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> ownerCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        ArgumentCaptor<ClientConfiguration> wakeCfg = ArgumentCaptor.forClass(ClientConfiguration.class);
        verify(recoveredProbe).setClientConfiguration(probeCfg.capture());
        verify(producerBuilder).setClientConfiguration(producerCfg.capture());
        verify(recoveredOwner).setClientConfiguration(ownerCfg.capture());
        verify(recoveredWake).setClientConfiguration(wakeCfg.capture());
        for (ClientConfiguration captured : List.of(
                probeCfg.getValue(), producerCfg.getValue(), ownerCfg.getValue(), wakeCfg.getValue())) {
            assertEquals("rmq-inst-reconnect", captured.getNamespace());
            assertFalse(captured.isSslEnabled());
            assertTrue(captured.getCredentialsProvider().isPresent());
            SessionCredentials credentials = captured.getCredentialsProvider().get().getSessionCredentials();
            assertEquals("rmq-ak-reconnect", credentials.getAccessKey());
            assertEquals("rmq-sk-reconnect", credentials.getAccessSecret());
        }

        wake.close();
        owner.close();
        pub.close();
    }

    @Test
    public void halfConfiguredAclOrBlankCoordinatesFailStartupFast() throws Exception {
        ManagedAgentSettings.EventTransport config = settings.getEventTransport();

        when(config.getAccessKey()).thenReturn("only-ak");
        when(config.getSecretKey()).thenReturn("");
        IllegalStateException missingSecret = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(missingSecret.getMessage().contains("access-key and secret-key"),
                missingSecret.getMessage());

        when(config.getAccessKey()).thenReturn("");
        when(config.getSecretKey()).thenReturn("only-sk");
        IllegalStateException missingAccess = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(missingAccess.getMessage().contains("access-key and secret-key"),
                missingAccess.getMessage());

        when(config.getSecretKey()).thenReturn("");
        when(config.getEndpoints()).thenReturn("   ");
        IllegalStateException missingEndpoints = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(missingEndpoints.getMessage().contains("endpoints"), missingEndpoints.getMessage());

        when(config.getEndpoints()).thenReturn("127.0.0.1:8081");
        when(config.getTopic()).thenReturn("   ");
        IllegalStateException missingTopic = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(missingTopic.getMessage().contains("topic"), missingTopic.getMessage());

        when(config.getTopic()).thenReturn(TOPIC);
        when(config.getWakeBootstrapLiteTopic()).thenReturn("   ");
        IllegalStateException blankWakeTopic = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(blankWakeTopic.getMessage().contains("wake-bootstrap-lite-topic"),
                blankWakeTopic.getMessage());

        when(config.getWakeBootstrapLiteTopic()).thenReturn("qwen-wake-bootstrap");
        when(config.getWakeBootstrapShards()).thenReturn(0);
        IllegalStateException zeroShards = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(zeroShards.getMessage().contains("wake-bootstrap-shards"), zeroShards.getMessage());

        when(config.getWakeBootstrapShards()).thenReturn(WakeBootstrapLanes.MAX_SHARDS + 1);
        IllegalStateException tooManyShards = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(tooManyShards.getMessage().contains("wake-bootstrap-shards"), tooManyShards.getMessage());

        when(config.getWakeBootstrapShards()).thenReturn(WakeBootstrapLanes.DEFAULT_SHARDS);
        when(config.getProducerRetryBufferCapacity()).thenReturn(-1);
        IllegalStateException negativeBuffer = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(negativeBuffer.getMessage().contains("producer-retry-buffer-capacity"),
                negativeBuffer.getMessage());

        when(config.getProducerRetryBufferCapacity()).thenReturn(ProducerRetryBuffer.MAX_CAPACITY + 1);
        IllegalStateException oversizedBuffer = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).producer(settings));
        assertTrue(oversizedBuffer.getMessage().contains("producer-retry-buffer-capacity"),
                oversizedBuffer.getMessage());
        verify(provider, never()).newProducerBuilder();
    }

    @Test
    public void degradedStartupBuffersJournalEnvelopesAndFlushesOnReconnect() throws Exception {
        AtomicLong clock = new AtomicLong(1_000_000_000L);
        LitePushConsumerBuilder unreachableProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(unreachableProbe.build()).thenThrow(new StatusRuntimeException(
                org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE));
        LitePushConsumerBuilder probeOk = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerOk = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeOk = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeOk.build()).thenReturn(mock(LitePushConsumer.class));
        when(ownerOk.build()).thenReturn(mock(LitePushConsumer.class));
        when(wakeOk.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder()).thenReturn(unreachableProbe, probeOk, ownerOk, wakeOk);
        when(producer.sendAsync(any())).thenReturn(java.util.concurrent.CompletableFuture.completedFuture(null));

        when(settings.getEventTransport().getProducerRetryBufferCapacity()).thenReturn(2);
        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(15));
        EventMessageListener listener = (body, id) -> {};
        RocketMqEventClients.Publisher pub = clients.producer(settings);
        EventSubscriptions owner = clients.owner(settings, listener, ignored -> {}, ManagedTracer.NOOP);
        EventSubscriptions wake = clients.wake(settings, listener, ManagedTracer.NOOP);
        try (LiteTopicEventTransport journal = clients.journal(pub, settings)) {
            byte[] wakeRecord = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                    + "\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-buf-1\","
                    + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                    + "\"kind\":\"wake.requested\",\"occurredAt\":1760000000000,\"payload\":{}}}\n")
                    .getBytes(java.nio.charset.StandardCharsets.UTF_8);
            byte[] overflowRecord = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                    + "\"managedSession\":{\"v\":1,\"sequence\":2,\"eventId\":\"evt-buf-2\","
                    + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                    + "\"kind\":\"input.accepted\",\"occurredAt\":1760000000001,\"payload\":{}}}\n")
                    .getBytes(java.nio.charset.StandardCharsets.UTF_8);
            journal.publishCommitted(wakeRecord);
            long wakeDeadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
            while (clients.status().bufferedEnvelopes() < 2 && System.nanoTime() < wakeDeadline) {
                Thread.sleep(10);
            }
            assertEquals(2, clients.status().bufferedEnvelopes());
            assertEquals(0L, clients.status().droppedEnvelopes());
            journal.publishCommitted(overflowRecord);
            long overflowDeadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
            while (clients.status().droppedEnvelopes() < 1L && System.nanoTime() < overflowDeadline) {
                Thread.sleep(10);
            }
            assertEquals(2, clients.status().bufferedEnvelopes());
            assertEquals(1L, clients.status().droppedEnvelopes());
            verify(producer, never()).sendAsync(any());
        }

        clock.addAndGet(Duration.ofSeconds(1).toNanos());
        assertTrue(clients.reconnectIfNeeded());
        ArgumentCaptor<Message> flushed = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(flushed.capture());
        assertEquals(
                List.of("s1", WakeBootstrapLanes.liteTopicFor(
                        "qwen-wake-bootstrap", WakeBootstrapLanes.DEFAULT_SHARDS, "s1")),
                flushed.getAllValues().stream().map(m -> m.getLiteTopic().orElseThrow()).toList());
        assertEquals(0, clients.status().bufferedEnvelopes());
        assertEquals(1L, clients.status().droppedEnvelopes());

        wake.close();
        owner.close();
        pub.close();
    }

    @Test
    public void wakeConsumerSubscribesSingleOrShardedLanesAndClosesOnPartialFailure() throws Exception {
        ManagedAgentSettings.EventTransport config = settings.getEventTransport();
        when(config.getWakeBootstrapShards()).thenReturn(1);
        LitePushConsumer singleWake = mock(LitePushConsumer.class);
        LitePushConsumerBuilder singleBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(singleBuilder.build()).thenReturn(singleWake);
        when(provider.newLitePushConsumerBuilder()).thenReturn(singleBuilder);

        EventSubscriptions singleSub = new RocketMqEventClients(provider)
                .wake(settings, (body, id) -> {}, ManagedTracer.NOOP);
        verify(singleWake).subscribeLite("qwen-wake-bootstrap");
        singleSub.close();

        when(config.getWakeBootstrapShards()).thenReturn(4);
        LitePushConsumer failingWake = mock(LitePushConsumer.class);
        doThrow(new LiteSubscriptionQuotaExceededException(42902, "req-sub", "quota exceeded"))
                .when(failingWake).subscribeLite("qwen-wake-bootstrap-2");
        LitePushConsumerBuilder failingBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(failingBuilder.build()).thenReturn(failingWake);
        when(provider.newLitePushConsumerBuilder()).thenReturn(failingBuilder);

        IllegalStateException failure = assertThrows(IllegalStateException.class,
                () -> new RocketMqEventClients(provider).wake(settings, (body, id) -> {}, ManagedTracer.NOOP));
        assertTrue(failure.getMessage().contains("qwen-wake-bootstrap-2"), failure.getMessage());
        assertTrue(failure.getMessage().contains("quota and flow control"), failure.getMessage());
        verify(failingWake).subscribeLite("qwen-wake-bootstrap-0");
        verify(failingWake).subscribeLite("qwen-wake-bootstrap-1");
        verify(failingWake).close();
    }

    @Test
    public void aclCredentialsTrimTrailingNewlinesAndEndpointConfigToStringRedactsSecrets() throws Exception {
        ManagedAgentSettings.EventTransport config = settings.getEventTransport();
        when(config.getNamespace()).thenReturn(" rmq-ns-trim ");
        when(config.getAccessKey()).thenReturn("  rmq-ak-trim\n");
        when(config.getSecretKey()).thenReturn("rmq-sk-secret-value\r\n");

        RocketMqEventClients.EndpointConfig redacted = RocketMqEventClients.EndpointConfig.from(config);
        String rendered = redacted.toString();
        assertTrue(rendered.contains("aclConfigured=true"), rendered);
        assertFalse(rendered.contains("rmq-ak-trim"), rendered);
        assertFalse(rendered.contains("rmq-sk-secret-value"), rendered);

        LitePushConsumerBuilder probeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder);
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(producer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        RocketMqEventClients.Publisher pub = new RocketMqEventClients(provider).producer(settings);
        ArgumentCaptor<ClientConfiguration> captor = ArgumentCaptor.forClass(ClientConfiguration.class);
        verify(producerBuilder).setClientConfiguration(captor.capture());
        SessionCredentials creds = captor.getValue().getCredentialsProvider().orElseThrow().getSessionCredentials();
        assertEquals("rmq-ak-trim", creds.getAccessKey());
        assertEquals("rmq-sk-secret-value", creds.getAccessSecret());
        pub.close();

        when(config.getAccessKey()).thenReturn("");
        when(config.getSecretKey()).thenReturn("");
        String unauthenticated = RocketMqEventClients.EndpointConfig.from(config).toString();
        assertTrue(unauthenticated.contains("aclConfigured=false"), unauthenticated);
    }

    @Test
    public void consecutiveMisconfiguredReconnectsEmitSingleErrorOnTransition() throws Exception {
        LitePushConsumerBuilder unreachableProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(unreachableProbe.build()).thenThrow(
                new StatusRuntimeException(org.apache.rocketmq.shaded.io.grpc.Status.UNAVAILABLE));
        LitePushConsumerBuilder rejectedProbe1 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder rejectedProbe2 = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumer probe1 = mock(LitePushConsumer.class);
        LitePushConsumer probe2 = mock(LitePushConsumer.class);
        doThrow(new UnauthorizedException(40100, "req-1", "bad secret"))
                .when(probe1).subscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
        doThrow(new UnauthorizedException(40100, "req-2", "bad secret"))
                .when(probe2).subscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
        when(rejectedProbe1.build()).thenReturn(probe1);
        when(rejectedProbe2.build()).thenReturn(probe2);
        when(provider.newLitePushConsumerBuilder())
                .thenReturn(unreachableProbe, rejectedProbe1, rejectedProbe2);

        AtomicLong clock = new AtomicLong(1_000_000_000L);
        RocketMqEventClients clients = new RocketMqEventClients(
                provider, clock::get, Duration.ofSeconds(1), Duration.ofSeconds(15));
        Logger logger = (Logger) LoggerFactory.getLogger(RocketMqEventClients.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            RocketMqEventClients.Publisher pub = clients.producer(settings);
            assertEquals(RocketMqEventClients.State.DEGRADED_UNREACHABLE, clients.status().state());

            clock.addAndGet(Duration.ofSeconds(1).toNanos());
            assertFalse(clients.reconnectIfNeeded());
            assertEquals(RocketMqEventClients.State.DEGRADED_MISCONFIGURED, clients.status().state());

            clock.addAndGet(Duration.ofSeconds(2).toNanos());
            assertFalse(clients.reconnectIfNeeded());
            assertEquals(RocketMqEventClients.State.DEGRADED_MISCONFIGURED, clients.status().state());

            long errorCount = appender.list.stream()
                    .filter(event -> event.getLevel() == Level.ERROR)
                    .count();
            assertEquals(1L, errorCount);
            pub.close();
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }
}
