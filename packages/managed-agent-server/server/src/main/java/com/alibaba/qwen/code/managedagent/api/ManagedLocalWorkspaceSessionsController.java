package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedLocalWorkspaceSessions;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;

@RestController
@Profile("managed-local")
public class ManagedLocalWorkspaceSessionsController {
    private static final String PREFIX = "/internal/managed-workspaces/v1/sessions/";
    static final String QUERY = PREFIX + "query";
    static final String READ = PREFIX + "read";
    static final String SHARE = PREFIX + "share";
    private final ManagedLocalWorkspaceSessions sessions;
    private final ManagedAgentService service;
    private final BrokerSecurity security;
    private final String tenantId;
    private final boolean enabled;

    public ManagedLocalWorkspaceSessionsController(ManagedLocalWorkspaceSessions sessions, ManagedAgentService service,
            BrokerSecurity security, @Value("${QWEN_MANAGED_AGENT_LOCAL_TENANT_ID:}") String tenantId,
            @Value("${QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED:false}") String enabled) {
        this.sessions = sessions;
        this.service = service;
        this.security = security;
        this.tenantId = tenantId;
        this.enabled = "true".equals(enabled);
    }

    @PostMapping(value = QUERY, consumes = "application/json")
    public Map<String, Object> query(TenantContext caller, @RequestBody Map<String, Object> body) {
        String workspace = authorize(caller, body);
        int limit = limit(body, 2);
        return sessions.query(caller, workspace, (String) body.get("cursor"), limit);
    }

    @PostMapping(value = READ, consumes = "application/json")
    public Map<String, Object> read(TenantContext caller, @RequestBody Map<String, Object> body) {
        String workspace = authorize(caller, body);
        if (!(body.get("sessionId") instanceof String session)) {
            throw invalidRequest();
        }
        int limit = limit(body, 3);
        var page = sessions.read(caller, workspace, session, () -> service.recentTranscriptItems(
                caller.tenantId(), caller.actorId(), session, (String) body.get("cursor"), limit));
        Map<String, Object> result = new LinkedHashMap<>();
        var messages = new ArrayList<Map<String, Object>>();
        for (var item : page.items()) {
            if (!"message".equals(item.type())
                    || !("user".equals(item.role()) || "assistant".equals(item.role()))) {
                continue;
            }
            String type = "user".equals(item.role()) ? "input_text" : "output_text";
            var content = item.content().stream()
                    .filter(part -> type.equals(part.type()) && part.text() != null)
                    .map(part -> Map.of("type", type, "text", part.text()))
                    .toList();
            if (!content.isEmpty()) {
                messages.add(Map.of("itemId", item.itemId(), "role", item.role(), "content", content));
            }
        }
        result.put("items", messages);
        result.put("hasMore", page.hasMore());
        result.put("nextCursor", page.nextCursor());
        return result;
    }

    @PostMapping(value = SHARE, consumes = "application/json")
    public Map<String, Boolean> share(TenantContext caller, @RequestBody Map<String, Object> body) {
        String workspace = authorize(caller, body);
        if (body.size() != 3 || !(body.get("sessionId") instanceof String session)
                || !(body.get("shared") instanceof Boolean shared)) {
            throw invalidRequest();
        }
        sessions.share(caller, workspace, session, shared);
        return Map.of("shared", shared);
    }

    private String authorize(TenantContext caller, Map<String, Object> body) {
        if (!enabled || security.getMode() != BrokerSecurity.Mode.SIGNED || !tenantId.equals(caller.tenantId())) {
            throw new ManagedAgentException(404, "not_found", "Not found.");
        }
        caller.requireActorId();
        if (!(body.get("workspaceId") instanceof String workspace)) {
            throw invalidRequest();
        }
        return workspace;
    }

    private static int limit(Map<String, Object> body, int required) {
        boolean hasCursor = body.containsKey("cursor");
        if (body.size() != required + (hasCursor ? 1 : 0)
                || !(body.get("limit") instanceof Integer limit) || limit < 1 || limit > 100
                || hasCursor && (!(body.get("cursor") instanceof String cursor)
                        || cursor.isBlank() || cursor.length() > 4096)) {
            throw invalidRequest();
        }
        return limit;
    }

    private static ManagedAgentException invalidRequest() {
        return new ManagedAgentException(400, "invalid_request", "Invalid Workspace Session request.");
    }
}
