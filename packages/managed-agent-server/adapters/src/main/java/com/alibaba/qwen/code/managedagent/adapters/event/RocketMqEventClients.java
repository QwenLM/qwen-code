package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.apache.rocketmq.client.apis.ClientConfiguration;
import org.apache.rocketmq.client.apis.ClientConfigurationBuilder;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.StaticSessionCredentialsProvider;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.java.exception.ForbiddenException;
import org.apache.rocketmq.client.java.exception.InternalErrorException;
import org.apache.rocketmq.client.java.exception.LiteSubscriptionQuotaExceededException;
import org.apache.rocketmq.client.java.exception.LiteTopicQuotaExceededException;
import org.apache.rocketmq.client.java.exception.ProxyTimeoutException;
import org.apache.rocketmq.client.java.exception.TooManyRequestsException;
import org.apache.rocketmq.client.java.exception.UnauthorizedException;
import org.apache.rocketmq.shaded.io.grpc.Status;
import org.apache.rocketmq.shaded.io.grpc.StatusException;
import org.apache.rocketmq.shaded.io.grpc.StatusRuntimeException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.net.ssl.SSLException;

import java.io.Closeable;
import java.io.IOException;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

public final class RocketMqEventClients {
    public static final String CAPABILITY_PROBE_LITE = "capability-probe";
    private static final Logger LOG = LoggerFactory.getLogger(RocketMqEventClients.class);
    private static final Duration DEFAULT_INITIAL_BACKOFF = Duration.ofSeconds(1);
    private static final Duration DEFAULT_MAX_BACKOFF = Duration.ofSeconds(15);
    private static final int MAX_ERROR_LENGTH = 320;

    public enum State {
        IDLE,
        CONNECTED,
        DEGRADED_UNREACHABLE,
        DEGRADED_MISCONFIGURED,
        CLOSED
    }

    public record StatusSnapshot(
            State state,
            String endpoints,
            String topic,
            long reconnectAttempts,
            String lastError,
            int bufferedEnvelopes,
            long droppedEnvelopes) {
    }

    record EndpointConfig(
            String endpoints,
            String topic,
            String namespace,
            boolean sslEnabled,
            String accessKey,
            String secretKey,
            String capabilityProbeGroup,
            String wakeBootstrapLiteTopic,
            int wakeBootstrapShards,
            String wakeBootstrapGroup,
            String ownerGroup,
            int producerRetryBufferCapacity) {
        static EndpointConfig from(ManagedAgentSettings.EventTransport config) {
            return new EndpointConfig(
                    StringUtils.trimToEmpty(config.getEndpoints()),
                    StringUtils.trimToEmpty(config.getTopic()),
                    StringUtils.trimToEmpty(config.getNamespace()),
                    config.isSslEnabled(),
                    StringUtils.trimToEmpty(config.getAccessKey()),
                    StringUtils.trimToEmpty(config.getSecretKey()),
                    config.getCapabilityProbeGroup(),
                    StringUtils.trimToEmpty(config.getWakeBootstrapLiteTopic()),
                    config.getWakeBootstrapShards(),
                    config.getWakeBootstrapGroup(),
                    config.getOwnerGroup(),
                    config.getProducerRetryBufferCapacity());
        }

        @Override
        public String toString() {
            return "EndpointConfig[endpoints=" + endpoints + ", topic=" + topic
                    + ", namespace=" + namespace + ", sslEnabled=" + sslEnabled
                    + ", wakeBootstrapShards=" + wakeBootstrapShards
                    + ", producerRetryBufferCapacity=" + producerRetryBufferCapacity
                    + ", aclConfigured=" + (StringUtils.isNotBlank(accessKey) && StringUtils.isNotBlank(secretKey))
                    + "]";
        }
    }

    private record ConsumerLane(EventMessageListener listener, ManagedTracer tracer) {
    }

    private static final class BrokerUnreachableException extends RuntimeException {
        private BrokerUnreachableException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private final ClientServiceProvider provider;
    private final LongSupplier nanoClock;
    private final long initialBackoffNanos;
    private final long maxBackoffNanos;

    private final Object lock = new Object();
    private volatile State state = State.IDLE;
    private EndpointConfig endpointConfig;
    private Publisher publisherHandle;
    private ManagedSubscriptions ownerHandle;
    private ManagedSubscriptions wakeHandle;
    private ConsumerLane ownerLane;
    private ConsumerLane wakeLane;
    private long reconnectAttempts;
    private String lastError;
    private long backoffNanos;
    private long nextAttemptNanos;
    private boolean reconnecting;
    private boolean closed;

