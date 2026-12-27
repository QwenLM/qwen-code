package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedWorkspaceGitControllerTest {
    @Test
    void inspectRequiresBodyAndDoesNotCacheSessionData() {
        var files = mock(WorkspaceFileStore.class);
        var controller = new ManagedWorkspaceGitController(files);
        var tenant = new TenantContext("tenant", "actor");
        assertThatThrownBy(() -> controller.inspect(tenant, null)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getStatus()).isEqualTo(400));
        verifyNoInteractions(files);
        Map<String, Object> request = Map.of("sessionId", "s", "operation", "changes");
        Map<String, Object> result = Map.of("operation", "changes", "data", Map.of());
        when(files.inspect("tenant", "actor", request)).thenReturn(result);
        var response = controller.inspect(tenant, request);
        assertThat(response.getBody()).isEqualTo(result);
        assertThat(response.getHeaders().getCacheControl()).contains("no-store");
    }

    @Test
    void mapsNullAndInvalidCwdBodiesToInvalidRequestWithoutDispatch() {
        var files = mock(WorkspaceFileStore.class);
        var controller = new ManagedWorkspaceGitController(files);
        var tenant = new TenantContext("tenant", "actor");
        for (var bad : List.<Map<String, Object>>of(Map.of(), Map.of("sessionId", "s", "workspaceId", "ws"),
                Map.of("workspaceId", "ws", "cwdRelative", "../x", "operation", "status"))) {
            assertThatThrownBy(() -> controller.read(tenant, bad)).isInstanceOfSatisfying(ManagedAgentException.class,
                    e -> {
                        assertThat(e.getStatus()).isEqualTo(400);
                        assertThat(e.getCode()).isEqualTo("invalid_request");
                    });
        }
        assertThatThrownBy(() -> controller.read(tenant, null)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getStatus()).isEqualTo(400));
        verifyNoInteractions(files);

        when(files.git(any(), any(), any(), any())).thenReturn(Map.of("operation", "status", "data", Map.of()));
        var ok = controller.read(tenant, Map.of("sessionId", "s1", "operation", "status"));
        assertThat(ok.getStatusCode().value()).isEqualTo(200);
        assertThat(ok.getHeaders().getCacheControl()).contains("no-store");
    }
}
