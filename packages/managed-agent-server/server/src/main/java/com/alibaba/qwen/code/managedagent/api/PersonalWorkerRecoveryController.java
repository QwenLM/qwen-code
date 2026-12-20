package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRecoveryService;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.ReattachResult;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Public and WebShell recovery confirmation endpoints allowing the owner of a
 * Personal NAT Worker Session to confirm a device restart and unblock a new
 * Runtime generation without silently replaying unknown executions.
 */
@RestController
public class PersonalWorkerRecoveryController {
    private final PersonalWorkerRecoveryService recoveryService;

    public PersonalWorkerRecoveryController(PersonalWorkerRecoveryService recoveryService) {
        this.recoveryService = recoveryService;
    }

    @PostMapping("/v1/agents/sessions/{sessionId}/recovery:confirm-personal-worker-reattach")
    public Map<String, Object> confirmPublic(
            TenantContext tenant, @PathVariable("sessionId") String sessionId) {
        return toView(
                recoveryService.confirmReattach(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PostMapping("/api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach")
    public Map<String, Object> confirmWebShell(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        String sessionId = body != null && body.get("sessionId") instanceof String s ? s : null;
        return toView(
                recoveryService.confirmReattach(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    private static Map<String, Object> toView(ReattachResult result) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("sessionId", result.sessionId());
        out.put("workspaceId", result.workspaceId());
        out.put("nodeId", result.nodeId());
        out.put("recovered", result.recovered());
        out.put("state", result.state());
        out.put("releasedBindings", result.releasedBindings());
        return out;
    }
}