    public RocketMqEventClients() {
        this(ClientServiceProvider.loadService(), System::nanoTime,
                DEFAULT_INITIAL_BACKOFF, DEFAULT_MAX_BACKOFF);
    }

    public RocketMqEventClients(ClientServiceProvider provider) {
        this(provider, System::nanoTime, DEFAULT_INITIAL_BACKOFF, DEFAULT_MAX_BACKOFF);
    }

    RocketMqEventClients(ClientServiceProvider provider, LongSupplier nanoClock,
            Duration initialBackoff, Duration maxBackoff) {
        this.provider = Objects.requireNonNull(provider, "provider");
        this.nanoClock = Objects.requireNonNull(nanoClock, "nanoClock");
        this.initialBackoffNanos = Math.max(0L, Objects.requireNonNull(initialBackoff, "initialBackoff").toNanos());
        this.maxBackoffNanos = Math.max(this.initialBackoffNanos,
                Objects.requireNonNull(maxBackoff, "maxBackoff").toNanos());
    }

    public static final class Publisher implements Closeable {
        private final RocketMqEventClients owner;
        private volatile Producer producer;
        private final ProducerRetryBuffer retryBuffer;

        private Publisher(RocketMqEventClients owner, Producer producer, String topic, int retryBufferCapacity) {
            this.owner = owner;
            this.producer = producer;
            this.retryBuffer = new ProducerRetryBuffer(
                    this::current, owner.provider, topic, retryBufferCapacity,
                    owner.nanoClock, Duration.ofNanos(owner.initialBackoffNanos),
                    Duration.ofNanos(owner.maxBackoffNanos));
        }

        Producer current() {
            return producer;
        }

        ProducerRetryBuffer retryBuffer() {
            return retryBuffer;
        }

        void onConnected() {
            retryBuffer.onProducerConnected();
        }

        void flush() {
            retryBuffer.flush();
        }

        void closeBuffer() {
            retryBuffer.close();
        }

        int bufferedCount() {
            return retryBuffer.bufferedCount();
        }

        long droppedCount() {
            return retryBuffer.droppedCount();
        }

        void attach(Producer next) {
            this.producer = next;
        }

        Producer detach() {
            Producer previous = this.producer;
            this.producer = null;
            return previous;
        }

        @Override
        public void close() throws IOException {
            owner.closePublisher(this);
        }
    }

    private static final class ManagedSubscriptions implements EventSubscriptions {
        private final RocketMqEventClients owner;
        private volatile LitePushConsumer consumer;

        private ManagedSubscriptions(RocketMqEventClients owner, LitePushConsumer consumer) {
            this.owner = owner;
            this.consumer = consumer;
        }

        void attach(LitePushConsumer next) {
            this.consumer = next;
        }

        LitePushConsumer detach() {
            LitePushConsumer previous = this.consumer;
            this.consumer = null;
            return previous;
        }

        @Override
        public Set<String> getLiteTopicSet() {
            LitePushConsumer current = consumer;
            return current == null ? Set.of() : current.getLiteTopicSet();
        }

        @Override
        public void subscribeLite(String topic) throws Exception {
            LitePushConsumer current = consumer;
            if (current == null) {
                throw new IllegalStateException("event-transport consumer is not connected yet");
            }
            current.subscribeLite(topic);
        }

        @Override
        public void unsubscribeLite(String topic) throws Exception {
            LitePushConsumer current = consumer;
            if (current == null) {
                return;
            }
            current.unsubscribeLite(topic);
        }

        @Override
        public void close() throws IOException {
            owner.closeSubscription(this);
        }
    }

    public boolean isConnected() {
        return state == State.CONNECTED;
    }

    public StatusSnapshot status() {
        Publisher pub;
        State currentState;
        String endpoints;
        String topic;
        long attempts;
        String error;
        synchronized (lock) {
            pub = publisherHandle;
            currentState = state;
            endpoints = endpointConfig == null ? "" : StringUtils.defaultString(endpointConfig.endpoints());
            topic = endpointConfig == null ? "" : StringUtils.defaultString(endpointConfig.topic());
            attempts = reconnectAttempts;
            error = lastError;
        }
        int buffered = pub == null ? 0 : pub.bufferedCount();
        long dropped = pub == null ? 0L : pub.droppedCount();
        return new StatusSnapshot(currentState, endpoints, topic, attempts, error, buffered, dropped);
    }

