package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalResources;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.lang.Nullable;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

@RestController
@Profile("managed-local")
@RequestMapping("/internal/managed-ops/v1/resources")
public class ManagedLocalResourcesController {
    private final RuntimeProviderRegistry providers = new RuntimeProviderRegistry();
    private final ManagedAgentSettings settings;
    private final ManagedLocalResources resources;
    private final String tenantId;
    private final RuntimeBrokerService broker;

    public ManagedLocalResourcesController(ManagedAgentSettings settings, ManagedLocalResources resources,
            @Nullable RuntimeBrokerService broker, @Value("${QWEN_MANAGED_AGENT_LOCAL_TENANT_ID:}") String tenantId) {
        this.settings = settings;
        this.resources = resources;
        this.tenantId = tenantId;
        this.broker = broker;
        if (broker != null) {
            var exclusive = providers.require("local-process").processLookup(settings);
            broker.configureExclusiveWorkerCheck((request, handle) -> exclusive.apply(request, handle) != null);
        }
    }

    @GetMapping
    public ResponseEntity<Map<String, Object>> inventory(
            @RequestHeader(value = "Authorization", required = false) String authorization) {
        authenticate(authorization);
        var items = resources.inventory(tenantId, providers.require("local-process").processLookup(settings));
        for (var item : items) {
            if (item.containsKey("pid") && "unknown".equals(item.get("state"))
                    && checkBinding((String) item.get("id"), false)) {
                item.put("state", "idle");
            }
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("items", items));
    }

    @PostMapping("/release")
    public ResponseEntity<Map<String, Object>> release(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestBody Map<String, Object> body) {
        authenticate(authorization);
        if (!(body.get("ids") instanceof List<?> ids) || ids.isEmpty()
                || ids.stream().anyMatch(id -> !(id instanceof String value) || value.isBlank())) {
            throw new ManagedAgentException(400, "invalid_resources", "Expected a list of resource IDs.");
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(Map.of("results", ids.stream().distinct().map(id -> Map.of("id", id,
                        "released", checkBinding((String) id, true))).toList()));
    }

    private boolean checkBinding(String id, boolean release) {
        int separator = id.lastIndexOf(':');
        if (broker == null || separator <= 0) {
            return false;
        }
        try {
            String binding = id.substring(0, separator);
            long generation = Long.parseLong(id.substring(separator + 1));
            return release ? broker.releaseIdleBinding(tenantId, binding, generation).toCompletableFuture().join()
                    : broker.isIdleBinding(tenantId, binding, generation);
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private void authenticate(String authorization) {
        ManagedOpsStatusController.authenticate(settings, authorization);
        if (tenantId.isBlank()) {
            throw new ManagedAgentException(403, "managed_ops_refused", "Managed ops access was refused.");
        }
    }
}
