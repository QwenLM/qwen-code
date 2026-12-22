package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.propagation.TextMapGetter;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.MDC;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Callable;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/** OpenTelemetry-backed implementation of {@link ManagedTracer}. */
final class OtelManagedTracer implements ManagedTracer {
    private static final String INSTRUMENTATION_NAME = "qwen-managed-agent-server";
    private static final String MDC_TRACE_ID = "traceId";
    private static final String MDC_SPAN_ID = "spanId";
    private static final String MDC_REQUEST_ID = "requestId";
    private static final int MAX_ERROR_MESSAGE_LENGTH = 256;
    private static final W3CTraceContextPropagator PROPAGATOR = W3CTraceContextPropagator.getInstance();
    private static final TextMapGetter<Map<String, String>> MAP_GETTER = new TextMapGetter<>() {
        @Override
        public Iterable<String> keys(Map<String, String> carrier) {
            return carrier.keySet();
        }

        @Override
        public String get(Map<String, String> carrier, String key) {
            return carrier == null ? null : carrier.get(key);
        }
    };

    private final Tracer tracer;
    private final boolean inboundForceSampled;

    OtelManagedTracer(OpenTelemetry openTelemetry, boolean inboundForceSampled) {
        this.tracer = openTelemetry.getTracer(INSTRUMENTATION_NAME);
        this.inboundForceSampled = inboundForceSampled;
    }

    @Override
    public boolean isEnabled() {
        return true;
    }

    @Override
    public Optional<TraceContext> currentContext() {
        return toTraceContext(Context.current());
    }

    @Override
    public Scope makeCurrent(TraceContext context) {
        Context extracted = extractContext(context, true);
        if (extracted == null || !Span.fromContext(extracted).getSpanContext().isValid()) {
            return () -> {};
        }
        io.opentelemetry.context.Scope active = activateContext(extracted);
        return active::close;
    }

    @Override
    public SpanBuilder spanBuilder(String name) {
        return new OtelSpanBuilder(name);
    }

    @Override
    public Runnable wrap(Runnable task) {
        if (task == null) {
            return null;
        }
        Context captured = Context.current();
        String capturedRequestId = MDC.get(MDC_REQUEST_ID);
        return () -> {
            try (io.opentelemetry.context.Scope ignored = activateContext(captured, capturedRequestId, true)) {
                task.run();
            }
        };
    }

    @Override
    public <T> Callable<T> wrap(Callable<T> task) {
        if (task == null) {
            return null;
        }
        Context captured = Context.current();
        String capturedRequestId = MDC.get(MDC_REQUEST_ID);
        return () -> {
            try (io.opentelemetry.context.Scope ignored = activateContext(captured, capturedRequestId, true)) {
                return task.call();
            }
        };
    }

    @Override
    public <T> Supplier<T> wrap(Supplier<T> task) {
        if (task == null) {
            return null;
        }
        Context captured = Context.current();
        String capturedRequestId = MDC.get(MDC_REQUEST_ID);
        return () -> {
            try (io.opentelemetry.context.Scope ignored = activateContext(captured, capturedRequestId, true)) {
                return task.get();
            }
        };
    }

    @Override
    public Executor inCurrentContext() {
        Context captured = Context.current();
        String capturedRequestId = MDC.get(MDC_REQUEST_ID);
        return task -> {
            try (io.opentelemetry.context.Scope ignored = activateContext(captured, capturedRequestId, true)) {
                task.run();
            }
        };
    }

    private static io.opentelemetry.context.Scope activateContext(Context context) {
        return activateContext(context, null, false);
    }

    private static io.opentelemetry.context.Scope activateContext(
            Context context, String propagatedRequestId, boolean propagateRequestId) {
        // Capture existing MDC BEFORE context.makeCurrent() because Spring Boot's
        // Slf4JEventListener mutates MDC synchronously on attach.
        String previousTraceId = MDC.get(MDC_TRACE_ID);
        String previousSpanId = MDC.get(MDC_SPAN_ID);
        String previousRequestId = propagateRequestId ? MDC.get(MDC_REQUEST_ID) : null;
        io.opentelemetry.context.Scope otelScope = context.makeCurrent();
        SpanContext spanContext = Span.fromContext(context).getSpanContext();
        if (spanContext.isValid()) {
            MDC.put(MDC_TRACE_ID, spanContext.getTraceId());
            MDC.put(MDC_SPAN_ID, spanContext.getSpanId());
        } else {
            MDC.remove(MDC_TRACE_ID);
            MDC.remove(MDC_SPAN_ID);
        }
        if (propagateRequestId) {
            restoreMdcKey(MDC_REQUEST_ID, propagatedRequestId);
        }
        return () -> {
            try {
                otelScope.close();
            } finally {
                restoreMdcKey(MDC_TRACE_ID, previousTraceId);
                restoreMdcKey(MDC_SPAN_ID, previousSpanId);
                if (propagateRequestId) {
                    restoreMdcKey(MDC_REQUEST_ID, previousRequestId);
                }
            }
        };
    }

    private static void restoreMdcKey(String key, String previous) {
        if (previous == null) {
            MDC.remove(key);
        } else {
            MDC.put(key, previous);
        }
    }