    /** Triggers a non-blocking flush of buffered envelopes when connected. */
    public void flushRetryBuffer() {
        Publisher pub;
        synchronized (lock) {
            pub = publisherHandle;
        }
        if (pub != null) {
            pub.flush();
        }
    }

    public LiteTopicEventTransport journal(Publisher publisher, ManagedAgentSettings properties) {
        var config = properties.getEventTransport();
        return new LiteTopicEventTransport(publisher.retryBuffer(),
                config.getWakeBootstrapLiteTopic(), config.getWakeBootstrapShards());
    }

    public LiteTopicPublicEventTransport publicEvents(Publisher publisher, ManagedAgentSettings properties,
            ObjectMapper json, BiFunction<String, String, Optional<String>> workspaceOf) {
        return new LiteTopicPublicEventTransport(publisher.retryBuffer(), json, workspaceOf);
    }

    public Publisher producer(ManagedAgentSettings properties) throws ClientException {
        EndpointConfig cfg = EndpointConfig.from(properties.getEventTransport());
        synchronized (lock) {
            this.endpointConfig = cfg;
        }
        ClientConfiguration clientConfig = clientConfiguration(cfg);
        try {
            verifyLiteTopicCapability(provider, clientConfig, cfg);
            Producer producer = buildAndVerifyProducer(provider, clientConfig, cfg);
            synchronized (lock) {
                Publisher handle = new Publisher(this, producer, cfg.topic(), cfg.producerRetryBufferCapacity());
                this.publisherHandle = handle;
                this.state = State.CONNECTED;
                this.lastError = null;
                return handle;
            }
        } catch (BrokerUnreachableException unreachable) {
            Publisher handle = new Publisher(this, null, cfg.topic(), cfg.producerRetryBufferCapacity());
            enterDegradedUnreachableOnStartup(cfg, unreachable, handle, null, null);
            return handle;
        }
    }

    public EventSubscriptions owner(
            ManagedAgentSettings properties,
            EventMessageListener listener,
            Consumer<EventSubscriptions> bind,
            ManagedTracer tracer)
            throws ClientException {
        EndpointConfig cfg = EndpointConfig.from(properties.getEventTransport());
        ConsumerLane lane = new ConsumerLane(listener, tracer);
        boolean degraded;
        synchronized (lock) {
            if (this.endpointConfig == null) {
                this.endpointConfig = cfg;
            }
            this.ownerLane = lane;
            degraded = this.state == State.DEGRADED_UNREACHABLE;
        }
        if (degraded) {
            ManagedSubscriptions handle = new ManagedSubscriptions(this, null);
            synchronized (lock) {
                this.ownerHandle = handle;
            }
            bind.accept(handle);
            return handle;
        }
        try {
            LitePushConsumer consumer = buildOwnerConsumer(provider, clientConfiguration(cfg), cfg, lane);
            ManagedSubscriptions handle = new ManagedSubscriptions(this, consumer);
            synchronized (lock) {
                this.ownerHandle = handle;
            }
            bind.accept(handle);
            return handle;
        } catch (BrokerUnreachableException unreachable) {
            ManagedSubscriptions handle = new ManagedSubscriptions(this, null);
            enterDegradedUnreachableOnStartup(cfg, unreachable, null, handle, null);
            bind.accept(handle);
            return handle;
        }
    }

    public EventSubscriptions wake(ManagedAgentSettings properties, EventMessageListener listener,
            ManagedTracer tracer)
            throws ClientException {
        EndpointConfig cfg = EndpointConfig.from(properties.getEventTransport());
        ConsumerLane lane = new ConsumerLane(listener, tracer);
        boolean degraded;
        synchronized (lock) {
            if (this.endpointConfig == null) {
                this.endpointConfig = cfg;
            }
            this.wakeLane = lane;
            degraded = this.state == State.DEGRADED_UNREACHABLE;
        }
        if (degraded) {
            ManagedSubscriptions handle = new ManagedSubscriptions(this, null);
            synchronized (lock) {
                this.wakeHandle = handle;
            }
            return handle;
        }
        try {
            LitePushConsumer consumer = buildAndSubscribeWakeConsumer(provider, clientConfiguration(cfg), cfg, lane);
            ManagedSubscriptions handle = new ManagedSubscriptions(this, consumer);
            synchronized (lock) {
                this.wakeHandle = handle;
            }
            return handle;
        } catch (BrokerUnreachableException unreachable) {
            ManagedSubscriptions handle = new ManagedSubscriptions(this, null);
            enterDegradedUnreachableOnStartup(cfg, unreachable, null, null, handle);
            return handle;
        }
    }

