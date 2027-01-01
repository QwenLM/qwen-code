package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileUploadStore;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.Map;

@RestController
public class WorkspaceFileController {
    private final WorkspaceFileStore files;
    private final WorkspaceFileUploadStore uploads;

    public WorkspaceFileController(WorkspaceFileStore files, WorkspaceFileUploadStore uploads) {
        this.files = files;
        this.uploads = uploads;
    }

    public record QueryRequest(String sessionId, String workspaceId, String cwdRelative,
            @NotBlank @Size(max = 1024) String directory, @Size(max = 256) String query,
            @Size(max = 64) String expectedScopeRevision, @Size(min = 1, max = 2048) String cursor) {
        public QueryRequest {
            if (cursor != null && (expectedScopeRevision == null || expectedScopeRevision.isBlank()
                    || query != null && !query.isEmpty())) {
                throw new IllegalArgumentException("Workspace file cursor requires a scoped directory listing");
            }
        }

        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Workspace file query field");
        }
    }

    public record ReadRequest(String sessionId, String workspaceId, String cwdRelative,
            @NotBlank @Size(max = 1024) String path, @NotBlank @Size(max = 64) String expectedScopeRevision,
            @JsonDeserialize(using = EditorFlag.class) Boolean editor) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Workspace file read field");
        }
    }

    public static final class EditorFlag extends JsonDeserializer<Boolean> {
        @Override
        public Boolean deserialize(JsonParser parser, DeserializationContext context) throws IOException {
            return parser.getBooleanValue();
        }
    }

    public record UploadQueryRequest(@NotBlank @Size(max = 36) String uploadId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Workspace upload query field");
        }
    }

    public record DiscoveryRequest(@NotBlank @Size(max = 128) String workspaceId,
            @NotBlank @Size(max = 1024) String cwdRelative) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Workspace discovery field");
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record DiscoveryResponse(Integer discoveredSkills, Integer contextFiles, Integer rules) {
        static DiscoveryResponse from(Map<String, Integer> counts) {
            return new DiscoveryResponse(counts.get("discoveredSkills"), counts.get("contextFiles"),
                    counts.get("rules"));
        }
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/discovery/query")
    public ResponseEntity<DiscoveryResponse> discovery(TenantContext tenant,
            @Valid @RequestBody DiscoveryRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(DiscoveryResponse.from(files.discovery(
                tenant.tenantId(), tenant.requireActorId(), request.workspaceId(), request.cwdRelative())));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/files/query")
    public ResponseEntity<WorkspaceFileStore.QueryResult> query(TenantContext tenant,
            @Valid @RequestBody QueryRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(files.query(tenant.tenantId(),
                tenant.requireActorId(), new WorkspaceFileStore.Locator(request.sessionId(), request.workspaceId(), request.cwdRelative()), request.directory(),
                request.query() == null ? "" : request.query(), request.expectedScopeRevision(), request.cursor()));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/files/read")
    public ResponseEntity<WorkspaceFileStore.FileResult> read(TenantContext tenant,
            @Valid @RequestBody ReadRequest request) {
        String actor = tenant.requireActorId();
        var locator = new WorkspaceFileStore.Locator(request.sessionId(), request.workspaceId(), request.cwdRelative());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Boolean.TRUE.equals(request.editor())
                ? files.readEditor(tenant.tenantId(), actor, locator, request.path(), request.expectedScopeRevision())
                : files.read(tenant.tenantId(), actor, locator, request.path(), request.expectedScopeRevision()));
    }

    @PostMapping(value = "/api/agent/web-shell/v1/workspaces/files/upload", consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<WorkspaceFileUploadStore.UploadResult> upload(TenantContext tenant,
            @RequestParam(required = false) String sessionId, @RequestParam(required = false) String workspaceId,
            @RequestParam(required = false) String cwdRelative, @RequestParam String path,
            @RequestParam String expectedScopeRevision, @RequestParam String uploadId, HttpServletRequest request) throws IOException {
        String actor = tenant.requireActorId();
        String encoding = request.getHeader("Content-Encoding");
        if (encoding != null && !"identity".equalsIgnoreCase(encoding)) {
            throw new ManagedAgentException(415, "invalid_request", "Encoded Workspace uploads are unsupported.");
        }
        var locator = new WorkspaceFileStore.Locator(sessionId, workspaceId, cwdRelative);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(uploads.upload(tenant.tenantId(), actor,
                locator, path, expectedScopeRevision, uploadId, request.getInputStream(), request.getContentLengthLong()));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/files/uploads/query")
    public ResponseEntity<WorkspaceFileUploadStore.UploadStatus> queryUpload(TenantContext tenant,
            @Valid @RequestBody UploadQueryRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(uploads.query(tenant.tenantId(),
                tenant.requireActorId(), request.uploadId()));
    }
}