    private Context extractContext(TraceContext context, boolean applyForceSampled) {
        if (context == null) {
            return null;
        }
        TraceContext effective = applyForceSampled && inboundForceSampled
                ? context.forceSampled() : context;
        Map<String, String> carrier = effective.tracestate() == null
                ? Map.of(TraceContext.TRACEPARENT, effective.traceparent())
                : Map.of(TraceContext.TRACEPARENT, effective.traceparent(),
                        TraceContext.TRACESTATE, effective.tracestate());
        return PROPAGATOR.extract(Context.root(), carrier, MAP_GETTER);
    }

    private static Optional<TraceContext> toTraceContext(Context context) {
        SpanContext spanContext = Span.fromContext(context).getSpanContext();
        if (!spanContext.isValid()) {
            return Optional.empty();
        }
        String[] holder = new String[2];
        PROPAGATOR.inject(context, holder, (carrier, key, value) -> {
            if (TraceContext.TRACEPARENT.equalsIgnoreCase(key)) {
                carrier[0] = value;
            } else if (TraceContext.TRACESTATE.equalsIgnoreCase(key)) {
                carrier[1] = value;
            }
        });
        return Optional.ofNullable(TraceContext.parse(holder[0], holder[1]));
    }

    private static io.opentelemetry.api.trace.SpanKind mapKind(SpanKind kind) {
        if (kind == null) {
            return io.opentelemetry.api.trace.SpanKind.INTERNAL;
        }
        return switch (kind) {
            case INTERNAL -> io.opentelemetry.api.trace.SpanKind.INTERNAL;
            case SERVER -> io.opentelemetry.api.trace.SpanKind.SERVER;
            case CLIENT -> io.opentelemetry.api.trace.SpanKind.CLIENT;
            case PRODUCER -> io.opentelemetry.api.trace.SpanKind.PRODUCER;
            case CONSUMER -> io.opentelemetry.api.trace.SpanKind.CONSUMER;
        };
    }

    private final class OtelSpanBuilder implements SpanBuilder {
        private final io.opentelemetry.api.trace.SpanBuilder delegate;

        private OtelSpanBuilder(String name) {
            this.delegate = tracer.spanBuilder(name);
        }

        @Override
        public SpanBuilder kind(SpanKind kind) {
            delegate.setSpanKind(mapKind(kind));
            return this;
        }

        @Override
        public SpanBuilder parent(TraceContext remoteParent) {
            if (remoteParent != null) {
                Context extracted = extractContext(remoteParent, true);
                if (extracted != null) {
                    delegate.setParent(extracted);
                }
            }
            return this;
        }

        @Override
        public SpanBuilder root() {
            delegate.setNoParent();
            return this;
        }

        @Override
        public SpanBuilder link(TraceContext linked) {
            if (linked != null) {
                Context extracted = extractContext(linked, false);
                SpanContext spanContext = extracted == null ? null : Span.fromContext(extracted).getSpanContext();
                if (spanContext != null && spanContext.isValid()) {
                    delegate.addLink(spanContext);
                }
            }
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, String value) {
            if (key != null && value != null) {
                delegate.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, long value) {
            if (key != null) {
                delegate.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, boolean value) {
            if (key != null) {
                delegate.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanScope start() {
            Span span = delegate.startSpan();
            io.opentelemetry.context.Scope scope = activateContext(Context.current().with(span));
            return new OtelSpanScope(span, scope);
        }

        @Override
        public SpanHandle startDetached() {
            Span span = delegate.startSpan();
            return new OtelSpanScope(span, null);
        }
    }

    private static final class OtelSpanScope implements SpanScope {
        private final Span span;
        private final io.opentelemetry.context.Scope scope;
        private final AtomicBoolean ended = new AtomicBoolean();

        private OtelSpanScope(Span span, io.opentelemetry.context.Scope scope) {
            this.span = span;
            this.scope = scope;
        }

        @Override
        public SpanHandle setAttribute(String key, String value) {
            if (key != null && value != null) {
                span.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanHandle setAttribute(String key, long value) {
            if (key != null) {
                span.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanHandle setAttribute(String key, boolean value) {
            if (key != null) {
                span.setAttribute(key, value);
            }
            return this;
        }

        @Override
        public SpanHandle recordError(Throwable error) {
            if (error != null) {
                Throwable cause = ManagedTracer.unwrapFailure(error);
                span.recordException(cause);
                String code = ManagedTracer.errorCodeOf(cause);
                if (code != null) {
                    span.setAttribute("managed_agent.error_code", code);
                }
                setError(cause.getClass().getSimpleName(), cause.getMessage());
            }
            return this;
        }

        @Override
        public SpanHandle setError(String errorType, String message) {
            if (StringUtils.isNotBlank(errorType)) {
                span.setAttribute("error.type", errorType);
            }
            span.setStatus(StatusCode.ERROR,
                    StringUtils.truncate(StringUtils.defaultString(message), MAX_ERROR_MESSAGE_LENGTH));
            return this;
        }

        @Override
        public Optional<TraceContext> traceContext() {
            return toTraceContext(Context.root().with(span));
        }

        @Override
        public ManagedTracer.Scope makeCurrent() {
            io.opentelemetry.context.Scope active = activateContext(Context.current().with(span));
            return active::close;
        }

        @Override
        public void end() {
            if (ended.compareAndSet(false, true)) {
                span.end();
            }
        }

        @Override
        public void close() {
            try {
                if (scope != null) {
                    scope.close();
                }
            } finally {
                end();
            }
        }
    }
}
