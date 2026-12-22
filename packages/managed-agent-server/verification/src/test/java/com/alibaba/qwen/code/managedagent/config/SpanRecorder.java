package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;

import java.util.List;

/** The production tracer over an SDK that keeps finished spans in memory. */
public final class SpanRecorder {
    private final InMemorySpanExporter exporter = InMemorySpanExporter.create();
    public final ManagedTracer tracer = new OtelManagedTracer(OpenTelemetrySdk.builder()
            .setTracerProvider(SdkTracerProvider.builder()
                    .addSpanProcessor(SimpleSpanProcessor.create(exporter)).build())
            .build(), false);

    public List<SpanData> spans(String name) {
        return exporter.getFinishedSpanItems().stream().filter(span -> name.equals(span.getName())).toList();
    }

    public static String attribute(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.stringKey(key));
    }

    public static Long longAttribute(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.longKey(key));
    }

    public static Boolean booleanAttribute(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.booleanKey(key));
    }

    /** The span ids this span links to. */
    public static List<String> links(SpanData span) {
        return span.getLinks().stream().map(link -> link.getSpanContext().getSpanId()).toList();
    }
}
