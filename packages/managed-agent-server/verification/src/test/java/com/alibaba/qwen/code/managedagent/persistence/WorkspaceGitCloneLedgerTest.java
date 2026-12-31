package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Claim;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Clearance;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Observation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionSystemException;
import org.springframework.transaction.support.DefaultTransactionStatus;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.fail;

class WorkspaceGitCloneLedgerTest {
    private static final Map<String, Object> START = Map.of("operation", "cloneStart", "requestId", "start",
            "name", " Project ", "url", "https://github.com/example/project.git");
    @TempDir Path temp;
    private WorkspaceGitClone service;
    private JdbcTemplate jdbc;
    private WorkspaceGitJournal journal;
    private WorkspaceGitCloneLedger ledger;
    private Map<String, Object> exit = Map.of();
    private boolean trusted;
    private String abortRequest;
    private boolean loseReply;
    private boolean interrupted;

    protected DataSource dataSource() {
        return new WorkspaceCreationStoreTest().dataSource();
    }

    @BeforeEach
    void setup() throws Exception {
        var fixture = WorkspaceGitCloneTest.fixture(temp, dataSource());
        service = new WorkspaceGitClone(fixture.store(fixture.guard), fixture.guard, (t, a) -> true);
        jdbc = fixture.jdbc;
        connect();
    }

