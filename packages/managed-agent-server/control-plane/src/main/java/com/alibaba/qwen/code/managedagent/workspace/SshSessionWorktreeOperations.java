package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations.Source;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Runs bounded remote Git worktree operations over SSH bootstrap RPCs. */
final class SshSessionWorktreeOperations {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final SshWorkspaceService ssh;

    SshSessionWorktreeOperations(SshWorkspaceService ssh) {
        this.ssh = ssh;
    }

    String currentBranch(ContextBinding binding) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("cwdRelative", binding.getCwdRelative());
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-current-branch", payload);
        return result.get("branch") instanceof String branch && !branch.isBlank() ? branch : null;
    }

    Source source(ContextBinding binding, String baseRef) {
        return source(binding, baseRef, false);
    }

    Source source(ContextBinding binding, String baseRef, boolean preferRemoteRef) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("cwdRelative", binding.getCwdRelative());
        if (baseRef != null && !baseRef.isBlank()) {
            payload.put("baseRef", baseRef);
        }
        if (preferRemoteRef) {
            payload.put("preferRemoteRef", true);
        }
        Map<String, Object> result = ssh.bootstrapWorktree(binding, "worktree-source", payload);
        String repositoryRelative = requireString(result, "repositoryRelative");
        String offset = result.get("offset") instanceof String value ? value : ".";
        String commonDirectory = requireString(result, "commonDirectory");
        String commonIdentity = requireString(result, "commonIdentity");
        String commit = requireString(result, "commit");
        List<String> branches = result.get("branches") instanceof List<?> raw
                ? raw.stream().map(String::valueOf).toList() : List.of();
        return new Source(repositoryRelative, offset, commonDirectory, commonIdentity, commit, branches);
    }

    String prepare(Plan plan) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planMap(plan));
        Map<String, Object> result = ssh.bootstrapWorktree(
                SessionWorktreeStore.storageBinding(plan), "worktree-prepare", payload);
        return encodeIdentity(plan, result);
    }

    Optional<String> verifyExisting(Plan plan, String savedIdentity) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planMap(plan));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", savedIdentity);
        }
        Map<String, Object> result = ssh.bootstrapWorktree(
                SessionWorktreeStore.storageBinding(plan), "worktree-verify", payload);
        if (!Boolean.TRUE.equals(result.get("exists"))) {
            return Optional.empty();
        }
        return Optional.of(encodeIdentity(plan, result));
    }

    String cleanupBlocker(Plan plan, String savedIdentity) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planMap(plan));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", savedIdentity);
        }
        Map<String, Object> result = ssh.bootstrapWorktree(
                SessionWorktreeStore.storageBinding(plan), "worktree-cleanup-blocker", payload);
        return result.get("blocker") instanceof String blocker && !blocker.isBlank() ? blocker : null;
    }

    void cleanup(Plan plan, String savedIdentity) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("plan", planMap(plan));
        if (savedIdentity != null && !savedIdentity.isBlank()) {
            payload.put("savedIdentity", savedIdentity);
        }
        Map<String, Object> result = ssh.bootstrapWorktree(
                SessionWorktreeStore.storageBinding(plan), "worktree-cleanup", payload);
        if (!Boolean.TRUE.equals(result.get("removed"))) {
            String blocker = result.get("blocker") instanceof String text && !text.isBlank()
                    ? text : "worktree_cleanup_failed";
            throw SessionWorktreeOperations.error(blocker, "Remote Session worktree cleanup was refused.");
        }
    }

    private static Map<String, Object> planMap(Plan plan) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("worktreeId", plan.worktreeId());
        map.put("worktreeRoot", plan.worktreeRoot());
        map.put("cwdRelative", plan.cwdRelative());
        map.put("repositoryRelative", plan.repositoryRelative());
        map.put("sourceOffset", plan.sourceOffset());
        map.put("commonDirectory", plan.commonDirectory());
        map.put("commonIdentity", plan.commonIdentity());
        map.put("baseRef", plan.baseRef());
        map.put("baseCommit", plan.baseCommit());
        map.put("branch", plan.branch());
        return map;
    }

    private static String encodeIdentity(Plan plan, Map<String, Object> result) {
        String gitdir = requireString(result, "gitdir");
        if (!(result.get("target") instanceof Map<?, ?> target)) {
            throw new ManagedAgentException(409, "worktree_identity_conflict",
                    "Remote worktree did not report verified target identity.");
        }
        Map<String, Object> identity = new LinkedHashMap<>();
        identity.put("sshNodeId", plan.sshNodeId());
        identity.put("worktreeId", plan.worktreeId());
        identity.put("gitdir", gitdir);
        identity.put("branch", result.get("branch") instanceof String branch && !branch.isBlank()
                ? branch : plan.branch());
        identity.put("target", target);
        try {
            return JSON.writeValueAsString(identity);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Failed to encode remote worktree identity", failure);
        }
    }

    private static String requireString(Map<String, Object> map, String key) {
        if (map.get(key) instanceof String value && !value.isBlank()) {
            return value;
        }
        throw new ManagedAgentException(409, "worktree_git_unavailable",
                "Remote SSH worktree response omitted required field: " + key);
    }
}
