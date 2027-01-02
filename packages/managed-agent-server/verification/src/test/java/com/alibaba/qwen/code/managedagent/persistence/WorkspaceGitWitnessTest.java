package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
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

    private Entry entry(WorkspaceGitWitness.Attempt attempt, boolean isolated) {
        var facts = new HashMap<String, Object>(Map.of("hostId", "host", "bootId", "boot",
                "executionId", attempt.executionId()));
        if (isolated) {
            facts.put("isolationId", "unit");
        }
        return new Entry("tenant", "actor", "op", 1, "running", Map.of("evidence", facts), "stage");
    }

    private static Map<String, Object> notDispatchedProof(String operationId, WorkspaceGitWitness.Attempt attempt) {
        return Map.of("operationId", operationId, "generation", 1, "executionId", attempt.executionId(),
                "hostId", "host", "bootId", "boot", "kind", "notDispatched");
    }

    private void assertProofRequiresCheckoutWrite(Entry checkout, Map<String, Object> proof) {
        assertThat(witness.verify(checkout, proof)).isTrue();
        for (String operation : new String[] {"cloneStart", "cloneRetry", "cloneCancel", "fetch", "unknown", null}) {
            var other = new Entry(checkout.tenant(), checkout.actor(), checkout.operationId(), checkout.generation(),
                    checkout.state(), checkout.data(), operation);
            assertThat(witness.verify(other, proof)).as("operation=%s", operation).isFalse();
        }
    }

    private static Map<String, Object> snapshot(String indexHash) {
        var snap = new HashMap<String, Object>();
        snap.put("head", "b".repeat(40));
        snap.put("symbolicRef", "a".repeat(64));
        snap.put("index", indexHash);
        snap.put("files", "a".repeat(64));
        snap.put("refs", "a".repeat(64));
        snap.put("config", "a".repeat(64));
        return snap;
    }

    @Test
    void cancellationBarsDispatchEvenAfterReservation() {
        assertThatThrownBy(() -> witness.begin("op", 1, "host", "old")).isInstanceOf(ManagedAgentException.class);
        var attempt = witness.begin("op", 1, "host", "boot");
        assertThatThrownBy(() -> witness.begin("op", 1, "host", "boot")).isInstanceOf(ManagedAgentException.class);
        attempt.reserve(ROOT);
        var proof = notDispatchedProof("op", attempt);
        assertThat(witness.verify(entry(attempt, false), proof)).isFalse();
        attempt.cancel();
        assertThat(witness.verify(entry(attempt, false), proof)).isTrue();
        assertThat(witness.verify(entry(attempt, true), proof)).isFalse();
        assertThatThrownBy(() -> attempt.dispatch("unit", new byte[0])).isInstanceOf(ManagedAgentException.class);
        attempt.end();
        verify(domain).close();
        assertThat(witness.verify(entry(attempt, false), proof)).isFalse();
    }

    @Test
    void onlyTheClaimingThreadCanWitnessTheExactSealedDomain() throws Exception {
        var attempt = witness.begin("op", 1, "host", "boot");
        var proof = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", attempt.executionId(),
                "hostId", "host", "bootId", "boot", "kind", "exited", "isolationId", "unit");
        assertThat(attempt.reserve(ROOT)).isEqualTo("unit");
        assertThatThrownBy(() -> attempt.dispatch("other", new byte[0])).isInstanceOf(ManagedAgentException.class);
        attempt.dispatch("unit", new byte[0]);
        assertThatThrownBy(attempt::cancel).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> attempt.dispatch("unit", new byte[0])).isInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(attempt, true), proof)).isFalse();
        when(domain.sealed()).thenReturn(true);
        assertThat(witness.verify(entry(attempt, true), proof)).isTrue();
        assertThat(witness.verify(entry(attempt, false), proof)).isFalse();
        var other = new FutureTask<>(() -> witness.verify(entry(attempt, true), proof));
        Thread.ofVirtual().name("git-witness-other").start(other);
        assertThat(other.get(5, TimeUnit.SECONDS)).isFalse();
        for (String key : proof.keySet()) {
            var forged = new HashMap<>(proof);
            forged.put(key, "other");
            assertThat(witness.verify(entry(attempt, true), forged)).isFalse();
        }
        attempt.end();
        assertThat(attempt.sealed("unit")).isFalse();
        assertThat(witness.verify(entry(attempt, true), proof)).isFalse();
    }

    @Test
    void beginRejectsInvalidGenerationHostAndNullIdentity() {
        assertThatThrownBy(() -> witness.begin("op", 1, "other-host", "boot"))
                .isInstanceOf(ManagedAgentException.class);
        for (long generation : new long[] {0, -1, (long) Integer.MAX_VALUE + 1}) {
            assertThatThrownBy(() -> witness.begin("op", generation, "host", "boot"))
                    .isInstanceOf(ManagedAgentException.class);
        }
        assertThatThrownBy(() -> witness.begin(null, 1, "host", "boot"))
                .isInstanceOf(ManagedAgentException.class);
        var attempt = witness.begin("op", 1, "host", "boot");
        assertThat(attempt.executionId()).matches("[a-f0-9]{32}");
        attempt.end();
    }

    @Test
    void reservationAndCancellationAreSingleUseAndThreadBound() throws Exception {
        var cancelled = witness.begin("op", 1, "host", "boot");
        cancelled.cancel();
        assertThatThrownBy(() -> cancelled.reserve(ROOT)).isInstanceOf(ManagedAgentException.class);
        var notDispatched = notDispatchedProof("op", cancelled);
        assertProofRequiresCheckoutWrite(entry(cancelled, false), notDispatched);
        var cancelledExtraKey = new HashMap<>(notDispatched);
        cancelledExtraKey.put("extra", "x");
        assertThat(witness.verify(entry(cancelled, false), cancelledExtraKey)).isFalse();
        var cancelledWrongKind = new HashMap<>(notDispatched);
        cancelledWrongKind.put("kind", "exited");
        assertThat(witness.verify(entry(cancelled, false), cancelledWrongKind)).isFalse();
        cancelled.end();

        var attempt = witness.begin("op", 1, "host", "boot");
        assertThatThrownBy(() -> attempt.dispatch("unit", new byte[0])).isInstanceOf(ManagedAgentException.class);
        var crossThreadCancel = new FutureTask<>(() -> {
            attempt.cancel();
            return true;
        });
        Thread.ofVirtual().name("git-witness-cancel").start(crossThreadCancel);
        assertThatThrownBy(() -> crossThreadCancel.get(5, TimeUnit.SECONDS))
                .hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(attempt.reserve(ROOT)).isEqualTo("unit");
        assertThatThrownBy(() -> attempt.reserve(ROOT)).isInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(attempt, false), notDispatchedProof("op", attempt))).isFalse();
        attempt.end();
    }

    @Test
    @Timeout(value = 20, unit = TimeUnit.SECONDS)
    void reserveAndDispatchRequireClaimingThread() throws Exception {
        var attempt = witness.begin("op", 1, "host", "boot");
        var crossThreadReserve = new FutureTask<>(() -> attempt.reserve(ROOT));
        Thread.ofVirtual().name("git-witness-reserve").start(crossThreadReserve);
        assertThatThrownBy(() -> crossThreadReserve.get(5, TimeUnit.SECONDS))
                .hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(attempt.reserve(ROOT)).isEqualTo("unit");

        var crossThreadDispatch = new FutureTask<>(() -> attempt.dispatch("unit", new byte[0]));
        Thread.ofVirtual().name("git-witness-dispatch").start(crossThreadDispatch);
        assertThatThrownBy(() -> crossThreadDispatch.get(5, TimeUnit.SECONDS))
                .hasCauseInstanceOf(ManagedAgentException.class);
        when(domain.sealed()).thenReturn(true);
        attempt.dispatch("unit", new byte[0]);
        assertThat(attempt.sealed("unit")).isTrue();
        attempt.end();
    }

    @Test
    void exitProofRequiresRunningStateEvidenceAndExactShape() {
        var attempt = witness.begin("op", 1, "host", "boot");
        attempt.reserve(ROOT);
        attempt.dispatch("unit", new byte[0]);
        when(domain.sealed()).thenReturn(true);
        var proof = Map.<String, Object>of("operationId", "op", "generation", 1, "executionId", attempt.executionId(),
                "hostId", "host", "bootId", "boot", "kind", "exited", "isolationId", "unit");
        assertProofRequiresCheckoutWrite(entry(attempt, true), proof);
        for (String state : new String[] {"pending", "cancelling", "succeeded", "blocked", "failed"}) {
            var otherState = new Entry("tenant", "actor", "op", 1, state, entry(attempt, true).data(), "stage");
            assertThat(witness.verify(otherState, proof)).isFalse();
        }
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 1, "running", Map.of(), "stage"), proof)).isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "other-op", 1, "running", entry(attempt, true).data(), "stage"), proof))
                .isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 2, "running", entry(attempt, true).data(), "stage"), proof))
                .isFalse();
        var extraKey = new HashMap<>(proof);
        extraKey.put("extra", "x");
        assertThat(witness.verify(entry(attempt, true), extraKey)).isFalse();
        var wrongKind = new HashMap<>(proof);
        wrongKind.put("kind", "notDispatched");
        assertThat(witness.verify(entry(attempt, true), wrongKind)).isFalse();
        var missingIsolation = new HashMap<>(proof);
        missingIsolation.remove("isolationId");
        assertThat(witness.verify(entry(attempt, true), missingIsolation)).isFalse();
        var longGeneration = new HashMap<>(proof);
        longGeneration.put("generation", 1L);
        assertThat(witness.verify(entry(attempt, true), longGeneration)).isFalse();
        for (String factKey : List.of("executionId", "hostId", "bootId")) {
            var facts = new HashMap<String, Object>(Map.of("hostId", "host", "bootId", "boot",
                    "executionId", attempt.executionId(), "isolationId", "unit"));
            facts.put(factKey, "forged");
            var mismatchedFacts = new Entry("tenant", "actor", "op", 1, "running", Map.of("evidence", facts), "stage");
            assertThat(witness.verify(mismatchedFacts, proof)).isFalse();
        }
        assertThat(witness.verify(null, proof)).isFalse();
        assertThat(witness.verify(entry(attempt, true), null)).isFalse();
        assertThat(witness.verify(new Entry("tenant", "actor", "op", 1, "running", null, "stage"), proof)).isFalse();
        var crossThreadEnd = new FutureTask<>(() -> {
            attempt.end();
            return true;
        });
        Thread.ofVirtual().name("git-witness-end").start(crossThreadEnd);
        assertThatThrownBy(() -> crossThreadEnd.get(5, TimeUnit.SECONDS))
                .hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(witness.verify(entry(attempt, true), proof)).isTrue();
        attempt.end();
    }

    @Test
    @Timeout(value = 30, unit = TimeUnit.SECONDS)
    void foreignThreadCannotMintWitnessFromJournalFactsInAnyWindow() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:witness-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var journal = new WorkspaceGitJournal(new ManagedSchemaJdbcTemplate(source),
                new DataSourceTransactionManager(source), witness::verify);

        // Window 1: journal already running with an executionId before A creates an Attempt
        Entry runningPre = admitAndStart(journal, "reqW1", "b".repeat(32));
        String publicExec = (String) ((Map<?, ?>) ((Map<?, ?>) runningPre.data().get("evidence"))).get("executionId");
        runForeignAttempt(journal, runningPre, publicExec);

        // Positive control: legitimate notDispatched settlement through real journal.move on H2
        Entry pendingNd = admitPending(journal, "reqPosNd");
        var attemptNd = witness.begin(pendingNd.operationId(), pendingNd.generation() + 1, "host", "boot");
        Entry runningNd = journal.move(pendingNd, "running",
                Map.of("executionId", attemptNd.executionId(), "hostId", "host", "bootId", "boot"), () -> {});
        attemptNd.cancel();
        Entry settledNd = journal.move(runningNd, "failed",
                Map.of("proof", notDispatchedProof(pendingNd.operationId(), attemptNd)), () -> {});
        assertThat(settledNd.state()).isEqualTo("failed");
        attemptNd.end();

        // Concurrent window: B tries while A is active on the claiming thread
        Entry pendingA = admitPending(journal, "reqA");
        var attemptA = witness.begin(pendingA.operationId(), pendingA.generation() + 1, "host", "boot");
        Entry runningA = journal.move(pendingA, "running",
                Map.of("executionId", attemptA.executionId(), "hostId", "host", "bootId", "boot"), () -> {});
        String isolationId = attemptA.reserve(ROOT);

        Entry freshA = journal.get("tenant", "actor", runningA.operationId());
        String execA = (String) ((Map<?, ?>) ((Map<?, ?>) freshA.data().get("evidence"))).get("executionId");
        assertThat(execA).isEqualTo(attemptA.executionId()).isNotEqualTo(publicExec);
        runForeignAttempt(journal, freshA, execA);

        Entry isolated = journal.move(freshA, "running", Map.of("isolationId", isolationId), () -> {});
        assertThat(isolated.state()).isEqualTo("running");
        assertThat(((Map<?, ?>) isolated.data().get("evidence")).get("isolationId")).isEqualTo("unit");

        // Positive control: legitimate exited settlement through real journal.move on H2
        Map<String, Object> beforeSnap = snapshot("a".repeat(64));
        Map<String, Object> intendedSnap = snapshot("c".repeat(64));
        Entry withSnapshots = journal.move(isolated, "running", Map.of("before", beforeSnap, "intended", intendedSnap), () -> {});
        attemptA.dispatch(isolationId, new byte[0]);
        when(domain.sealed()).thenReturn(true);
        var proof = Map.<String, Object>of("operationId", pendingA.operationId(), "generation", 1,
                "executionId", attemptA.executionId(), "hostId", "host", "bootId", "boot",
                "kind", "exited", "isolationId", isolationId);
        Entry settled = journal.move(withSnapshots, "succeeded", Map.of("proof", proof, "actual", intendedSnap), () -> {});
        assertThat(settled.state()).isEqualTo("succeeded");
        attemptA.end();

        // Window 2: journal left running without isolationId after the owning thread ended its Attempt
        Entry pendingEnded = admitPending(journal, "reqW2");
        var attemptEnded = witness.begin(pendingEnded.operationId(), pendingEnded.generation() + 1, "host", "boot");
        Entry runningEnded = journal.move(pendingEnded, "running",
                Map.of("executionId", attemptEnded.executionId(), "hostId", "host", "bootId", "boot"), () -> {});
        attemptEnded.end();
        String execEnded = (String) ((Map<?, ?>) ((Map<?, ?>) runningEnded.data().get("evidence"))).get("executionId");
        runForeignAttempt(journal, runningEnded, execEnded);
    }

    private Entry admitPending(WorkspaceGitJournal journal, String requestId) {
        String digest = "a".repeat(64);
        var physical = LocalStorageOwners.physicalKey(new Identity("/root", digest, "123", "45", "2026-10-15T00:00:00Z"));
        var common = LocalStorageOwners.physicalKey(new Identity("/root/.git", digest, "123", "46", "2026-10-15T00:00:00Z"));
        var intent = new HashMap<String, Object>(Map.of("locator", Map.of("sessionId", "session"),
                "physicalId", physical, "commonId", common, "worktreeId", physical,
                "expectedHead", "b".repeat(40), "previewId", digest,
                "files", List.of(Map.of("path", "a.txt", "version", digest))));
        return journal.admit("tenant", "actor", "req-" + requestId + "-" + UUID.randomUUID(), "stage",
                digest, digest, intent, () -> {});
    }

    private Entry admitAndStart(WorkspaceGitJournal journal, String requestId, String execId) {
        Entry pending = admitPending(journal, requestId);
        return journal.move(pending, "running",
                Map.of("executionId", execId, "hostId", "host", "bootId", "boot"), () -> {});
    }

    private void runForeignAttempt(WorkspaceGitJournal journal, Entry runningRow, String factsExecId) throws Exception {
        var foreign = new FutureTask<>(() -> {
            var attemptB = witness.begin(runningRow.operationId(), runningRow.generation(), "host", "boot");
            assertThat(attemptB.executionId()).isNotEqualTo(factsExecId);
            attemptB.cancel();
            try {
                var forgedNotDispatched = new HashMap<>(notDispatchedProof(runningRow.operationId(), attemptB));
                forgedNotDispatched.put("executionId", factsExecId);
                assertThat(witness.verify(runningRow, forgedNotDispatched)).isFalse();
                assertThatThrownBy(() ->
                        journal.move(runningRow, "failed", Map.of("proof", forgedNotDispatched), () -> {}))
                        .isInstanceOf(ManagedAgentException.class);
                assertThat(journal.get("tenant", "actor", runningRow.operationId()).state()).isEqualTo("running");

                var ownIdForged = notDispatchedProof(runningRow.operationId(), attemptB);
                assertThat(witness.verify(runningRow, ownIdForged)).isFalse();
                assertThatThrownBy(() ->
                        journal.move(runningRow, "failed", Map.of("proof", ownIdForged), () -> {}))
                        .isInstanceOf(ManagedAgentException.class);
                assertThat(journal.get("tenant", "actor", runningRow.operationId()).state()).isEqualTo("running");
            } finally {
                attemptB.end();
            }
            return true;
        });
        Thread.ofVirtual().name("git-witness-foreign").start(foreign);
        assertThat(foreign.get(10, TimeUnit.SECONDS)).isTrue();
    }

    @Test
    void reservesSwitchBranchIsolationSeparatelyAndFailsClosedWhenUnavailable() {
        when(supervisor.reserveSwitchBranch(ROOT)).thenReturn(domain);
        var attempt = witness.begin("op-switch", 1, "host", "boot");
        assertThat(attempt.reserveSwitchBranch(ROOT)).isEqualTo("unit");
        verify(supervisor).reserveSwitchBranch(ROOT);
        verify(supervisor, never()).reserve(any());
        attempt.end();

        when(supervisor.reserveSwitchBranch(ROOT)).thenReturn(null);
        var missing = witness.begin("op-switch-missing", 1, "host", "boot");
        assertThatThrownBy(() -> missing.reserveSwitchBranch(ROOT))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(503));
        missing.end();
    }
}
