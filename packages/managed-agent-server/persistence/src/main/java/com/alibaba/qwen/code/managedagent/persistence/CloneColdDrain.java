package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitClone.Reservation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;

import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Internal bridge for a dedicated, independently frozen Clone catalog. */
public final class CloneColdDrain {
    private static final int LIMIT = 1024;
    private final CloneOwnership ownership;

    public record Claim(long generation, String instance, String digest) {}

    public record Observation(String state, long generation, String receiptKey, String parentId, String physicalId) {}

    public record Clearance(Claim previous, Claim successor, String tenant, String actor, Map<String, Observation> jobs) {
        public Clearance {
            require(jobs.size() <= LIMIT, "clearance-limit");
            jobs = Map.copyOf(jobs);
        }
    }

    public CloneColdDrain(JdbcTemplate jdbc, DataSourceTransactionManager manager) {
        ownership = new CloneOwnership(jdbc, manager);
    }

    public boolean acquire(Clearance clearance) {
        Claim next = clearance.successor();
        return ownership.consume(next.generation(), next.instance(), next.digest(), clearance);
    }

    static void reconcile(JdbcTemplate jdbc, PlatformTransactionManager manager, long generation, Clearance clearance) {
        Claim previous = clearance.previous();
        require(previous.generation() == generation && (generation == 0 || previous.instance() != null),
                "predecessor-shape");
        if (generation == 0) {
            require(previous.equals(new Claim(0, null, null)) && clearance.jobs().isEmpty()
                    && jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class) == 0, "predecessor-zero");
        } else {
            require(previous.digest() != null && previous.digest().matches("[0-9a-f]{64}") && Boolean.TRUE.equals(jdbc.queryForObject(
                    "SELECT instance_id, inventory_digest FROM ma_clone_claim WHERE generation=? FOR UPDATE",
                    (row, index) -> Arrays.equals(row.getBytes(1), ManagedSchemaKeys.identity(previous.instance()))
                            && previous.digest().equals(row.getString(2)), generation)), "predecessor-claim");
        }
        var journal = new WorkspaceGitJournal(jdbc, manager, (entry, proof) -> false);
        var jobs = journal.lockCloneJobs(LIMIT + 1);
        require(jobs.size() == clearance.jobs().size() && jobs.size() == jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_request_receipt WHERE operation='CLONE_WORKSPACE'", Long.class), "job-count");
        var receipts = new HashSet<String>();
        record Retry(String receipt, Reservation source) {}
        var retries = new HashMap<String, Retry>();
        var registrations = new HashSet<String>();
        int published = 0;
        for (Entry job : jobs) {
            require(job.tenant().equals(clearance.tenant()) && job.actor().equals(clearance.actor()),
                    "job-tenant:" + job.operationId());
            Observation observed = clearance.jobs().get(job.operationId());
            Reservation reservation = WorkspaceGitClone.reservation(job);
            require(observed != null && job.state().equals(observed.state()) && job.generation() == observed.generation()
                    && reservation.parentId().equals(observed.parentId()) && reservation.receiptKey().equals(observed.receiptKey())
                    && receipts.add(observed.receiptKey()) && registrations.add(reservation.registrationId()),
                    "manifest:" + job.operationId());
            String source = (String) ((Map<?, ?>) job.data().get("intent")).get("sourceJobId");
            require(Objects.equals(source, jdbc.queryForObject(
                    "SELECT retry_of FROM ma_workspace_git_journal WHERE operation_id=?", String.class, job.operationId())),
                    "retry-of:" + job.operationId());
            if ("cloneRetry".equals(job.operation())) {
                Retry retry = retries.remove(source);
                require(retry != null && reservation.receiptKey().equals(retry.receipt())
                        && reservation.name().equals(retry.source().name()) && reservation.url().equals(retry.source().url()),
                        "retry-link:" + job.operationId());
            }
            var receipt = receipt(jdbc, reservation);
            if (receipt.resultOperationKey() != null) {
                require(Set.of("cancelled", "failed").contains(job.state()), "retry-source-state:" + job.operationId());
                retries.put(job.operationId(), new Retry(receipt.resultOperationKey(), reservation));
            }
            boolean success = "succeeded".equals(job.state());
            require((success ? "COMPLETED" : "PENDING").equals(receipt.state()), "receipt-state:" + job.operationId());
            if (success) {
                verifyPublication(jdbc, reservation, observed);
                published++;
            } else {
                require(observed.physicalId() == null && Set.of("queued", "cancelled", "failed").contains(job.state()),
                        "non-published-state:" + job.operationId());
            }
            verifyOutcome(job, reservation, success);
        }
        require(retries.isEmpty() && jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Long.class) == published
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Long.class) == published
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Long.class) == published
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Long.class) == published, "catalog-counts");
        for (Entry job : jobs) {
            if ("queued".equals(job.state())) {
                journal.move(job, "cancelled", Map.of(), () -> {});
            }
        }
    }

    private static ManagedReceipts.Receipt receipt(JdbcTemplate jdbc, Reservation reservation) {
        byte[] owner = ManagedWorkspaceRegistry.actorKey(reservation.tenant(), reservation.actor());
        var receipt = ManagedReceipts.find(jdbc, ReceiptNamespace.WORKSPACE_CREATE, reservation.tenant(),
                ReceiptScope.ACTOR, ManagedReceipts.actorScope(owner), reservation.key(), true);
        require(receipt != null && "CLONE_WORKSPACE".equals(receipt.operation()) && Arrays.equals(owner, receipt.actorKey())
                && reservation.digest().equals(receipt.requestDigest()) && reservation.details().equals(
                        WorkspaceCreationRoots.details(receipt.resultJson(), reservation.receiptKey())),
                "receipt:" + reservation.registrationId());
        return receipt;
    }

    private static void verifyOutcome(Entry job, Reservation reservation, boolean success) {
        var data = job.data();
        require(data.get("evidence") instanceof Map<?, ?>, "outcome-evidence:" + job.operationId());
        var facts = (Map<?, ?>) data.get("evidence");
        if (job.generation() == 0) {
            require(Set.of("queued", "cancelled").contains(job.state()) && facts.isEmpty() && data.size() == 2,
                    "gen0-shape:" + job.operationId());
            return;
        }
        require(job.generation() == 1 && !"queued".equals(job.state()) && data.size() == 3, "gen1-shape:" + job.operationId());
        var proof = (Map<?, ?>) facts.get("proof");
        WorkspaceGitJournal.checkProofShape(job, proof);
        if ("notDispatched".equals(proof.get("kind"))) {
            require(!success && !facts.containsKey("published"), "not-dispatched-proof:" + job.operationId());
        } else {
            require("exited".equals(proof.get("kind")) && Boolean.valueOf(success).equals(facts.get("published")),
                    "proof-kind:" + job.operationId());
        }
        require(success ? Map.of("workspaceId", reservation.details().workspaceId()).equals(data.get("result"))
                : job.state().equals(data.get("error")), "outcome-result:" + job.operationId());
    }

    private static void verifyPublication(JdbcTemplate jdbc, Reservation reservation, Observation observed) {
        var details = reservation.details();
        String physical = LocalStorageOwners.key(jdbc, reservation.tenant(), details.storageId(), true);
        require(physical.equals(observed.physicalId()) && jdbc.queryForList(
                "SELECT s.registration_json FROM ma_storage s JOIN ma_storage_owner o ON o.physical_id=s.physical_id"
                        + " AND o.tenant_id=s.tenant_id AND o.storage_id=s.storage_id"
                        + " JOIN ma_workspace w ON w.tenant_id=s.tenant_id AND w.storage_id=s.storage_id"
                        + " JOIN ma_workspace_access a ON a.tenant_id=w.tenant_id AND a.workspace_id=w.workspace_id"
                        + " WHERE s.tenant_id=? AND s.storage_id=? AND s.registration_state='REGISTERED'"
                        + " AND s.registration_revision=1 AND s.fence_operation_id IS NULL"
                        + " AND o.mount_completed_operation_id=? AND o.mount_operation_id IS NULL"
                        + " AND o.mount_state='READY' AND o.mount_revision=1 AND o.member_count=0"
                        + " AND o.holder_id IS NULL AND o.binding_id IS NULL AND o.runtime_generation IS NULL"
                        + " AND o.runtime_session_id IS NULL AND o.maintenance_id IS NULL AND o.maintenance_generation IS NULL"
                        + " AND w.workspace_id=? AND w.state='ACTIVE' AND a.actor_id=? AND a.role='OWNER' FOR UPDATE",
                String.class, reservation.tenant(), details.storageId(), reservation.registrationId(),
                details.workspaceId(), reservation.actor()).equals(List.of(
                        "{\"schemaVersion\":1,\"operationId\":\"" + reservation.registrationId() + "\"}")),
                "publication:" + details.storageId());
    }

    private static void require(boolean condition, String reason) {
        if (!condition) {
            throw new IllegalStateException("Clone reconciliation failed: " + reason);
        }
    }
}
