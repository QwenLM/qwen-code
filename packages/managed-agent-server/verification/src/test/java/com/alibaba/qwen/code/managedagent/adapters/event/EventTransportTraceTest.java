package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.config.EventTransportConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.event.EventTransportConsumer;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore.WakeFence;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumerBuilder;
import org.apache.rocketmq.client.apis.consumer.MessageListener;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.message.MessageId;
import org.apache.rocketmq.client.apis.message.MessageView;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.ProducerBuilder;
import org.apache.rocketmq.client.apis.producer.SendReceipt;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class EventTransportTraceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOPIC = "managed-agent-events";
    private static final String TENANT = "tenant-1";
    private static final String WORKSPACE = "workspace-1";
    private static final String SESSION = "session-1";
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String PARENT_SPAN_ID = "00f067aa0ba902b7";

    @Test
    void journalPublishAndWakeConsumePropagateTraceContextThroughUserProperties() throws Exception {
        SpanRecorder spans = new SpanRecorder();
        Producer producer = mock(Producer.class);
        SendReceipt receipt = receipt("msg-journal-1");
        CountDownLatch sentLatch = new CountDownLatch(3);
        when(producer.sendAsync(any())).thenAnswer(invocation -> {
            sentLatch.countDown();
            return CompletableFuture.completedFuture(receipt);
        });

        ExecutorService journalExecutor = Executors.newSingleThreadExecutor();
        try (var transport = new LiteTopicEventTransport(producer, ClientServiceProvider.loadService(),
                TOPIC, "wake-bootstrap", 1, journalExecutor)) {
            transport.configureTracer(spans.tracer);

            TraceContext inbound = TraceContext.parse("00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=mq");
            String commitSpanId = spans.tracer.spanBuilder("managed_agent.session_store.commit")
                    .parent(inbound)
                    .call(span -> {
                        transport.publishCommitted(journalRecord(
                                eventRecord(1, "evt-1", "input.accepted"),
                                eventRecord(2, "evt-2", ManagedEventEnvelopes.KIND_WAKE_REQUESTED)));
                        return span.traceContext().orElseThrow().spanId();
                    });

            assertThat(sentLatch.await(5, TimeUnit.SECONDS)).isTrue();
            journalExecutor.shutdown();
            assertThat(journalExecutor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();

            ArgumentCaptor<Message> sentCaptor = ArgumentCaptor.forClass(Message.class);
            verify(producer, times(3)).sendAsync(sentCaptor.capture());
            List<Message> sent = sentCaptor.getAllValues();
            List<SpanData> publishes = spans.spans("managed_agent.event_transport.publish");
            assertThat(publishes).hasSize(3);

            for (int index = 0; index < 3; index++) {
                SpanData publish = publishes.get(index);
                Message message = sent.get(index);
                assertThat(publish.getKind()).isEqualTo(SpanKind.PRODUCER);
                assertThat(publish.getTraceId()).isEqualTo(TRACE_ID);
                assertThat(publish.getParentSpanId()).isEqualTo(commitSpanId);
                assertThat(SpanRecorder.attribute(publish, "messaging.system")).isEqualTo("rocketmq");
                assertThat(SpanRecorder.attribute(publish, "messaging.destination.name")).isEqualTo(TOPIC);
                assertThat(SpanRecorder.attribute(publish, "messaging.operation.type")).isEqualTo("send");
                assertThat(SpanRecorder.attribute(publish, "managed_agent.event_transport.stream"))
                        .isEqualTo(ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL);
                assertThat(SpanRecorder.attribute(publish, "managed_agent.tenant_id")).isEqualTo(TENANT);
                assertThat(SpanRecorder.attribute(publish, "session.id")).isEqualTo(SESSION);
                assertThat(SpanRecorder.attribute(publish, "messaging.message.id")).isEqualTo("msg-journal-1");
                assertThat(publish.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

                assertThat(message.getProperties()).containsEntry(TraceContext.TRACEPARENT,
                        "00-" + TRACE_ID + "-" + publish.getSpanId() + "-01");
                assertThat(message.getProperties()).containsEntry(TraceContext.TRACESTATE, "vendor=mq");
            }

            // Deliver the wake-bootstrap message into the consumer and verify context reaches the async wake loader.
            Message wakeMessage = sent.get(2);
            SpanData wakePublish = publishes.get(2);
            TransportConsumerStore store = mock(TransportConsumerStore.class);
            when(store.wakeFence(TENANT, SESSION))
                    .thenReturn(Optional.of(new WakeFence("ACTIVE", WORKSPACE, "ACTIVE", 2L, false, false)));
            when(store.claimWake(TENANT, SESSION, 2L)).thenReturn(true);
            HarnessConnector harness = mock(HarnessConnector.class);
            when(harness.isAvailable()).thenReturn(true);

            CountDownLatch wakeRan = new CountDownLatch(1);
            AtomicReference<TraceContext> wakeThreadContext = new AtomicReference<>();
            doAnswer(invocation -> {
                wakeThreadContext.set(spans.tracer.currentContext().orElse(null));
                wakeRan.countDown();
                return null;
            }).when(harness).recoverForWake(TENANT, SESSION);

            try (TransportWakeActivator wakes = new TransportWakeActivator(store, harness, ignored -> {});
                    EventTransportConsumer consumer = new EventTransportConsumer(wakes, store,
                            mock(MessageMaterializer.class))) {
                wakes.configureTracer(spans.tracer);
                consumer.configureTracer(spans.tracer);

                MessageView view = messageView(wakeMessage, "msg-wake-42");
                ConsumeResult result = RocketMqMessages.consume(consumer, view, spans.tracer, "wake-group");
                assertThat(result).isEqualTo(ConsumeResult.SUCCESS);
                assertThat(wakeRan.await(5, TimeUnit.SECONDS)).isTrue();
            }

            List<SpanData> consumes = spans.spans("managed_agent.event_transport.consume");
            assertThat(consumes).hasSize(1);
            SpanData consume = consumes.getFirst();
            assertThat(consume.getKind()).isEqualTo(SpanKind.CONSUMER);
            assertThat(consume.getTraceId()).isEqualTo(TRACE_ID);
            assertThat(consume.getParentSpanId()).isEqualTo(wakePublish.getSpanId());
            assertThat(SpanRecorder.attribute(consume, "messaging.system")).isEqualTo("rocketmq");
            assertThat(SpanRecorder.attribute(consume, "messaging.destination.name")).isEqualTo(TOPIC);
            assertThat(SpanRecorder.attribute(consume, "messaging.operation.type")).isEqualTo("process");
            assertThat(SpanRecorder.attribute(consume, "messaging.consumer.group.name")).isEqualTo("wake-group");
            assertThat(SpanRecorder.attribute(consume, "messaging.message.id")).isEqualTo("msg-wake-42");
            assertThat(consume.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

            assertThat(wakeThreadContext.get()).isNotNull();
            assertThat(wakeThreadContext.get().traceId()).isEqualTo(TRACE_ID);
            assertThat(wakeThreadContext.get().spanId()).isEqualTo(consume.getSpanId());
        } finally {
            journalExecutor.shutdownNow();
        }
    }

    @Test
    void publicEventPublishAndConsumePropagateAcrossBackgroundExecutorsAndSkipUnsentRows() throws Exception {
        SpanRecorder spans = new SpanRecorder();
        Producer producer = mock(Producer.class);
        CountDownLatch sentLatch = new CountDownLatch(1);
        AtomicReference<Message> capturedMessage = new AtomicReference<>();
        when(producer.sendAsync(any())).thenAnswer(invocation -> {
            capturedMessage.set(invocation.getArgument(0));
            sentLatch.countDown();
            return CompletableFuture.completedFuture(receipt("msg-pub-7"));
        });

        ExecutorService publicExecutor = Executors.newSingleThreadExecutor();
        try (var transport = new LiteTopicPublicEventTransport(producer, ClientServiceProvider.loadService(),
                TOPIC, JSON, (tenant, session) -> "missing".equals(session)
                        ? Optional.empty() : Optional.of(WORKSPACE), publicExecutor)) {
            transport.configureTracer(spans.tracer);

            // Empty batches and rows without a workspace emit no publish span.
            transport.publish(List.of());
            transport.publish(List.of(eventRecordRow("missing", 1)));

            String commitSpanId = spans.tracer.spanBuilder("http-commit").root().call(span -> {
                transport.publish(List.of(eventRecordRow(SESSION, 7)));
                return span.traceContext().orElseThrow().spanId();
            });
            assertThat(sentLatch.await(5, TimeUnit.SECONDS)).isTrue();
            publicExecutor.shutdown();
            assertThat(publicExecutor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();

            List<SpanData> publishes = spans.spans("managed_agent.event_transport.publish");
            assertThat(publishes).hasSize(1);
            SpanData publish = publishes.getFirst();
            assertThat(publish.getKind()).isEqualTo(SpanKind.PRODUCER);
            assertThat(publish.getParentSpanId()).isEqualTo(commitSpanId);
            assertThat(SpanRecorder.attribute(publish, "managed_agent.event_transport.stream"))
                    .isEqualTo(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT);
            assertThat(SpanRecorder.attribute(publish, "messaging.message.id")).isEqualTo("msg-pub-7");

            // Deliver to owner consumer and verify trace context flows into background materialization.
            TransportConsumerStore store = mock(TransportConsumerStore.class);
            when(store.materializedThrough(TENANT, SESSION)).thenReturn(OptionalLong.of(6L));
            MessageMaterializer materializer = mock(MessageMaterializer.class);
            CountDownLatch materialized = new CountDownLatch(1);
            AtomicReference<TraceContext> materializerContext = new AtomicReference<>();
            doAnswer(invocation -> {
                materializerContext.set(spans.tracer.currentContext().orElse(null));
                materialized.countDown();
                return null;
            }).when(materializer).materializeNotified(TENANT, SESSION);

            try (EventTransportConsumer consumer = new EventTransportConsumer(
                    mock(TransportWakeActivator.class), store, materializer)) {
                consumer.configureTracer(spans.tracer);
                RocketMqMessages.consume(consumer, messageView(capturedMessage.get(), "msg-pub-7"),
                        spans.tracer, "owner-group");
                assertThat(materialized.await(5, TimeUnit.SECONDS)).isTrue();
            }

            SpanData consume = spans.spans("managed_agent.event_transport.consume").getFirst();
            assertThat(consume.getTraceId()).isEqualTo(publish.getTraceId());
            assertThat(consume.getParentSpanId()).isEqualTo(publish.getSpanId());
            assertThat(SpanRecorder.attribute(consume, "messaging.consumer.group.name")).isEqualTo("owner-group");
            assertThat(materializerContext.get()).isNotNull();
            assertThat(materializerContext.get().traceId()).isEqualTo(publish.getTraceId());
            assertThat(materializerContext.get().spanId()).isEqualTo(consume.getSpanId());
        }
    }

    @Test
    void publishAndConsumeFailuresRecordExceptionTypeOnlyAndMissingContextStartsRoot() {
        SpanRecorder spans = new SpanRecorder();
        Producer producer = mock(Producer.class);
        ClientServiceProvider failingProvider = mock(ClientServiceProvider.class);
        when(failingProvider.newMessageBuilder())
                .thenThrow(new IllegalArgumentException("secret-envelope-payload"));

        var buildFailTransport = new LiteTopicEventTransport(producer, failingProvider,
                TOPIC, "wake-bootstrap", 1, Runnable::run);
        buildFailTransport.configureTracer(spans.tracer);
        buildFailTransport.publishCommitted(journalRecord(eventRecord(1, "evt-1", "input.accepted")));
        verify(producer, never()).sendAsync(any());

        when(producer.sendAsync(any()))
                .thenThrow(new IllegalStateException("secret-sync-broker-address"))
                .thenReturn(CompletableFuture.failedFuture(
                        new CompletionException(new IllegalArgumentException("secret-async-broker-error"))));
        var transport = new LiteTopicEventTransport(producer, ClientServiceProvider.loadService(),
                TOPIC, "wake-bootstrap", 1, Runnable::run);
        transport.configureTracer(spans.tracer);
        transport.publishCommitted(journalRecord(
                eventRecord(2, "evt-2", "input.accepted"),
                eventRecord(3, "evt-3", "input.accepted")));

        Producer nullFutureProducer = mock(Producer.class);
        when(nullFutureProducer.sendAsync(any())).thenReturn(null);
        AtomicReference<Throwable> nullFutureDrop = new AtomicReference<>();
        var publicEnvelope = ManagedEventEnvelopes.fromPublicEventRow(
                ManagedEventEnvelopes.publicEventRow(eventRecordRow(SESSION, 4), JSON), WORKSPACE);
        RocketMqMessages.publishAsync(nullFutureProducer, ClientServiceProvider.loadService(),
                TOPIC, SESSION, publicEnvelope, spans.tracer, ignored -> {}, nullFutureDrop::set);
        assertThat(nullFutureDrop.get()).isInstanceOf(NullPointerException.class);

        List<SpanData> publishes = spans.spans("managed_agent.event_transport.publish");
        assertThat(publishes).hasSize(4);
        assertErrorSpan(publishes.get(0), "IllegalArgumentException");
        assertErrorSpan(publishes.get(1), "IllegalStateException");
        assertErrorSpan(publishes.get(2), "IllegalArgumentException");
        assertErrorSpan(publishes.get(3), "NullPointerException");

        // Missing or malformed traceparent starts a detached root consumer span even if a stale span is active.
        MessageView untraced = mock(MessageView.class);
        when(untraced.getTopic()).thenReturn(TOPIC);
        when(untraced.getProperties()).thenReturn(Map.of(TraceContext.TRACEPARENT, "not-valid"));
        when(untraced.getMessageId()).thenReturn(messageId("msg-root-1"));
        when(untraced.getBody()).thenReturn(ByteBuffer.wrap("{}".getBytes(StandardCharsets.UTF_8)));

        EventMessageListener failingListener = (body, id) -> {
            throw new IllegalStateException("secret-listener-body");
        };
        spans.tracer.spanBuilder("stale-caller").root().call(stale -> {
            assertThatThrownBy(() -> RocketMqMessages.consume(failingListener, untraced, spans.tracer, "owner-group"))
                    .isInstanceOf(IllegalStateException.class);
            return null;
        });

        List<SpanData> consumes = spans.spans("managed_agent.event_transport.consume");
        assertThat(consumes).hasSize(1);
        assertThat(consumes.getFirst().getParentSpanContext().isValid()).isFalse();
        assertErrorSpan(consumes.getFirst(), "IllegalStateException");
    }

    @Test
    void defaultNoopOmitsPropertiesAndConfigurationWiresTracerIntoProducersAndConsumers() throws Exception {
        Producer noopProducer = mock(Producer.class);
        SendReceipt noopReceipt = receipt("msg-noop");
        when(noopProducer.sendAsync(any())).thenReturn(CompletableFuture.completedFuture(noopReceipt));
        var noopTransport = new LiteTopicEventTransport(noopProducer, ClientServiceProvider.loadService(),
                TOPIC, "wake-bootstrap", 1, Runnable::run);
        noopTransport.publishCommitted(journalRecord(eventRecord(1, "evt-1", "input.accepted")));
        ArgumentCaptor<Message> noopSent = ArgumentCaptor.forClass(Message.class);
        verify(noopProducer).sendAsync(noopSent.capture());
        assertThat(noopSent.getValue().getProperties())
                .doesNotContainKeys(TraceContext.TRACEPARENT, TraceContext.TRACESTATE);

        // Verify EventTransportConfiguration wires ManagedTracer into all six beans: both producers,
        // both consumer lanes, and the background wake/materialization executors.
        SpanRecorder spans = new SpanRecorder();
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:event-transport-trace-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(dataSource);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                        + " workspace_storage_id, workspace_id, workspace_generation, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1, 'storage-1', ?, 1, '.', ?, 1, ?, ?)",
                TENANT, SESSION, WORKSPACE,
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, state, writer_generation,"
                        + " writer_id, writer_lease_until, journal_revision, committed_sequence, activation_epoch,"
                        + " compacted_through_revision, recovery_status, gmt_create, gmt_modified,"
                        + " harness_session_id, head_kind)"
                        + " VALUES (?, ?, ?, 'SEALED', 1, 'prior', NULL, 1, 2, 0, 0, 'READY', 1, 1, ?,"
                        + " 'MANAGED_SESSION')",
                TENANT, WORKSPACE, SESSION, SESSION);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 7, 6, 1)",
                TENANT, SESSION);

        ClientServiceProvider provider = mock(ClientServiceProvider.class);
        ClientServiceProvider real = ClientServiceProvider.loadService();
        when(provider.newMessageBuilder()).thenAnswer(invocation -> real.newMessageBuilder());
        Producer wiredProducer = mock(Producer.class);
        SendReceipt wiredReceipt = receipt("msg-wired");
        CountDownLatch journalPublished = new CountDownLatch(3);
        CountDownLatch publicPublished = new CountDownLatch(1);
        AtomicReference<Message> publicMessage = new AtomicReference<>();
        AtomicReference<Message> wakeMessage = new AtomicReference<>();
        when(wiredProducer.sendAsync(any())).thenAnswer(invocation -> {
            Message sent = invocation.getArgument(0);
            var bodyBuffer = sent.getBody().duplicate();
            byte[] bodyBytes = new byte[bodyBuffer.remaining()];
            bodyBuffer.get(bodyBytes);
            String payload = new String(bodyBytes, StandardCharsets.UTF_8);
            if (payload.contains(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT)) {
                publicMessage.set(sent);
                publicPublished.countDown();
            } else {
                if (payload.contains(ManagedEventEnvelopes.KIND_WAKE_REQUESTED)) {
                    wakeMessage.set(sent);
                }
                journalPublished.countDown();
            }
            return CompletableFuture.completedFuture(wiredReceipt);
        });
        ProducerBuilder producerBuilder = mock(ProducerBuilder.class, RETURNS_SELF);
        when(producerBuilder.build()).thenReturn(wiredProducer);
        when(provider.newProducerBuilder()).thenReturn(producerBuilder);

        LitePushConsumerBuilder probeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder ownerBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        LitePushConsumerBuilder wakeBuilder = mock(LitePushConsumerBuilder.class, RETURNS_SELF);
        when(probeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(ownerBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(wakeBuilder.build()).thenReturn(mock(LitePushConsumer.class));
        when(provider.newLitePushConsumerBuilder()).thenReturn(probeBuilder, ownerBuilder, wakeBuilder);

        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        CountDownLatch wakeLoaded = new CountDownLatch(1);
        AtomicReference<TraceContext> wakeContext = new AtomicReference<>();
        doAnswer(invocation -> {
            wakeContext.set(spans.tracer.currentContext().orElse(null));
            wakeLoaded.countDown();
            return null;
        }).when(harness).recoverForWake(TENANT, SESSION);

        MessageMaterializer materializer = mock(MessageMaterializer.class);
        CountDownLatch materialized = new CountDownLatch(1);
        AtomicReference<TraceContext> materializerContext = new AtomicReference<>();
        doAnswer(invocation -> {
            materializerContext.set(spans.tracer.currentContext().orElse(null));
            materialized.countDown();
            return null;
        }).when(materializer).materializeNotified(TENANT, SESSION);

        ArgumentCaptor<MessageListener> ownerListener = ArgumentCaptor.forClass(MessageListener.class);
        ArgumentCaptor<MessageListener> wakeListener = ArgumentCaptor.forClass(MessageListener.class);

        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, EventTransportConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.event-transport.enabled=true",
                        "qwen.managed-agent.event-transport.endpoints=127.0.0.1:8081",
                        "qwen.managed-agent.event-transport.topic=" + TOPIC)
                .withBean(RocketMqEventClients.class, () -> new RocketMqEventClients(provider))
                .withBean(ManagedTracer.class, () -> spans.tracer)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> jdbc)
                .withBean("managedAgentClock", Clock.class, Clock::systemUTC)
                .withBean("managedAgentObjectMapper", ObjectMapper.class, ObjectMapper::new)
                .withBean(HarnessConnector.class, () -> harness)
                .withBean(MessageMaterializer.class, () -> materializer)
                .withBean(ThreadPoolTaskSchedulerBuilder.class, ThreadPoolTaskSchedulerBuilder::new)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    // Startup capability probe emitted no event_transport spans.
                    assertThat(spans.spans("managed_agent.event_transport.publish")).isEmpty();

                    String journalCallerSpanId = spans.tracer.spanBuilder("wired-journal-commit").root().call(span -> {
                        context.getBean(LiteTopicEventTransport.class)
                                .publishCommitted(journalRecord(
                                        eventRecord(1, "evt-wired-1", "input.accepted"),
                                        eventRecord(2, "evt-wired-2", ManagedEventEnvelopes.KIND_WAKE_REQUESTED)));
                        return span.traceContext().orElseThrow().spanId();
                    });
                    assertThat(journalPublished.await(5, TimeUnit.SECONDS)).isTrue();
                    context.getBean(LiteTopicEventTransport.class).close();
                    assertThat(wakeMessage.get()).isNotNull();

                    String publicCallerSpanId = spans.tracer.spanBuilder("wired-public-commit").root().call(span -> {
                        context.getBean(LiteTopicPublicEventTransport.class)
                                .publish(List.of(eventRecordRow(SESSION, 7)));
                        return span.traceContext().orElseThrow().spanId();
                    });
                    assertThat(publicPublished.await(5, TimeUnit.SECONDS)).isTrue();
                    context.getBean(LiteTopicPublicEventTransport.class).close();
                    assertThat(publicMessage.get()).isNotNull();

                    List<SpanData> wiredPublishes = spans.spans("managed_agent.event_transport.publish");
                    assertThat(wiredPublishes).hasSize(4);
                    SpanData wakePublish = wiredPublishes.get(2);
                    assertThat(wakePublish.getParentSpanId()).isEqualTo(journalCallerSpanId);
                    SpanData publicPublish = wiredPublishes.stream()
                            .filter(s -> ManagedEventEnvelopes.STREAM_PUBLIC_EVENT.equals(
                                    SpanRecorder.attribute(s, "managed_agent.event_transport.stream")))
                            .findFirst().orElseThrow();
                    assertThat(publicPublish.getParentSpanId()).isEqualTo(publicCallerSpanId);

                    verify(ownerBuilder).setMessageListener(ownerListener.capture());
                    verify(wakeBuilder).setMessageListener(wakeListener.capture());
                    assertThat(ownerListener.getValue()
                            .consume(messageView(publicMessage.get(), "msg-in-pub")))
                            .isEqualTo(ConsumeResult.SUCCESS);
                    assertThat(materialized.await(5, TimeUnit.SECONDS)).isTrue();

                    assertThat(wakeListener.getValue()
                            .consume(messageView(wakeMessage.get(), "msg-in-wake")))
                            .isEqualTo(ConsumeResult.SUCCESS);
                    assertThat(wakeLoaded.await(5, TimeUnit.SECONDS)).isTrue();

                    List<SpanData> wiredConsumes = spans.spans("managed_agent.event_transport.consume");
                    assertThat(wiredConsumes).hasSize(2);
                    SpanData ownerConsume = wiredConsumes.get(0);
                    SpanData wakeConsume = wiredConsumes.get(1);
                    assertThat(ownerConsume.getParentSpanId()).isEqualTo(publicPublish.getSpanId());
                    assertThat(SpanRecorder.attribute(ownerConsume, "messaging.consumer.group.name"))
                            .isNotBlank();
                    assertThat(wakeConsume.getParentSpanId()).isEqualTo(wakePublish.getSpanId());
                    assertThat(SpanRecorder.attribute(wakeConsume, "messaging.consumer.group.name"))
                            .isNotBlank();
                    assertThat(materializerContext.get()).isNotNull();
                    assertThat(materializerContext.get().traceId()).isEqualTo(ownerConsume.getTraceId());
                    assertThat(materializerContext.get().spanId()).isEqualTo(ownerConsume.getSpanId());
                    assertThat(wakeContext.get()).isNotNull();
                    assertThat(wakeContext.get().traceId()).isEqualTo(wakeConsume.getTraceId());
                    assertThat(wakeContext.get().spanId()).isEqualTo(wakeConsume.getSpanId());
                });
    }

    @Test
    void producerRetryBufferPreservesCallerTraceContextAcrossBufferedRetry() throws Exception {
        SpanRecorder spans = new SpanRecorder();
        AtomicReference<Producer> producerRef = new AtomicReference<>(null);
        ProducerRetryBuffer buffer = new ProducerRetryBuffer(
                producerRef::get,
                ClientServiceProvider.loadService(),
                TOPIC,
                16,
                System::nanoTime,
                Duration.ZERO,
                Duration.ofMillis(10));
        var envelope = ManagedEventEnvelopes.fromPublicEventRow(
                ManagedEventEnvelopes.publicEventRow(eventRecordRow(SESSION, 9), JSON), WORKSPACE);

        String callerSpanId = spans.tracer.spanBuilder("caller-commit").root().call(span -> {
            buffer.publish(SESSION, envelope, spans.tracer);
            return span.traceContext().orElseThrow().spanId();
        });
        assertThat(buffer.bufferedCount()).isEqualTo(1);

        Producer recovered = mock(Producer.class);
        SendReceipt retryReceipt = receipt("msg-retry-9");
        ArgumentCaptor<Message> sentCaptor = ArgumentCaptor.forClass(Message.class);
        when(recovered.sendAsync(sentCaptor.capture()))
                .thenReturn(CompletableFuture.completedFuture(retryReceipt));
        producerRef.set(recovered);
        buffer.flush();

        List<SpanData> publishes = spans.spans("managed_agent.event_transport.publish");
        assertThat(publishes).hasSize(1);
        SpanData retryPublish = publishes.getFirst();
        assertThat(retryPublish.getParentSpanId()).isEqualTo(callerSpanId);
        assertThat(retryPublish.getAttributes().get(
                io.opentelemetry.api.common.AttributeKey.booleanKey("managed_agent.event_transport.retry")))
                .isTrue();
        assertThat(sentCaptor.getValue().getProperties()).containsEntry(
                TraceContext.TRACEPARENT,
                "00-" + retryPublish.getTraceId() + "-" + retryPublish.getSpanId() + "-01");
    }

    @Test
    void consumerMarksSpanErrorOnMalformedEnvelopeWhileReturningSuccess() {
        SpanRecorder spans = new SpanRecorder();
        MessageView bad = mock(MessageView.class);
        when(bad.getTopic()).thenReturn(TOPIC);
        when(bad.getProperties()).thenReturn(Map.of());
        when(bad.getMessageId()).thenReturn(messageId("msg-bad-1"));
        when(bad.getBody()).thenReturn(ByteBuffer.wrap("{not-json".getBytes(StandardCharsets.UTF_8)));

        try (EventTransportConsumer consumer = new EventTransportConsumer(
                mock(TransportWakeActivator.class),
                mock(TransportConsumerStore.class),
                mock(MessageMaterializer.class))) {
            consumer.configureTracer(spans.tracer);
            ConsumeResult result = RocketMqMessages.consume(consumer, bad, spans.tracer, "owner-group");
            assertThat(result).isEqualTo(ConsumeResult.SUCCESS);
        }

        List<SpanData> consumes = spans.spans("managed_agent.event_transport.consume");
        assertThat(consumes).hasSize(1);
        SpanData consume = consumes.getFirst();
        assertThat(consume.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(SpanRecorder.attribute(consume, "managed_agent.outcome")).isEqualTo("malformed_envelope");
    }

    private static void assertErrorSpan(SpanData span, String expectedType) {
        assertThat(span.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(span.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(span, "error.type")).isEqualTo(expectedType);
    }

    private static SendReceipt receipt(String id) {
        SendReceipt receipt = mock(SendReceipt.class);
        MessageId messageId = messageId(id);
        when(receipt.getMessageId()).thenReturn(messageId);
        return receipt;
    }

    private static MessageId messageId(String id) {
        return new MessageId() {
            @Override
            public String getVersion() {
                return "01";
            }

            @Override
            public String toString() {
                return id;
            }
        };
    }

    private static MessageView messageView(Message sent, String id) {
        MessageView view = mock(MessageView.class);
        when(view.getTopic()).thenReturn(sent.getTopic());
        when(view.getProperties()).thenReturn(sent.getProperties());
        when(view.getMessageId()).thenReturn(messageId(id));
        when(view.getBody()).thenReturn(sent.getBody().duplicate());
        return view;
    }

    private static String eventRecord(long sequence, String eventId, String kind) {
        return "{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\"" + SESSION
                + "\",\"managedSession\":{\"v\":1,\"sequence\":" + sequence + ",\"eventId\":\"" + eventId
                + "\",\"sessionKey\":{\"tenantId\":\"" + TENANT + "\",\"workspaceId\":\"" + WORKSPACE
                + "\",\"sessionId\":\"" + SESSION + "\"},\"kind\":\"" + kind
                + "\",\"occurredAt\":1760000000000,\"payload\":{}}}";
    }

    private static byte[] journalRecord(String... lines) {
        return (String.join("\n", lines) + "\n").getBytes(StandardCharsets.UTF_8);
    }

    private static EventRecord eventRecordRow(String session, long sequence) {
        return new EventRecord(TENANT, session, sequence, "evt-" + sequence, "turn-1",
                "item.output_text.delta", Map.of("text", "hi"), false, null, 1_760_000_000_000L + sequence);
    }

    @Configuration
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
