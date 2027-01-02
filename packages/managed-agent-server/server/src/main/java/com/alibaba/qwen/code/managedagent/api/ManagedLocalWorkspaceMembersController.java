package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalWorkspaceMembers;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

@RestController
@Profile("managed-local")
public class ManagedLocalWorkspaceMembersController {
    static final String QUERY = "/internal/managed-workspaces/v1/members/query";
    static final String SET = "/internal/managed-workspaces/v1/members/set";
    private final ManagedLocalWorkspaceMembers members;
    private final BrokerSecurity security;
    private final String tenantId;
    private final boolean enabled;

    public ManagedLocalWorkspaceMembersController(ManagedLocalWorkspaceMembers members, BrokerSecurity security,
            @Value("${QWEN_MANAGED_AGENT_LOCAL_TENANT_ID:}") String tenantId,
            @Value("${QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED:false}") String enabled) {
        this.members = members;
        this.security = security;
        this.tenantId = tenantId;
        this.enabled = "true".equals(enabled);
    }

    @PostMapping(value = QUERY, consumes = "application/json")
    public Map<String, List<Map<String, String>>> query(TenantContext caller, @RequestBody Map<String, Object> body) {
        authorize(caller);
        if (body.size() != 1 || !(body.get("workspaceId") instanceof String workspace)) {
            throw new ManagedAgentException(400, "invalid_request", "Expected workspaceId.");
        }
        return Map.of("members", members.query(caller, workspace));
    }

    @PostMapping(value = SET, consumes = "application/json")
    public Map<String, List<Map<String, String>>> set(TenantContext caller, @RequestBody Map<String, Object> body) {
        authorize(caller);
        if (body.size() != 3 || !(body.get("workspaceId") instanceof String workspace)
                || !(body.get("actorId") instanceof String actor) || !(body.get("role") instanceof String role)) {
            throw new ManagedAgentException(400, "invalid_request", "Expected workspaceId, actorId and role.");
        }
        return Map.of("members", members.set(caller, workspace, actor, role));
    }

    private void authorize(TenantContext caller) {
        if (!enabled || security.getMode() != BrokerSecurity.Mode.SIGNED || !tenantId.equals(caller.tenantId())) {
            throw new ManagedAgentException(404, "not_found", "Not found.");
        }
        caller.requireActorId();
    }
}
