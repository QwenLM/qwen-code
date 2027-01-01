package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.managedagent.persistence.SessionWorktreeStoreTest.git;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class WorkspaceGitAccessTest extends WorkspaceFileStoreFixture {
    private WorkspaceGitAccess access;
    private DataSourceTransactionManager manager;
    private Locator main;
    private Path storage;
    private Path repo;
    private boolean exclusive = true;

    @Override
    StorageIdentityReader identities() {
        return new NativeStorageIdentityReader();
    }

    @BeforeEach
    void repository() throws Exception {
        manager = new DataSourceTransactionManager(jdbc.getDataSource());
        access = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> exclusive);
        main = new Locator(null, workspace, "src");
        storage = guard.verifiedRoot(files.scope("tenant", "actor", main).binding());
        repo = storage.resolve("src");
        git(repo, "init", "-b", "main");
        git(repo, "commit", "--allow-empty", "-m", "base");
    }

    @Test
    void bindsBothFamiliesAndRejectsUnverifiedWriters() throws Exception {
        var preview = resolve(main, "preview");
        assertThat(preview.root()).isEqualTo(repo);
        assertThat(preview.target()).matches("[a-f0-9]{64}");
        assertThat(preview.physicalId()).isEqualTo(LocalStorageOwners.key(jdbc, "tenant", preview.binding().getStorageId()));
        assertThat(preview.worktreeId()).isNotEqualTo(preview.physicalId()).isNotEqualTo(preview.commonId());
        for (String operation : List.of("stage", "unstage", "commit")) {
            access.recheck("tenant", "actor", main, operation, preview.target());
        }
        var refs = resolve(main, "refs");
        for (String operation : List.of("createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote")) {
            access.recheck("tenant", "actor", main, operation, refs.target());
        }
        stale(main, "commit", refs.target());
        stale(main, "stage", "0".repeat(64));
        git(repo, "commit", "--allow-empty", "-m", "after");
        access.recheck("tenant", "actor", main, "commit", preview.target());
        exclusive = false;
        stale(main, "commit", preview.target());
    }

    @Test
    void requiresOwnerEvenForPreviewAndRefs() {
        var target = resolve(main, "preview");
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        assertThat(registry.accessOf("tenant", "actor", workspace).canCreate()).isTrue();
        stale(main, "stage", target.target());
        denied(main, "refs");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        denied(main, "preview");
        assertThatThrownBy(() -> access.resolve("other", "actor", main, "preview"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
    }

    @Test
    void refusesImportedLocalRepositoryEvenForOwner() throws Exception {
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        properties.getRuntimeBroker().setStateDirectory(Files.createDirectory(temp.resolve("runtime")).toRealPath().toString());
        var importGuard = new WorkspaceStorageGuard(jdbc, manager, properties, identities());
        Path project = Files.createDirectories(temp.resolve("projects/imported")).toRealPath();
        git(project, "init");
        git(project, "commit", "--allow-empty", "-m", "base");
        var imported = new WorkspaceCreationStore(jdbc, manager, importGuard, registry, properties, new ObjectMapper(), Clock.systemUTC())
                .create("tenant", "actor", "Imported", "import", null, null, project.toString());
        var locator = new Locator(null, imported.workspaceId(), imported.defaultCwdRelative());
        assertThat(files.scope("tenant", "actor", locator).kind()).isEqualTo("LOCAL");
        denied(locator, "preview");
    }

    @Test
    void refusesBothAliasesAfterDirectoryReuse() {
        var second = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, new ObjectMapper(), Clock.systemUTC())
                .create("tenant", "actor", "Shared", "reuse", workspace, "src");
        denied(new Locator(null, second.workspaceId(), "src"), "preview");
        denied(main, "preview");
    }

    @Test
    void discardedChildNoLongerOccupiesParentStorage() {
        var parent = resolve(main, "preview");
        var children = new JdbcChildWorkspaceStore(jdbc, manager);
        var child = children.admit("tenant", "parent", "run", parent.binding(), 1);
        denied(main, "preview");
        var claimed = children.claim(child, "worker", 2, 120000);
        assertThat(children.transition(claimed, "worker", JdbcChildWorkspaceStore.DISCARDED, Map.of(), 3)).isTrue();
        assertThat(resolve(main, "preview").target()).isEqualTo(parent.target());
    }

    @Test
    void registrationAndMountChangesInvalidateIssuedTargets() {
        String before = resolve(main, "preview").target();
        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1");
        stale(main, "stage", before);
        String next = resolve(main, "refs").target();
        jdbc.update("UPDATE ma_storage_owner SET mount_revision = mount_revision + 1");
        stale(main, "refs", next);
        jdbc.update("UPDATE ma_storage SET registration_json = '{}' ");
        denied(main, "commit");
    }

    @Test
    void restoringOriginalMountInvalidatesOnlyEarlierTargets() {
        var before = resolve(main, "preview");
        String storageId = before.binding().getStorageId();
        String operation = UUID.randomUUID().toString();
        guard.fence("tenant", storageId, 1, operation);
        scopeInvalid(main, "preview");
        guard.restoreOriginal("tenant", storageId, 1, operation);

        var restored = resolve(main, "preview");
        assertThat(restored.target()).isNotEqualTo(before.target());
        stale(main, "stage", before.target());
        access.recheck("tenant", "actor", main, "stage", restored.target());
        access.recheck("tenant", "actor", main, "createBranch", resolve(main, "refs").target());

        jdbc.update("UPDATE ma_storage_owner SET mount_completed_operation_id = 'bad'");
        scopeInvalid(main, "preview");
    }

    @Test
    void originalMountMustCompleteTheCreationOperation() {
        jdbc.update("UPDATE ma_storage_owner SET mount_completed_operation_id = ?", UUID.randomUUID().toString());
        scopeInvalid(main, "preview");
    }

    @Test
    void malformedRegistrationIsAnInvalidScope() {
        for (String json : List.of("{\"schemaVersion\":1,\"operationId\":\"bad\"}", "{",
                "{\"schemaVersion\":0,\"operationId\":\"" + UUID.randomUUID() + "\"}")) {
            assertThat(jdbc.update("UPDATE ma_storage SET registration_json = ?", json)).isOne();
            assertThatThrownBy(() -> resolve(main, "preview"))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid");
                        assertThat(error.getCause()).isNotNull();
                    });
        }
    }

    @Test
    void requiresCompletedReceiptAndLocalStorage() {
        jdbc.update("UPDATE ma_request_receipt SET state = 'PENDING'");
        denied(main, "preview");
        jdbc.update("UPDATE ma_request_receipt SET state = 'COMPLETED'");
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL'");
        denied(main, "refs");
        verifyNoInteractions(ssh);
    }

    @Test
    void rejectsNestedOrForeignMetadataAndNeverSearchesParents() throws Exception {
        Path child = Files.createDirectory(repo.resolve("child"));
        Locator nested = new Locator(null, workspace, "src/child");
        denied(nested, "preview");
        git(child, "init");
        denied(nested, "refs");
        denied(main, "preview");
        Files.move(child, temp.resolve("other"));
        Files.createSymbolicLink(repo.resolve("escape"), temp);
        denied(main, "refs");
        Files.delete(repo.resolve("escape"));
        Files.move(repo.resolve(".git"), temp.resolve("outside"));
        Files.createSymbolicLink(repo.resolve(".git"), temp.resolve("outside"));
        denied(main, "preview");
    }

    @Test
    void samePathDifferentPhysicalCheckoutOrCommonDirectoryIsStale() throws Exception {
        var original = resolve(main, "preview");
        Files.move(repo, storage.resolve("old"));
        Files.createDirectory(repo);
        Files.move(storage.resolve("old/.git"), repo.resolve(".git"));
        var replacement = resolve(main, "preview");
        assertThat(replacement.commonId()).isEqualTo(original.commonId());
        assertThat(replacement.worktreeId()).isNotEqualTo(original.worktreeId());
        stale(main, "commit", original.target());
        Files.move(repo.resolve(".git"), storage.resolve("saved"));
        git(repo, "init");
        git(repo, "commit", "--allow-empty", "-m", "replacement");
        stale(main, "commit", replacement.target());
    }

    @Test
    void sessionRequiresOwnerAndCurrentGeneration() {
        Locator session = session("src");
        var target = resolve(session, "preview");
        stale(main, "stage", target.target());
        jdbc.update("UPDATE ma_session SET owner_actor_key = 'other', owner_only = 0");
        stale(session, "stage", target.target());
        jdbc.update("UPDATE ma_session SET owner_actor_key = 'actor'");
        jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
        denied(session, "refs");
    }

    @Test
    void sessionDeletionWaitsForRecheckAndInvalidatesTheTarget() {
        Locator session = session("src");
        String target = resolve(session, "preview").target();
        assertThat(jdbc.update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session'")).isOne();
        var other = new TransactionTemplate(manager);
        other.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        var checking = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> {
            other.executeWithoutResult(status -> assertThat(jdbc.queryForList(
                    "SELECT 1 FROM ma_session WHERE tenant_id = 'tenant' AND session_id = 'session' FOR UPDATE SKIP LOCKED",
                    Integer.class)).isEmpty());
            return true;
        });
        checking.recheck("tenant", "actor", session, "stage", target);
        assertThat(jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE session_id = 'session'")).isOne();
        assertThatThrownBy(() -> access.recheck("tenant", "actor", session, "stage", target))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    @Test
    void refusesHardLinkedMetadataAlternatesAndCommonDir() throws Exception {
        var metadata = repo.resolve(".git");
        Files.createLink(metadata.resolve("config-hard"), metadata.resolve("config"));
        scopeInvalid(main, "preview");
        Files.delete(metadata.resolve("config-hard"));
        resolve(main, "preview");
        Files.createDirectories(metadata.resolve("objects/info"));
        Files.writeString(metadata.resolve("objects/info/alternates"), "/tmp/other\n");
        scopeInvalid(main, "preview");
        Files.delete(metadata.resolve("objects/info/alternates"));
        resolve(main, "preview");
        Files.writeString(metadata.resolve("commondir"), "../other\n");
        scopeInvalid(main, "preview");
        Files.delete(metadata.resolve("commondir"));
        resolve(main, "preview");
    }

    @Test
    void refusesAmbientTransaction() {
        new TransactionTemplate(manager).executeWithoutResult(status ->
                assertThatThrownBy(() -> access.resolve("tenant", "actor", main, "preview"))
                        .isInstanceOfSatisfying(RuntimeBrokerException.class,
                                error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable")));
    }

    @Test
    void linkedSessionIsUnsupportedBeforeWorkerOrJournalAdmission() throws Exception {
        readySessionWorktree();
        var supervisor = mock(LocalGitSupervisor.class);
        when(supervisor.capabilities()).thenReturn(new ObjectMapper().writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1))));
        var witness = new WorkspaceGitWitness(supervisor);
        var service = new WorkspaceGitMutations(access, new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles()),
                new WorkspaceGitJournal(jdbc, manager, witness::verify), new WorkspaceGitLocalRunner(witness, identities()));
        var refs = resolve(new Locator("session", null, null), "refs");
        var branch = Map.<String, Object>of("sessionId", "session", "operation", "createBranch", "target", refs.target(),
                "requestId", "branch", "name", "topic", "expectedHead", "a".repeat(40), "refsVersion", "b".repeat(64));
        for (var request : List.<Map<String, Object>>of(Map.of("sessionId", "session", "operation", "preview"),
                Map.of("sessionId", "session", "operation", "refs"), branch)) {
            assertThatThrownBy(() -> service.handle("tenant", "actor", request))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                    });
        }
        jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1");
        assertThatThrownBy(() -> service.handle("tenant", "actor", branch))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        verifyNoInteractions(supervisor);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
    }

    @Test
    void sessionWithoutWorktreeCannotSwitchBranchAtAccessLayer() {
        Locator session = new Locator("session", null, null);
        assertThat(resolve(session, "refs")).isNotNull();
        scopeInvalid(session, "switchBranch");
    }

    @Test
    void linkedSessionRejectsSwitchBranchAcrossAccessMutationsAndRunnerEvenWithSwitchCapability() throws Exception {
        String cwd = readySessionWorktree();
        Locator session = new Locator("session", null, null);
        var refs = resolve(session, "refs");
        scopeInvalid(session, "switchBranch");
        scopeInvalid(new Locator(null, workspace, cwd), "switchBranch");
        assertThatThrownBy(() -> access.recheck("tenant", "actor", session, "switchBranch", refs.target()))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        String operation = "a".repeat(32);
        String execution = fence.acquire(refs.binding(), refs.physicalId(), refs.commonId(), refs.worktreeId(),
                operation, 1, ignored -> {});
        try {
            assertThatThrownBy(() -> access.recheckHeld("tenant", "actor", session, "switchBranch",
                    refs.target(), operation, 1, execution))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        } finally {
            fence.release(refs.binding(), refs.physicalId(), refs.commonId(), refs.worktreeId(),
                    operation, 1, execution, () -> {});
        }
        var supervisor = mock(LocalGitSupervisor.class);
        when(supervisor.capabilities()).thenReturn(new ObjectMapper().writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1,
                        "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1, "workspaceGitSwitchPlan", 1))));
        var witness = new WorkspaceGitWitness(supervisor);
        var runner = new WorkspaceGitLocalRunner(witness, identities());
        var service = new WorkspaceGitMutations(access, fence,
                new WorkspaceGitJournal(jdbc, manager, witness::verify), runner);
        var switchBranch = Map.<String, Object>of("sessionId", "session", "operation", "switchBranch",
                "target", refs.target(), "requestId", "switch-1", "name", "topic",
                "expectedHead", "a".repeat(40), "refsVersion", "b".repeat(64));
        assertThatThrownBy(() -> service.handle("tenant", "actor", switchBranch))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid");
                });
        assertThatThrownBy(() -> runner.inspect(refs, Map.of("operation", "refs")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThatThrownBy(() -> runner.begin("b".repeat(32), 1, new WorkspaceGitMutations.Host("host", "boot"), refs))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        verifyNoInteractions(supervisor);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
    }

    @Test
    void readyWorktreeSharesCommonIdentityButCannotSwitchOrReuseOldRevision() throws Exception {
        String cwd = readySessionWorktree();
        Locator session = new Locator("session", null, null);
        var checkout = resolve(session, "refs");
        var original = resolve(main, "refs");
        assertThat(checkout.root()).isEqualTo(storage.resolve(cwd));
        assertThat(checkout.physicalId()).isEqualTo(original.physicalId());
        assertThat(checkout.commonId()).isEqualTo(original.commonId());
        assertThat(checkout.worktreeId()).isNotEqualTo(original.worktreeId());
        denied(new Locator(null, workspace, cwd), "preview");
        denied(session, "switchBranch");
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        String operation = "a".repeat(32);
        String execution = fence.acquire(checkout.binding(), checkout.physicalId(), checkout.commonId(), checkout.worktreeId(),
                operation, 1, ignored -> {});
        Runnable held = () -> access.recheckHeld("tenant", "actor", session, "createBranch", checkout.target(), operation, 1, execution);
        held.run();
        assertThatThrownBy(() -> resolve(session, "refs"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
        assertThatThrownBy(() -> access.recheck("tenant", "actor", session, "createBranch", checkout.target()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
        assertThatThrownBy(() -> access.recheckHeld("tenant", "actor", session, "createBranch", checkout.target(), operation, 2, execution))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> access.recheckHeld("tenant", "actor", session, "createBranch", checkout.target(), operation, 1, "0".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        held.run();
        assertThat(jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1")).isOne();
        assertThatThrownBy(held::run).isInstanceOf(ManagedAgentException.class);
        fence.release(checkout.binding(), checkout.physicalId(), checkout.commonId(), checkout.worktreeId(), operation, 1, execution, () -> {});
        stale(session, "createBranch", checkout.target());
    }

    @Test
    void readyWorktreeRequiresPersistedIdentityDuringAndAfterFence() throws Exception {
        readySessionWorktree();
        Locator session = new Locator("session", null, null);
        var checkout = resolve(session, "refs");
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        String operation = "a".repeat(32);
        String execution = fence.acquire(checkout.binding(), checkout.physicalId(), checkout.commonId(),
                checkout.worktreeId(), operation, 1, ignored -> {});
        try {
            assertThat(jdbc.update("UPDATE ma_session_worktree SET identity_json = NULL WHERE state = 'READY'")).isOne();
            assertThatThrownBy(() -> access.recheckHeld("tenant", "actor", session, "createBranch",
                    checkout.target(), operation, 1, execution))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
        } finally {
            fence.release(checkout.binding(), checkout.physicalId(), checkout.commonId(),
                    checkout.worktreeId(), operation, 1, execution, () -> {});
        }
        scopeInvalid(session, "refs");
    }

    @Test
    void concurrentWorktreeBlockDuringHeldRecheckInvalidatesTarget() throws Exception {
        String cwd = readySessionWorktree();
        Locator session = new Locator("session", null, null);
        var checkout = resolve(session, "createBranch");
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        String operation = "a".repeat(32);
        String execution = fence.acquire(checkout.binding(), checkout.physicalId(), checkout.commonId(), checkout.worktreeId(),
                operation, 1, ignored -> {});
        try {
            var mutated = new AtomicBoolean();
            var racingJdbc = new JdbcTemplate(jdbc.getDataSource()) {
                @Override
                public <T> List<T> queryForList(String sql, Class<T> elementType, Object... args) {
                    List<T> result = super.queryForList(sql, elementType, args);
                    if (sql.startsWith("SELECT 1 FROM ma_storage_owner") && sql.contains("FOR UPDATE")
                            && mutated.compareAndSet(false, true)) {
                        try (var connection = jdbc.getDataSource().getConnection(); var statement = connection.createStatement()) {
                            statement.executeUpdate("UPDATE ma_session_worktree SET state = 'BLOCKED', revision = revision + 1"
                                    + " WHERE tenant_id = 'tenant' AND session_id = 'session'");
                        } catch (SQLException error) {
                            throw new IllegalStateException(error);
                        }
                    }
                    return result;
                }
            };
            var racing = new WorkspaceGitAccess(files, registry, guard, racingJdbc, manager, (binding, physical) -> true);
            assertThatThrownBy(() -> racing.recheckHeld("tenant", "actor", session, "createBranch", checkout.target(), operation, 1, execution))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                            assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
            assertThat(mutated.get()).isTrue();
            assertThat(jdbc.queryForObject("SELECT state FROM ma_session_worktree WHERE session_id = 'session'", String.class))
                    .isEqualTo("BLOCKED");
        } finally {
            fence.release(checkout.binding(), checkout.physicalId(), checkout.commonId(), checkout.worktreeId(), operation, 1, execution, () -> {});
        }
    }

    String readySessionWorktree() throws Exception {
        var store = VerificationFixtures.configure(new JdbcSessionWorktreeStore(jdbc, registry, guard));
        var location = store.source("tenant", "actor", new WorkspaceSelection(workspace, "src"));
        var binding = location.resolved().binding();
        String id = UUID.randomUUID().toString().replace("-", "");
        String cwd = SessionWorktreeGit.CONTAINER + "/" + id;
        session(cwd);
        try (var git = new SessionWorktreeGit(new ChildWorktreeGit("git", Duration.ofSeconds(10)))) {
            var source = git.source(storage, "src", null);
            var plan = new Plan("tenant", workspace, binding.getWorkspaceGeneration(), binding.getStorageId(), "src",
                    binding.getContextConfigRef(), binding.getContextRevision(), storage.toString(), SessionWorktreeGit.identity(storage),
                    source.repositoryRelative(), source.offset(), source.commonDirectory(), source.commonIdentity(), null,
                    source.commit(), id, cwd, cwd, "worktree-managed-" + id);
            new TransactionTemplate(manager).executeWithoutResult(status -> store.admit("tenant", "actor", "session", plan, location.resolved()));
            denied(new Locator("session", null, null), "preview");
            var claim = store.claim(store.due().getFirst(), "owner", 120000);
            assertThat(store.complete(claim, "owner", "READY", git.prepare(plan), null)).isTrue();
        }
        return cwd;
    }

    @Test
    void transientIdentityReadIsRetryable() {
        var failing = new WorkspaceStorageGuard(jdbc, manager, properties, new StorageIdentityReader() {
            @Override
            public StorageIdentityReader.Identity read(Path root) throws IOException {
                throw new IOException("transient identity read");
            }
        });
        var retryable = new WorkspaceGitAccess(files, registry, failing, jdbc, manager, (binding, physical) -> true);
        assertThatThrownBy(() -> retryable.resolve("tenant", "actor", main, "preview"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
    }

    @Test
    void unreadableCheckoutIsRetryable() throws Exception {
        Path blocked = Files.createDirectory(repo.resolve("blocked"));
        try {
            Files.setPosixFilePermissions(blocked, PosixFilePermissions.fromString("---------"));
            assertThatThrownBy(() -> resolve(main, "preview"))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                        assertThat(error.isRetryable()).isTrue();
                    });
        } finally {
            Files.setPosixFilePermissions(blocked, PosixFilePermissions.fromString("rwx------"));
        }
    }

    private Locator session(String cwd) {
        var binding = files.scope("tenant", "actor", main).binding();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, owner_actor_key)"
                + " SELECT tenant_id, 'session', 'agent', 0, 0, workspace_id, workspace_generation, storage_id, ?, ?, 1, config_ref, policy_ref, 'actor'"
                + " FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = ?", cwd, binding.getContextConfigRef(), workspace);
        return new Locator("session", null, null);
    }

    WorkspaceGitAccess.Target resolve(Locator locator, String operation) {
        return access.resolve("tenant", "actor", locator, operation);
    }

    private void denied(Locator locator, String operation) {
        assertThatThrownBy(() -> resolve(locator, operation)).isInstanceOf(ManagedAgentException.class);
    }

    private void scopeInvalid(Locator locator, String operation) {
        assertThatThrownBy(() -> resolve(locator, operation)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_git_scope_invalid"));
    }

    private void stale(Locator locator, String operation, String target) {
        assertThatThrownBy(() -> access.recheck("tenant", "actor", locator, operation, target)).isInstanceOf(ManagedAgentException.class);
    }
}
