package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.fail;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceGitCloneTest {
    private static final String URL = "https://github.com/example/project.git";
    private static final Map<String, Object> START = Map.of("operation", "cloneStart", "requestId", "start",
            "name", " Project ", "url", URL);
    @TempDir Path temp;
    private WorkspaceCreationStore store;
    private WorkspaceStorageGuard guard;
    private WorkspaceGitClone service;
    private JdbcTemplate jdbc;
    private WorkspaceGitJournal journal;
    private WorkspaceGitCloneLedger ledger;
    private boolean allowed = true;
    private Map<String, Object> proof = Map.of();

    protected DataSource dataSource() {
        return new WorkspaceCreationStoreTest().dataSource();
    }

    static WorkspaceCreationStoreTest fixture(Path temp, DataSource database) throws Exception {
        var fixture = new WorkspaceCreationStoreTest() {
            @Override protected DataSource dataSource() {
                return database;
            }
        };
        fixture.temp = temp;
        fixture.setUp();
        fixture.guard = new WorkspaceStorageGuard(fixture.jdbc, new DataSourceTransactionManager(database), fixture.properties,
                path -> {
                    var attributes = Files.readAttributes(path, "unix:dev,ino");
                    return new StorageIdentityReader.Identity(path.toString(), "a".repeat(64),
                            Long.toUnsignedString(((Number) attributes.get("dev")).longValue()),
                            Long.toUnsignedString(((Number) attributes.get("ino")).longValue()),
                            "2026-10-15T00:00:00.123456789Z");
                });
        return fixture;
    }

    @BeforeEach
    void setup() throws Exception {
        var fixture = fixture(temp, dataSource());
        fixture.properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        store = fixture.store(fixture.guard);
        guard = fixture.guard;
        service = new WorkspaceGitClone(store, fixture.guard, (tenant, actor) -> allowed);
        jdbc = fixture.jdbc;
        journal = new WorkspaceGitJournal(jdbc, new DataSourceTransactionManager(fixture.source), (entry, value) -> value.equals(proof));
        ledger = new WorkspaceGitCloneLedger(journal, "host", "boot", entry -> proof);
    }

    @Test
    void concurrentAdmissionReservesOnceWithoutCreatingLeaf() throws Exception {
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("clone-admit-", 0).factory())) {
            var first = pool.submit(() -> {
                barrier.await(10, TimeUnit.SECONDS);
                return start();
            });
            barrier.await(10, TimeUnit.SECONDS);
            assertThat(start()).isEqualTo(first.get(10, TimeUnit.SECONDS));
        }
        assertThat(journal.pending(10)).hasSize(1);
        assertThat(destination()).doesNotExist();
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
    }

    @Test
    void revocationCancelsRunningCloneAndCannotPublish() {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            String head = checkout(root, url);
            assertThat(cancelled.getAsBoolean()).isFalse();
            allowed = false;
            assertThat(cancelled.getAsBoolean()).isTrue();
            stop(id, false);
            assertThatThrownBy(this::start).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("clone_denied"));
            return head;
        });
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(journal.get("t", "a", id).state()).isEqualTo("blocked");
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void storeDisabledDuringRunCancelsPollingAndNeverPublishes(boolean workerFails) {
        var watched = spy(store);
        var up = new AtomicBoolean(true);
        doAnswer(invocation -> up.get()).when(watched).enabled();
        service = new WorkspaceGitClone(watched, guard, (tenant, actor) -> allowed);
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            assertThat(cancelled.getAsBoolean()).isFalse();
            up.set(false);
            assertThat(cancelled.getAsBoolean()).isTrue();
            stop(id, false);
            if (workerFails) {
                throw new IllegalStateException("clone aborted");
            }
            return checkout(root, url);
        });
        up.set(true);
        assertThat(status(id)).containsEntry("state", workerFails ? "failed" : "blocked").doesNotContainKey("workspaceId");
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_storage")).isEmpty();
    }

    @Test
    void publishesOnceAndProtectsReservation() {
        String id = start();
        var key = jdbc.queryForObject("SELECT idempotency_key FROM ma_request_receipt", String.class);
        assertThatThrownBy(() -> store.create("t", "a", "Project", key)).isInstanceOf(ManagedAgentException.class);
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            assertThat(root).isEmptyDirectory();
            assertThat(url).isEqualTo(URL);
            assertThat(cancelled.getAsBoolean()).isFalse();
            service.execute("t", "a", id, ledger, (r, u, p, c) -> fail());
            bind(id);
            String head = checkoutFiles(root, url);
            assertThatThrownBy(() -> store.create("t", "a", "Import", "key", null, null, root.toString()))
                    .isInstanceOf(ManagedAgentException.class);
            progress.accept(75);
            progress.accept(75);
            progress.accept(100);
            progress.accept(0);
            assertThat(status(id)).containsEntry("percent", 75).doesNotContainKey("workspaceId");
            progress.accept(90);
            assertThat(status(id)).containsEntry("percent", 90);
            stop(id, false);
            return head;
        });
        assertThat(status(id)).containsEntry("state", "succeeded").containsEntry("percent", 100);
        assertThat(start()).isEqualTo(id);
        assertThat(jdbc.queryForObject("SELECT workspace_id FROM ma_workspace WHERE state='ACTIVE' AND display_name='Project'",
                String.class)).isEqualTo(status(id).get("workspaceId"));
        assertThatThrownBy(() -> store.create("t", "a", "Project", key)).isInstanceOf(ManagedAgentException.class);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void retriesRejectedReservationButBlocksUnknownDispatch(boolean revokedBeforeReserve) {
        var supervisor = mock(LocalGitCloneSupervisor.class);
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        var channel = new WorkspaceGitCloneChannel(supervisor, "fixture");
        journal = new WorkspaceGitJournal(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), channel::verify);
        ledger = channel.ledger(journal);
        String id = start();
        Path first = destination();
        var domain = mock(LocalGitCloneSupervisor.Domain.class);
        when(domain.id()).thenReturn("domain");
        when(domain.dispatch(any(), any(), any())).thenThrow(new IllegalStateException());
        when(supervisor.reserve(first)).thenThrow(new IllegalStateException());

        var execution = revokedBeforeReserve
                ? new WorkspaceGitClone(store, guard, (tenant, actor) -> Files.notExists(first)) : service;
        channel.execute(execution, journal, "t", "a", id);
        verify(supervisor, times(revokedBeforeReserve ? 0 : 1)).reserve(any());
        assertThat(status(id)).containsEntry("state", "failed");
        var facts = (Map<?, ?>) journal.get("t", "a", id).data().get("evidence");
        assertThat(facts.containsKey("isolationId")).isFalse();
        assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo("notDispatched");

        var request = Map.<String, Object>of("operation", "cloneRetry", "requestId", "retry", "jobId", id);
        var retry = service.handle("t", "a", request, ledger);
        assertThat(service.handle("t", "a", request, ledger)).isEqualTo(retry);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(2);
        String next = (String) retry.get("jobId");
        var intent = (Map<?, ?>) journal.get("t", "a", next).data().get("intent");
        Path second = first.resolveSibling((String) intent.get("receiptKey"));
        when(supervisor.reserve(second)).thenReturn(domain);
        channel.execute(service, journal, "t", "a", next);
        verify(supervisor).reserve(second);
        verify(domain).dispatch(any(), any(), any());
        assertThat(second).isNotEqualTo(first).isEmptyDirectory();
        assertThat(first).isEmptyDirectory();
        assertThat(status(next)).containsEntry("state", "blocked");
        assertThatThrownBy(() -> service.handle("t", "a", Map.of("operation", "cloneRetry", "requestId", "again", "jobId", next), ledger))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
    }

    @Test
    void confirmedFailureRetriesIntoFreshRootAndLeavesResidueAlone() {
        String id = start();
        Path first = destination();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            checkout(root, url);
            stop(id, false);
            throw new IllegalStateException();
        });
        assertThat(status(id)).containsEntry("state", "failed");
        var retry = service.handle("t", "a", Map.of("operation", "cloneRetry", "requestId", "retry", "jobId", id), ledger);
        String next = (String) retry.get("jobId");
        service.execute("t", "a", next, ledger, (root, url, progress, cancelled) -> {
            assertThat(root).isNotEqualTo(first).isEmptyDirectory();
            bind(next);
            String head = checkout(root, url);
            stop(next, false);
            return head;
        });
        assertThat(status(next)).containsEntry("state", "succeeded");
        assertThat(first.resolve(".git")).isDirectory();
    }

    @Test
    void doesNotAdoptOrRemoveExistingDirectory() throws IOException {
        String id = start();
        Path user = Files.createDirectory(destination()).resolve("user");
        Files.writeString(user, "keep");
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> fail());
        assertThat(status(id)).containsEntry("state", "blocked");
        assertThat(Files.readString(user)).isEqualTo("keep");
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing", "modified", "staged", "sparse", "assumed", "alias"})
    void blocksIncompleteCheckoutBeforeRegistration(String change) {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            String head = checkoutFiles(root, url);
            Path file = root.resolve("file.txt");
            try {
                switch (change) {
                    case "missing" -> Files.delete(file);
                    case "modified" -> Files.writeString(file, "changed");
                    case "staged" -> git(root, "rm", "--cached", "file.txt");
                    case "sparse" -> {
                        git(root, "update-index", "--skip-worktree", "file.txt");
                        Files.delete(file);
                    }
                    case "assumed" -> {
                        git(root, "update-index", "--assume-unchanged", "file.txt");
                        Files.writeString(file, "changed");
                    }
                    case "alias" -> {
                        Files.delete(file);
                        Files.createLink(file, root.resolve("other.txt"));
                    }
                    default -> throw new AssertionError(change);
                }
            } catch (IOException error) {
                throw new AssertionError(error);
            }
            stop(id, false);
            return head;
        });
        assertThat(status(id)).containsEntry("state", "blocked").doesNotContainKey("workspaceId");
        assertThat(jdbc.queryForList("SELECT * FROM ma_storage")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace_access")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt", String.class)).isEqualTo("PENDING");
        assertThat(destination().resolve("other.txt")).hasContent("original");
    }

    @ParameterizedTest
    @ValueSource(strings = {"replaced", "head", "origin", "push", "marker", "tracked", "untracked", "reboot", "unknown", "revoked"})
    void refusesUnverifiedCheckout(String reason) {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            try {
                if ("replaced".equals(reason)) {
                    Files.move(root, root.resolveSibling("old"));
                    Files.createDirectory(root);
                }
                String head = checkout(root, "origin".equals(reason) ? url + "x" : url);
                if ("push".equals(reason)) {
                    git(root, "remote", "set-url", "--push", "origin", url + "x");
                }
                if ("marker".equals(reason) || "tracked".equals(reason) || "untracked".equals(reason)) {
                    String marker = ".qwen-managed-storage.json";
                    Files.writeString(root.resolve(marker), "test");
                    if (!"untracked".equals(reason)) {
                        git(root, "add", marker);
                        git(root, "commit", "-m", "marker");
                        head = git(root, "rev-parse", "HEAD");
                    }
                    if ("marker".equals(reason)) {
                        git(root, "rm", marker);
                    }
                }
                if (!"unknown".equals(reason)) {
                    stop(id, "reboot".equals(reason));
                }
                allowed = !"revoked".equals(reason);
                return "head".equals(reason) ? "0".repeat(40) : head;
            } catch (IOException error) {
                throw new AssertionError(error);
            }
        });
        allowed = true;
        assertThat(status(id)).containsEntry("state", "blocked").doesNotContainKey("workspaceId");
        assertThat(jdbc.queryForList("SELECT * FROM ma_storage")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(destination().resolve(".git")).isDirectory();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void cancelDuringHeadMismatchSettlementRequiresStop(boolean trusted) throws Exception {
        String id = start();
        var settling = new CompletableFuture<Void>();
        var resume = new CompletableFuture<Void>();
        var inspection = new CompletableFuture<Void>();
        var paused = new WorkspaceGitCloneLedger(journal, "host", "boot", entry -> {
            if (inspection.complete(null)) {
                return proof;
            }
            if (entry.state().equals("running")) {
                settling.complete(null);
                resume.orTimeout(10, TimeUnit.SECONDS).join();
            }
            return trusted ? proof : Map.of();
        });
        try (var pool = Executors.newSingleThreadExecutor()) {
            var run = pool.submit(() -> service.execute("t", "a", id, paused, (root, url, progress, cancelled) -> {
                bind(id);
                checkout(root, url);
                stop(id, false);
                return "0".repeat(40);
            }));
            settling.get(10, TimeUnit.SECONDS);
            service.handle("t", "a", Map.of("operation", "cloneCancel", "jobId", id, "requestId", "cancel"), ledger);
            assertThat(status(id)).containsEntry("state", "cancelling");
            resume.complete(null);
            run.get(10, TimeUnit.SECONDS);
        }
        assertThat(status(id)).containsEntry("state", trusted ? "cancelled" : "blocked").doesNotContainKey("workspaceId");
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_storage")).isEmpty();
        assertThat(destination().resolve(".git")).isDirectory();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void runningCancellationNeedsStopAndFreshAuthorityForRetry(boolean stopped) {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            service.handle("t", "a", Map.of("operation", "cloneCancel", "jobId", id, "requestId", "cancel"), ledger);
            assertThat(cancelled.getAsBoolean()).isTrue();
            assertThat(status(id)).containsEntry("state", "cancelling");
            if (stopped) {
                stop(id, false);
            }
            throw new IllegalStateException();
        });
        assertThat(status(id)).containsEntry("state", stopped ? "cancelled" : "blocked");
        var retry = Map.<String, Object>of("operation", "cloneRetry", "requestId", "retry", "jobId", id);
        allowed = false;
        assertThatThrownBy(() -> service.handle("t", "a", retry, ledger))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("clone_denied"));
        allowed = true;
        if (stopped) {
            var next = service.handle("t", "a", retry, ledger);
            assertThat(next).containsEntry("state", "queued");
            assertThat(next.get("jobId")).isNotNull().isNotEqualTo(id);
            assertThat(service.handle("t", "a", retry, ledger)).isEqualTo(next);
        } else {
            assertThatThrownBy(() -> service.handle("t", "a", retry, ledger)).isInstanceOf(ManagedAgentException.class);
        }
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
    }

    @Test
    void rejectsForeignRequestsAndRevocation() {
        for (String url : List.of("https://github.com/a--b/r", "https://user@github.com/o/r", URL + "?key=x", "file:///tmp")) {
            var request = new HashMap<>(START);
            request.put("url", url);
            assertThatThrownBy(() -> service.handle("t", "a", request, ledger)).isInstanceOf(ManagedAgentException.class);
        }
        var request = new HashMap<>(START);
        request.put("credentialWorkspaceId", "x");
        assertThatThrownBy(() -> service.handle("t", "a", request, ledger)).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForList("SELECT * FROM ma_request_receipt")).isEmpty();
        String id = start();
        assertThatThrownBy(() -> service.handle("t", "b", Map.of("operation", "cloneStatus", "jobId", id), ledger))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.handle("t", "b", Map.of("operation", "cloneCancel", "jobId", id, "requestId", "stop"), ledger))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(status(id)).containsEntry("state", "queued");
        allowed = false;
        assertThatThrownBy(this::start).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.execute("t", "a", id, ledger, (r, u, p, c) -> fail()))
                .isInstanceOf(ManagedAgentException.class);
    }

    private void bind(String id) {
        journal.move(journal.get("t", "a", id), "running", Map.of("isolationId", "domain"), () -> {});
    }

    private void stop(String id, boolean reboot) {
        var facts = (Map<?, ?>) journal.get("t", "a", id).data().get("evidence");
        proof = Map.of("operationId", id, "generation", 1, "executionId", facts.get("executionId"),
                "hostId", "host", "bootId", "boot", "kind", reboot ? "reboot" : "exited",
                reboot ? "observedBootId" : "isolationId", reboot ? "new" : "domain");
    }

    private Path destination() {
        return store.cloneParent("t", false).resolve(jdbc.queryForObject("SELECT receipt_key FROM ma_request_receipt", String.class));
    }

    private static String checkoutFiles(Path root, String url) {
        checkout(root, url);
        try {
            Files.writeString(root.resolve("file.txt"), "original");
            Files.writeString(root.resolve("other.txt"), "original");
        } catch (IOException error) {
            throw new AssertionError(error);
        }
        git(root, "add", "file.txt", "other.txt");
        git(root, "commit", "-m", "files");
        return git(root, "rev-parse", "HEAD");
    }

    static String checkout(Path root, String url) {
        git(root, "init", "--template=");
        git(root, "remote", "add", "origin", url);
        git(root, "commit", "--allow-empty", "-m", "test");
        return git(root, "rev-parse", "HEAD");
    }

    private static String git(Path root, String... args) {
        var builder = new ProcessBuilder("/usr/bin/git", "-c", "user.name=test", "-c", "user.email=test@example.invalid");
        builder.command().addAll(List.of(args));
        builder.environment().clear();
        builder.environment().putAll(Map.of("HOME", "/dev/null", "GIT_CONFIG_NOSYSTEM", "1", "GIT_ALLOW_PROTOCOL", ""));
        try {
            var process = builder.directory(root.toFile()).start();
            String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
            assertThat(process.waitFor()).isZero();
            return output.strip();
        } catch (IOException | InterruptedException error) {
            throw new AssertionError(error);
        }
    }

    @Test
    void admitsHttpBoundaryCloneNameAcrossLayers() {
        String name = "a".repeat(127) + "😀";
        assertThat(name.codePointCount(0, name.length())).isEqualTo(128);
        var request = new HashMap<String, Object>(START);
        request.put("name", name);
        request.put("requestId", "emoji-clone");
        var job = service.handle("t", "a", request, ledger);
        assertThat(job).containsEntry("state", "queued");
        String id = (String) job.get("jobId");
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            String head = checkout(root, url);
            stop(id, false);
            return head;
        });
        assertThat(status(id)).containsEntry("state", "succeeded");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace", String.class)).isEqualTo(name);

        var tooLong = new HashMap<String, Object>(request);
        tooLong.put("name", "a".repeat(128) + "😀");
        tooLong.put("requestId", "emoji-clone-over");
        assertThatThrownBy(() -> service.handle("t", "a", tooLong, ledger))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
    }

    private String start() {
        return (String) service.handle("t", "a", START, ledger).get("jobId");
    }

    private Map<String, Object> status(String id) {
        return service.handle("t", "a", Map.of("operation", "cloneStatus", "jobId", id), ledger);
    }
}
