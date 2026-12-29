package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import com.alibaba.qwen.code.managedagent.workspace.SshSessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.net.URI;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Semaphore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class SshSessionWorktreeTest {
    private static final String TENANT = "tenant-ssh-wt";
    private static final String ACTOR = "actor-owner";
    private static final String WORKSPACE_ID = "ws-remote";
    private static final String STORAGE_ID = "st-remote";
    private static final String SESSION_ID = "sess-remote-1";

    private JdbcTemplate jdbc;
    private ManagedAgentProperties properties;
    private FakeSshConnections connections;
    private JdbcSessionWorktreeStore worktreeStore;
    private SshWorkspaceService sshService;
    private SessionWorktreeService worktreeService;
    private JdbcManagedWorkspaceRegistry registry;
    private WorkspaceStorageGuard guard;
    private LocalWorktreeFiles files;
    private SshSessionWorktreeOperations sshWorktrees;
    private DataSourceTransactionManager txManager;

    @BeforeEach
    void setUp() {
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:ssh-wt-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(dataSource);
        this.jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        this.txManager = new DataSourceTransactionManager(dataSource);
        this.properties = new ManagedAgentProperties();
        this.properties.getHarness().setWorkspaceFilesEnabled(true);
        this.properties.getRuntimeBroker().setEnabled(true);
        this.properties.getRuntimeBroker().setProvisioner("local-process");
        this.properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        this.properties.getRuntimeBroker().setSessionWorktreesEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setNodes(List.of(
                new SshRuntimeSettings.Node(
                        "build-01",
                        "Build 01",
                        "dev@10.0.0.21",
                        "/usr/bin/node",
                        "/usr/bin/qwen",
                        "/var/lib/qwen-state",
                        List.of("/data/work"),
                        41270,
                        "0.30.9",
                        List.of(new SshRuntimeSettings.Access(TENANT, ACTOR)))));

        var sshStore = new JdbcSshWorkspaceStore(jdbc, txManager);
        this.connections = new FakeSshConnections();
        this.sshService = new SshWorkspaceService(
                properties, sshStore, connections,
                Clock.fixed(Instant.parse("2026-12-21T12:00:00Z"), ZoneOffset.UTC));

        seedRemoteWorkspace(WORKSPACE_ID, STORAGE_ID, SESSION_ID, "/data/work/repo", "linux");

        this.registry = new JdbcManagedWorkspaceRegistry(jdbc);
        this.registry.configureSsh(properties);
        this.guard = new WorkspaceStorageGuard(jdbc, txManager, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "host-build-01", "100", "0", "0"));
        this.guard.configureSsh(sshStore, properties);
        var sshWorktrees = new SshSessionWorktreeOperations(sshService);
        this.sshWorktrees = sshWorktrees;
        this.files = new LocalWorktreeFiles((plan, savedIdentity) ->
                TransactionSynchronizationManager.isActualTransactionActive()
                        ? LocalWorktreeFiles.verifyRemoteIdentity(savedIdentity)
                        : sshWorktrees.verify(SessionWorktreeStore.storageBinding(plan), plan, savedIdentity));
        this.worktreeStore = new JdbcSessionWorktreeStore(jdbc, txManager, registry, guard);
        this.worktreeStore.configureWorktreeFiles(files);

        var execution = new JdbcWorkspaceExecutionStore(jdbc, txManager, guard);
        execution.configureWorktreeFiles(files);
        var turns = mock(TurnExecutionStore.class);
        this.worktreeService = new SessionWorktreeService(worktreeStore, execution, properties, turns);
        this.worktreeService.configureWorktreeFiles(files, mock(SessionWorktreeOperations.Factory.class));
        this.worktreeService.configureSshWorktrees(sshWorktrees);
    }

    @AfterEach
    void tearDown() {
        sshService.close();
    }

    @ParameterizedTest
    @ValueSource(strings = {"local-process", "ssh-process"})
    void fullSshSessionWorktreeLifecycleFromOptionsToCleanup(String provisioner) {
        properties.getRuntimeBroker().setProvisioner(provisioner);
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var options = worktreeService.options(TENANT, ACTOR, selection, null);
        assertThat(options.supported()).isTrue();
        assertThat(options.reason()).isNull();
        assertThat(options.currentBranch()).isEqualTo("main");
        assertThat(options.baseCommit()).isEqualTo(FakeSshConnections.BASE_COMMIT);
        assertThat(options.branches()).containsExactly("main", "release");

        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        assertThat(plan.isSsh()).isTrue();
        assertThat(plan.sshNodeId()).isEqualTo("build-01");
        assertThat(plan.root()).isEqualTo("/data/work/repo");
        assertThat(plan.cwdRelative()).startsWith(".qwen-managed-worktrees/");

        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        var row = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(row.state()).isEqualTo("PREPARING");

        worktreeService.drive(row);
        var ready = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(ready.state()).isEqualTo("READY");
        assertThat(ready.identityJson()).contains("\"gitdir\"");
        assertThat(connections.operations).contains("worktree-prepare");

        // Active session blocks cleanup before inspecting remote directory.
        var activeInspection = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(activeInspection.canCleanup()).isFalse();
        assertThat(activeInspection.cleanupBlocker()).isEqualTo("worktree_session_active");

        // Close session, then simulate remote dirty and index-flag blockers.
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION_ID);
        connections.cleanupBlocker = "worktree_dirty";
        var dirtyInspection = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(dirtyInspection.canCleanup()).isFalse();
        assertThat(dirtyInspection.cleanupBlocker()).isEqualTo("worktree_dirty");

        connections.cleanupBlocker = "worktree_index_flags";
        var flaggedInspection = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(flaggedInspection.canCleanup()).isFalse();
        assertThat(flaggedInspection.cleanupBlocker()).isEqualTo("worktree_index_flags");

        // Clean checkout allows cleanup and transitions to REMOVED.
        connections.cleanupBlocker = null;
        var cleanInspection = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(cleanInspection.canCleanup()).isTrue();
        assertThat(cleanInspection.cleanupBlocker()).isNull();

        worktreeService.cleanup(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), "idem-cleanup-1");
        var removing = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(removing.state()).isEqualTo("REMOVING");
        worktreeService.drive(removing);

        var removed = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(removed.state()).isEqualTo("REMOVED");
        assertThat(connections.operations).contains("worktree-cleanup");
    }

    @Test
    void readySessionVerifiesRemoteCheckoutAndBlocksReplacedTarget() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        connections.operations.clear();

        connections.verifyBranch = "remote-moved";
        var described = JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID);
        assertThat(described.state()).isEqualTo("ready");
        assertThat(described.branch()).isEqualTo("remote-moved");
        assertThat(connections.operations).contains("worktree-verify");
        assertThat(connections.lastRequest.get("savedIdentity")).isNotNull();

        connections.verifyExists = false;
        assertThatThrownBy(() -> JdbcSessionWorktreeStore.requireReady(files, jdbc, TENANT, SESSION_ID))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("worktree_identity_conflict");
        var blocked = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(blocked.state()).isEqualTo("BLOCKED");
        assertThat(blocked.errorCode()).isEqualTo("worktree_identity_conflict");
    }

    @Test
    void sshOutcomeUnknownKeepsMaintenanceHoldAndBlocksRetry() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        connections.failure = new RuntimeBrokerException(503, "ssh_runtime_outcome_unknown", "lost", true);
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        var blocked = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(blocked.state()).isEqualTo("BLOCKED");
        assertThat(blocked.errorCode()).isEqualTo("maintenance_stop_unverified");
        var held = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL", Long.class);
        assertThat(held).isEqualTo(1L);
    }

    private WorkspaceFileStore readySessionFiles() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE tenant_id = ? AND session_id = ?",
                plan.cwdRelative(), TENANT, SESSION_ID);

        var fileStore = new WorkspaceFileStore(registry, guard, sshService, properties, jdbc, txManager, new ObjectMapper());
        fileStore.configureWorktreeFiles(files);
        return fileStore;
    }

    @Test
    void discoveryAllowsOnlyOrdinaryDirectoriesInsideTheVerifiedWorktree() {
        var fileStore = readySessionFiles();
        var locator = new WorkspaceFileStore.Locator(SESSION_ID, null, null);
        String root = fileStore.scope(TENANT, ACTOR, locator).binding().getCwdRelative();
        Map<String, Object> query = Map.of("operation", "capabilities");
        String update = "UPDATE ma_session SET cwd_relative = ? WHERE tenant_id = ? AND session_id = ?";
        jdbc.update(update, root + "/src/.Git/objects", TENANT, SESSION_ID);
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, query))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        assertThat(connections.discoveryProbed).isFalse();
        jdbc.update(update, root + "/src", TENANT, SESSION_ID);
        var data = (Map<?, ?>) fileStore.git(TENANT, ACTOR, locator, query).get("data");
        assertThat(data.get("cwdRelative")).isEqualTo(root + "/src");
        assertThat(data.get("gitRead")).isEqualTo(true);
    }

    @Test
    void discoveryChecksThePinnedRemoteAndNeverOffersInspect() {
        var fileStore = readySessionFiles();
        var locator = new WorkspaceFileStore.Locator(SESSION_ID, null, null);
        Map<String, Object> query = Map.of("operation", "capabilities");
        var data = (Map<?, ?>) fileStore.git(TENANT, ACTOR, locator, query).get("data");
        assertThat(data.get("gitRead")).isEqualTo(true);
        assertThat(data.get("gitInspect")).isEqualTo(false);
        assertThat(data.get("sessionId")).isEqualTo(SESSION_ID);
        assertThat(data.get("worktreeId")).isEqualTo(fileStore.scope(TENANT, ACTOR, locator).sessionFileScope().get("worktreeId"));
        connections.gitQwenVersion = "0.31.0";
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, query)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> {
                    assertThat(error.getStatus()).isEqualTo(502);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                });
    }

    @Test
    void discoveryRechecksSshWorktreeAfterRemoteProbe() {
        var fileStore = readySessionFiles();
        var wt = org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class);
        when(wt.currentBranch("ok")).thenReturn("main");
        var postRemote = new java.util.concurrent.atomic.AtomicInteger();
        when(wt.verify(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any())).thenAnswer(inv -> {
            if (connections.discoveryProbed && postRemote.incrementAndGet() == 2) {
                throw new com.alibaba.qwen.code.managedagent.exception.ManagedAgentException(409, "worktree_stale", "stale");
            }
            return "ok";
        });
        fileStore.configureWorktreeFiles(wt);
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, new WorkspaceFileStore.Locator(SESSION_ID, null, null),
                Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("workspace_git_scope_invalid");
                });
    }

    @Test
    void discoveryRejectsConfiguredNodeVersionDriftFromPinnedRegistration() {
        var fileStore = readySessionFiles();
        org.springframework.test.util.ReflectionTestUtils.setField(sshService, "nodes",
                Map.of("build-01", new SshRuntimeSettings.Node("build-01", "Build 01", "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                        "/var/lib/qwen-state", List.of("/data/work"), 41270, "0.31.0",
                        List.of(new SshRuntimeSettings.Access(TENANT, ACTOR)))));
        connections.gitQwenVersion = "0.31.0";
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, new WorkspaceFileStore.Locator(SESSION_ID, null, null),
                Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(502);
                    assertThat(e.getCode()).isEqualTo("workspace_git_unavailable");
                });
    }

    @Test
    void busyGitReadsDoNotStartRemoteVerification() {
        var fileStore = readySessionFiles();
        var locator = new WorkspaceFileStore.Locator(SESSION_ID, null, null);
        var reads = (Semaphore) ReflectionTestUtils.getField(fileStore, "reads");
        int permits = reads.drainPermits();
        assertThat(permits).isEqualTo(4);
        connections.operations.clear();
        assertThatThrownBy(() -> fileStore.git(TENANT, "other", locator, Map.of("operation", "log")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, Map.of("operation", "log")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(503);
                    assertThat(e.getCode()).isEqualTo("workspace_files_busy");
                });
        assertThatThrownBy(() -> fileStore.git(TENANT, "other", locator, Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(503));
        assertThat(connections.operations).isEmpty();
        reads.release(permits);
        assertThat(fileStore.git(TENANT, ACTOR, locator, Map.of("operation", "log"))).containsEntry("operation", "log");
        assertThat(connections.operations).containsExactly("worktree-verify", "probe", "worktree-verify");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void transientGitVerificationFailuresReturnUnavailable(boolean afterRead) {
        var fileStore = readySessionFiles();
        var locator = new WorkspaceFileStore.Locator(SESSION_ID, null, null);
        connections.onVerify = () -> {
            if (!afterRead || connections.gitRequest != null) {
                throw new RuntimeBrokerException(503, "ssh_runtime_outcome_unknown", "lost", true);
            }
        };
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, Map.of("operation", "log")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(502);
                    assertThat(e.getCode()).isEqualTo("workspace_git_unavailable");
                });
        assertThat(connections.gitRequest != null).isEqualTo(afterRead);
        var reads = (Semaphore) ReflectionTestUtils.getField(fileStore, "reads");
        assertThat(reads.availablePermits()).isEqualTo(4);
    }

    @Test
    void refusesGitReplyFromDifferentWorkerVersion() {
        var fileStore = readySessionFiles();
        var locator = new WorkspaceFileStore.Locator(SESSION_ID, null, null);
        connections.gitQwenVersion = "0.31.0";
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, locator, Map.of("operation", "log")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(502);
                    assertThat(e.getCode()).isEqualTo("workspace_git_unavailable");
                });
        assertThat(connections.gitRequest).isNotNull();
    }

    @Test
    void sshSessionWorktreeForwardsSessionFileScopeToRemoteFilesAndUpload() {
        var fileStore = readySessionFiles();
        var scope = fileStore.readScope(TENANT, ACTOR, new WorkspaceFileStore.Locator(SESSION_ID, null, null));
        assertThat(scope.kind()).isEqualTo("SSH_LOCAL");
        assertThat(scope.sessionFileScope()).isNotNull();
        assertThat(scope.sessionFileScope().get("worktreeId"))
                .isEqualTo(JdbcSessionWorktreeStore.find(jdbc, TENANT, SESSION_ID).worktreeId());
        assertThat(scope.sessionFileScope().get("worktreeRootIdentity"))
                .isEqualTo(Map.of("device", "100", "inode", "999"));

        var frozen = sshService.freezeFiles(scope.binding(), scope.sessionFileScope());
        assertThat(frozen.request().get("sessionFileScope")).isEqualTo(scope.sessionFileScope());

        sshService.github(scope.binding(), scope.sessionFileScope(),
                Map.of("protocolVersion", 1, "operation", "list",
                        "auth", Map.of("mode", "token", "token", "ghp_test")));
        assertThat(connections.lastRequest.get("sessionFileScope")).isEqualTo(scope.sessionFileScope());

        var previous = connections.lastRequest;
        assertThatThrownBy(() -> new WorkspaceGitInspector(fileStore).inspect(TENANT, ACTOR, Map.of("sessionId", SESSION_ID, "operation", "changes")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
        assertThat(connections.lastRequest).isSameAs(previous);
        var response = fileStore.git(TENANT, ACTOR, new WorkspaceFileStore.Locator(SESSION_ID, null, null), Map.of("operation", "log"));
        assertThat(response).containsOnlyKeys("operation", "data").containsEntry("operation", "log");
        assertThat(connections.gitRequest).containsEntry("sessionFileScope", scope.sessionFileScope())
                .containsKeys("identity", "marker").doesNotContainKeys("auth", "github", "files", "localRootIdentity")
                .containsEntry("git", Map.of("protocolVersion", 1, "operation", "log", "skip", 0, "limit", 50));
        connections.gitRequest = null;
        connections.verifyExists = false;
        assertThatThrownBy(() -> fileStore.git(TENANT, ACTOR, new WorkspaceFileStore.Locator(SESSION_ID, null, null),
                Map.of("operation", "status"))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        assertThat(connections.gitRequest).isNull();
    }

    @Test
    void refusesUnsupportedPlatformAndAllowsLegacyRegistrationWithoutPlatformField() {
        seedRemoteWorkspace("ws-win", "st-win", "sess-win", "/data/work/win-repo", "win32");
        var winSelection = new WorkspaceSelection("ws-win", ".");
        var winOptions = worktreeService.options(TENANT, ACTOR, winSelection, null);
        assertThat(winOptions.supported()).isFalse();
        assertThat(winOptions.reason()).isEqualTo("worktree_unsupported");
        assertThatThrownBy(() -> worktreeService.preflight(
                TENANT, ACTOR, winSelection, new SessionWorktreeService.Request(null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("worktree_unsupported");
        assertThat(connections.operations).isEmpty();

        seedRemoteWorkspace("ws-legacy", "st-legacy", "sess-legacy", "/data/work/legacy-repo", null);
        var legacyOptions = worktreeService.options(TENANT, ACTOR, new WorkspaceSelection("ws-legacy", "."), null);
        assertThat(legacyOptions.supported()).isTrue();
        assertThat(connections.operations).contains("worktree-source");
    }

    @Test
    void bootstrapWorktreePreventsPayloadFromOverridingProtocolFields() {
        var binding = new ContextBinding(TENANT, WORKSPACE_ID, 1, STORAGE_ID, ".", "cfg", 1);
        sshService.bootstrapWorktree(binding, "worktree-source", Map.of(
                "protocolVersion", 99,
                "operation", "stop",
                "nodeId", "evil-node",
                "root", "/etc",
                "cwdRelative", "."));
        assertThat(connections.lastRequest).isNotNull();
        assertThat(connections.lastRequest.get("protocolVersion")).isEqualTo(1);
        assertThat(connections.lastRequest.get("operation")).isEqualTo("worktree-source");
        assertThat(connections.lastRequest.get("nodeId")).isEqualTo("build-01");
        assertThat(connections.lastRequest.get("root")).isEqualTo("/data/work/repo");
        assertThat(connections.lastRequest.get("cwdRelative")).isEqualTo(".");
    }

    @Test
    void remoteIdentityConflictBlocksIdentityAndStillListsHealthySessions() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));

        seedRemoteWorkspace("ws-remote-normal", "st-remote-normal", "sess-normal", "/data/work/normal", "linux");
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {}, registry, properties,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), files);

        connections.verifyFailure = new RuntimeBrokerException(409, "worktree_identity_conflict",
                "conflict", false);
        var descriptor = JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID);
        assertThat(descriptor.state()).isEqualTo("blocked");
        assertThat(descriptor.errorCode()).isEqualTo("worktree_identity_conflict");
        var blocked = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(blocked.state()).isEqualTo("BLOCKED");
        assertThat(blocked.errorCode()).isEqualTo("worktree_identity_conflict");

        var page = sessions.listSessions(TENANT, ACTOR, null, null, 10);
        assertThat(page.sessions()).extracting(session -> session.sessionId())
                .contains(SESSION_ID, "sess-normal");
        assertThat(page.worktrees().get(SESSION_ID).state()).isEqualTo("blocked");
        assertThat(page.worktrees().get("sess-normal")).isNull();
    }

    @Test
    void transientVerifyFailuresDoNotPersistBlockedWorktree() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        long revision = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false).revision();

        for (var transientFailure : List.of(
                new RuntimeBrokerException(409, "worktree_git_failed", "git timed out", false),
                new RuntimeBrokerException(503, "worktree_config_unsupported", "config unreadable", true))) {
            connections.verifyFailure = transientFailure;
            assertThatThrownBy(() -> JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo(transientFailure.getCode()));
            var stillReady = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
            assertThat(stillReady.state()).isEqualTo("READY");
            assertThat(stillReady.revision()).isEqualTo(revision);
        }
        connections.verifyFailure = new RuntimeBrokerException(409, "worktree_layout_unsupported", "layout", false);
        var blocked = JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID);
        assertThat(blocked.state()).isEqualTo("blocked");
        assertThat(blocked.errorCode()).isEqualTo("worktree_layout_unsupported");
    }

    @Test
    void worktreeOperationsRejectRuntimeVersionDrift() {
        var binding = new ContextBinding(TENANT, WORKSPACE_ID, 1, STORAGE_ID, ".", "cfg", 1);
        connections.worktreeQwenVersion = "0.31.0";
        assertThatThrownBy(() -> sshService.bootstrapWorktree(binding, "worktree-source", Map.of("cwdRelative", ".")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("ssh_runtime_identity_mismatch"));
    }

    @Test
    void concurrentRevisionChangesBlockInsteadOfReturningUnverifiedReady() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        connections.operations.clear();
        connections.onVerify = () -> jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION_ID);
        var descriptor = JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID);
        assertThat(descriptor.state()).isEqualTo("blocked");
        assertThat(descriptor.errorCode()).isEqualTo("worktree_verification_conflict");
        assertThat(connections.operations).containsExactly("worktree-verify", "worktree-verify", "worktree-verify");
        connections.onVerify = null;
        var recovered = JdbcSessionWorktreeStore.descriptor(files, jdbc, TENANT, SESSION_ID);
        assertThat(recovered.state()).isEqualTo("ready");
        assertThat(recovered.branch()).isEqualTo(plan.branch());
    }

    @Test
    void newMessageSubmitVerifiesRemoteWorktreeOutsideTransactionAndKeepsReplayAndQuery() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));

        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(any())).thenReturn(List.of(Map.of("type", "text", "text", "hello")));
        var messages = new JdbcManagedUserMessageStore(jdbc, new ObjectMapper(), new RequestDigests(), policy);
        messages.configureWorktreeFiles(files);
        var submit = new ManagedUserMessageStore.Command("submit", null, null, List.of());
        var first = messages.command(TENANT, ACTOR, SESSION_ID, "key-1", submit);
        assertThat(first.messages()).hasSize(1);
        connections.operations.clear();

        connections.verifyExists = false;
        assertThatThrownBy(() -> messages.command(TENANT, ACTOR, SESSION_ID, "key-2", submit))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("worktree_identity_conflict");
        assertThat(connections.operations).contains("worktree-verify");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, SESSION_ID)).isEqualTo(1);
        assertThat(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false).state())
                .isEqualTo("BLOCKED");

        assertThat(messages.command(TENANT, ACTOR, SESSION_ID, "key-1", submit)).isEqualTo(first);
        var queried = messages.queryMessages(TENANT, ACTOR, SESSION_ID);
        assertThat(queried.messages()).hasSize(1);
        var message = first.messages().getFirst();
        var withdrawn = messages.command(TENANT, ACTOR, SESSION_ID, "key-3",
                new ManagedUserMessageStore.Command("withdraw", message.id(), message.revision(), null));
        assertThat(withdrawn.messages()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, SESSION_ID)).isEqualTo("withdrawn");
    }

    @Test
    void sshHeldMaintenanceRecoversOnlyWithBoundRemoteStopProof() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        connections.failure = new RuntimeBrokerException(503, "ssh_runtime_outcome_unknown", "lost", true);
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        var blocked = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(blocked.state()).isEqualTo("BLOCKED");
        assertThat(blocked.errorCode()).isEqualTo("maintenance_stop_unverified");
        connections.failure = null;

        var binding = SessionWorktreeStore.storageBinding(plan);
        assertThat(WorkspaceMaintenanceRecovery.sessionWorktreePlan(jdbc, TENANT, blocked.operationId()).worktreeId())
                .isEqualTo(plan.worktreeId());
        var recovery = new WorkspaceMaintenanceRecovery(jdbc, txManager, null);
        var execution = recovery.pendingSshExecution(binding, blocked.operationId(), blocked.generation());
        var proof = sshWorktrees.stopProof(binding, plan, blocked.operationId(), blocked.generation(), execution);

        for (var forged : List.of(
                withEntry(proof, "hostId", "host-other"),
                withEntry(proof, "nodeId", "node-other"),
                withEntry(proof, "operationId", "op-other"),
                withEntry(proof, "worktreeId", "wt-other"),
                withEntry(proof, "execution", "exec-other"),
                withEntry(proof, "generation", blocked.generation() + 1),
                withEntry(proof, "stopped", false))) {
            assertThatThrownBy(() -> recovery.reconcileAfterSshStop(binding, blocked.operationId(),
                    blocked.generation(), execution, forged))
                    .isInstanceOf(RuntimeBrokerException.class);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL",
                Long.class)).isEqualTo(1L);

        var reconciled = recovery.reconcileAfterSshStop(binding, blocked.operationId(),
                blocked.generation(), execution, proof);
        assertThat(reconciled.get("state")).isEqualTo("STOPPED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL",
                Long.class)).isZero();

        worktreeStore.resumeStopped();
        var due = worktreeStore.due();
        assertThat(due).hasSize(1);
        worktreeService.drive(due.getFirst());
        assertThat(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false).state())
                .isEqualTo("READY");
    }

    @Test
    void sshCleanupLostResponseRecoversViaOperationIdToRemoved() {
        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var plan = worktreeService.preflight(TENANT, ACTOR, selection, new SessionWorktreeService.Request("main"));
        var source = worktreeStore.source(TENANT, ACTOR, selection);
        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, source.resolved());
        worktreeService.drive(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false));
        assertThat(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false).state())
                .isEqualTo("READY");

        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION_ID);
        var removing = worktreeStore.cleanup(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), "cleanup-key-1");
        String cleanupOpId = removing.operationId();
        assertThat(cleanupOpId).isNotEqualTo(plan.worktreeId());

        connections.failure = new RuntimeBrokerException(503, "ssh_runtime_outcome_unknown", "lost", true);
        worktreeService.drive(removing);
        var blocked = worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false);
        assertThat(blocked.state()).isEqualTo("BLOCKED");
        assertThat(blocked.errorCode()).isEqualTo("maintenance_stop_unverified");
        assertThat(blocked.operationId()).isEqualTo(cleanupOpId);
        assertThat(jdbc.queryForObject("SELECT maintenance_id FROM ma_storage_owner WHERE holder_id IS NOT NULL",
                String.class)).isEqualTo(cleanupOpId);
        connections.failure = null;

        var binding = SessionWorktreeStore.storageBinding(plan);
        var recovery = new WorkspaceMaintenanceRecovery(jdbc, txManager, null);

        // Passing worktreeId instead of the cleanup operationId must fail closed.
        assertThatThrownBy(() -> WorkspaceMaintenanceRecovery.sessionWorktreePlan(jdbc, TENANT, plan.worktreeId()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> recovery.pendingSshExecution(binding, plan.worktreeId(), blocked.generation()))
                .isInstanceOf(RuntimeBrokerException.class);

        // Passing cleanup operationId resolves the plan, fetches a proof bound
        // to both worktreeId and cleanupOpId, and releases the maintenance hold.
        var resolvedPlan = WorkspaceMaintenanceRecovery.sessionWorktreePlan(jdbc, TENANT, cleanupOpId);
        assertThat(resolvedPlan.worktreeId()).isEqualTo(plan.worktreeId());
        var execution = recovery.pendingSshExecution(binding, cleanupOpId, blocked.generation());
        var proof = sshWorktrees.stopProof(binding, resolvedPlan, cleanupOpId, blocked.generation(), execution);
        assertThat(proof.get("worktreeId")).isEqualTo(plan.worktreeId());
        assertThat(proof.get("operationId")).isEqualTo(cleanupOpId);

        for (var forged : List.of(
                withEntry(proof, "worktreeId", cleanupOpId),
                withEntry(proof, "operationId", plan.worktreeId()),
                withEntry(proof, "hostId", "host-other"),
                withEntry(proof, "stopped", false))) {
            assertThatThrownBy(() -> recovery.reconcileAfterSshStop(binding, cleanupOpId,
                    blocked.generation(), execution, forged))
                    .isInstanceOf(RuntimeBrokerException.class);
        }

        var reconciled = recovery.reconcileAfterSshStop(binding, cleanupOpId,
                blocked.generation(), execution, proof);
        assertThat(reconciled.get("state")).isEqualTo("STOPPED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL",
                Long.class)).isZero();

        worktreeStore.resumeStopped();
        var due = worktreeStore.due();
        assertThat(due).hasSize(1);
        assertThat(due.getFirst().state()).isEqualTo("REMOVING");
        worktreeService.drive(due.getFirst());
        assertThat(worktreeStore.get(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), false).state())
                .isEqualTo("REMOVED");
    }

    private static Map<String, Object> withEntry(Map<String, Object> source, String key, Object value) {
        Map<String, Object> copy = new LinkedHashMap<>(source);
        copy.put(key, value);
        return copy;
    }

    private void seedRemoteWorkspace(String workspaceId, String storageId, String sessionId,
            String root, String platform) {
        String regId = UUID.randomUUID().toString();
        Map<String, Object> identity = Map.of(
                "root", root,
                "hostId", "host-build-01",
                "device", "100",
                "inode", String.valueOf(200 + Math.abs(storageId.hashCode() % 500)),
                "birthTime", "0");
        String physicalKey = JdbcSshWorkspaceStore.physicalKey(identity);
        String platformPart = platform == null ? "" : "\"platform\":\"" + platform + "\",";
        String regJson = "{\"nodeId\":\"build-01\"," + platformPart + "\"qwenVersion\":\"0.30.9\","
                + "\"identity\":{\"root\":\"" + root + "\",\"hostId\":\"host-build-01\","
                + "\"device\":\"100\",\"inode\":\"" + identity.get("inode") + "\",\"birthTime\":\"0\"},"
                + "\"marker\":{\"version\":2,\"tenantId\":\"" + TENANT + "\",\"storageId\":\"" + storageId
                + "\",\"root\":\"" + root + "\",\"registrationId\":\"" + regId + "\"}}";
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'REGISTERED', 'SSH_LOCAL', 1, ?, 1, 1, 1)",
                TENANT, storageId, ManagedSchemaKeys.identity(physicalKey), regJson);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id, mount_host_id,"
                        + " storage_kind, mount_state, mount_revision, mount_registration_id, mount_root, member_count)"
                        + " VALUES (?, ?, ?, 'host-build-01', 'SSH_LOCAL', 'READY', 1, ?, ?, 0)",
                ManagedSchemaKeys.identity(physicalKey), TENANT, storageId, regId, root);
        String configRef = "config-1";
        String policyRef = "policy-1";
        String contextRef = JdbcManagedWorkspaceRegistry.descriptorRef(configRef, policyRef);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, 'Remote Repo', ?, ?, 'ACTIVE', 1, 1)",
                TENANT, workspaceId, storageId, configRef, policyRef);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                TENANT, workspaceId, ACTOR);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                        + " context_revision, workspace_config_ref, workspace_policy_ref,"
                        + " owner_only, owner_actor_key, creator_actor_key, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?,"
                        + " 1, ?, ?, 1, 1)",
                TENANT, sessionId, workspaceId, storageId, contextRef, configRef, policyRef, ACTOR, ACTOR);
    }

    private static final class FakeSshConnections implements SshConnections {
        static final String BASE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
        final List<String> operations = new ArrayList<>();
        Map<String, Object> lastRequest;
        Map<String, Object> gitRequest;
        String cleanupBlocker;
        boolean verifyExists = true;
        String verifyBranch;
        String worktreeQwenVersion = "0.30.9";
        String gitQwenVersion = worktreeQwenVersion;
        boolean discoveryProbed;
        Runnable onVerify;
        RuntimeException failure;
        RuntimeException verifyFailure;

        @Override
        public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> request) {
            this.lastRequest = new LinkedHashMap<>(request);
            String op = String.valueOf(request.get("operation"));
            operations.add(op);
            if (failure != null) {
                throw failure;
            }
            Map<String, Object> result = switch (op) {
                case "worktree-current-branch" -> Map.of("branch", "main");
                case "worktree-source" -> Map.of(
                        "repositoryRelative", ".",
                        "offset", ".",
                        "commonDirectory", String.valueOf(request.get("root")) + "/.git",
                        "commonIdentity", "100:201",
                        "commit", BASE_COMMIT,
                        "branches", List.of("main", "release"));
                case "worktree-prepare" -> {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> plan = (Map<String, Object>) request.get("plan");
                    String wtId = String.valueOf(plan.get("worktreeId"));
                    yield Map.of(
                            "gitdir", "/data/work/repo/.git/worktrees/" + wtId,
                            "branch", String.valueOf(plan.get("branch")),
                            "target", Map.of(
                                    "device", "100",
                                    "inode", "999",
                                    "birthTime", "0",
                                    "canonicalPath", "/data/work/repo/.qwen-managed-worktrees/" + wtId));
                }
                case "worktree-verify" -> {
                    if (verifyFailure != null) {
                        throw verifyFailure;
                    }
                    if (onVerify != null) {
                        onVerify.run();
                    }
                    @SuppressWarnings("unchecked")
                    Map<String, Object> plan = (Map<String, Object>) request.get("plan");
                    String wtId = String.valueOf(plan.get("worktreeId"));
                    yield verifyExists ? Map.of(
                            "exists", true,
                            "gitdir", "/data/work/repo/.git/worktrees/" + wtId,
                            "branch", verifyBranch != null ? verifyBranch : String.valueOf(plan.get("branch")),
                            "target", Map.of(
                                    "device", "100",
                                    "inode", "999",
                                    "birthTime", "0",
                                    "canonicalPath", "/data/work/repo/.qwen-managed-worktrees/" + wtId))
                            : Map.of("exists", false);
                }
                case "worktree-stop-proof" -> {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> plan = (Map<String, Object>) request.get("plan");
                    @SuppressWarnings("unchecked")
                    Map<String, Object> step = (Map<String, Object>) request.get("step");
                    yield Map.ofEntries(
                            Map.entry("version", 1),
                            Map.entry("nodeId", String.valueOf(request.get("nodeId"))),
                            Map.entry("platform", "linux"),
                            Map.entry("hostId", "host-build-01"),
                            Map.entry("bootId", "boot-1"),
                            Map.entry("worktreeId", String.valueOf(plan.get("worktreeId"))),
                            Map.entry("operationId", String.valueOf(step.get("operationId"))),
                            Map.entry("generation", step.get("generation")),
                            Map.entry("execution", String.valueOf(step.get("execution"))),
                            Map.entry("stopped", true),
                            Map.entry("reason", "process-gone"),
                            Map.entry("lease", Map.of(
                                    "version", 1,
                                    "worktreeId", String.valueOf(plan.get("worktreeId")),
                                    "operationId", String.valueOf(step.get("operationId")),
                                    "generation", step.get("generation"),
                                    "execution", String.valueOf(step.get("execution")),
                                    "pid", 99999999,
                                    "bootId", "boot-1",
                                    "processStart", "1")));
                }
                case "worktree-cleanup-blocker" -> {
                    Map<String, Object> response = new LinkedHashMap<>();
                    response.put("blocker", cleanupBlocker);
                    yield response;
                }
                case "worktree-cleanup" -> cleanupBlocker == null
                        ? Map.of("removed", true)
                        : Map.of("removed", false, "blocker", cleanupBlocker);
                default -> Map.of();
            };
            if (op.startsWith("worktree-")) {
                Map<String, Object> versioned = new LinkedHashMap<>(result);
                versioned.put("qwenVersion", worktreeQwenVersion);
                return versioned;
            }
            if (request.containsKey("git")) {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                gitRequest = request;
                if (Map.of("protocolVersion", 1, "operation", "capabilities").equals(request.get("git"))) {
                    discoveryProbed = true;
                    return Map.of("workspaceGit", 1);
                }
                return Map.of("qwenVersion", gitQwenVersion, "git", Map.of("protocolVersion", 1, "operation", "log",
                        "data", Map.of("v", 1, "available", false, "entries", List.of(), "hasMore", false)));
            }
            if ("probe".equals(op) && gitRequest != null && !request.containsKey("github") && !request.containsKey("files")) {
                assertThat(request).containsEntry("readOnlyCwd", true).containsEntry("cwdRelative", gitRequest.get("cwdRelative"));
                return Map.of("qwenVersion", gitQwenVersion, "identity", gitRequest.get("identity"), "marker", gitRequest.get("marker"));
            }
            if (request.containsKey("github")) {
                Map<String, Object> versioned = new LinkedHashMap<>(result);
                versioned.put("qwenVersion", worktreeQwenVersion);
                versioned.put("github", Map.of("protocolVersion", 1, "kind", "ok", "pullRequests", List.of()));
                return versioned;
            }
            return result;
        }

        @Override
        public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> request) {
            return Map.of();
        }

        @Override
        public void register(RuntimeLease lease, SshRuntimeNode node) {
        }

        @Override
        public void registerDirect(RuntimeLease lease) {
        }

        @Override
        public URI resolveEndpoint(RuntimeLease lease) {
            return lease.getEndpoint();
        }

        @Override
        public URI publicationEndpoint(SshRuntimeNode node) {
            return URI.create("http://127.0.0.1:" + node.publicationPort());
        }

        @Override
        public void forget(RuntimeLease lease) {
        }

        @Override
        public void close() {
        }
    }
}
