package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedLocalGitConfiguration.Scope;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.JobCommands;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.JobStopVerifier;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.StopVerifier;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess.Target;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitLocalRunner;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitWitness;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class ManagedLocalGitConfigurationTest {
    @Test
    void witnessIsRequiredAndSharedBetweenRunnerAndStopVerifier() {
        var config = new ManagedLocalGitConfiguration();
        var settings = new ManagedAgentProperties();
        var identities = mock(StorageIdentityReader.class);
        assertThat(config.workspaceGitWitness(settings)).isNull();
        assertThat(config.workspaceGitSupervisor(null, settings)).isNull();
        assertThat(config.workspaceGitStopVerifier(null)).isNull();
        assertThat(config.workspaceGitRunner(null, identities)).isNull();
        var supervisor = mock(LocalGitSupervisor.class);
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        var witness = new WorkspaceGitWitness(supervisor);
        var runner = config.workspaceGitRunner(witness, identities);
        var verifier = config.workspaceGitStopVerifier(witness);
        assertThat(runner).isNotNull().isNotSameAs(verifier);
        assertThat(runner.host().hostId()).isEqualTo("host");
        assertThat(runner.host().bootId()).isEqualTo("boot");
        assertThat(verifier.verify(new Entry("t", "a", "op", 1, "pending", Map.of(), "stage"), Map.of())).isFalse();
        var start = runner.begin("op", 1, runner.host(), mock(Target.class));
        try {
            var entry = new Entry("t", "a", "op", 1, "running", Map.of("evidence",
                    Map.of("executionId", start.executionId(), "hostId", "host", "bootId", "boot")), "stage");
            assertThatThrownBy(() -> runner.proof(start)).isInstanceOf(ManagedAgentException.class);
            runner.cancel(start);
            var proof = runner.proof(start);
            assertThat(proof).containsEntry("kind", "notDispatched");
            assertThat(verifier.verify(entry, proof)).isTrue();
        } finally {
            runner.end(start);
        }
    }

    @Test
    void stopVerifierIsolatesJobAndCheckoutWitnesses() {
        var checkout = mock(StopVerifier.class);
        var job = mock(JobStopVerifier.class);
        var start = new Entry("t", "a", "1", 1, "running", Map.of(), "cloneStart");
        var retry = new Entry("t", "a", "2", 1, "running", Map.of(), "cloneRetry");
        var refs = new Entry("t", "a", "3", 1, "running", Map.of(), "createBranch");
        var checkoutOnly = ManagedWorkspaceGitConfiguration.stopVerifier(checkout, null);
        assertThat(checkoutOnly.verify(start, Map.of())).isFalse();
        assertThat(checkoutOnly.verify(retry, Map.of())).isFalse();
        verifyNoMoreInteractions(checkout);
        var combined = ManagedWorkspaceGitConfiguration.stopVerifier(checkout, job);
        assertThat(combined.verify(null, Map.of())).isFalse();
        for (var entry : List.of(start, retry, refs)) {
            assertThat(combined.verify(entry, Map.of())).isFalse();
        }
        for (String operation : List.of("fetch", "pull", "switchLocalBranch", "setUpstream", "push", "createPr", "unknown")) {
            assertThat(combined.verify(new Entry("t", "a", "4", 1, "running", Map.of(), operation), Map.of())).isFalse();
        }
        verify(job).verify(start, Map.of());
        verify(job).verify(retry, Map.of());
        verify(checkout).verify(refs, Map.of());
        verifyNoMoreInteractions(job, checkout);
    }

    @Test
    void jobCommandsWorkWithoutEnablingCheckoutSurface() {
        var jobs = mock(JobCommands.class);
        var request = Map.<String, Object>of("operation", "cloneStatus", "jobId", "a".repeat(32));
        var expected = Map.<String, Object>of("operation", "cloneStatus", "data", Map.of("v", 1));
        when(jobs.handle("t", "a", request)).thenReturn(expected);
        var service = new WorkspaceGitService(jobs, null, null, null, null, null);
        assertThat(service.workspace("t", "a", "ws", ".")).isEmpty();
        assertThat(service.session("t", "a", null)).isEmpty();
        assertThat(service.handle("t", "a", request)).isEqualTo(expected);
        assertThatThrownBy(() -> service.handle("t", "a", Map.of("operation", "preview", "workspaceId", "ws", "cwdRelative", ".")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unsupported");
                });
    }

    @Test
    void grantsOnlyExactCheckoutActorAndOperations() {
        var binding = new ContextBinding("tenant", "workspace", 1, "storage", "src", "config", 1);
        var options = Map.of("git-index-context", binding.getContextDigest(),
                "git-index-physical", DigestUtils.sha256Hex("physical"), "git-index-actor", "actor",
                "git-index-operations", "preview,stage");
        var scope = Scope.from(options);
        var locator = new Locator(null, "workspace", "src");
        assertThat(scope.authorizedIndexVersion(binding, "physical", "actor", locator, "stage")).isOne();
        assertThat(scope.authorizedIndexVersion(binding, "physical", "actor", locator, "commit")).isZero();
        assertThat(scope.authorizedIndexVersion(binding, "physical", "actor", new Locator(null, "workspace", "."), "stage")).isZero();
        assertThat(scope.authorizedIndexVersion(binding, "physical", "actor", new Locator(null, "other", "src"), "stage")).isZero();
        assertThat(scope.authorizedIndexVersion(binding, "physical", "other", locator, "preview")).isZero();
        assertThat(scope.authorizedIndexVersion(binding, "other", "actor", locator, "stage")).isZero();
        assertThat(scope.authorizedIndexVersion(binding, "physical", "actor", new Locator("session", null, null), "preview")).isZero();
        assertThat(scope.exclusive(new ContextBinding("tenant", "workspace", 2, "storage", "src", "config", 1), "physical")).isFalse();
        assertThat(Scope.from(null)).isNull();
        for (String key : options.keySet()) {
            var incomplete = new HashMap<>(options);
            incomplete.remove(key);
            assertThat(Scope.from(incomplete)).isNull();
            var nullValue = new HashMap<>(options);
            nullValue.put(key, null);
            assertThat(Scope.from(nullValue)).isNull();
        }
        var refs = new HashMap<>(options);
        refs.put("git-index-operations", "preview,refs,createBranch");
        assertThat(Scope.from(refs).authorizedIndexVersion(binding, "physical", "actor", locator, "createBranch")).isOne();
        assertThat(Scope.from(refs).authorizedIndexVersion(binding, "physical", "actor", locator, "switchBranch")).isZero();
        assertThat(Scope.from(refs).authorizedIndexVersion(binding, "physical", "actor", locator, "setRemote")).isZero();
        var switchOptIn = new HashMap<>(options);
        switchOptIn.put("git-index-operations", "preview,refs,switchBranch");
        var switchScope = Scope.from(switchOptIn);
        assertThat(switchScope).isNotNull();
        assertThat(switchScope.authorizedIndexVersion(binding, "physical", "actor", locator, "switchBranch")).isOne();
        assertThat(switchScope.authorizedIndexVersion(binding, "physical", "actor", locator, "createBranch")).isZero();
        assertThat(switchScope.authorizedIndexVersion(binding, "physical", "actor",
                new Locator("session", null, null), "switchBranch")).isZero();
        for (String invalid : new String[]{"stage", "preview,clone", "preview,*", "preview,preview", "preview,createBranch",
                "switchBranch", "preview,switchBranch", "refs,switchBranch", "preview,refs,fetch", "preview,refs,pull",
                "preview,refs,switchLocalBranch", "preview,refs,setUpstream", "preview,refs,push", "preview,refs,createPr"}) {
            var unsupported = new HashMap<>(options);
            unsupported.put("git-index-operations", invalid);
            assertThat(Scope.from(unsupported)).isNull();
        }
        assertThat(WorkspaceGitService.OPERATIONS).containsExactly("preview", "stage", "unstage", "commit", "refs",
                "createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote");
        assertThat(WorkspaceGitService.OPERATIONS).containsAll(WorkspaceGitLocalRunner.REF_WRITES);
        assertThat(WorkspaceGitService.OPERATIONS).contains("switchBranch");
    }

    @Test
    void requiresSwitchPlanCapabilityOnlyWhenSwitchBranchIsOptedIn() throws Exception {
        var json = new ObjectMapper();
        var config = new ManagedLocalGitConfiguration();
        var binding = new ContextBinding("tenant", "workspace", 1, "storage", "src", "config", 1);
        var base = Map.of("git-index-context", binding.getContextDigest(),
                "git-index-physical", DigestUtils.sha256Hex("physical"), "git-index-actor", "actor");
        var refsOnlyOptions = new HashMap<>(base);
        refsOnlyOptions.put("git-index-operations", "preview,refs,createBranch");
        var switchOptions = new HashMap<>(base);
        switchOptions.put("git-index-operations", "preview,refs,switchBranch");

        byte[] withoutSwitchPlan = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1)));
        byte[] withSwitchPlan = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1,
                "workspaceGitSwitchPlan", 1)));
        byte[] badSwitchPlan = json.writeValueAsBytes(Map.of("protocolVersion", 1, "capabilities", Map.of(
                "workspaceGitIndex", 1, "workspaceGitPlan", 1, "workspaceGitRefs", 1, "workspaceGitRefsPlan", 1,
                "workspaceGitSwitchPlan", 2)));

        var supervisor = mock(LocalGitSupervisor.class);
        when(supervisor.capabilities()).thenReturn(withoutSwitchPlan);
        assertThat(config.createWitness(Scope.from(refsOnlyOptions), supervisor)).isNotNull();
        assertThat(config.createWitness(Scope.from(switchOptions), supervisor)).isNull();

        when(supervisor.capabilities()).thenReturn(badSwitchPlan);
        assertThat(config.createWitness(Scope.from(switchOptions), supervisor)).isNull();

        when(supervisor.capabilities()).thenReturn(withSwitchPlan);
        assertThat(config.createWitness(Scope.from(switchOptions), supervisor)).isNotNull();
    }
}
