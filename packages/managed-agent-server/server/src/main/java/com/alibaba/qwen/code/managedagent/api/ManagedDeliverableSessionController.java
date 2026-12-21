package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.artifact.ManagedDeliverableService;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalRecordDeliverablesRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalRecordDeliverablesResponse;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalUploadDeliverableContentResponse;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableArtifact;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.ContentProvenance;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;

/**
 * Internal Harness routes for recording Deliverable Artifacts and streaming
 * their binary contents into {@code ToolPublicationObjectStore}. Authenticated
 * via the Session writer credential ({@code authorizeOrdinary}).
 */
@RestController
public class ManagedDeliverableSessionController {
    private static final String BASE =
            "/internal/managed-session-store/v1/sessions/{sessionId}";
    private final ManagedDeliverableService service;

    public ManagedDeliverableSessionController(ManagedDeliverableService service) {
        this.service = service;
    }

    @PostMapping(BASE + "/deliverables:record")
    public InternalRecordDeliverablesResponse record(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody InternalRecordDeliverablesRequest request) {
        return service.recordInternal(tenant.tenantId(), sessionId,
                writerToken, request);
    }

    @PostMapping(
            value = BASE + "/deliverables/{deliverableId}/content:upload",
            consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public InternalUploadDeliverableContentResponse uploadContent(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String deliverableId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId,
            @RequestParam String writerId,
            @RequestParam long writerGeneration,
            @RequestParam(required = false) Long expectedRevision,
            @RequestParam(required = false) String sha256,
            @RequestParam(required = false) String mimeType,
            @RequestParam(required = false) String turnId,
            @RequestParam(required = false) String source,
            @RequestParam(required = false) String toolName,
            @RequestParam(required = false) String toolCallId,
            @RequestParam(required = false) String hookEventName,
            HttpServletRequest request) throws IOException {
        PublicDeliverableArtifact updated = service.uploadContentInternal(
                tenant.tenantId(), sessionId, deliverableId, writerToken,
                workspaceId, writerId, writerGeneration, expectedRevision,
                sha256, mimeType, new ContentProvenance(turnId, source, toolName,
                        toolCallId, hookEventName), request.getInputStream());
        return new InternalUploadDeliverableContentResponse(updated);
    }
}
