package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.session.ManagedUserMessagePolicy;
import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransportTestAccess;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.fail;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class WorkspaceGitFenceTest {
    private static final String OP = "a".repeat(32);
    @TempDir
    Path temp;
    private final WorkspaceCreationStoreTest fixture = new WorkspaceCreationStoreTest() {
        @Override
        protected DataSource dataSource() {
            return source();
        }
    };

    DataSource source() {
        return new WorkspaceCreationStoreTest().dataSource();
    }
    private WorkspaceGitFence fence;
    private TransactionTemplate tx;
    private JdbcTemplate jdbc;
    private ContextBinding binding;
    private String physical;
    private String common;
    private Path root;
    private ManagedAgentStore store;
    private String session;

    @BeforeEach
    void prepare() throws Exception {
        fixture.temp = temp;
        fixture.setUp();
        jdbc = fixture.jdbc;
        var manager = new DataSourceTransactionManager(fixture.source);
        tx = new TransactionTemplate(manager);
        fence = new WorkspaceGitFence(jdbc, manager, fixture.guard, new LocalWorktreeFiles());
        var workspace = fixture.store(fixture.guard).create("tenant", "actor", "Repo", "repo").workspaceId();
        String storage = WorkspaceMigrationAdmission.workspaceStorage(jdbc, "tenant", workspace);
        binding = context(".", 1);
        root = fixture.guard.createdStorageRoot("tenant", storage);
        physical = LocalStorageOwners.key(jdbc, "tenant", storage);
        common = key(Files.createDirectory(root.resolve(".git")));
        fixture.properties.getHarness().setWorkspaceFilesEnabled(true);
        store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                fixture.registry, fixture.properties, new SdkHarnessRules());
        session = tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant").actorId("actor").idempotencyKey("session-key").requestDigest("digest")
                .agentId("qwen-code").selection(new WorkspaceSelection(workspace, ".")).build()).sessionId());
    }

    private ContextBinding context(String cwd, long generation) {
        return jdbc.queryForObject("SELECT workspace_id, storage_id FROM ma_workspace", (row, index) ->
                new ContextBinding("tenant", row.getString(1), generation, row.getString(2), cwd,
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1));
    }

    private String key(Path path) {
        return LocalStorageOwners.physicalKey(fixture.guard.identity(path));
    }

    private String acquire() {
        return fence.acquire(binding, physical, common, physical, OP, 2, ignored -> {});
    }

    private void release(String execution) {
        fence.release(binding, physical, common, physical, OP, 2, execution, () -> {});
    }

    private void busy(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
    }

    @Test
    void queueSubmissionAndGitAcquisitionExcludeEachOtherButAllowReplay() {
        var harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsUserMessageQueue()).thenReturn(true);
        var digests = new RequestDigests();
        var policy = new ManagedUserMessagePolicy(store, digests, harness, fixture.registry);
        var messages = VerificationFixtures.configure(new JdbcManagedUserMessageStore(jdbc, new ObjectMapper(), digests, policy));
        var submit = new Command("submit", null, null, List.of(new InputBlock("text", "review current branch")));
        String held = acquire();
        busy(() -> messages.command("tenant", "actor", session, "queue", submit));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message", Integer.class)).isZero();
        release(held);

        var accepted = messages.command("tenant", "actor", session, "queue", submit);
        var message = accepted.messages().getFirst();
        assertThat(message.state()).isEqualTo("queued");
        busy(this::acquire);
        messages.command("tenant", "actor", session, "withdraw", new Command("withdraw", message.id(), message.revision(), null));
        String next = acquire();
        assertThat(messages.command("tenant", "actor", session, "queue", submit)).isEqualTo(accepted);
        release(next);
    }

    @Test
    void pendingCloseWithoutCommandReceiptBlocksGitUntilSettlement() {
        tx.executeWithoutResult(status -> store.beginWorkspaceLifecycle("tenant", session, OperationKind.CLOSE,
                "actor", "a".repeat(64), "close", "digest", true, 2));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND'"
                + " AND state = 'PENDING'", Integer.class)).isZero();
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        assertThat(jdbc.update("UPDATE ma_operation SET state = 'COMPLETED' WHERE operation_kind = 'CLOSE'"
                + " AND state = 'PENDING'")).isOne();
        fence.checkIdle(binding, physical);
        release(acquire());
    }

    @Test
    void callbacksRollBackWithExactGenerationAndExecution() {
        Runnable abort = () -> {
            jdbc.update("UPDATE ma_workspace SET display_name = 'aborted'");
            throw new IllegalStateException("abort");
        };
        assertThatThrownBy(() -> fence.acquire(binding, physical, common, physical, OP, 2, id -> abort.run())).hasMessage("abort");
        String execution = acquire();
        assertThatThrownBy(() -> fence.release(binding, physical, common, physical, OP, 2, execution, abort)).hasMessage("abort");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace", String.class)).isEqualTo("Repo");
        Runnable stale = () -> fail("stale settlement");
        busy(() -> fence.release(binding, physical, common, physical, OP, 1, execution, stale));
        busy(() -> fence.release(binding, physical, physical, physical, OP, 2, execution, stale));
        busy(() -> fence.release(binding, physical, common, physical, OP, 2, OP, stale));
        var authority = new JdbcWorkspaceExecutionStore(jdbc, tx.getTransactionManager(), fixture.guard);
        assertThat(authority.releaseStaleMaintenance(Long.MAX_VALUE, 0)).isZero();
        busy(() -> authority.releaseMaintenance(binding, OP, 2, execution));
        assertThat(StorageOwnerMembership.membersAllowed(jdbc, physical)).isFalse();
        release(execution);
        String successor = acquire();
        busy(() -> release(execution));
        release(successor);
    }

    @Test
    void siblingInventoryMustBeCompleteAndSharesTheMainOwner() throws Exception {
        String id = "b".repeat(32);
        String cwd = ".qwen-managed-worktrees/" + id;
        Files.delete(root.resolve(".git"));
        Path project = Files.createDirectory(root.resolve("project"));
        SessionWorktreeStoreTest.git(project, "init", "-b", "main");
        SessionWorktreeStoreTest.git(project, "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "initial");
        binding = context("project", 1);
        common = key(project.resolve(".git"));
        String main = key(project);
        var git = new SessionWorktreeGit(new ChildWorktreeGit("git", java.time.Duration.ofSeconds(10)));
        var source = git.source(root, "project", null);
        var plan = new Plan("tenant", binding.getWorkspaceId(), 1, binding.getStorageId(), "project",
                binding.getContextConfigRef(), 1, root.toString(), SessionWorktreeGit.identity(root), "project", ".",
                source.commonDirectory(), source.commonIdentity(), null, source.commit(), id, cwd, cwd, "worktree-managed-" + id);
        String saved = git.prepare(plan);
        busy(() -> fence.acquire(binding, physical, common, main, OP, 2, ignored -> fail("unknown sibling")));
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, identity_json, operation_id, gmt_create, gmt_modified)"
                + " SELECT tenant_id, ?, workspace_id, storage_id, ?, ?, 'actor', 'READY', 1, ?, ?, ?, 1, 1 FROM ma_workspace",
                session, physical, id, new ObjectMapper().writeValueAsString(plan), saved, id);
        busy(() -> fence.acquire(binding, physical, common, main, OP, 2, ignored -> fail("missing operation")));
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.SESSION_WORKTREE, id,
                WorkspaceOperations.values("session_id", session, "storage_id", binding.getStorageId(), "state", "READY",
                        "phase", "READY", "delivery_state", "PENDING", "request_json", new ObjectMapper().writeValueAsString(plan)));
        Path independent = Files.createDirectory(root.resolve("independent"));
        SessionWorktreeStoreTest.git(independent, "init", "-b", "main");
        var independentBinding = context("independent", 1);
        String independentCommon = key(independent.resolve(".git"));
        String independentCheckout = key(independent);
        String execution = fence.acquire(independentBinding, physical, independentCommon, independentCheckout, OP, 2, ignored -> {});
        busy(() -> fence.acquire(binding, physical, common, main, OP, 2, ignored -> fail("same physical owner")));
        fence.release(independentBinding, physical, independentCommon, independentCheckout, OP, 2, execution, () -> {});
        var other = context(cwd, 1);
        String checkout = key(root.resolve(cwd));
        String first = fence.acquire(binding, physical, common, main, OP, 2, ignored -> {});
        busy(() -> fence.acquire(other, physical, common, checkout, OP, 3, ignored -> fail("overlap")));
        busy(() -> fence.release(other, physical, common, main, OP, 2, first, () -> fail("binding")));
        busy(() -> fence.release(binding, physical, common, checkout, OP, 2, first, () -> fail("checkout")));
        fence.release(binding, physical, common, main, OP, 2, first, () -> {});
        String second = fence.acquire(other, physical, common, checkout, OP, 3, ignored -> {});
        busy(() -> fence.acquire(binding, physical, common, main, OP, 2, ignored -> fail("overlap")));
        fence.release(other, physical, common, checkout, OP, 3, second, () -> {});
        jdbc.update("UPDATE ma_session_worktree SET physical_id = ?", common);
        busy(() -> fence.acquire(binding, physical, common, main, OP, 2, ignored -> fail("wrong owner")));
    }

    @Test
    void refusesDriftMembersAndAliases() {
        busy(() -> fence.acquire(context(".", 2), physical, common, physical, OP, 2, ignored -> fail("generation")));
        busy(() -> fence.acquire(binding, physical, physical, physical, OP, 2, ignored -> fail("common")));
        jdbc.update("UPDATE ma_storage_owner SET member_count = 1");
        busy(this::acquire);
        jdbc.update("UPDATE ma_storage_owner SET member_count = 0");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ?", OP);
        busy(this::acquire);
        jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL");
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, storage_kind, registration_state,"
                + " registration_revision, registration_json, gmt_create, gmt_modified) SELECT 'foreign', 'other', physical_id,"
                + " storage_kind, registration_state, registration_revision, registration_json, 1, 1 FROM ma_storage");
        busy(this::acquire);
    }

    private void turn() {
        tx.executeWithoutResult(status -> store.insertTurnCommand("tenant", "SUBMIT_TURN", "prompt", "digest",
                session, List.of(), "payload", "actor"));
    }

    @Test
    void uncommittedTurnAndGitSerializeInBothOrders() throws Exception {
        try (var pool = Executors.newSingleThreadExecutor()) {
            var start = new CountDownLatch(1);
            var turn = pool.submit(() -> {
                assertThat(start.await(5, TimeUnit.SECONDS)).isTrue();
                busy(this::turn);
                return true;
            });
            String execution = fence.acquire(binding, physical, common, physical, OP, 2, ignored -> {
                start.countDown();
                assertThatThrownBy(() -> turn.get(200, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
            });
            turn.get(5, TimeUnit.SECONDS);
            release(execution);
            var waiting = tx.execute(status -> {
                turn();
                var contender = pool.submit(() -> busy(this::acquire));
                assertThatThrownBy(() -> contender.get(200, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
                return contender;
            });
            waiting.get(5, TimeUnit.SECONDS);
            for (String state : List.of("ACCEPTED", "RUNNING", "CANCELLING", "RECOVERY_BLOCKED")) {
                jdbc.update("UPDATE ma_turn SET status = ?", state);
                busy(() -> fence.checkIdle(binding, physical));
                busy(this::acquire);
            }
        }
    }

    @Test
    void readyBindingControlsAndGitExcludeEachOtherThroughTransportCompletion() throws Exception {
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var selected = new CompletableFuture<Void>();
        var resume = new CompletableFuture<Void>();
        var repository = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        var bindings = new DelegatingBindingRepository(repository) {
            @Override
            public void requireHarnessAdmission(RuntimeProvisionRequest request, RuntimeScope current, String harness,
                    RuntimeLifecycleAuthority authority) {
                delegate.requireHarnessAdmission(request, current, harness, authority);
                selected.complete(null);
                resume.orTimeout(10, TimeUnit.SECONDS).join();
            }
        };
        RuntimeProvisioner provisioner = request -> CompletableFuture.completedFuture(
                new RuntimeLease("worker", URI.create("http://127.0.0.1:9"), "test", "lease", 1));
        var transport = org.mockito.Mockito.mock(RuntimeTransport.class);
        var definitions = new CompletableFuture<List<Map<String, Object>>>();
        var extension = new CompletableFuture<Map<String, Object>>();
        org.mockito.Mockito.when(transport.mcpDefinitions(org.mockito.Mockito.any())).thenReturn(definitions);
        org.mockito.Mockito.when(transport.extensionControl(org.mockito.Mockito.any(), org.mockito.Mockito.eq(session),
                org.mockito.Mockito.anyMap())).thenReturn(extension).thenThrow(new IllegalStateException("sync"));
        var status = Map.<String, Object>of("kind", "extension-status", "operationId", "550e8400-e29b-41d4-a716-446655440000");
        try (var broker = new RuntimeBrokerService(id -> CompletableFuture.completedFuture(scope), provisioner, transport,
                bindings, new JdbcRuntimeSessionRepository(fixture.source), new JdbcToolExecutionRepository(fixture.source),
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1)); var pool = Executors.newSingleThreadExecutor()) {
            var ready = broker.warm(session, null).toCompletableFuture().join();
            var attempt = pool.submit(() -> broker.mcpDefinitions(session, null));
            selected.get(10, TimeUnit.SECONDS);
            String held = acquire();
            resume.complete(null);
            var delayed = attempt.get(10, TimeUnit.SECONDS);
            org.mockito.Mockito.verifyNoInteractions(transport);
            assertThatThrownBy(() -> delayed.toCompletableFuture().join()).hasCauseInstanceOf(RuntimeBrokerException.class);
            assertThatThrownBy(() -> broker.extensionControl(session, ready.getBindingId(), ready.getGeneration(), status)
                    .toCompletableFuture().join()).hasCauseInstanceOf(RuntimeBrokerException.class);
            org.mockito.Mockito.verifyNoInteractions(transport);
            release(held);
            var listing = broker.mcpDefinitions(session, null).toCompletableFuture();
            busy(this::acquire);
            var probe = broker.extensionControl(session, ready.getBindingId(), ready.getGeneration(), status).toCompletableFuture();
            assertThat(controlCount()).isEqualTo(2);
            definitions.complete(List.of());
            assertThat(listing.join()).isEmpty();
            assertThat(controlCount()).isOne();
            busy(this::acquire);
            assertThatThrownBy(() -> broker.extensionControl(session, ready.getBindingId(), ready.getGeneration(), status)
                    .toCompletableFuture().join()).hasRootCauseMessage("sync");
            assertThat(controlCount()).isOne();
            extension.completeExceptionally(new IllegalStateException("async"));
            assertThatThrownBy(probe::join).hasRootCauseMessage("async");
            assertThat(controlCount()).isOne();
            busy(this::acquire);
        }
    }

    @Test
    void timedOutControlStillExcludesGitWhileWorkerIsRunning() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var accepted = new CompletableFuture<Void>();
        var resume = new CompletableFuture<Void>();
        var first = new CompletableFuture<Void>();
        server.createContext("/", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                if (!first.complete(null)) {
                    accepted.complete(null);
                    resume.orTimeout(10, TimeUnit.SECONDS).join();
                }
                byte[] response = "{\"protocolVersion\":1,\"servers\":[]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            }
        });
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var endpoint = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
        RuntimeProvisioner provisioner = request -> CompletableFuture.completedFuture(
                new RuntimeLease("worker", endpoint, "test", "lease", 1));
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        server.start();
        try (var client = HttpClient.newHttpClient();
                var broker = new RuntimeBrokerService(id -> CompletableFuture.completedFuture(scope), provisioner,
                        HttpRuntimeTransportTestAccess.create(client, Duration.ofSeconds(2)), bindings,
                        new JdbcRuntimeSessionRepository(fixture.source), new JdbcToolExecutionRepository(fixture.source),
                        "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            assertThat(broker.mcpDefinitions(session, null).toCompletableFuture().join()).isEmpty();
            assertThat(controlCount()).isZero();
            release(acquire());
            var pending = broker.mcpDefinitions(session, null).toCompletableFuture();
            accepted.get(5, TimeUnit.SECONDS);
            busy(this::acquire);
            assertThatThrownBy(pending::join).hasCauseInstanceOf(RuntimeBrokerException.class);
            assertThat(resume.isDone()).isFalse();
            busy(this::acquire);
            assertThat(controlCount()).isOne();
        } finally {
            resume.complete(null);
            server.stop(0);
        }
    }

    @Test
    void sshControlTimeoutsDoNotWriteGitControlRegistrations() throws Exception {
        assertThat(jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL'")).isOne();
        assertThat(jdbc.update("UPDATE ma_storage_owner SET storage_kind = 'SSH_LOCAL'")).isOne();
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeProvisioner provisioner = request -> CompletableFuture.completedFuture(
                new RuntimeLease("worker", URI.create("http://127.0.0.1:9"), "test", "lease", 1));
        var transport = org.mockito.Mockito.mock(RuntimeTransport.class);
        org.mockito.Mockito.when(transport.mcpDefinitions(org.mockito.Mockito.any()))
                .thenAnswer(inv -> CompletableFuture.<List<Map<String, Object>>>failedFuture(
                        new TimeoutException("ssh-timeout")));
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        try (var broker = new RuntimeBrokerService(id -> CompletableFuture.completedFuture(scope), provisioner,
                transport, bindings, new JdbcRuntimeSessionRepository(fixture.source),
                new JdbcToolExecutionRepository(fixture.source), "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            assertThatThrownBy(() -> broker.mcpDefinitions(session, null).toCompletableFuture().join())
                    .hasRootCauseInstanceOf(TimeoutException.class);
            assertThat(jdbc.queryForObject("SELECT storage_id FROM ma_runtime_binding", String.class)).isNull();
            assertThatThrownBy(() -> broker.mcpDefinitions(session, null).toCompletableFuture().join())
                    .hasRootCauseInstanceOf(TimeoutException.class);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE state = 'CONTROL_DISPATCH'",
                    Integer.class)).isZero();
            org.mockito.Mockito.verify(transport, org.mockito.Mockito.times(2))
                    .mcpDefinitions(org.mockito.Mockito.any());
        }
    }

    @Test
    void explicitSshStorageSkipsRegistrationEvenBeforeControlCompletes() {
        assertThat(jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL'")).isOne();
        assertThat(jdbc.update("UPDATE ma_storage_owner SET storage_kind = 'SSH_LOCAL'")).isOne();
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        var request = new RuntimeProvisionRequest(scope, session, "ssh-process", binding.getStorageId());
        var initial = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofMinutes(1));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = new RuntimeResourceHandle(request.getProvisionerKind(), 1, Map.of("resource", "ssh"));
        var ready = bindings.compareAndSet(claimed, claimed.withAttestation(lease, handle, Instant.now(), Instant.now()));
        assertThat(ready.getRequest().getStorageId()).isEqualTo(binding.getStorageId());
        Runnable release = bindings.beginControlDispatch(ready);
        assertThat(controlCount()).isZero();
        release.run();
    }

    @Test
    void nullControlStageReleasesItsRegistration() throws Exception {
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeProvisioner provisioner = request -> CompletableFuture.completedFuture(
                new RuntimeLease("worker", URI.create("http://127.0.0.1:9"), "test", "lease", 1));
        var transport = org.mockito.Mockito.mock(RuntimeTransport.class);
        org.mockito.Mockito.when(transport.mcpDefinitions(org.mockito.Mockito.any())).thenAnswer(inv -> null);
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        try (var broker = new RuntimeBrokerService(id -> CompletableFuture.completedFuture(scope), provisioner,
                transport, bindings, new JdbcRuntimeSessionRepository(fixture.source),
                new JdbcToolExecutionRepository(fixture.source), "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            assertThatThrownBy(() -> broker.mcpDefinitions(session, null).toCompletableFuture().join())
                    .hasRootCauseMessage("operation returned no CompletionStage");
            assertThat(controlCount()).isZero();
            release(acquire());
        }
    }

    private int controlCount() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE physical_id = ?"
                + " AND work_kind = 'RUNTIME_BINDING' AND state = 'CONTROL_DISPATCH'", Integer.class, physical);
    }

    @Test
    void mountQueuesOnStorageWithoutHoldingWorkspace() throws Exception {
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(fixture.source);
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var runtime = bindings.findOrCreate(new RuntimeProvisionRequest(scope, session, "local-process", binding.getStorageId()));
        var member = new RuntimeSession(session, "runtime", "bootstrap", scope);
        sessions.findOrCreate(new RuntimeSessionRecord(member, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var mounts = sessions.mountOperations();
        try (var executor = Executors.newSingleThreadExecutor(Thread.ofPlatform().name("mount-admission").factory());
                var connection = fixture.source.getConnection(); var blocker = connection.createStatement()) {
            connection.setAutoCommit(false);
            try {
                blocker.executeQuery("SELECT storage_id FROM ma_storage FOR UPDATE").close();
                var mount = executor.submit(() -> mounts.begin(member, runtime.getBindingId(), runtime.getGeneration(),
                        RuntimeMountOperation.Mode.INITIAL, null, Duration.ofSeconds(15)));
                if (JdbcLockClauses.isH2(connection)) {
                    await().atMost(Duration.ofSeconds(5)).until(() -> !jdbc.queryForList(
                            "SELECT 1 FROM information_schema.sessions WHERE blocker_id IS NOT NULL"
                                    + " AND executing_statement LIKE '%s.storage_id = (SELECT w.storage_id FROM ma_workspace w%'")
                            .isEmpty());
                } else {
                    String schema = connection.getCatalog();
                    MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "mount admission");
                    assertThat(jdbc.queryForList("SELECT t.trx_query FROM information_schema.INNODB_TRX t"
                            + " JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id"
                            + " WHERE t.trx_state = 'LOCK WAIT' AND p.DB = ?", String.class, schema))
                            .anySatisfy(sql -> assertThat(sql)
                                    .contains("s.storage_id = (SELECT w.storage_id FROM ma_workspace w"));
                }
                blocker.executeQuery("SELECT workspace_id FROM ma_workspace FOR UPDATE NOWAIT").close();
                blocker.executeQuery("SELECT physical_id FROM ma_storage_owner FOR UPDATE NOWAIT").close();
                connection.commit();
                mounts.finish(mount.get(5, TimeUnit.SECONDS), true);
            } finally {
                connection.rollback();
            }
        }
    }

    @Test
    void runtimeAndToolAdmissionsAndReplaysAreFenced() {
        var bindings = new JdbcRuntimeBindingRepository(fixture.source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(fixture.source);
        var tools = new JdbcToolExecutionRepository(fixture.source);
        var scope = new RuntimeScope("tenant", binding.getWorkspaceId(), "1", root.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, session, "local-process", binding.getStorageId());
        var runtime = bindings.findOrCreate(request);
        var candidate = new RuntimeSessionRecord(new RuntimeSession(session, "runtime", "bootstrap", scope),
                runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        var tool = ToolExecutionRecord.prepared("execution", "key", runtime.getBindingId(), runtime.getGeneration(),
                session, "runtime", "prompt", "call", "digest", Map.of("sessionId", "runtime", "promptId", "prompt",
                        "callId", "call", "argsDigest", "digest"));
        var freshTool = ToolExecutionRecord.prepared("fresh-exec", "fresh-key", runtime.getBindingId(), runtime.getGeneration(),
                session, "runtime", "prompt", "fresh-call", "digest", Map.of("sessionId", "runtime", "promptId", "prompt",
                        "callId", "fresh-call", "argsDigest", "digest"));
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?", StorageOwnerMembership.gitHolder("c".repeat(64)));
        busy(() -> bindings.admitExecution(sessions, tools, freshTool));
        jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL");
        String execution = acquire();
        busy(() -> bindings.findOrCreate(request));
        busy(() -> bindings.admitSession(sessions, candidate));
        busy(() -> sessions.findOrCreate(candidate));
        busy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(scope, session, "local-process")));
        var missing = new RuntimeSessionRecord(candidate.getSession(), "missing", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        busy(() -> sessions.findOrCreate(missing));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session", Integer.class)).isZero();
        busy(() -> tools.findOrCreate(tool));
        release(execution);
        sessions.findOrCreate(candidate);
        busy(this::acquire);
        jdbc.update("UPDATE ma_runtime_session SET session_state = 'RELEASED', execution_storage_id = ?", physical);
        busy(this::acquire);
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL");
        tools.findOrCreate(tool);
        busy(this::acquire);
        jdbc.update("UPDATE ma_runtime_binding SET storage_id = NULL");
        busy(this::acquire);
        // Simulate a pre-existing unfinished receipt alongside a holder after an upgrade.
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?", StorageOwnerMembership.gitHolder("b".repeat(64)));
        busy(() -> tools.findOrCreate(tool));
        busy(() -> bindings.admitExecution(sessions, tools, tool));
        jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL");
        jdbc.update("UPDATE ma_runtime_binding SET storage_id = ?", binding.getStorageId());
        jdbc.update("UPDATE ma_tool_execution SET execution_state = 'ABANDONED', abandoned_at = 1, loss_evidence_id = 'proof'");
        var mounts = sessions.mountOperations();
        var mode = com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode.RELEASE;
        var lease = java.time.Duration.ofSeconds(15);
        var mount = mounts.begin(candidate.getSession(), runtime.getBindingId(), runtime.getGeneration(), mode, null, lease);
        busy(this::acquire);
        mounts.finish(mount, true);
        String held = acquire();
        busy(() -> mounts.begin(candidate.getSession(), runtime.getBindingId(), runtime.getGeneration(), mode, null, lease));
        busy(() -> sessions.findOrCreate(candidate));
        assertThat(tools.findOrCreate(tool).isTerminal()).isTrue();
        assertThat(bindings.admitExecution(sessions, tools, tool).isTerminal()).isTrue();
        release(held);
    }

    @Test
    void refusesUnsettledSessionStatesAndAllowsIdleActiveSession() {
        busy(() -> fence.checkIdle(null, physical));
        busy(() -> fence.checkIdle(binding, " "));

        // Idle ACTIVE session allows both fast idle precheck and authoritative fence acquire.
        fence.checkIdle(binding, physical);
        var held = acquire();
        busy(() -> fence.checkIdle(binding, physical));
        release(held);

        // Turn in RECOVERY_BLOCKED blocks; COMPLETED allows.
        turn();
        jdbc.update("UPDATE ma_turn SET status = 'RECOVERY_BLOCKED'");
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED'");
        fence.checkIdle(binding, physical);
        release(acquire());

        // Unsettled user messages block; consumed / withdrawn allow.
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES ('tenant', ?, 'msg-1', 1, 1, 'actor', '[]', 'queued')",
                session);
        for (String state : List.of("queued", "claimed", "recovery_blocked")) {
            jdbc.update("UPDATE ma_user_message SET state = ? WHERE message_id = 'msg-1'", state);
            busy(() -> fence.checkIdle(binding, physical));
            busy(this::acquire);
        }
        for (String settled : List.of("consumed", "withdrawn")) {
            jdbc.update("UPDATE ma_user_message SET state = ? WHERE message_id = 'msg-1'", settled);
            fence.checkIdle(binding, physical);
            release(acquire());
        }

        // Unexpired or unparseable requested ACTION blocks; expired or settled ACTION allows.
        Long dbNow = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        assertThat(dbNow).isNotNull();
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                + " record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', ?, 'action', 'act-1', 1, 1, 'ACTION', 'requested', 'act-1', 1, ?)",
                session, "{\"expiresAt\":" + (dbNow + 60_000L) + "}");
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        for (String badOptions : List.of("{}", "not-json", "{\"expiresAt\":1}trailing")) {
            jdbc.update("UPDATE ma_session_record SET options_json = ? WHERE record_id = 'act-1'", badOptions);
            busy(() -> fence.checkIdle(binding, physical));
            busy(this::acquire);
        }
        jdbc.update("UPDATE ma_session_record SET options_json = ? WHERE record_id = 'act-1'",
                "{\"expiresAt\":" + (dbNow - 60_000L) + "}");
        fence.checkIdle(binding, physical);
        release(acquire());
        jdbc.update("UPDATE ma_session_record SET state = 'decided', options_json = ? WHERE record_id = 'act-1'",
                "{\"expiresAt\":" + (dbNow + 60_000L) + "}");
        fence.checkIdle(binding, physical);
        release(acquire());

        // IMPORTING session blocks; ACTIVE allows.
        jdbc.update("UPDATE ma_session SET status = 'IMPORTING' WHERE tenant_id = 'tenant' AND session_id = ?", session);
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE' WHERE tenant_id = 'tenant' AND session_id = ?", session);
        fence.checkIdle(binding, physical);
        release(acquire());

        // PENDING SESSION_COMMAND receipt blocks; COMPLETED allows.
        jdbc.update("INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref,"
                + " scope_id, idempotency_key, idempotency_digest, request_digest, state, session_id, gmt_create,"
                + " gmt_modified) VALUES (?, 'SESSION_COMMAND', 'tenant', 'SESSION', ?, ?, 'cmd-pending', ?, ?,"
                + " 'PENDING', ?, 1, 1)",
                "r".repeat(64), ("tenant:" + session).getBytes(StandardCharsets.UTF_8),
                session.getBytes(StandardCharsets.UTF_8), "d".repeat(64), "sha256:" + "e".repeat(64), session);
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        jdbc.update("UPDATE ma_request_receipt SET state = 'COMPLETED' WHERE receipt_key = ?", "r".repeat(64));
        fence.checkIdle(binding, physical);
        release(acquire());

        // Leftovers on a terminal session no longer block a clean workspace.
        jdbc.update("UPDATE ma_user_message SET state = 'queued' WHERE message_id = 'msg-1'");
        jdbc.update("UPDATE ma_turn SET status = 'RECOVERY_BLOCKED'");
        jdbc.update("UPDATE ma_request_receipt SET state = 'PENDING' WHERE receipt_key = ?", "r".repeat(64));
        jdbc.update("UPDATE ma_session_record SET state = 'requested', options_json = ? WHERE record_id = 'act-1'",
                "{\"expiresAt\":" + (dbNow + 60_000L) + "}");
        busy(() -> fence.checkIdle(binding, physical));
        busy(this::acquire);
        for (String terminal : List.of("CLOSED", "ARCHIVED", "DELETED")) {
            jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = 'tenant' AND session_id = ?", terminal, session);
            fence.checkIdle(binding, physical);
            release(acquire());
        }
    }
}
