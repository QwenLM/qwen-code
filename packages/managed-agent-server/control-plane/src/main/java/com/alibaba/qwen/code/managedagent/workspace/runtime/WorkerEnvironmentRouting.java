package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

@Component
public final class WorkerEnvironmentRouting {
    /** Only sanitized labels from a live observation of this exact lease; null if not proven. */
    public interface Source {
        Map<String, ?> observe(RuntimeBindingRecord binding);
    }

    private final ObjectProvider<RuntimeBrokerOperations> brokers;
    private final ObjectProvider<Source> sources;

    public WorkerEnvironmentRouting(ObjectProvider<RuntimeBrokerOperations> brokers, ObjectProvider<Source> sources) {
        this.brokers = brokers;
        this.sources = sources;
    }

    public Map<String, String> detail(SessionRecord session) {
        var workspace = session.workspace();
        if (workspace == null || session.deletedAt() != null || !"ACTIVE".equals(session.status())
                || !session.tenantId().equals(workspace.getTenantId())) {
            return Map.of();
        }
        return project(session.tenantId(), session.sessionId(), session, null);
    }

    public Map<String, String> warmed(String sessionId, RuntimeBindingRecord binding) {
        return project(binding.getRequest().getScope().getTenantId(), sessionId, null, binding);
    }

    private Map<String, String> project(String tenant, String sessionId, SessionRecord session,
            RuntimeBindingRecord warmed) {
        var source = sources.getIfAvailable();
        if (source == null) {
            return Map.of();
        }
        var broker = brokers.getIfAvailable();
        if (broker == null) {
            return Map.of();
        }
        try {
            var binding = warmed != null ? warmed : broker.findBindingForHarnessSession(tenant, sessionId)
                    .toCompletableFuture().join();
            if (!ready(binding)) {
                return Map.of();
            }
            var request = binding.getRequest();
            var scope = request.getScope();
            if (!tenant.equals(scope.getTenantId()) || !sessionId.equals(request.getIsolationKey())
                    && !HarnessOwnership.sharesRuntimeSessions(request)) {
                return Map.of();
            }
            if (session != null) {
                var workspace = session.workspace();
                if (!workspace.getWorkspaceId().equals(scope.getWorkspaceId())
                        || !Long.toString(workspace.getWorkspaceGeneration()).equals(scope.getWorkspaceGeneration())
                        || !workspace.getStorageId().equals(request.getStorageId())) {
                    return Map.of();
                }
            }
            var labels = wire(source.observe(binding));
            if (!labels.isEmpty()) {
                var current = broker.findBindingForHarnessSession(tenant, sessionId).toCompletableFuture().join();
                if (ready(current) && binding.sameIdentity(current) && binding.hasSameLease(current.getLease())) {
                    return labels;
                }
            }
        } catch (RuntimeException unavailable) {
            // Optional observation must not fail a successful warm or a readable Session.
            return Map.of();
        }
        return Map.of();
    }

    private static boolean ready(RuntimeBindingRecord binding) {
        return binding != null && binding.getState() == RuntimeBindingRecord.State.READY
                && binding.getLease() != null && !binding.isDrainRequested();
    }

    private static Map<String, String> wire(Map<String, ?> observation) {
        if (observation == null || !(observation.get("platform") instanceof String platform)
                || !(observation.get("arch") instanceof String arch)
                || !platform.matches("[a-zA-Z0-9_-]{1,32}") || !arch.matches("[a-zA-Z0-9_-]{1,32}")) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        result.put("platform", platform);
        result.put("arch", arch);
        for (String key : new String[] {"osVersion", "shell", "executionEnvironment"}) {
            if (observation.get(key) instanceof String value
                    && value.matches("osVersion".equals(key)
                            ? "[A-Za-z_]{1,32} [0-9][A-Za-z0-9._+-]{0,95}" : "[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}")) {
                result.put(key, value);
            }
        }
        return Map.copyOf(result);
    }
}
