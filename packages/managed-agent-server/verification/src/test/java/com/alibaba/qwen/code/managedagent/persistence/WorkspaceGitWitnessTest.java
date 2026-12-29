package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.FutureTask;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceGitWitnessTest {
    private static final Path ROOT = Path.of("/repo");
    private final LocalGitSupervisor supervisor = mock(LocalGitSupervisor.class);
    private final LocalGitSupervisor.Domain domain = mock(LocalGitSupervisor.Domain.class);
    private final WorkspaceGitWitness witness = new WorkspaceGitWitness(supervisor);

    WorkspaceGitWitnessTest() {
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        when(supervisor.reserve(ROOT)).thenReturn(domain);
        when(domain.id()).thenReturn("unit");
    }

    private Entry entry(boolean isolated) {
        var facts = new HashMap<String, Object>(Map.of("hostId", "host", "bootId", "boot", "executionId", "exec"));
        if (isolated) {
            facts.put("isolationId", "unit");
        }
        return new Entry("tenant", "actor", "op", 1, "running", Map.of("evidence", facts), "stage");
    }

    @Test
    void cancellationBarsDispatchEvenAfterReservation() {
        assertThatThrownBy(() -> witness.begin("op", 1, "exec", "host", "old")).isInstanceOf(ManagedAgentException.class);
        var attempt = witness.begin("op", 1, "exec", "host", "boot");
        assertThatThrownBy(() -> witness.begin("op", 1, "exec", "host", "boot")).isInstanceOf(ManagedAgentException.class);
        attempt.reserve(ROOT);
        var proof = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", "exec",
                "hostId", "host", "bootId", "boot", "kind", "notDispatched");
        assertThat(witness.verify(entry(false), proof)).isFalse();
        attempt.cancel();
        assertThat(witness.verify(entry(false), proof)).isTrue();
        assertThat(witness.verify(entry(true), proof)).isFalse();
        assertThatThrownBy(() -> attempt.dispatch("unit", new byte[0])).isInstanceOf(ManagedAgentException.class);
        attempt.end();
        verify(domain).close();
        assertThat(witness.verify(entry(false), proof)).isFalse();
    }

    @Test
    void onlyTheClaimingThreadCanWitnessTheExactSealedDomain() throws Exception {
        var attempt = witness.begin("op", 1, "exec", "host", "boot");
        var proof = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", "exec",
                "hostId", "host", "bootId", "boot", "kind", "exited", "isolationId", "unit");
        assertThat(attempt.reserve(ROOT)).isEqualTo("unit");
        assertThatThrownBy(() -> attempt.dispatch("other", new byte[0])).isInstanceOf(ManagedAgentException.class);
        attempt.dispatch("unit", new byte[0]);
        assertThatThrownBy(attempt::cancel).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> attempt.dispatch("unit", new byte[0])).isInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(true), proof)).isFalse();
        when(domain.sealed()).thenReturn(true);
        assertThat(witness.verify(entry(true), proof)).isTrue();
        assertThat(witness.verify(entry(false), proof)).isFalse();
        var other = new FutureTask<>(() -> witness.verify(entry(true), proof));
        Thread.ofVirtual().name("git-witness-other").start(other);
        assertThat(other.get()).isFalse();
        for (String key : proof.keySet()) {
            var forged = new HashMap<>(proof);
            forged.put(key, "other");
            assertThat(witness.verify(entry(true), forged)).isFalse();
        }
        attempt.end();
        assertThat(attempt.sealed("unit")).isFalse();
        assertThat(witness.verify(entry(true), proof)).isFalse();
    }

    @Test
    void beginRejectsForeignHostInvalidGenerationAndNullIdentity() {
        assertThatThrownBy(() -> witness.begin("op", 1, "exec", "other-host", "boot"))
                .isInstanceOf(ManagedAgentException.class);
        for (long generation : new long[] {0, -1, (long) Integer.MAX_VALUE + 1}) {
            assertThatThrownBy(() -> witness.begin("op", generation, "exec", "host", "boot"))
                    .isInstanceOf(ManagedAgentException.class);
        }
        assertThatThrownBy(() -> witness.begin(null, 1, "exec", "host", "boot"))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> witness.begin("op", 1, null, "host", "boot"))
                .isInstanceOf(ManagedAgentException.class);
        var attempt = witness.begin("op", 1, "exec", "host", "boot");
        attempt.end();
    }

    @Test
    void reservationAndCancellationAreSingleUseAndThreadBound() throws Exception {
        var cancelled = witness.begin("op", 1, "exec", "host", "boot");
        cancelled.cancel();
        assertThatThrownBy(() -> cancelled.reserve(ROOT)).isInstanceOf(ManagedAgentException.class);
        var notDispatched = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", "exec",
                "hostId", "host", "bootId", "boot", "kind", "notDispatched");
        assertThat(witness.verify(entry(false), notDispatched)).isTrue();
        cancelled.end();

        var attempt = witness.begin("op", 1, "exec", "host", "boot");
        var crossThreadCancel = new FutureTask<>(() -> {
            attempt.cancel();
            return true;
        });
        Thread.ofVirtual().name("git-witness-cancel").start(crossThreadCancel);
        assertThatThrownBy(crossThreadCancel::get).hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(attempt.reserve(ROOT)).isEqualTo("unit");
        assertThatThrownBy(() -> attempt.reserve(ROOT)).isInstanceOf(ManagedAgentException.class);

        var extraKey = new HashMap<>(notDispatched);
        extraKey.put("extra", "x");
        assertThat(witness.verify(entry(false), extraKey)).isFalse();
        var wrongKind = new HashMap<>(notDispatched);
        wrongKind.put("kind", "exited");
        assertThat(witness.verify(entry(false), wrongKind)).isFalse();
        assertThat(witness.verify(entry(true), notDispatched)).isFalse();
        attempt.end();
    }

    @Test
    void exitProofRequiresRunningStateEvidenceAndExactShape() {
        var attempt = witness.begin("op", 1, "exec", "host", "boot");
        attempt.reserve(ROOT);
        attempt.dispatch("unit", new byte[0]);
        when(domain.sealed()).thenReturn(true);
        var proof = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", "exec",
                "hostId", "host", "bootId", "boot", "kind", "exited", "isolationId", "unit");
        assertThat(witness.verify(entry(true), proof)).isTrue();
        for (String state : new String[] {"pending", "cancelling", "succeeded", "blocked", "failed"}) {
            var otherState = new Entry("tenant", "actor", "op", 1, state, entry(true).data(), "stage");
            assertThat(witness.verify(otherState, proof)).isFalse();
        }
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 1, "running", Map.of(), "stage"), proof)).isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "other-op", 1, "running", entry(true).data(), "stage"), proof))
                .isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 2, "running", entry(true).data(), "stage"), proof))
                .isFalse();
        var extraKey = new HashMap<>(proof);
        extraKey.put("extra", "x");
        assertThat(witness.verify(entry(true), extraKey)).isFalse();
        var wrongKind = new HashMap<>(proof);
        wrongKind.put("kind", "notDispatched");
        assertThat(witness.verify(entry(true), wrongKind)).isFalse();
        var missingIsolation = new HashMap<>(proof);
        missingIsolation.remove("isolationId");
        assertThat(witness.verify(entry(true), missingIsolation)).isFalse();
        var longGeneration = new HashMap<>(proof);
        longGeneration.put("generation", 1L);
        assertThat(witness.verify(entry(true), longGeneration)).isFalse();
        for (String factKey : List.of("executionId", "hostId", "bootId")) {
            var facts = new HashMap<String, Object>(Map.of("hostId", "host", "bootId", "boot",
                    "executionId", "exec", "isolationId", "unit"));
            facts.put(factKey, "forged");
            var mismatchedFacts = new Entry("tenant", "actor", "op", 1, "running", Map.of("evidence", facts), "stage");
            assertThat(witness.verify(mismatchedFacts, proof)).isFalse();
        }
        assertThat(witness.verify(null, proof)).isFalse();
        assertThat(witness.verify(entry(true), null)).isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 1, "running", null, "stage"), proof)).isFalse();
        for (String jobOperation : List.of("cloneStart", "cloneRetry")) {
            var jobEntry = new Entry("tenant", "actor", "op", 1, "running", entry(true).data(), jobOperation);
            assertThat(witness.verify(jobEntry, proof)).isFalse();
        }
        var crossThreadEnd = new FutureTask<>(() -> {
            attempt.end();
            return true;
        });
        Thread.ofVirtual().name("git-witness-end").start(crossThreadEnd);
        assertThatThrownBy(crossThreadEnd::get).hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(true), proof)).isTrue();
        attempt.end();
    }
}
