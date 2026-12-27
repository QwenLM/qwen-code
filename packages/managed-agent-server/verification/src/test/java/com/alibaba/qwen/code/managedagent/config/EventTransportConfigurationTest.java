package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicPublicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients;
import com.alibaba.qwen.code.managedagent.adapters.event.WakeBootstrapLanes;
import com.alibaba.qwen.code.managedagent.contracts.event.EventTransport;
import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.event.EventTransportConsumer;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientConfiguration;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumerBuilder;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.ProducerBuilder;
import org.apache.rocketmq.client.java.exception.ForbiddenException;
import org.apache.rocketmq.client.java.exception.InternalErrorException;
import org.apache.rocketmq.client.java.exception.LiteSubscriptionQuotaExceededException;
import org.apache.rocketmq.client.java.exception.LiteTopicQuotaExceededException;
import org.apache.rocketmq.client.java.exception.ProxyTimeoutException;
import org.apache.rocketmq.client.java.exception.TooManyRequestsException;
import org.apache.rocketmq.client.java.exception.UnauthorizedException;
import org.apache.rocketmq.shaded.io.grpc.Status;
import org.apache.rocketmq.shaded.io.grpc.StatusRuntimeException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import javax.net.ssl.SSLHandshakeException;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * The EventTransport wiring without a broker. Flag off, the MQ2
 * byte-identical exit check is a structural property: no producer, consumer,
 * transport or consumer store exists, so the after-commit seam's transport
 * list stays empty. Flag on, against a stand-in client: the probe runs first,
 * both wires share the one producer, the bootstrap lane subscribes its
 * LiteTopic in its group, the owner lane starts with no subscription, and a
 * broker that refuses the probe or the bootstrap subscription fails startup.
 */
class EventTransportConfigurationTest {
    private static final String TOPIC = "event-parent";

    private ClientServiceProvider provider;
    private LitePushConsumerBuilder probeBuilder;
    private LitePushConsumerBuilder ownerBuilder;
    private LitePushConsumerBuilder bootstrapBuilder;
    private LitePushConsumer probe;
    private LitePushConsumer owner;
    private LitePushConsumer bootstrap;
    private Producer producer;

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withUserConfiguration(EventTransportConfiguration.class);

