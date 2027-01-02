package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess.Target;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutationsWire.conflict;
import static com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutationsWire.unavailable;

public final class WorkspaceGitMutations {
    public record Host(String hostId, String bootId) { }
    public record Execution(String operationId, long generation, String executionId, Host host, String isolationId) { }
    public record Plan(Map<String, Object> before, Map<String, Object> intended, String isolationId) { }
    public record Completion(boolean rejected, Map<String, Object> reply) { }

    /**
     * Trusted LOCAL adapter. Require matching worker capabilities on the selected worker, including reads:
     * workspaceGitIndex:1 and workspaceGitPlan (index), workspaceGitRefs:1 and workspaceGitRefsPlan (refs),
     * and workspaceGitSwitchPlan:1 (switchBranch).
     * Only input goes on the wire; bind root and cancellation out of band. Never retry.
     * inspect and run return the inner {operation, data} envelope without protocolVersion or outer worker keys;
     * inspect turns a worker workspace_git_unsupported error into ManagedAgentException(409, "workspace_git_unsupported").
     * begin opens a fresh thread-bound witness and returns its own execution ID without isolation; if begin
     * itself throws after creating a witness, it must clean that witness up before throwing. Never rebuild one
     * from the journal. On pre-dispatch rejection, call cancel on the same thread to make any later dispatch
     * impossible (for example Attempt.cancel()).
     * end closes the original attempt on the same thread after every begin, even on failure; it must not throw.
     * inspect and prepare are read-only and synchronous (no surviving writers). prepare reserves a fresh
     * empty isolation domain and predicts exact W3 snapshots: head OID and SHA-256 symbolicRef/index/files/refs/config.
     * Refuse if prediction is impossible. No process may start in that domain until run.
     * For commit, fix one commitTime per executionId and reuse it for prepare and actual (gitPlan top-level
     * commitTime, outside input) and run (input.commitTime inside the input object).
     * run revalidates version conditions at the write and returns the {operation, data} envelope. A runner may
     * return (true, empty map) only for an explicit refusal known to precede all effects. WorkspaceGitLocalRunner
     * throws on worker conflicts because they may follow partial effects. Throw on timeout, lost reply or uncertainty.
     * proof only reads current witness state to build W3 evidence authenticated independently by the journal
     * verifier: notDispatched for a cancelled attempt with null isolationId, otherwise exited for the complete,
     * sealed process tree. Never cancel inside proof. Observe actual state independently only after verification.
     */
    public interface Runner {
        Host host();
        Map<String, Object> inspect(Target target, Map<String, Object> input);
        Execution begin(String operationId, long generation, Host host, Target target);
        void cancel(Execution claim);
        void end(Execution claim);
        Plan prepare(Execution claim, Path root, Map<String, Object> input);
        Completion run(Execution execution, Path root, Map<String, Object> input);
        Map<String, Object> proof(Execution execution);
        Map<String, Object> actual(Execution execution, Path root, Map<String, Object> input);
    }

    private static final Runnable NO_EFFECT = () -> {};
    private final WorkspaceGitAccess access;
    private final WorkspaceGitFence fence;
    private final WorkspaceGitJournal journal;
    private final Runner runner;

    public WorkspaceGitMutations(WorkspaceGitAccess access, WorkspaceGitFence fence, WorkspaceGitJournal journal, Runner runner) {
        this.access = Objects.requireNonNull(access);
        this.fence = Objects.requireNonNull(fence);
        this.journal = Objects.requireNonNull(journal);
        this.runner = Objects.requireNonNull(runner);
    }

