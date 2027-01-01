package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedWorkspaceOrderStore;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

/** WebShell endpoints for per-actor Managed Workspace sidebar presentation order. */
@RestController
public class WorkspaceOrderController {
    private final ManagedWorkspaceOrderStore store;

    public WorkspaceOrderController(ManagedWorkspaceOrderStore store) {
        this.store = store;
    }

    public record QueryRequest() {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw invalid("Unsupported field: " + name);
        }
    }

    public record SetRequest(List<String> workspaceIds) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw invalid("Unsupported field: " + name);
        }
    }

    public record WorkspaceOrderResponse(List<String> workspaceIds) {
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/order/query")
    public ResponseEntity<WorkspaceOrderResponse> query(TenantContext tenant,
            @RequestBody(required = false) QueryRequest request) {
        return noStore(new WorkspaceOrderResponse(store.get(tenant.tenantId(), tenant.requireActorId())));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/order/set")
    public ResponseEntity<WorkspaceOrderResponse> set(TenantContext tenant,
            @RequestBody SetRequest request) {
        String actorId = tenant.requireActorId();
        if (request == null || request.workspaceIds() == null) {
            throw invalid("workspaceIds is required.");
        }
        return noStore(new WorkspaceOrderResponse(
                store.set(tenant.tenantId(), actorId, request.workspaceIds())));
    }

    private static ManagedAgentException invalid(String message) {
        return new ManagedAgentException(400, "invalid_request", message);
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