    @BeforeEach
    void setUp() throws ClientException {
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
        probeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        ownerBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        bootstrapBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        probe = mock(LitePushConsumer.class);
        owner = mock(LitePushConsumer.class);
        bootstrap = mock(LitePushConsumer.class);
        when(probeBuilder.build()).thenReturn(probe);
        when(ownerBuilder.build()).thenReturn(owner);
        when(bootstrapBuilder.build()).thenReturn(bootstrap);
        // One builder per consumer, in bean order: the probe inside the
        // producer bean, then the owner lane, then the bootstrap lane — so
        // each lane's group is pinned to the consumer it built.
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder,
                ownerBuilder, bootstrapBuilder);
    }

    private ApplicationContextRunner enabled() {
        HarnessConnector harness = mock(HarnessConnector.class);
        return runner
                .withPropertyValues(
                        "qwen.managed-agent.event-transport.enabled=true",
                        "qwen.managed-agent.event-transport.endpoints=127.0.0.1:8081",
                        "qwen.managed-agent.event-transport.topic=" + TOPIC)
                // Bound from the property values, as in a deployment.
                .withUserConfiguration(PropertiesConfiguration.class)
                .withBean(com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients.class, () -> new com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients(provider))
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> mock(JdbcTemplate.class))
                .withBean("managedAgentClock", Clock.class, Clock::systemUTC)
                .withBean("managedAgentObjectMapper", ObjectMapper.class, ObjectMapper::new)
                .withBean(HarnessConnector.class, () -> harness)
                .withBean(MessageMaterializer.class,
                        () -> mock(MessageMaterializer.class))
                .withBean(ThreadPoolTaskSchedulerBuilder.class,
                        ThreadPoolTaskSchedulerBuilder::new);
    }

    @Test
    void aFlagOffDeploymentGetsNoTransportBean() {
        for (String flag : new String[] {null, "false"}) {
            ApplicationContextRunner context = flag == null ? runner
                    : runner.withPropertyValues(
                            "qwen.managed-agent.event-transport.enabled="
                                    + flag);
            context.run(started -> {
                assertThat(started).hasNotFailed();
                assertThat(started).doesNotHaveBean(com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients.Publisher.class);
                assertThat(started).doesNotHaveBean(com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions.class);
                assertThat(started).doesNotHaveBean(EventTransport.class);
                assertThat(started).doesNotHaveBean(
                        JournalEventTransport.class);
                assertThat(started).doesNotHaveBean(
                        JdbcTransportConsumerStore.class);
                assertThat(started).doesNotHaveBean(
                        EventTransportConfiguration.class);
                assertThat(started).doesNotHaveBean(HealthIndicator.class);
            });
        }
    }

    @Test
    void aFlagOnDeploymentWiresBothWiresAndBothLanes() throws Exception {
        enabled().run(started -> {
            assertThat(started).hasNotFailed();
            assertThat(started).hasSingleBean(com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients.Publisher.class);
            assertThat(started).hasSingleBean(LiteTopicEventTransport.class);
            assertThat(started.getBeanFactory()
                    .getBeanDefinition("liteTopicEventTransport")
                    .getDestroyMethodName()).isEqualTo("close");
            assertThat(started).getBean(JournalEventTransport.class)
                    .isSameAs(started.getBean(LiteTopicEventTransport.class));
            assertThat(started.getBeansOfType(EventTransport.class).values())
                    .containsExactly(started.getBean(
                            LiteTopicPublicEventTransport.class));
            assertThat(started).hasSingleBean(EventTransportConsumer.class);
            assertThat(started).hasSingleBean(TransportWakeActivator.class);
            assertThat(started.getBeansOfType(com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions.class))
                    .containsOnlyKeys("eventTransportOwnerConsumer",
                            "eventTransportWakeBootstrapConsumer");
            Health health = started.getBean("eventTransportHealthIndicator",
                    HealthIndicator.class).health();
            assertThat(health.getStatus()).isEqualTo(
                    org.springframework.boot.actuate.health.Status.UP);
            assertThat(health.getDetails()).containsEntry("state", "CONNECTED");
        });
        assertThat(new ManagedAgentProperties().getEventTransport().getWakeBootstrapShards())
                .isEqualTo(WakeBootstrapLanes.DEFAULT_SHARDS);
        verify(probe).subscribeLite("capability-probe");
        verify(probe).unsubscribeLite("capability-probe");
        for (String shard : WakeBootstrapLanes.liteTopics("qwen-wake-bootstrap",
                WakeBootstrapLanes.DEFAULT_SHARDS)) {
            verify(bootstrap).subscribeLite(shard);
        }
        verify(owner, never()).subscribeLite(anyString());
        verify(probeBuilder).setConsumerGroup(
                "qwen-managed-journal-capability-probe");
        verify(ownerBuilder).setConsumerGroup("qwen-managed-session-owner");
        verify(bootstrapBuilder).setConsumerGroup(
                "qwen-managed-wake-bootstrap");
        for (LitePushConsumerBuilder builder : List.of(probeBuilder,
                ownerBuilder, bootstrapBuilder)) {
            verify(builder).bindTopic(TOPIC);
        }
        // The send probe went to the probe's own lite topic on the topic.
        ArgumentCaptor<Message> probeSend = ArgumentCaptor.forClass(Message.class);
        verify(producer).send(probeSend.capture());
        assertThat(probeSend.getValue().getTopic()).isEqualTo(TOPIC);
        assertThat(probeSend.getValue().getLiteTopic()).contains(
                EventTransportConfiguration.CAPABILITY_PROBE_LITE);
        verify(owner).close();
        verify(bootstrap).close();
        verify(producer).close();
    }

    // A group binds to a topic whatever its message type, so the
    // subscription probe passes on a NORMAL topic; the send probe is what
    // refuses it, before any envelope would be dropped at send time.
    @Test
    void aTopicThatIsNotLiteFailsStartupAtTheSendProbe() throws Exception {
        when(producer.send(any(Message.class))).thenThrow(new ClientException(
                "the topic does not accept LITE messages"));

        enabled().run(started -> assertThat(started).hasFailed()
                .getFailure().hasStackTraceContaining(
                        "refused a LiteTopic message"));
        verify(producer).close();
        // The probe consumer was built; no lane consumer ever was.
        verify(ownerBuilder, never()).build();
        verify(bootstrapBuilder, never()).build();
    }

    @Test
    void theProbeSubscribesInTheConfiguredGroup() throws Exception {
        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.capability-probe-group=probe-2")
                .run(started -> assertThat(started).hasNotFailed());
        verify(probeBuilder).setConsumerGroup("probe-2");
    }

    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }

    @Test
    void aBrokerThatCannotServeLiteTopicsFailsStartup() throws Exception {
        doThrow(new ClientException("regular group cannot use LITE mode"))
                .when(probe).subscribeLite("capability-probe");

        enabled().run(started -> assertThat(started).hasFailed()
                .getFailure().rootCause().hasMessageContaining(
                        "regular group cannot use LITE mode"));
        verify(provider, never()).newProducerBuilder();
    }

    @Test
    void anUnsubscribableBootstrapGroupFailsStartup() throws Exception {
        doThrow(new ClientException("subscription quota exceeded"))
                .when(bootstrap).subscribeLite("qwen-wake-bootstrap-0");

        enabled().run(started -> assertThat(started).hasFailed()
                .getFailure().hasStackTraceContaining(
                        "qwen-managed-wake-bootstrap could not subscribe"));
        verify(bootstrap).close();
    }

    @Test
    void aTlsMismatchDuringStartupStillFailsFast() throws Exception {
        when(probeBuilder.build()).thenThrow(new IllegalStateException(
                "Expected the service to be RUNNING",
                new ExecutionException(new StatusRuntimeException(
                        Status.UNAVAILABLE.withCause(
                                new SSLHandshakeException("not an SSL record"))))));

        enabled().run(started -> assertThat(started).hasFailed()
                .getFailure().hasStackTraceContaining("capability probe failed"));
        verify(provider, never()).newProducerBuilder();
    }

    @Test
    void anUnreachableBrokerStartsDegradedAndReconnectsInBackground() throws Exception {
        LitePushConsumerBuilder unreachableProbe = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(unreachableProbe.build()).thenThrow(new IllegalStateException(
                "Expected the service to be RUNNING",
                new ExecutionException(new StatusRuntimeException(
                        Status.DEADLINE_EXCEEDED.withDescription("waiting_for_connection")))));
        AtomicBoolean brokerReachable = new AtomicBoolean(false);
        AtomicInteger recoveryBuilders = new AtomicInteger();
        List<LitePushConsumerBuilder> healthyBuilders = List.of(
                probeBuilder, ownerBuilder, bootstrapBuilder);
        when(provider.newLitePushConsumerBuilder()).thenAnswer(invocation -> {
            if (!brokerReachable.get()) {
                return unreachableProbe;
            }
            return healthyBuilders.get(recoveryBuilders.getAndIncrement());
        });
        when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));

        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.owner-reconcile-interval=25ms")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    HealthIndicator indicator = started.getBean(
                            "eventTransportHealthIndicator", HealthIndicator.class);
                    RocketMqEventClients clients = started.getBean(RocketMqEventClients.class);
                    Health initial = indicator.health();
                    assertThat(initial.getStatus().getCode()).isEqualTo("DEGRADED");
                    assertThat(initial.getDetails())
                            .containsEntry("state", "DEGRADED_UNREACHABLE")
                            .containsEntry("endpoints", "127.0.0.1:8081");

                    // Publishing while degraded buffers envelopes without throwing or calling an unbuilt producer.
                    byte[] journalLine = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                            + "\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-1\","
                            + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                            + "\"kind\":\"wake.requested\",\"occurredAt\":1760000000000,\"payload\":{}}}\n")
                            .getBytes(StandardCharsets.UTF_8);
                    started.getBean(LiteTopicEventTransport.class).publishCommitted(journalLine);
                    started.getBean(LiteTopicPublicEventTransport.class).publish(List.of(
                            new EventRecord("t1", "s1", 1, "evt-pub-1", "turn-1", "turn.started",
                                    Map.of(), false, null, 1_760_000_000_001L)));
                    awaitUntil(() -> Integer.valueOf(2).equals(
                            indicator.health().getDetails().get("bufferedEnvelopes")));
                    verify(producer, never()).sendAsync(any());
                    assertThat(indicator.health().getDetails())
                            .containsEntry("bufferedEnvelopes", 2)
                            .containsEntry("droppedEnvelopes", 0L);

                    // Bring the broker online and wait for the background scheduler to reconnect and flush.
                    brokerReachable.set(true);
                    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
                    while ((!clients.isConnected()
                            || !Integer.valueOf(0).equals(
                                    indicator.health().getDetails().get("bufferedEnvelopes")))
                            && System.nanoTime() < deadline) {
                        Thread.sleep(25);
                    }
                    assertThat(clients.isConnected()).isTrue();
                    Health recovered = indicator.health();
                    assertThat(recovered.getStatus()).isEqualTo(
                            org.springframework.boot.actuate.health.Status.UP);
                    assertThat(recovered.getDetails())
                            .containsEntry("bufferedEnvelopes", 0)
                            .containsEntry("droppedEnvelopes", 0L);

                    // The two degraded-window envelopes were flushed immediately upon reconnect.
                    verify(producer, org.mockito.Mockito.times(2)).sendAsync(any());
                    started.getBean(LiteTopicEventTransport.class).publishCommitted(journalLine);
                    verify(producer, timeout(5000).times(4)).sendAsync(any());
                });
        verify(probe).subscribeLite("capability-probe");
        verify(probe).unsubscribeLite("capability-probe");
        for (String shard : WakeBootstrapLanes.liteTopics("qwen-wake-bootstrap",
                WakeBootstrapLanes.DEFAULT_SHARDS)) {
            verify(bootstrap).subscribeLite(shard);
        }
        verify(owner).close();
        verify(bootstrap).close();
        verify(producer).close();
    }

    @Test
    void connectedTransientFailureDrainsOnDedicatedRetryFlushScheduleEvenWithSlowReconcileInterval()
            throws Exception {
        Producer producer = mock(Producer.class);
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(producer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        LitePushConsumer probe = mock(LitePushConsumer.class);
        LitePushConsumer owner = mock(LitePushConsumer.class);
        LitePushConsumer bootstrap = mock(LitePushConsumer.class);
        LitePushConsumerBuilder probeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder bootstrapBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeBuilder.build()).thenReturn(probe);
        when(ownerBuilder.build()).thenReturn(owner);
        when(bootstrapBuilder.build()).thenReturn(bootstrap);
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder, ownerBuilder, bootstrapBuilder);

        when(producer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new org.apache.rocketmq.client.java.exception.ProxyTimeoutException(
                        50400, "req-slow-reconcile", "transient timeout")),
                CompletableFuture.completedFuture(null));

        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.owner-reconcile-interval=30s")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    HealthIndicator indicator = started.getBean(
                            "eventTransportHealthIndicator", HealthIndicator.class);
                    byte[] journalLine = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                            + "\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-slow-reconcile\","
                            + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                            + "\"kind\":\"input.accepted\",\"occurredAt\":1760000000000,\"payload\":{}}}\n")
                            .getBytes(StandardCharsets.UTF_8);
                    started.getBean(LiteTopicEventTransport.class).publishCommitted(journalLine);
                    awaitUntil(() -> Integer.valueOf(1).equals(
                            indicator.health().getDetails().get("bufferedEnvelopes")));
                    assertThat(indicator.health().getDetails())
                            .containsEntry("bufferedEnvelopes", 1)
                            .containsEntry("droppedEnvelopes", 0L);

                    // Wait for the dedicated 1s retry-flush task (much faster than the 30s
                    // owner-reconcile-interval) to probe and drain the buffered envelope.
                    long deadline = System.nanoTime() + java.time.Duration.ofSeconds(6).toNanos();
                    while (!Integer.valueOf(0).equals(
                            indicator.health().getDetails().get("bufferedEnvelopes"))
                            && System.nanoTime() < deadline) {
                        Thread.sleep(50);
                    }
                    verify(producer, org.mockito.Mockito.times(2)).sendAsync(any());
                    assertThat(indicator.health().getDetails())
                            .containsEntry("bufferedEnvelopes", 0)
                            .containsEntry("droppedEnvelopes", 0L);
                    assertThat(started.getBean("eventTransportScheduler",
                            ThreadPoolTaskScheduler.class).getPoolSize()).isEqualTo(2);
                });
    }

    @Test
    void retryFlushTaskStillDrainsWhileOwnerReconcileBlocksOnSlowBrokerRpc() throws Exception {
        CountDownLatch reconcileStarted = new CountDownLatch(1);
        CountDownLatch releaseReconcile = new CountDownLatch(1);
        when(owner.getLiteTopicSet()).thenAnswer(invocation -> {
            reconcileStarted.countDown();
            releaseReconcile.await(10, TimeUnit.SECONDS);
            return Set.of();
        });
        when(producer.sendAsync(any())).thenReturn(
                CompletableFuture.failedFuture(new ProxyTimeoutException(
                        50400, "req-blocked-reconcile", "transient timeout")),
                CompletableFuture.completedFuture(null));

        try {
            enabled().withPropertyValues(
                    "qwen.managed-agent.event-transport.owner-reconcile-interval=25ms")
                    .run(started -> {
                        assertThat(started).hasNotFailed();
                        assertThat(reconcileStarted.await(5, TimeUnit.SECONDS)).isTrue();
                        HealthIndicator indicator = started.getBean(
                                "eventTransportHealthIndicator", HealthIndicator.class);
                        byte[] journalLine = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                                + "\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-concurrent-flush\","
                                + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                                + "\"kind\":\"input.accepted\",\"occurredAt\":1760000000000,\"payload\":{}}}\n")
                                .getBytes(StandardCharsets.UTF_8);
                        started.getBean(LiteTopicEventTransport.class).publishCommitted(journalLine);
                        awaitUntil(() -> Integer.valueOf(1).equals(
                                indicator.health().getDetails().get("bufferedEnvelopes")));
                        assertThat(indicator.health().getDetails())
                                .containsEntry("bufferedEnvelopes", 1);

                        long deadline = System.nanoTime() + java.time.Duration.ofSeconds(6).toNanos();
                        while (!Integer.valueOf(0).equals(
                                indicator.health().getDetails().get("bufferedEnvelopes"))
                                && System.nanoTime() < deadline) {
                            Thread.sleep(50);
                        }
                        verify(producer, org.mockito.Mockito.times(2)).sendAsync(any());
                        assertThat(indicator.health().getDetails())
                                .containsEntry("bufferedEnvelopes", 0)
                                .containsEntry("droppedEnvelopes", 0L);
                        // Reconcile is still blocked while retry flush completed on the second scheduler thread.
                        assertThat(releaseReconcile.getCount()).isEqualTo(1L);
                        releaseReconcile.countDown();
                    });
        } finally {
            releaseReconcile.countDown();
        }
    }

    @Test
    void bindsNamespaceSslToggleAndAclCredentialsWithoutExposingSecretsInHealth() throws Exception {
        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.namespace=rmq-ns-1",
                "qwen.managed-agent.event-transport.ssl-enabled=false",
                "qwen.managed-agent.event-transport.access-key=ak-secret-id",
                "qwen.managed-agent.event-transport.secret-key=sk-secret-value")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    Health health = started.getBean("eventTransportHealthIndicator",
                            HealthIndicator.class).health();
                    assertThat(health.getStatus()).isEqualTo(
                            org.springframework.boot.actuate.health.Status.UP);
                    assertThat(health.getDetails().toString())
                            .doesNotContain("ak-secret-id")
                            .doesNotContain("sk-secret-value");
                });
        ArgumentCaptor<ClientConfiguration> captor = ArgumentCaptor.forClass(ClientConfiguration.class);
        verify(probeBuilder).setClientConfiguration(captor.capture());
        ClientConfiguration cfg = captor.getValue();
        assertThat(cfg.getNamespace()).isEqualTo("rmq-ns-1");
        assertThat(cfg.isSslEnabled()).isFalse();
        assertThat(cfg.getCredentialsProvider()).isPresent();
        assertThat(cfg.getCredentialsProvider().get().getSessionCredentials().getAccessKey())
                .isEqualTo("ak-secret-id");
        assertThat(cfg.getCredentialsProvider().get().getSessionCredentials().getAccessSecret())
                .isEqualTo("sk-secret-value");
    }

    @Test
    void halfConfiguredAclFailsStartup() {
        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.access-key=ak-only")
                .run(started -> assertThat(started).hasFailed()
                        .getFailure().hasStackTraceContaining("access-key and secret-key"));
    }

    @Test
    void aclAndQuotaRefusalsOnCapabilityProbeNameCredentialsInsteadOfLiteTopicRemedy() throws Exception {
        for (ClientException refusal : List.of(
                new UnauthorizedException(40100, "req-acl", "invalid secret"),
                new ForbiddenException(40300, "req-forbid", "forbidden"),
                new TooManyRequestsException(42900, "req-limit", "too many requests"),
                new LiteTopicQuotaExceededException(42901, "req-lite", "lite topic quota"),
                new LiteSubscriptionQuotaExceededException(42902, "req-sub", "sub quota"))) {
            setUp();
            doThrow(refusal).when(probe).subscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
            enabled().withPropertyValues(
                    "qwen.managed-agent.event-transport.access-key=ak-bad",
                    "qwen.managed-agent.event-transport.secret-key=sk-bad")
                    .run(started -> assertThat(started).hasFailed()
                            .getFailure()
                            .hasStackTraceContaining("ACL credentials")
                            .satisfies(failure -> {
                                String trace = org.assertj.core.util.Throwables.getStackTrace(failure);
                                assertThat(trace).doesNotContain("enableLmq").doesNotContain("mqadmin");
                            }));
        }
    }

    @Test
    void brokerStoreErrorsOnCapabilityProbeNameStoreHealthInsteadOfLiteTopicRemedy() throws Exception {
        for (ClientException storeError : List.of(
                new InternalErrorException(50001, "req-disk", "disk full"),
                new ProxyTimeoutException(50400, "req-timeout", "proxy timeout"))) {
            setUp();
            doThrow(storeError).when(probe).subscribeLite(RocketMqEventClients.CAPABILITY_PROBE_LITE);
            enabled().run(started -> assertThat(started).hasFailed()
                    .getFailure()
                    .hasStackTraceContaining("disk space, message store and HA")
                    .satisfies(failure -> {
                        String trace = org.assertj.core.util.Throwables.getStackTrace(failure);
                        assertThat(trace).doesNotContain("enableLmq").doesNotContain("mqadmin");
                    }));
        }
    }

    @Test
    void wakeBootstrapSubscriptionRefusalsNameAclOrStoreInsteadOfLiteGroupRemedy() throws Exception {
        for (ClientException refusal : List.of(
                new UnauthorizedException(40100, "req-wake-acl", "denied"),
                new LiteSubscriptionQuotaExceededException(42902, "req-wake-quota", "sub quota"))) {
            setUp();
            doThrow(refusal).when(bootstrap).subscribeLite("qwen-wake-bootstrap-0");
            enabled().run(started -> assertThat(started).hasFailed()
                    .getFailure()
                    .hasStackTraceContaining("ACL credentials, quota and flow control")
                    .satisfies(failure -> {
                        String trace = org.assertj.core.util.Throwables.getStackTrace(failure);
                        assertThat(trace).doesNotContain("mqadmin updateSubGroup");
                    }));
        }
        setUp();
        doThrow(new ProxyTimeoutException(50400, "req-wake-timeout", "proxy timeout"))
                .when(bootstrap).subscribeLite("qwen-wake-bootstrap-0");
        enabled().run(started -> assertThat(started).hasFailed()
                .getFailure()
                .hasStackTraceContaining("disk space, message store and HA")
                .satisfies(failure -> {
                    String trace = org.assertj.core.util.Throwables.getStackTrace(failure);
                    assertThat(trace).doesNotContain("mqadmin updateSubGroup");
                }));
    }

    @Test
    void bindsWakeBootstrapShardsAndRejectsOutOfRangeValues() throws Exception {
        enabled().withPropertyValues("qwen.managed-agent.event-transport.wake-bootstrap-shards=1")
                .run(started -> assertThat(started).hasNotFailed());
        verify(bootstrap).subscribeLite("qwen-wake-bootstrap");
        verify(bootstrap, org.mockito.Mockito.times(1)).subscribeLite(anyString());

        setUp();
        when(producer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(null));
        enabled().withPropertyValues("qwen.managed-agent.event-transport.wake-bootstrap-shards=4")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    byte[] journalLine = ("{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"s1\","
                            + "\"managedSession\":{\"v\":1,\"sequence\":1,\"eventId\":\"evt-shard\","
                            + "\"sessionKey\":{\"tenantId\":\"t1\",\"workspaceId\":\"w1\",\"sessionId\":\"s1\"},"
                            + "\"kind\":\"wake.requested\",\"occurredAt\":1760000000000,\"payload\":{}}}\n")
                            .getBytes(StandardCharsets.UTF_8);
                    started.getBean(LiteTopicEventTransport.class).publishCommitted(journalLine);
                });
        for (int shard = 0; shard < 4; shard++) {
            verify(bootstrap).subscribeLite("qwen-wake-bootstrap-" + shard);
        }
        verify(bootstrap, org.mockito.Mockito.times(4)).subscribeLite(anyString());
        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, org.mockito.Mockito.times(2)).sendAsync(sent.capture());
        assertThat(sent.getAllValues().get(1).getLiteTopic())
                .contains(WakeBootstrapLanes.liteTopicFor("qwen-wake-bootstrap", 4, "s1"));

        setUp();
        enabled().withPropertyValues(
                "qwen.managed-agent.event-transport.wake-bootstrap-shards=" + WakeBootstrapLanes.MAX_SHARDS)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class).getEventTransport()
                            .getWakeBootstrapShards()).isEqualTo(WakeBootstrapLanes.MAX_SHARDS);
                });

        for (String invalid : List.of("0", "-1", "257")) {
            setUp();
            enabled().withPropertyValues("qwen.managed-agent.event-transport.wake-bootstrap-shards=" + invalid)
                    .run(started -> assertThat(started).hasFailed()
                            .getFailure().hasStackTraceContaining("wake-bootstrap-shards"));
            verify(provider, never()).newProducerBuilder();
        }
    }

    @Test
    void bindsProducerRetryBufferCapacityAndRejectsOutOfRangeValues() throws Exception {
        enabled().withPropertyValues("qwen.managed-agent.event-transport.producer-retry-buffer-capacity=0")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class).getEventTransport()
                            .getProducerRetryBufferCapacity()).isZero();
                });

        setUp();
        enabled().withPropertyValues("qwen.managed-agent.event-transport.producer-retry-buffer-capacity=256")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class).getEventTransport()
                            .getProducerRetryBufferCapacity()).isEqualTo(256);
                });

        setUp();
        enabled().withPropertyValues("qwen.managed-agent.event-transport.producer-retry-buffer-capacity=65536")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class).getEventTransport()
                            .getProducerRetryBufferCapacity()).isEqualTo(65536);
                });

        for (String invalid : List.of("-1", "65537")) {
            setUp();
            enabled().withPropertyValues(
                    "qwen.managed-agent.event-transport.producer-retry-buffer-capacity=" + invalid)
                    .run(started -> assertThat(started).hasFailed()
                            .getFailure().hasStackTraceContaining("producer-retry-buffer-capacity"));
            verify(provider, never()).newProducerBuilder();
        }
    }

    private static void awaitUntil(BooleanSupplier condition) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
    }
}
