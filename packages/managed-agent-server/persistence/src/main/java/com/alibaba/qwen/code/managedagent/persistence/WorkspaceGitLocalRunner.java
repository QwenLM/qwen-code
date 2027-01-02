package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess.Target;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Completion;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Execution;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Host;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Plan;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutationsWire.unavailable;

/** Synchronous, claim-scoped authority. A different thread, replica or restarted JVM has no stop witness. */
public final class WorkspaceGitLocalRunner implements WorkspaceGitMutations.Runner {
    private static final ObjectMapper JSON = new ObjectMapper().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final String INDEX = "gitIndex";
    private static final String PLAN = "gitPlan";
    private static final String REFS = "gitRefs";
    private static final String SWITCH_BRANCH = "switchBranch";
    private static final Set<String> INDEX_WRITES = Set.of("stage", "unstage", "commit");
    public static final List<String> REF_WRITES = List.of("createBranch", "addRemote", "setRemote", "removeRemote");
    private final WorkspaceGitWitness supervisor;
    private final StorageIdentityReader identities;
    private final ThreadLocal<Claim> active = new ThreadLocal<>();

    private static final class Claim {
        final Execution start;
        final Target target;
        final WorkspaceGitWitness.Attempt attempt;
        String isolationId;
        Map<String, Object> input;
        Long commitTime;
        boolean runStarted;
        boolean rejected;

        Claim(Execution start, Target target, WorkspaceGitWitness.Attempt attempt) {
            this.attempt = attempt;
            this.start = start;
            this.target = target;
        }
    }

    public WorkspaceGitLocalRunner(WorkspaceGitWitness supervisor, StorageIdentityReader identities) {
        this.supervisor = supervisor;
        this.identities = identities;
    }

    @Override
    public Host host() {
        return new Host(supervisor.hostId(), supervisor.bootId());
    }

    @Override
    public Execution begin(String operationId, long generation, Host host, Target target) {
        require(ordinaryCheckout(target));
        var attempt = supervisor.begin(operationId, generation, host.hostId(), host.bootId());
        var start = new Execution(operationId, generation, attempt.executionId(), host, null);
        active.set(new Claim(start, target, attempt));
        return start;
    }

    @Override
    public void end(Execution start) {
        Claim claim = current(start);
        active.remove();
        claim.attempt.end();
    }

    private Claim current(Execution execution) {
        Claim claim = active.get();
        require(claim != null && claim.start.equals(new Execution(execution.operationId(), execution.generation(),
                execution.executionId(), execution.host(), null)));
        if (execution.isolationId() != null) {
            require(execution.isolationId().equals(claim.isolationId));
        }
        return claim;
    }

