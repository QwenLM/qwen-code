package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicPublicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.event.EventTransportConsumer;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.alibaba.qwen.code.managedagent.session.OwnerSubscriptions;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.actuate.health.Status;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.time.Duration;
import java.util.concurrent.ScheduledFuture;

/**
 * Wires the broker EventTransport (design
 * 2026-10-04-managed-agent-event-transport): the authoritative-journal
 * producer (phase MQ2b), and the public-event producer and the two consumer
 * lanes (phase MQ2c). Every bean here exists only when
 * {@code qwen.managed-agent.event-transport.enabled=true}, so a flag-off
 * deployment creates no producer, no consumer and no transport, and the
 * after-commit seam's transport list stays empty — the MQ2 byte-identical
 * exit check is an inspectable property of this class, not a claim.
 *
 * <p>Deployment prerequisites, all on the broker (RocketMQ 5.5.0+ with
 * {@code enableLmq}): the topic is a LITE topic, and three groups are
 * pre-created as LITE groups bound to it — the configured capability-probe,
 * wake-bootstrap and owner groups — because subscribeLite rejects an
 * auto-created (regular) group with "regular group cannot use LITE mode".
 * mqadmin creates nothing, printing only its usage, unless a cluster (-c) or
 * broker (-b) is named:
 * <pre>
 *   mqadmin updateTopic -c &lt;cluster&gt; -t &lt;topic&gt; -a +message.type=LITE
 *   mqadmin updateSubGroup -c &lt;cluster&gt; -g &lt;group&gt; -o true \
 *     --attributes +lite.bind.topic=&lt;topic&gt;
 * </pre>
 * scripts/rocketmq-lite-broker.sh provisions exactly this for the broker
 * gates.
 * The wake-bootstrap group is shared by every node: the sharded bootstrap
 * LiteTopics are each consumed in order by one member at a time (default 16
 * shards, #14251), so a single node crash holding an unacknowledged wake only
 * delays its shard while the rest of the cluster activates without waiting;
 * each listener only checks SQL and claims, and hands each load to a small
 * pool. The owner group is shared too, and each node subscribes it only to the
 * Sessions its Harness writes (§11).
 */
@Configuration
@ConditionalOnProperty(prefix = "qwen.managed-agent.event-transport",
        name = "enabled", havingValue = "true")
public class EventTransportConfiguration {
    // The lite topic only the startup capability probe uses.
    static final String CAPABILITY_PROBE_LITE = "capability-probe";
    private static final Duration RETRY_FLUSH_INTERVAL = Duration.ofSeconds(1);

    // Replaceable, so the wiring can be exercised without a broker.
    @Bean
    @ConditionalOnMissingBean(RocketMqEventClients.class)
    public RocketMqEventClients eventTransportClientProvider() { return new RocketMqEventClients(); }

    /** The one producer both wires share; closing it closes the connections. */
    @Bean(destroyMethod = "close")
    public RocketMqEventClients.Publisher eventTransportProducer(RocketMqEventClients provider, ManagedAgentProperties properties) throws Exception {
        return provider.producer(properties);
    }

    @Bean(destroyMethod = "close")
    public LiteTopicEventTransport liteTopicEventTransport(RocketMqEventClients.Publisher producer,
            RocketMqEventClients provider, ManagedAgentProperties properties,
            ObjectProvider<ManagedTracer> tracer) {
        var transport = provider.journal(producer, properties);
        transport.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return transport;
    }

