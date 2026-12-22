package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.RelayRow;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.TurnLine;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;

/** Reads the same launch identity for relay binding and parent-close reconciliation. */
public record ChildDispatchEvidence(TurnLine turn, RuntimeBindingRecord binding) {
    public static ChildDispatchEvidence read(ChildResultRelayStore store, RuntimeBrokerOperations broker,
            String tenant, String parent, String run, String creationKey, String child, boolean historical) {
        var admission = store.bootstrapAdmission(tenant, parent, run, creationKey, child);
        if (admission == null) {
            return new ChildDispatchEvidence(null, null);
        }
        var receipt = store.dispatchRuntime(tenant, child, admission.promptId());
        RuntimeBindingRecord binding = null;
        if (broker != null && receipt != null) {
            // Once this running prompt acknowledges its Runtime, a later withdrawal of the
            // coordinator's submission mark cannot turn the dispatch into a non-start.
            binding = broker.recordedChildDispatchBinding(tenant, receipt.bindingId(), receipt.generation());
            if (binding != null && !historical && binding.getState() != RuntimeBindingRecord.State.READY) {
                binding = null;
            }
        } else if (broker != null) {
            binding = broker.findChildDispatchBinding(tenant, child, admission.promptId(), admission.turn().dispatched(),
                    historical, admission.soleTurn());
        }
        if (binding != null) {
            var scope = binding.getRequest().getScope();
            if (receipt == null && admission.soleTurn() && "session".equals(scope.getIsolationClass())) {
                // A later Turn could have warmed this private binding during the Broker lookup.
                var current = store.bootstrapAdmission(tenant, parent, run, creationKey, child);
                if (current == null || !current.soleTurn() || !current.promptId().equals(admission.promptId())) {
                    return new ChildDispatchEvidence(admission.turn(), null);
                }
            }
            if (!scope.getWorkspaceId().equals(admission.workspaceId())
                    || !scope.getWorkspaceGeneration().equals(Long.toString(admission.workspaceGeneration()))) {
                throw new IllegalStateException("Child Turn Runtime belongs to a different Workspace generation");
            }
        }
        return new ChildDispatchEvidence(admission.turn(), binding);
    }

    static TurnLine originalTurn(ChildResultRelayStore store, RelayRow row, String child) {
        var admission = store.bootstrapAdmission(row.tenantId(), row.parentSessionId(), row.childRunId(),
                row.creationKey(), child);
        return admission == null ? null : admission.turn();
    }
}
