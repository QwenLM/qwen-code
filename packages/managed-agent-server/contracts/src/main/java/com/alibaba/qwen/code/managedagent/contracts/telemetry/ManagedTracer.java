package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;

import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BiConsumer;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * Zero-dependency tracing SPI consumed across Managed Agent modules without coupling
 * contracts, control-plane, persistence, runtime-broker, or adapters to OpenTelemetry or Spring.
 */
public interface ManagedTracer {
    ManagedTracer NOOP = new NoopManagedTracer();

    enum SpanKind {
        INTERNAL,
        SERVER,
        CLIENT,
        PRODUCER,
        CONSUMER
    }

    boolean isEnabled();

    Optional<TraceContext> currentContext();

    /**
     * Activates an extracted remote {@link TraceContext} on the current thread so downstream spans
     * inherit its trace and parent identifiers even when no upstream HTTP observation filter ran.
     */
    default Scope makeCurrent(TraceContext context) {
        return () -> {};
    }

    default TraceContext extract(Function<String, String> headerGetter) {
        if (headerGetter == null || !isEnabled()) {
            return null;
        }
        String traceparent = headerGetter.apply(TraceContext.TRACEPARENT);
        String tracestate = headerGetter.apply(TraceContext.TRACESTATE);
        return TraceContext.parse(traceparent, tracestate);
    }

    default void inject(BiConsumer<String, String> headerSetter) {
        if (headerSetter == null) {
            return;
        }
        currentContext().ifPresent(context -> inject(context, headerSetter));
    }

    default void inject(TraceContext context, BiConsumer<String, String> headerSetter) {
        if (context == null || headerSetter == null) {
            return;
        }
        headerSetter.accept(TraceContext.TRACEPARENT, context.traceparent());
        if (context.tracestate() != null) {
            headerSetter.accept(TraceContext.TRACESTATE, context.tracestate());
        }
    }

    /**
     * Extracts a safe, low-cardinality domain error code from a contract exception without
     * exposing raw exception messages or payloads.
     */
    static String errorCodeOf(Throwable error) {
        Throwable cause = unwrapFailure(error);
        if (cause == null) {
            return null;
        }
        String code = null;
        if (cause instanceof ManagedAgentException failure) {
            code = failure.getCode();
        } else if (cause instanceof RuntimeBrokerException failure) {
            code = failure.getCode();
        } else if (cause instanceof ChildWorkspaceException failure) {
            code = failure.code();
        } else if (cause instanceof WorkspaceException failure) {
            code = failure.getCode();
        } else if (cause instanceof HarnessHttpFailure failure) {
            code = failure.getErrorCode();
            if (code == null || code.isBlank()) {
                code = "harness_http_" + failure.getStatusCode();
            }
        } else if (cause instanceof ToolPublicationStorageException failure && failure.getReason() != null) {
            code = failure.getReason().name().toLowerCase(Locale.ROOT);
        }
        if (code == null || code.isBlank()) {
            return null;
        }
        String trimmed = code.trim();
        return trimmed.length() > 128 ? trimmed.substring(0, 128) : trimmed;
    }

    /** Unwraps async wrapper exceptions ({@link CompletionException}, {@link ExecutionException}). */
    static Throwable unwrapFailure(Throwable error) {
        Throwable current = error;
        while ((current instanceof CompletionException || current instanceof ExecutionException)
                && current.getCause() != null) {
            current = current.getCause();
        }
        return current;
    }

    SpanBuilder spanBuilder(String name);

    Runnable wrap(Runnable task);

    <T> Callable<T> wrap(Callable<T> task);

    <T> Supplier<T> wrap(Supplier<T> task);

    /** Runs each task inline, in the context current when this was called. */
    default Executor inCurrentContext() {
        return Runnable::run;
    }

    default ExecutorService wrap(ExecutorService executor) {
        if (executor == null || !isEnabled()) {
            return executor;
        }
        return new TracingExecutorService(this, executor);
    }

    interface SpanBuilder {
        SpanBuilder kind(SpanKind kind);

        SpanBuilder parent(TraceContext remoteParent);

        SpanBuilder root();

        SpanBuilder link(TraceContext linked);

        SpanBuilder attribute(String key, String value);

        SpanBuilder attribute(String key, long value);

        SpanBuilder attribute(String key, boolean value);

        /** Starts the span and activates it on the current thread until {@link SpanScope#close()}. */
        SpanScope start();

        /** Starts the span without activating a thread-local scope, for async completion chains. */
        SpanHandle startDetached();

        /**
         * Runs the work in the span. A failure is recorded by exception type and safe low-cardinality
         * error code only: its message may quote a payload.
         */
        default <T> T call(Function<SpanHandle, T> work) {
            try (SpanScope span = start()) {
                try {
                    return work.apply(span);
                } catch (RuntimeException | Error failure) {
                    span.recordSafeError(failure);
                    throw failure;
                }
            }
        }
    }

    interface Scope extends AutoCloseable {
        @Override
        void close();
    }

    interface SpanHandle {
        SpanHandle setAttribute(String key, String value);

        SpanHandle setAttribute(String key, long value);

        SpanHandle setAttribute(String key, boolean value);

        SpanHandle recordError(Throwable error);

