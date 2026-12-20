package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore.Member;
import com.alibaba.qwen.code.managedagent.workspace.PlacementScheduler;
import com.alibaba.qwen.code.managedagent.workspace.PlacementScheduler.PlacementDecision;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/agent/web-shell/v1/workspace-pools")
public class WorkspacePoolController {
    private final PlacementScheduler scheduler;

    public WorkspacePoolController(PlacementScheduler scheduler) {
        this.scheduler = scheduler;
    }

    @PostMapping("/query")
    public ResponseEntity<PoolMemberPage> list(
            TenantContext tenant, @Valid @RequestBody PoolTargetRequest request) {
        List<Member> members = scheduler.listMembers(
                tenant.tenantId(), tenant.requireActorId(), request.poolWorkspaceId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new PoolMemberPage(request.poolWorkspaceId(), members));
    }

    @PostMapping("/bind")
    public ResponseEntity<Member> bind(
            TenantContext tenant, @Valid @RequestBody PoolBindRequest request) {
        Member bound = scheduler.bindMember(
                tenant.tenantId(), tenant.requireActorId(),
                new PlacementScheduler.BindCommand(
                        request.poolWorkspaceId(),
                        request.nodeId(),
                        request.memberWorkspaceId(),
                        request.repoUrl(),
                        request.priorityWeight()));
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(bound);
    }

    @PostMapping("/unbind")
    public ResponseEntity<PoolUnbound> unbind(
            TenantContext tenant, @Valid @RequestBody PoolUnbindRequest request) {
        scheduler.unbindMember(
                tenant.tenantId(), tenant.requireActorId(), request.poolWorkspaceId(), request.nodeId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new PoolUnbound(request.poolWorkspaceId(), request.nodeId(), true));
    }

    @PostMapping("/select")
    public ResponseEntity<PlacementDecision> select(
            TenantContext tenant, @Valid @RequestBody PoolTargetRequest request) {
        String actor = tenant.requireActorId();
        scheduler.listMembers(tenant.tenantId(), actor, request.poolWorkspaceId());
        PlacementDecision decision = scheduler.select(tenant.tenantId(), actor, request.poolWorkspaceId())
                .orElseThrow(() -> new ManagedAgentException(404, "workspace_pool_empty",
                        "No compute nodes are bound to this workspace pool."));
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(decision);
    }

    public record PoolTargetRequest(@NotBlank @Size(max = 128) String poolWorkspaceId) { }

    public record PoolBindRequest(
            @NotBlank @Size(max = 128) String poolWorkspaceId,
            @NotBlank @Size(max = 128) String nodeId,
            @NotBlank @Size(max = 128) String memberWorkspaceId,
            @Size(max = 1024) String repoUrl,
            Integer priorityWeight) { }

    public record PoolUnbindRequest(
            @NotBlank @Size(max = 128) String poolWorkspaceId,
            @NotBlank @Size(max = 128) String nodeId) { }

    public record PoolMemberPage(String poolWorkspaceId, List<Member> data) { }

    public record PoolUnbound(String poolWorkspaceId, String nodeId, boolean unbound) { }
}
