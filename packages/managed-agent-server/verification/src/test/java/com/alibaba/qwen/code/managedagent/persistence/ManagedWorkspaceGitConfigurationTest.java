package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.api.ManagedWorkspaceGitController;
import com.alibaba.qwen.code.managedagent.api.WorkspaceDiscoveryController;
import com.alibaba.qwen.code.managedagent.api.WorkspaceGitCommands;
import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.StopVerifier;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.Supervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitCapabilities;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreview;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Runner;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static com.alibaba.qwen.code.managedagent.persistence.SessionWorktreeStoreTest.git;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.Mockito.withSettings;

class ManagedWorkspaceGitConfigurationTest extends WorkspaceFileStoreFixture {
    private final Runner runner = mock(Runner.class);
    private final Supervisor supervisor = mock(Supervisor.class);
    private final StopVerifier verifier = mock(StopVerifier.class);
    private final ObjectMapper json = new ObjectMapper();
    private final TenantContext tenant = new TenantContext("tenant", "actor");

    @Override
    StorageIdentityReader identities() {
        return new NativeStorageIdentityReader();
    }

    private AnnotationConfigApplicationContext context(String missing) {
        var context = new AnnotationConfigApplicationContext();
        var beans = context.getBeanFactory();
        beans.registerSingleton("managedJdbcTemplate", jdbc);
        beans.registerSingleton("managedAgentTransactionManager", new DataSourceTransactionManager(jdbc.getDataSource()));
        beans.registerSingleton("registry", registry);
        beans.registerSingleton("guard", guard);
        beans.registerSingleton("files", files);
        beans.registerSingleton("worktrees", new LocalWorktreeFiles());
        if (missing.equals("selfVerifying")) {
            var combined = mock(Runner.class, withSettings().extraInterfaces(StopVerifier.class));
            beans.registerSingleton("combined", combined);
        } else {
            if (!missing.equals("runner")) {
                beans.registerSingleton("runner", runner);
            }
            if (!missing.equals("verifier")) {
                beans.registerSingleton("verifier", verifier);
            }
        }
        if (!missing.equals("supervisor")) {
            beans.registerSingleton("supervisor", supervisor);
        }
        beans.registerSingleton("discovery", new WorkspaceDiscoveryService(registry, json));
        beans.registerSingleton("creation", mock(WorkspaceCreationStore.class));
        beans.registerSingleton("settings", properties);
        beans.registerSingleton("artifacts", mock(ManagedArtifactReader.class));
        beans.registerSingleton("github", mock(ManagedGitHubPrService.class));
        beans.registerSingleton("preview", mock(ManagedGitHubPrPreview.class));
        beans.registerSingleton("inspector", new WorkspaceGitInspector(files));
        beans.registerSingleton("mapper", json);
        context.register(ManagedWorkspaceGitConfiguration.class, ManagedGitCloneConfiguration.class,
                ManagedWorkspaceGitController.class, WorkspaceDiscoveryController.class);
        context.refresh();
        return context;
    }

    private WorkspaceDiscoveryController.WebShellItem summary(AnnotationConfigApplicationContext context) {
        return context.getBean(WorkspaceDiscoveryController.class)
                .webShellGet(tenant, new WorkspaceDiscoveryController.GetRequest(workspace)).getBody();
    }

    private JsonNode inspect(AnnotationConfigApplicationContext context, String operation) throws Exception {
        var input = new MockHttpServletRequest();
        input.setContent(json.writeValueAsBytes(Map.of("workspaceId", workspace, "cwdRelative", ".", "operation", operation)));
        return json.readTree(context.getBean(ManagedWorkspaceGitController.class)
                .inspect(tenant, input, new MockHttpServletResponse()).getBody());
    }

