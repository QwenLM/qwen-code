package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.UserInstructions;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.WorkspaceInstructions;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** Public reads and writes of the Workspace and personal instructions new Sessions pin. */
@RestController
public class ManagedInstructionsController {
    private final ManagedInstructionStore store;

    public ManagedInstructionsController(ManagedInstructionStore store) {
        this.store = store;
    }

    public record SetInstructions(Long expectedRevision, String text, Boolean importFromWorkspace) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw invalid();
        }
    }

    @GetMapping("/v1/agents/workspaces/{workspaceId}/instructions")
    public ResponseEntity<WorkspaceInstructions> workspace(TenantContext tenant, @PathVariable String workspaceId) {
        return noStore(store.workspace(tenant.tenantId(), tenant.requireActorId(), workspaceId));
    }

    @PostMapping("/v1/agents/workspaces/{workspaceId}/instructions")
    public ResponseEntity<WorkspaceInstructions> setWorkspace(TenantContext tenant, @PathVariable String workspaceId,
            @RequestBody SetInstructions body) {
        String actor = tenant.requireActorId();
        if (body != null && body.text() == null && Boolean.TRUE.equals(body.importFromWorkspace())) {
            return noStore(store.importWorkspace(tenant.tenantId(), actor, workspaceId, body.expectedRevision()));
        }
        SetInstructions input = required(body);
        return noStore(store.setWorkspace(tenant.tenantId(), actor, workspaceId, input.expectedRevision(),
                input.text()));
    }

    @GetMapping("/v1/agents/me/instructions")
    public ResponseEntity<UserInstructions> user(TenantContext tenant) {
        return noStore(store.user(tenant.tenantId(), tenant.requireActorId()));
    }

    @PostMapping("/v1/agents/me/instructions")
    public ResponseEntity<UserInstructions> setUser(TenantContext tenant, @RequestBody SetInstructions body) {
        String actor = tenant.requireActorId();
        SetInstructions input = required(body);
        return noStore(store.setUser(tenant.tenantId(), actor, input.expectedRevision(), input.text()));
    }

    private static SetInstructions required(SetInstructions body) {
        if (body == null || body.text() == null || body.importFromWorkspace() != null) {
            throw invalid();
        }
        return body;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid instructions.");
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
