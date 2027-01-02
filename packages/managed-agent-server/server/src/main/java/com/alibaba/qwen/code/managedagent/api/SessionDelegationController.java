package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.SessionDelegationService;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

/**
 * The internal route that starts a committed cross-Workspace delegation. Like
 * the sibling Session store routes it is authenticated by the writer token, so
 * a Harness that lost the Session cannot call it.
 */
@RestController
public class SessionDelegationController {
    private final SessionDelegationService service;

    public SessionDelegationController(SessionDelegationService service) {
        this.service = service;
    }

    @PostMapping("/internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch")
    public SessionDelegationModels.Answer dispatch(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody SessionDelegationModels.Dispatch request) {
        return service.dispatch(tenant.tenantId(), sessionId, writerToken, request);
    }
}
