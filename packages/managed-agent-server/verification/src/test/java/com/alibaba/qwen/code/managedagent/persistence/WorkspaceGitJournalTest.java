package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceGitJournalTest {
    private static final String HASH = "a".repeat(64);
    private static final String HEAD = "b".repeat(40);
    private static final String BIRTH = "2026-10-15T00:00:00.123456789Z";
    private static final String ROOT = LocalStorageOwners.physicalKey(new Identity("/root", HASH, "123", "45", BIRTH));
    private static final String COMMON = LocalStorageOwners.physicalKey(new Identity("/root/.git", HASH, "123", "46", BIRTH));
    private static final String PARENT = LocalStorageOwners.physicalKey(new Identity("/parent", HASH, "b".repeat(32), "1", BIRTH));
    private static final Map<String, Object> INTENT = Map.of("locator", Map.of("sessionId", "session"),
            "physicalId", ROOT, "commonId", COMMON, "worktreeId", ROOT, "expectedHead", HEAD, "previewId", HASH);
    private static final Map<String, Object> START = Map.of("executionId", "execution", "hostId", "host", "bootId", "boot");
    private static final Runnable NONE = () -> {};
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private WorkspaceGitJournal journal;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:w3-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        journal = replica();
    }

    private WorkspaceGitJournal replica() {
        return new WorkspaceGitJournal(jdbc, manager, (entry, proof) -> true);
    }

    private Entry admit(WorkspaceGitJournal store, Runnable reserve) {
        return store.admit("tenant", "actor", "request", "commit", HASH, HASH, INTENT, reserve);
    }

    private Entry running(Entry entry) {
        var claimed = journal.move(entry, "running", START, NONE);
        return journal.move(claimed, "running", Map.of("isolationId", "group"), NONE);
    }

    private Map<String, Object> proof(Entry entry) {
        var proof = new HashMap<>(START);
        proof.put("operationId", entry.operationId());
        proof.put("generation", entry.generation());
        proof.put("kind", "exited");
        proof.put("isolationId", "group");
        return proof;
    }

    private Map<String, Object> snapshot(String head) {
        return Map.of("head", head, "index", HASH, "refs", HASH, "symbolicRef", HASH, "files", HASH, "config", HASH);
    }

    @Test
    void competingReplicasReserveOnceAndBindActorDigestOperationAndTarget() throws Exception {
        var calls = new AtomicInteger();
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var first = pool.submit(() -> {
                barrier.await(5, TimeUnit.SECONDS);
                return admit(replica(), calls::incrementAndGet);
            });
            barrier.await(5, TimeUnit.SECONDS);
            var entry = admit(journal, calls::incrementAndGet);
            assertThat(first.get(10, TimeUnit.SECONDS)).isEqualTo(entry);
            assertThat(entry.operationId()).matches("[a-f0-9]{32}");
            assertThat(entry.generation()).isZero();
            assertThat(journal.pending(1)).containsExactly(entry);
            assertThatThrownBy(() -> journal.get("tenant", "other", entry.operationId())).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> journal.get("other", "actor", entry.operationId())).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> WorkspaceMaintenanceRecovery.kind(jdbc, null, entry.operationId())).isInstanceOf(RuntimeBrokerException.class);
        }
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "request", "commit", HASH, "c".repeat(64), INTENT,
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "request", "commit", "other", HASH, INTENT,
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "request", "cloneStart", HASH, HASH, cloneIntent("one"),
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).hasValue(1);
    }

    @Test
    void acceptsOnlyCanonicalLocalReferencesAndOnlyForPhysicalFields() {
        assertThat(admit(journal, NONE).data()).containsEntry("intent", INTENT);
        var clone = cloneIntent("one");
        assertThat(journal.admit("tenant", "actor", "start", "cloneStart", HASH, HASH, clone, NONE).data())
                .containsEntry("intent", clone);
        for (String key : new String[]{"physicalId", "commonId", "worktreeId", "parentId"}) {
            boolean parent = key.equals("parentId");
            var intent = new HashMap<>(parent ? clone : INTENT);
            for (String invalid : new String[]{"plain", "a|b", ROOT.replace("%2F", "%2f"), ROOT.replace("64:", "63:"),
                    ROOT.replace("%2F1", "%2F2"), ROOT.replace("local-storage", "other-storage"),
                    ROOT.replace("123", "abc"), ROOT.replace("2026", "0000"), ROOT + "|1:x"}) {
                intent.put(key, invalid);
                assertThatThrownBy(() -> journal.admit("tenant", "actor", "invalid", parent ? "cloneStart" : "commit",
                        HASH, HASH, intent, NONE)).isInstanceOf(ManagedAgentException.class);
            }
        }
        clone.put("registrationId", PARENT);
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "bad", "cloneStart", HASH, HASH, clone, NONE))
                .isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void pendingWrapsWithoutStarvingTheTailOrChasingNewAdmissions() {
        var entries = new TransactionTemplate(manager).execute(status -> {
            var batch = new ArrayList<Entry>();
            for (int i = 0; i < 257; i++) {
                batch.add(journal.admit("tenant", "actor", "key-" + i, "commit", HASH, HASH, INTENT, NONE));
            }
            return batch;
        });
        assertThat(journal.pending(256)).containsExactlyElementsOf(entries.subList(0, 256));
        var added = admit(journal, NONE);
        assertThat(journal.pending(256)).containsExactly(entries.getLast());
        assertThat(journal.pending(256)).containsExactlyElementsOf(entries.subList(0, 256));
        assertThat(journal.pending(256)).containsExactly(entries.getLast(), added);
        assertThatThrownBy(() -> journal.pending(257)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.pending(0)).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void reservationAndClaimJoinCallerTransactionAndRollbackTogether() {
        assertThatThrownBy(() -> admit(journal, () -> { throw new IllegalStateException(); })).isInstanceOf(IllegalStateException.class);
        assertThat(journal.pending(2)).isEmpty();
        Entry entry = admit(journal, NONE);
        new TransactionTemplate(manager).executeWithoutResult(status -> {
            running(entry);
            status.setRollbackOnly();
        });
        assertThat(admit(replica(), NONE)).isEqualTo(entry);
        assertThatThrownBy(() -> journal.move(entry, "running", START, () -> {
            jdbc.update("DELETE FROM ma_workspace_git_journal");
            throw new IllegalStateException();
        })).isInstanceOf(IllegalStateException.class);
        assertThat(journal.pending(2)).containsExactly(entry);
    }

    @Test
    void storesCanonicalEvidenceAndReplaysOnlyUniqueOutcome() {
        var pending = admit(journal, NONE);
        var run = running(pending);
        var after = snapshot(HASH);
        var current = journal.move(run, "running", Map.of("before", snapshot(HEAD), "intended", after), NONE);
        var calls = new AtomicInteger();
        assertThatThrownBy(() -> journal.move(pending, "running", START, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.move(run, "running", START, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThat(current.generation()).isOne();
        var evidence = Map.<String, Object>of("actual", after, "proof", proof(current));
        assertThatThrownBy(() -> journal.move(current, "failed", evidence, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        var done = replica().move(current, "succeeded", evidence, calls::incrementAndGet);
        assertThat(done.data()).containsEntry("result", Map.of("head", HASH));
        assertThat(admit(replica(), calls::incrementAndGet)).isEqualTo(done);
        assertThatThrownBy(() -> journal.move(current, "succeeded", evidence, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).hasValue(1);
        assertThat(jdbc.queryForObject("SELECT data_json FROM ma_workspace_git_journal", String.class))
                .startsWith("{\"evidence\":{\"actual\":{\"config\":").contains("executionId", "hostId", "bootId", "isolationId", "before", "intended");
        assertThat(journal.pending(1)).isEmpty();
    }

    @Test
    void nonDispatchCanOnlyProveFailureBeforeIsolationIsRecorded() {
        var claimed = journal.move(admit(journal, NONE), "running", START, NONE);
        var rejected = proof(claimed);
        rejected.remove("isolationId");
        rejected.put("kind", "notDispatched");
        var evidence = Map.<String, Object>of("proof", rejected);
        var calls = new AtomicInteger();
        assertThatThrownBy(() -> journal.move(claimed, "succeeded", evidence, calls::incrementAndGet))
                .isInstanceOf(ManagedAgentException.class);
        var failed = journal.move(claimed, "failed", evidence, calls::incrementAndGet);
        assertThat(admit(replica(), calls::incrementAndGet)).isEqualTo(failed);

        var run = running(journal.admit("tenant", "actor", "second", "commit", HASH, HASH, INTENT, NONE));
        rejected.put("operationId", run.operationId());
        assertThatThrownBy(() -> journal.verifyStop(run, rejected)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.move(run, "failed", evidence, calls::incrementAndGet))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(replica().pending(1)).containsExactly(run);
        assertThat(calls).hasValue(1);
    }

    @Test
    void rejectsUntrustedAndUnboundProofEvenWhenShapeMatches() {
        var run = running(admit(journal, NONE));
        var untrusted = new WorkspaceGitJournal(jdbc, manager, (entry, proof) -> false);
        assertThatThrownBy(() -> untrusted.verifyStop(run, proof(run))).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.verifyStop(run, Map.of("pid", 42, "aborted", true))).isInstanceOf(ManagedAgentException.class);
        for (String key : proof(run).keySet()) {
            var wrong = proof(run);
            wrong.put(key, "other");
            assertThatThrownBy(() -> journal.verifyStop(run, wrong)).isInstanceOf(ManagedAgentException.class);
        }
        var reboot = proof(run);
        reboot.remove("isolationId");
        reboot.put("kind", "reboot");
        reboot.put("observedBootId", "boot");
        assertThatThrownBy(() -> journal.verifyStop(run, reboot)).isInstanceOf(ManagedAgentException.class);
        reboot.put("observedBootId", "next");
        journal.verifyStop(run, reboot);
        assertThat(admit(replica(), NONE)).isEqualTo(run);
    }

    @Test
    void ambiguousResultRemainsBlockedAcrossRestartWithoutRetryOrLateCompletion() {
        var run = running(admit(journal, NONE));
        var same = snapshot(HEAD);
        var entry = journal.move(run, "running", Map.of("before", same, "intended", same), NONE);
        var evidence = Map.<String, Object>of("actual", same, "proof", proof(entry));
        var calls = new AtomicInteger();
        for (String state : new String[]{"failed", "succeeded"}) {
            assertThatThrownBy(() -> journal.move(entry, state, evidence, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        }
        var blocked = journal.move(entry, "blocked", evidence, NONE);
        assertThat(((Map<?, ?>) blocked.data().get("evidence")).get("actual")).isEqualTo(same);
        assertThat(admit(replica(), calls::incrementAndGet)).isEqualTo(blocked);
        assertThat(journal.pending(2)).isEmpty();
        assertThatThrownBy(() -> journal.move(blocked, "running", START, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.move(entry, "failed", evidence, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).hasValue(0);
    }

    private Map<String, Object> cloneIntent(String key) {
        return new HashMap<>(Map.of("name", "test", "url", "https://github.com/org/repo", "receiptKey", key,
                "registrationId", "registration-" + key, "parentId", PARENT));
    }

    @Test
    void cancelBeatsPublicationAndOnlyOneNewReservationMayFollowStoppedJob() {
        var job = journal.admit("tenant", "actor", "start", "cloneStart", "scope", HASH, cloneIntent("one"), NONE);
        assertThat(journal.admit("tenant", "actor", "start", "cloneStart", "scope", HASH, cloneIntent("random"), NONE)).isEqualTo(job);
        var run = journal.move(running(job), "running", Map.of("percent", 36), NONE);
        var id = job.operationId();
        var retry = cloneIntent("two");
        retry.put("sourceJobId", id);
        var calls = new AtomicInteger();
        journal.admit("tenant", "actor", "cancel", "cloneCancel", id, HASH, Map.of("sourceJobId", id),
                () -> journal.move(run, "cancelling", Map.of(), NONE));
        var cancelling = journal.get("tenant", "actor", id);
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "retry", "cloneRetry", id, HASH, retry,
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.move(run, "succeeded", Map.of("proof", proof(run), "published", true),
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        journal.move(cancelling, "cancelled", Map.of("proof", proof(cancelling), "published", false), NONE);
        var next = journal.admit("tenant", "actor", "retry", "cloneRetry", id, HASH, retry, calls::incrementAndGet);
        assertThat(next.operationId()).isNotEqualTo(id);
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "another", "cloneRetry", id, HASH, retry,
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        var active = running(next);
        var done = journal.move(active, "succeeded", Map.of("proof", proof(active), "published", true), calls::incrementAndGet);
        assertThat(done.data()).containsEntry("result", Map.of("workspaceId", "workspace-two"));
        assertThat(calls).hasValue(2);
    }

    @Test
    void missingStopProofCannotEnableCloneRetryOnAnotherReplica() {
        var job = journal.admit("tenant", "actor", "start", "cloneStart", "scope", HASH, cloneIntent("one"), NONE);
        var run = running(job);
        var calls = new AtomicInteger();
        assertThatThrownBy(() -> journal.move(run, "failed", Map.of("published", false), calls::incrementAndGet))
                .isInstanceOf(ManagedAgentException.class);
        var blocked = journal.move(run, "blocked", Map.of(), NONE);
        var retry = cloneIntent("two");
        retry.put("sourceJobId", job.operationId());
        assertThatThrownBy(() -> replica().admit("tenant", "actor", "retry", "cloneRetry", job.operationId(), HASH,
                retry, calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThat(replica().get("tenant", "actor", job.operationId())).isEqualTo(blocked);
        assertThat(journal.pending(1)).isEmpty();
        assertThat(calls).hasValue(0);
    }

    @Test
    void noRawDiagnosticsOrSecretsCrossTheAuditBoundary() {
        var intent = new HashMap<>(INTENT);
        intent.put("message", "secret");
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "request", "commit", HASH, HASH, intent, NONE))
                .isInstanceOf(ManagedAgentException.class).hasMessageNotContaining("secret");
        var clone = cloneIntent("key");
        clone.put("url", "https://secret@github.com/org/repo");
        assertThatThrownBy(() -> journal.admit("tenant", "actor", "request", "cloneStart", "scope", HASH, clone, NONE))
                .isInstanceOf(ManagedAgentException.class);
        var run = running(admit(journal, NONE));
        assertThatThrownBy(() -> journal.move(run, "running", Map.of("stderr", "secret"), NONE)).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT data_json FROM ma_workspace_git_journal", String.class)).doesNotContain("secret");
    }
}
