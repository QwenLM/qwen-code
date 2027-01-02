package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class WorkspaceFileStoreTest extends WorkspaceFileStoreFixture {
    @Test
    void listIdentityRejectsSessionScopedAndNonLocalWorkspaces() {
        var github = Map.<String, Object>of("protocolVersion", 1, "operation", "listIdentity");
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            assertThatThrownBy(() -> files.github("tenant", "actor", session("session"), github))
                    .isInstanceOfSatisfying(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));

            var remote = properties.getRuntimeBroker().getSsh();
            remote.setEnabled(true);
            remote.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                    List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
            registry.configureSsh(properties);
            jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?", "{\"nodeId\":\"mac\"}");
            try {
                assertThatThrownBy(() -> files.github("tenant", "actor",
                        new WorkspaceFileStore.Locator(null, workspace, "."), github))
                        .isInstanceOfSatisfying(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class,
                                error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            } finally {
                remote.setEnabled(false);
            }
            process.verifyNoInteractions();
        }
    }

    private WorkspaceFileStore.Locator session(String id) {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, owner_actor_key)"
                + " SELECT tenant_id, ?, ?, 0, 0, workspace_id, workspace_generation, storage_id, 'src', ?, 7, config_ref, policy_ref, ?"
                + " FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?", id, "agent", binding.getContextConfigRef(),
                ManagedWorkspaceRegistry.actorKey("tenant", "actor"), "tenant", workspace);
        return new WorkspaceFileStore.Locator(id, null, null);
    }

    @Test
    void inspectUsesTheReadyWorktreeCreationCommitAndDiscardsLateResults() throws Exception {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        session("session");
        Map<String, Object> query = Map.of("sessionId", "session", "operation", "changes");
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
        var store = VerificationFixtures.configure(new JdbcSessionWorktreeStore(jdbc, registry, guard));
        var location = store.source("tenant", "actor", new WorkspaceSelection(workspace, "src"));
        var binding = location.resolved().binding();
        Path repo = location.root().resolve("src");
        SessionWorktreeStoreTest.git(repo, "init", "-b", "main");
        SessionWorktreeStoreTest.git(repo, "commit", "--allow-empty", "-m", "base");
        String id = UUID.randomUUID().toString().replace("-", "");
        String cwd = SessionWorktreeGit.CONTAINER + "/" + id;
        String base;
        try (var git = new SessionWorktreeGit(new ChildWorktreeGit("git", java.time.Duration.ofSeconds(10)))) {
            var source = git.source(location.root(), "src", null);
            base = source.commit();
            var plan = new Plan("tenant", workspace, binding.getWorkspaceGeneration(), binding.getStorageId(), "src",
                    binding.getContextConfigRef(), binding.getContextRevision(), location.root().toString(), SessionWorktreeGit.identity(location.root()),
                    source.repositoryRelative(), source.offset(), source.commonDirectory(), source.commonIdentity(), null,
                    base, id, cwd, cwd, "worktree-managed-" + id);
            jdbc.update("UPDATE ma_session SET cwd_relative = ?", cwd);
            new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()))
                    .executeWithoutResult(status -> store.admit("tenant", "actor", "session", plan, location.resolved()));
            assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
            var claim = store.claim(store.due().getFirst(), "owner", 120000);
            assertThat(store.complete(claim, "owner", "READY", git.prepare(plan), null)).isTrue();
        }
        SessionWorktreeStoreTest.git(location.root().resolve(cwd), "commit", "--allow-empty", "-m", "later");
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "other", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getStatus()).isEqualTo(404));
        verifyNoInteractions(local, ssh);
        var locator = new WorkspaceFileStore.Locator("session", null, null);
        Map<String, Object> discovery = Map.of("operation", "capabilities");
        when(local.gitSupport(anyString(), anyString())).thenReturn(WorkspaceFileProcess.GitSupport.READ,
                WorkspaceFileProcess.GitSupport.READ_AND_INSPECT);
        long revision = JdbcSessionWorktreeStore.find(jdbc, "tenant", "session").revision();
        for (boolean inspect : List.of(false, true)) {
            assertThat(files.git("tenant", "actor", locator, discovery)).containsEntry("data", Map.of("v", 1,
                    "gitRead", true, "gitInspect", inspect, "workspaceId", workspace, "cwdRelative", cwd,
                    "sessionId", "session", "worktreeId", id, "worktreeRevision", revision));
        }
        var versions = new java.util.ArrayList<String>();
        when(local.readGit(anyString(), anyString(), any())).thenAnswer(call -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            Map<String, Object> request = call.getArgument(2);
            assertThat(request).containsEntry("operation", "probe").containsEntry("cwdRelative", cwd)
                    .containsKeys("sessionFileScope", "localRootIdentity").doesNotContainKeys("auth", "github", "files", "git");
            var probe = (Map<?, ?>) request.get("inspect");
            String version = (String) probe.get("scopeVersion");
            assertThat(version).matches("[0-9a-f]{64}");
            versions.add(version);
            String snapshot = DigestUtils.sha256Hex(version + ":unchanged");
            if ("patch".equals(probe.get("operation"))) {
                if (!snapshot.equals(probe.get("snapshot"))) {
                    return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1,
                            "error", Map.of("code", "workspace_git_conflict")));
                }
                return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "operation", "patch",
                        "data", Map.of("v", 1, "patch", "diff --git a/a b/a\n")));
            }
            assertThat(probe).isEqualTo(Map.of("protocolVersion", 1, "operation", "changes", "baseCommit", base, "scopeVersion", version));
            var data = Map.of("v", 1, "baseCommit", base, "head", "c".repeat(base.length()), "snapshot", snapshot, "files", List.of());
            return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "operation", "changes", "data", data));
        });
        var first = new WorkspaceGitInspector(files).inspect("tenant", "actor", query);
        Map<String, Object> patch = Map.of("sessionId", "session", "operation", "patch", "snapshot", ((Map<?, ?>) first.get("data")).get("snapshot"));
        assertThat(new WorkspaceGitInspector(files).inspect("tenant", "actor", patch)).containsEntry("operation", "patch");
        jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1");
        assertThat(new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isNotEqualTo(first);
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", patch)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_conflict"));
        assertThat(versions.get(0)).isEqualTo(versions.get(1)).isNotEqualTo(versions.get(2));
        assertThat(versions.get(2)).isEqualTo(versions.get(3));
        org.mockito.Mockito.doAnswer(call -> {
            jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1");
            return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "operation", "changes", "data", first.get("data")));
        }).when(local).readGit(anyString(), anyString(), any());
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        org.mockito.Mockito.doThrow(new RuntimeBrokerException(400, "invalid_request", "bad", false))
                .doThrow(new RuntimeBrokerException(409, "workspace_files_unsupported", "no", false))
                .doThrow(new RuntimeBrokerException(502, "workspace_git_unavailable", "secret", false))
                .when(local).readGit(anyString(), anyString(), any());
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                });
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor", query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                });
        when(local.gitSupport(anyString(), anyString())).thenAnswer(call -> {
            jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED' WHERE tenant_id = 'tenant' AND session_id = 'session'");
            return WorkspaceFileProcess.GitSupport.READ_AND_INSPECT;
        });
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, discovery)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
    }

    @Test
    void discoveryOmitsInspectWhenBaseCommitIsNotAnObjectId() throws Exception {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        session("base-oid");
        var store = VerificationFixtures.configure(new JdbcSessionWorktreeStore(jdbc, registry, guard));
        var location = store.source("tenant", "actor", new WorkspaceSelection(workspace, "src"));
        var binding = location.resolved().binding();
        Path repo = location.root().resolve("src");
        SessionWorktreeStoreTest.git(repo, "init", "-b", "main");
        SessionWorktreeStoreTest.git(repo, "commit", "--allow-empty", "-m", "base");
        String id = UUID.randomUUID().toString().replace("-", "");
        String cwd = SessionWorktreeGit.CONTAINER + "/" + id;
        try (var git = new SessionWorktreeGit(new ChildWorktreeGit("git", java.time.Duration.ofSeconds(10)))) {
            var source = git.source(location.root(), "src", null);
            var plan = new Plan("tenant", workspace, binding.getWorkspaceGeneration(), binding.getStorageId(), "src",
                    binding.getContextConfigRef(), binding.getContextRevision(), location.root().toString(),
                    SessionWorktreeGit.identity(location.root()), source.repositoryRelative(), source.offset(),
                    source.commonDirectory(), source.commonIdentity(), null, "0".repeat(40), id, cwd, cwd, "worktree-managed-" + id);
            Files.createDirectories(Path.of(location.root().toString()).resolve(cwd));
            jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE session_id = 'base-oid'", cwd);
            new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()))
                    .executeWithoutResult(status -> store.admit("tenant", "actor", "base-oid", plan, location.resolved()));
            var claim = store.claim(store.due().getFirst(), "owner", 120000);
            assertThat(store.complete(claim, "owner", "READY", "{}", null)).isTrue();
        }
        var wtFiles = org.mockito.Mockito.mock(WorktreeFiles.class);
        when(wtFiles.verify(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any())).thenReturn("ok");
        when(wtFiles.currentBranch("ok")).thenReturn("main");
        files.configureWorktreeFiles(wtFiles);
        when(local.gitSupport(anyString(), anyString())).thenReturn(WorkspaceFileProcess.GitSupport.READ_AND_INSPECT);
        var data = (Map<?, ?>) files.git("tenant", "actor", new WorkspaceFileStore.Locator("base-oid", null, null),
                Map.of("operation", "capabilities")).get("data");
        assertThat(data.get("gitRead")).isEqualTo(true);
        assertThat(data.get("gitInspect")).isEqualTo(false);
    }

    @Test
    void inspectRejectsWorkspaceReaderWithoutWorkerDispatch() {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        session("reader-session");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> new WorkspaceGitInspector(files).inspect("tenant", "actor",
                Map.of("sessionId", "reader-session", "operation", "changes")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                });
        verifyNoInteractions(local, ssh);
    }

    @Test
    void maintenanceBlockedWorktreeMapsToGitScopeInvalidBeforeDispatch() {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        var locator = session("sess-blocked-wt");
        jdbc.update("UPDATE ma_session SET cwd_relative = '.qwen-managed-worktrees/wt-blocked' WHERE session_id = ?",
                "sess-blocked-wt");
        var binding = files.scope("tenant", "actor", locator).binding();
        var plan = new com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan(
                "tenant", binding.getWorkspaceId(), binding.getWorkspaceGeneration(), binding.getStorageId(), ".",
                binding.getContextConfigRef(), 1, temp.resolve("root").toString(), "r", ".", ".",
                temp.resolve("root/.git").toString(), "c", "HEAD", "0".repeat(40), "wt-blocked",
                ".qwen-managed-worktrees/wt-blocked", ".qwen-managed-worktrees/wt-blocked", "b");
        String opId = UUID.randomUUID().toString().replace("-", "");
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                        + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, failure_code, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'sess-blocked-wt', ?, ?, 'phys', 'wt-blocked', 'actor', 'BLOCKED', 1, ?, ?, 'maintenance_stop_unverified', 1, 1)",
                binding.getWorkspaceId(), binding.getStorageId(), new ObjectMapper().valueToTree(plan).toString(), opId);
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.SESSION_WORKTREE, opId,
                WorkspaceOperations.values("session_id", "sess-blocked-wt", "state", "BLOCKED", "phase", "BLOCKED"));
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, Map.of("operation", "status")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("workspace_git_scope_invalid");
                });
        verifyNoInteractions(local);
    }

    @Test
    void oversizedLocalGitProbeIsAnInvalidRequest() {
        properties.getRuntimeBroker().setNodeExecutable("node");
        properties.getRuntimeBroker().setWorkerEntry("unused.js");
        var locator = new WorkspaceFileStore.Locator(null, workspace, ".");
        assertThatThrownBy(() -> files.git("tenant", "actor", locator,
                Map.of("operation", "diffFile", "path", "a".repeat(65536))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
    }

    @Test
    void discoveryRejectsReservedDirectoriesBeforeWorkerHelp() throws Exception {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        when(local.gitSupport(anyString(), anyString())).thenReturn(WorkspaceFileProcess.GitSupport.READ);
        Map<String, Object> query = Map.of("operation", "capabilities");
        Path root = Path.of(guard.fileRoot(files.scope("tenant", "actor", workspace, ".").binding()).get("root"));
        for (String cwd : List.of("src/.git", ".QWEN-child-workspaces", "src/.qwen-managed-data/nested")) {
            Files.createDirectories(root.resolve(cwd));
            var locator = new WorkspaceFileStore.Locator(null, workspace, cwd);
            assertThatThrownBy(() -> files.git("tenant", "actor", locator, query))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid");
                    });
        }
        verifyNoInteractions(local, ssh);
        Files.createDirectory(root.resolve("empty"));
        for (String cwd : List.of(".", "empty")) {
            var locator = new WorkspaceFileStore.Locator(null, workspace, cwd);
            assertThat(files.git("tenant", "actor", locator, query)).containsEntry("operation", "capabilities");
        }
    }

    @Test
    void discoveryRejectsCsiStorageBeforeWorkerHelp() {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
        var locator = new WorkspaceFileStore.Locator(null, workspace, ".");
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                });
        verifyNoInteractions(local, ssh);
    }

    @Test
    void discoveryRejectsWorkspaceRootReplacementDuringHelp() throws Exception {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        var locator = new WorkspaceFileStore.Locator(null, workspace, "src");
        Path root = Path.of(guard.fileRoot(files.scope("tenant", "actor", workspace, "src").binding()).get("root"));
        Path moved = root.resolveSibling(root.getFileName() + "-replaced");
        Files.createDirectories(root.resolve("src"));
        when(local.gitSupport(anyString(), anyString())).thenAnswer(call -> {
            Files.move(root, moved);
            Files.createDirectories(root.resolve("src"));
            return WorkspaceFileProcess.GitSupport.READ;
        });
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        e -> {
                            assertThat(e.getStatus()).isEqualTo(409);
                            assertThat(e.getCode()).isEqualTo("workspace_file_scope_changed");
                        });
        org.mockito.Mockito.verify(local).gitSupport(anyString(), anyString());
    }

    @Test
    void discoveryIsScopedToTheActorAndLocatorAndRechecksAfterHelp() {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        var personal = session("personal");
        var locator = new WorkspaceFileStore.Locator(null, workspace, "src");
        Map<String, Object> query = Map.of("operation", "capabilities");
        assertThatThrownBy(() -> WorkspaceGitProtocol.capabilities(null, null, Map.of("workspaceGit", 2), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(409));
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities", "gitInspect", true)))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> files.git("tenant", "other", locator, query)).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(local, ssh);
        when(local.gitSupport(anyString(), anyString())).thenReturn(WorkspaceFileProcess.GitSupport.READ_AND_INSPECT);
        assertThat(files.git("tenant", "actor", personal, query)).containsEntry("data", Map.of("v", 1, "gitRead", true,
                "gitInspect", false, "sessionId", "personal", "workspaceId", workspace, "cwdRelative", "src"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> files.git("tenant", "actor", personal, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        assertThat(files.git("tenant", "actor", locator, query)).isEqualTo(Map.of("operation", "capabilities", "data",
                Map.of("v", 1, "gitRead", true, "gitInspect", false, "workspaceId", workspace, "cwdRelative", "src")));
        org.mockito.Mockito.verify(local, org.mockito.Mockito.times(2)).gitSupport(anyString(), anyString());
        org.mockito.Mockito.clearInvocations(local);

        when(local.gitSupport(anyString(), anyString()))
                .thenThrow(new com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException(409, "workspace_files_unsupported", "no git", false))
                .thenThrow(new com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException(503, "worker_down", "down", true))
                .thenReturn(null);
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getCode()).isEqualTo("workspace_git_unsupported"));
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getCode()).isEqualTo("workspace_git_unavailable"));
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getCode()).isEqualTo("workspace_git_unsupported"));
        org.mockito.Mockito.verify(local, org.mockito.Mockito.times(3)).gitSupport(anyString(), anyString());
        org.mockito.Mockito.clearInvocations(local);

        when(local.gitSupport(anyString(), anyString())).thenAnswer(call -> {
            jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
            return WorkspaceFileProcess.GitSupport.READ;
        });
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getCode()).isEqualTo("workspace_file_scope_changed"));
        org.mockito.Mockito.verify(local, org.mockito.Mockito.times(1)).gitSupport(anyString(), anyString());
        org.mockito.Mockito.clearInvocations(local);

        when(local.gitSupport(anyString(), anyString())).thenAnswer(call -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            jdbc.update("DELETE FROM ma_workspace_access");
            return WorkspaceFileProcess.GitSupport.READ;
        });
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getStatus()).isEqualTo(404));
        org.mockito.Mockito.verify(local, org.mockito.Mockito.times(1)).gitSupport(anyString(), anyString());
        org.mockito.Mockito.verifyNoMoreInteractions(local, ssh);
    }

    @Test
    void gitRechecksReaderScopeAndNeverDispatchesAnUnverifiedSession() {
        var local = org.mockito.Mockito.mock(WorkspaceFileProcess.class);
        files.configureLocalFiles(local);
        var personal = session("personal");
        var locator = new WorkspaceFileStore.Locator(null, workspace, ".");
        Map<String, Object> query = Map.of("operation", "log");
        jdbc.update("UPDATE ma_session SET cwd_relative = ?", ".qwen-managed-worktrees/gone");
        assertThatThrownBy(() -> files.git("tenant", "actor", personal, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> files.git("tenant", "actor", personal, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        assertThatThrownBy(() -> files.git("tenant", "other", locator, query)).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(local, ssh);
        when(local.readGit(anyString(), anyString(), any())).thenAnswer(call -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            Map<String, Object> request = call.getArgument(2);
            assertThat(request).containsEntry("operation", "probe").containsKey("localRootIdentity")
                    .doesNotContainKeys("auth", "github", "files", "sessionFileScope")
                    .containsEntry("git", Map.of("protocolVersion", 1, "operation", "log", "skip", 0, "limit", 50));
            jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
            return Map.of("qwenVersion", "test", "git", Map.of("protocolVersion", 1, "operation", "log",
                    "data", Map.of("v", 1, "available", true, "entries", List.of(), "hasMore", false)));
        });
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
        jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
        assertThatThrownBy(() -> files.git("tenant", "actor", locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
    }

    @Test
    void personalSessionLocatorDoesNotChangeSharedWorkspaceFileAccess() {
        var locator = session("personal");
        jdbc.update("UPDATE ma_session SET owner_only=1 WHERE tenant_id=? AND session_id=?", "tenant", "personal");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "other"));
        assertThat(files.scope("tenant", "actor", locator).binding().getCwdRelative()).isEqualTo("src");
        assertThat(files.scope("tenant", "other", workspace, ".").binding().getWorkspaceId()).isEqualTo(workspace);
        assertThatThrownBy(() -> files.scope("tenant", "other", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    @Test
    void sessionFilesPreservePinnedContextButRequireTheSshNodeActorAllowlist() {
        var locator = session("session");
        var remote = properties.getRuntimeBroker().getSsh();
        remote.setEnabled(true);
        remote.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        registry.configureSsh(properties);
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?", "{\"nodeId\":\"mac\"}");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "unlisted"));
        var allowed = files.scope("tenant", "actor", locator);
        assertThat(allowed.binding().getCwdRelative()).isEqualTo("src");
        assertThat(allowed.binding().getContextRevision()).isEqualTo(7);
        assertThatThrownBy(() -> files.scope("tenant", "unlisted", workspace, "."))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.scope("tenant", "unlisted", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.query("tenant", "unlisted", locator, ".", "", null))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.read("tenant", "unlisted", locator, "a.txt", allowed.revision()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        var uploads = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileUploadStore(files, registry, guard, ssh, properties, jdbc,
                new DataSourceTransactionManager(jdbc.getDataSource()), new ObjectMapper(), Runnable::run));
        assertThatThrownBy(() -> uploads.upload("tenant", "unlisted", locator, "a.txt", allowed.revision(),
                UUID.randomUUID().toString(), new java.io.ByteArrayInputStream(new byte[] {1}), 1))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", Integer.class)).isZero();
        verifyNoInteractions(ssh);
        remote.setEnabled(false);
        assertThatThrownBy(() -> files.scope("tenant", "actor", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
    }

    @Test
    void sessionUsesPersistedContextAndWorkspaceAccessInsteadOfReconstructingScope() {
        var locator = session("session");
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo("src");
                assertThat(request).doesNotContainKey("sessionFileScope");
                return result();
            });
            var first = files.query("tenant", "actor", locator, ".", "", null);
            var direct = files.query("tenant", "actor", workspace, "src", ".", "", null);
            assertThat(first.scopeRevision()).isNotEqualTo(direct.scopeRevision());
            jdbc.update("UPDATE ma_session SET context_revision = 8 WHERE session_id = ?", "session");
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", first.scopeRevision()))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        }
    }

    @Test
    void anotherWorkspaceOperatorCanReadSessionFilesUntilTheSessionIsDeleted() {
        var locator = session("session");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "operator"));
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(result());
            assertThat(files.query("tenant", "operator", locator, ".", "", null).entries()).isNotEmpty();
            jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?", "tenant", "session");
            process.clearInvocations();
            assertThatThrownBy(() -> files.query("tenant", "operator", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void unreadySessionCannotReachTheFileProcess() {
        var locator = session("session");
        try (var worktrees = mockStatic(JdbcSessionWorktreeStore.class); var process = mockStatic(WorkspaceFileProcess.class)) {
            worktrees.when(() -> JdbcSessionWorktreeStore.descriptor(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenReturn(new com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor(
                            "worktree-1", "session", "workspace", "blocked", "main", "base", "src", null, 1L, "worktree_not_ready"));
            worktrees.when(() -> JdbcSessionWorktreeStore.requireReady(any(com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor.class)))
                    .thenThrow(new ManagedAgentException(409, "worktree_not_ready", "Not ready"));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("worktree_not_ready"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void worktreeFileScopeIncludesActualContextDigestAndFrozenDirectoryIdentity() throws Exception {
        var locator = session("session");
        String cwd = ".qwen-managed-worktrees/owned/src";
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        Path root = Path.of((String) guard.fileRoot(binding).get("root"));
        Files.createDirectories(root.resolve(cwd));
        var identity = Files.readAttributes(root.resolve(".qwen-managed-worktrees/owned"), "unix:dev,ino");
        jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE session_id = ?", cwd, "session");
        try (var worktrees = mockStatic(JdbcSessionWorktreeStore.class); var process = mockStatic(WorkspaceFileProcess.class)) {
            worktrees.when(() -> JdbcSessionWorktreeStore.descriptor(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenReturn(new JdbcSessionWorktreeStore.Descriptor("owned", "session", workspace, "ready", "branch", "a".repeat(40), cwd, "op", 2, null));
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                Map<?, ?> proof = (Map<?, ?>) request.get("sessionFileScope");
                var actual = new com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding("tenant", workspace,
                        binding.getWorkspaceGeneration(), binding.getStorageId(), cwd, binding.getContextConfigRef(), 7);
                assertThat(proof.get("sessionId")).isEqualTo("session");
                assertThat(proof.get("contextDigest")).isEqualTo(actual.getContextDigest());
                assertThat(proof.get("worktreeRevision")).isEqualTo(2L);
                assertThat(proof.get("worktreeRootIdentity")).isEqualTo(Map.of("device", identity.get("dev").toString(), "inode", identity.get("ino").toString()));
                return result();
            });
            String revision = files.query("tenant", "actor", locator, ".", "", null).scopeRevision();
            worktrees.when(() -> JdbcSessionWorktreeStore.descriptor(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenReturn(new JdbcSessionWorktreeStore.Descriptor("owned", "session", workspace, "ready", "branch", "a".repeat(40), cwd, "op", 3, null));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
        }
    }

    @Test
    void disabledDeploymentRefusesQueryAndReadBeforeFileIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            properties.getHarness().setWorkspaceFilesEnabled(false);
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_disabled"));
            assertThatThrownBy(() -> files.read("tenant", "actor", workspace, ".", "a.txt", "old"))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_files_disabled"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void queriesOutsideTransactionsAndReadsExactBytesAtSameScope() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                return result();
            });
            var page = query();
            assertThat(page.entries()).containsExactly(new WorkspaceFileStore.Entry("a.txt", "a.txt", "file"));
            String text = "\uFEFFhello\r\n你好";
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files",
                    Map.of("protocolVersion", 1, "path", "a.txt", "name", "a.txt", "text", text,
                            "sha256", DigestUtils.sha256Hex(text.getBytes(java.nio.charset.StandardCharsets.UTF_8)))));
            var read = files.read("tenant", "actor", workspace, ".", "a.txt", page.scopeRevision());
            assertThat(read.text()).isEqualTo(text);
            assertThat(read.scopeRevision()).isEqualTo(page.scopeRevision());
        }
    }

    @Test
    void pagesAreScopedAndAnOlderCliCannotSilentlyReplayTheFirstPage() {
        var locator = session("session");
        String cursor = "1." + "b".repeat(64);
        String revision = files.readScope("tenant", "actor", locator).revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<?, ?> request = call.getArgument(2);
                var fields = (Map<?, ?>) request.get("files");
                assertThat(fields.get("scopeRevision")).isEqualTo(revision);
                assertThat(fields.get("operation")).isEqualTo("query");
                if (!fields.containsKey("cursor")) {
                    return Map.of("files", Map.of("protocolVersion", 1, "entries", List.of(new WorkspaceFileStore.Entry("a", "a", "file")),
                            "directory", ".", "truncated", true, "nextCursor", cursor, "maxEditBytes", 262144));
                }
                assertThat(fields.get("cursor")).isEqualTo(cursor);
                return Map.of("files", Map.of("protocolVersion", 1, "entries", List.of(new WorkspaceFileStore.Entry("b", "b", "file")),
                        "directory", ".", "truncated", false, "cursor", cursor, "maxEditBytes", "262144"));
            });
            var first = files.query("tenant", "actor", locator, ".", "", null);
            assertThat(first.maxEditBytes()).isEqualTo(262144);
            assertThat(first.nextCursor()).isEqualTo(cursor);
            var second = files.query("tenant", "actor", locator, ".", "", first.scopeRevision(), first.nextCursor());
            assertThat(second.entries()).containsExactly(new WorkspaceFileStore.Entry("b", "b", "file"));
            assertThat(second.nextCursor()).isNull();
            assertThat(second.maxEditBytes()).isNull();
            process.reset();
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(result());
            assertThat(files.query("tenant", "actor", locator, ".", "", null).maxEditBytes()).isNull();
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", revision, cursor))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_unavailable"));
            process.clearInvocations();
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", null, cursor)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "a", revision, cursor)).isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_session SET context_revision = 8 WHERE session_id = ?", "session");
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", revision, cursor))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            process.verifyNoInteractions();
        }
    }

    private static Map<String, Object> frame(byte[] bytes, int offset) {
        var chunk = Arrays.copyOfRange(bytes, offset, Math.min(offset + 40960, bytes.length));
        return new LinkedHashMap<>(Map.of("protocolVersion", 1, "path", "nested/a.txt", "offset", offset,
                "byteLength", bytes.length, "sha256", DigestUtils.sha256Hex(bytes), "snapshot", "c".repeat(64),
                "data", Base64.getEncoder().encodeToString(chunk)));
    }

    @Test
    void editorAssemblesBytesAcrossCodePointsAndPreservesEmptyFilesWithoutWideningReferences() {
        var locator = session("session");
        String revision = files.readScope("tenant", "actor", locator).revision();
        String text = "\uFEFF" + "x".repeat(40956) + "你好\r\n" + "y".repeat(262144 - 40967);
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                Map<?, ?> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo("src");
                var fields = (Map<?, ?>) request.get("files");
                assertThat(fields.get("operation")).isEqualTo("read-editor");
                assertThat(fields.get("path")).isEqualTo("nested/a.txt");
                int offset = (int) fields.get("offset");
                assertThat(fields.get("snapshot")).isEqualTo(offset == 0 ? null : "c".repeat(64));
                return Map.of("files", frame(bytes, offset));
            });
            var file = files.readEditor("tenant", "actor", locator, "nested/a.txt", revision);
            assertThat(file).isEqualTo(new WorkspaceFileStore.FileResult(revision, "nested/a.txt", "a.txt", "text/plain",
                    text, 262144, DigestUtils.sha256Hex(bytes)));
            process.reset();
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files", frame(new byte[0], 0)));
            assertThat(files.readEditor("tenant", "actor", locator, "nested/a.txt", revision).text()).isEmpty();
            for (String reference : List.of("", "x".repeat(24577))) {
                process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files",
                        Map.of("protocolVersion", 1, "path", "nested/a.txt", "text", reference, "sha256", DigestUtils.sha256Hex(reference))));
                assertThatThrownBy(() -> files.read("tenant", "actor", locator, "nested/a.txt", revision)).isInstanceOf(ManagedAgentException.class);
            }
        }
    }

    @Test
    void refusesMalformedIncompleteAndMixedEditorSnapshotsAndRechecksTheLastGrant() {
        var locator = session("session");
        String revision = files.readScope("tenant", "actor", locator).revision();
        byte[] bytes = "x".repeat(40961).getBytes(StandardCharsets.UTF_8);
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            for (byte[] invalid : List.of(new byte[] {0}, new byte[] {(byte) 255}, new byte[262145])) {
                process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files", frame(invalid, 0)));
                assertThatThrownBy(() -> files.readEditor("tenant", "actor", locator, "nested/a.txt", revision))
                        .isInstanceOf(ManagedAgentException.class);
            }
            for (var change : List.of(Map.entry("offset", 0), Map.entry("path", "other"), Map.entry("snapshot", "d".repeat(64)),
                    Map.entry("byteLength", 40962), Map.entry("sha256", "a".repeat(64)), Map.entry("data", ""),
                    Map.entry("data", "!!!!"), Map.entry("data", "eQ=="))) {
                var last = frame(bytes, 40960);
                last.put(change.getKey(), change.getValue());
                process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any()))
                        .thenReturn(Map.of("files", frame(bytes, 0))).thenReturn(Map.of("files", last));
                assertThatThrownBy(() -> files.readEditor("tenant", "actor", locator, "nested/a.txt", revision))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_unavailable"));
            }
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any()))
                    .thenReturn(Map.of("files", frame(bytes, 0))).thenAnswer(call -> {
                        jdbc.update("DELETE FROM ma_workspace_access");
                        return Map.of("files", frame(bytes, 40960));
                    });
            assertThatThrownBy(() -> files.readEditor("tenant", "actor", locator, "nested/a.txt", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        }
    }

    @Test
    void editorUsesThePinnedSshBindingAndDoesNotFallBackToLocalStorage() {
        var locator = session("session");
        var remote = properties.getRuntimeBroker().getSsh();
        remote.setEnabled(true);
        remote.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        registry.configureSsh(properties);
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?", "{\"nodeId\":\"mac\"}");
        String revision = files.readScope("tenant", "actor", locator).revision();
        byte[] bytes = "y".repeat(40961).getBytes(StandardCharsets.UTF_8);
        when(ssh.files(any(), any(), any())).thenAnswer(call -> {
            assertThat(call.<ContextBinding>getArgument(0).getCwdRelative()).isEqualTo("src");
            Map<String, Object> request = call.getArgument(2);
            assertThat(request.get("operation")).isEqualTo("read-editor");
            return Map.of("files", frame(bytes, (int) request.get("offset")));
        });
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            assertThat(files.readEditor("tenant", "actor", locator, "nested/a.txt", revision).byteLength()).isEqualTo(bytes.length);
            remote.setEnabled(false);
            assertThatThrownBy(() -> files.readEditor("tenant", "actor", locator, "nested/a.txt", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void readsInstructionFilesRecursivelyWithPagingLegacyFallbackAndBounds() {
        properties.getHarness().setWorkspaceFilesEnabled(false);
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            // Legacy worker ignores recursive and answers without next or truncated.
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                Map<?, ?> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo(".");
                assertThat(request.get("files")).isEqualTo(
                        Map.of("protocolVersion", 1, "operation", "instructions", "recursive", true));
                return Map.of("files", Map.of("protocolVersion", 1, "files",
                        List.of(Map.of("name", "QWEN.md", "text", "q"))));
            });
            assertThat(files.instructionFiles("tenant", workspace))
                    .isEqualTo(new InstructionTexts.InstructionSet(
                            List.of(new InstructionTexts.InstructionFile("QWEN.md", "q")), false));

            // Paged worker reply collects across pages until next is absent.
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<?, ?> fileReq = (Map<?, ?>) ((Map<?, ?>) call.getArgument(2)).get("files");
                if (!fileReq.containsKey("after")) {
                    return Map.of("files", Map.of("protocolVersion", 1,
                            "files", List.of(Map.of("name", "QWEN.md", "text", "root")),
                            "next", "QWEN.md", "truncated", false));
                }
                assertThat(fileReq.get("after")).isEqualTo("QWEN.md");
                return Map.of("files", Map.of("protocolVersion", 1,
                        "files", List.of(Map.of("name", "packages/a/QWEN.md", "text", "sub")),
                        "truncated", false));
            });
            assertThat(files.instructionFiles("tenant", workspace))
                    .isEqualTo(new InstructionTexts.InstructionSet(List.of(
                            new InstructionTexts.InstructionFile("QWEN.md", "root"),
                            new InstructionTexts.InstructionFile("packages/a/QWEN.md", "sub")), false));

            // Stops and marks truncated after 12 calls.
            var callIndex = new java.util.concurrent.atomic.AtomicInteger();
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                int i = callIndex.incrementAndGet();
                String name = String.format("d%02d/QWEN.md", i);
                return Map.of("files", Map.of("protocolVersion", 1,
                        "files", List.of(Map.of("name", name, "text", "r" + i)),
                        "next", name, "truncated", false));
            });
            var cappedByCalls = files.instructionFiles("tenant", workspace);
            assertThat(cappedByCalls.truncated()).isTrue();
            assertThat(cappedByCalls.files()).hasSize(12);
            assertThat(callIndex.get()).isEqualTo(12);

            // Stops and marks truncated at the 30 s deadline.
            var tick = new java.util.concurrent.atomic.AtomicLong(0L);
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(
                    Map.of("files", Map.of("protocolVersion", 1,
                            "files", List.of(Map.of("name", "a/QWEN.md", "text", "a")),
                            "next", "a/QWEN.md", "truncated", false)));
            var cappedByTime = files.instructionFiles("tenant", workspace, () -> tick.getAndAdd(31_000_000_000L));
            assertThat(cappedByTime.truncated()).isTrue();
            assertThat(cappedByTime.files()).hasSize(1);

            // Stops and marks truncated at the 512 KiB total-byte bound.
            var bytePage = new java.util.concurrent.atomic.AtomicInteger();
            String bigChunk = "x".repeat(60 * 1024);
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                int i = bytePage.incrementAndGet();
                String name = String.format("b%02d/QWEN.md", i);
                return Map.of("files", Map.of("protocolVersion", 1,
                        "files", List.of(Map.of("name", name, "text", bigChunk)),
                        "next", name, "truncated", false));
            });
            var cappedByBytes = files.instructionFiles("tenant", workspace);
            assertThat(cappedByBytes.truncated()).isTrue();
            assertThat(cappedByBytes.files()).hasSize(8);

            process.clearInvocations();
            jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
            assertThat(files.instructionFiles("tenant", workspace)).isNull();
            process.verifyNoInteractions();
        }
    }

    @Test
    void readsRuleFilesPageByPageAndTellsAnOldWorkerFromAnEmptyDirectory() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            Map<String, Object> first = Map.of("protocolVersion", 1, "operation", "instructions", "rules", true);
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                var request = ((Map<?, ?>) call.getArgument(2)).get("files");
                if (request.equals(first)) {
                    return Map.of("files", Map.of("protocolVersion", 1, "next", ".qwen/rules/b.md", "truncated", false,
                            "rules", List.of(Map.of("name", ".qwen/rules/a.md", "text", "A"),
                                    Map.of("name", ".qwen/rules/b.md", "skipped", "unreadable"))));
                }
                assertThat(request).isEqualTo(Map.of("protocolVersion", 1, "operation", "instructions", "rules", true,
                        "after", ".qwen/rules/b.md"));
                return Map.of("files", Map.of("protocolVersion", 1, "truncated", true,
                        "rules", List.of(Map.of("name", ".qwen/rules/c.md", "text", "C"))));
            });
            assertThat(files.ruleFiles("tenant", workspace)).isEqualTo(new WorkspaceRules.RuleSet(
                    List.of(new WorkspaceRules.RuleFile(".qwen/rules/a.md", "A"),
                            new WorkspaceRules.RuleFile(".qwen/rules/c.md", "C")),
                    List.of(new WorkspaceRules.SkippedRule(".qwen/rules/b.md", "unreadable")), true));

            // Pages of one 30 KiB file each: 17 of them reach the limit of the whole set, not the one of the calls.
            var index = new java.util.concurrent.atomic.AtomicInteger();
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                String name = String.format(".qwen/rules/%02d.md", index.incrementAndGet());
                Map<String, Object> page = new java.util.HashMap<>(Map.of("protocolVersion", 1, "truncated", false,
                        "rules", List.of(Map.of("name", name, "text", "x".repeat(30 * 1024)))));
                if (index.get() < 20) {
                    page.put("next", name);
                }
                return Map.of("files", page);
            });
            var full = files.ruleFiles("tenant", workspace);
            assertThat(full.files()).hasSize(17);
            assertThat(full.skipped()).hasSize(3).allMatch(rule -> "limit_reached".equals(rule.reason()));
            assertThat(full.truncated()).isFalse();

            // An old worker does not know the flag and answers the instruction files of the root.
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files",
                    Map.of("protocolVersion", 1, "files", List.of(Map.of("name", "QWEN.md", "text", "q")))));
            assertThat(files.ruleFiles("tenant", workspace)).isNull();

            process.clearInvocations();
            for (String kind : List.of("CSI", "EXTERNAL")) {
                jdbc.update("UPDATE ma_storage SET storage_kind = ?", kind);
                assertThat(files.ruleFiles("tenant", workspace)).isNull();
            }
            verifyNoInteractions(ssh);

            jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?",
                    "{\"nodeId\":\"mac\"}");
            when(ssh.files(any(), any())).thenReturn(Map.of("files", Map.of("protocolVersion", 1, "truncated", false,
                    "rules", List.of(Map.of("name", ".qwen/rules/a.md", "text", "A")))));
            assertThat(files.ruleFiles("tenant", workspace).files())
                    .containsExactly(new WorkspaceRules.RuleFile(".qwen/rules/a.md", "A"));
            verify(ssh).files(any(), eq(first));
            process.verifyNoInteractions();
        }
    }

    @Test
    void discoveryProjectsOnlyCountsAndRechecksTheGrant() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(request).containsEntry("cwdRelative", "src").doesNotContainKey("sessionFileScope")
                        .containsEntry("files", Map.of("protocolVersion", 1, "operation", "discovery"));
                return Map.of("files", Map.of("protocolVersion", 1, "discoveredSkills", 0, "contextFiles", 2,
                        "rules", -1, "path", "private", "text", "private"));
            }).thenAnswer(call -> {
                jdbc.update("DELETE FROM ma_workspace_access");
                return Map.of("files", Map.of("protocolVersion", 1, "rules", 1));
            });
            assertThat(files.discovery("tenant", "actor", workspace, "src"))
                    .isEqualTo(Map.of("discoveredSkills", 0, "contextFiles", 2));
            assertThatThrownBy(() -> files.discovery("tenant", "actor", workspace, "src"))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        }
    }

    @Test
    void discoveryRejectsRemoteStorageBeforeReadingIt() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            var remote = properties.getRuntimeBroker().getSsh();
            remote.setEnabled(true);
            remote.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                    List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
            registry.configureSsh(properties);
            jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?", "{\"nodeId\":\"mac\"}");
            try {
                assertThatThrownBy(() -> files.discovery("tenant", "actor", workspace, "."))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode()).isEqualTo("workspace_files_unsupported");
                            assertThat(error.getMessage()).isEqualTo("Discovery requires a local Workspace.");
                        });
            } finally {
                remote.setEnabled(false);
            }
            process.verifyNoInteractions();
        }
    }

    @Test
    void rechecksRevokedGrantAfterIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                jdbc.update("DELETE FROM ma_workspace_access");
                return result();
            });
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        }
    }

    @Test
    void hidesStrangersAndRejectsReadersBeforeFileIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            assertThatThrownBy(() -> files.query("tenant", "stranger", workspace, ".", ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
            assertThatThrownBy(() -> files.query("other-tenant", "actor", workspace, ".", ".", "", null))
                    .isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
            assertThatThrownBy(() -> files.discovery("tenant", "actor", workspace, "."))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_forbidden"));
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_forbidden"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void rejectsGenerationChangesDuringIoAndNeverFallsBackForCsiStorage() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
                return result();
            });
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            process.clearInvocations();
            jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            process.verifyNoInteractions();
        }
    }

    @Test
    void refusesNewGenerationOrFenceAndDoesNotAcceptOldProbeAsFileProtocol() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(result());
            String revision = query().scopeRevision();
            jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
            assertThatThrownBy(() -> files.read("tenant", "actor", workspace, ".", "a.txt", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            jdbc.update("UPDATE ma_storage SET fence_operation_id = 'migration'");
            assertThatThrownBy(this::query).isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL");
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("qwenVersion", "old"));
            process.when(WorkspaceFileProcess::unsupported).thenCallRealMethod();
            assertThatThrownBy(this::query).hasMessageContaining("updated CLI");
            for (String reserved : List.of(".GIT", ".Git/config", ".QWEN-MANAGED-STORAGE.JSON", ".QWEN-CHILD-WORKSPACES/a")) {
                assertThatThrownBy(() -> files.readEditor("tenant", "actor", new WorkspaceFileStore.Locator(null, workspace, "."),
                        reserved, revision))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(400));
            }
        }
    }
}
