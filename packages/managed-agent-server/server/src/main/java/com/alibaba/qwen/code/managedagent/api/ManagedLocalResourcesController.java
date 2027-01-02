package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalResources;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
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

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

@RestController
@Profile("managed-local")
@RequestMapping("/internal/managed-ops/v1/resources")
public class ManagedLocalResourcesController {
    // Leave time to return partial results before the front door's 60-second timeout.
    private static final long RELEASE_BUDGET_NANOS = TimeUnit.SECONDS.toNanos(50);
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
    }

    @GetMapping
    public ResponseEntity<Map<String, Object>> inventory(
            @RequestHeader(value = "Authorization", required = false) String authorization) {
        authenticate(authorization);
        var items = resources.inventory(tenantId,
                broker == null ? (request, handle) -> null : broker::registeredLocalPid);
        for (var item : items) {
            boolean external = Boolean.TRUE.equals(item.get("external"));
            if ((item.containsKey("pid") || external) && "unknown".equals(item.get("state"))
                    && isIdle((String) item.get("id"))) {
                if (external) {
                    item.put("canReleaseExternal", true);
                } else {
                    item.put("state", "idle");
                }
            }
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("items", items));
    }

    boolean supportsPersonalFilesDrain() {
        return broker != null && !tenantId.isBlank();
    }

    @PostMapping("/drain-personal-files")
    public ResponseEntity<Map<String, Boolean>> drainPersonalFiles(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestBody Map<String, Object> body) {
        authenticate(authorization);
        if (body.size() != 3 || !(body.get("storageId") instanceof String storage) || storage.isBlank()
                || !(body.get("leaseId") instanceof String lease) || lease.isBlank()
                || !(body.get("runtimeInstanceId") instanceof String runtime) || runtime.isBlank()) {
            throw new ManagedAgentException(400, "invalid_resources", "Expected a personal worker lease identity.");
        }
        try {
            boolean released = broker != null && broker.drainPersonalFiles(tenantId, storage, lease, runtime)
                    .toCompletableFuture().get(8, TimeUnit.SECONDS);
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("released", released));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new ManagedAgentException(503, "personal_drain_interrupted", "Personal worker drain was interrupted.");
        } catch (TimeoutException timeout) {
            throw new ManagedAgentException(504, "personal_drain_timeout", "Personal worker drain timed out.");
        } catch (ExecutionException failure) {
            if (failure.getCause() instanceof RuntimeBrokerException cause) {
                throw cause;
            }
            throw new ManagedAgentException(503, "personal_drain_failed", "Personal worker drain failed.", failure);
        }
    }

    @PostMapping("/release")
    public ResponseEntity<Map<String, Object>> release(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestBody Map<String, Object> body) {
        authenticate(authorization);
        if (!(body.get("ids") instanceof List<?> ids) || ids.isEmpty() || ids.size() > 1024
                || ids.stream().anyMatch(id -> !(id instanceof String value) || value.isBlank())
                || new HashSet<>(ids).size() != ids.size()) {
            throw new ManagedAgentException(400, "invalid_resources", "Expected 1 to 1024 distinct resource IDs.");
        }
        if (ids.size() > 1 && ids.stream().anyMatch(id -> ((String) id).startsWith("external/"))) {
            throw new ManagedAgentException(400, "invalid_resources", "Release external runtimes individually.");
        }
        long deadline = System.nanoTime() + RELEASE_BUDGET_NANOS;
        List<Map<String, Object>> results = new ArrayList<>();
        for (Object id : ids) {
            if (deadline - System.nanoTime() <= 0) {
                break;
            }
            try {
                Target target = Target.parse((String) id);
                boolean released = broker != null
                        && broker.releaseIdleBinding(tenantId, target.binding(), target.generation())
                        .toCompletableFuture().get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
                results.add(Map.of("id", id, "released", released));
            } catch (TimeoutException timeout) {
                // The in-flight drain can still finish. Missing outcomes are unknown to the caller.
                break;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            } catch (RuntimeException | ExecutionException unavailable) {
                results.add(Map.of("id", id, "released", false));
            }
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("results", results));
    }

    private boolean isIdle(String id) {
        try {
            Target target = Target.parse(id);
            return broker != null && broker.isIdleBinding(tenantId, target.binding(), target.generation());
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private record Target(String binding, long generation) {
        static Target parse(String id) {
            int separator = id.lastIndexOf(':');
            if (separator <= 0) {
                throw new IllegalArgumentException("Missing binding or generation");
            }
            return new Target(id.substring(0, separator), Long.parseLong(id.substring(separator + 1)));
        }
    }

    private void authenticate(String authorization) {
        ManagedOpsStatusController.authenticate(settings, authorization);
        if (tenantId.isBlank()) {
            throw new ManagedAgentException(403, "managed_ops_refused", "Managed ops access was refused.");
        }
    }
}
