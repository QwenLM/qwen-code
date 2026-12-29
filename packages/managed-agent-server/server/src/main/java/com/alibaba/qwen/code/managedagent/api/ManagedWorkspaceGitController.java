package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitInspector;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;

@RestController
public class ManagedWorkspaceGitController {
    private static final int LIMIT = 2 * 1024 * 1024;
    // Protocol strictness must not depend on application-wide mapper settings.
    // Covers inspect/mutate/clone; read intentionally keeps its shipped @RequestBody binding.
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private final Optional<WorkspaceGitCommands> commands;
    private final WorkspaceFileStore files;
    private final WorkspaceGitInspector inspector;
    private final ObjectMapper objectMapper;

    public ManagedWorkspaceGitController(WorkspaceFileStore files, WorkspaceGitInspector inspector, ObjectMapper objectMapper,
            Optional<WorkspaceGitCommands> commands) {
        this.commands = commands;
        this.files = files;
        this.inspector = inspector;
        this.objectMapper = objectMapper;
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/inspect")
    public ResponseEntity<byte[]> inspect(TenantContext tenant, HttpServletRequest input, HttpServletResponse response) {
        return dispatch("inspect", tenant, input, response);
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/mutate")
    public ResponseEntity<byte[]> mutate(TenantContext tenant, HttpServletRequest input, HttpServletResponse response) {
        return dispatch("mutate", tenant, input, response);
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/git/clone")
    public ResponseEntity<byte[]> clone(TenantContext tenant, HttpServletRequest input, HttpServletResponse response) {
        return dispatch("clone", tenant, input, response);
    }

    private ResponseEntity<byte[]> dispatch(String route, TenantContext tenant, HttpServletRequest input, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        String actor = tenant.requireActorId();
        Map<String, Object> request;
        try {
            byte[] bytes = input.getInputStream().readNBytes(LIMIT + 1);
            if (bytes.length > LIMIT) {
                throw WorkspaceGitHttp.invalid();
            }
            String text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes)).toString();
            request = JSON.readValue(text.startsWith("\uFEFF") ? text.substring(1) : text, new TypeReference<>() { });
        } catch (IOException error) {
            throw WorkspaceGitHttp.invalid();
        }
        if (request == null || !(request.get("operation") instanceof String operation)) {
            throw WorkspaceGitHttp.invalid();
        }
        Map<String, Object> result;
        if (route.equals("inspect") && (operation.equals("changes") || operation.equals("patch"))) {
            result = inspector.inspect(tenant.tenantId(), actor, request);
        } else {
            WorkspaceGitHttp.validate(route, operation, request);
            RequestIdFilter.useClientId(input, response, (String) request.get("requestId"));
            var handler = commands.orElseThrow(() -> new ManagedAgentException(409, "workspace_git_unsupported",
                    "Workspace Git operation is not supported."));
            String jobId = (String) request.get("jobId");
            result = WorkspaceGitHttp.result(operation, jobId, handler.handle(tenant.tenantId(), actor, request));
        }
        byte[] body;
        try {
            body = objectMapper.writeValueAsBytes(result);
        } catch (JsonProcessingException failure) {
            throw new ManagedAgentException(503, "workspace_git_unavailable", "Workspace Git result is unavailable.");
        }
        if (body.length > LIMIT) {
            throw new ManagedAgentException(409, "workspace_git_too_large", "Workspace Git result is too large.");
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
