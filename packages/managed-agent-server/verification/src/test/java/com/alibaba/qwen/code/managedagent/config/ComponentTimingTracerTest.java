package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingGroup;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingSlowCall;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;

class ComponentTimingTracerTest {
    private static final String TRACE_A = "0123456789abcdef0123456789abcdef";
    private static final String SPAN_A = "0123456789abcdef";

    @Test
    void worksStandaloneOverNoopAndPropagatesContextToDetachedAndNestedChildSpans() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        AtomicLong nanos = new AtomicLong(1_000_000_000L);
        Clock clock = Clock.fixed(Instant.ofEpochMilli(1_700_000_000_000L), ZoneOffset.UTC);
        ComponentTimingTracer tracer = new ComponentTimingTracer(
                ManagedTracer.NOOP, collector, clock, nanos::get);
        assertThat(tracer.isEnabled()).isTrue();

        try (var parent = tracer.spanBuilder("managed_agent.runtime.tool_execute")
                .attribute("managed_agent.tenant_id", "tenant-1")
                .start()) {
            // Attributes set after start() must still be inherited by nested child spans.
            parent.setAttribute("session.id", "session-1");
            parent.setAttribute("managed_agent.turn_id", "turn-9");

            var worker = tracer.spanBuilder("managed_agent.runtime.worker_call")
                    .attribute("http.route", "/internal/managed-runtime/v3/executions")
                    .startDetached();
            try (var ignored = worker.makeCurrent()) {
                try (var ssh = tracer.spanBuilder("managed_agent.runtime.ssh.resolve_endpoint").start()) {
                    nanos.addAndGet(TimeUnit.MILLISECONDS.toNanos(18));
                    ssh.setAttribute("managed_agent.runtime.ssh.connection_ms", 12L);
                    ssh.setAttribute("managed_agent.runtime.ssh.forward_ms", 5L);
                }
            }
            nanos.addAndGet(TimeUnit.MILLISECONDS.toNanos(42));
            worker.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 2L);
            worker.setAttribute("managed_agent.runtime.worker_call.dns_ms", 3L);
            worker.setAttribute("managed_agent.runtime.worker_call.connect_ms", 4L);
            worker.setAttribute("managed_agent.runtime.worker_call.tls_ms", 5L);
            worker.setAttribute("managed_agent.runtime.worker_call.response_headers_ms", 10L);
            worker.setAttribute("managed_agent.runtime.worker_call.response_body_ms", 11L);
            worker.setAttribute("managed_agent.runtime.worker_call.outcome", "ok");
            worker.end();
            // Duplicate end() must be idempotent.
            worker.end();
        }

        var snapshot = collector.snapshot("tenant-1", "session-1");
        assertThat(snapshot.recorded()).isTrue();
        assertThat(snapshot.groups()).hasSize(1);
        WebShellComponentTimingGroup group = snapshot.groups().getFirst();
        assertThat(group.id()).isEqualTo("runtime_worker");
        assertThat(group.count()).isEqualTo(2L);
        assertThat(group.errorCount()).isZero();
        assertThat(group.totalMs()).isEqualTo(78L);
        assertThat(group.maxMs()).isEqualTo(60L);
        assertThat(snapshot.slowCalls()).hasSize(2);
        WebShellComponentTimingSlowCall workerCall = snapshot.slowCalls().get(0);
        assertThat(workerCall.spanName()).isEqualTo("managed_agent.runtime.worker_call");
        assertThat(workerCall.turnId()).isEqualTo("turn-9");
        assertThat(workerCall.route()).isEqualTo("/internal/managed-runtime/v3/executions");
        assertThat(workerCall.durationMs()).isEqualTo(60L);
        assertThat(workerCall.phasesMs())
                .containsEntry("prepare_ms", 2L)
                .containsEntry("dns_ms", 3L)
                .containsEntry("connect_ms", 4L)
                .containsEntry("tls_ms", 5L)
                .containsEntry("response_headers_ms", 10L)
                .containsEntry("response_body_ms", 11L);

        WebShellComponentTimingSlowCall sshCall = snapshot.slowCalls().get(1);
        assertThat(sshCall.spanName()).isEqualTo("managed_agent.runtime.ssh.resolve_endpoint");
        assertThat(sshCall.turnId()).isEqualTo("turn-9");
        assertThat(sshCall.durationMs()).isEqualTo(18L);
        assertThat(sshCall.phasesMs())
                .containsEntry("ssh_connection_ms", 12L)
                .containsEntry("ssh_forward_ms", 5L);
    }

    @Test
    void composesOverOtelTracerWithoutAlteringOtelExportsAndCapturesTraceId() {
        SpanRecorder recorder = new SpanRecorder();
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        AtomicLong nanos = new AtomicLong(5_000_000_000L);
        ComponentTimingTracer tracer = new ComponentTimingTracer(
                recorder.tracer, collector, Clock.systemUTC(), nanos::get);

        String traceId;
        try (var dispatch = tracer.spanBuilder("managed_agent.turn.dispatch")
                .attribute("managed_agent.tenant_id", "tenant-otel")
                .attribute("session.id", "session-otel")
                .attribute("managed_agent.turn_id", "turn-otel")
                .start()) {
            traceId = dispatch.traceContext().orElseThrow().traceId();
            try (var claim = tracer.spanBuilder("managed_agent.turn.claim_wait").start()) {
                nanos.addAndGet(TimeUnit.MILLISECONDS.toNanos(25));
                claim.setAttribute("managed_agent.outcome", "claimed");
            }
            try (var provision = tracer.spanBuilder("managed_agent.runtime.provision").start()) {
                nanos.addAndGet(TimeUnit.MILLISECONDS.toNanos(35));
            }
        }

        assertThat(recorder.spans("managed_agent.turn.dispatch")).hasSize(1);
        assertThat(recorder.spans("managed_agent.turn.claim_wait")).hasSize(1);
        assertThat(recorder.spans("managed_agent.runtime.provision")).hasSize(1);

        var snapshot = collector.snapshot("tenant-otel", "session-otel");
        assertThat(snapshot.recorded()).isTrue();
        assertThat(snapshot.slowCalls()).allSatisfy(call -> assertThat(call.traceId()).isEqualTo(traceId));
        var claimCall = snapshot.slowCalls().stream()
                .filter(c -> "managed_agent.turn.claim_wait".equals(c.spanName()))
                .findFirst()
                .orElseThrow();
        assertThat(claimCall.phasesMs()).containsEntry("claim_wait_ms", 25L);
        assertThat(claimCall.outcome()).isEqualTo("claimed");
        var harnessGroup = snapshot.groups().stream()
                .filter(g -> "harness".equals(g.id())).findFirst().orElseThrow();
        assertThat(harnessGroup.errorCount()).isZero();

        var provisionCall = snapshot.slowCalls().stream()
                .filter(c -> "managed_agent.runtime.provision".equals(c.spanName()))
                .findFirst()
                .orElseThrow();
        assertThat(provisionCall.phasesMs()).containsEntry("provision_ms", 35L);
    }

    @Test
    void propagatesContextAcrossThreadsAndClearsWorkerThreadLocalAfterExecution() throws Exception {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);
        ExecutorService raw = Executors.newSingleThreadExecutor();
        ExecutorService wrapped = tracer.wrap(raw);
        try {
            try (var parent = tracer.spanBuilder("managed_agent.turn.dispatch")
                    .attribute("managed_agent.tenant_id", "tenant-async")
                    .attribute("session.id", "session-async")
                    .attribute("managed_agent.turn_id", "turn-async")
                    .start()) {
                wrapped.submit(() -> {
                    try (var child = tracer.spanBuilder("managed_agent.runtime.worker_call").start()) {
                        child.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 4L);
                    }
                }).get(5, TimeUnit.SECONDS);

                tracer.inCurrentContext().execute(() -> {
                    try (var child = tracer.spanBuilder("managed_agent.client_files.relay").start()) {
                        child.setAttribute("managed_agent.outcome", "ok");
                    }
                });
            }

            // Subsequent unwrapped task on the same pool thread must not inherit stale session context.
            raw.submit(() -> {
                try (var orphan = tracer.spanBuilder("managed_agent.runtime.worker_call").start()) {
                    orphan.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 9L);
                }
            }).get(5, TimeUnit.SECONDS);
        } finally {
            wrapped.shutdownNow();
        }

        var snapshot = collector.snapshot("tenant-async", "session-async");
        assertThat(snapshot.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("runtime_worker", "client_files", "event_dispatch");
        var runtimeGroup = snapshot.groups().stream()
                .filter(g -> "runtime_worker".equals(g.id())).findFirst().orElseThrow();
        assertThat(runtimeGroup.count()).isEqualTo(1L);
    }

    @Test
    void wrapSupplierAndCallablePropagateContextAndClearWorkerThreadLocal() throws Exception {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);
        ExecutorService raw = Executors.newSingleThreadExecutor();
        try {
            java.util.function.Supplier<String> wrappedSupplier;
            java.util.concurrent.Callable<String> wrappedCallable;
            try (var parent = tracer.spanBuilder("managed_agent.turn.dispatch")
                    .attribute("managed_agent.tenant_id", "tenant-fn")
                    .attribute("session.id", "session-fn")
                    .attribute("managed_agent.turn_id", "turn-fn")
                    .start()) {
                wrappedSupplier = tracer.wrap((java.util.function.Supplier<String>) () -> {
                    try (var child = tracer.spanBuilder("managed_agent.runtime.worker_call").start()) {
                        child.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 2L);
                    }
                    return "supplied";
                });
                wrappedCallable = tracer.wrap((java.util.concurrent.Callable<String>) () -> {
                    try (var child = tracer.spanBuilder("managed_agent.client_files.relay").start()) {
                        child.setAttribute("managed_agent.outcome", "ok");
                    }
                    return "called";
                });
            }

            assertThat(raw.submit(wrappedSupplier::get).get(5, TimeUnit.SECONDS)).isEqualTo("supplied");
            assertThat(raw.submit(wrappedCallable).get(5, TimeUnit.SECONDS)).isEqualTo("called");

            // Unwrapped work on the same worker thread must not inherit stale session context.
            raw.submit(() -> {
                try (var orphan = tracer.spanBuilder("managed_agent.runtime.worker_call").start()) {
                    orphan.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 7L);
                }
            }).get(5, TimeUnit.SECONDS);
        } finally {
            raw.shutdownNow();
        }

        var snapshot = collector.snapshot("tenant-fn", "session-fn");
        assertThat(snapshot.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("runtime_worker", "client_files", "event_dispatch");
        var runtimeGroup = snapshot.groups().stream()
                .filter(g -> "runtime_worker".equals(g.id())).findFirst().orElseThrow();
        assertThat(runtimeGroup.count()).isEqualTo(1L);
        assertThat(snapshot.slowCalls()).allSatisfy(call -> assertThat(call.turnId()).isEqualTo("turn-fn"));
    }

    @Test
    void rootParentAndTenantBoundaryPreventCrossSessionLeakage() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);

        try (var parent = tracer.spanBuilder("managed_agent.turn.dispatch")
                .attribute("managed_agent.tenant_id", "tenant-a")
                .attribute("session.id", "session-a")
                .attribute("managed_agent.turn_id", "turn-a")
                .start()) {
            // root() severs parent session inheritance.
            try (var isolated = tracer.spanBuilder("managed_agent.runtime.worker_call").root().start()) {
                isolated.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 1L);
            }
            // Explicit remote parent() severs ambient session inheritance.
            TraceContext remoteCtx = TraceContext.parse("00-" + TRACE_A + "-" + SPAN_A + "-01", null);
            try (var remote = tracer.spanBuilder("managed_agent.runtime.worker_call")
                    .parent(remoteCtx)
                    .start()) {
                remote.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 2L);
            }
            // makeCurrent(TraceContext) severs ambient session inheritance.
            try (var attached = tracer.makeCurrent(remoteCtx)) {
                try (var insideAttach = tracer.spanBuilder("managed_agent.runtime.worker_call").start()) {
                    insideAttach.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 3L);
                }
            }
            // Overriding tenant_id must never inherit parent's session_id or turn_id.
            try (var crossTenant = tracer.spanBuilder("managed_agent.runtime.worker_call")
                    .attribute("managed_agent.tenant_id", "tenant-b")
                    .start()) {
                crossTenant.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 4L);
            }
            // Overriding session_id within same tenant must never inherit parent's turn_id.
            try (var siblingSession = tracer.spanBuilder("managed_agent.runtime.worker_call")
                    .attribute("session.id", "session-other")
                    .start()) {
                siblingSession.setAttribute("managed_agent.runtime.worker_call.prepare_ms", 5L);
            }
        }

        var snapA = collector.snapshot("tenant-a", "session-a");
        assertThat(snapA.groups()).extracting(WebShellComponentTimingGroup::id)
                .containsExactly("event_dispatch");
        assertThat(collector.snapshot("tenant-b", "session-a").recorded()).isFalse();
        var snapOther = collector.snapshot("tenant-a", "session-other");
        assertThat(snapOther.recorded()).isTrue();
        assertThat(snapOther.slowCalls().getFirst().turnId()).isNull();
    }

    @Test
    void sanitizesUnsafeRoutesAndOutcomes() {
        SessionComponentTimingCollector collector = new SessionComponentTimingCollector();
        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);

        try (var s = tracer.spanBuilder("managed_agent.harness.exchange")
                .attribute("managed_agent.tenant_id", "t")
                .attribute("session.id", "s")
                .attribute("http.route", "https://secret-host.internal/api?token=abc")
                .attribute("managed_agent.outcome", "raw exception with spaces & secrets")
                .start()) {
            s.setError("harness_timeout", "sensitive detail");
        }
        try (var sock = tracer.spanBuilder("managed_agent.runtime.worker_call")
                .attribute("managed_agent.tenant_id", "t")
                .attribute("session.id", "s")
                .attribute("http.route", "/tmp/ssh-control.sock")
                .start()) {
            sock.setAttribute("managed_agent.runtime.worker_call.outcome", "ok");
        }

        var snap = collector.snapshot("t", "s");
        assertThat(snap.slowCalls()).allSatisfy(call -> assertThat(call.route()).isNull());
        var exchange = snap.slowCalls().stream()
                .filter(c -> "managed_agent.harness.exchange".equals(c.spanName()))
                .findFirst()
                .orElseThrow();
        assertThat(exchange.outcome()).isEqualTo("error");
        assertThat(ComponentTimingTracer.sanitizeRoute("/internal/managed-runtime/v3/executions"))
                .isEqualTo("/internal/managed-runtime/v3/executions");
        assertThat(ComponentTimingTracer.sanitizeRoute("http://host/path")).isNull();
        assertThat(ComponentTimingTracer.sanitizeRoute("/path?token=secret")).isNull();
        assertThat(ComponentTimingTracer.sanitizeRoute("/var/run/docker.sock")).isNull();
    }
}
