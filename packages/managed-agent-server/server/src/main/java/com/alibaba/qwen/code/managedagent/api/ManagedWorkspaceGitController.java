package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

@RestController
public class ManagedWorkspaceGitController {
    private final WorkspaceFileStore files;

    public ManagedWorkspaceGitController(WorkspaceFileStore files) {
        this.files = files;
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/inspect")
    public ResponseEntity<Map<String, Object>> inspect(TenantContext tenant, @RequestBody Map<String, Object> request) {
        String actor = tenant.requireActorId();
        if (request == null) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid Git request.");
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(files.inspect(tenant.tenantId(), actor, request));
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