        /**
         * Marks the span as failed using exception class name and safe low-cardinality domain
         * error code only, omitting raw exception messages and stack traces.
         */
        default SpanHandle recordSafeError(Throwable error) {
            Throwable cause = ManagedTracer.unwrapFailure(error);
            if (cause == null) {
                return this;
            }
            SpanHandle handle = setError(cause.getClass().getSimpleName(), null);
            String code = ManagedTracer.errorCodeOf(cause);
            if (code != null) {
                return handle.setAttribute("managed_agent.error_code", code);
            }
            return handle;
        }

        SpanHandle setError(String errorType, String message);

        Optional<TraceContext> traceContext();

        Scope makeCurrent();

        void end();
    }

    interface SpanScope extends SpanHandle, AutoCloseable {
        @Override
        void close();
    }

    final class NoopManagedTracer implements ManagedTracer {
        private static final Scope NOOP_CLOSEABLE = () -> {};
        private static final SpanScope NOOP_SCOPE = new SpanScope() {
            @Override
            public SpanHandle setAttribute(String key, String value) {
                return this;
            }

            @Override
            public SpanHandle setAttribute(String key, long value) {
                return this;
            }

            @Override
            public SpanHandle setAttribute(String key, boolean value) {
                return this;
            }

            @Override
            public SpanHandle recordError(Throwable error) {
                return this;
            }

            @Override
            public SpanHandle setError(String errorType, String message) {
                return this;
            }

            @Override
            public Optional<TraceContext> traceContext() {
                return Optional.empty();
            }

            @Override
            public Scope makeCurrent() {
                return NOOP_CLOSEABLE;
            }

            @Override
            public void end() {
            }

            @Override
            public void close() {
            }
        };

        private static final SpanBuilder NOOP_BUILDER = new SpanBuilder() {
            @Override
            public SpanBuilder kind(SpanKind kind) {
                return this;
            }

            @Override
            public SpanBuilder parent(TraceContext remoteParent) {
                return this;
            }

            @Override
            public SpanBuilder root() {
                return this;
            }

            @Override
            public SpanBuilder link(TraceContext linked) {
                return this;
            }

            @Override
            public SpanBuilder attribute(String key, String value) {
                return this;
            }

            @Override
            public SpanBuilder attribute(String key, long value) {
                return this;
            }

            @Override
            public SpanBuilder attribute(String key, boolean value) {
                return this;
            }

            @Override
            public SpanScope start() {
                return NOOP_SCOPE;
            }

            @Override
            public SpanHandle startDetached() {
                return NOOP_SCOPE;
            }
        };

        @Override
        public boolean isEnabled() {
            return false;
        }

        @Override
        public Optional<TraceContext> currentContext() {
            return Optional.empty();
        }

        @Override
        public SpanBuilder spanBuilder(String name) {
            return NOOP_BUILDER;
        }

        @Override
        public Runnable wrap(Runnable task) {
            return task;
        }

        @Override
        public <T> Callable<T> wrap(Callable<T> task) {
            return task;
        }

        @Override
        public <T> Supplier<T> wrap(Supplier<T> task) {
            return task;
        }
    }

    final class TracingExecutorService implements ExecutorService {
        private final ManagedTracer tracer;
        private final ExecutorService delegate;

        TracingExecutorService(ManagedTracer tracer, ExecutorService delegate) {
            this.tracer = tracer;
            this.delegate = delegate;
        }

        @Override
        public void execute(Runnable command) {
            delegate.execute(tracer.wrap(command));
        }

        @Override
        public void shutdown() {
            delegate.shutdown();
        }

        @Override
        public List<Runnable> shutdownNow() {
            return delegate.shutdownNow();
        }

        @Override
        public boolean isShutdown() {
            return delegate.isShutdown();
        }

        @Override
        public boolean isTerminated() {
            return delegate.isTerminated();
        }

        @Override
        public boolean awaitTermination(long timeout, TimeUnit unit) throws InterruptedException {
            return delegate.awaitTermination(timeout, unit);
        }

        @Override
        public <T> Future<T> submit(Callable<T> task) {
            return delegate.submit(tracer.wrap(task));
        }

        @Override
        public <T> Future<T> submit(Runnable task, T result) {
            return delegate.submit(tracer.wrap(task), result);
        }

        @Override
        public Future<?> submit(Runnable task) {
            return delegate.submit(tracer.wrap(task));
        }

        @Override
        public <T> List<Future<T>> invokeAll(Collection<? extends Callable<T>> tasks)
                throws InterruptedException {
            return delegate.invokeAll(wrapAll(tasks));
        }

        @Override
        public <T> List<Future<T>> invokeAll(Collection<? extends Callable<T>> tasks,
                long timeout, TimeUnit unit) throws InterruptedException {
            return delegate.invokeAll(wrapAll(tasks), timeout, unit);
        }

        @Override
        public <T> T invokeAny(Collection<? extends Callable<T>> tasks)
                throws InterruptedException, ExecutionException {
            return delegate.invokeAny(wrapAll(tasks));
        }

        @Override
        public <T> T invokeAny(Collection<? extends Callable<T>> tasks,
                long timeout, TimeUnit unit)
                throws InterruptedException, ExecutionException, TimeoutException {
            return delegate.invokeAny(wrapAll(tasks), timeout, unit);
        }

        private <T> List<Callable<T>> wrapAll(Collection<? extends Callable<T>> tasks) {
            return tasks.stream().map(tracer::wrap).toList();
        }
    }
}
