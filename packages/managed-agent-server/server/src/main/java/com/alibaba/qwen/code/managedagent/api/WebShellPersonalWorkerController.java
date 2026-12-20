package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollmentTokenResult;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Web Shell RPC surface for Personal NAT Workers ({@code /api/agent/web-shell/v1/personal-workers/**}). */
@RestController
@RequestMapping("/api/agent/web-shell/v1/personal-workers")
public class WebShellPersonalWorkerController {
    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerWorkspaceService workspaceService;

    public WebShellPersonalWorkerController(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerWorkspaceService workspaceService) {
        this.nodeService = nodeService;
        this.workspaceService = workspaceService;
    }

    @PostMapping("/list")
    public Map<String, Object> list(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        boolean includeRevoked = body != null && Boolean.TRUE.equals(body.get("includeRevoked"));
        List<Map<String, Object>> nodes =
                nodeService.listNodes(tenant.tenantId(), tenant.actorId(), includeRevoked).stream()
                        .map(PersonalWorkerController::toNodeView)
                        .toList();
        return Map.of("nodes", nodes);
    }

    @PostMapping("/get")
    public Map<String, Object> get(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toNodeView(
                nodeService.requireOwnedNode(
                        tenant.tenantId(), tenant.actorId(), str(body, "nodeId")));
    }

    @PostMapping("/update")
    public Map<String, Object> update(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toNodeView(
                nodeService.renameNode(
                        tenant.tenantId(),
                        tenant.actorId(),
                        str(body, "nodeId"),
                        str(body, "displayName")));
    }

    @PostMapping("/revoke")
    public Map<String, Object> revoke(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toNodeView(
                nodeService.revokeNode(
                        tenant.tenantId(), tenant.actorId(), str(body, "nodeId")));
    }

    @PostMapping("/pairings/approve")
    public Map<String, Object> approvePairing(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toPairingView(
                nodeService.approvePairing(
                        tenant.tenantId(),
                        tenant.actorId(),
                        str(body, "userCode"),
                        str(body, "displayName")));
    }

    @PostMapping("/pairings/deny")
    public Map<String, Object> denyPairing(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        nodeService.denyPairing(tenant.tenantId(), tenant.actorId(), str(body, "userCode"));
        return Map.of("status", "denied");
    }

    @PostMapping("/enrollment-tokens/create")
    public Map<String, Object> createEnrollmentToken(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        EnrollmentTokenResult issued =
                nodeService.createEnrollmentToken(
                        tenant.tenantId(), tenant.actorId(), str(body, "displayName"));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pairingId", issued.pairingId());
        out.put("enrollmentToken", issued.enrollmentToken());
        out.put("displayName", issued.displayName());
        out.put("expiresAt", issued.expiresAt());
        return out;
    }

    @PostMapping("/check-directory")
    public Map<String, Object> checkDirectory(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toProbeView(
                workspaceService.checkDirectory(
                        tenant.tenantId(),
                        tenant.actorId(),
                        str(body, "nodeId"),
                        str(body, "path")));
    }

    @PostMapping("/workspaces/register")
    public Map<String, Object> registerWorkspace(
            TenantContext tenant,
            @RequestHeader(name = "Idempotency-Key", required = false) String idempotencyKey,
            @RequestBody(required = false) Map<String, Object> body) {
        return PersonalWorkerController.toWorkspaceView(
                workspaceService.registerWorkspace(
                        tenant.tenantId(),
                        tenant.actorId(),
                        str(body, "nodeId"),
                        str(body, "path"),
                        str(body, "displayName"),
                        idempotencyKey));
    }

    private static String str(Map<String, Object> body, String key) {
        return body != null && body.get(key) instanceof String s ? s : null;
    }
}
