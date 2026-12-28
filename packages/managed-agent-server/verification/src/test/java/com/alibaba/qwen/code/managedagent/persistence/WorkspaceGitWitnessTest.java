package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.HashMap;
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
}