    /**
     * Re-runs the capability probes and rebuilds the RocketMQ producer and
     * consumer lanes when the transport started degraded. Returns {@code true}
     * only on the tick that transitions back to {@link State#CONNECTED}.
     */
    public boolean reconnectIfNeeded() {
        if (state == State.CONNECTED || state == State.CLOSED) {
            return false;
        }
        EndpointConfig cfg;
        ConsumerLane ownerSpec;
        ConsumerLane wakeSpec;
        Publisher pub;
        ManagedSubscriptions own;
        ManagedSubscriptions wak;
        synchronized (lock) {
            if (closed || reconnecting || state == State.CONNECTED || endpointConfig == null) {
                return false;
            }
            if (nanoClock.getAsLong() - nextAttemptNanos < 0L) {
                return false;
            }
            reconnecting = true;
            cfg = endpointConfig;
            ownerSpec = ownerLane;
            wakeSpec = wakeLane;
            pub = publisherHandle;
            own = ownerHandle;
            wak = wakeHandle;
        }

        Producer builtProducer = null;
        LitePushConsumer builtOwner = null;
        LitePushConsumer builtWake = null;
        try {
            ClientConfiguration clientConfig = clientConfiguration(cfg);
            verifyLiteTopicCapability(provider, clientConfig, cfg);
            builtProducer = buildAndVerifyProducer(provider, clientConfig, cfg);
            if (ownerSpec != null) {
                builtOwner = buildOwnerConsumer(provider, clientConfig, cfg, ownerSpec);
            }
            if (wakeSpec != null) {
                builtWake = buildAndSubscribeWakeConsumer(provider, clientConfig, cfg, wakeSpec);
            }
            long attempts = 0L;
            boolean aborted;
            Producer unattachedProducer = null;
            LitePushConsumer unattachedOwner = null;
            LitePushConsumer unattachedWake = null;
            synchronized (lock) {
                aborted = closed;
                if (!aborted) {
                    if (pub != null) {
                        pub.attach(builtProducer);
                    } else {
                        unattachedProducer = builtProducer;
                    }
                    if (own != null) {
                        own.attach(builtOwner);
                    } else {
                        unattachedOwner = builtOwner;
                    }
                    if (wak != null) {
                        wak.attach(builtWake);
                    } else {
                        unattachedWake = builtWake;
                    }
                    reconnectAttempts++;
                    attempts = reconnectAttempts;
                    state = State.CONNECTED;
                    lastError = null;
                    backoffNanos = initialBackoffNanos;
                    nextAttemptNanos = 0L;
                }
            }
            if (aborted) {
                closeQuietly(builtWake, null);
                closeQuietly(builtOwner, null);
                closeQuietly(builtProducer, null);
                return false;
            }
            closeQuietly(unattachedWake, null);
            closeQuietly(unattachedOwner, null);
            closeQuietly(unattachedProducer, null);
            if (pub != null) {
                pub.onConnected();
            }
            LOG.info("event-transport connected to broker at {} on topic {} after {} reconnect attempt(s)",
                    cfg.endpoints(), cfg.topic(), attempts);
            return true;
        } catch (BrokerUnreachableException unreachable) {
            closeQuietly(builtWake, unreachable);
            closeQuietly(builtOwner, unreachable);
            closeQuietly(builtProducer, unreachable);
            recordReconnectFailure(cfg, State.DEGRADED_UNREACHABLE, unreachable);
            return false;
        } catch (ClientException | RuntimeException misconfigured) {
            closeQuietly(builtWake, misconfigured);
            closeQuietly(builtOwner, misconfigured);
            closeQuietly(builtProducer, misconfigured);
            recordReconnectFailure(cfg, State.DEGRADED_MISCONFIGURED, misconfigured);
            return false;
        } finally {
            synchronized (lock) {
                reconnecting = false;
            }
        }
    }

