package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;

import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.function.BiConsumer;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

/** Brackets Runtime Broker lifecycle operations with their spans. */
final class RuntimeProvisionTracing {
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile ManagedMetrics metrics = ManagedMetrics.NOOP;
    private volatile boolean phaseTimingsPersistenceEnabled = true;

    void configureTracer(ManagedTracer value, RuntimeProvisioner provisioner) {
        ManagedTracer resolved = value == null ? ManagedTracer.NOOP : value;
        this.tracer = resolved;
        if (provisioner != null) {
            provisioner.configureTracer(resolved);
        }
    }

    void configureMetrics(ManagedMetrics value) {
        this.metrics = value == null ? ManagedMetrics.NOOP : value;
    }

    void configurePhaseTimingsPersistence(boolean enabled) {
        this.phaseTimingsPersistenceEnabled = enabled;
    }

    boolean isPhaseTimingsPersistenceEnabled() {
        return phaseTimingsPersistenceEnabled;
    }

    ManagedTracer tracer() {
        return tracer;
    }

    <T> CompletionStage<T> trace(RuntimeBindingRecord record, RuntimeProvisionRequest request,
            Supplier<CompletionStage<T>> provision) {
        long startedAt = System.nanoTime();
        String rawKind = request.getProvisionerKind();
        String provisionerKind = rawKind == null || rawKind.isBlank() ? "unknown" : rawKind;
        Executor inParent = tracer.inCurrentContext();
        ManagedTracer.SpanHandle span = bindingSpan("managed_agent.runtime.provision", record, request)
                .startDetached();
        return run(span, inParent, provision, (ignored, error) -> {
            if (error != null) {
                span.recordSafeError(error);
            }
            metrics.recordRuntimeProvision(provisionerKind, error == null ? "ok" : "error",
                    Math.max(0L, System.nanoTime() - startedAt));
        });
    }

    <T> CompletionStage<T> traceLifecycle(String name, RuntimeBindingRecord record,
            Supplier<CompletionStage<T>> work) {
        Executor inParent = tracer.inCurrentContext();
        ManagedTracer.SpanHandle span = bindingSpan(name, record, record.getRequest())
                .startDetached();
        return run(span, inParent, work, (ignored, error) -> {
            if (error != null) {
                span.recordSafeError(error);
            }
        });
    }

    CompletionStage<Boolean> traceMcpReclaim(RuntimeBindingRecord binding, RuntimeSession session,
            Supplier<CompletionStage<Boolean>> work) {
        Executor inCaller = tracer.inCurrentContext();
        ManagedTracer.SpanHandle span = bindingSpan("managed_agent.runtime.mcp_reclaim",
                binding, binding.getRequest())
                .root()
                .attribute("session.id", session.getHarnessSessionId())
                .startDetached();
        return run(span, inCaller, work, (reclaimed, error) -> {
            if (error != null) {
                span.recordSafeError(error);
            } else {
                span.setAttribute("managed_agent.runtime.reclaimed", Boolean.TRUE.equals(reclaimed));
            }
        });
    }

    private <T> CompletionStage<T> run(ManagedTracer.SpanHandle span, Executor inParent,
            Supplier<CompletionStage<T>> work, BiConsumer<T, Throwable> onComplete) {
        CompletionStage<T> stage;
        try (var ignored = span.makeCurrent()) {
            stage = safeStage(work);
        }
        return stage.whenCompleteAsync((value, error) -> {
            try {
                onComplete.accept(value, error);
            } finally {
                span.end();
            }
        }, inParent);
    }

    private ManagedTracer.SpanBuilder bindingSpan(String name, RuntimeBindingRecord record,
            RuntimeProvisionRequest request) {
        return tracer.spanBuilder(name)
                .attribute("managed_agent.runtime.provisioner", request.getProvisionerKind())
                .attribute("managed_agent.runtime.binding_id", record.getBindingId())
                .attribute("managed_agent.runtime.isolation_class", request.getScope().getIsolationClass())
                .attribute("managed_agent.runtime.generation", record.getGeneration());
    }
}
