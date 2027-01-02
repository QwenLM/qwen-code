package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Completion;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Execution;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Host;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Plan;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionSystemException;
import org.springframework.transaction.support.DefaultTransactionStatus;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.persistence.SessionWorktreeStoreTest.git;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceGitMutationsTest extends WorkspaceFileStoreFixture implements WorkspaceGitMutations.Runner {
    private static final String HEAD = "a".repeat(40);
    private static final String NEXT = "b".repeat(40);
    private static final String VERSION = "c".repeat(64);
    private static final String OTHER = "d".repeat(64);
    // Golden digests of what the worker hashes: `git symbolic-ref --quiet HEAD` (refs/heads/<name>)
    // and the literal "HEAD" when detached. Pinned independently of the host expression so a change
    // to the host's branch encoding turns these tests red; the worker's own encoding is pinned on
    // the TypeScript side.
    private static final String TOPIC_REF = "7cbb6a07f819d611feb8dc04249b6d7f4a3b85bcd6ae598590d08f5f0f04d6d1";
    private static final String MAIN_REF = "f921bd05e68b03740c450e565e0e6173e546193170b2dd404ddb6f153e9b5bf3";
    private static final String OTHER_REF = "9ac131b6ce602f7b3a204467d09caae8cde8c2f98c3f3f88d86aad689f8fbaa3";
    private static final String DETACHED_REF = "b5180223165af3583fd0724209986caf2a62692654b74c525027dda592404330";
    private static final Map<String, String> FILE = Map.of("path", "a b", "version", VERSION);
    private WorkspaceGitMutations service;
    private WorkspaceGitJournal journal;
    private Path repo;
    private int runs;
    private int checks;
    private int observations;
    private String fault = "";
    private String previewPath = "a b";
    private String operationId;
    private Execution active;
    private int begins;
    private int ends;
    private int cancels;

    @Override
    StorageIdentityReader identities() {
        return new NativeStorageIdentityReader();
    }

    @BeforeEach
    void setupGit() throws Exception {
        var manager = new DataSourceTransactionManager(jdbc.getDataSource()) {
            @Override
            protected void doCommit(DefaultTransactionStatus status) {
                if (active != null && (fault.equals("rollback") || fault.equals("lostClaim"))) {
                    assertThat(holder()).isEqualTo(active.operationId());
                    assertThat(journal.get("tenant", "actor", active.operationId()).state()).isEqualTo("running");
                    if (fault.equals("lostClaim")) {
                        super.doCommit(status);
                    }
                    throw new TransactionSystemException("claim commit interrupted");
                }
                super.doCommit(status);
            }
        };
        manager.setRollbackOnCommitFailure(true);
        var access = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> {
            if (fault.equals("beforeAdmission") || fault.equals("beforeDispatch") && operationId != null
                    || fault.equals("afterDispatch") && runs > 0) {
                throw new RuntimeBrokerException(409, "workspace_unavailable", "Transient refusal", true);
            }
            return true;
        });
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        journal = new WorkspaceGitJournal(jdbc, manager, (entry, proof) -> !Set.of("unverified", "unprovenStart").contains(fault));
        service = new WorkspaceGitMutations(access, fence, journal, this);
        repo = guard.verifiedRoot(files.scope("tenant", "actor", workspace, "src").binding()).resolve("src");
        git(repo, "init", "-b", "main");
        git(repo, "commit", "--allow-empty", "-m", "base");
    }

    private Map<String, Object> handle(Map<String, Object> request) {
        return service.handle("tenant", "actor", request);
    }

    private Map<String, Object> request(String operation) {
        String family = Set.of("stage", "unstage", "commit").contains(operation) ? "preview" : "refs";
        var request = new HashMap<String, Object>(Map.of("workspaceId", workspace, "cwdRelative", "src", "operation", family));
        var preview = (Map<?, ?>) handle(request).get("data");
        request.put("target", preview.get("target"));
        request.put("expectedHead", preview.get("head"));
        request.put("operation", operation);
        request.put("requestId", "request-" + operation);
        if (family.equals("preview")) {
            request.put("previewId", preview.get("previewId"));
            if (operation.equals("commit")) {
                request.put("message", "private message");
                request.put("identity", Map.of("name", "Example", "email", "me@example.org"));
            } else {
                request.put("files", List.of(FILE));
            }
        } else {
            request.put("refsVersion", preview.get("refsVersion"));
            request.put("name", "topic");
            if (Set.of("addRemote", "setRemote").contains(operation)) {
                request.put("url", "https://github.com/example/repo");
            }
        }
        return request;
    }

    private String holder() {
        return jdbc.queryForObject("SELECT maintenance_id FROM ma_storage_owner", String.class);
    }

    private String holderId() {
        return jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class);
    }

    @Override
    public Host host() {
        return new Host("local", "boot");
    }

    @Override
    public Execution begin(String id, long generation, Host host, WorkspaceGitAccess.Target target) {
        assertThat(active).isNull();
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        assertThat(holder()).isNull();
        assertThat(journal.get("tenant", "actor", id).state()).isEqualTo("pending");
        assertThat(target.root()).isEqualTo(repo);
        String executionId = Integer.toHexString(++begins).repeat(32);
        active = new Execution(fault.equals("wrongOperation") ? "f".repeat(32) : id,
                fault.equals("wrongGeneration") ? generation + 1 : generation,
                fault.equals("badExecution") ? "invalid" : executionId,
                fault.equals("wrongBoot") ? new Host(host.hostId(), "other") : host,
                fault.equals("prebound") ? "domain" : null);
        return active;
    }

    @Override
    public void cancel(Execution claim) {
        assertThat(claim.isolationId()).isNull();
        if (fault.equals("cancelFails")) {
            throw new IllegalStateException("cancel interrupted");
        }
        cancels++;
    }

    @Override
    public void end(Execution claim) {
        assertThat(claim).isSameAs(active);
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        active = null;
        ends++;
    }

    @Override
    public Map<String, Object> inspect(WorkspaceGitAccess.Target target, Map<String, Object> input) {
        assertThat(target.root()).isEqualTo(repo);
        assertThat(input).containsOnlyKeys("operation");
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        if (holder() != null) {
            checks++;
        }
        if (fault.equals("unsupported")) {
            throw WorkspaceGitProtocol.unsupported();
        }
        if (fault.equals("inspectFailure")) {
            throw new IllegalStateException("secret inspect failure");
        }
        if ("refs".equals(input.get("operation"))) {
            return Map.of("operation", "refs", "data", Map.of("v", 1, "head", HEAD, "refsVersion", VERSION,
                    "branches", List.of(Map.of("name", "main", "oid", HEAD, "current", true, "occupied", false)),
                    "remotes", List.of(Map.of("name", "origin", "url", fault.equals("url")
                            ? "https://secret@github.com/example/repo" : "https://github.com/example/repo"))));
        }
        return Map.of("operation", "preview", "data", Map.of("v", 1, "head", HEAD, "previewId", VERSION,
                "stagedPatch", "sensitive patch", "files", List.of(Map.of("path", previewPath, "version", VERSION,
                        "staged", true, "unstaged", true))));
    }

    private static String branchRef(String name) {
        return switch (name) {
            case "topic" -> TOPIC_REF;
            case "main" -> MAIN_REF;
            case "other" -> OTHER_REF;
            default -> throw new IllegalArgumentException(name);
        };
    }

    private Map<String, Object> snapshot(Object operation, String value) {
        boolean commit = "commit".equals(operation);
        boolean branch = "switchBranch".equals(operation);
        boolean refs = commit || "createBranch".equals(operation);
        return Map.of("head", (branch || commit) && OTHER.equals(value) ? NEXT : HEAD,
                "symbolicRef", branch ? branchRef(OTHER.equals(value) ? "topic" : "main") : VERSION, "refs", refs ? value : VERSION,
                "index", Set.of("stage", "unstage").contains(operation) ? value : VERSION,
                "config", operation.toString().endsWith("Remote") ? value : VERSION, "files", VERSION);
    }

    @Override
    public Plan prepare(Execution claim, Path root, Map<String, Object> input) {
        assertThat(claim).isSameAs(active);
        operationId = claim.operationId();
        assertThat(holder()).isEqualTo(operationId);
        assertThat(checks).isOne();
        assertThat(claim.isolationId()).isNull();
        assertThat(root).isEqualTo(repo);
        if (fault.equals("prepareRejectsSymlink")) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        if (fault.equals("revoke")) {
            revoke();
        }
        if (fault.equals("lostCapability") || fault.equals("unprovenStart")) {
            throw new IllegalStateException();
        }
        if (fault.equals("emptyPlan")) {
            return new Plan(Map.of(), Map.of(), "domain");
        }
        var intended = new HashMap<>(snapshot(input.get("operation"), OTHER));
        if (fault.startsWith("planExtra:")) {
            intended.put(fault.substring("planExtra:".length()), "e".repeat(64));
        }
        return new Plan(snapshot(input.get("operation"), VERSION), Map.copyOf(intended), "domain");
    }

    @Override
    public Completion run(Execution execution, Path root, Map<String, Object> input) {
        runs++;
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        assertThat(root).isEqualTo(repo);
        assertThat(holder()).isEqualTo(operationId);
        var current = journal.get("tenant", "actor", operationId);
        assertThat(current.generation()).isOne();
        assertThat(current.state()).isEqualTo("running");
        var facts = (Map<?, ?>) current.data().get("evidence");
        assertThat(facts.get("executionId")).isEqualTo(active.executionId());
        assertThat(execution).isEqualTo(new Execution(operationId, 1, active.executionId(), host(), "domain"));
        assertThat(facts.get("isolationId")).isEqualTo("domain");
        assertThat(facts.get("before")).isEqualTo(snapshot(input.get("operation"), VERSION));
        assertThat(facts.get("intended")).isEqualTo(snapshot(input.get("operation"), OTHER));
        assertThat(input).doesNotContainKeys("workspaceId", "cwdRelative", "sessionId", "requestId", "target");
        if (fault.equals("runLeavesSymlink")) {
            try {
                Files.createSymbolicLink(repo.resolve("escape"), Path.of(".."));
            } catch (IOException error) {
                throw new IllegalStateException(error);
            }
        }
        if (fault.equals("timeout")) {
            throw new IllegalStateException("secret");
        }
        if (fault.equals("drift")) {
            revoke();
        }
        if (fault.equals("refusal")) {
            return new Completion(true, Map.of());
        }
        Object op = input.get("operation");
        return new Completion(false, Map.of("operation", fault.equals("wrongReply") ? "refs" : op,
                "data", Map.of("v", 1, "head", snapshot(op, OTHER).get("head"))));
    }

    @Override
    public Map<String, Object> proof(Execution execution) {
        assertThat(execution.executionId()).isEqualTo(active.executionId());
        var proof = new HashMap<String, Object>();
        proof.put("operationId", execution.operationId());
        proof.put("generation", execution.generation());
        proof.put("executionId", fault.equals("wrongId") ? "other" : execution.executionId());
        proof.put("hostId", execution.host().hostId());
        proof.put("bootId", execution.host().bootId());
        proof.put("kind", execution.isolationId() == null ? "notDispatched" : "exited");
        if (execution.isolationId() != null) {
            proof.put("isolationId", execution.isolationId());
        }
        return proof;
    }

    @Override
    public Map<String, Object> actual(Execution execution, Path root, Map<String, Object> input) {
        observations++;
        assertThat(holder()).isEqualTo(operationId);
        if (fault.equals("lateDrift")) {
            revoke();
        }
        if (fault.equals("partial")) {
            return Map.of("head", HEAD);
        }
        return snapshot(input.get("operation"), switch (fault) {
            case "refusal" -> VERSION;
            case "ambiguous" -> "e".repeat(64);
            default -> OTHER;
        });
    }

    @ParameterizedTest
    @ValueSource(strings = {"success", "lostCapability", "lostReply", "workerConflict", "unsealed", "wrongActualVersion"})
    void localDispatchBoundary(String mode) throws Exception {
        var request = request("stage");
        var supervisor = mock(LocalGitSupervisor.class);
        var domain = mock(LocalGitSupervisor.Domain.class);
        var witness = new WorkspaceGitWitness(supervisor);
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        journal = new WorkspaceGitJournal(jdbc, manager, witness::verify);
        service = new WorkspaceGitMutations(new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> true),
                new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles()), journal, new WorkspaceGitLocalRunner(witness, identities()));
        when(supervisor.hostId()).thenReturn("local");
        when(supervisor.bootId()).thenReturn("boot");
        when(supervisor.reserve(repo)).thenReturn(domain);
        when(domain.id()).thenReturn("domain");
        when(domain.sealed()).thenReturn(!mode.equals("unsealed"));
        var json = new ObjectMapper();
        byte[] help = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1)));
        boolean lost = mode.equals("lostCapability");
        when(supervisor.capabilities()).thenReturn(help, lost ? new byte[0] : help);
        var intended = snapshot("stage", OTHER);
        when(supervisor.read(eq(repo), any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(1);
            var phase = json.readTree(bytes).at("/gitPlan/phase").asText();
            return switch (phase) {
                case "prepare" -> reply("gitPlan", phase, Map.of("v", 1, "before", snapshot("stage", VERSION), "intended", intended));
                case "actual" -> reply("gitPlan", phase, Map.of("v", mode.equals("wrongActualVersion") ? 2 : 1, "actual", intended));
                default -> reply("gitIndex", "preview", inspectPreview());
            };
        });
        when(domain.dispatch(any())).thenAnswer(call -> {
            var evidence = (Map<?, ?>) journal.get("tenant", "actor", holder()).data().get("evidence");
            assertThat(evidence.get("isolationId")).isEqualTo("domain");
            if (mode.equals("lostReply")) {
                throw new IllegalStateException();
            }
            if (mode.equals("workerConflict")) {
                var conflict = Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_conflict"));
                return json.writeValueAsBytes(Map.of("protocolVersion", 1, "ok", true,
                        "result", Map.of("qwenVersion", "test", "gitIndex", conflict)));
            }
            return reply("gitIndex", "stage", Map.of("v", 1, "head", HEAD));
        });
        if (mode.equals("success")) {
            assertThat(handle(request)).containsEntry("operation", "stage");
        } else {
            refused(request, 409);
        }
        verify(supervisor, times(2)).capabilities();
        verify(supervisor, times(lost ? 0 : 1)).reserve(any());
        boolean observed = mode.equals("success") || mode.equals("wrongActualVersion");
        verify(supervisor, times(observed ? 3 : 2)).read(eq(repo), any());
        verify(domain, times(lost ? 0 : 1)).dispatch(any());
        verify(domain, times(lost ? 0 : 1)).close();
        witness.begin("next", 1, "local", "boot").end();
        var entry = journal.get("tenant", "actor", jdbc.queryForObject("SELECT operation_id FROM ma_workspace_git_journal", String.class));
        var facts = (Map<?, ?>) entry.data().get("evidence");
        if (!lost && !mode.equals("success")) {
            assertThat(entry.state()).isEqualTo("blocked");
            assertThat(holder()).isEqualTo(entry.operationId());
        } else {
            assertThat(entry.state()).as("held=%s, isolation=%s", entry.operationId().equals(holder()), facts.containsKey("isolationId"))
                    .isEqualTo(lost ? "failed" : "succeeded");
            assertThat(holder()).isNull();
            assertThat(facts.containsKey("isolationId")).isEqualTo(!lost);
            assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo(lost ? "notDispatched" : "exited");
        }
    }

    private byte[] reply(String key, String operation, Object data) throws Exception {
        return new ObjectMapper().writeValueAsBytes(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("qwenVersion", "test",
                key, Map.of("protocolVersion", 1, "operation", operation, "data", data))));
    }

    private Object inspectPreview() {
        return Map.of("v", 1, "head", HEAD, "previewId", VERSION, "stagedPatch", "", "files",
                List.of(Map.of("path", "a b", "version", VERSION, "staged", true, "unstaged", true)));
    }

    private void revoke() {
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
    }

    private void refused(Map<String, Object> request, int status) {
        assertThatThrownBy(() -> handle(request)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(status);
            assertThat(error.getMessage()).doesNotContain("secret");
        });
    }

    @Test
    void blocksAndRetainsFenceWhenWitnessCancelFailsBeforeDispatch() {
        var write = request("stage");
        write.put("files", List.of(Map.of("path", "a b", "version", OTHER)));
        fault = "cancelFails";
        refused(write, 409);
        assertThat(runs).isZero();
        assertThat(observations).isZero();
        assertThat(holder()).isEqualTo(jdbc.queryForObject("SELECT operation_id FROM ma_workspace_git_journal", String.class));
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace_git_journal", String.class)).isEqualTo("blocked");
    }

    @Test
    void realWitnessRequiresExplicitCancelBeforeNotDispatchedRelease() {
        var supervisor = org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor.class);
        var domain = org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor.Domain.class);
        org.mockito.Mockito.when(supervisor.hostId()).thenReturn(host().hostId());
        org.mockito.Mockito.when(supervisor.bootId()).thenReturn(host().bootId());
        org.mockito.Mockito.when(domain.id()).thenReturn("domain-1");
        org.mockito.Mockito.when(domain.sealed()).thenReturn(true);
        var witness = new WorkspaceGitWitness(supervisor);
        var attempts = new HashMap<String, WorkspaceGitWitness.Attempt>();
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        var fence = new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles());
        var access = new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (b, p) -> true);
        var realJournal = new WorkspaceGitJournal(jdbc, manager, (e, p) -> witness.verify(e, p));
        var adapter = new WorkspaceGitMutations.Runner() {
            @Override
            public Host host() { return new Host(supervisor.hostId(), supervisor.bootId()); }
            @Override
            public Map<String, Object> inspect(WorkspaceGitAccess.Target target, Map<String, Object> input) {
                return WorkspaceGitMutationsTest.this.inspect(target, input);
            }
            @Override
            public Execution begin(String op, long generation, Host h, WorkspaceGitAccess.Target target) {
                var a = witness.begin(op, generation, h.hostId(), h.bootId());
                attempts.put(a.executionId(), a);
                return new Execution(op, generation, a.executionId(), h, null);
            }
            @Override
            public void cancel(Execution claim) {
                attempts.get(claim.executionId()).cancel();
            }
            @Override
            public void end(Execution claim) { attempts.remove(claim.executionId()).end(); }
            @Override
            public Plan prepare(Execution claim, Path root, Map<String, Object> input) {
                throw new AssertionError("must not prepare after version rejection");
            }
            @Override
            public Completion run(Execution execution, Path root, Map<String, Object> input) {
                throw new AssertionError("must not dispatch after version rejection");
            }
            @Override
            public Map<String, Object> proof(Execution execution) {
                return Map.of("operationId", execution.operationId(), "generation", Math.toIntExact(execution.generation()),
                        "executionId", execution.executionId(), "hostId", execution.host().hostId(),
                        "bootId", execution.host().bootId(), "kind", "notDispatched");
            }
            @Override
            public Map<String, Object> actual(Execution execution, Path root, Map<String, Object> input) {
                throw new AssertionError("must not observe");
            }
        };
        var m = new WorkspaceGitMutations(access, fence, realJournal, adapter);
        var stale = request("stage");
        stale.put("files", List.of(Map.of("path", "a b", "version", OTHER)));
        assertThatThrownBy(() -> m.handle("tenant", "actor", stale)).isInstanceOf(ManagedAgentException.class);
        assertThat(runs).isZero();
        assertThat(attempts).isEmpty();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace_git_journal", String.class)).isEqualTo("failed");
        assertThat(holder()).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"preview", "refs"})
    void distinguishesUnsupportedInspectionFromMalformedOrFailedReplies(String operation) {
        var query = Map.<String, Object>of("operation", operation, "workspaceId", workspace, "cwdRelative", "src");
        fault = "unsupported";
        assertThatThrownBy(() -> handle(query)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
        });
        fault = "inspectFailure";
        refused(query, 503);
        if (operation.equals("preview")) {
            fault = "";
            previewPath = "../invalid";
            refused(query, 503);
        } else {
            fault = "url";
            refused(query, 503);
        }
        assertThat(runs).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
    }

    @ParameterizedTest
    @CsvSource({"preview,256", "refs,1000"})
    void enforcesInspectionRowLimits(String operation, int limit) {
        boolean preview = operation.equals("preview");
        var rows = new ArrayList<Map<String, Object>>();
        for (int i = 0; i <= limit; i++) {
            rows.add(preview
                    ? Map.of("path", "file-" + i, "version", VERSION, "staged", true, "unstaged", false)
                    : Map.of("name", "branch-" + i, "oid", HEAD, "current", i == 0, "occupied", false));
        }
        var extra = rows.removeLast();
        Map<String, Object> data = preview
                ? Map.of("v", 1, "head", HEAD, "previewId", VERSION, "stagedPatch", "", "files", rows)
                : Map.of("v", 1, "head", HEAD, "refsVersion", VERSION, "branches", rows, "remotes", List.of());
        Map<String, Object> reply = Map.of("operation", operation, "data", data);
        assertThat(WorkspaceGitMutationsWire.response(operation, reply)).isEqualTo(data);
        rows.add(extra);
        assertThatThrownBy(() -> WorkspaceGitMutationsWire.response(operation, reply)).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void requiresChangedSymbolicRefEvenWhenSwitchChangesHead() {
        var wire = new WorkspaceGitMutationsWire(request("switchBranch"));
        var before = snapshot("switchBranch", VERSION);
        var intended = new HashMap<>(snapshot("switchBranch", OTHER));
        wire.checkPlan(new Plan(before, intended, "domain"));
        intended.put("symbolicRef", before.get("symbolicRef"));
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, intended, "domain"))).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void switchBranchPlanChecksAllSixSnapshotFields() {
        var wire = new WorkspaceGitMutationsWire(request("switchBranch"));
        var before = snapshot("switchBranch", VERSION);
        var sameCommit = new HashMap<>(before);
        sameCommit.put("symbolicRef", branchRef("topic"));
        wire.checkPlan(new Plan(before, sameCommit, "domain"));
        var otherBranch = new HashMap<>(sameCommit);
        otherBranch.put("symbolicRef", branchRef("other"));
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, otherBranch, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        var detached = new HashMap<>(sameCommit);
        detached.put("symbolicRef", DETACHED_REF);
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, detached, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        var differentCommitSameTree = new HashMap<>(sameCommit);
        differentCommitSameTree.put("head", NEXT);
        wire.checkPlan(new Plan(before, differentCommitSameTree, "domain"));
        var differentCommitAndTree = new HashMap<>(differentCommitSameTree);
        differentCommitAndTree.put("index", OTHER);
        wire.checkPlan(new Plan(before, differentCommitAndTree, "domain"));
        var sameCommitDifferentIndex = new HashMap<>(sameCommit);
        sameCommitDifferentIndex.put("index", OTHER);
        wire.checkPlan(new Plan(before, sameCommitDifferentIndex, "domain"));
        var unchangedSymbolicRef = new HashMap<>(before);
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, unchangedSymbolicRef, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        for (String field : List.of("refs", "config", "files")) {
            var tampered = new HashMap<>(sameCommit);
            tampered.put(field, "e".repeat(64));
            assertThatThrownBy(() -> wire.checkPlan(new Plan(before, tampered, "domain")))
                    .isInstanceOf(ManagedAgentException.class);
        }
        var badHead = new HashMap<>(sameCommit);
        badHead.put("head", "not-a-head");
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, badHead, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        var badIndex = new HashMap<>(sameCommit);
        badIndex.put("index", "short");
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, badIndex, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        var missingField = new HashMap<>(sameCommit);
        missingField.remove("config");
        assertThatThrownBy(() -> wire.checkPlan(new Plan(before, missingField, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> wire.checkPlan(new Plan(null, sameCommit, "domain")))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> wire.checkPlan(new Plan(Map.of(), sameCommit, "domain")))
                .isInstanceOf(ManagedAgentException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"sameCommit", "differentCommitAndTree", "missingSwitchCapability", "lostSwitchCapability",
            "planMutatesRefs", "planMutatesConfig", "planMutatesFiles", "planUnchangedSymbolicRef", "planWrongBranch",
            "planDetached"})
    void localSwitchBranchDispatchBoundary(String mode) throws Exception {
        var request = request("switchBranch");
        var supervisor = mock(LocalGitSupervisor.class);
        var domain = mock(LocalGitSupervisor.Domain.class);
        var witness = new WorkspaceGitWitness(supervisor);
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        journal = new WorkspaceGitJournal(jdbc, manager, witness::verify);
        service = new WorkspaceGitMutations(new WorkspaceGitAccess(files, registry, guard, jdbc, manager, (binding, physical) -> true),
                new WorkspaceGitFence(jdbc, manager, guard, new LocalWorktreeFiles()), journal,
                new WorkspaceGitLocalRunner(witness, identities()));
        when(supervisor.hostId()).thenReturn("local");
        when(supervisor.bootId()).thenReturn("boot");
        when(supervisor.reserveSwitchBranch(repo)).thenReturn(domain);
        when(domain.id()).thenReturn("domain");
        when(domain.sealed()).thenReturn(true);
        var json = new ObjectMapper();
        byte[] refsOnly = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1)));
        byte[] withSwitch = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1,
                "workspaceGitSwitchPlan", 1)));
        if (mode.equals("missingSwitchCapability")) {
            when(supervisor.capabilities()).thenReturn(refsOnly);
        } else if (mode.equals("lostSwitchCapability")) {
            when(supervisor.capabilities()).thenReturn(withSwitch, withSwitch, refsOnly);
        } else {
            when(supervisor.capabilities()).thenReturn(withSwitch);
        }
        var before = snapshot("switchBranch", VERSION);
        var intended = new HashMap<>(before);
        if (mode.equals("planWrongBranch")) {
            intended.put("symbolicRef", branchRef("other"));
        } else if (mode.equals("planDetached")) {
            intended.put("symbolicRef", DETACHED_REF);
        } else if (!mode.equals("planUnchangedSymbolicRef")) {
            intended.put("symbolicRef", branchRef("topic"));
        }
        if (mode.equals("differentCommitAndTree")) {
            intended.put("head", NEXT);
            intended.put("index", OTHER);
        } else if (mode.equals("planMutatesRefs")) {
            intended.put("refs", "e".repeat(64));
        } else if (mode.equals("planMutatesConfig")) {
            intended.put("config", "e".repeat(64));
        } else if (mode.equals("planMutatesFiles")) {
            intended.put("files", "e".repeat(64));
        }
        String expectedHead = (String) intended.get("head");
        when(supervisor.read(eq(repo), any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(1);
            var tree = json.readTree(bytes);
            if (tree.has("gitPlan")) {
                var phase = tree.at("/gitPlan/phase").asText();
                return switch (phase) {
                    case "prepare" -> reply("gitPlan", phase, Map.of("v", 1, "before", before, "intended", Map.copyOf(intended)));
                    case "actual" -> reply("gitPlan", phase, Map.of("v", 1, "actual", Map.copyOf(intended)));
                    default -> throw new AssertionError("unexpected phase " + phase);
                };
            }
            return reply("gitRefs", "refs", Map.of("v", 1, "head", HEAD, "refsVersion", VERSION,
                    "branches", List.of(Map.of("name", "main", "oid", HEAD, "current", true, "occupied", false)),
                    "remotes", List.of()));
        });
        when(domain.dispatch(any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(0);
            var tree = json.readTree(bytes);
            assertThat(tree.has("gitRefs")).isTrue();
            assertThat(tree.has("gitIndex")).isFalse();
            assertThat(tree.at("/gitRefs/operation").asText()).isEqualTo("switchBranch");
            return reply("gitRefs", "switchBranch", Map.of("v", 1, "head", expectedHead));
        });
        boolean succeeds = mode.equals("sameCommit") || mode.equals("differentCommitAndTree");
        if (succeeds) {
            assertThat(handle(request)).isEqualTo(Map.of("operation", "switchBranch",
                    "data", Map.of("v", 1, "head", expectedHead)));
        } else {
            refused(request, 409);
        }
        boolean missing = mode.equals("missingSwitchCapability");
        boolean lost = mode.equals("lostSwitchCapability");
        verify(supervisor, times(missing ? 2 : 3)).capabilities();
        verify(supervisor, times(succeeds ? 3 : missing ? 1 : 2)).read(eq(repo), any());
        verify(supervisor, times(missing || lost ? 0 : 1)).reserveSwitchBranch(any());
        verify(supervisor, never()).reserve(any());
        verify(domain, times(succeeds ? 1 : 0)).dispatch(any());
        verify(domain, times(missing || lost ? 0 : 1)).close();
        witness.begin("next", 1, "local", "boot").end();
        var entry = journal.get("tenant", "actor",
                jdbc.queryForObject("SELECT operation_id FROM ma_workspace_git_journal", String.class));
        var facts = (Map<?, ?>) entry.data().get("evidence");
        assertThat(entry.state()).isEqualTo(succeeds ? "succeeded" : "failed");
        assertThat(holder()).isNull();
        assertThat(facts.containsKey("isolationId")).isEqualTo(succeeds);
        assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo(succeeds ? "exited" : "notDispatched");
        boolean planRejected = !succeeds && mode.startsWith("plan");
        assertThat(facts.containsKey("rejectedBefore")).isEqualTo(planRejected);
        assertThat(facts.containsKey("rejectedIntended")).isEqualTo(planRejected);
        if (planRejected) {
            assertThat(facts.get("rejectedBefore")).isEqualTo(before);
            assertThat(facts.get("rejectedIntended")).isEqualTo(Map.copyOf(intended));
        }
    }

    @Test
    void rejectedPlanWithUnstorableSnapshotsStillReleasesTheFence() {
        fault = "emptyPlan";
        var request = request("switchBranch");
        refused(request, 409);
        assertThat(holder()).isNull();
        assertThat(runs).isZero();
        assertThat(cancels).isOne();
        var entry = journal.get("tenant", "actor", operationId);
        assertThat(entry.state()).isEqualTo("failed");
        var facts = (Map<?, ?>) entry.data().get("evidence");
        assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo("notDispatched");
        assertThat(facts.containsKey("rejectedBefore")).isFalse();
        assertThat(facts.containsKey("rejectedIntended")).isFalse();
    }

    @ParameterizedTest
    @CsvSource({"stage,config", "unstage,config", "commit,index", "createBranch,config",
            "switchBranch,refs", "switchBranch,config", "switchBranch,files",
            "addRemote,refs", "setRemote,refs", "removeRemote,refs"})
    void rejectsOutOfScopePlanChangesBeforeDispatch(String operation, String extraField) {
        var write = request(operation);
        fault = "planExtra:" + extraField;
        refused(write, 409);
        assertThat(runs).isZero();
        assertThat(cancels).isOne();
        assertThat(observations).isZero();
        assertThat(holder()).isNull();
        assertThat(journal.get("tenant", "actor", operationId).state()).isEqualTo("failed");
    }

    @ParameterizedTest
    @ValueSource(strings = {"stage", "unstage", "commit", "createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote"})
    void settlesAndReplaysOnlyAfterAuthorization(String operation) {
        var request = request(operation);
        var response = handle(request);
        assertThat(response).isEqualTo(Map.of("operation", operation, "data", Map.of("v", 1, "head",
                Set.of("commit", "switchBranch").contains(operation) ? NEXT : HEAD)));
        assertThat(holder()).isNull();
        assertThat(journal.get("tenant", "actor", operationId).data().toString())
                .doesNotContain("sensitive patch", "private message", "me@example.org", "github.com");
        assertThat(handle(Map.copyOf(request))).isEqualTo(response);
        var changed = new HashMap<>(request);
        changed.put(operation.equals("commit") ? "message" : "expectedHead", operation.equals("commit") ? "changed" : NEXT);
        refused(changed, 409);
        revoke();
        assertThatThrownBy(() -> handle(request)).isInstanceOf(ManagedAgentException.class);
        assertThat(runs).isOne();
        assertThat(cancels).isZero();
        assertThat(checks).isOne();
        assertThat(observations).isOne();
    }

    @ParameterizedTest
    @ValueSource(strings = {"timeout", "wrongId", "unverified", "ambiguous", "partial", "drift", "lateDrift", "wrongReply"})
    void quarantinesUnknownResults(String mode) {
        var request = request("stage");
        fault = mode;
        refused(request, 409);
        assertThat(holder()).isEqualTo(operationId);
        var entry = journal.get("tenant", "actor", operationId);
        assertThat(entry.state()).isEqualTo("blocked");
        var evidence = (Map<?, ?>) entry.data().get("evidence");
        boolean recorded = Set.of("ambiguous", "lateDrift", "wrongReply").contains(mode);
        assertThat(evidence.containsKey("proof")).isEqualTo(recorded);
        assertThat(evidence.containsKey("actual")).isEqualTo(recorded);
        if (mode.equals("drift") || mode.equals("lateDrift")) {
            assertThatThrownBy(() -> handle(request)).isInstanceOf(ManagedAgentException.class);
        } else {
            assertThatThrownBy(() -> handle(request)).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                assertThat(error.getCode()).isEqualTo("workspace_busy");
                assertThat(error.isRetryable()).isTrue();
            });
        }
        assertThat(holder()).isEqualTo(operationId);
        assertThat(begins).isOne();
        assertThat(ends).isOne();
        assertThat(runs).isOne();
        assertThat(observations).isEqualTo(recorded || mode.equals("partial") ? 1 : 0);
    }

    @ParameterizedTest
    @ValueSource(strings = {"previewId", "refsVersion", "files", "expectedHead", "revoke", "refusal"})
    void settlesProvenFailures(String mode) {
        var request = request(mode.equals("refsVersion") ? "createBranch" : "stage");
        fault = mode;
        switch (mode) {
            case "previewId", "refsVersion" -> request.put(mode, OTHER);
            case "expectedHead" -> request.put(mode, NEXT);
            case "files" -> request.put(mode, List.of(Map.of("path", "a b", "version", OTHER)));
            default -> assertThat(mode).isIn("revoke", "refusal");
        }
        refused(request, 409);
        assertThat(holder()).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace_git_journal", String.class)).isEqualTo("failed");
        assertThatThrownBy(() -> handle(request)).isInstanceOf(ManagedAgentException.class);
        assertThat(checks).isOne();
        assertThat(cancels).isEqualTo(mode.equals("refusal") ? 0 : 1);
        assertThat(runs).isEqualTo(mode.equals("refusal") ? 1 : 0);
    }

    @ParameterizedTest
    @ValueSource(strings = {"lostCapability", "unprovenStart"})
    void requiresIndependentProofEvenWhenPrepareFails(String mode) {
        var request = request("stage");
        fault = mode;
        refused(request, 409);
        var entry = journal.get("tenant", "actor", operationId);
        var facts = (Map<?, ?>) entry.data().get("evidence");
        assertThat(facts.containsKey("isolationId")).isFalse();
        if (mode.equals("lostCapability")) {
            assertThat(entry.state()).isEqualTo("failed");
            assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo("notDispatched");
            assertThat(holder()).isNull();
        } else {
            assertThat(entry.state()).isEqualTo("blocked");
            assertThat(holder()).isEqualTo(operationId);
        }
        assertThat(runs).isZero();
        assertThat(observations).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"wrongOperation", "wrongGeneration", "badExecution", "wrongBoot", "prebound"})
    void endsInvalidWitnessBeforeClaim(String mode) {
        var request = request("stage");
        fault = mode;
        refused(request, 503);
        assertThat(ends).isOne();
        assertThat(holder()).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace_git_journal", String.class)).isEqualTo("pending");
        assertThat(runs).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"rollback", "lostClaim"})
    void endsWitnessEvenWhenClaimCommitThrows(String mode) {
        var request = request("stage");
        fault = mode;
        refused(request, 503);
        assertThat(ends).isOne();
        assertThat(runs).isZero();
        String id = jdbc.queryForObject("SELECT operation_id FROM ma_workspace_git_journal", String.class);
        var entry = journal.get("tenant", "actor", id);
        fault = "";
        if (mode.equals("rollback")) {
            assertThat(holder()).isNull();
            assertThat(entry.state()).isEqualTo("pending");
            assertThat(entry.generation()).isZero();
            assertThat(handle(request)).containsEntry("operation", "stage");
            assertThat(begins).isEqualTo(2);
            assertThat(ends).isEqualTo(2);
            assertThat(runs).isOne();
        } else {
            assertThat(holder()).isEqualTo(id);
            assertThat(entry.state()).isEqualTo("running");
            assertThat(((Map<?, ?>) entry.data().get("evidence")).get("executionId")).isEqualTo("1".repeat(32));
            assertThatThrownBy(() -> handle(request)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
            assertThat(begins).isOne();
            assertThat(runs).isZero();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"beforeAdmission", "beforeDispatch", "afterDispatch"})
    void limitsRetryableAccessRefusalsToPreAdmission(String phase) {
        var request = request("stage");
        fault = phase;
        if (phase.equals("beforeAdmission")) {
            assertThatThrownBy(() -> handle(request)).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                assertThat(error.isRetryable()).isTrue();
            });
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
            assertThat(runs).isZero();
            return;
        }
        refused(request, 409);
        var entry = journal.get("tenant", "actor", operationId);
        if (phase.equals("beforeDispatch")) {
            assertThat(entry.state()).isEqualTo("failed");
            assertThat(holder()).isNull();
            assertThat(runs).isZero();
        } else {
            assertThat(entry.state()).isEqualTo("blocked");
            assertThat(holder()).isEqualTo(operationId);
            assertThat(runs).isOne();
        }
        assertThat(observations).isZero();
    }

    @Test
    void countsCommitCodePointsAndRejectsBlankOrMalformedMessagesBeforeAdmission() {
        var commit = request("commit");
        String message = "m".repeat(8191) + "😀";
        String name = "n".repeat(127) + "😀";
        for (String invalid : List.of(message + "x", "\t\u00a0\u2028\ufeff", "x\0", "x\ud800")) {
            commit.put("message", invalid);
            refused(commit, 400);
        }
        commit.put("message", message);
        commit.put("identity", Map.of("name", name + "x", "email", "me@example.org"));
        refused(commit, 400);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
        commit.put("identity", Map.of("name", name, "email", "me@example.org"));
        assertThat(handle(commit)).containsEntry("operation", "commit");
        assertThat(runs).isOne();
    }

    @ParameterizedTest
    @ValueSource(strings = {"stage", "unstage"})
    void sharesIndexPathLimitsWithPreviewAndJournal(String operation) {
        var request = request(operation);
        String segment = "a".repeat(127);
        String path = (segment + "/").repeat(7) + segment + "😀";
        for (String invalid : List.of(path + "x", "\u017f:dir", "\u212a:dir", "a\u202eb")) {
            request.put("files", List.of(Map.of("path", invalid, "version", VERSION)));
            refused(request, 400);
        }
        previewPath = path;
        request.put("files", List.of(Map.of("path", path, "version", VERSION)));
        assertThat(handle(request)).containsEntry("operation", operation);
        assertThat(runs).isOne();
    }

    @Test
    void allowsDottedRemoteLabelsOnlyOnReadAndRejectsBlankRefs() {
        var branch = new HashMap<String, Object>(Map.of("name", "main", "oid", HEAD, "current", true, "occupied", false));
        String remote = "a." + "b".repeat(252);
        var data = new HashMap<String, Object>(Map.of("v", 1, "head", HEAD, "refsVersion", VERSION,
                "branches", List.of(branch), "remotes", List.of(Map.of("name", remote))));
        Map<String, Object> reply = Map.of("operation", "refs", "data", data);
        assertThat(WorkspaceGitMutationsWire.response("refs", reply)).isEqualTo(data);
        for (String field : List.of("name", "upstream")) {
            branch.put(field, "\u00a0\u2028\ufeff");
            assertThatThrownBy(() -> WorkspaceGitMutationsWire.response("refs", reply)).isInstanceOf(ManagedAgentException.class);
            branch.put(field, "main");
        }
        for (String invalid : List.of(remote + "x", "a..b")) {
            data.put("remotes", List.of(Map.of("name", invalid)));
            assertThatThrownBy(() -> WorkspaceGitMutationsWire.response("refs", reply)).isInstanceOf(ManagedAgentException.class);
        }
        var write = request("removeRemote");
        write.put("name", "a.b");
        refused(write, 400);
    }

    @Test
    void rejectsInvalidRequestsBeforeAdmissionAndUnsafeWorkerReplies() {
        var stage = request("stage");
        stage.put("sessionId", "session");
        refused(stage, 400);
        stage.remove("sessionId");
        stage.put("files", List.of(FILE, FILE));
        refused(stage, 400);
        stage.put("files", List.of(Map.of("path", "../a", "version", VERSION)));
        refused(stage, 400);
        stage.put("files", List.of(Map.of("path", "a\ufffdb", "version", VERSION)));
        refused(stage, 400);
        var invalidBranch = request("switchBranch");
        for (String name : List.of("a..b", "a//b", "a/", "a.", "a/.b", "a.lock/b")) {
            invalidBranch.put("name", name);
            refused(invalidBranch, 400);
        }
        var invalidIdentity = request("commit");
        for (String name : List.of("'Alice", "Alice;", "Alice\\")) {
            invalidIdentity.put("identity", Map.of("name", name, "email", "me@example.org"));
            refused(invalidIdentity, 400);
        }
        var commit = request("commit");
        commit.put("message", "m".repeat(8193));
        refused(commit, 400);
        var remote = request("addRemote");
        remote.put("url", "https://github.com/a--b/repo");
        refused(remote, 400);
        var branch = request("createBranch");
        branch.put("target", OTHER);
        refused(branch, 409);
        fault = "url";
        refused(Map.of("operation", "refs", "workspaceId", workspace, "cwdRelative", "src"), 503);
        for (String badCwd : List.of("../src", "./src", "src//", "a".repeat(1025))) {
            var badRequest = new HashMap<String, Object>(Map.of("operation", "preview", "workspaceId", workspace, "cwdRelative", badCwd));
            assertThatThrownBy(() -> handle(badRequest)).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("invalid_request"));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
        assertThat(runs).isZero();
    }

    @Test
    void rejectsUnsettledSessionBeforeJournalAdmissionAndAllowsIdleActiveSession() {
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        var store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                registry, properties, new SdkHarnessRules());
        String session = tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant").actorId("actor").idempotencyKey("sess-git-idle").requestDigest("digest")
                .agentId("qwen-code").selection(new WorkspaceSelection(workspace, ".")).build()).sessionId());
        var write = request("switchBranch");
        Runnable assertBusyNoPending = () -> {
            assertThatThrownBy(() -> handle(write)).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                assertThat(error.getCode()).isEqualTo("workspace_busy");
                assertThat(error.isRetryable()).isTrue();
            });
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal", Integer.class)).isZero();
            assertThat(begins).isZero();
            assertThat(runs).isZero();
        };

        tx.executeWithoutResult(status -> store.insertTurnCommand("tenant", "SUBMIT_TURN", "prompt-1", "digest",
                session, List.of(), "payload", "actor"));
        assertBusyNoPending.run();
        jdbc.update("UPDATE ma_turn SET status = 'RECOVERY_BLOCKED'");
        assertBusyNoPending.run();
        assertThat(handle(Map.of("operation", "preview", "workspaceId", workspace, "cwdRelative", "src")))
                .containsEntry("operation", "preview");
        assertThat(handle(Map.of("operation", "refs", "workspaceId", workspace, "cwdRelative", "src")))
                .containsEntry("operation", "refs");
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED'");

        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES ('tenant', ?, 'msg-1', 1, 1, 'actor', '[]', 'queued')",
                session);
        assertBusyNoPending.run();
        assertThat(handle(Map.of("operation", "preview", "workspaceId", workspace, "cwdRelative", "src")))
                .containsEntry("operation", "preview");
        assertThat(handle(Map.of("operation", "refs", "workspaceId", workspace, "cwdRelative", "src")))
                .containsEntry("operation", "refs");
        var commit = request("commit");
        assertThatThrownBy(() -> handle(commit)).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getCode()).isEqualTo("workspace_busy");
            assertThat(error.isRetryable()).isTrue();
        });
        jdbc.update("UPDATE ma_user_message SET state = 'consumed' WHERE message_id = 'msg-1'");

        Long dbNow = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        assertThat(dbNow).isNotNull();
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                + " record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', ?, 'action', 'act-1', 1, 1, 'ACTION', 'requested', 'act-1', 1, ?)",
                session, "{\"expiresAt\":" + (dbNow + 60_000L) + "}");
        assertBusyNoPending.run();
        jdbc.update("UPDATE ma_session_record SET options_json = ? WHERE record_id = 'act-1'",
                "{\"expiresAt\":" + (dbNow - 60_000L) + "}");

        jdbc.update("UPDATE ma_session SET status = 'IMPORTING' WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertBusyNoPending.run();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE' WHERE tenant_id = 'tenant' AND session_id = ?", session);

        jdbc.update("INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref,"
                + " scope_id, idempotency_key, idempotency_digest, request_digest, state, session_id, gmt_create,"
                + " gmt_modified) VALUES (?, 'SESSION_COMMAND', 'tenant', 'SESSION', ?, ?, 'cmd-pending', ?, ?,"
                + " 'PENDING', ?, 1, 1)",
                "r".repeat(64), ("tenant:" + session).getBytes(StandardCharsets.UTF_8),
                session.getBytes(StandardCharsets.UTF_8), "d".repeat(64), "sha256:" + "e".repeat(64), session);
        assertBusyNoPending.run();
        jdbc.update("UPDATE ma_request_receipt SET state = 'COMPLETED' WHERE receipt_key = ?", "r".repeat(64));

        // Idle ACTIVE session allows switchBranch cleanly between turns.
        assertThat(handle(write)).isEqualTo(Map.of("operation", "switchBranch", "data", Map.of("v", 1, "head", NEXT)));
        assertThat(runs).isEqualTo(1);

        // An already-admitted request replays its cached result even while a new turn runs.
        tx.executeWithoutResult(status -> store.insertTurnCommand("tenant", "SUBMIT_TURN", "prompt-2", "digest",
                session, List.of(), "payload", "actor"));
        assertThat(handle(write)).isEqualTo(Map.of("operation", "switchBranch", "data", Map.of("v", 1, "head", NEXT)));
        assertThat(runs).isEqualTo(1);
    }

    @Test
    void prepareRejectionFailsClosedWithoutBlockingJournalOrOwner() {
        var write = request("switchBranch");
        fault = "prepareRejectsSymlink";
        assertThatThrownBy(() -> handle(write)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("workspace_git_conflict");
        });
        assertThat(journal.get("tenant", "actor", operationId).state()).isEqualTo("failed");
        assertThat(holderId()).isNull();
        assertThat(cancels).isOne();
        assertThat(runs).isZero();
    }

    @Test
    void runLeftSymlinkBlocksJournalAndKeepsOwnerHeld() {
        var write = request("switchBranch");
        fault = "runLeavesSymlink";
        assertThatThrownBy(() -> handle(write)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("workspace_git_conflict");
        });
        assertThat(journal.get("tenant", "actor", operationId).state()).isEqualTo("blocked");
        assertThat(holderId()).isNotNull();
        assertThat(runs).isOne();
    }
}
