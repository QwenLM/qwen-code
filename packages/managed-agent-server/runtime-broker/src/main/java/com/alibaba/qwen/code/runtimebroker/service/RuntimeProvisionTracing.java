package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;

import java.util.concurrent.CompletionStage;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/** Brackets one Runtime provisioning attempt with its span. */
final class RuntimeProvisionTracing {
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    ManagedTracer tracer() {
        return tracer;
    }

    <T> CompletionStage<T> trace(RuntimeBindingRecord record, RuntimeProvisionRequest request,
            Supplier<CompletionStage<T>> provision) {
        ManagedTracer.SpanHandle span = tracer.spanBuilder("managed_agent.runtime.provision")
                .attribute("managed_agent.runtime.provisioner", request.getProvisionerKind())
                .attribute("managed_agent.runtime.binding_id", record.getBindingId())
                .attribute("managed_agent.runtime.isolation_class", request.getScope().getIsolationClass())
                .attribute("managed_agent.runtime.generation", record.getGeneration())
                .startDetached();
        CompletionStage<T> stage;
        try (var ignored = span.makeCurrent()) {
            stage = safeStage(provision);
        }
        return stage.whenComplete((context, error) -> {
            if (error != null) {
                span.recordError(unwrap(error));
            }
            span.end();
        });
    }
}
