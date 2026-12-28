package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.InternalCreatedPr;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.SessionPrsResponse;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
public class ManagedGitHubPrSessionController {
    private static final String INTERNAL_STORE_BASE =
            "/internal/managed-session-store/v1/sessions/{sessionId}";

    private final ManagedGitHubPrService service;

    public ManagedGitHubPrSessionController(ManagedGitHubPrService service) {
        this.service = service;
    }

    public record InternalRecordPrsRequest(
            String workspaceId,
            String writerId,
            long writerGeneration,
            List<InternalCreatedPr> prs) {
    }

    @PostMapping(INTERNAL_STORE_BASE + "/prs:record")
    public SessionPrsResponse recordCreatedPrsInternal(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestBody InternalRecordPrsRequest request) {
        return service.recordCreatedPrsInternal(
                tenant.tenantId(),
                sessionId,
                writerToken,
                request.workspaceId(),
                request.writerId(),
                request.writerGeneration(),
                request.prs());
    }
}
