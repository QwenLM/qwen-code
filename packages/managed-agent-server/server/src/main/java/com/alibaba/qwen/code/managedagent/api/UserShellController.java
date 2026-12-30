package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.UserShellCommandResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellUserShellRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService;
import jakarta.validation.Valid;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * One-shot command for the Managed WebShell composer.
 */
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "enabled", havingValue = "true")
public class UserShellController {
    private final WorkspaceUserShellService userShell;

    public UserShellController(WorkspaceUserShellService userShell) {
        this.userShell = userShell;
    }

    @PostMapping("/api/agent/web-shell/v1/sessions/shell")
    public UserShellCommandResult webShellExecute(TenantContext tenant,
            @Valid @RequestBody WebShellUserShellRequest request) {
        return userShell.execute(tenant.tenantId(), tenant.actorId(),
                request.sessionId(), request.command());
    }
}