    @ParameterizedTest
    @ValueSource(strings = {"runner", "supervisor", "verifier", "selfVerifying"})
    void missingDependencyDisablesBothSurfaces(String missing) {
        try (var context = context(missing)) {
            assertThat(json.valueToTree(summary(context)).has("gitOperations")).isFalse();
            assertThatThrownBy(() -> inspect(context, "preview")).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
            });
            verifyNoInteractions(runner, supervisor, verifier);
        }
    }

    @Test
    void explicitSubdirectoryGrantCannotEnableSwitchOutsideTheDefaultCheckout() throws Exception {
        var root = guard.verifiedRoot(files.scope("tenant", "actor", workspace, ".").binding());
        git(root.resolve("src"), "init", "-b", "main");
        git(root.resolve("src"), "commit", "--allow-empty", "-m", "base");
        var locator = new Locator(null, workspace, "src");
        when(supervisor.exclusive(any(), anyString())).thenReturn(true);
        when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), anyString())).thenReturn(1);
        try (var context = context("none")) {
            assertThat(context.getBean(WorkspaceGitCapabilities.class).workspace("tenant", "actor", workspace, "src"))
                    .contains("refs", "createBranch").doesNotContain("switchBranch");
            var request = Map.<String, Object>of("workspaceId", workspace, "cwdRelative", "src",
                    "operation", "switchBranch", "target", "a".repeat(64), "requestId", "switch-subdirectory",
                    "name", "topic", "expectedHead", "b".repeat(40), "refsVersion", "c".repeat(64));
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor", request))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
            verifyNoInteractions(runner);
        }
    }

    @Test
    void scopesHintsAndRechecksDirectRequests() throws Exception {
        var root = guard.verifiedRoot(files.scope("tenant", "actor", workspace, ".").binding());
        git(root, "init", "-b", "main");
        git(root, "commit", "--allow-empty", "-m", "base");
        var locator = new Locator(null, workspace, ".");
        when(supervisor.exclusive(any(), anyString())).thenReturn(true);
        when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("preview"))).thenReturn(1);
        when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("stage"))).thenReturn(1);
        when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("commit"))).thenReturn(2);
        try (var context = context("none")) {
            var capabilities = context.getBean(WorkspaceGitCapabilities.class);
            assertThat(capabilities).isSameAs(context.getBean(WorkspaceGitCommands.class));
            var item = summary(context);
            assertThat(item.defaultCwdRelative()).isEqualTo(".");
            assertThat(item.gitOperations()).containsExactly("preview", "stage");
            assertThat(capabilities.workspace("tenant", "other", workspace, ".")).isEmpty();
            assertThat(capabilities.workspace("tenant", "actor", workspace, "src")).isEmpty();
            assertThatThrownBy(() -> inspect(context, "refs")).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
            });
            var status = new MockHttpServletRequest();
            status.setContent(json.writeValueAsBytes(Map.of("operation", "cloneStatus", "jobId", "a".repeat(32))));
            assertThatThrownBy(() -> context.getBean(ManagedWorkspaceGitController.class)
                    .clone(tenant, status, new MockHttpServletResponse()))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
            var commit = new MockHttpServletRequest();
            commit.setContent(json.writeValueAsBytes(Map.of("workspaceId", workspace, "cwdRelative", ".",
                    "operation", "commit", "target", "a".repeat(64), "requestId", "commit-1", "message", "example",
                    "identity", Map.of("name", "Example", "email", "me@example.org"),
                    "expectedHead", "b".repeat(40), "previewId", "c".repeat(64))));
            assertThatThrownBy(() -> context.getBean(ManagedWorkspaceGitController.class)
                    .mutate(tenant, commit, new MockHttpServletResponse())).isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
            when(supervisor.exclusive(any(), anyString())).thenReturn(false);
            assertThat(summary(context).gitOperations()).isEmpty();
            assertThatThrownBy(() -> inspect(context, "preview")).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
            });
            verifyNoInteractions(runner, verifier);
            when(supervisor.exclusive(any(), anyString())).thenReturn(true);
            when(runner.inspect(argThat(target -> target != null && root.equals(target.root())),
                    eq(Map.of("operation", "preview")))).thenReturn(Map.of("operation", "preview", "data",
                    Map.of("v", 1, "head", "a".repeat(40), "previewId", "b".repeat(64), "files", List.of(), "stagedPatch", "")));
            assertThat(inspect(context, "preview").path("operation").asText()).isEqualTo("preview");
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("createBranch"))).thenReturn(1);
            assertThat(summary(context).gitOperations()).containsExactly("preview", "stage");
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("refs"))).thenReturn(1);
            assertThat(summary(context).gitOperations()).containsExactly("preview", "stage", "refs", "createBranch");
            when(runner.inspect(any(), eq(Map.of("operation", "refs")))).thenReturn(Map.of("operation", "refs", "data",
                    Map.of("v", 1, "head", "a".repeat(40), "refsVersion", "b".repeat(64), "branches", List.of(), "remotes", List.of())));
            assertThat(inspect(context, "refs").path("operation").asText()).isEqualTo("refs");
            var switchTarget = inspect(context, "refs").path("data").path("target").asText();
            assertThat(switchTarget).matches("[0-9a-f]{64}");
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor",
                    Map.of("operation", "fetch"))).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
            var switchRequest = Map.<String, Object>of("workspaceId", workspace, "cwdRelative", ".",
                    "operation", "switchBranch", "target", switchTarget, "requestId", "switch-1",
                    "name", "topic", "expectedHead", "b".repeat(40), "refsVersion", "c".repeat(64));
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor", switchRequest))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("switchBranch"))).thenReturn(1);
            assertThat(summary(context).gitOperations()).containsExactly("preview", "stage", "refs", "createBranch", "switchBranch");
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor", switchRequest))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(503);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                    });
            verify(runner).begin(any(), anyLong(), any(), any());
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor",
                    Map.of("sessionId", "session-1", "operation", "switchBranch")))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("refs"))).thenReturn(0);
            assertThat(summary(context).gitOperations()).containsExactly("preview", "stage");
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor", switchRequest))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("refs"))).thenReturn(1);
            assertThatThrownBy(() -> context.getBean(WorkspaceGitCommands.class).handle("tenant", "actor",
                    Map.of("sessionId", "session-1", "operation", "preview"))).isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
            clearInvocations(runner);
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("preview"))).thenReturn(2);
            assertThat(summary(context).gitOperations()).isEmpty();
            assertThatThrownBy(() -> inspect(context, "preview")).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
            });
            verifyNoInteractions(runner);
        }
    }

    @Test
    void malformedLocatorArgumentsReturnProtocolInvalidRequest() {
        try (var context = context("none")) {
            var commands = context.getBean(WorkspaceGitCommands.class);
            assertThatThrownBy(() -> commands.handle("tenant", "actor",
                    Map.of("workspaceId", 123, "cwdRelative", "src", "operation", "preview")))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_request");
                    });
            assertThatThrownBy(() -> commands.handle("tenant", "actor",
                    Map.of("workspaceId", workspace, "cwdRelative", "../outside", "operation", "preview")))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_request");
                    });
            verifyNoInteractions(runner);
        }
    }

    @Test
    void subdirectoryGrantAllowsDirectCommandsWithoutRootHints() throws Exception {
        try (var context = context("none")) {
            var root = guard.verifiedRoot(files.scope("tenant", "actor", workspace, "src").binding()).resolve("src");
            git(root, "init", "-b", "main");
            git(root, "commit", "--allow-empty", "-m", "base");
            when(runner.inspect(argThat(target -> target != null && root.equals(target.root())),
                    eq(Map.of("operation", "preview")))).thenReturn(Map.of("operation", "preview", "data",
                    Map.of("v", 1, "head", "a".repeat(40), "previewId", "b".repeat(64), "files", List.of(), "stagedPatch", "")));
            var locator = new Locator(null, workspace, "src");
            when(supervisor.exclusive(argThat(binding -> "src".equals(binding.getCwdRelative())), anyString())).thenReturn(true);
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("preview"))).thenReturn(1);
            when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("stage"))).thenReturn(1);
            assertThat(summary(context).gitOperations()).isEmpty();
            var commands = context.getBean(WorkspaceGitCommands.class);
            var preview = (Map<?, ?>) commands.handle("tenant", "actor",
                    Map.of("workspaceId", workspace, "cwdRelative", "src", "operation", "preview")).get("data");
            var request = new HashMap<String, Object>(Map.of("workspaceId", workspace, "cwdRelative", "src",
                    "operation", "stage", "requestId", "granted-stage-1", "target", preview.get("target"),
                    "expectedHead", preview.get("head"), "previewId", preview.get("previewId"),
                    "files", List.of(Map.of("path", "a.txt", "version", "d".repeat(64)))));
            when(runner.begin(anyString(), anyLong(), any(), any()))
                    .thenThrow(new ManagedAgentException(503, "runner_reached", "reached begin"));
            assertThatThrownBy(() -> commands.handle("tenant", "actor", request))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("runner_reached"));
            verify(runner).begin(anyString(), anyLong(), any(), any());
        }
    }

    @Test
    void busyFenceOmitsHintsButPreservesRetryableCommandRefusal() throws Exception {
        var root = guard.verifiedRoot(files.scope("tenant", "actor", workspace, ".").binding());
        git(root, "init", "-b", "main");
        git(root, "commit", "--allow-empty", "-m", "base");
        var locator = new Locator(null, workspace, ".");
        when(supervisor.exclusive(any(), anyString())).thenReturn(true);
        when(supervisor.authorizedIndexVersion(any(), anyString(), eq("actor"), eq(locator), eq("preview"))).thenReturn(1);
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        var target = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, supervisor::exclusive)
                .resolve("tenant", "actor", locator, "preview");
        new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles()).acquire(target.binding(),
                target.physicalId(), target.commonId(), target.worktreeId(), "a".repeat(32), 1, ignored -> {});
        try (var context = context("none")) {
            assertThat(json.valueToTree(summary(context)).has("gitOperations")).isFalse();
            assertThatThrownBy(() -> inspect(context, "preview")).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                assertThat(error.isRetryable()).isTrue();
                assertThat(error.getCode()).isEqualTo("workspace_busy");
            });
            verifyNoInteractions(runner, verifier);
        }
    }
}
