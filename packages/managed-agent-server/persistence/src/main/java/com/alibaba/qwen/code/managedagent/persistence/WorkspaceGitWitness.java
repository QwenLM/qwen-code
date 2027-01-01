package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;

import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;

/** Thread-bound witness whose Attempt executionId is minted internally, never accepted from callers. */
public final class WorkspaceGitWitness {
    private final LocalGitSupervisor supervisor;
    private final ThreadLocal<Attempt> active = new ThreadLocal<>();

    public WorkspaceGitWitness(LocalGitSupervisor supervisor) {
        this.supervisor = supervisor;
    }

    String hostId() {
        return supervisor.hostId();
    }

    String bootId() {
        return supervisor.bootId();
    }

    byte[] read(Path checkout, byte[] request) {
        return supervisor.read(checkout, request);
    }

    byte[] capabilities() {
        return supervisor.capabilities();
    }

    /** Pair with end() in an outer try/finally on this thread that immediately follows begin and covers the claim commit. */
    Attempt begin(String operationId, long generation, String host, String boot) {
        if (active.get() != null || !hostId().equals(host) || !bootId().equals(boot)
                || operationId == null || generation <= 0 || generation > Integer.MAX_VALUE) {
            throw unavailable();
        }
        String executionId = UUID.randomUUID().toString().replace("-", "");
        var attempt = new Attempt(operationId, generation, executionId, host, boot);
        active.set(attempt);
        return attempt;
    }

    final class Attempt {
        private final String executionId;
        private final Map<String, Object> identity;
        private LocalGitSupervisor.Domain domain;
        private boolean dispatched;
        private boolean cancelled;

        private Attempt(String operationId, long generation, String executionId, String host, String boot) {
            this.executionId = executionId;
            identity = Map.of("operationId", operationId, "generation", Math.toIntExact(generation),
                    "executionId", executionId, "hostId", host, "bootId", boot);
        }

        String executionId() {
            return executionId;
        }

        String reserve(Path root) {
            return reserve(root, false);
        }

        String reserveSwitchBranch(Path root) {
            return reserve(root, true);
        }

        private String reserve(Path root, boolean switchBranch) {
            if (active.get() != this || cancelled || domain != null) {
                throw unavailable();
            }
            LocalGitSupervisor.Domain reserved = switchBranch
                    ? supervisor.reserveSwitchBranch(root)
                    : supervisor.reserve(root);
            if (reserved == null) {
                throw unavailable();
            }
            domain = reserved;
            return domain.id();
        }

        byte[] dispatch(String isolationId, byte[] request) {
            if (active.get() != this || cancelled || dispatched || domain == null || !domain.id().equals(isolationId)) {
                throw unavailable();
            }
            dispatched = true;
            return domain.dispatch(request);
        }

        void cancel() {
            if (active.get() != this || dispatched) {
                throw unavailable();
            }
            cancelled = true;
        }

        boolean sealed(String id) {
            return active.get() == this && dispatched && domain.id().equals(id) && domain.sealed();
        }

        void end() {
            if (active.get() != this) {
                throw unavailable();
            }
            active.remove();
            if (domain != null) {
                domain.close();
            }
        }
    }

    public boolean verify(Entry entry, Map<String, Object> proof) {
        Attempt attempt = active.get();
        if (attempt == null || entry == null || entry.data() == null || proof == null || !entry.checkoutWrite()
                || !"running".equals(entry.state()) || !(entry.data().get("evidence") instanceof Map<?, ?> facts)) {
            return false;
        }
        var identity = attempt.identity;
        if (!identity.get("operationId").equals(entry.operationId()) || (int) identity.get("generation") != entry.generation()
                || !identity.get("hostId").equals(facts.get("hostId")) || !identity.get("bootId").equals(facts.get("bootId"))
                || !identity.get("executionId").equals(facts.get("executionId")) || !proof.entrySet().containsAll(identity.entrySet())) {
            return false;
        }
        if (attempt.cancelled) {
            return !attempt.dispatched && !facts.containsKey("isolationId") && proof.size() == 6
                    && "notDispatched".equals(proof.get("kind"));
        }
        return facts.get("isolationId") instanceof String id && id.equals(proof.get("isolationId"))
                && proof.size() == 7 && "exited".equals(proof.get("kind")) && attempt.sealed(id);
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "workspace_git_unavailable", "Git operation unavailable.");
    }
}
