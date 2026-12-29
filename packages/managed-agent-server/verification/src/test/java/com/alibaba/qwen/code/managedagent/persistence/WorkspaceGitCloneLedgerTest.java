package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionSystemException;
import org.springframework.transaction.support.DefaultTransactionStatus;

import javax.sql.DataSource;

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
