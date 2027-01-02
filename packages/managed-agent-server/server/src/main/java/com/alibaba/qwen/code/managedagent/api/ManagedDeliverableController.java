package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.artifact.ManagedDeliverableService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.CreateDeliverableRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableArtifact;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableCreateRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableDeleteRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableGetRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.WebShellDeliverableQueryRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.List;

@RestController
public class ManagedDeliverableController {
    private static final String PUBLIC = "/v1/agents/sessions/{sessionId}";
    private static final String WEB = "/api/agent/web-shell/v1";
    private final ManagedDeliverableService service;

    public ManagedDeliverableController(ManagedDeliverableService service) {
        this.service = service;
    }

    @GetMapping(PUBLIC + "/deliverables")
    public ResponseEntity<PublicList<PublicDeliverableArtifact>> list(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(name = "turn_id", required = false) String turnId,
            @RequestParam(name = "turn_ids", required = false) List<String> turnIds,
            @RequestParam(name = "include_removed", defaultValue = "false")
                    boolean includeRemoved,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        var page = service.list(tenant, sessionId, turnId, turnIds,
                includeRemoved, cursor, limit);
        return metadata(new PublicList<>("list", page.data(), page.hasMore(),
                page.nextCursor()));
    }

    @PostMapping(PUBLIC + "/deliverables")
    public ResponseEntity<PublicDeliverableArtifact> create(
            TenantContext tenant,
            @PathVariable String sessionId,
            @Valid @RequestBody CreateDeliverableRequest request) {
        return metadata(service.create(tenant, sessionId, request));
    }

    @GetMapping(PUBLIC + "/deliverables/{deliverableId}")
    public ResponseEntity<PublicDeliverableArtifact> get(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String deliverableId) {
        return metadata(service.get(tenant, sessionId, deliverableId));
    }

    @DeleteMapping(PUBLIC + "/deliverables/{deliverableId}")
    public ResponseEntity<PublicDeliverableArtifact> delete(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String deliverableId,
            @RequestParam(name = "turn_id", required = false) String turnId) {
        return metadata(service.delete(tenant, sessionId, deliverableId, turnId));
    }

    @GetMapping(PUBLIC + "/deliverables/{deliverableId}/content")
    public void content(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String deliverableId,
            @RequestParam(required = false) Long revision,
            @RequestHeader(value = "Range", required = false) String range,
            @RequestHeader(value = "If-Match", required = false) String ifMatch,
            @RequestHeader(value = "If-Range", required = false) String ifRange,
            HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "private, no-store, no-transform");
        service.content(tenant, sessionId, deliverableId, revision, range,
                ifMatch, ifRange, response);
    }

    @PostMapping(WEB + "/deliverables/query")
    public ResponseEntity<WebShellPage<PublicDeliverableArtifact>> webQuery(
            TenantContext tenant,
            @Valid @RequestBody WebShellDeliverableQueryRequest request) {
        return metadata(service.list(
                tenant,
                request.sessionId(),
                request.turnId(),
                request.turnIds(),
                Boolean.TRUE.equals(request.includeRemoved()),
                request.cursor(),
                request.limit() == null ? 20 : request.limit()));
    }

    @PostMapping(WEB + "/deliverables/get")
    public ResponseEntity<PublicDeliverableArtifact> webGet(
            TenantContext tenant,
            @Valid @RequestBody WebShellDeliverableGetRequest request) {
        return metadata(service.get(tenant, request.sessionId(),
                request.deliverableId()));
    }

    @PostMapping(WEB + "/deliverables/create")
    public ResponseEntity<PublicDeliverableArtifact> webCreate(
            TenantContext tenant,
            @Valid @RequestBody WebShellDeliverableCreateRequest request) {
        return metadata(service.create(tenant, request.sessionId(),
                request.toCreateRequest()));
    }

    @PostMapping(WEB + "/deliverables/delete")
    public ResponseEntity<PublicDeliverableArtifact> webDelete(
            TenantContext tenant,
            @Valid @RequestBody WebShellDeliverableDeleteRequest request) {
        return metadata(service.delete(tenant, request.sessionId(),
                request.deliverableId(), request.turnId()));
    }

    private static <T> ResponseEntity<T> metadata(T body) {
        return ResponseEntity.ok()
                .header("Cache-Control", "private, no-store")
                .body(body);
    }
}