    private void connect() {
        var manager = new DataSourceTransactionManager(jdbc.getDataSource()) {
            @Override protected void doCommit(DefaultTransactionStatus status) {
                if (abortRequest != null && jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_git_journal WHERE request_id = ?",
                        Integer.class, abortRequest) == 1) {
                    if ("start".equals(abortRequest) && !exit.isEmpty()) {
                        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace_git_journal", String.class)).isEqualTo("succeeded");
                        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt", String.class)).isEqualTo("COMPLETED");
                        assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access", String.class)).isEqualTo("OWNER");
                        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
                    }
                    abortRequest = null;
                    interrupted = true;
                    throw new TransactionSystemException("before commit");
                }
                boolean published = loseReply && !jdbc.queryForList("SELECT 1 FROM ma_workspace").isEmpty();
                super.doCommit(status);
                if (published) {
                    interrupted = true;
                    throw new TransactionSystemException("commit response lost");
                }
            }
        };
        manager.setRollbackOnCommitFailure(true);
        journal = new WorkspaceGitJournal(jdbc, manager, (entry, proof) -> trusted && proof.equals(exit));
        ledger = new WorkspaceGitCloneLedger(journal, "host", "boot", entry -> exit);
    }

    private String start() {
        return (String) service.handle("t", "a", START, ledger).get("jobId");
    }

    private Map<String, Object> control(String operation, String id, String request) {
        return service.handle("t", "a", Map.of("operation", operation, "jobId", id, "requestId", request), ledger);
    }

    private Entry job(String id) {
        return journal.get("t", "a", id);
    }

    @Test
    void rollbackAndReplayCoverReservationCancellationAndRetryLink() {
        abortRequest = "start";
        assertThatThrownBy(this::start).isInstanceOf(TransactionSystemException.class);
        assertThat(jdbc.queryForList("SELECT * FROM ma_request_receipt")).isEmpty();
        assertThat(journal.pending(10)).isEmpty();
        String id = start();
        assertThat(start()).isEqualTo(id);
        assertThat(job(id).operation()).isEqualTo("cloneStart");
        assertThat(journal.pending(10)).containsExactly(job(id));
        var changed = new HashMap<>(START);
        changed.put("name", "Project");
        assertThatThrownBy(() -> service.handle("t", "a", changed, ledger)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> ledger.get("t", "b", id)).isInstanceOf(ManagedAgentException.class);
        abortRequest = "cancel";
        assertThatThrownBy(() -> control("cloneCancel", id, "cancel")).isInstanceOf(TransactionSystemException.class);
        assertThat(job(id).state()).isEqualTo("queued");
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace_git_journal")).hasSize(1);
        assertThat(control("cloneCancel", id, "cancel")).isEqualTo(Map.of("state", "cancelled", "jobId", id));
        connect();
        assertThat(control("cloneCancel", id, "cancel")).containsEntry("jobId", id);
        abortRequest = "retry";
        assertThatThrownBy(() -> control("cloneRetry", id, "retry")).isInstanceOf(TransactionSystemException.class);
        assertThat(jdbc.queryForObject("SELECT result_operation_ref FROM ma_request_receipt", byte[].class)).isNull();
        var next = control("cloneRetry", id, "retry");
        assertThat(next).containsEntry("state", "queued").doesNotContainEntry("jobId", id);
        assertThat(control("cloneRetry", id, "retry")).isEqualTo(next);
        assertThatThrownBy(() -> control("cloneRetry", id, "other")).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> control("cloneCancel", (String) next.get("jobId"), "cancel")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForList("SELECT DISTINCT receipt_key FROM ma_request_receipt WHERE state='PENDING'")).hasSize(2);
        assertThat(jdbc.queryForList("SELECT operation_kind FROM ma_workspace_git_journal", String.class))
                .containsExactlyInAnyOrder("cloneStart", "cloneCancel", "cloneRetry");
    }

    private void bind(String id) {
        journal.move(job(id), "running", Map.of("isolationId", "domain"), () -> {});
    }

    private void exit(String id) {
        Entry entry = job(id);
        var facts = (Map<?, ?>) entry.data().get("evidence");
        exit = Map.of("operationId", id, "generation", 1, "executionId", facts.get("executionId"),
                "hostId", "host", "bootId", "boot", "kind", "exited", "isolationId", "domain");
        trusted = true;
    }

    @Test
    void cancellationWinsBeforeCompletionAndRetryRequiresDurableStop() {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            String head = WorkspaceGitCloneTest.checkout(root, url);
            assertThat(control("cloneCancel", id, "stop")).containsEntry("state", "cancelling");
            assertThat(cancelled.getAsBoolean()).isTrue();
            assertThatThrownBy(() -> control("cloneRetry", id, "retry")).isInstanceOf(ManagedAgentException.class);
            exit(id);
            return head;
        });
        assertThat(job(id).state()).isEqualTo("cancelled");
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        exit = Map.of();
        connect();
        assertThat(control("cloneRetry", id, "retry")).containsEntry("state", "queued");
    }

    @Test
    void untrustedExitBlocksEvenWithMatchingIdentity() {
        String id = start();
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            exit(id);
            trusted = false;
            throw new IllegalStateException("private");
        });
        assertThat(job(id).state()).isEqualTo("blocked");
        assertThat(job(id).data().toString()).doesNotContain("private", "stopVerified");
        assertThatThrownBy(() -> control("cloneRetry", id, "retry")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
    }

    @Test
    void rollbackAfterRegistrationDoesNotExposeWorkspace() {
        String id = start();
        publish(id, false);
        assertThat(interrupted).isTrue();
        assertThat(job(id).state()).isEqualTo("blocked");
        assertThat(jdbc.queryForList("SELECT * FROM ma_storage")).hasSize(1);
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM ma_workspace_access")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt", String.class)).isEqualTo("PENDING");
    }

    @Test
    void lostCommitReplyReconcilesFromJournalOnFreshAdapter() {
        String id = start();
        publish(id, true);
        assertThat(interrupted).isTrue();
        loseReply = false;
        exit = Map.of();
        connect();
        assertThat(job(id).state()).isEqualTo("succeeded");
        assertThat(start()).isEqualTo(id);
        service.execute("t", "a", id, ledger, (r, u, p, c) -> fail());
        String workspace = jdbc.queryForObject("SELECT workspace_id FROM ma_workspace WHERE state='ACTIVE'", String.class);
        assertThat(job(id).data()).containsEntry("result", Map.of("workspaceId", workspace));
        var facts = (Map<?, ?>) job(id).data().get("evidence");
        assertThat(facts.get("published")).isEqualTo(true);
        assertThat(facts.containsKey("head")).isFalse();
        assertThat(((Map<?, ?>) facts.get("proof")).get("kind")).isEqualTo("exited");
        assertThat(control("cloneCancel", id, "late")).isEqualTo(Map.of("jobId", id, "state", "succeeded",
                "workspaceId", workspace, "percent", 100));
        assertThat(jdbc.queryForObject("SELECT actor_id FROM ma_workspace_access WHERE role='OWNER'", String.class)).isEqualTo("a");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt", String.class)).isEqualTo("COMPLETED");
    }

    private static final Claim FIRST = new Claim(1, "first", "a".repeat(64));
    private static final Claim NEXT = new Claim(2, "next", "b".repeat(64));

    private CloneColdDrain provision() {
        var drain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()));
        assertThat(drain.acquire(new Clearance(new Claim(0, null, null), FIRST, "t", "a", Map.of()))).isTrue();
        return drain;
    }

    private Observation observed(String id, String physical) {
        Entry entry = job(id);
        var intent = (Map<?, ?>) entry.data().get("intent");
        return new Observation(entry.state(), entry.generation(), (String) intent.get("receiptKey"),
                (String) intent.get("parentId"), physical);
    }

    @Test
    void drainRollsBackCancellationOnInstanceReplayAndChecksExactPredecessor() {
        var drain = provision();
        String id = start();
        var jobs = Map.of(id, observed(id, null));
        for (Claim stale : new Claim[] {new Claim(1, "other", FIRST.digest()), new Claim(1, "first", NEXT.digest())}) {
            assertThatThrownBy(() -> drain.acquire(new Clearance(stale, NEXT, "t", "a", jobs)))
                    .isInstanceOf(IllegalStateException.class);
        }
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of())))
                .isInstanceOf(IllegalStateException.class);
        assertThat(drain.acquire(new Clearance(FIRST, new Claim(2, "first", NEXT.digest()), "t", "a", jobs))).isFalse();
        assertThat(job(id).state()).isEqualTo("queued");
        assertThat(jdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate", String.class)).isNull();
        assertThat(drain.acquire(new Clearance(FIRST, NEXT, "t", "a", jobs))).isTrue();
        assertThat(job(id).state()).isEqualTo("cancelled");
        assertThat(job(id).generation()).isZero();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt", String.class)).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate", String.class)).isNull();
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim ORDER BY generation", Long.class))
                .containsExactly(1L, 2L);
    }

    @Test
    void drainChecksRetryChainAndNeverInheritsQueue() {
        var drain = provision();
        String id = start();
        control("cloneCancel", id, "cancel");
        String retry = (String) control("cloneRetry", id, "retry").get("jobId");
        var jobs = Map.of(id, observed(id, null), retry, observed(retry, null));
        var clearance = new Clearance(FIRST, NEXT, "t", "a", jobs);
        jdbc.update("UPDATE ma_request_receipt SET result_operation_ref=NULL WHERE result_operation_ref IS NOT NULL");
        assertThatThrownBy(() -> drain.acquire(clearance)).isInstanceOf(IllegalStateException.class);
        jdbc.update("UPDATE ma_request_receipt SET result_operation_ref=? WHERE receipt_key=?",
                jobs.get(retry).receiptKey().getBytes(StandardCharsets.UTF_8), jobs.get(id).receiptKey());
        assertThat(drain.acquire(clearance)).isTrue();
        assertThat(job(retry).state()).isEqualTo("cancelled");
    }

    @Test
    void drainRefusesRunningCancellingAndBlockedBeyondSchedulerPage() {
        var drain = provision();
        var jobs = new HashMap<String, Observation>();
        for (int index = 0; index < 33; index++) {
            var request = new HashMap<>(START);
            request.put("requestId", "queue-" + index);
            String queued = (String) service.handle("t", "a", request, ledger).get("jobId");
            jobs.put(queued, observed(queued, null));
        }
        String id = start();
        ledger.claim(job(id), "execution", () -> {});
        for (String state : new String[] {"running", "cancelling", "blocked"}) {
            if (!"running".equals(state)) {
                ledger.move(job(id), state, Map.of());
            }
            jobs.put(id, observed(id, null));
            assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", jobs)))
                    .isInstanceOf(IllegalStateException.class);
            assertThat(job(id).state()).isEqualTo(state);
            assertThat(jdbc.queryForList("SELECT id FROM ma_workspace_git_journal WHERE state='queued'")).hasSize(33);
        }
    }

    @Test
    void drainRefusesUnpublishedStorageEvenWithAnEmptyManifest() {
        var drain = provision();
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id) VALUES ('t', 'created-orphan')");
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of())))
                .isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForList("SELECT storage_id FROM ma_storage", String.class)).containsExactly("created-orphan");
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(1L);
    }

    @Test
    void drainMatchesCommittedPublicationAfterLostReply() {
        var drain = provision();
        String id = start();
        publish(id, true);
        assertThat(job(id).state()).isEqualTo("succeeded");
        String physical = LocalStorageOwners.key(jdbc, "t", "created-" + observed(id, null).receiptKey());
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of(id, observed(id, "other")))))
                .isInstanceOf(IllegalStateException.class);
        assertThat(drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of(id, observed(id, physical))))).isTrue();
        assertThat(jdbc.queryForList("SELECT workspace_id FROM ma_workspace")).hasSize(1);
    }

    @Test
    void drainAcceptsNotDispatchedFailureAndRefusesRebootProof() {
        var drain = provision();
        String nd = startRequest("nd-proof");
        var ndEntry = failWithProof(nd, "notDispatched");
        ledger.settle(ndEntry, true);
        assertThat(job(nd).state()).isEqualTo("failed");
        assertThat(drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of(nd, observed(nd, null))))).isTrue();
        assertThat(job(nd).state()).isEqualTo("failed");

        String rb = startRequest("rb-proof");
        var rbEntry = failWithProof(rb, "reboot");
        ledger.settle(rbEntry, true);
        assertThat(job(rb).state()).isEqualTo("failed");
        assertThatThrownBy(() -> drain.acquire(new Clearance(NEXT,
                new Claim(3, "third", "c".repeat(64)), "t", "a", Map.of(nd, observed(nd, null), rb, observed(rb, null)))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("proof-kind:");
        assertThat(job(rb).state()).isEqualTo("failed");
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(2L);
    }

    @Test
    void drainRefusesPublishedFlagOrQueuedStateForNotDispatchedJob() {
        var drain = provision();
        String id = start();
        ledger.settle(failWithProof(id, "notDispatched"), true);
        String original = jdbc.queryForObject("SELECT data_json FROM ma_workspace_git_journal WHERE operation_id=?",
                String.class, id);
        jdbc.update("UPDATE ma_workspace_git_journal SET data_json=? WHERE operation_id=?",
                original.replace("\"evidence\":{", "\"evidence\":{\"published\":false,"), id);
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of(id, observed(id, null)))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("not-dispatched-proof:" + id);
        jdbc.update("UPDATE ma_workspace_git_journal SET state='queued', data_json=? WHERE operation_id=?", original, id);
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", Map.of(id, observed(id, null)))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("gen1-shape:" + id);
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(1L);
    }

    @Test
    void drainRefusesTamperedGen0EvidenceAndReceiptCountMismatch() {
        var drain = provision();
        String id = start();
        String original = jdbc.queryForObject("SELECT data_json FROM ma_workspace_git_journal WHERE operation_id=?",
                String.class, id);
        var jobs = Map.of(id, observed(id, null));
        jdbc.update("UPDATE ma_workspace_git_journal SET data_json=? WHERE operation_id=?",
                original.replace("\"evidence\":{}", "\"evidence\":\"invalid\""), id);
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", jobs)))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("outcome-evidence:" + id);
        jdbc.update("UPDATE ma_workspace_git_journal SET data_json=? WHERE operation_id=?",
                original.replace("\"evidence\":{}", "\"evidence\":{\"tamper\":1}"), id);
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", jobs)))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("gen0-shape:");
        jdbc.update("UPDATE ma_workspace_git_journal SET data_json=? WHERE operation_id=?", original, id);
        jdbc.update("DELETE FROM ma_request_receipt WHERE receipt_key=?", jobs.get(id).receiptKey());
        assertThatThrownBy(() -> drain.acquire(new Clearance(FIRST, NEXT, "t", "a", jobs)))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("job-count");
        assertThat(job(id).state()).isEqualTo("queued");
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(1L);
    }

    @Test
    void drainRejectsMalformedPredecessorsAndOver1024ManifestWithoutTouchingGate() {
        var freshDrain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()));
        assertThatThrownBy(() -> freshDrain.acquire(new Clearance(new Claim(0, "non-null", "a".repeat(64)),
                NEXT, "t", "a", Map.of()))).isInstanceOf(IllegalStateException.class).hasMessageContaining("predecessor-zero");
        var jobs = new HashMap<String, Observation>();
        var sample = new Observation("queued", 0, "r", "p", null);
        for (int index = 0; index < 1025; index++) {
            jobs.put("job-" + index, sample);
        }
        assertThatThrownBy(() -> new Clearance(FIRST, NEXT, "t", "a", jobs))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("clearance-limit");
        jobs.remove("job-0");
        assertThat(new Clearance(FIRST, NEXT, "t", "a", jobs).jobs()).hasSize(1024);
        var drain = provision();
        String id = start();
        assertThatThrownBy(() -> drain.acquire(new Clearance(new Claim(1, null, FIRST.digest()), NEXT, "t", "a",
                Map.of(id, observed(id, null))))).isInstanceOf(IllegalStateException.class).hasMessageContaining("predecessor-shape");
        assertThatThrownBy(() -> drain.acquire(new Clearance(new Claim(1, FIRST.instance(), null), NEXT, "t", "a",
                Map.of(id, observed(id, null))))).isInstanceOf(IllegalStateException.class).hasMessageContaining("predecessor-claim");
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(1L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isEqualTo(1L);
        assertThat(job(id).state()).isEqualTo("queued");
    }

    private String startRequest(String requestId) {
        return (String) service.handle("t", "a", Map.of("operation", "cloneStart", "requestId", requestId,
                "name", "Project", "url", "https://github.com/example/project.git"), ledger).get("jobId");
    }

    private Entry failWithProof(String id, String kind) {
        ledger.claim(job(id), "exec-" + kind, () -> {});
        var facts = (Map<?, ?>) job(id).data().get("evidence");
        var proof = new HashMap<String, Object>(Map.of("operationId", id, "generation", 1, "kind", kind,
                "hostId", facts.get("hostId"), "bootId", facts.get("bootId"), "executionId", facts.get("executionId")));
        if ("reboot".equals(kind)) {
            proof.put("observedBootId", "other-boot");
        }
        exit = proof;
        trusted = true;
        return job(id);
    }

    private void publish(String id, boolean lost) {
        service.execute("t", "a", id, ledger, (root, url, progress, cancelled) -> {
            bind(id);
            progress.accept(0);
            String head = WorkspaceGitCloneTest.checkout(root, url);
            progress.accept(75);
            progress.accept(100);
            assertThat(((Map<?, ?>) job(id).data().get("evidence")).get("percent")).isEqualTo(75);
            assertThat(jdbc.queryForList("SELECT * FROM ma_workspace")).isEmpty();
            exit(id);
            loseReply = lost;
            abortRequest = lost ? null : "start";
            return head;
        });
    }
}
