package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import io.micrometer.core.instrument.Clock;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.ipc.http.HttpUrlConnectionSender;
import io.micrometer.observation.ObservationPredicate;
import io.micrometer.registry.otlp.OtlpConfig;
import io.micrometer.registry.otlp.OtlpHttpMetricsSender;
import io.micrometer.registry.otlp.OtlpMeterRegistry;
import io.micrometer.registry.otlp.OtlpMetricsSender;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.common.AttributesBuilder;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.propagation.ContextPropagators;
import io.opentelemetry.exporter.otlp.http.trace.OtlpHttpSpanExporter;
import io.opentelemetry.exporter.otlp.trace.OtlpGrpcSpanExporter;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.resources.Resource;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.LinkData;
import io.opentelemetry.sdk.trace.export.BatchSpanProcessor;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import io.opentelemetry.sdk.trace.samplers.Sampler;
import io.opentelemetry.sdk.trace.samplers.SamplingResult;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.http.server.observation.ServerRequestObservationContext;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Built-in optional OpenTelemetry tracing and OTLP metrics auto-configuration.
 *
 * <p>Disabled by default ({@code qwen.managed-agent.telemetry.enabled=false},
 * {@code qwen.managed-agent.telemetry.metrics-export-enabled=false}). When disabled or when
 * optional OTel/Micrometer JARs are absent on an embedding host, falls back to
 * {@link ManagedTracer#NOOP} and {@link ManagedMetrics#NOOP} with zero exported signals.
 */
@Configuration(proxyBeanMethods = false)
public class ManagedTelemetryConfiguration {
    private static final String SERVICE_NAME_KEY = "service.name";
    private static final String SERVICE_VERSION_KEY = "service.version";
    private static final Set<String> RESERVED_RESOURCE_KEYS = Set.of(SERVICE_VERSION_KEY, "session.id");
    private static final Duration EXPORTER_TIMEOUT = Duration.ofSeconds(10);
    private static final int BATCH_MAX_QUEUE_SIZE = 2048;
    private static final int BATCH_MAX_EXPORT_SIZE = 512;

    @Bean
    @ConditionalOnMissingBean(ManagedTracer.class)
    public ManagedTracer noopManagedTracer() {
        return ManagedTracer.NOOP;
    }

    @Bean
    @ConditionalOnMissingBean(ManagedMetrics.class)
    public ManagedMetrics noopManagedMetrics() {
        return ManagedMetrics.NOOP;
    }

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = {
        "io.opentelemetry.api.OpenTelemetry",
        "io.opentelemetry.sdk.OpenTelemetrySdk",
        "io.opentelemetry.sdk.trace.SdkTracerProvider",
        "io.opentelemetry.exporter.otlp.http.trace.OtlpHttpSpanExporter"
    })
    @ConditionalOnProperty(prefix = "qwen.managed-agent.telemetry", name = "enabled", havingValue = "true")
    static class OtelTracing {
        @Bean
        @ConditionalOnMissingBean(Resource.class)
        Resource managedOtelResource(ManagedAgentProperties properties, Environment environment) {
            AttributesBuilder builder = Attributes.builder();
            resolveResourceAttributes(properties.getTelemetry(), environment).forEach(builder::put);
            return Resource.getDefault().merge(Resource.create(builder.build()));
        }

        @Bean
        @ConditionalOnMissingBean(Sampler.class)
        Sampler managedOtelSampler(ManagedAgentProperties properties) {
            ManagedAgentProperties.Telemetry telemetry = properties.getTelemetry();
            Sampler base = Sampler.parentBased(Sampler.traceIdRatioBased(telemetry.getSamplingRatio()));
            if (!telemetry.isInboundForceSampled()) {
                return base;
            }
            return new InboundForceSampledSampler(base);
        }

        @Bean(destroyMethod = "close")
        @ConditionalOnMissingBean(name = "managedOtlpSpanExporter")
        SpanExporter managedOtlpSpanExporter(ManagedAgentProperties properties, Environment environment) {
            ManagedAgentProperties.Telemetry telemetry = properties.getTelemetry();
            String protocol = telemetry.normalizedProtocol();
            String endpoint = resolveTracesEndpoint(telemetry, protocol);
            if (StringUtils.isBlank(endpoint)) {
                return SpanExporter.composite();
            }
            Map<String, String> headers = resolveOtlpHeaders(
                    telemetry, environment, "OTEL_EXPORTER_OTLP_TRACES_HEADERS");
            if ("grpc".equals(protocol)) {
                var builder = OtlpGrpcSpanExporter.builder()
                        .setEndpoint(endpoint)
                        .setCompression("gzip")
                        .setTimeout(EXPORTER_TIMEOUT);
                headers.forEach(builder::addHeader);
                return builder.build();
            }
            var builder = OtlpHttpSpanExporter.builder()
                    .setEndpoint(endpoint)
                    .setCompression("gzip")
                    .setTimeout(EXPORTER_TIMEOUT);
            headers.forEach(builder::addHeader);
            return builder.build();
        }

        @Bean(destroyMethod = "close")
        @ConditionalOnMissingBean(SdkTracerProvider.class)
        SdkTracerProvider managedSdkTracerProvider(
                Resource resource,
                Sampler sampler,
                ObjectProvider<SpanExporter> exporters) {
            List<SpanExporter> allExporters = exporters.orderedStream().toList();
            var builder = SdkTracerProvider.builder()
                    .setResource(resource)
                    .setSampler(sampler);
            if (!allExporters.isEmpty()) {
                SpanExporter combined = allExporters.size() == 1
                        ? allExporters.getFirst()
                        : SpanExporter.composite(allExporters);
                builder.addSpanProcessor(BatchSpanProcessor.builder(combined)
                        .setMaxQueueSize(BATCH_MAX_QUEUE_SIZE)
                        .setMaxExportBatchSize(BATCH_MAX_EXPORT_SIZE)
                        .setExporterTimeout(EXPORTER_TIMEOUT)
                        .build());
            }
            return builder.build();
        }

        @Bean(destroyMethod = "")
        @ConditionalOnMissingBean(OpenTelemetry.class)
        OpenTelemetry managedOpenTelemetry(SdkTracerProvider tracerProvider) {
            return OpenTelemetrySdk.builder()
                    .setTracerProvider(tracerProvider)
                    .setPropagators(ContextPropagators.create(W3CTraceContextPropagator.getInstance()))
                    .build();
        }

        @Bean
        @ConditionalOnMissingBean(ManagedTracer.class)
        ManagedTracer managedTracer(OpenTelemetry openTelemetry, ManagedAgentProperties properties) {
            return new OtelManagedTracer(openTelemetry, properties.getTelemetry().isInboundForceSampled());
        }
    }

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = {
        "io.micrometer.registry.otlp.OtlpMeterRegistry",
        "io.micrometer.registry.otlp.OtlpConfig"
    })
    @ConditionalOnProperty(prefix = "qwen.managed-agent.telemetry",
            name = "metrics-export-enabled", havingValue = "true")
    static class OtelMetrics {
        @Bean
        @ConditionalOnMissingBean(OtlpConfig.class)
        OtlpConfig managedOtlpMetricsConfig(ManagedAgentProperties properties, Environment environment) {
            return buildOtlpMetricsConfig(properties, environment);
        }

        @Bean(destroyMethod = "close")
        @ConditionalOnMissingBean(OtlpMeterRegistry.class)
        OtlpMeterRegistry managedOtlpMeterRegistry(
                OtlpConfig config,
                ObjectProvider<Clock> clockProvider,
                ObjectProvider<OtlpMetricsSender> senderProvider) {
            Clock clock = clockProvider.getIfAvailable(() -> Clock.SYSTEM);
            OtlpMetricsSender sender = senderProvider.getIfAvailable(() -> new OtlpHttpMetricsSender(
                    new HttpUrlConnectionSender(config.connectTimeout(), config.readTimeout())));
            return OtlpMeterRegistry.builder(config)
                    .clock(clock)
                    .metricsSender(sender)
                    .build();
        }

        static OtlpConfig buildOtlpMetricsConfig(
                ManagedAgentProperties properties, Environment environment) {
            ManagedAgentProperties.Telemetry telemetry = properties.getTelemetry();
            String endpoint = resolveMetricsEndpoint(telemetry);
            boolean exportActive = StringUtils.isNotBlank(endpoint);
            String resolvedUrl = exportActive ? endpoint : OtlpConfig.DEFAULT.url();
            Map<String, String> headers = Map.copyOf(resolveOtlpHeaders(
                    telemetry, environment, "OTEL_EXPORTER_OTLP_METRICS_HEADERS"));
            Map<String, String> resourceAttributes = Map.copyOf(
                    resolveResourceAttributes(telemetry, environment));
            return new OtlpConfig() {
                @Override
                public String get(String key) {
                    return null;
                }

                @Override
                public boolean enabled() {
                    return exportActive;
                }

                @Override
                public String url() {
                    return resolvedUrl;
                }

                @Override
                public Map<String, String> headers() {
                    return headers;
                }

                @Override
                public Map<String, String> resourceAttributes() {
                    return resourceAttributes;
                }

                @Override
                public Duration connectTimeout() {
                    return EXPORTER_TIMEOUT;
                }

                @Override
                public Duration readTimeout() {
                    return EXPORTER_TIMEOUT;
                }
            };
        }
    }

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "io.micrometer.core.instrument.MeterRegistry")
    static class MicrometerMetrics {
        @Bean
        @ConditionalOnMissingBean(ManagedMetrics.class)
        ManagedMetrics managedMetrics(ObjectProvider<MeterRegistry> registryProvider) {
            MeterRegistry registry = registryProvider.getIfAvailable();
            return registry == null ? ManagedMetrics.NOOP : new MicrometerManagedMetrics(registry);
        }
    }

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = {
        "io.micrometer.observation.ObservationPredicate",
        "org.springframework.http.server.observation.ServerRequestObservationContext"
    })
    @ConditionalOnProperty(prefix = "qwen.managed-agent.telemetry", name = "enabled", havingValue = "true")
    static class NoiseFiltering {
        @Bean
        ObservationPredicate managedAgentServerObservationPredicate() {
            return (name, context) -> {
                if (context instanceof ServerRequestObservationContext serverContext) {
                    var request = serverContext.getCarrier();
                    if (request != null) {
                        return !isNoisyPath(request.getRequestURI());
                    }
                }
                return true;
            };
        }
    }

    static boolean isNoisyPath(String path) {
        if (StringUtils.isBlank(path)) {
            return false;
        }
        return path.equals("/actuator/health")
                || path.startsWith("/actuator/health/")
                || path.equals("/internal/managed-harness-work/v1/poll")
                || path.endsWith("/heartbeat");
    }

    static Map<String, String> resolveResourceAttributes(
            ManagedAgentProperties.Telemetry telemetry, Environment environment) {
        Map<String, String> merged = new LinkedHashMap<>();
        parseKeyValueList(environment.getProperty("OTEL_RESOURCE_ATTRIBUTES"), merged);
        if (telemetry.getResourceAttributes() != null) {
            telemetry.getResourceAttributes().forEach((key, value) -> {
                if (StringUtils.isNotBlank(key) && value != null) {
                    merged.put(key.trim(), value);
                }
            });
        }
        Map<String, String> attributes = new LinkedHashMap<>();
        String serviceName = StringUtils.isNotBlank(telemetry.getServiceName())
                ? telemetry.getServiceName().trim() : "qwen-managed-agent-server";
        attributes.put(SERVICE_NAME_KEY, serviceName);
        String version = ManagedTelemetryConfiguration.class.getPackage().getImplementationVersion();
        if (StringUtils.isNotBlank(version)) {
            attributes.put(SERVICE_VERSION_KEY, version);
        }
        merged.forEach((key, value) -> {
            if (!RESERVED_RESOURCE_KEYS.contains(key) && !SERVICE_NAME_KEY.equals(key)) {
                attributes.put(key, value);
            }
        });
        return attributes;
    }

    static Map<String, String> resolveOtlpHeaders(
            ManagedAgentProperties.Telemetry telemetry, Environment environment, String signalHeadersEnv) {
        Map<String, String> headers = new LinkedHashMap<>();
        parseKeyValueList(environment.getProperty("OTEL_EXPORTER_OTLP_HEADERS"), headers);
        parseKeyValueList(environment.getProperty(signalHeadersEnv), headers);
        if (telemetry.getOtlpHeaders() != null) {
            telemetry.getOtlpHeaders().forEach((key, value) -> {
                if (StringUtils.isNotBlank(key) && value != null) {
                    headers.put(key.trim(), value);
                }
            });
        }
        return headers;
    }

    static String resolveTracesEndpoint(ManagedAgentProperties.Telemetry telemetry, String protocol) {
        if (StringUtils.isNotBlank(telemetry.getOtlpTracesEndpoint())) {
            return telemetry.getOtlpTracesEndpoint().trim();
        }
        if (StringUtils.isBlank(telemetry.getOtlpEndpoint())) {
            return "";
        }
        String base = telemetry.getOtlpEndpoint().trim();
        if ("grpc".equals(protocol)) {
            return base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
        }
        return resolveHttpSignalEndpoint(base, "/v1/traces", "/api/otlp/traces");
    }

    static String resolveMetricsEndpoint(ManagedAgentProperties.Telemetry telemetry) {
        if (StringUtils.isNotBlank(telemetry.getOtlpMetricsEndpoint())) {
            return telemetry.getOtlpMetricsEndpoint().trim();
        }
        if (StringUtils.isBlank(telemetry.getOtlpEndpoint())) {
            return "";
        }
        return resolveHttpSignalEndpoint(
                telemetry.getOtlpEndpoint().trim(), "/v1/metrics", "/api/otlp/metrics");
    }

    private static String resolveHttpSignalEndpoint(
            String base, String signalPath, String altSignalPath) {
        URI uri = URI.create(base);
        String rawPath = uri.getRawPath();
        String lowerPath = rawPath == null ? "" : StringUtils.removeEnd(rawPath.toLowerCase(Locale.ROOT), "/");
        if (lowerPath.endsWith(signalPath) || lowerPath.endsWith(altSignalPath)) {
            return base;
        }
        int suffixIndex = base.length();
        int queryIndex = base.indexOf('?');
        if (queryIndex >= 0) {
            suffixIndex = queryIndex;
        }
        int fragmentIndex = base.indexOf('#');
        if (fragmentIndex >= 0 && fragmentIndex < suffixIndex) {
            suffixIndex = fragmentIndex;
        }
        String beforeSuffix = base.substring(0, suffixIndex);
        String suffix = base.substring(suffixIndex);
        String relativePath = signalPath.substring(1);
        String withPath = beforeSuffix.endsWith("/") ? beforeSuffix + relativePath : beforeSuffix + signalPath;
        return withPath + suffix;
    }

    static void parseKeyValueList(String raw, Map<String, String> target) {
        if (StringUtils.isBlank(raw)) {
            return;
        }
        for (String entry : raw.split(",")) {
            int separator = entry.indexOf('=');
            if (separator <= 0) {
                continue;
            }
            String key = entry.substring(0, separator).trim();
            String value = entry.substring(separator + 1).trim();
            if (key.isEmpty()) {
                continue;
            }
            try {
                // OTLP values are percent-encoded, not form-encoded: "+" is literal.
                target.put(key, URLDecoder.decode(value.replace("+", "%2B"), StandardCharsets.UTF_8));
            } catch (IllegalArgumentException ignored) {
                target.put(key, value);
            }
        }
    }

    private static final class InboundForceSampledSampler implements Sampler {
        private final Sampler delegate;

        private InboundForceSampledSampler(Sampler delegate) {
            this.delegate = delegate;
        }

        @Override
        public SamplingResult shouldSample(Context parentContext, String traceId, String name,
                SpanKind spanKind, Attributes attributes, List<LinkData> parentLinks) {
            var parentSpan = Span.fromContext(parentContext).getSpanContext();
            if (parentSpan.isValid() && parentSpan.isRemote()) {
                return SamplingResult.recordAndSample();
            }
            return delegate.shouldSample(parentContext, traceId, name, spanKind, attributes, parentLinks);
        }

        @Override
        public String getDescription() {
            return "InboundForceSampled{" + delegate.getDescription() + "}";
        }
    }
}