    @Override
    public Map<String, Object> inspect(Target target, Map<String, Object> input) {
        require(ordinaryCheckout(target) && input != null);
        boolean refs = input.equals(Map.of("operation", "refs"));
        require(refs || input.equals(Map.of("operation", "preview")));
        requireCapabilities(supervisor.capabilities(), refs);
        String operation = refs ? "refs" : "preview";
        var answer = read(target, refs ? REFS : INDEX, input);
        if (answer.equals(Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_unsupported")))) {
            throw WorkspaceGitProtocol.unsupported();
        }
        return Map.of("operation", operation, "data", success(answer, operation));
    }

    public static void requireCapabilities(byte[] bytes, boolean refs) {
        requireCapabilities(bytes, refs, false);
    }

    public static void requireCapabilities(byte[] bytes, boolean refs, boolean switchBranch) {
        var help = parse(bytes, 65536);
        var capabilities = object(help.get("capabilities"));
        require(Integer.valueOf(1).equals(help.get("protocolVersion"))
                && Integer.valueOf(1).equals(capabilities.get("workspaceGitIndex"))
                && Integer.valueOf(1).equals(capabilities.get("workspaceGitPlan")));
        if (refs || switchBranch) {
            require(Integer.valueOf(1).equals(capabilities.get("workspaceGitRefs"))
                    && Integer.valueOf(1).equals(capabilities.get("workspaceGitRefsPlan")));
        }
        if (switchBranch) {
            require(Integer.valueOf(1).equals(capabilities.get("workspaceGitSwitchPlan")));
        }
    }

    @Override
    public Plan prepare(Execution start, Path root, Map<String, Object> input) {
        Claim claim = current(start);
        String operation = input != null && input.get("operation") instanceof String value ? value : null;
        require(start.isolationId() == null && claim.target.root().equals(root) && !claim.rejected && claim.input == null
                && operation != null && (usesRefs(operation) || INDEX_WRITES.contains(operation)));
        boolean switchBranch = SWITCH_BRANCH.equals(operation);
        if (switchBranch) {
            // Do not probe an older worker's gitPlan prepare path for switchBranch without explicit support.
            requireCapabilities(supervisor.capabilities(), true, true);
        }
        claim.input = JSON.convertValue(input, new TypeReference<Map<String, Object>>() { });
        if ("commit".equals(operation)) {
            claim.commitTime = Instant.now().getEpochSecond();
        }
        var data = plan(claim, "prepare");
        require(data.size() == 3);
        var before = snapshot(data.get("before"));
        var intended = snapshot(data.get("intended"));
        // Once isolationId is journaled, notDispatched can no longer release the fence.
        requireCapabilities(supervisor.capabilities(), usesRefs(operation), switchBranch);
        claim.isolationId = claim.attempt.reserve(root);
        return new Plan(before, intended, claim.isolationId);
    }

    @Override
    public Completion run(Execution execution, Path root, Map<String, Object> input) {
        Claim claim = current(execution);
        require(execution.isolationId() != null && !claim.rejected && !claim.runStarted);
        claim.runStarted = true;
        require(claim.target.root().equals(root) && claim.input.equals(input));
        var payload = new HashMap<>(claim.input);
        if (claim.commitTime != null) {
            payload.put("commitTime", claim.commitTime);
        }
        String operation = (String) claim.input.get("operation");
        String key = usesRefs(operation) ? REFS : INDEX;
        byte[] request = request(claim.target, key, payload);
        var result = reply(claim.attempt.dispatch(claim.isolationId, request), key);
        // Even a worker conflict may follow partial effects. Only a closed success envelope is conclusive.
        return new Completion(false, Map.of("operation", operation, "data", success(result, operation)));
    }

    @Override
    public void cancel(Execution execution) {
        Claim claim = current(execution);
        require(!claim.runStarted);
        claim.attempt.cancel();
        claim.rejected = true;
    }

    @Override
    public Map<String, Object> proof(Execution execution) {
        Claim claim = current(execution);
        boolean rejected = execution.isolationId() == null;
        if (rejected) {
            require(!claim.runStarted && claim.rejected);
        } else {
            require(claim.attempt.sealed(execution.isolationId()));
        }
        return evidence(execution, rejected);
    }

    private static Map<String, Object> evidence(Execution execution, boolean rejected) {
        var proof = new HashMap<String, Object>();
        proof.put("operationId", execution.operationId());
        proof.put("generation", Math.toIntExact(execution.generation()));
        proof.put("executionId", execution.executionId());
        proof.put("hostId", execution.host().hostId());
        proof.put("bootId", execution.host().bootId());
        proof.put("kind", rejected ? "notDispatched" : "exited");
        if (!rejected) {
            proof.put("isolationId", execution.isolationId());
        }
        return Map.copyOf(proof);
    }

    @Override
    public Map<String, Object> actual(Execution execution, Path root, Map<String, Object> input) {
        Claim claim = current(execution);
        require(execution.isolationId() != null && claim.attempt.sealed(execution.isolationId())
                && claim.target.root().equals(root) && claim.input.equals(input));
        var data = plan(claim, "actual");
        require(data.size() == 2);
        return snapshot(data.get("actual"));
    }

    private Map<String, Object> plan(Claim claim, String phase) {
        var payload = new HashMap<String, Object>();
        payload.put("phase", phase);
        payload.put("input", claim.input);
        if (claim.commitTime != null) {
            payload.put("commitTime", claim.commitTime);
        }
        var data = success(read(claim.target, PLAN, payload), phase);
        require(Integer.valueOf(1).equals(data.get("v")));
        return data;
    }

    private Map<String, Object> read(Target target, String key, Map<String, Object> input) {
        byte[] bytes = supervisor.read(target.root(), request(target, key, input));
        return reply(bytes, key);
    }

    private byte[] request(Target target, String key, Map<String, Object> input) {
        try {
            Path root = target.root();
            var identity = verifiedIdentity(root, target.worktreeId());
            verifiedIdentity(root.resolve(".git"), target.commonId());
            var payload = new HashMap<>(input);
            payload.put("protocolVersion", 1);
            byte[] bytes = JSON.writeValueAsBytes(Map.of("protocolVersion", 1, "operation", "probe", "nodeId", "local-files",
                    "root", "/checkout", "cwdRelative", ".", "allowedRoots", List.of("/checkout"), "stateDirectory", "/tmp/state",
                    "localRootIdentity", Map.of("device", identity.device(), "inode", identity.inode()), key, payload));
            require(bytes.length <= 65536);
            return bytes;
        } catch (IOException error) {
            throw unavailable();
        }
    }

    private Identity verifiedIdentity(Path path, String expected) throws IOException {
        var current = identities.read(path);
        var legacy = identities.readLegacy(path);
        require(legacy.device().matches("[0-9]+") && legacy.inode().matches("[0-9]+")
                && current.inode().equals(legacy.inode())
                && current.hostId().equals(legacy.hostId())
                && current.birthTime().equals(legacy.birthTime())
                && (expected.equals(LocalStorageOwners.physicalKey(current))
                        || expected.equals(LocalStorageOwners.physicalKey(legacy))));
        return legacy;
    }

    private static Map<String, Object> reply(byte[] bytes, String key) {
        var envelope = parse(bytes, 2097152);
        require(envelope.size() == 3 && Integer.valueOf(1).equals(envelope.get("protocolVersion"))
                && Boolean.TRUE.equals(envelope.get("ok")));
        var result = object(envelope.get("result"));
        require(result.size() == 2 && result.get("qwenVersion") instanceof String version && !version.isBlank());
        var answer = object(result.get(key));
        require(Integer.valueOf(1).equals(answer.get("protocolVersion")));
        return answer;
    }

    private static Map<String, Object> success(Map<String, Object> reply, String operation) {
        require(reply.size() == 3 && operation.equals(reply.get("operation")));
        return object(reply.get("data"));
    }

    private static Map<String, Object> snapshot(Object value) {
        var snapshot = object(value);
        WorkspaceGitMutationsWire.checkActual(snapshot);
        return Map.copyOf(snapshot);
    }

    private static boolean usesRefs(String operation) {
        return REF_WRITES.contains(operation) || SWITCH_BRANCH.equals(operation);
    }

    private static boolean ordinaryCheckout(Target target) {
        if (target == null) {
            return false;
        }
        if (target.binding() == null) {
            return true;
        }
        String cwd = target.binding().getCwdRelative();
        return ".".equals(cwd) || WorkspaceGitProtocol.path(cwd);
    }

    private static Map<String, Object> parse(byte[] bytes, int limit) {
        require(bytes != null && bytes.length <= limit);
        try {
            Map<String, Object> result = JSON.readValue(bytes, new TypeReference<Map<String, Object>>() { });
            require(result != null);
            return result;
        } catch (IOException error) {
            throw unavailable();
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(Object value) {
        require(value instanceof Map<?, ?>);
        return (Map<String, Object>) value;
    }

    private static void require(boolean valid) {
        if (!valid) {
            throw unavailable();
        }
    }
}