    @Bean
    public JdbcTransportConsumerStore transportConsumerStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        return new JdbcTransportConsumerStore(jdbc);
    }

    @Bean(destroyMethod = "close")
    public LiteTopicPublicEventTransport liteTopicPublicEventTransport(RocketMqEventClients.Publisher producer,
            RocketMqEventClients provider, ManagedAgentProperties properties,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper, JdbcTransportConsumerStore store,
            ObjectProvider<ManagedTracer> tracer) {
        var transport = provider.publicEvents(producer, properties, objectMapper, store::workspaceOf);
        transport.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return transport;
    }

    @Bean
    public OwnerSubscriptions ownerSubscriptions(HarnessConnector harness,
            JdbcTransportConsumerStore store) {
        return new OwnerSubscriptions(harness, store);
    }

    @Bean(destroyMethod = "close")
    public TransportWakeActivator transportWakeActivator(
            JdbcTransportConsumerStore store, HarnessConnector harness,
            OwnerSubscriptions owners, ObjectProvider<ManagedTracer> tracer) {
        var activator = new TransportWakeActivator(store, harness, owners::subscribe);
        activator.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return activator;
    }

    @Bean(destroyMethod = "close")
    public EventTransportConsumer eventTransportConsumer(
            TransportWakeActivator wakes, JdbcTransportConsumerStore store,
            MessageMaterializer materializer, ObjectProvider<ManagedTracer> tracer) {
        var consumer = new EventTransportConsumer(wakes, store, materializer);
        consumer.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return consumer;
    }

    /**
     * The owner lane: subscribed per Session by {@link OwnerSubscriptions},
     * never to a fixed LiteTopic.
     */
    @Bean(destroyMethod = "close")
    public EventSubscriptions eventTransportOwnerConsumer(RocketMqEventClients provider,
            ManagedAgentProperties properties, EventTransportConsumer listener, OwnerSubscriptions owners,
            ObjectProvider<ManagedTracer> tracer) throws Exception {
        return provider.owner(properties, listener, owners::bind,
                tracer.getIfAvailable(() -> ManagedTracer.NOOP));
    }

    /** The shared wake bootstrap lane: every node subscribes all bootstrap shard LiteTopics. */
    @Bean(destroyMethod = "close")
    public EventSubscriptions eventTransportWakeBootstrapConsumer(RocketMqEventClients provider,
            ManagedAgentProperties properties, EventTransportConsumer listener,
            ObjectProvider<ManagedTracer> tracer) throws Exception {
        return provider.wake(properties, listener, tracer.getIfAvailable(() -> ManagedTracer.NOOP));
    }

    /**
     * EventTransport background tasks run on their own two-thread scheduler:
     * owner reconciliation and reconnect probes call the broker synchronously,
     * so isolating them from both the default scheduler and the 1 s retry-buffer
     * flush task prevents slow broker RPCs from head-of-line blocking retries.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler eventTransportScheduler(
            ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(2).threadNamePrefix("event-transport-")
                .build();
    }

    @Bean(destroyMethod = "cancel")
    public ScheduledFuture<?> eventTransportOwnerReconcileTask(
            @Qualifier("eventTransportScheduler")
                    ThreadPoolTaskScheduler eventTransportScheduler,
            RocketMqEventClients provider,
            OwnerSubscriptions owners,
            // Ensures both consumer lanes are registered before the first tick.
            @Qualifier("eventTransportOwnerConsumer")
                    EventSubscriptions ownerConsumer,
            @Qualifier("eventTransportWakeBootstrapConsumer")
                    EventSubscriptions wakeBootstrapConsumer,
            ManagedAgentProperties properties) {
        return eventTransportScheduler.scheduleWithFixedDelay(() -> {
            if (provider.reconnectIfNeeded() || provider.isConnected()) {
                provider.flushRetryBuffer();
                owners.reconcile();
            }
        }, properties.getEventTransport().getOwnerReconcileInterval());
    }

    /**
     * Decouples the 1 s..15 s retry-buffer probe cadence from
     * {@code owner-reconcile-interval} when the broker stays connected while
     * sends fail transiently; healthy ticks return after a single volatile read.
     */
    @Bean(destroyMethod = "cancel")
    public ScheduledFuture<?> eventTransportRetryFlushTask(
            @Qualifier("eventTransportScheduler")
                    ThreadPoolTaskScheduler eventTransportScheduler,
            RocketMqEventClients provider,
            // Ensures the producer retry buffer is registered before the first tick.
            RocketMqEventClients.Publisher producer) {
        return eventTransportScheduler.scheduleWithFixedDelay(
                provider::flushRetryBuffer, RETRY_FLUSH_INTERVAL);
    }

    /**
     * {@code eventTransport}: surfaces degraded or misconfigured broker state
     * without entering the readiness group, because EventTransport is
     * best-effort and SQL remains authoritative. Actuator is optional.
     */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "org.springframework.boot.actuate.health.HealthIndicator")
    static class TransportHealth {
        private static final Status DEGRADED = new Status("DEGRADED");

        @Bean
        HealthIndicator eventTransportHealthIndicator(RocketMqEventClients provider) {
            return () -> {
                RocketMqEventClients.StatusSnapshot status = provider.status();
                Health.Builder builder = switch (status.state()) {
                    case CONNECTED -> Health.up();
                    case DEGRADED_UNREACHABLE, DEGRADED_MISCONFIGURED -> Health.status(DEGRADED);
                    case IDLE, CLOSED -> Health.unknown();
                };
                builder.withDetail("state", status.state().name())
                        .withDetail("endpoints", status.endpoints())
                        .withDetail("topic", status.topic())
                        .withDetail("reconnectAttempts", status.reconnectAttempts())
                        .withDetail("bufferedEnvelopes", status.bufferedEnvelopes())
                        .withDetail("droppedEnvelopes", status.droppedEnvelopes());
                if (status.lastError() != null) {
                    builder.withDetail("lastError", status.lastError());
                }
                return builder.build();
            };
        }
    }

    // #13200 / #14249 startup probes: fail fast on a broker that answers and
    // refuses LiteTopics, the LITE topic message type, or a required LITE
    // group, instead of silently degrading. When the broker is unreachable at
    // startup (nothing answers), start degraded and re-run both probes in the
    // background before carrying traffic.
}
