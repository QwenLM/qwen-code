package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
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
        var cancelledExtraKey = new HashMap<>(notDispatched);
        cancelledExtraKey.put("extra", "x");
        assertThat(witness.verify(entry(false), cancelledExtraKey)).isFalse();
        var cancelledWrongKind = new HashMap<>(notDispatched);
        cancelledWrongKind.put("kind", "exited");
        assertThat(witness.verify(entry(false), cancelledWrongKind)).isFalse();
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
        assertThat(witness.verify(entry(true), notDispatched)).isFalse();
        attempt.end();
    }

    @Test
    void aSecondThreadCannotRebindAndSettleTheSameExecutionIdentity() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:witness-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var journal = new WorkspaceGitJournal(new ManagedSchemaJdbcTemplate(source),
                new DataSourceTransactionManager(source), witness::verify);

        String digest = "a".repeat(64);
        var physical = LocalStorageOwners.physicalKey(new Identity("/root", digest, "123", "45", "2026-10-15T00:00:00Z"));
        var common = LocalStorageOwners.physicalKey(new Identity("/root/.git", digest, "123", "46", "2026-10-15T00:00:00Z"));
        var intent = new HashMap<String, Object>(Map.of("locator", Map.of("sessionId", "session"),
                "physicalId", physical, "commonId", common, "worktreeId", physical,
                "expectedHead", "b".repeat(40), "previewId", digest,
                "files", List.of(Map.of("path", "a.txt", "version", digest))));
        Entry pending = journal.admit("tenant", "actor", "req-" + UUID.randomUUID(), "stage",
                digest, digest, intent, () -> {});
        Entry running = journal.move(pending, "running",
                Map.of("executionId", "exec", "hostId", "host", "bootId", "boot"), () -> {});

        var attemptA = witness.begin(running.operationId(), running.generation(), "exec", "host", "boot");
        String isolationId = attemptA.reserve(ROOT);
        assertThat(isolationId).isEqualTo("unit");

        var notDispatched = Map.<String, Object>of("operationId", running.operationId(),
                "generation", (int) running.generation(), "executionId", "exec",
                "hostId", "host", "bootId", "boot", "kind", "notDispatched");
        var foreignBegin = new FutureTask<>(() -> {
            var attemptB = witness.begin(running.operationId(), running.generation(), "exec", "host", "boot");
            attemptB.cancel();
            return witness.verify(running, notDispatched);
        });
        Thread threadB = Thread.ofVirtual().name("git-witness-rebind").start(foreignBegin);
        assertThatThrownBy(foreignBegin::get).hasCauseInstanceOf(ManagedAgentException.class);
        threadB.join();

        var foreignMove = new FutureTask<>(() ->
                journal.move(running, "failed", Map.of("proof", notDispatched), () -> {}));
        Thread moveThread = Thread.ofVirtual().name("git-witness-foreign-move").start(foreignMove);
        assertThatThrownBy(foreignMove::get).hasCauseInstanceOf(ManagedAgentException.class);
        moveThread.join();
        assertThat(journal.get("tenant", "actor", running.operationId()).state()).isEqualTo("running");

        Entry isolated = journal.move(running, "running", Map.of("isolationId", isolationId), () -> {});
        assertThat(isolated.state()).isEqualTo("running");
        assertThat(((Map<?, ?>) isolated.data().get("evidence")).get("isolationId")).isEqualTo("unit");
        attemptA.end();

        var retryAfterEnd = new FutureTask<>(() -> {
            var next = witness.begin("next-op", 1, "exec", "host", "boot");
            next.end();
            return true;
        });
        Thread.ofVirtual().name("git-witness-retry-after-end").start(retryAfterEnd);
        assertThat(retryAfterEnd.get()).isTrue();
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
