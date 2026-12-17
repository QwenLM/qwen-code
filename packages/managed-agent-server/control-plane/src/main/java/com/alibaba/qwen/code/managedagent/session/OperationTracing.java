package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;

final class OperationTracing {
    private OperationTracing() {
    }

    static ManagedTracer.SpanScope startOperationExecute(
            ManagedTracer tracer, OperationRecord op) {
        return tracer.spanBuilder("managed_agent.operation.execute")
                .root()
                .link(op.traceContext())
                .attribute("managed_agent.tenant_id", op.tenantId())
                .attribute("session.id", op.sessionId())
                .attribute("managed_agent.operation_id", op.operationId())
                .attribute("managed_agent.operation_kind", op.kind().name())
                .attribute("managed_agent.attempt", op.attemptCount() + 1L)
                .start();
    }
}