    private void enterDegradedUnreachableOnStartup(
            EndpointConfig cfg,
            BrokerUnreachableException unreachable,
            Publisher newPublisher,
            ManagedSubscriptions newOwner,
            ManagedSubscriptions newWake) {
        Producer existingProducer;
        LitePushConsumer existingOwner;
        LitePushConsumer existingWake;
        String summary = summarizeError(unreachable);
        synchronized (lock) {
            existingProducer = publisherHandle == null ? null : publisherHandle.detach();
            existingOwner = ownerHandle == null ? null : ownerHandle.detach();
            existingWake = wakeHandle == null ? null : wakeHandle.detach();
            if (newPublisher != null) {
                this.publisherHandle = newPublisher;
            }
            if (newOwner != null) {
                this.ownerHandle = newOwner;
            }
            if (newWake != null) {
                this.wakeHandle = newWake;
            }
            this.state = State.DEGRADED_UNREACHABLE;
            this.lastError = summary;
            this.nextAttemptNanos = nanoClock.getAsLong() + initialBackoffNanos;
            this.backoffNanos = nextBackoff(initialBackoffNanos);
        }
        closeQuietly(existingWake, unreachable);
        closeQuietly(existingOwner, unreachable);
        closeQuietly(existingProducer, unreachable);
        LOG.warn("event-transport broker unreachable at {} on topic {}; starting degraded and retrying in background"
                + " (cause: {})", cfg.endpoints(), cfg.topic(), summary, unreachable);
    }

    private void recordReconnectFailure(EndpointConfig cfg, State nextState, Throwable failure) {
        String summary = summarizeError(failure);
        long attempt;
        long delayNanos;
        State previous;
        synchronized (lock) {
            if (closed) {
                return;
            }
            previous = state;
            reconnectAttempts++;
            attempt = reconnectAttempts;
            state = nextState;
            lastError = summary;
            delayNanos = backoffNanos <= 0L ? initialBackoffNanos : backoffNanos;
            nextAttemptNanos = nanoClock.getAsLong() + delayNanos;
            backoffNanos = nextBackoff(delayNanos);
        }
        long nextDelayMs = TimeUnit.NANOSECONDS.toMillis(delayNanos);
        if (nextState == State.DEGRADED_MISCONFIGURED) {
            if (previous != nextState) {
                LOG.error("event-transport reconnect attempt {} rejected by broker at {} on topic {}"
                        + " (retrying in {} ms); traffic remains disabled: {}",
                        attempt, cfg.endpoints(), cfg.topic(), nextDelayMs, summary, failure);
            } else if (attempt == 1L || attempt % 5L == 0L) {
                LOG.warn("event-transport reconnect attempt {} still rejected by broker at {} on topic {}"
                        + " (retrying in {} ms); traffic remains disabled: {}",
                        attempt, cfg.endpoints(), cfg.topic(), nextDelayMs, summary);
            } else {
                LOG.debug("event-transport reconnect attempt {} still rejected by broker at {} on topic {}"
                        + " (retrying in {} ms); traffic remains disabled: {}",
                        attempt, cfg.endpoints(), cfg.topic(), nextDelayMs, summary);
            }
        } else if (previous != nextState || attempt == 1L || attempt % 5L == 0L) {
            LOG.warn("event-transport broker still unreachable at {} on topic {} (attempt {}, retrying in {} ms): {}",
                    cfg.endpoints(), cfg.topic(), attempt, nextDelayMs, summary);
        } else {
            LOG.debug("event-transport broker still unreachable at {} on topic {} (attempt {}, retrying in {} ms): {}",
                    cfg.endpoints(), cfg.topic(), attempt, nextDelayMs, summary);
        }
    }

    private long nextBackoff(long currentNanos) {
        if (currentNanos <= 0L) {
            return initialBackoffNanos;
        }
        return currentNanos >= maxBackoffNanos / 2L ? maxBackoffNanos : currentNanos * 2L;
    }

    private void closePublisher(Publisher handle) throws IOException {
        Producer detached;
        synchronized (lock) {
            closed = true;
            state = State.CLOSED;
            detached = handle.detach();
        }
        handle.closeBuffer();
        if (detached != null) {
            detached.close();
        }
    }

    private void closeSubscription(ManagedSubscriptions handle) throws IOException {
        LitePushConsumer detached;
        synchronized (lock) {
            closed = true;
            state = State.CLOSED;
            detached = handle.detach();
        }
        if (detached != null) {
            detached.close();
        }
    }

