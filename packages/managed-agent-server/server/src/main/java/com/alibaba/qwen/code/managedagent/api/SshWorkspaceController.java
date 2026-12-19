package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore.Operation;
import com.alibaba.qwen.code.managedagent.workspace.ComputeNodeRegistry;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService.Directory;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService.NodePage;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService.NodeSummary;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/api/agent/web-shell/v1")
public class SshWorkspaceController {
    private final SshWorkspaceService service;

    public SshWorkspaceController(SshWorkspaceService service) {
        this.service = service;
    }

    @PostMapping("/runtime-nodes/query")
    public ResponseEntity<NodePage> nodes(TenantContext tenant) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.list(tenant.tenantId(), tenant.requireActorId()));
    }

    @PostMapping("/runtime-nodes/register")
    public ResponseEntity<NodeSummary> registerNode(
            TenantContext tenant, @Valid @RequestBody NodeRegisterRequest request) {
        var command = new ComputeNodeRegistry.RegisterCommand(
                request.nodeId(), request.displayName(), request.sshHost(),
                request.nodeExecutable(), request.qwenEntry(), request.stateDirectory(),
                request.allowedRoots(), request.maxSessions(), request.maxConcurrentTurns(),
                request.publicationPort(), request.qwenVersion(), request.labels());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.registerNode(tenant.tenantId(), tenant.requireActorId(), command));
    }

    @PostMapping("/runtime-nodes/update")
    public ResponseEntity<NodeSummary> updateNode(
            TenantContext tenant, @Valid @RequestBody NodeUpdateRequest request) {
        var command = new ComputeNodeRegistry.UpdateCommand(
                request.nodeId(), request.displayName(), request.status(),
                request.maxSessions(), request.maxConcurrentTurns(),
                request.allowedRoots(), request.labels());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.updateNode(tenant.tenantId(), tenant.requireActorId(), command));
    }

    @PostMapping("/runtime-nodes/probe")
    public ResponseEntity<NodeSummary> probeNode(
            TenantContext tenant, @Valid @RequestBody NodeTargetRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.probeNode(tenant.tenantId(), tenant.requireActorId(), request.nodeId()));
    }

    @PostMapping("/runtime-nodes/remove")
    public ResponseEntity<NodeRemoved> removeNode(
            TenantContext tenant, @Valid @RequestBody NodeTargetRequest request) {
        service.removeNode(tenant.tenantId(), tenant.requireActorId(), request.nodeId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new NodeRemoved(request.nodeId(), true));
    }

    @PostMapping("/workspaces/check-directory")
    public ResponseEntity<Directory> check(TenantContext tenant, @Valid @RequestBody DirectoryRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.check(
                tenant.tenantId(), tenant.requireActorId(), request.nodeId(), request.path()));
    }

    @PostMapping("/workspaces/register")
    public ResponseEntity<Operation> create(TenantContext tenant, @Valid @RequestBody CreateRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return ResponseEntity.accepted().cacheControl(CacheControl.noStore()).body(service.create(
                tenant.tenantId(), tenant.requireActorId(), request.nodeId(), request.path(),
                request.displayName(), request.idempotencyKey()));
    }

    @PostMapping("/workspaces/operations/get")
    public ResponseEntity<Operation> operation(TenantContext tenant, @Valid @RequestBody OperationRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.get(
                tenant.tenantId(), tenant.requireActorId(), request.operationId()));
    }

    public record NodeRegisterRequest(
            @NotBlank @Size(max = 64) String nodeId,
            @Size(max = 128) String displayName,
            @NotBlank @Size(max = 255) String sshHost,
            @NotBlank @Size(max = 512) String nodeExecutable,
            @NotBlank @Size(max = 512) String qwenEntry,
            @NotBlank @Size(max = 512) String stateDirectory,
            @NotEmpty List<@NotBlank @Size(max = 512) String> allowedRoots,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            Integer publicationPort,
            @Size(max = 64) String qwenVersion,
            Map<String, String> labels) {
    }

    public record NodeUpdateRequest(
            @NotBlank @Size(max = 64) String nodeId,
            @Size(max = 128) String displayName,
            @Size(max = 16) String status,
            Integer maxSessions,
            Integer maxConcurrentTurns,
            List<@NotBlank @Size(max = 512) String> allowedRoots,
            Map<String, String> labels) {
    }

    public record NodeTargetRequest(@NotBlank @Size(max = 64) String nodeId) {
    }

    public record NodeRemoved(String nodeId, boolean removed) {
    }

    public record DirectoryRequest(@NotBlank @Size(max = 128) String nodeId,
            @NotBlank @Size(max = 512) String path) {
    }

    public record CreateRequest(@NotBlank @Size(max = 128) String nodeId,
            @NotBlank @Size(max = 512) String path, @NotBlank @Size(max = 512) String displayName,
            @NotBlank @Size(max = 512) String idempotencyKey, @Size(max = 128) String requestId) {
    }

    public record OperationRequest(@NotBlank @Size(max = 128) String operationId) {
    }
}