    public Map<String, Object> handle(String tenant, String actor, Map<String, Object> request) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw unavailable();
        }
        boolean beforeAdmission = true;
        try {
            var wire = new WorkspaceGitMutationsWire(request);
            Target target = access.resolve(tenant, actor, wire.locator, wire.operation);
            if (!wire.read() && !target.target().equals(wire.target)) {
                throw WorkspaceGitProtocol.invalidScope();
            }
            // The LOCAL supervisor can only mount a checkout with its own .git directory.
            if (target.binding().getCwdRelative().startsWith(".qwen-managed-worktrees/")) {
                throw WorkspaceGitProtocol.unsupported();
            }
            if (wire.read()) {
                var data = new HashMap<>(inspect(target, wire.operation));
                access.recheck(tenant, actor, wire.locator, wire.operation, target.target());
                data.put("target", target.target());
                return Map.of("operation", wire.operation, "data", Map.copyOf(data));
            }
            var intent = intent(wire, target);
            if (!journal.admitted(tenant, actor, wire.requestId)) {
                fence.checkIdle(target.binding(), target.physicalId());
            }
            beforeAdmission = false;
            var entry = journal.admit(tenant, actor, wire.requestId, wire.operation, wire.target,
                    DigestUtils.sha256Hex(wire.canonical), intent, NO_EFFECT);
            if (!tenant.equals(entry.tenant()) || !actor.equals(entry.actor()) || !intent.equals(entry.data().get("intent"))) {
                throw conflict();
            }
            if ("pending".equals(entry.state())) {
                entry = execute(entry, target, wire);
            }
            if (!"succeeded".equals(entry.state()) || !(entry.data().get("result") instanceof Map<?, ?> result)) {
                throw conflict();
            }
            return Map.of("operation", wire.operation, "data", Map.of("v", 1, "head", result.get("head")));
        } catch (ManagedAgentException error) {
            throw error;
        } catch (RuntimeBrokerException error) {
            if (beforeAdmission && error.isRetryable()) {
                throw error;
            }
            throw conflict();
        } catch (RuntimeException error) {
            throw unavailable();
        }
    }

    private static Map<String, Object> intent(WorkspaceGitMutationsWire wire, Target target) {
        Locator locator = wire.locator;
        var intent = new HashMap<String, Object>();
        intent.put("locator", locator.sessionId() != null ? Map.of("sessionId", locator.sessionId())
                : Map.of("workspaceId", locator.workspaceId(), "cwdRelative", locator.cwdRelative()));
        intent.put("physicalId", target.physicalId());
        intent.put("commonId", target.commonId());
        intent.put("worktreeId", target.worktreeId());
        intent.put("expectedHead", wire.input.get("expectedHead"));
        intent.put(wire.version, wire.input.get(wire.version));
        if (wire.input.containsKey("files")) {
            intent.put("files", wire.input.get("files"));
        }
        return intent;
    }

    private Map<String, Object> inspect(Target target, String operation) {
        Map<String, Object> reply;
        try {
            reply = runner.inspect(target, Map.of("operation", operation));
        } catch (RuntimeException error) {
            if (error instanceof ManagedAgentException failure && failure.getStatus() == 409
                    && "workspace_git_unsupported".equals(failure.getCode())) {
                throw WorkspaceGitProtocol.unsupported();
            }
            throw unavailable();
        }
        try {
            return WorkspaceGitMutationsWire.response(operation, reply);
        } catch (RuntimeException error) {
            throw unavailable();
        }
    }

    private Entry execute(Entry pending, Target target, WorkspaceGitMutationsWire wire) {
        Host host = runner.host();
        long generation = pending.generation() + 1;
        Execution start = runner.begin(pending.operationId(), generation, host, target);
        try {
            if (start == null || !pending.operationId().equals(start.operationId()) || generation != start.generation()
                    || host == null || !host.equals(start.host()) || start.isolationId() != null
                    || start.executionId() == null || !start.executionId().matches("[0-9a-f]{32}")) {
                throw unavailable();
            }
            var claim = new AtomicReference<Entry>();
            String fenceId = fence.acquire(target.binding(), target.physicalId(), target.commonId(), target.worktreeId(),
                    pending.operationId(), generation, ignored -> {
                        Entry started = journal.move(pending, "running", Map.of("executionId", start.executionId(),
                                "hostId", host.hostId(), "bootId", host.bootId()), NO_EFFECT);
                        if (started.generation() != generation) {
                            throw conflict();
                        }
                        claim.set(started);
                    });
            return dispatch(claim.get(), target, wire, start, fenceId);
        } finally {
            if (start != null) {
                runner.end(start);
            }
        }
    }

    private Entry dispatch(Entry current, Target target, WorkspaceGitMutationsWire wire, Execution start, String fenceId) {
        String tenant = current.tenant();
        String actor = current.actor();
        Runnable recheck = () -> access.recheckHeld(tenant, actor, wire.locator, wire.operation,
                target.target(), start.operationId(), start.generation(), fenceId);
        Plan rejected = null;
        Plan plan;
        try {
            recheck.run();
            wire.checkVersion(inspect(target, wire.family));
            plan = runner.prepare(start, target.root(), wire.input);
            rejected = plan;
            wire.checkPlan(plan);
            current = journal.move(current, "running", Map.of("before", plan.before(), "intended", plan.intended()), NO_EFFECT);
            rejected = null;
            recheck.run();
        } catch (RuntimeException rejection) {
            return reject(current, start, target, fenceId, rejected);
        }
        var execution = new Execution(start.operationId(), start.generation(), start.executionId(), start.host(), plan.isolationId());
        current = journal.move(current, "running", Map.of("isolationId", execution.isolationId()), NO_EFFECT);
        Map<String, Object> observations = Map.of();
        boolean success;
        try {
            Completion completion = runner.run(execution, target.root(), wire.input);
            var proof = verified(current, execution, "exited");
            recheck.run();
            var actual = Map.copyOf(runner.actual(execution, target.root(), wire.input));
            WorkspaceGitMutationsWire.checkActual(actual);
            observations = Map.of("proof", proof, "actual", actual);
            recheck.run();
            success = !completion.rejected();
            var facts = (Map<?, ?>) current.data().get("evidence");
            if (!actual.equals(facts.get(success ? "intended" : "before"))
                    || (success ? !actual.get("head").equals(WorkspaceGitMutationsWire.response(wire.operation,
                            completion.reply()).get("head")) : !completion.reply().isEmpty())) {
                throw conflict();
            }
        } catch (RuntimeException uncertain) {
            journal.move(current, "blocked", observations, NO_EFFECT);
            throw conflict();
        }
        return settle(current, fenceId, target, success ? "succeeded" : "failed", observations);
    }

    private Entry reject(Entry current, Execution start, Target target, String fenceId, Plan planned) {
        Map<String, Object> proof;
        try {
            runner.cancel(start);
            proof = verified(current, start, "notDispatched");
        } catch (RuntimeException uncertain) {
            journal.move(current, "blocked", Map.of(), NO_EFFECT);
            throw conflict();
        }
        var evidence = new HashMap<String, Object>();
        evidence.put("proof", proof);
        // Reuse the rejected plan as diagnostics only when the journal can store it: the settle below runs
        // inside the fence-release transaction, so an unstorable snapshot would roll back the release.
        if (planned != null && storable(planned.before()) && storable(planned.intended())) {
            evidence.put("rejectedBefore", planned.before());
            evidence.put("rejectedIntended", planned.intended());
        }
        return settle(current, fenceId, target, "failed", evidence);
    }

    private static boolean storable(Map<String, Object> snapshot) {
        if (snapshot == null) {
            return false;
        }
        try {
            WorkspaceGitMutationsWire.checkActual(snapshot);
            return true;
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    private Map<String, Object> verified(Entry entry, Execution execution, String kind) {
        var proof = Map.copyOf(runner.proof(execution));
        if (!kind.equals(proof.get("kind"))) {
            throw conflict();
        }
        journal.verifyStop(entry, proof);
        return proof;
    }

    private Entry settle(Entry current, String fenceId, Target target, String state, Map<String, Object> evidence) {
        var result = new AtomicReference<Entry>();
        fence.release(target.binding(), target.physicalId(), target.commonId(), target.worktreeId(), current.operationId(),
                current.generation(), fenceId, () -> result.set(journal.move(current, state, evidence, NO_EFFECT)));
        return result.get();
    }
}
