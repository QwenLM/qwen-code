package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations.Source;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Component
public class SshSessionWorktreeOperations {
    static final int MAX_IDENTITY_JSON_BYTES = 65_535;
    private static final Set<String> TARGET_IDENTITY_KEYS = Set.of(
            "device", "inode", "birthTime", "canonicalPath");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Set<String> VERIFY_REFUSALS = Set.of(
            "worktree_identity_conflict",
            "worktree_layout_unsupported",
            "worktree_registration_incomplete",
            "worktree_config_unsupported",
            "worktree_source_private",
            "worktree_unsupported");
    private final SshWorkspaceService ssh;

    public SshSessionWorktreeOperations(SshWorkspaceService ssh) {
        this.ssh = ssh;
    }

    public String currentBranch(ContextBinding binding) {
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-current-branch",
                Map.of("cwdRelative", binding.getCwdRelative()));
        Object branch = result.get("branch");
        return branch instanceof String text && !text.isBlank() ? text : null;
    }

    public Source source(ContextBinding binding, String baseRef) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("cwdRelative", binding.getCwdRelative());
        if (baseRef != null && !baseRef.isBlank()) {
            payload.put("baseRef", baseRef);
        }
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-source", payload);
        String repositoryRelative = requireString(result, "repositoryRelative");
        String offset = requireString(result, "offset");
        String commonDirectory = requireString(result, "commonDirectory");
        String commonIdentity = requireString(result, "commonIdentity");
        String commit = requireString(result, "commit");
        List<String> branches = stringList(result.get("branches"));
        return new Source(repositoryRelative, offset, commonDirectory, commonIdentity, commit, branches);
    }

    public String prepare(ContextBinding binding, Plan plan, String operationId, long generation,
            String execution) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planPayload(plan));
        payload.put("step", stepPayload(operationId, generation, execution));
        Map<String, Object> result;
        try {
            result = ssh.bootstrapWorktree(binding, "worktree-prepare", payload);
        } catch (RuntimeBrokerException error) {
            throw outcomeUnknown(error);
        }
        return encodeIdentity(result);
    }

    public String verifyExisting(ContextBinding binding, Plan plan) {
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-verify",
                Map.of("plan", planPayload(plan)));
        if (!Boolean.TRUE.equals(result.get("exists"))) {
            return null;
        }
        return encodeIdentity(result);
    }

    /** Verifies a READY checkout against its saved identity; refusals block use. */
    public String verify(ContextBinding binding, Plan plan, String savedIdentity) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planPayload(plan));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", parseJsonObject(savedIdentity));
        }
        Map<String, Object> result;
        try {
            result = ssh.bootstrapWorktree(binding, "worktree-verify", payload);
        } catch (RuntimeBrokerException error) {
            if (!error.isRetryable() && error.getCode() != null
                    && VERIFY_REFUSALS.contains(error.getCode())) {
                // Only confirmed, deterministic refusals (for example an
                // identity conflict after the target was replaced) may persist
                // BLOCKED. Operational failures such as git timeouts, spawn
                // errors, output overflow or unreadable config stay retryable
                // exceptions like transport failures.
                throw SessionWorktreeOperations.error(error.getCode(),
                        "The remote Session worktree cannot be used.");
            }
            throw error;
        }
        if (!Boolean.TRUE.equals(result.get("exists"))) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Remote Session worktree is missing or was replaced.");
        }
        return encodeIdentity(result);
    }

    /** Asks the remote node for a stop proof bound to the given step. */
    public Map<String, Object> stopProof(ContextBinding binding, Plan plan, String operationId,
            long generation, String execution) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planPayload(plan));
        payload.put("step", stepPayload(operationId, generation, execution));
        return ssh.bootstrapWorktree(binding, "worktree-stop-proof", payload);
    }

    public String cleanupBlocker(ContextBinding binding, Plan plan, String savedIdentity) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planPayload(plan));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", parseJsonObject(savedIdentity));
        }
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-cleanup-blocker", payload);
        Object blocker = result.get("blocker");
        return blocker instanceof String text && !text.isBlank() ? text : null;
    }

    public void cleanup(ContextBinding binding, Plan plan, String savedIdentity, String operationId,
            long generation, String execution) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planPayload(plan));
        payload.put("step", stepPayload(operationId, generation, execution));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", parseJsonObject(savedIdentity));
        }
        Map<String, Object> result;
        try {
            result = ssh.bootstrapWorktree(binding, "worktree-cleanup", payload);
        } catch (RuntimeBrokerException error) {
            throw outcomeUnknown(error);
        }
        if (Boolean.FALSE.equals(result.get("removed"))) {
            Object blocker = result.get("blocker");
            String code = blocker instanceof String text && !text.isBlank() ? text : "worktree_git_failed";
            throw SessionWorktreeOperations.error(code, "Remote Session worktree could not be cleaned up.");
        }
    }

    private static Map<String, Object> stepPayload(String operationId, long generation, String execution) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("operationId", operationId);
        value.put("generation", generation);
        value.put("execution", execution);
        return value;
    }

    private static RuntimeException outcomeUnknown(RuntimeBrokerException error) {
        if ("ssh_runtime_outcome_unknown".equals(error.getCode())
                || "ssh_runtime_protocol_invalid".equals(error.getCode())) {
            return new ChildWorkspaceException(ChildWorkspaceException.STOP_UNVERIFIED, false,
                    "The SSH worktree operation outcome is unknown; its maintenance hold is retained.", error);
        }
        return error;
    }

    private static Map<String, Object> planPayload(Plan plan) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("worktreeId", plan.worktreeId());
        value.put("worktreeRoot", plan.worktreeRoot());
        value.put("cwdRelative", plan.cwdRelative());
        value.put("repositoryRelative", plan.repositoryRelative());
        value.put("sourceOffset", plan.sourceOffset());
        value.put("commonDirectory", plan.commonDirectory());
        value.put("commonIdentity", plan.commonIdentity());
        value.put("baseCommit", plan.baseCommit());
        value.put("branch", plan.branch());
        if (plan.baseRef() != null) {
            value.put("baseRef", plan.baseRef());
        }
        return value;
    }

    private static String encodeIdentity(Map<String, Object> result) {
        Object gitdir = result.get("gitdir");
        Object target = result.get("target");
        if (!(gitdir instanceof String gitdirText) || gitdirText.isBlank() || !(target instanceof Map<?, ?> targetMap)) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Remote SSH worktree identity response is incomplete.");
        }
        Map<String, Object> validatedTarget = validateTargetIdentity(targetMap);
        Map<String, Object> identity = new LinkedHashMap<>();
        identity.put("gitdir", gitdirText);
        if (result.get("branch") instanceof String branch && !branch.isBlank()) {
            identity.put("branch", branch);
        }
        identity.put("target", validatedTarget);
        try {
            String encoded = JSON.writeValueAsString(identity);
            if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_IDENTITY_JSON_BYTES) {
                throw SessionWorktreeOperations.error("worktree_identity_conflict",
                        "Remote SSH worktree identity exceeds maximum size.");
            }
            return encoded;
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not encode SSH worktree identity", error);
        }
    }

    private static Map<String, Object> validateTargetIdentity(Map<?, ?> raw) {
        Map<String, Object> validated = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : raw.entrySet()) {
            if (!(entry.getKey() instanceof String key) || !TARGET_IDENTITY_KEYS.contains(key)) {
                throw SessionWorktreeOperations.error("worktree_identity_conflict",
                        "Remote SSH worktree target identity contains unexpected field.");
            }
            Object value = entry.getValue();
            if (value != null && !(value instanceof String)) {
                throw SessionWorktreeOperations.error("worktree_identity_conflict",
                        "Remote SSH worktree target identity field must be a string.");
            }
            validated.put(key, value);
        }
        if (!(validated.get("device") instanceof String device) || device.isBlank()
                || !(validated.get("inode") instanceof String inode) || inode.isBlank()) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Remote SSH worktree target identity is incomplete.");
        }
        return validated;
    }

    private static Object parseJsonObject(String raw) {
        try {
            return JSON.readValue(raw, Map.class);
        } catch (JsonProcessingException error) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Saved SSH worktree identity is invalid.");
        }
    }

    private static String requireString(Map<String, Object> map, String key) {
        Object value = map.get(key);
        if (!(value instanceof String text) || text.isBlank()) {
            throw SessionWorktreeOperations.error("worktree_git_failed",
                    "Remote SSH worktree response missing field: " + key);
        }
        return text;
    }

    private static List<String> stringList(Object raw) {
        if (!(raw instanceof List<?> items)) {
            return List.of();
        }
        List<String> result = new ArrayList<>(items.size());
        for (Object item : items) {
            if (item instanceof String text && !text.isBlank()) {
                result.add(text);
            }
        }
        return List.copyOf(result);
    }
}
