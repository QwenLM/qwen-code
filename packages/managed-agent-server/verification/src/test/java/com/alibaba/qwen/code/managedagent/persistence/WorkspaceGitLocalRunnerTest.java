package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess.Target;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Execution;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceGitLocalRunnerTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String HEAD = "a".repeat(40);
    private static final String HASH = "b".repeat(64);
    private static final Path ROOT = Path.of("/repo");
    private static final StorageIdentityReader.Identity IDENTITY = new StorageIdentityReader.Identity(
            "/repo", "host", "1", "2", "2026-10-15T00:00:00.123456789Z");
    private static final String PHYSICAL = LocalStorageOwners.physicalKey(IDENTITY);
    private static final Target TARGET = new Target(null, ROOT, PHYSICAL, PHYSICAL, PHYSICAL, HASH);
    private final LocalGitSupervisor supervisor = mock(LocalGitSupervisor.class);
    private final LocalGitSupervisor.Domain domain = mock(LocalGitSupervisor.Domain.class);
    private final WorkspaceGitWitness witness = new WorkspaceGitWitness(supervisor);
    private final WorkspaceGitLocalRunner runner = new WorkspaceGitLocalRunner(witness, path -> IDENTITY);
    private Execution start;
    private Execution write;

    WorkspaceGitLocalRunnerTest() {
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        when(supervisor.reserve(ROOT)).thenReturn(domain);
        when(domain.id()).thenReturn("unit");
    }

    private void begin() {
        start = runner.begin("operation", 1, runner.host(), TARGET);
        assertThat(start.executionId()).matches("[0-9a-f]{32}");
        write = new Execution("operation", 1, start.executionId(), runner.host(), "unit");
    }

    private Entry entry(boolean dispatched) {
        return entry(dispatched, "commit");
    }

    private Entry entry(boolean dispatched, String operation) {
        var facts = new HashMap<String, Object>(Map.of("executionId", start.executionId(), "hostId", "host", "bootId", "boot"));
        if (dispatched) {
            facts.put("isolationId", "unit");
        }
        return new Entry("tenant", "actor", "operation", 1, "running", Map.of("evidence", facts), operation);
    }

    @Test
    void preDispatchWitnessIsScopedAndPermanentlyBarsDispatch() throws Exception {
        begin();
        assertThatThrownBy(() -> runner.begin("operation", 1, runner.host(), TARGET))
                .isInstanceOf(ManagedAgentException.class);
        runner.cancel(start);
        var proof = runner.proof(start);
        assertThat(witness.verify(entry(false), proof)).isTrue();
        assertThat(new WorkspaceGitWitness(supervisor).verify(entry(false), proof)).isFalse();
        assertThatThrownBy(() -> witness.begin("operation", 1, "host", "boot")).isInstanceOf(ManagedAgentException.class);
        var foreign = new FutureTask<>(() -> {
            assertThatThrownBy(() -> runner.cancel(start)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> runner.end(start)).isInstanceOf(ManagedAgentException.class);
            return witness.verify(entry(false), proof);
        });
        Thread.ofVirtual().name("git-runner-foreign").start(foreign);
        assertThat(foreign.get(5, TimeUnit.SECONDS)).isFalse();
        assertThat(witness.verify(entry(false), proof)).isTrue();
        assertThat(witness.verify(entry(true), proof)).isFalse();
        assertThatThrownBy(() -> runner.prepare(start, ROOT, Map.of("operation", "stage")))
                .isInstanceOf(ManagedAgentException.class);
        runner.end(start);
        assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(false), proof)).isFalse();
        verify(supervisor, never()).reserve(any());
    }

    @Test
    void cancelIsRequiredBeforeNotDispatchedProofAndCannotFollowDispatch() throws Exception {
        begin();
        assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
        runner.cancel(start);
        assertThat(runner.proof(start).get("kind")).isEqualTo("notDispatched");
        assertThatThrownBy(() -> runner.run(write, ROOT, Map.of("operation", "stage")))
                .isInstanceOf(ManagedAgentException.class);
        runner.end(start);
        begin();
        var snapshot = Map.<String, Object>of("head", HEAD, "symbolicRef", HASH, "index", HASH, "files", HASH,
                "refs", HASH, "config", HASH);
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1))));
        when(supervisor.read(eq(ROOT), any())).thenReturn(reply("gitPlan", "prepare",
                Map.of("v", 1, "before", snapshot, "intended", snapshot)));
        var input = Map.<String, Object>of("operation", "stage", "files", List.of());
        runner.prepare(start, ROOT, input);
        runner.cancel(start);
        assertThat(runner.proof(start).get("kind")).isEqualTo("notDispatched");
        assertThat(witness.verify(entry(false), runner.proof(start))).isTrue();
        assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
        runner.end(start);
        begin();
        runner.prepare(start, ROOT, input);
        when(domain.dispatch(any())).thenReturn(reply("gitIndex", "stage", Map.of("v", 1, "head", HEAD)));
        runner.run(write, ROOT, input);
        assertThatThrownBy(() -> runner.cancel(write)).isInstanceOf(ManagedAgentException.class);
        runner.end(start);
        verify(domain, times(2)).close();
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"protocolVersion\":1,\"capabilities\":{\"workspaceGitIndex\":1}}",
            "{\"protocolVersion\":1,\"capabilities\":{\"workspaceGit\":1}}",
            "{\"protocolVersion\":1,\"capabilities\":{\"workspaceGitPlan\":1,\"workspaceGitIndex\":0,\"workspaceGitIndex\":1}}"})
    void requiresExactCapabilityBeforeProbe(String help) {
        when(supervisor.capabilities()).thenReturn(help.getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> runner.inspect(TARGET, Map.of("operation", "preview")))
                .isInstanceOf(ManagedAgentException.class);
        verify(supervisor, never()).read(any(), any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"preview", "refs"})
    void onlyExactUnsupportedInspectionIsAConflict(String operation) throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1))));
        String key = operation.equals("refs") ? "gitRefs" : "gitIndex";
        var error = Map.of("code", "workspace_git_unsupported");
        var input = Map.<String, Object>of("operation", operation);
        when(supervisor.read(eq(ROOT), any())).thenReturn(envelope(key, Map.of("protocolVersion", 1, "error", error)),
                envelope(key, Map.of("protocolVersion", 1, "error", error, "data", Map.of())),
                envelope(key, Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_unsupported", "extra", true))),
                envelope(key, Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_conflict"))));
        assertThatThrownBy(() -> runner.inspect(TARGET, input)).isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
            assertThat(failure.getStatus()).isEqualTo(409);
            assertThat(failure.getCode()).isEqualTo("workspace_git_unsupported");
        });
        for (int i = 0; i < 3; i++) {
            assertThatThrownBy(() -> runner.inspect(TARGET, input)).isInstanceOfSatisfying(ManagedAgentException.class,
                    failure -> assertThat(failure.getStatus()).isEqualTo(503));
        }
    }

    @Test
    void oldRefsWorkerCannotReadOrReserveARefsPlan() throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1))));
        assertThatThrownBy(() -> runner.inspect(TARGET, Map.of("operation", "refs"))).isInstanceOf(ManagedAgentException.class);
        verify(supervisor, never()).read(any(), any());
        var before = Map.of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH, "symbolicRef", HASH, "config", HASH);
        var intended = new HashMap<>(before);
        intended.put("refs", "c".repeat(64));
        when(supervisor.read(eq(ROOT), any())).thenReturn(reply("gitPlan", "prepare",
                Map.of("v", 1, "before", before, "intended", intended)));
        begin();
        assertThatThrownBy(() -> runner.prepare(start, ROOT, Map.of("operation", "createBranch")))
                .isInstanceOf(ManagedAgentException.class);
        verify(supervisor, never()).reserve(any());
        runner.end(start);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void refsUseTheSharedPlanAndDispatchOnlyThroughGitRefs(boolean unsupported) throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1))));
        var input = Map.<String, Object>of("operation", "createBranch", "name", "topic", "expectedHead", HEAD, "refsVersion", HASH);
        var before = Map.of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH, "symbolicRef", HASH, "config", HASH);
        var intended = new HashMap<>(before);
        intended.put("refs", "c".repeat(64));
        when(supervisor.read(eq(ROOT), any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(1);
            var plan = JSON.readTree(bytes).path("gitPlan");
            assertThat(plan.size()).isEqualTo(3);
            assertThat(plan.path("protocolVersion").asInt()).isOne();
            assertThat(plan.path("input")).isEqualTo(JSON.valueToTree(input));
            String phase = plan.path("phase").asText();
            return reply("gitPlan", phase, phase.equals("prepare") ? Map.of("v", 1, "before", before, "intended", intended)
                    : Map.of("v", 1, "actual", intended));
        });
        when(domain.dispatch(any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(0);
            var refs = JSON.readTree(bytes).path("gitRefs");
            assertThat(refs.path("refsVersion").asText()).isEqualTo(HASH);
            assertThat(refs.path("operation").asText()).isEqualTo("createBranch");
            if (unsupported) {
                return envelope("gitRefs", Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_unsupported")));
            }
            return reply("gitRefs", "createBranch", Map.of("v", 1, "head", HEAD));
        });
        begin();
        var plan = runner.prepare(start, ROOT, input);
        if (unsupported) {
            assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOfSatisfying(ManagedAgentException.class,
                    failure -> assertThat(failure.getStatus()).isEqualTo(503));
            assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
            runner.end(start);
            return;
        }
        assertThat(runner.run(write, ROOT, input).rejected()).isFalse();
        when(domain.sealed()).thenReturn(true);
        assertThat(witness.verify(entry(true), runner.proof(write))).isTrue();
        assertThat(runner.actual(write, ROOT, input)).isEqualTo(plan.intended());
        runner.end(start);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void launcherReplyCannotProveExitAndCommitTimeIsShared(boolean drift) throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1))));
        var identity = new HashMap<>(Map.of("name", "Example", "email", "test@example.org"));
        var input = Map.<String, Object>of("operation", "commit", "message", "example", "expectedHead", HEAD,
                "previewId", HASH, "identity", identity);
        var before = Map.of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH, "symbolicRef", HASH, "config", HASH);
        var intended = new HashMap<>(before);
        intended.put("head", "c".repeat(40));
        intended.put("refs", "d".repeat(64));
        var requests = new ArrayList<byte[]>();
        when(supervisor.read(eq(ROOT), any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(1);
            requests.add(bytes);
            String phase = JSON.readTree(bytes).at("/gitPlan/phase").asText();
            return reply("gitPlan", phase, phase.equals("prepare") ? Map.of("v", 1, "before", before, "intended", intended)
                    : Map.of("v", 1, "actual", intended));
        });
        when(domain.dispatch(any())).thenAnswer(call -> {
            requests.add(call.getArgument(0));
            return reply("gitIndex", "commit", Map.of("v", 1, "head", intended.get("head")));
        });
        begin();
        var plan = runner.prepare(start, ROOT, input);
        assertThat(plan.isolationId()).isEqualTo("unit");
        if (drift) {
            identity.put("name", "Changed");
            assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
            identity.put("name", "Example");
            assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> runner.proof(write)).isInstanceOf(ManagedAgentException.class);
            runner.end(start);
            verify(domain, never()).dispatch(any());
            verify(domain).close();
            return;
        }
        assertThat(runner.run(write, ROOT, input).rejected()).isFalse();
        assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> runner.proof(write)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> runner.actual(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
        when(domain.sealed()).thenReturn(true);
        var proof = runner.proof(write);
        assertThat(witness.verify(entry(true), proof)).isTrue();
        assertThat(witness.verify(entry(false), proof)).isFalse();
        for (String field : proof.keySet()) {
            var changed = new HashMap<>(proof);
            changed.put(field, "forged");
            assertThat(witness.verify(entry(true), changed)).isFalse();
        }
        assertThat(runner.actual(write, ROOT, input)).isEqualTo(plan.intended());
        when(domain.sealed()).thenReturn(false);
        assertThat(witness.verify(entry(true), proof)).isFalse();
        runner.end(start);
        verify(domain).close();
        verify(domain).dispatch(any());
        assertThat(requests).hasSize(3);
        var prepare = JSON.readTree(requests.getFirst());
        var time = prepare.at("/gitPlan/commitTime");
        assertThat(time.isIntegralNumber()).isTrue();
        assertThat(prepare.at("/gitPlan/input").has("commitTime")).isFalse();
        assertThat(prepare.at("/cwdRelative").asText()).isEqualTo(".");
        assertThat(prepare.at("/nodeId").asText()).isEqualTo("local-files");
        assertThat(JSON.readTree(requests.get(1)).at("/gitIndex/commitTime")).isEqualTo(time);
        var actual = JSON.readTree(requests.getLast()).at("/gitPlan");
        assertThat(actual.path("commitTime")).isEqualTo(time);
        assertThat(actual.path("phase").asText()).isEqualTo("actual");
        assertThat(actual.path("input")).isEqualTo(prepare.at("/gitPlan/input"));
        assertThat(prepare.at("/gitPlan/phase").asText()).isEqualTo("prepare");
        assertThat(prepare.at("/gitPlan/protocolVersion").asInt()).isOne();
        assertThat(actual.path("protocolVersion").asInt()).isOne();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void identityRecheckBindsRootAndGitSeparatelyWithNumericWorkerDevice(boolean legacyTarget) throws Exception {
        var rootCurrent = new StorageIdentityReader.Identity(ROOT.toString(), "host", "a".repeat(32), "2",
                "2026-10-15T00:00:00.123456789Z");
        var rootLegacy = new StorageIdentityReader.Identity(ROOT.toString(), "host", "16777220", "2",
                "2026-10-15T00:00:00.123456789Z");
        var gitCurrent = new StorageIdentityReader.Identity(ROOT.resolve(".git").toString(), "host", "a".repeat(32), "99",
                "2026-10-15T00:00:00.123456789Z");
        var gitLegacy = new StorageIdentityReader.Identity(ROOT.resolve(".git").toString(), "host", "16777220", "99",
                "2026-10-15T00:00:00.123456789Z");
        StorageIdentityReader reader = new StorageIdentityReader() {
            @Override
            public StorageIdentityReader.Identity read(Path path) {
                return path.equals(ROOT.resolve(".git")) ? gitCurrent : rootCurrent;
            }

            @Override
            public StorageIdentityReader.Identity readLegacy(Path path) {
                return path.equals(ROOT.resolve(".git")) ? gitLegacy : rootLegacy;
            }
        };
        var local = new WorkspaceGitLocalRunner(witness, reader);
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1))));
        var requests = new ArrayList<byte[]>();
        when(supervisor.read(eq(ROOT), any())).thenAnswer(call -> {
            requests.add(call.getArgument(1));
            return reply("gitIndex", "preview", Map.of("v", 1, "head", HEAD));
        });
        String rootKey = LocalStorageOwners.physicalKey(legacyTarget ? rootLegacy : rootCurrent);
        String gitKey = LocalStorageOwners.physicalKey(legacyTarget ? gitLegacy : gitCurrent);
        var good = new Target(null, ROOT, rootKey, gitKey, rootKey, HASH);
        local.inspect(good, Map.of("operation", "preview"));
        var sent = JSON.readTree(requests.getFirst());
        assertThat(sent.at("/localRootIdentity/device").asText()).isEqualTo("16777220");
        assertThat(sent.at("/localRootIdentity/inode").asText()).isEqualTo("2");
        assertThat(sent.at("/localRootIdentity/inode").asText()).isNotEqualTo("99");
        var swapped = new Target(null, ROOT, rootKey, rootKey, rootKey, HASH);
        assertThatThrownBy(() -> local.inspect(swapped, Map.of("operation", "preview")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        var foreign = new Target(null, ROOT, PHYSICAL, gitKey, PHYSICAL, HASH);
        assertThatThrownBy(() -> local.inspect(foreign, Map.of("operation", "preview")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        var bound = new Target(null, ROOT, LocalStorageOwners.physicalKey(rootCurrent),
                LocalStorageOwners.physicalKey(gitCurrent), LocalStorageOwners.physicalKey(rootCurrent), HASH);
        StorageIdentityReader drifted = new StorageIdentityReader() {
            @Override
            public StorageIdentityReader.Identity read(Path path) {
                return path.equals(ROOT.resolve(".git")) ? gitCurrent : rootCurrent;
            }

            @Override
            public StorageIdentityReader.Identity readLegacy(Path path) {
                return new StorageIdentityReader.Identity(path.toString(), "host", "16777220",
                        path.equals(ROOT.resolve(".git")) ? "99" : "777", "2026-10-15T00:00:00.123456789Z");
            }
        };
        assertThatThrownBy(() -> new WorkspaceGitLocalRunner(witness, drifted).inspect(bound, Map.of("operation", "preview")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        StorageIdentityReader nonNumeric = new StorageIdentityReader() {
            @Override
            public StorageIdentityReader.Identity read(Path path) {
                return path.equals(ROOT.resolve(".git")) ? gitCurrent : rootCurrent;
            }
        };
        assertThatThrownBy(() -> new WorkspaceGitLocalRunner(witness, nonNumeric).inspect(bound, Map.of("operation", "preview")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThat(requests).hasSize(1);
    }

    @Test
    void identityDriftAndMismatchedIsolationIdBarDispatch() throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitIndex", 1, "workspaceGitPlan", 1))));
        var before = Map.<String, Object>of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH, "symbolicRef", HASH,
                "config", HASH);
        when(supervisor.read(eq(ROOT), any())).thenReturn(reply("gitPlan", "prepare",
                Map.of("v", 1, "before", before, "intended", before)));
        when(domain.dispatch(any())).thenReturn(reply("gitIndex", "stage", Map.of("v", 1, "head", HEAD)));
        var moved = new StorageIdentityReader.Identity(ROOT.toString(), "host", "9", "999",
                "2026-10-15T00:00:00.123456789Z");
        var ref = new AtomicReference<>(IDENTITY);
        var local = new WorkspaceGitLocalRunner(witness, path -> ref.get());
        var input = Map.<String, Object>of("operation", "stage", "files", List.of());
        var startLocal = local.begin("operation", 1, local.host(), TARGET);
        local.prepare(startLocal, ROOT, input);
        var wrongIsolation = new Execution("operation", 1, startLocal.executionId(), local.host(), "other");
        assertThatThrownBy(() -> local.run(wrongIsolation, ROOT, input))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        var writeLocal = new Execution("operation", 1, startLocal.executionId(), local.host(), "unit");
        ref.set(moved);
        assertThatThrownBy(() -> local.run(writeLocal, ROOT, input))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        verify(domain, never()).dispatch(any());
        local.end(startLocal);
    }

    @Test
    void refWritesExcludesSwitchBranchAndSwitchCapabilitiesFailClosed() throws Exception {
        assertThat(WorkspaceGitLocalRunner.REF_WRITES).containsExactly("createBranch", "addRemote", "setRemote", "removeRemote");
        var full = Map.<String, Object>of("workspaceGitIndex", 1, "workspaceGitPlan", 1,
                "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1, "workspaceGitSwitchPlan", 1);
        byte[] fullBytes = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", full));
        WorkspaceGitLocalRunner.requireCapabilities(fullBytes, false);
        WorkspaceGitLocalRunner.requireCapabilities(fullBytes, true);
        WorkspaceGitLocalRunner.requireCapabilities(fullBytes, true, true);
        WorkspaceGitLocalRunner.requireCapabilities(fullBytes, false, true);
        for (String required : full.keySet()) {
            var missing = new HashMap<>(full);
            missing.remove(required);
            byte[] bytes = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", missing));
            assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(bytes, true, true))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
            if (required.contains("Refs")) {
                assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(bytes, false, true))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
            }
            if ("workspaceGitSwitchPlan".equals(required)) {
                WorkspaceGitLocalRunner.requireCapabilities(bytes, true);
                assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(bytes, false, true))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
            }
        }
        for (Object invalid : List.of(0, 2, "1", true)) {
            var bad = new HashMap<>(full);
            bad.put("workspaceGitSwitchPlan", invalid);
            byte[] bytes = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", bad));
            assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(bytes, true, true))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        }
        byte[] duplicate = ("{\"protocolVersion\":1,\"capabilities\":{\"workspaceGitIndex\":1,\"workspaceGitPlan\":1,"
                + "\"workspaceGitRefs\":1,\"workspaceGitRefsPlan\":1,\"workspaceGitSwitchPlan\":0,\"workspaceGitSwitchPlan\":1}}")
                .getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(duplicate, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(null, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        byte[] literalNull = "null".getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(literalNull, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        byte[] wrongVersion = JSON.writeValueAsBytes(Map.of("protocolVersion", 2, "capabilities", full));
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(wrongVersion, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        byte[] topLevelArray = "[]".getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(topLevelArray, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        var zeroIndex = new HashMap<>(full);
        zeroIndex.put("workspaceGitIndex", 0);
        byte[] zeroIndexBytes = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", zeroIndex));
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(zeroIndexBytes, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        byte[] trailing = (new String(JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", full)),
                StandardCharsets.UTF_8) + "{}").getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> WorkspaceGitLocalRunner.requireCapabilities(trailing, true, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
    }

    @Test
    void oldRefsWorkerCannotPrepareOrReserveSwitchBranch() throws Exception {
        byte[] refsOnly = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1)));
        byte[] withSwitch = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1,
                "workspaceGitSwitchPlan", 1)));
        var input = Map.<String, Object>of("operation", "switchBranch", "name", "topic",
                "expectedHead", HEAD, "refsVersion", HASH);
        when(supervisor.capabilities()).thenReturn(refsOnly);
        begin();
        assertThatThrownBy(() -> runner.prepare(start, ROOT, input))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        verify(supervisor, never()).read(any(), any());
        verify(supervisor, never()).reserve(any());
        runner.cancel(start);
        var proof = runner.proof(start);
        assertThat(proof.get("kind")).isEqualTo("notDispatched");
        assertThat(witness.verify(entry(false, "switchBranch"), proof)).isTrue();
        runner.end(start);

        var before = Map.of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH, "symbolicRef", HASH, "config", HASH);
        var intended = new HashMap<>(before);
        intended.put("symbolicRef", "c".repeat(64));
        when(supervisor.capabilities()).thenReturn(withSwitch, refsOnly);
        when(supervisor.read(eq(ROOT), any())).thenReturn(reply("gitPlan", "prepare",
                Map.of("v", 1, "before", before, "intended", Map.copyOf(intended))));
        begin();
        assertThatThrownBy(() -> runner.prepare(start, ROOT, input))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        verify(supervisor, times(1)).read(eq(ROOT), any());
        verify(supervisor, never()).reserve(any());
        runner.cancel(start);
        assertThat(witness.verify(entry(false, "switchBranch"), runner.proof(start))).isTrue();
        runner.end(start);
    }

    @ParameterizedTest
    @ValueSource(strings = {"sameCommit", "differentCommitAndTree", "cancelBeforeDispatch"})
    void switchBranchUsesSharedPlanDispatchesThroughGitRefsAndSupportsCancel(String mode) throws Exception {
        when(supervisor.capabilities()).thenReturn(JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1,
                "workspaceGitSwitchPlan", 1))));
        var input = Map.<String, Object>of("operation", "switchBranch", "name", "topic",
                "expectedHead", HEAD, "refsVersion", HASH);
        var before = Map.<String, Object>of("head", HEAD, "refs", HASH, "index", HASH, "files", HASH,
                "symbolicRef", HASH, "config", HASH);
        var intended = new HashMap<>(before);
        intended.put("symbolicRef", "c".repeat(64));
        if (mode.equals("differentCommitAndTree")) {
            intended.put("head", "d".repeat(40));
            intended.put("index", "e".repeat(64));
        }
        String expectedHead = (String) intended.get("head");
        when(supervisor.read(eq(ROOT), any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(1);
            var plan = JSON.readTree(bytes).path("gitPlan");
            assertThat(plan.size()).isEqualTo(3);
            assertThat(plan.path("protocolVersion").asInt()).isOne();
            assertThat(plan.has("commitTime")).isFalse();
            assertThat(plan.path("input")).isEqualTo(JSON.valueToTree(input));
            String phase = plan.path("phase").asText();
            return reply("gitPlan", phase, phase.equals("prepare")
                    ? Map.of("v", 1, "before", before, "intended", Map.copyOf(intended))
                    : Map.of("v", 1, "actual", Map.copyOf(intended)));
        });
        when(domain.dispatch(any())).thenAnswer(call -> {
            byte[] bytes = call.getArgument(0);
            var tree = JSON.readTree(bytes);
            assertThat(tree.has("gitRefs")).isTrue();
            assertThat(tree.has("gitIndex")).isFalse();
            var refs = tree.path("gitRefs");
            assertThat(refs.path("operation").asText()).isEqualTo("switchBranch");
            assertThat(refs.path("name").asText()).isEqualTo("topic");
            assertThat(refs.path("expectedHead").asText()).isEqualTo(HEAD);
            assertThat(refs.path("refsVersion").asText()).isEqualTo(HASH);
            return reply("gitRefs", "switchBranch", Map.of("v", 1, "head", expectedHead));
        });
        begin();
        var plan = runner.prepare(start, ROOT, input);
        if (mode.equals("cancelBeforeDispatch")) {
            runner.cancel(start);
            var proof = runner.proof(start);
            assertThat(proof.get("kind")).isEqualTo("notDispatched");
            assertThat(witness.verify(entry(false, "switchBranch"), proof)).isTrue();
            assertThatThrownBy(() -> runner.run(write, ROOT, input)).isInstanceOf(ManagedAgentException.class);
            runner.end(start);
            verify(domain, never()).dispatch(any());
            verify(domain).close();
            return;
        }
        var completion = runner.run(write, ROOT, input);
        assertThat(completion.rejected()).isFalse();
        assertThat(completion.reply()).isEqualTo(Map.of("operation", "switchBranch",
                "data", Map.of("v", 1, "head", expectedHead)));
        when(domain.sealed()).thenReturn(true);
        assertThat(witness.verify(entry(true, "switchBranch"), runner.proof(write))).isTrue();
        assertThat(runner.actual(write, ROOT, input)).isEqualTo(plan.intended());
        runner.end(start);
        verify(domain).close();
    }

    @Test
    void inspectRejectsSwitchBranchAndRunnerRejectsLinkedWorktreeTarget() {
        assertThatThrownBy(() -> runner.inspect(TARGET, Map.of("operation", "switchBranch")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        var linkedBinding = new ContextBinding("tenant", "workspace-1", 1, "created-" + "a".repeat(64),
                ".qwen-managed-worktrees/" + "b".repeat(32), "config-1", 1);
        var linkedTarget = new Target(linkedBinding, ROOT, PHYSICAL, PHYSICAL, PHYSICAL, HASH);
        assertThatThrownBy(() -> runner.inspect(linkedTarget, Map.of("operation", "refs")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThatThrownBy(() -> runner.begin("operation", 1, runner.host(), linkedTarget))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        verify(supervisor, never()).capabilities();
        verify(supervisor, never()).read(any(), any());
        verify(supervisor, never()).reserve(any());
    }

    private byte[] reply(String key, String operation, Map<String, Object> data) throws Exception {
        return envelope(key, Map.of("protocolVersion", 1, "operation", operation, "data", data));
    }

    private byte[] envelope(String key, Map<String, Object> answer) throws Exception {
        return JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("qwenVersion", "test", key, answer)));
    }
}
