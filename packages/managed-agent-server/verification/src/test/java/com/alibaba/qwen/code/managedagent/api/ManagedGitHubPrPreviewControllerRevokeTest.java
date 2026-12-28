package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreview;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.servlet.http.HttpServletResponse;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

class ManagedGitHubPrPreviewControllerRevokeTest {
    private final ManagedGitHubPrService service = mock(ManagedGitHubPrService.class);
    private final ManagedGitHubPrPreview preview = mock(ManagedGitHubPrPreview.class);
    private final ManagedGitHubPrController controller = new ManagedGitHubPrController(service, preview);
    private final TenantContext tenant = new TenantContext("t", "actor");
    private final HttpServletResponse response = mock(HttpServletResponse.class);

    @Test
    void transientWorkspaceLookupFailureDoesNotRevokeWorkspaceHandles() {
        doThrow(new DataAccessResourceFailureException("pool timeout")).when(service)
                .requireReadableWorkspace("t", "actor", "w");
        assertThatThrownBy(() -> controller.preview(tenant, Map.of("workspaceId", "w"), response))
                .isInstanceOf(DataAccessResourceFailureException.class);
        verify(preview, never()).revoke(any(), any(), any());
    }

    @Test
    void confirmedAccessLossRevokesWorkspaceHandles() {
        doThrow(new ManagedAgentException(404, "workspace_not_found", "missing")).when(service)
                .requireReadableWorkspace("t", "actor", "w");
        assertThatThrownBy(() -> controller.previewChecks(tenant, Map.of("workspaceId", "w"), response))
                .isInstanceOf(ManagedAgentException.class);
        verify(preview).revoke("t", "actor", "w");
    }
}
