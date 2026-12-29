package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitCapabilities;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceGitProjectionTest {
    private final WorkspaceGitCapabilities capabilities = mock(WorkspaceGitCapabilities.class);
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void onlyActiveWebShellTargetsReceiveFreshActorGrants() {
        var discovery = mock(WorkspaceDiscoveryService.class);
        var controller = new WorkspaceDiscoveryController(discovery, null, null, null);
        var tenant = new TenantContext("tenant", "actor");
        var request = new WorkspaceDiscoveryController.GetRequest("ws");
        var active = new WorkspaceSummary("ws", "Files", "ACTIVE", true, "src", true, List.of("commit"));
        when(discovery.get("tenant", "actor", "ws")).thenReturn(active);
        assertThat(json.valueToTree(controller.webShellGet(tenant, request).getBody()).has("gitOperations")).isFalse();
        controller.configureGitCapabilities(capabilities);
        when(capabilities.workspace("tenant", "actor", "ws", "src")).thenReturn(List.of("preview"));
        assertThat(controller.webShellGet(tenant, request).getBody().gitOperations()).containsExactly("preview");
        assertThat(json.valueToTree(controller.publicGet(tenant, "ws").getBody()).has("gitOperations")).isFalse();
        when(discovery.get("tenant", "actor", "ws")).thenReturn(new WorkspaceSummary("ws", "Files", "DRAINING", true, "src", true));
        assertThat(controller.webShellGet(tenant, request).getBody().gitOperations()).isEmpty();
    }

    @Test
    void workspaceListSnapshotsEachGrantWhenTheProviderReusesItsList() {
        var discovery = mock(WorkspaceDiscoveryService.class);
        var controller = new WorkspaceDiscoveryController(discovery, mock(WorkspaceCreationStore.class),
                new ManagedAgentProperties(), mock(ManagedArtifactReader.class));
        controller.configureGitCapabilities(capabilities);
        var first = new WorkspaceSummary("a", "A", "ACTIVE", true);
        var second = new WorkspaceSummary("b", "B", "ACTIVE", true, "src", true);
        when(discovery.list("tenant", "actor", null, 2)).thenReturn(
                new WorkspaceDiscoveryService.WorkspacePage(List.of(first, second), second, false, null));
        var shared = new ArrayList<String>();
        when(capabilities.workspace("tenant", "actor", "a", ".")).thenReturn(shared);
        when(capabilities.workspace("tenant", "actor", "b", "src")).thenAnswer(invocation -> {
            shared.addAll(List.of("preview", "stage"));
            return shared;
        });

        var page = controller.webShellList(new TenantContext("tenant", "actor"),
                new WorkspaceDiscoveryController.QueryRequest(null, 2)).getBody();
        verify(capabilities, times(1)).workspace("tenant", "actor", "b", "src");
        assertThat(page.defaultWorkspace()).isSameAs(page.data().getLast());
        assertThat(json.valueToTree(page.data().getFirst()).has("gitOperations")).isFalse();
        assertThat(page.data().getLast().gitOperations()).containsExactly("preview", "stage");
    }

    @Test
    void nullOrNonContractHintsAreDroppedWithoutFailingDiscovery() {
        var discovery = mock(WorkspaceDiscoveryService.class);
        var controller = new WorkspaceDiscoveryController(discovery, null, null, null);
        var tenant = new TenantContext("tenant", "actor");
        var request = new WorkspaceDiscoveryController.GetRequest("ws");
        when(discovery.get("tenant", "actor", "ws")).thenReturn(new WorkspaceSummary("ws", "Files", "ACTIVE", true, "src", true));
        controller.configureGitCapabilities(capabilities);
        when(capabilities.workspace("tenant", "actor", "ws", "src")).thenReturn(null);
        assertThat(json.valueToTree(controller.webShellGet(tenant, request).getBody()).has("gitOperations")).isFalse();
        when(capabilities.workspace("tenant", "actor", "ws", "src"))
                .thenReturn(Arrays.asList("switchBranch", "preview", "preview", null, "commit"));
        assertThat(controller.webShellGet(tenant, request).getBody().gitOperations()).containsExactly("preview", "commit");

        var session = mock(SessionRecord.class);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        when(session.deletedAt()).thenReturn(null);
        when(session.status()).thenReturn("ACTIVE");
        when(session.workspace()).thenReturn(new ContextBinding("tenant", "ws", 1, "storage", "src", "config", 1));
        var tree = new Descriptor("id", "session", "ws", "ready", "main", "a".repeat(40), "src", "op", 1, null);
        when(capabilities.session("tenant", "actor", tree)).thenReturn(null);
        assertThat(json.valueToTree(WorkspaceGitCapabilities.project(capabilities, "actor", session, tree)).has("gitOperations")).isFalse();
        when(capabilities.session("tenant", "actor", tree)).thenReturn(Arrays.asList("refs", "switchBranch", "refs", null));
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, tree).gitOperations()).containsExactly("refs");
        when(capabilities.workspace("tenant", "actor", "ws", "src")).thenThrow(new IllegalStateException("provider down"));
        assertThat(json.valueToTree(controller.webShellGet(tenant, request).getBody()).has("gitOperations")).isFalse();
        when(capabilities.session("tenant", "actor", tree)).thenThrow(new IllegalStateException("provider down"));
        assertThat(json.valueToTree(WorkspaceGitCapabilities.project(capabilities, "actor", session, tree)).has("gitOperations")).isFalse();
        assertThat(tree.withGitOperations(null).gitOperations()).isEmpty();
        assertThat(WorkspaceGitCapabilities.sanitize(new ArrayList<>(WorkspaceGitCapabilities.ALLOWED_OPERATIONS)))
                .containsExactlyInAnyOrderElementsOf(WorkspaceGitCapabilities.ALLOWED_OPERATIONS);
    }

    @Test
    void worktreeHintsDoNotSurviveReprojectionOrBindingChanges() {
        var session = mock(SessionRecord.class);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        when(session.deletedAt()).thenReturn(null);
        when(session.status()).thenReturn("ACTIVE");
        when(session.workspace()).thenReturn(new ContextBinding("tenant", "ws", 1, "storage", "src", "config", 1));
        var tree = new Descriptor("id", "session", "ws", "ready", "main", "a".repeat(40), "src", "op", 1, null);
        var stale = tree.withGitOperations(List.of("commit"));
        assertThat(json.valueToTree(WorkspaceGitCapabilities.project(null, "actor", session, stale)).has("gitOperations")).isFalse();
        when(capabilities.session("tenant", "actor", tree)).thenReturn(List.of("refs"));
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, stale).gitOperations()).containsExactly("refs");
        when(session.status()).thenReturn("CLOSED", "ARCHIVED", "DELETING");
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, stale).gitOperations()).isEmpty();
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, stale).gitOperations()).isEmpty();
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, stale).gitOperations()).isEmpty();
        when(session.workspace()).thenReturn(new ContextBinding("tenant", "ws", 1, "storage", ".", "config", 1));
        when(session.status()).thenReturn("ACTIVE");
        assertThat(WorkspaceGitCapabilities.project(capabilities, "actor", session, stale)).isEqualTo(tree);
    }
}
