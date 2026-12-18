package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;

import java.time.Clock;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import java.util.function.Function;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * {@link ManagedTracer} decorator that side-collects inter-component span durations into a
 * process-local {@link SessionComponentTimingCollector} when spans end. Works standalone over
 * {@link ManagedTracer#NOOP} when external OTLP telemetry is disabled, or composes over
 * {@link OtelManagedTracer} without altering OpenTelemetry behavior.
 */
public final class ComponentTimingTracer implements ManagedTracer {
    private static final String ATTR_TENANT_ID = "managed_agent.tenant_id";
    private static final String ATTR_SESSION_ID = "session.id";
    private static final String ATTR_TURN_ID = "managed_agent.turn_id";
    private static final String ATTR_HTTP_ROUTE = "http.route";
    private static final String ATTR_OUTCOME = "managed_agent.outcome";
    private static final String ATTR_WORKER_OUTCOME = "managed_agent.runtime.worker_call.outcome";
    private static final String ATTR_SSH_OUTCOME = "managed_agent.runtime.ssh.outcome";
    private static final String ATTR_ERROR_CODE = "managed_agent.error_code";

    private static final String SPAN_CLAIM_WAIT = "managed_agent.turn.claim_wait";
    private static final String SPAN_RUNTIME_PROVISION = "managed_agent.runtime.provision";

    private static final Map<String, String> PHASE_ATTRIBUTES = Map.ofEntries(
            Map.entry("managed_agent.harness.exchange.enqueue_ms", "enqueue_ms"),
            Map.entry("managed_agent.harness.exchange.queue_wait_ms", "queue_wait_ms"),
            Map.entry("managed_agent.harness.exchange.execution_ms", "execution_ms"),
            Map.entry("managed_agent.runtime.worker_call.prepare_ms", "prepare_ms"),
            Map.entry("managed_agent.runtime.worker_call.dns_ms", "dns_ms"),
            Map.entry("managed_agent.runtime.worker_call.connect_ms", "connect_ms"),
            Map.entry("managed_agent.runtime.worker_call.tls_ms", "tls_ms"),
            Map.entry("managed_agent.runtime.worker_call.response_headers_ms", "response_headers_ms"),
            Map.entry("managed_agent.runtime.worker_call.response_body_ms", "response_body_ms"),
            Map.entry("managed_agent.runtime.ssh.connection_ms", "ssh_connection_ms"),
            Map.entry("managed_agent.runtime.ssh.forward_ms", "ssh_forward_ms"));

    private static final Set<String> ERROR_OUTCOMES = Set.of(
            "error",
            "server_error",
            "client_error",
            "http_error",
            "io_error",
            "connect_error",
            "tls_error",
            "timeout",
            "timed_out",
            "dispatch_deadline",
            "expired",
            "holder_changed",
            "interrupted",
            "cancelled",
            "aborted",
            "failed",
            "rejected",
            "closed");

    private static final ThreadLocal<TimingFrame> CURRENT = new ThreadLocal<>();

    private final ManagedTracer delegate;
    private final SessionComponentTimingCollector collector;
    private final Clock clock;
    private final LongSupplier nanoTime;

    public ComponentTimingTracer(ManagedTracer delegate, SessionComponentTimingCollector collector) {
        this(delegate, collector, Clock.systemUTC(), System::nanoTime);
    }

    ComponentTimingTracer(
            ManagedTracer delegate,
            SessionComponentTimingCollector collector,
            Clock clock,
            LongSupplier nanoTime) {
        this.delegate = delegate == null ? ManagedTracer.NOOP : delegate;
        this.collector = Objects.requireNonNull(collector, "collector");
        this.clock = Objects.requireNonNull(clock, "clock");
        this.nanoTime = Objects.requireNonNull(nanoTime, "nanoTime");
    }

    @Override
    public boolean isEnabled() {
        return true;
    }

    @Override
    public Optional<TraceContext> currentContext() {
        return delegate.currentContext();
    }

    @Override
    public SpanBuilder spanBuilder(String name) {
        return new TimingSpanBuilder(name, delegate.spanBuilder(name));
    }

    @Override
    public Scope makeCurrent(TraceContext context) {
        Scope delegateScope = delegate.makeCurrent(context);
        if (context == null) {
            return delegateScope;
        }
        TimingFrame previous = CURRENT.get();
        CURRENT.set(new DetachedTraceFrame(sanitizeTraceId(context.traceId())));
        return new RestoringScope(delegateScope, previous);
    }

    @Override
    public void inject(BiConsumer<String, String> setter) {
        delegate.inject(setter);
    }

    @Override
    public TraceContext extract(Function<String, String> getter) {
        return delegate.extract(getter);
    }

    @Override
    public Executor inCurrentContext() {
        Executor delegateExecutor = delegate.isEnabled() ? delegate.inCurrentContext() : Runnable::run;
        TimingFrame captured = CURRENT.get();
        return task -> {
            if (task == null) {
                return;
            }
            delegateExecutor.execute(() -> {
                TimingFrame previous = CURRENT.get();
                setFrame(captured);
                try {
                    task.run();
                } finally {
                    setFrame(previous);
                }
            });
        };
    }

    @Override
    public Runnable wrap(Runnable task) {
        if (task == null) {
            return null;
        }
        Runnable delegateWrapped = delegate.isEnabled() ? delegate.wrap(task) : task;
        TimingFrame captured = CURRENT.get();
        return () -> {
            TimingFrame previous = CURRENT.get();
            setFrame(captured);
            try {
                delegateWrapped.run();
            } finally {
                setFrame(previous);
            }
        };
    }

    @Override
    public <T> Callable<T> wrap(Callable<T> task) {
        if (task == null) {
            return null;
        }
        Callable<T> delegateWrapped = delegate.isEnabled() ? delegate.wrap(task) : task;
        TimingFrame captured = CURRENT.get();
        return () -> {
            TimingFrame previous = CURRENT.get();
            setFrame(captured);
            try {
                return delegateWrapped.call();
            } finally {
                setFrame(previous);
            }
        };
    }

    @Override
    public <T> Supplier<T> wrap(Supplier<T> task) {
        if (task == null) {
            return null;
        }
        Supplier<T> delegateWrapped = delegate.isEnabled() ? delegate.wrap(task) : task;
        TimingFrame captured = CURRENT.get();
        return () -> {
            TimingFrame previous = CURRENT.get();
            setFrame(captured);
            try {
                return delegateWrapped.get();
            } finally {
                setFrame(previous);
            }
        };
    }

    ManagedTracer delegate() {
        return delegate;
    }

    private static void setFrame(TimingFrame frame) {
        if (frame == null) {
            CURRENT.remove();
        } else {
            CURRENT.set(frame);
        }
    }

    private interface TimingFrame {
        String tenantId();

        String sessionId();

        String turnId();

        String traceId();
    }

    private record DetachedTraceFrame(String traceId) implements TimingFrame {
        @Override
        public String tenantId() {
            return null;
        }

        @Override
        public String sessionId() {
            return null;
        }

        @Override
        public String turnId() {
            return null;
        }
    }

    private static final class RestoringScope implements Scope {
        private final Scope delegateScope;
        private final TimingFrame previous;
        private final AtomicBoolean closed = new AtomicBoolean();

        private RestoringScope(Scope delegateScope, TimingFrame previous) {
            this.delegateScope = delegateScope;
            this.previous = previous;
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            try {
                delegateScope.close();
            } finally {
                setFrame(previous);
            }
        }
    }

    private final class TimingSpanBuilder implements SpanBuilder {
        private final String spanName;
        private final SpanBuilder delegateBuilder;
        private final boolean collectable;
        private final Map<String, String> stringAttrs = new LinkedHashMap<>();
        private final Map<String, Long> phaseAttrs = new LinkedHashMap<>();
        private boolean root;
        private TraceContext explicitParent;

        private TimingSpanBuilder(String spanName, SpanBuilder delegateBuilder) {
            this.spanName = spanName == null ? "" : spanName;
            this.delegateBuilder = delegateBuilder;
            this.collectable = SessionComponentTimingCollector.groupForSpan(this.spanName) != null;
        }

        @Override
        public SpanBuilder kind(SpanKind kind) {
            delegateBuilder.kind(kind);
            return this;
        }

        @Override
        public SpanBuilder parent(TraceContext parent) {
            this.explicitParent = parent;
            if (parent != null) {
                this.root = false;
            }
            delegateBuilder.parent(parent);
            return this;
        }

        @Override
        public SpanBuilder root() {
            this.root = true;
            this.explicitParent = null;
            delegateBuilder.root();
            return this;
        }

        @Override
        public SpanBuilder link(TraceContext linked) {
            delegateBuilder.link(linked);
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, String value) {
            if (key != null && value != null && isTrackedStringAttribute(key)) {
                stringAttrs.put(key, value);
            }
            delegateBuilder.attribute(key, value);
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, long value) {
            if (collectable && key != null && value >= 0L) {
                String phaseKey = PHASE_ATTRIBUTES.get(key);
                if (phaseKey != null) {
                    phaseAttrs.put(phaseKey, value);
                }
            }
            delegateBuilder.attribute(key, value);
            return this;
        }

        @Override
        public SpanBuilder attribute(String key, boolean value) {
            delegateBuilder.attribute(key, value);
            return this;
        }

        @Override
        public SpanScope start() {
            TimingFrame parentFrame = (root || explicitParent != null) ? null : CURRENT.get();
            long startedAt = clock.millis();
            long startNanos = nanoTime.getAsLong();
            SpanScope delegateScope = delegateBuilder.start();
            TimingSpanState state = new TimingSpanState(
                    spanName, collectable, parentFrame, explicitParent,
                    stringAttrs, phaseAttrs, startedAt, startNanos, delegateScope);
            TimingFrame previous = CURRENT.get();
            CURRENT.set(state);
            return new TimingSpanScope(delegateScope, state, previous);
        }

        @Override
        public SpanHandle startDetached() {
            TimingFrame parentFrame = (root || explicitParent != null) ? null : CURRENT.get();
            long startedAt = clock.millis();
            long startNanos = nanoTime.getAsLong();
            SpanHandle delegateHandle = delegateBuilder.startDetached();
            TimingSpanState state = new TimingSpanState(
                    spanName, collectable, parentFrame, explicitParent,
                    stringAttrs, phaseAttrs, startedAt, startNanos, delegateHandle);
            return new TimingSpanHandle(delegateHandle, state);
        }
    }

    private final class TimingSpanState implements TimingFrame {
        private final String spanName;
        private final boolean collectable;
        private final TimingFrame parentFrame;
        private final String explicitParentTraceId;
        private final long startedAt;
        private final long startNanos;
        private final SpanHandle delegateHandle;
        private final ConcurrentHashMap<String, Long> phaseValues;
        private final AtomicBoolean recorded = new AtomicBoolean();

        private volatile String ownTenantId;
        private volatile String ownSessionId;
        private volatile String ownTurnId;
        private volatile String httpRoute;
        private volatile String primaryOutcome;
        private volatile String workerOutcome;
        private volatile String sshOutcome;
        private volatile boolean errorRecorded;
        private volatile boolean errorCodePresent;

        private TimingSpanState(
                String spanName,
                boolean collectable,
                TimingFrame parentFrame,
                TraceContext explicitParent,
                Map<String, String> initialStrings,
                Map<String, Long> initialPhases,
                long startedAt,
                long startNanos,
                SpanHandle delegateHandle) {
            this.spanName = spanName;
            this.collectable = collectable;
            this.parentFrame = parentFrame;
            this.explicitParentTraceId = explicitParent == null ? null : sanitizeTraceId(explicitParent.traceId());
            this.startedAt = startedAt;
            this.startNanos = startNanos;
            this.delegateHandle = delegateHandle;
            this.phaseValues = collectable ? new ConcurrentHashMap<>(initialPhases) : null;
            for (Map.Entry<String, String> entry : initialStrings.entrySet()) {
                recordStringAttribute(entry.getKey(), entry.getValue());
            }
        }

        private void recordStringAttribute(String key, String value) {
            if (key == null || value == null) {
                return;
            }
            String trimmed = value.trim();
            if (trimmed.isEmpty()) {
                return;
            }
            switch (key) {
                case ATTR_TENANT_ID -> this.ownTenantId = trimmed;
                case ATTR_SESSION_ID -> this.ownSessionId = trimmed;
                case ATTR_TURN_ID -> this.ownTurnId = trimmed;
                case ATTR_HTTP_ROUTE -> {
                    if (collectable) {
                        this.httpRoute = trimmed;
                    }
                }
                case ATTR_OUTCOME -> {
                    if (collectable) {
                        this.primaryOutcome = trimmed;
                    }
                }
                case ATTR_WORKER_OUTCOME -> {
                    if (collectable) {
                        this.workerOutcome = trimmed;
                    }
                }
                case ATTR_SSH_OUTCOME -> {
                    if (collectable) {
                        this.sshOutcome = trimmed;
                    }
                }
                case ATTR_ERROR_CODE -> {
                    if (collectable) {
                        this.errorCodePresent = true;
                    }
                }
                default -> {
                    // Ignored: never capture arbitrary or high-cardinality span attributes.
                }
            }
        }

        private void recordLongAttribute(String key, long value) {
            if (!collectable || key == null || value < 0L) {
                return;
            }
            String phaseKey = PHASE_ATTRIBUTES.get(key);
            if (phaseKey != null) {
                phaseValues.put(phaseKey, value);
            }
        }

        private void markError() {
            this.errorRecorded = true;
        }

        @Override
        public String tenantId() {
            if (ownTenantId != null) {
                return ownTenantId;
            }
            return parentFrame == null ? null : parentFrame.tenantId();
        }

        @Override
        public String sessionId() {
            if (ownSessionId != null) {
                return ownSessionId;
            }
            if (parentFrame == null) {
                return null;
            }
            if (ownTenantId != null && !ownTenantId.equals(parentFrame.tenantId())) {
                return null;
            }
            return parentFrame.sessionId();
        }

        @Override
        public String turnId() {
            if (ownTurnId != null) {
                return ownTurnId;
            }
            if (parentFrame == null) {
                return null;
            }
            if (ownTenantId != null && !ownTenantId.equals(parentFrame.tenantId())) {
                return null;
            }
            if (ownSessionId != null && !ownSessionId.equals(parentFrame.sessionId())) {
                return null;
            }
            return parentFrame.turnId();
        }

        @Override
        public String traceId() {
            Optional<TraceContext> live = delegateHandle.traceContext();
            if (live.isPresent()) {
                String sanitized = sanitizeTraceId(live.get().traceId());
                if (sanitized != null) {
                    return sanitized;
                }
            }
            if (explicitParentTraceId != null) {
                return explicitParentTraceId;
            }
            return parentFrame == null ? null : parentFrame.traceId();
        }

        private void finishOnce() {
            if (!collectable || !recorded.compareAndSet(false, true)) {
                return;
            }
            try {
                String tenant = tenantId();
                String session = sessionId();
                if (tenant == null || session == null) {
                    return;
                }
                long durationMs = Math.max(0L, TimeUnit.NANOSECONDS.toMillis(nanoTime.getAsLong() - startNanos));
                long finishedAt = Math.max(startedAt, clock.millis());
                Map<String, Long> phases = new LinkedHashMap<>();
                if (SPAN_CLAIM_WAIT.equals(spanName)) {
                    phases.put("claim_wait_ms", durationMs);
                } else if (SPAN_RUNTIME_PROVISION.equals(spanName)) {
                    phases.put("provision_ms", durationMs);
                }
                if (phaseValues != null && !phaseValues.isEmpty()) {
                    phases.putAll(phaseValues);
                }
                String resolvedOutcome = resolveOutcome();
                boolean error = errorRecorded || errorCodePresent || isErrorOutcome(resolvedOutcome);
                String outcome = resolvedOutcome != null ? resolvedOutcome : (error ? "error" : "ok");
                collector.record(new SessionComponentTimingCollector.Sample(
                        tenant,
                        session,
                        turnId(),
                        spanName,
                        sanitizeRoute(httpRoute),
                        startedAt,
                        finishedAt,
                        durationMs,
                        outcome,
                        error,
                        traceId(),
                        phases));
            } catch (RuntimeException ignored) {
                // Side-channel diagnostics must never interfere with request or turn execution.
            }
        }

        private String resolveOutcome() {
            String candidate = sanitizeOutcome(primaryOutcome);
            if (candidate != null) {
                return candidate;
            }
            candidate = sanitizeOutcome(workerOutcome);
            if (candidate != null) {
                return candidate;
            }
            return sanitizeOutcome(sshOutcome);
        }
    }

    private static class TimingSpanHandle implements SpanHandle {
        final SpanHandle delegate;
        final TimingSpanState state;

        private TimingSpanHandle(SpanHandle delegate, TimingSpanState state) {
            this.delegate = delegate;
            this.state = state;
        }

        @Override
        public SpanHandle setAttribute(String key, String value) {
            state.recordStringAttribute(key, value);
            delegate.setAttribute(key, value);
            return this;
        }

        @Override
        public SpanHandle setAttribute(String key, long value) {
            state.recordLongAttribute(key, value);
            delegate.setAttribute(key, value);
            return this;
        }

        @Override
        public SpanHandle setAttribute(String key, boolean value) {
            delegate.setAttribute(key, value);
            return this;
        }

        @Override
        public SpanHandle recordError(Throwable error) {
            if (error != null) {
                state.markError();
            }
            delegate.recordError(error);
            return this;
        }

        @Override
        public SpanHandle setError(String errorType, String message) {
            state.markError();
            delegate.setError(errorType, message);
            return this;
        }

        @Override
        public Optional<TraceContext> traceContext() {
            return delegate.traceContext();
        }

        @Override
        public Scope makeCurrent() {
            Scope delegateScope = delegate.makeCurrent();
            TimingFrame previous = CURRENT.get();
            CURRENT.set(state);
            return new RestoringScope(delegateScope, previous);
        }

        @Override
        public void end() {
            try {
                state.finishOnce();
            } finally {
                delegate.end();
            }
        }
    }

    private static final class TimingSpanScope extends TimingSpanHandle implements SpanScope {
        private final SpanScope delegateScope;
        private final TimingFrame previous;
        private final AtomicBoolean closed = new AtomicBoolean();

        private TimingSpanScope(SpanScope delegateScope, TimingSpanState state, TimingFrame previous) {
            super(delegateScope, state);
            this.delegateScope = delegateScope;
            this.previous = previous;
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            try {
                state.finishOnce();
            } finally {
                try {
                    delegateScope.close();
                } finally {
                    setFrame(previous);
                }
            }
        }
    }

    private static boolean isTrackedStringAttribute(String key) {
        return ATTR_TENANT_ID.equals(key)
                || ATTR_SESSION_ID.equals(key)
                || ATTR_TURN_ID.equals(key)
                || ATTR_HTTP_ROUTE.equals(key)
                || ATTR_OUTCOME.equals(key)
                || ATTR_WORKER_OUTCOME.equals(key)
                || ATTR_SSH_OUTCOME.equals(key)
                || ATTR_ERROR_CODE.equals(key);
    }

    static String sanitizeRoute(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 128 || !trimmed.startsWith("/")) {
            return null;
        }
        if (trimmed.contains("://") || trimmed.contains("?") || trimmed.contains("#")
                || trimmed.contains("@") || trimmed.contains("\\") || trimmed.contains("..")) {
            return null;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".sock") || lower.startsWith("/tmp/") || lower.startsWith("/var/run/")) {
            return null;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (Character.isISOControl(c) || Character.isWhitespace(c)) {
                return null;
            }
        }
        return trimmed;
    }

    private static String sanitizeOutcome(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 64) {
            return null;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            boolean allowed = (c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '.' || c == '_' || c == '-';
            if (!allowed) {
                return null;
            }
        }
        return trimmed;
    }

    private static boolean isErrorOutcome(String outcome) {
        if (outcome == null) {
            return false;
        }
        String lower = outcome.toLowerCase(Locale.ROOT);
        return ERROR_OUTCOMES.contains(lower)
                || lower.endsWith("_error")
                || lower.endsWith("_failed")
                || lower.endsWith("_timeout");
    }

    private static String sanitizeTraceId(String raw) {
        if (raw == null) {
            return null;
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        return ManagedAgentProperties.Telemetry.isValidTraceId(normalized) ? normalized : null;
    }
}
