package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollmentTokenResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingSession;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService.DirectoryProbeResult;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository.RegisteredPersonalWorkspace;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Public API for managing a user's Personal NAT Workers ({@code /v1/agents/personal-workers/**}). */
@RestController
@RequestMapping("/v1/agents/personal-workers")
public class PersonalWorkerController {
    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerWorkspaceService workspaceService;

    public PersonalWorkerController(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerWorkspaceService workspaceService) {
        this.nodeService = nodeService;
        this.workspaceService = workspaceService;
    }

    @GetMapping
    public Map<String, Object> listNodes(
            TenantContext tenant,
            @RequestParam(name = "includeRevoked", defaultValue = "false") boolean includeRevoked) {
        List<Map<String, Object>> nodes =
                nodeService.listNodes(tenant.tenantId(), tenant.actorId(), includeRevoked).stream()
                        .map(PersonalWorkerController::toNodeView)
                        .toList();
        return Map.of("nodes", nodes);
    }

    @GetMapping("/{nodeId}")
    public Map<String, Object> getNode(TenantContext tenant, @PathVariable("nodeId") String nodeId) {
        return toNodeView(nodeService.requireOwnedNode(tenant.tenantId(), tenant.actorId(), nodeId));
    }

    @PatchMapping("/{nodeId}")
    public Map<String, Object> renameNode(
            TenantContext tenant,
            @PathVariable("nodeId") String nodeId,
            @RequestBody(required = false) Map<String, Object> body) {
        String displayName = body != null && body.get("displayName") instanceof String s ? s : null;
        return toNodeView(
                nodeService.renameNode(tenant.tenantId(), tenant.actorId(), nodeId, displayName));
    }

    @DeleteMapping("/{nodeId}")
    public Map<String, Object> revokeNode(
            TenantContext tenant, @PathVariable("nodeId") String nodeId) {
        return toNodeView(nodeService.revokeNode(tenant.tenantId(), tenant.actorId(), nodeId));
    }

    @PostMapping("/pairings/approve")
    public Map<String, Object> approvePairing(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        String userCode = body != null && body.get("userCode") instanceof String s ? s : null;
        String displayName = body != null && body.get("displayName") instanceof String s ? s : null;
        PairingSession approved =
                nodeService.approvePairing(
                        tenant.tenantId(), tenant.actorId(), userCode, displayName);
        return toPairingView(approved);
    }

    @PostMapping("/pairings/deny")
    public Map<String, Object> denyPairing(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        String userCode = body != null && body.get("userCode") instanceof String s ? s : null;
        nodeService.denyPairing(tenant.tenantId(), tenant.actorId(), userCode);
        return Map.of("status", "denied");
    }

    @PostMapping("/enrollment-tokens")
    public Map<String, Object> createEnrollmentToken(
            TenantContext tenant, @RequestBody(required = false) Map<String, Object> body) {
        String displayName = body != null && body.get("displayName") instanceof String s ? s : null;
        EnrollmentTokenResult issued =
                nodeService.createEnrollmentToken(tenant.tenantId(), tenant.actorId(), displayName);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pairingId", issued.pairingId());
        out.put("enrollmentToken", issued.enrollmentToken());
        out.put("displayName", issued.displayName());
        out.put("expiresAt", issued.expiresAt());
        return out;
    }

    @PostMapping("/{nodeId}/check-directory")
    public Map<String, Object> checkDirectory(
            TenantContext tenant,
            @PathVariable("nodeId") String nodeId,
            @RequestBody(required = false) Map<String, Object> body) {
        String path = body != null && body.get("path") instanceof String s ? s : null;
        return toProbeView(
                workspaceService.checkDirectory(tenant.tenantId(), tenant.actorId(), nodeId, path));
    }

    @PostMapping("/{nodeId}/workspaces")
    public Map<String, Object> registerWorkspace(
            TenantContext tenant,
            @PathVariable("nodeId") String nodeId,
            @RequestHeader(name = "Idempotency-Key", required = false) String idempotencyKey,
            @RequestBody(required = false) Map<String, Object> body) {
        String path = body != null && body.get("path") instanceof String s ? s : null;
        String displayName = body != null && body.get("displayName") instanceof String s ? s : null;
        RegisteredPersonalWorkspace registered =
                workspaceService.registerWorkspace(
                        tenant.tenantId(),
                        tenant.actorId(),
                        nodeId,
                        path,
                        displayName,
                        idempotencyKey);
        return toWorkspaceView(registered);
    }

    static Map<String, Object> toNodeView(WorkerNode node) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("nodeId", node.nodeId());
        out.put("displayName", node.displayName());
        out.put("state", node.state());
        out.put("onlineState", node.onlineState());
        out.put("protocolVersion", node.protocolVersion());
        out.put("clientVersion", node.clientVersion());
        out.put("platform", node.platform());
        if (node.agentBootId() != null) {
            out.put("agentBootId", node.agentBootId());
        }
        if (node.hostBootId() != null) {
            out.put("hostBootId", node.hostBootId());
        }
        out.put("capabilities", node.capabilities());
        out.put("allowedRoots", node.allowedRoots());
        out.put("connectedAt", node.connectedAt());
        out.put("lastHeartbeatAt", node.lastHeartbeatAt());
        out.put("revokedAt", node.revokedAt());
        out.put("createdAt", node.createdAt());
        return out;
    }

    static Map<String, Object> toPairingView(PairingSession session) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pairingId", session.pairingId());
        out.put("displayName", session.displayName());
        out.put("platform", session.platform());
        out.put("clientVersion", session.clientVersion());
        out.put("state", session.state());
        out.put("expiresAt", session.expiresAt());
        return out;
    }

    static Map<String, Object> toProbeView(DirectoryProbeResult probe) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("exists", probe.exists());
        out.put("isDirectory", probe.isDirectory());
        out.put("allowed", probe.allowed());
        if (probe.canonicalPath() != null) {
            out.put("canonicalPath", probe.canonicalPath());
        }
        if (probe.reason() != null) {
            out.put("reason", probe.reason());
        }
        return out;
    }

    static Map<String, Object> toWorkspaceView(RegisteredPersonalWorkspace ws) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("workspaceId", ws.workspaceId());
        out.put("storageId", ws.storageId());
        out.put("nodeId", ws.nodeId());
        out.put("canonicalRoot", ws.canonicalRoot());
        out.put("displayName", ws.displayName());
        out.put("created", ws.created());
        return out;
    }
}
