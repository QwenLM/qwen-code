package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceValues;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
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
        assertThatThrownBy(() -> journal.move(current, "running", Map.of("executionId", "other", "hostId", "host", "bootId", "boot"),
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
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

        var freshNd = journal.move(journal.admit("tenant", "actor", "third", "commit", HASH, HASH, INTENT, NONE),
                "running", START, NONE);
        var ndProof = new HashMap<>(proof(freshNd));
        ndProof.remove("isolationId");
        ndProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(freshNd, "failed",
                Map.of("proof", ndProof, "actual", snapshot(HEAD)), calls::incrementAndGet));

        var clone = journal.move(queuedJob("nd-clone"), "running", START, NONE);
        var cloneProof = new HashMap<>(proof(clone));
        cloneProof.remove("isolationId");
        cloneProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(clone, "succeeded", Map.of("proof", cloneProof), calls::incrementAndGet));

        var recorded = journal.move(journal.admit("tenant", "actor", "fourth", "commit", HASH, HASH, INTENT, NONE),
                "running", START, NONE);
        var recordedProof = new HashMap<>(proof(recorded));
        recordedProof.remove("isolationId");
        recordedProof.put("kind", "notDispatched");
        var stored = journal.move(recorded, "failed",
                Map.of("proof", recordedProof, "rejectedBefore", snapshot(HEAD), "rejectedIntended", snapshot(HEAD)), NONE);
        var storedFacts = (Map<?, ?>) stored.data().get("evidence");
        assertThat(storedFacts.get("rejectedBefore")).isEqualTo(snapshot(HEAD));
        assertThat(storedFacts.containsKey("before")).isFalse();

        var unpaired = journal.move(journal.admit("tenant", "actor", "fifth", "commit", HASH, HASH, INTENT, NONE),
                "running", START, NONE);
        var unpairedProof = new HashMap<>(proof(unpaired));
        unpairedProof.remove("isolationId");
        unpairedProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(unpaired, "failed",
                Map.of("proof", unpairedProof, "rejectedBefore", snapshot(HEAD)), calls::incrementAndGet));

        var extra = journal.move(journal.admit("tenant", "actor", "sixth", "commit", HASH, HASH, INTENT, NONE),
                "running", START, NONE);
        var extraProof = new HashMap<>(proof(extra));
        extraProof.remove("isolationId");
        extraProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(extra, "failed",
                Map.of("proof", extraProof, "rejectedBefore", snapshot(HEAD), "rejectedIntended", snapshot(HEAD),
                        "actual", snapshot(HEAD)), calls::incrementAndGet));

        var accepted = journal.move(journal.admit("tenant", "actor", "seventh", "commit", HASH, HASH, INTENT, NONE),
                "running", START, NONE);
        var acceptedThenRejected = journal.move(accepted, "running",
                Map.of("before", snapshot(HEAD), "intended", snapshot(HEAD)), NONE);
        var acceptedProof = new HashMap<>(proof(acceptedThenRejected));
        acceptedProof.remove("isolationId");
        acceptedProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(acceptedThenRejected, "failed",
                Map.of("proof", acceptedProof, "rejectedBefore", snapshot(HEAD), "rejectedIntended", snapshot(HEAD)),
                calls::incrementAndGet));

        var rejectedClone = journal.move(queuedJob("nd-rejected-clone"), "running", START, NONE);
        var rejectedCloneProof = new HashMap<>(proof(rejectedClone));
        rejectedCloneProof.remove("isolationId");
        rejectedCloneProof.put("kind", "notDispatched");
        reject(409, () -> journal.move(rejectedClone, "failed",
                Map.of("proof", rejectedCloneProof, "rejectedBefore", snapshot(HEAD), "rejectedIntended", snapshot(HEAD)),
                calls::incrementAndGet));

        assertThat(replica().get("tenant", "actor", clone.operationId()).state()).isEqualTo("running");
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
        assertThatThrownBy(() -> journal.move(cancelling, "succeeded", Map.of("proof", proof(cancelling), "published", true),
                calls::incrementAndGet)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> journal.move(cancelling, "cancelled", Map.of("proof", proof(cancelling), "published", true),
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

    private static void reject(int status, org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getStatus()).isEqualTo(status));
    }

    @Test
    void admitsHttpBoundaryFilePathAcrossLayers() {
        String s = "a".repeat(127);
        String path = (s + "/").repeat(7) + s + "😀";
        assertThat(path.codePointCount(0, path.length())).isEqualTo(1024);
        assertThat(path.length()).isEqualTo(1025);
        for (String operation : List.of("stage", "unstage")) {
            var intent = stageIntent(List.of(Map.of("path", path, "version", HASH)));
            var admitted = journal.admit("tenant", "actor", "emoji-" + operation, operation, HASH, HASH, intent, NONE);
            assertThat(admitted.state()).isEqualTo("pending");
            var over = stageIntent(List.of(Map.of("path", path + "x", "version", HASH)));
            reject(400, () -> journal.admit("tenant", "actor", "over-" + operation, operation, HASH, HASH, over, NONE));
        }
    }

    private static Map<String, Object> stageIntent(Object files) {
        var intent = new HashMap<String, Object>(INTENT);
        intent.remove("previewId");
        intent.put("previewId", HASH);
        intent.put("files", files);
        return intent;
    }

    @Test
    void matchesIndexDrivePrefixesWithoutRejectingOtherUnicodeNames() {
        for (String path : List.of("K:dir", "\u212A:dir", "\u017F:dir")) {
            var intent = stageIntent(List.of(Map.of("path", path, "version", HASH)));
            reject(400, () -> journal.admit("tenant", "actor", "bad", "stage", HASH, HASH, intent, NONE));
        }
        var accepted = stageIntent(List.of(Map.of("path", "\u0131:dir", "version", HASH)));
        assertThat(journal.admit("tenant", "actor", "ok", "stage", HASH, HASH, accepted, NONE).state()).isEqualTo("pending");
    }

    @Test
    void validatesAllWriteShapesAgainstCanonicalPathsAndLocators() {
        List<Map<String, Object>> locators = List.of(Map.of("sessionId", "session-1"),
                Map.of("workspaceId", "ws-1", "cwdRelative", "."),
                Map.of("workspaceId", "ws-1", "cwdRelative", "src/main"));
        for (String operation : List.of("stage", "unstage", "commit", "createBranch", "switchBranch",
                "addRemote", "setRemote", "removeRemote")) {
            boolean files = operation.equals("stage") || operation.equals("unstage");
            for (int li = 0; li < locators.size(); li++) {
                var intent = new HashMap<String, Object>(INTENT);
                intent.put("locator", locators.get(li));
                if (files) {
                    intent.put("files", List.of(Map.of("path", "src/a file.txt", "version", HASH)));
                } else if (!operation.equals("commit")) {
                    intent.remove("previewId");
                    intent.put("refsVersion", HASH);
                }
                String key = "ok-" + operation + "-" + li;
                var admitted = journal.admit("tenant", "actor", key, operation, HASH, HASH, intent, NONE);
                assertThat(admitted.state()).isEqualTo("pending");
            }
        }

        var base = stageIntent(List.of(Map.of("path", "ok.txt", "version", HASH)));
        for (String badPath : List.of("../.git/config", ".git/hooks/pre-commit", "/etc/passwd", "C:x", "a\\b",
                "a\uFFFD", "a\u202Eb", "x".repeat(1025), "", "sub/../ok.txt")) {
            var intent = new HashMap<>(base);
            intent.put("files", List.of(Map.of("path", badPath, "version", HASH)));
            reject(400, () -> journal.admit("tenant", "actor", "bad", "stage", HASH, HASH, intent, NONE));
        }
        List<Map<String, Object>> badFiles = List.of(Map.<String, Object>of("path", "ok.txt"),
                Map.<String, Object>of("path", "ok.txt", "version", HASH, "x", 1));
        for (Map<String, Object> badFile : badFiles) {
            var intent = new HashMap<>(base);
            intent.put("files", List.of(badFile));
            reject(400, () -> journal.admit("tenant", "actor", "bad", "stage", HASH, HASH, intent, NONE));
        }
        var emptyFiles = new HashMap<>(base);
        emptyFiles.put("files", List.of());
        reject(400, () -> journal.admit("tenant", "actor", "bad", "stage", HASH, HASH, emptyFiles, NONE));
        var manyFiles = new HashMap<>(base);
        manyFiles.put("files", java.util.Collections.nCopies(257, Map.of("path", "ok.txt", "version", HASH)));
        reject(400, () -> journal.admit("tenant", "actor", "bad", "stage", HASH, HASH, manyFiles, NONE));

        for (Object cwd : List.of("../../outside", "/abs", "a\\b", "", "./", "a/./b", "C:x", "x".repeat(1100))) {
            var intent = new HashMap<>(INTENT);
            intent.put("locator", Map.of("workspaceId", "ws-1", "cwdRelative", cwd));
            reject(400, () -> journal.admit("tenant", "actor", "bad", "commit", HASH, HASH, intent, NONE));
        }
        List<Map<String, Object>> badLocators = List.of(Map.<String, Object>of(), Map.<String, Object>of("workspaceId", "ws-1"),
                Map.<String, Object>of("sessionId", "s", "workspaceId", "w"),
                Map.<String, Object>of("sessionId", "s", "x", "y", "z", "q"));
        for (Map<String, Object> badLocator : badLocators) {
            var intent = new HashMap<>(INTENT);
            intent.put("locator", badLocator);
            reject(400, () -> journal.admit("tenant", "actor", "bad", "commit", HASH, HASH, intent, NONE));
        }
        var wrongVersionKey = new HashMap<>(INTENT);
        wrongVersionKey.put("refsVersion", HASH);
        reject(400, () -> journal.admit("tenant", "actor", "bad", "commit", HASH, HASH, wrongVersionKey, NONE));
        var commitWithFiles = stageIntent(List.of(Map.of("path", "ok.txt", "version", HASH)));
        reject(400, () -> journal.admit("tenant", "actor", "bad", "commit", HASH, HASH, commitWithFiles, NONE));
        reject(400, () -> journal.admit("tenant", "actor", "bad", "unknownOp", HASH, HASH, INTENT, NONE));
    }

    @Test
    void separatesInvalidArgumentsFromStateAndReplayConflicts() {
        reject(400, () -> journal.pending(0));
        reject(400, () -> journal.pending(257));
        reject(400, () -> journal.admit("tenant", "actor", "bad key", "commit", HASH, HASH, INTENT, NONE));
        reject(400, () -> journal.admit("tenant", "actor", "req", "commit", HASH, "bad", INTENT, NONE));
        reject(400, () -> journal.admit("tenant", "actor", "req", "commit", "bad target", HASH, INTENT, NONE));
        reject(400, () -> journal.admit("tenant", "actor", "req-null-op", null, HASH, HASH, INTENT, NONE));
        reject(400, () -> journal.admit("tenant", "actor", "req-null-intent", "commit", HASH, HASH, null, NONE));
        reject(400, () -> journal.admit("bad@tenant", "actor", "req-bad-tenant", "commit", HASH, HASH, INTENT, NONE));
        reject(400, () -> journal.admit("tenant\u0001", "actor", "req-bad-tenant2", "commit", HASH, HASH, INTENT, NONE));
        var spaceActor = journal.admit("tenant-a", "a b", "space-actor", "commit", HASH, HASH, INTENT, NONE);
        assertThat(spaceActor.actor()).isEqualTo("a b");
        var longUrl = cloneIntent("url-key");
        longUrl.put("url", "https://github.com/org/" + "r".repeat(100000));
        reject(400, () -> journal.admit("tenant", "actor", "long-url", "cloneStart", "scope", HASH, longUrl, NONE));
        var base = admit(journal, NONE);
        reject(409, () -> journal.admit("tenant", "actor", "request", "commit", HASH, "c".repeat(64), INTENT, NONE));
        reject(409, () -> journal.admit("tenant", "actor", "request", "stage", HASH, HASH, stageIntent(
                List.of(Map.of("path", "ok.txt", "version", HASH))), NONE));
        var run = running(base);
        reject(409, () -> journal.move(base, "running", START, NONE));
        var badProof = proof(run);
        badProof.put("extra", "field");
        reject(409, () -> journal.verifyStop(run, badProof));
        reject(409, () -> journal.move(run, "succeeded", Map.of("proof", badProof, "published", true), NONE));
    }

    @Test
    void pinsProgressSettlementAndProofShapeGuards() {
        var run = running(admit(journal, NONE));
        var calls = new AtomicInteger();
        var otherStart = Map.<String, Object>of("executionId", "other-exec", "hostId", "host", "bootId", "boot");
        reject(409, () -> journal.move(run, "running", otherStart, calls::incrementAndGet));
        var before = snapshot(HEAD);
        var after = snapshot(HASH);
        var badHead = snapshot("c".repeat(40));
        reject(409, () -> journal.move(run, "running", Map.of("before", badHead, "intended", after), NONE));
        var planned = journal.move(run, "running", Map.of("before", before, "intended", after), NONE);
        reject(409, () -> journal.move(planned, "running", Map.of("before", before, "intended", after), NONE));
        reject(409, () -> journal.move(planned, "running", Map.of("isolationId", "other-group"), NONE));
        reject(409, () -> journal.move(planned, "running", Map.of("percent", 5), NONE));

        var failedProof = proof(planned);
        var failed = journal.move(planned, "failed", Map.of("proof", failedProof, "actual", before), calls::incrementAndGet);
        assertThat(failed.state()).isEqualTo("failed");
        var planned2 = journal.move(running(admitOther("p2")), "running", Map.of("before", before, "intended", after), NONE);
        reject(409, () -> journal.move(planned2, "succeeded", Map.of("proof", proof(planned2), "actual", before), NONE));
        reject(409, () -> journal.move(planned2, "failed", Map.of("proof", proof(planned2), "actual", after), NONE));

        var queuedJob = journal.admit("tenant", "actor", "qjob", "cloneStart", "scope", HASH, cloneIntent("q"), NONE);
        var cancelled = journal.admit("tenant", "actor", "qcancel", "cloneCancel", queuedJob.operationId(), HASH,
                Map.of("sourceJobId", queuedJob.operationId()),
                () -> journal.move(queuedJob, "cancelled", Map.of(), NONE));
        assertThat(cancelled.state()).isEqualTo("succeeded");
        assertThat(journal.pending(8)).extracting(Entry::operationId).doesNotContain(cancelled.operationId());
        reject(409, () -> journal.move(cancelled, "running", START, calls::incrementAndGet));
        var qAfter = journal.get("tenant", "actor", queuedJob.operationId());
        assertThat(qAfter.state()).isEqualTo("cancelled");
        assertThat(qAfter.generation()).isZero();

        var job1 = running(journal.admit("tenant", "actor", "j1", "cloneStart", "scope", HASH, cloneIntent("k1"), NONE));
        var jProgress = journal.move(job1, "running", Map.of("percent", 36), NONE);
        for (Object percent : List.of(-1, 101, 36, 20)) {
            reject(409, () -> journal.move(jProgress, "running", Map.of("percent", percent), NONE));
        }
        var jNext = journal.move(jProgress, "running", Map.of("percent", 40), NONE);
        assertThat(((Map<?, ?>) jNext.data().get("evidence")).get("percent")).isEqualTo(40);

        var nonDispatchedRunning = journal.move(queuedJob("nd-job"), "running", START, NONE);
        var ndProof = proof(nonDispatchedRunning);
        ndProof.remove("isolationId");
        ndProof.put("kind", "notDispatched");
        ndProof.put("extra", "field");
        reject(409, () -> journal.verifyStop(nonDispatchedRunning, ndProof));
        var rebootExtra = proof(nonDispatchedRunning);
        rebootExtra.put("kind", "reboot");
        rebootExtra.remove("isolationId");
        rebootExtra.put("observedBootId", "next");
        rebootExtra.put("extra", "field");
        reject(409, () -> journal.verifyStop(nonDispatchedRunning, rebootExtra));
    }

    private Entry admitOther(String requestId) {
        return journal.admit("tenant", "actor", requestId, "commit", HASH, HASH, INTENT, NONE);
    }

    private Entry queuedJob(String requestId) {
        return journal.admit("tenant", "actor", requestId, "cloneStart", "scope", HASH, cloneIntent(requestId), NONE);
    }

    @Test
    void pinsRetrySourceTypeTargetAndFreshIdentityGuards() {
        var nonJob = admit(journal, NONE);
        var calls = new AtomicInteger();
        reject(409, () -> journal.admit("tenant", "actor", "c-nonjob", "cloneCancel", nonJob.operationId(), HASH,
                Map.of("sourceJobId", nonJob.operationId()), () -> {
                    throw new AssertionError("reserve must not run");
                }));
        var job = queuedJob("src-job");
        reject(400, () -> journal.admit("tenant", "actor", "retry-mismatch", "cloneRetry", HASH, HASH,
                Map.of("name", "test", "url", "https://github.com/org/repo", "receiptKey", "r2",
                        "registrationId", "g2", "parentId", PARENT, "sourceJobId", job.operationId()), calls::incrementAndGet));
        var badHexSource = cloneIntent("r3");
        badHexSource.put("sourceJobId", "ZZZ-not-hex");
        reject(400, () -> journal.admit("tenant", "actor", "bad-hex-source", "cloneRetry", "ZZZ-not-hex", HASH,
                badHexSource, calls::incrementAndGet));

        var failedJob = journal.move(journal.move(job, "running", START, NONE), "failed",
                Map.of("proof", notDispatchedProof(job.operationId())), NONE);
        assertThat(failedJob.state()).isEqualTo("failed");
        var failedRetryIntent = cloneIntent("fresh-key");
        failedRetryIntent.put("sourceJobId", failedJob.operationId());
        var retried = journal.admit("tenant", "actor", "retry-from-failed", "cloneRetry", failedJob.operationId(), HASH,
                failedRetryIntent, calls::incrementAndGet);
        assertThat(retried.state()).isEqualTo("queued");
        assertThat(calls).hasValue(1);

        var source = running(journal.admit("tenant", "actor", "src2", "cloneStart", "scope", HASH, cloneIntent("orig"), NONE));
        var cancelling = journal.move(source, "cancelling", Map.of(), NONE);
        var cancelled = journal.move(cancelling, "cancelled", Map.of("proof", proof(cancelling), "published", false), NONE);
        var reuseKey = new HashMap<>(cloneIntent("brand-new"));
        reuseKey.put("sourceJobId", cancelled.operationId());
        var origIntent = (Map<?, ?>) cancelled.data().get("intent");
        reuseKey.put("receiptKey", origIntent.get("receiptKey"));
        reject(409, () -> journal.admit("tenant", "actor", "reuse-key", "cloneRetry", cancelled.operationId(), HASH,
                reuseKey, calls::incrementAndGet));
        var reuseReg = new HashMap<>(cloneIntent("brand-new-2"));
        reuseReg.put("sourceJobId", cancelled.operationId());
        reuseReg.put("registrationId", origIntent.get("registrationId"));
        reject(409, () -> journal.admit("tenant", "actor", "reuse-reg", "cloneRetry", cancelled.operationId(), HASH,
                reuseReg, calls::incrementAndGet));
        assertThat(calls).hasValue(1);
    }

    @Test
    void rejectsAncestorIdentityReuseAcrossRetryChain() {
        var calls = new AtomicInteger();
        var a = journal.admit("tenant", "actor", "chain-a", "cloneStart", "scope", HASH, cloneIntent("K1"), NONE);
        var aFailed = failClone(a);
        var bIntent = cloneIntent("K2");
        bIntent.put("sourceJobId", aFailed.operationId());
        var b = journal.admit("tenant", "actor", "chain-b", "cloneRetry", aFailed.operationId(), HASH, bIntent, NONE);
        var bFailed = failClone(b);

        Map<String, Object> ancestorKey = new HashMap<>(cloneIntent("K3-fresh-key"));
        ancestorKey.put("receiptKey", ((Map<?, ?>) aFailed.data().get("intent")).get("receiptKey"));
        ancestorKey.put("sourceJobId", bFailed.operationId());
        reject(409, () -> journal.admit("tenant", "actor", "chain-c-ancestor-key", "cloneRetry",
                bFailed.operationId(), HASH, ancestorKey, calls::incrementAndGet));

        Map<String, Object> ancestorReg = new HashMap<>(cloneIntent("K3-other-key"));
        ancestorReg.put("registrationId", ((Map<?, ?>) aFailed.data().get("intent")).get("registrationId"));
        ancestorReg.put("sourceJobId", bFailed.operationId());
        reject(409, () -> journal.admit("tenant", "actor", "chain-c-ancestor-reg", "cloneRetry",
                bFailed.operationId(), HASH, ancestorReg, calls::incrementAndGet));

        Map<String, Object> fresh = new HashMap<>(cloneIntent("K3-truly-fresh"));
        fresh.put("sourceJobId", bFailed.operationId());
        var c = journal.admit("tenant", "actor", "chain-c-fresh", "cloneRetry", bFailed.operationId(), HASH,
                fresh, calls::incrementAndGet);
        assertThat(c.state()).isEqualTo("queued");
        assertThat(calls).hasValue(1);
    }

    private WorkspaceGitJournal.Entry failClone(WorkspaceGitJournal.Entry queued) {
        return journal.move(journal.move(queued, "running", START, NONE), "failed",
                Map.of("proof", notDispatchedProof(queued.operationId())), NONE);
    }

    @Test
    void boundsDerivedWorkspaceIdForCloneStartAndRetryReceipts() throws Exception {
        var calls = new AtomicInteger();
        String okKey = "k".repeat(118);
        var okJob = journal.admit("tenant", "actor", "ws-len-118", "cloneStart", "scope", HASH,
                cloneIntent(okKey), calls::incrementAndGet);
        assertThat(okJob.state()).isEqualTo("queued");
        assertThat(calls).hasValue(1);
        var claimed = journal.move(journal.move(okJob, "running", START, NONE), "running",
                Map.of("isolationId", "group"), NONE);
        var published = journal.move(claimed, "succeeded",
                Map.of("proof", proof(claimed), "published", true), NONE);
        assertThat(published.state()).isEqualTo("succeeded");
        Object wsId = ((Map<?, ?>) published.data().get("result")).get("workspaceId");
        assertThat(wsId).isEqualTo("workspace-" + okKey);
        assertThat(WorkspaceValues.isIdentifier((String) wsId)).isTrue();

        String tooLong = "k".repeat(119);
        reject(400, () -> journal.admit("tenant", "actor", "ws-len-119", "cloneStart", "scope", HASH,
                cloneIntent(tooLong), calls::incrementAndGet));
        assertThat(calls).hasValue(1);

        var source = failClone(journal.admit("tenant", "actor", "ws-retry-src", "cloneStart", "scope", HASH,
                cloneIntent("src-ws-key"), NONE));
        var retryIntent = cloneIntent(tooLong);
        retryIntent.put("sourceJobId", source.operationId());
        reject(400, () -> journal.admit("tenant", "actor", "ws-retry-119", "cloneRetry", source.operationId(), HASH,
                retryIntent, calls::incrementAndGet));
        assertThat(calls).hasValue(1);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_workspace_git_journal WHERE request_id IN ('ws-len-119','ws-retry-119')",
                Integer.class)).isZero();
    }

    private static Map<String, Object> notDispatchedProof(String operationId) {
        var proof = new HashMap<String, Object>(START);
        proof.put("operationId", operationId);
        proof.put("generation", 1);
        proof.put("kind", "notDispatched");
        return proof;
    }

    @Test
    void otherOperationFamiliesCannotConsumeCheckoutEvidenceOrRunEffects() {
        var effects = new AtomicInteger();
        var claimed = journal.move(admit(journal, NONE), "running", START, NONE);
        String id = claimed.operationId();
        var proof = notDispatchedProof(id);
        journal.verifyStop(claimed, proof);
        for (String operation : List.of("fetch", "pull", "switchLocalBranch", "setUpstream", "push", "createPr", "unknown")) {
            jdbc.update("UPDATE ma_workspace_git_journal SET operation_kind = ? WHERE operation_id = ?", operation, id);
            var store = replica();
            var entry = store.get("tenant", "actor", id);
            assertThat(entry.operation()).isEqualTo(operation);
            reject(409, () -> store.verifyStop(entry, proof));
            reject(409, () -> store.move(entry, "failed", Map.of("proof", proof), effects::incrementAndGet));
            reject(409, () -> store.move(entry, "blocked", Map.of(), effects::incrementAndGet));
            assertThat(journal.get("tenant", "actor", id)).isEqualTo(entry);
        }
        assertThat(effects).hasValue(0);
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
