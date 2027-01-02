package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRulesStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRulesStore.Rules;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** Public routes that read the {@code .qwen/rules} files of a Workspace and import them again. */
@RestController
public class WorkspaceRulesController {
    private static final String PATH = "/v1/agents/workspaces/{workspaceId}/rules";
    private final ManagedRulesStore store;

    public WorkspaceRulesController(ManagedRulesStore store) {
        this.store = store;
    }

    public record ImportRules(Long expectedRevision, Boolean importFromWorkspace) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw invalid();
        }
    }

    @GetMapping(PATH)
    public ResponseEntity<Rules> rules(TenantContext tenant, @PathVariable String workspaceId) {
        return noStore(store.rules(tenant.tenantId(), tenant.requireActorId(), workspaceId));
    }

    @PostMapping(PATH)
    public ResponseEntity<Rules> importRules(TenantContext tenant, @PathVariable String workspaceId,
            @RequestBody ImportRules body) {
        String actor = tenant.requireActorId();
        if (body == null || !Boolean.TRUE.equals(body.importFromWorkspace())) {
            throw invalid();
        }
        return noStore(store.importRules(tenant.tenantId(), actor, workspaceId, body.expectedRevision()));
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid Workspace rules import.");
    }

    private static ResponseEntity<Rules> noStore(Rules body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