    private static ClientConfiguration clientConfiguration(EndpointConfig config) {
        if (StringUtils.isBlank(config.endpoints())) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.endpoints must be set when event-transport is enabled");
        }
        if (StringUtils.isBlank(config.topic())) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.topic must be set when event-transport is enabled");
        }
        boolean hasAccessKey = StringUtils.isNotBlank(config.accessKey());
        boolean hasSecretKey = StringUtils.isNotBlank(config.secretKey());
        if (hasAccessKey != hasSecretKey) {
            throw new IllegalStateException(
                    "qwen.managed-agent.event-transport.access-key and secret-key must both be set or both be blank");
        }
        WakeBootstrapLanes.validate(config.wakeBootstrapLiteTopic(), config.wakeBootstrapShards());
        ProducerRetryBuffer.validateCapacity(config.producerRetryBufferCapacity());
        ClientConfigurationBuilder builder = ClientConfiguration.newBuilder()
                .setEndpoints(config.endpoints())
                .enableSsl(config.sslEnabled());
        if (StringUtils.isNotBlank(config.namespace())) {
            builder.setNamespace(config.namespace());
        }
        if (hasAccessKey) {
            builder.setCredentialProvider(
                    new StaticSessionCredentialsProvider(config.accessKey(), config.secretKey()));
        }
        return builder.build();
    }

    private static void closeQuietly(Closeable closeable, Throwable failure) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (Exception suppressed) {
            if (failure != null) {
                failure.addSuppressed(suppressed);
            }
        }
    }

    private static Producer buildAndVerifyProducer(ClientServiceProvider provider,
            ClientConfiguration clientConfig, EndpointConfig cfg) throws ClientException {
        Producer producer;
        try {
            producer = provider.newProducerBuilder()
                    .setClientConfiguration(clientConfig)
                    .setTopics(cfg.topic())
                    .build();
        } catch (ClientException | RuntimeException failure) {
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "producer startup", failure);
            }
            throw failure;
        }
        try {
            verifyTopicAcceptsLiteMessages(provider, producer, cfg);
        } catch (RuntimeException failure) {
            closeQuietly(producer, failure);
            throw failure;
        }
        return producer;
    }

    private static LitePushConsumer buildOwnerConsumer(ClientServiceProvider provider,
            ClientConfiguration clientConfig, EndpointConfig cfg, ConsumerLane lane) throws ClientException {
        try {
            return provider.newLitePushConsumerBuilder()
                    .setClientConfiguration(clientConfig)
                    .setConsumerGroup(cfg.ownerGroup())
                    .bindTopic(cfg.topic())
                    .setMessageListener(message -> RocketMqMessages.consume(lane.listener(), message, lane.tracer(),
                            cfg.ownerGroup()))
                    .build();
        } catch (ClientException | RuntimeException failure) {
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "owner consumer startup", failure);
            }
            throw failure;
        }
    }

    private static LitePushConsumer buildAndSubscribeWakeConsumer(ClientServiceProvider provider,
            ClientConfiguration clientConfig, EndpointConfig cfg, ConsumerLane lane) throws ClientException {
        LitePushConsumer consumer;
        try {
            consumer = provider.newLitePushConsumerBuilder()
                    .setClientConfiguration(clientConfig)
                    .setConsumerGroup(cfg.wakeBootstrapGroup())
                    .bindTopic(cfg.topic())
                    .setMessageListener(message -> RocketMqMessages.consume(lane.listener(), message, lane.tracer(),
                            cfg.wakeBootstrapGroup()))
                    .build();
        } catch (ClientException | RuntimeException failure) {
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "wake bootstrap consumer startup", failure);
            }
            throw failure;
        }
        List<String> shards = WakeBootstrapLanes.liteTopics(
                cfg.wakeBootstrapLiteTopic(), cfg.wakeBootstrapShards());
        String subscribing = shards.getFirst();
        try {
            for (String liteTopic : shards) {
                subscribing = liteTopic;
                consumer.subscribeLite(liteTopic);
            }
        } catch (ClientException | RuntimeException failure) {
            closeQuietly(consumer, failure);
            if (hasCause(failure, InternalErrorException.class, ProxyTimeoutException.class)) {
                throw new IllegalStateException("the event-transport broker"
                        + " could not subscribe wake bootstrap group " + cfg.wakeBootstrapGroup()
                        + " to " + subscribing + " on topic " + cfg.topic()
                        + ": check the broker's disk space, message store and HA"
                        + " state, and the proxy-to-broker path, not the group's LITE binding",
                        failure);
            }
            if (hasCause(failure, TooManyRequestsException.class,
                    LiteTopicQuotaExceededException.class,
                    LiteSubscriptionQuotaExceededException.class,
                    UnauthorizedException.class,
                    ForbiddenException.class)) {
                throw new IllegalStateException("the event-transport wake"
                        + " bootstrap group " + cfg.wakeBootstrapGroup()
                        + " was refused on " + subscribing
                        + " on topic " + cfg.topic()
                        + ": check the broker's ACL credentials, quota and flow"
                        + " control, not the group's LITE binding", failure);
            }
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "wake bootstrap subscription", failure);
            }
            throw new IllegalStateException("the event-transport wake"
                    + " bootstrap group " + cfg.wakeBootstrapGroup()
                    + " could not subscribe "
                    + subscribing + " on topic "
                    + cfg.topic() + ": pre-create it as a LITE group"
                    + " bound to the topic (mqadmin updateSubGroup -c"
                    + " <cluster> -g " + cfg.wakeBootstrapGroup()
                    + " -o true --attributes +lite.bind.topic="
                    + cfg.topic() + ")", failure);
        }
        return consumer;
    }

    private static void verifyLiteTopicCapability(ClientServiceProvider provider,
            ClientConfiguration clientConfig, EndpointConfig cfg) {
        String topic = cfg.topic();
        String group = cfg.capabilityProbeGroup();
        try (LitePushConsumer probe = provider.newLitePushConsumerBuilder()
                .setClientConfiguration(clientConfig)
                .setConsumerGroup(group)
                .bindTopic(topic)
                .setMessageListener(messageView -> ConsumeResult.SUCCESS)
                .build()) {
            probe.subscribeLite(CAPABILITY_PROBE_LITE);
            probe.unsubscribeLite(CAPABILITY_PROBE_LITE);
        } catch (Exception failure) {
            if (hasCause(failure, InternalErrorException.class, ProxyTimeoutException.class)) {
                throw new IllegalStateException("the event-transport broker"
                        + " could not run the LiteTopic capability probe on topic " + topic
                        + ": check the broker's disk space, message store and HA"
                        + " state, and the proxy-to-broker path, not LiteTopic support",
                        failure);
            }
            if (hasCause(failure, TooManyRequestsException.class,
                    LiteTopicQuotaExceededException.class,
                    LiteSubscriptionQuotaExceededException.class,
                    UnauthorizedException.class,
                    ForbiddenException.class)) {
                throw new IllegalStateException("the event-transport broker"
                        + " answered and refused the LiteTopic capability probe on"
                        + " topic " + topic + ": check the broker's ACL credentials,"
                        + " quota and flow control, not LiteTopic support",
                        failure);
            }
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "LiteTopic capability probe", failure);
            }
            throw new IllegalStateException("the event-transport LiteTopic"
                    + " capability probe failed on topic " + topic + ": the"
                    + " broker must serve LiteTopics (RocketMQ 5.5.0+ with"
                    + " enableLmq) and the probe group " + group
                    + " must be pre-created as a LITE group bound to the topic"
                    + " (mqadmin updateSubGroup -c <cluster> -g " + group
                    + " -o true --attributes +lite.bind.topic=" + topic
                    + "); check qwen.managed-agent.event-transport.endpoints",
                    failure);
        }
    }

    @SafeVarargs
    private static boolean hasCause(Throwable failure, Class<? extends Throwable>... types) {
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        for (Throwable current = failure; current != null && visited.add(current); current = current.getCause()) {
            for (Class<? extends Throwable> type : types) {
                if (type.isInstance(current)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static void verifyTopicAcceptsLiteMessages(
            ClientServiceProvider provider, Producer producer, EndpointConfig cfg) {
        String topic = cfg.topic();
        try {
            producer.send(provider.newMessageBuilder()
                    .setTopic(topic)
                    .setLiteTopic(CAPABILITY_PROBE_LITE)
                    .setKeys(CAPABILITY_PROBE_LITE)
                    .setBody("{}".getBytes(StandardCharsets.UTF_8))
                    .build());
        } catch (InternalErrorException | ProxyTimeoutException unavailable) {
            // The write failed below the topic's message type — a full disk,
            // a stopped or timed-out store, an HA failover, or a proxy that
            // never got an answer. 50400 proves only that the proxy answered,
            // so this must not claim the broker is reachable. These types are
            // siblings under ClientException, not parent and child, so naming
            // one leaves the others on the topic remedy. A type conflict
            // arrives as a BadRequestException instead; naming mqadmin here
            // would send an operator to reconfigure a correct topic.
            throw new IllegalStateException("the event-transport broker"
                    + " could not write the probe message to topic " + topic
                    + ": check the broker's disk space, message store and HA"
                    + " state, and the proxy-to-broker path, not the topic's"
                    + " message type", unavailable);
        } catch (TooManyRequestsException | LiteTopicQuotaExceededException
                | LiteSubscriptionQuotaExceededException
                | UnauthorizedException | ForbiddenException refused) {
            // Flow control, lite-topic quota and ACL refusals are the broker
            // saying no for its own reasons, so mqadmin updateTopic would be
            // a no-op. 42901 is the sharpest case: the probe's lite topic
            // already exists, and an exhausted quota is not a missing one.
            throw new IllegalStateException("the event-transport broker"
                    + " answered and refused the probe message to topic "
                    + topic + ": check the broker's quota, flow control and"
                    + " ACL state, not the topic's message type", refused);
        } catch (ClientException | RuntimeException failure) {
            if (isUnreachable(failure)) {
                throw brokerUnreachable(cfg, "LiteTopic send probe", failure);
            }
            throw new IllegalStateException("the event-transport topic "
                    + topic + " refused a LiteTopic message: create it as a"
                    + " LITE topic (mqadmin updateTopic -c <cluster> -t "
                    + topic + " -a +message.type=LITE)", failure);
        }
    }

    /**
     * Classifies whether {@code failure} means nothing answered at the gRPC or
     * network transport layer. Fails closed ({@code false}) for every RocketMQ
     * protocol refusal, TLS mismatch, or ambiguous failure so misconfigured
     * brokers still fail startup fast (#13200, #14249).
     */
    static boolean isUnreachable(Throwable failure) {
        boolean sawUnreachable = false;
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        for (Throwable current = failure; current != null && visited.add(current); current = current.getCause()) {
            if (current instanceof ClientException && current.getClass() != ClientException.class) {
                return false;
            }
            if (current instanceof SSLException) {
                return false;
            }
            if (current instanceof StatusRuntimeException grpc) {
                Status.Code code = grpc.getStatus().getCode();
                if (code == Status.Code.DEADLINE_EXCEEDED || code == Status.Code.UNAVAILABLE) {
                    sawUnreachable = true;
                } else {
                    return false;
                }
            } else if (current instanceof StatusException grpc) {
                Status.Code code = grpc.getStatus().getCode();
                if (code == Status.Code.DEADLINE_EXCEEDED || code == Status.Code.UNAVAILABLE) {
                    sawUnreachable = true;
                } else {
                    return false;
                }
            } else if (current instanceof ConnectException
                    || current instanceof UnknownHostException
                    || current instanceof NoRouteToHostException
                    || current instanceof SocketTimeoutException
                    || current instanceof TimeoutException) {
                sawUnreachable = true;
            }
        }
        return sawUnreachable;
    }

    private static BrokerUnreachableException brokerUnreachable(EndpointConfig cfg, String stage, Throwable failure) {
        return new BrokerUnreachableException(
                "event-transport broker unreachable at " + cfg.endpoints() + " during " + stage + ": "
                        + summarizeCause(failure),
                failure);
    }

    private static String summarizeError(Throwable failure) {
        String message = failure.getMessage();
        if (StringUtils.isBlank(message)) {
            return summarizeCause(failure);
        }
        return StringUtils.truncate(message, MAX_ERROR_LENGTH);
    }

    private static String summarizeCause(Throwable failure) {
        Throwable root = failure;
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        for (Throwable current = failure; current != null && visited.add(current); current = current.getCause()) {
            root = current;
            if (current instanceof StatusRuntimeException || current instanceof StatusException) {
                break;
            }
        }
        String type = root.getClass().getSimpleName();
        String message = root.getMessage();
        String raw = StringUtils.isBlank(message) ? type : type + ": " + message;
        return StringUtils.truncate(raw, MAX_ERROR_LENGTH);
    }
}
