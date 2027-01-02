package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandBacklog;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.session.WakeRecovery;
import com.sun.net.httpserver.HttpServer;
import io.micrometer.core.instrument.Meter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Tag;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.binder.MeterBinder;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import io.micrometer.registry.otlp.OtlpConfig;
import io.micrometer.registry.otlp.OtlpMeterRegistry;
import io.micrometer.registry.otlp.OtlpMetricsSender;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.boot.actuate.autoconfigure.metrics.CompositeMeterRegistryAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.metrics.JvmMetricsAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.metrics.MetricsAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.metrics.export.otlp.OtlpMetricsExportAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.metrics.export.simple.SimpleMetricsExportAutoConfiguration;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

import java.net.InetSocketAddress;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anySet;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedTelemetryMetricsIntegrationTest {
    private static final Set<String> FORBIDDEN_HIGH_CARDINALITY_TAGS = Set.of(
            "session.id",
            "managed_agent.turn_id",
            "managed_agent.tenant_id",
            "managed_agent.operation_id",
            "managed_agent.binding_id");

    @Test
    void metricsPropertiesValidateEndpointsAndGrpcCompatibility() {
        ManagedAgentProperties.Telemetry telemetry = new ManagedAgentProperties.Telemetry();
        assertThat(telemetry.isMetricsExportEnabled()).isFalse();
        assertThat(telemetry.getOtlpMetricsEndpoint()).isEmpty();
        telemetry.validate();

        telemetry.setMetricsExportEnabled(true);
        telemetry.setOtlpProtocol("http/protobuf");
        telemetry.validate();

        telemetry.setOtlpProtocol("grpc");
        assertThatThrownBy(telemetry::validate)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("otlp-metrics-endpoint");

        telemetry.setOtlpMetricsEndpoint("https://collector.example.com/adapt_tok/api/otlp/metrics");
        telemetry.validate();

        telemetry.setOtlpMetricsEndpoint("not a uri");
        assertThatThrownBy(telemetry::validate)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("URI");

        telemetry.setOtlpMetricsEndpoint("ftp://collector.example.com/v1/metrics");
        assertThatThrownBy(telemetry::validate)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("http or https");

        telemetry.setOtlpMetricsEndpoint("");
        telemetry.setOtlpEndpoint("");
        telemetry.setOtlpProtocol("grpc");
        telemetry.validate();
    }

    @Test
    void resolvesVerbatimMetricsEndpointAndStandardOtlpPaths() {
        ManagedAgentProperties.Telemetry telemetry = new ManagedAgentProperties.Telemetry();
        telemetry.setOtlpEndpoint("http://127.0.0.1:4318");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                .isEqualTo("http://127.0.0.1:4318/v1/metrics");

        telemetry.setOtlpEndpoint("http://127.0.0.1:4318/base/");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                .isEqualTo("http://127.0.0.1:4318/base/v1/metrics");

        for (String signalPath : List.of("/v1/metrics", "/v1/metrics/", "/adapt_tok/api/otlp/metrics",
                "/adapt_tok/api/otlp/metrics/")) {
            telemetry.setOtlpEndpoint("http://127.0.0.1:4318" + signalPath);
            assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                    .isEqualTo("http://127.0.0.1:4318" + signalPath);
        }

        telemetry.setOtlpEndpoint("http://collector:4318?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                .isEqualTo("http://collector:4318/v1/metrics?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318/?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                .isEqualTo("http://collector:4318/v1/metrics?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318#frag");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry))
                .isEqualTo("http://collector:4318/v1/metrics#frag");

        telemetry.setOtlpEndpoint("");
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry)).isEmpty();

        String verbatim = "https://cms-cn-hangzhou.aliyuncs.com/adapt_token_123/api/otlp/metrics";
        telemetry.setOtlpMetricsEndpoint(verbatim);
        assertThat(ManagedTelemetryConfiguration.resolveMetricsEndpoint(telemetry)).isEqualTo(verbatim);
    }

    @Test
    void disabledMetricsExportRegistersNoOtlpBeansAndFallsBackWhenNoRegistryExists() {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).doesNotHaveBean(OtlpConfig.class);
                    assertThat(context).doesNotHaveBean(OtlpMeterRegistry.class);
                    assertThat(context.getBean(ManagedMetrics.class)).isSameAs(ManagedMetrics.NOOP);
                });

        new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(
                        MetricsAutoConfiguration.class,
                        CompositeMeterRegistryAutoConfiguration.class,
                        SimpleMetricsExportAutoConfiguration.class,
                        OtlpMetricsExportAutoConfiguration.class))
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withPropertyValues("management.otlp.metrics.export.enabled=false")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).doesNotHaveBean(OtlpConfig.class);
                    assertThat(context).doesNotHaveBean(OtlpMeterRegistry.class);
                    assertThat(context.getBean(ManagedMetrics.class))
                            .isInstanceOf(MicrometerManagedMetrics.class);
                    context.getBean(ManagedMetrics.class).recordDispatchRetry("claim_wait");
                    assertThat(context.getBean(MeterRegistry.class)
                            .get(MicrometerManagedMetrics.TURN_DISPATCH_RETRIES)
                            .tag("reason", "claim_wait")
                            .counter()
                            .count()).isEqualTo(1.0);
                });
    }

    @Test
    void enabledMetricsExportWithBlankEndpointDisablesPublishingWithoutSending() {
        AtomicInteger sends = new AtomicInteger();
        OtlpMetricsSender sender = request -> sends.incrementAndGet();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean(OtlpMetricsSender.class, () -> sender)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.metrics-export-enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    OtlpConfig config = context.getBean(OtlpConfig.class);
                    assertThat(config.enabled()).isFalse();
                    assertThat(context).hasSingleBean(OtlpMeterRegistry.class);
                    assertThat(sends.get()).isZero();
                });
    }

    @Test
    void enabledMetricsExportBacksOffForHostSuppliedMetricsAndConfigBuildsHeadersAndResourceAttributes() {
        ManagedMetrics supplied = mock(ManagedMetrics.class);
        new ApplicationContextRunner()
                .withBean(ManagedMetrics.class, () -> supplied)
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.metrics-export-enabled=true",
                        "qwen.managed-agent.telemetry.service-name=managed-metrics-svc",
                        "qwen.managed-agent.telemetry.otlp-metrics-endpoint=https://collector.example.com/custom/metrics",
                        "OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20base,X-Shared=from-base",
                        "OTEL_EXPORTER_OTLP_METRICS_HEADERS=X-Shared=from-metrics,X-Signal=metrics-only",
                        "qwen.managed-agent.telemetry.otlp-headers.Authorization=Bearer override",
                        "OTEL_RESOURCE_ATTRIBUTES=deployment.environment=staging,session.id=drop-me,service.version=spoofed",
                        "qwen.managed-agent.telemetry.resource-attributes.deployment.environment=prod")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context.getBean(ManagedMetrics.class)).isSameAs(supplied);
                    OtlpConfig config = context.getBean(OtlpConfig.class);
                    assertThat(config.enabled()).isTrue();
                    assertThat(config.url()).isEqualTo("https://collector.example.com/custom/metrics");
                    assertThat(config.headers())
                            .containsEntry("Authorization", "Bearer override")
                            .containsEntry("X-Shared", "from-metrics")
                            .containsEntry("X-Signal", "metrics-only");
                    assertThat(config.resourceAttributes())
                            .containsEntry("service.name", "managed-metrics-svc")
                            .containsEntry("deployment.environment", "prod")
                            .doesNotContainKey("session.id");
                    assertThat(config.resourceAttributes().get("service.version")).isNotEqualTo("spoofed");
                });
    }

    @Test
    @Timeout(15)
    void enabledMetricsExportPushesGaugesJvmAndOperationalMetersOverOtlpHttpProtobuf() throws Exception {
        AtomicReference<CapturedPost> matched = new AtomicReference<>();
        CountDownLatch delivered = new CountDownLatch(1);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            byte[] body = exchange.getRequestBody().readAllBytes();
            Map<String, List<String>> headers = Map.copyOf(exchange.getRequestHeaders());
            String path = exchange.getRequestURI().toString();
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
            if (body.length > 0 && matched.get() == null) {
                try {
                    String decoded = decodeOtlpMetricsProtobuf(body);
                    if (decoded.contains("managed.turn.recovery")) {
                        if (matched.compareAndSet(null, new CapturedPost(path, headers, decoded))) {
                            delivered.countDown();
                        }
                    }
                } catch (Exception ignored) {
                    // Wait for a valid OTLP payload carrying the recorded operational meters.
                }
            }
        });
        server.start();
        try {
            int port = server.getAddress().getPort();
            String verbatimUrl = "http://127.0.0.1:" + port + "/adapt_tok/api/otlp/metrics";
            HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
            when(placements.demandBacklog()).thenReturn(new DemandBacklog(7, 4200));

            new ApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(
                            MetricsAutoConfiguration.class,
                            CompositeMeterRegistryAutoConfiguration.class,
                            SimpleMetricsExportAutoConfiguration.class,
                            OtlpMetricsExportAutoConfiguration.class,
                            JvmMetricsAutoConfiguration.class))
                    .withUserConfiguration(
                            PropertiesConfiguration.class,
                            FastStepOtlpConfig.class,
                            ManagedTelemetryConfiguration.class)
                    .withBean(MeterBinder.class, () -> new HarnessClaimDemandGauges(placements))
                    .withPropertyValues(
                            "management.otlp.metrics.export.enabled=false",
                            "qwen.managed-agent.telemetry.metrics-export-enabled=true",
                            "qwen.managed-agent.telemetry.service-name=managed-agent-metrics-test",
                            "qwen.managed-agent.telemetry.otlp-metrics-endpoint=" + verbatimUrl,
                            "OTEL_EXPORTER_OTLP_HEADERS=X-Base=base-val",
                            "OTEL_EXPORTER_OTLP_METRICS_HEADERS=X-Metrics-Header=metrics-val",
                            "qwen.managed-agent.telemetry.otlp-headers.Authorization=Bearer test-token",
                            "OTEL_RESOURCE_ATTRIBUTES=deployment.environment=staging,session.id=drop-me",
                            "qwen.managed-agent.telemetry.resource-attributes.deployment.environment=prod")
                    .run(context -> {
                        assertThat(context).hasNotFailed();
                        assertThat(context).hasSingleBean(OtlpMeterRegistry.class);
                        ManagedMetrics metrics = context.getBean(ManagedMetrics.class);
                        assertThat(metrics).isInstanceOf(MicrometerManagedMetrics.class);

                        metrics.recordTurnClaimWait("claimed", TimeUnit.MILLISECONDS.toNanos(125));
                        metrics.recordHarnessExchangeQueueWait(
                                "/session/:id/prompt", "delivered", TimeUnit.MILLISECONDS.toNanos(30));
                        metrics.recordHarnessExchangeExecution(
                                "/session/:id/prompt", "ok", TimeUnit.MILLISECONDS.toNanos(220));
                        metrics.recordDispatchRetry("claim_wait");
                        metrics.recordRuntimeProvision(
                                "local-process", "ok", TimeUnit.MILLISECONDS.toNanos(410));
                        metrics.recordRecovery("wake", "ok");

                        MeterRegistry registry = context.getBean(MeterRegistry.class);
                        for (Meter meter : registry.getMeters()) {
                            if (meter.getId().getName().startsWith("managed.")) {
                                for (Tag tag : meter.getId().getTags()) {
                                    assertThat(FORBIDDEN_HIGH_CARDINALITY_TAGS)
                                            .as("meter %s tag %s", meter.getId().getName(), tag.getKey())
                                            .doesNotContain(tag.getKey());
                                }
                            }
                        }

                        assertThat(delivered.await(10, TimeUnit.SECONDS)).isTrue();
                    });

            CapturedPost post = matched.get();
            assertThat(post).isNotNull();
            assertThat(post.path()).isEqualTo("/adapt_tok/api/otlp/metrics");
            assertThat(post.headers().get("Authorization")).containsExactly("Bearer test-token");
            assertThat(post.headers().get("X-base")).containsExactly("base-val");
            assertThat(post.headers().get("X-metrics-header")).containsExactly("metrics-val");
            assertThat(post.headers().get("Content-type"))
                    .anyMatch(value -> value.contains("application/x-protobuf"));

            assertThat(post.decodedPayload())
                    .contains("service.name")
                    .contains("managed-agent-metrics-test")
                    .contains("deployment.environment")
                    .contains("prod")
                    .doesNotContain("drop-me")
                    .contains("managed.harness.claim.demand")
                    .contains("managed.harness.claim.oldest_age")
                    .contains("jvm.memory.used")
                    .contains("managed.turn.claim.wait")
                    .contains("managed.harness.exchange.queue.wait")
                    .contains("managed.harness.exchange.execution")
                    .contains("managed.turn.dispatch.retries")
                    .contains("managed.runtime.provision.duration")
                    .contains("managed.turn.recovery")
                    .contains("explicit_bounds")
                    .contains("bucket_counts");
        } finally {
            server.stop(0);
        }
    }

    @Test
    void micrometerManagedMetricsNormalizesBlankTagsAndClampsNegativeDurations() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        MicrometerManagedMetrics metrics = new MicrometerManagedMetrics(registry);

        metrics.recordTurnClaimWait(" ", -50L);
        metrics.recordHarnessExchangeQueueWait(null, "", -1L);
        metrics.recordHarnessExchangeExecution("/session/:id/prompt", "ok", TimeUnit.MILLISECONDS.toNanos(42));
        metrics.recordDispatchRetry(null);
        metrics.recordRuntimeProvision("", null, -10L);
        metrics.recordRecovery(null, " ");

        Timer claimWait = registry.get(MicrometerManagedMetrics.TURN_CLAIM_WAIT)
                .tag("outcome", "unknown")
                .timer();
        assertThat(claimWait.count()).isEqualTo(1L);
        assertThat(claimWait.totalTime(TimeUnit.NANOSECONDS)).isZero();

        Timer queueWait = registry.get(MicrometerManagedMetrics.HARNESS_EXCHANGE_QUEUE_WAIT)
                .tag("route", "unknown")
                .tag("outcome", "unknown")
                .timer();
        assertThat(queueWait.count()).isEqualTo(1L);

        Timer exec = registry.get(MicrometerManagedMetrics.HARNESS_EXCHANGE_EXECUTION)
                .tag("route", "/session/:id/prompt")
                .tag("outcome", "ok")
                .timer();
        assertThat(exec.count()).isEqualTo(1L);
        assertThat(exec.totalTime(TimeUnit.MILLISECONDS)).isCloseTo(42.0, org.assertj.core.data.Offset.offset(0.1));

        assertThat(registry.get(MicrometerManagedMetrics.TURN_DISPATCH_RETRIES)
                .tag("reason", "unknown")
                .counter()
                .count()).isEqualTo(1.0);
        assertThat(registry.get(MicrometerManagedMetrics.RUNTIME_PROVISION_DURATION)
                .tag("provisioner_kind", "unknown")
                .tag("outcome", "unknown")
                .timer()
                .count()).isEqualTo(1L);
        assertThat(registry.get(MicrometerManagedMetrics.TURN_RECOVERY)
                .tag("kind", "unknown")
                .tag("outcome", "unknown")
                .counter()
                .count()).isEqualTo(1.0);
    }

    @Test
    void micrometerManagedMetricsRecordsWakeRecoveryLowCardinalityOutcomes() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        MicrometerManagedMetrics metrics = new MicrometerManagedMetrics(registry);

        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        Candidate okCandidate = new Candidate("tenant-1", "ws-1", "session-ok", 1L, 1L, 0L, null, null, true);
        Candidate deferredLoop = new Candidate("tenant-1", "ws-1", "session-loop", 1L, 1L, 0L, null, null, false);
        Candidate busyCandidate = new Candidate("tenant-1", "ws-1", "session-busy", 1L, 1L, 0L, null, null, true);
        when(store.suspectBoots()).thenReturn(List.of());
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(okCandidate, deferredLoop, busyCandidate), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        when(store.hasPendingInput(deferredLoop)).thenReturn(Optional.empty());
        when(store.deferredUntil(deferredLoop)).thenReturn(500_000L);
        when(store.deferUntil(deferredLoop, 500_000L)).thenReturn(true);
        doThrow(new ManagedAgentException(503, "harness_pool_unavailable", "Busy"))
                .when(harness).recoverForWake("tenant-1", "session-busy");

        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId("ws-1");
        WakeRecovery wake = new WakeRecovery(store, harness, mock(ChildResultRelayStore.class), properties);
        wake.configureMetrics(metrics);
        wake.scan();

        // Also cover scan-level scheduler outcomes that require an async pool to saturate/yield.
        metrics.recordRecovery("wake", "backpressure");
        metrics.recordRecovery("wake", "fair_yield");

        for (String outcome : List.of(
                "ok", "deferred", "backpressure", "fair_yield", "deferred_loop", "capacity_backoff")) {
            assertThat(registry.get(MicrometerManagedMetrics.TURN_RECOVERY)
                    .tag("kind", "wake")
                    .tag("outcome", outcome)
                    .counter()
                    .count()).isEqualTo(1.0);
        }
        for (Meter meter : registry.getMeters()) {
            assertThat(meter.getId().getName()).isEqualTo(MicrometerManagedMetrics.TURN_RECOVERY);
            assertThat(meter.getId().getTags())
                    .extracting(Tag::getKey)
                    .containsExactlyInAnyOrder("kind", "outcome")
                    .doesNotContainAnyElementsOf(FORBIDDEN_HIGH_CARDINALITY_TAGS);
        }
    }

    private static String decodeOtlpMetricsProtobuf(byte[] body) throws Exception {
        Class<?> requestType = Class.forName(
                "io.opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest");
        Object parsed = requestType.getMethod("parseFrom", byte[].class).invoke(null, (Object) body);
        return parsed.toString();
    }

    private record CapturedPost(String path, Map<String, List<String>> headers, String decodedPayload) {
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }

    @Configuration(proxyBeanMethods = false)
    static class FastStepOtlpConfig {
        @Bean
        OtlpConfig fastStepOtlpMetricsConfig(ManagedAgentProperties properties, Environment environment) {
            OtlpConfig delegate = ManagedTelemetryConfiguration.OtelMetrics
                    .buildOtlpMetricsConfig(properties, environment);
            return new OtlpConfig() {
                @Override
                public String get(String key) {
                    return delegate.get(key);
                }

                @Override
                public boolean enabled() {
                    return delegate.enabled();
                }

                @Override
                public String url() {
                    return delegate.url();
                }

                @Override
                public Map<String, String> headers() {
                    return delegate.headers();
                }

                @Override
                public Map<String, String> resourceAttributes() {
                    return delegate.resourceAttributes();
                }

                @Override
                public Duration step() {
                    return Duration.ofMillis(50);
                }

                @Override
                public Duration connectTimeout() {
                    return delegate.connectTimeout();
                }

                @Override
                public Duration readTimeout() {
                    return delegate.readTimeout();
                }
            };
        }
    }
}
