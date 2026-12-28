package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitInspector;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

@RestController
public class ManagedWorkspaceGitController {
    private static final int INSPECT_LIMIT = 2 * 1024 * 1024;
    private final WorkspaceFileStore files;
    private final WorkspaceGitInspector inspector;
    private final ObjectMapper objectMapper;

    public ManagedWorkspaceGitController(WorkspaceFileStore files, WorkspaceGitInspector inspector, ObjectMapper objectMapper) {
        this.files = files;
        this.inspector = inspector;
        this.objectMapper = objectMapper;
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/inspect")
    public ResponseEntity<byte[]> inspect(TenantContext tenant, @RequestBody Map<String, Object> request) {
        String actor = tenant.requireActorId();
        if (request == null) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid Git request.");
        }
        Map<String, Object> result = inspector.inspect(tenant.tenantId(), actor, request);
        byte[] body;
        try {
            body = objectMapper.writeValueAsBytes(result);
        } catch (JsonProcessingException failure) {
            throw new ManagedAgentException(503, "workspace_git_unavailable", "Session changes are unavailable.");
        }
        if (body.length > INSPECT_LIMIT) {
            throw new ManagedAgentException(409, "workspace_git_too_large", "Session changes cannot be inspected.");
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .contentType(MediaType.APPLICATION_JSON).body(body);
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/read")
    public ResponseEntity<Map<String, Object>> read(TenantContext tenant, @RequestBody Map<String, Object> request) {
        String actor = tenant.requireActorId();
        if (request == null) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid Git request.");
        }
        var query = new LinkedHashMap<>(request);
        WorkspaceFileStore.Locator locator;
        try {
            locator = new WorkspaceFileStore.Locator(remove(query, "sessionId"), remove(query, "workspaceId"),
                    remove(query, "cwdRelative"));
        } catch (ManagedAgentException failure) {
            if ("invalid_cwd".equals(failure.getCode())) {
                throw new ManagedAgentException(400, "invalid_request", "Invalid Git request.");
            }
            throw failure;
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(files.git(tenant.tenantId(), actor, locator, query));
    }

    private static String remove(Map<String, Object> request, String key) {
        if (!request.containsKey(key)) {
            return null;
        }
        if (request.remove(key) instanceof String value && !value.isBlank()) {
            return value;
        }
        throw new ManagedAgentException(400, "invalid_request", "Invalid Git locator.");
    }
}
