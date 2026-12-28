package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

import java.util.Map;
import java.util.function.Function;

public final class WorkspaceGitCloneLedger {
    private final WorkspaceGitJournal journal;
    private final String hostId;
    private final String bootId;
    private final Function<Entry, Map<String, Object>> stopProof;

    public WorkspaceGitCloneLedger(WorkspaceGitJournal journal, String hostId, String bootId,
            Function<Entry, Map<String, Object>> stopProof) {
        this.journal = journal;
        this.hostId = hostId;
        this.bootId = bootId;
        this.stopProof = stopProof;
    }

    Entry admit(String tenant, String actor, Map<String, Object> request, Map<String, Object> intent, Runnable reserve) {
        String operation = (String) request.get("operation");
        boolean start = "cloneStart".equals(operation);
        String target = start ? ManagedSchemaKeys.key("workspace-create", tenant, actor) : (String) request.get("jobId");
        String digest = start ? ManagedSchemaKeys.key("workspace-git/1", operation, (String) request.get("name"),
                (String) request.get("url")) : ManagedSchemaKeys.key("workspace-git/1", operation, target);
        return journal.admit(tenant, actor, (String) request.get("requestId"), operation, target, digest, intent, reserve);
    }

    Entry get(String tenant, String actor, String jobId) {
        Entry entry = journal.get(tenant, actor, jobId);
        if (!entry.cloneJob()) {
            throw new ManagedAgentException(404, "clone_not_found", "Clone not found.");
        }
        return entry;
    }

    Entry claim(Entry job, String execution, Runnable check) {
        return journal.move(job, "running", Map.of("executionId", execution, "hostId", hostId, "bootId", bootId), check);
    }

    void move(Entry job, String state, Map<String, Object> evidence) {
        journal.move(job, state, evidence, () -> {});
    }

    Map<String, Object> verified(Entry job) {
        try {
            var proof = Map.copyOf(stopProof.apply(job));
            if (!proof.isEmpty()) {
                journal.verifyStop(job, proof);
            }
            return proof;
        } catch (RuntimeException unavailable) {
            return Map.of();
        }
    }

    void publish(Entry job, Map<String, Object> proof, Runnable publish) {
        if (!"exited".equals(proof.get("kind"))) {
            throw new ManagedAgentException(409, "clone_unavailable", "Clone unavailable.");
        }
        journal.move(job, "succeeded", Map.of("proof", proof, "published", true), publish);
    }

    void settle(Entry job, boolean failed) {
        boolean cancelling = "cancelling".equals(job.state());
        if (!cancelling && !"running".equals(job.state())) {
            return;
        }
        var proof = verified(job);
        if (proof.isEmpty() || !cancelling && !failed) {
            move(job, "blocked", Map.of());
            return;
        }
        move(job, cancelling ? "cancelled" : "failed", "notDispatched".equals(proof.get("kind"))
                ? Map.of("proof", proof) : Map.of("proof", proof, "published", false));
    }
}
