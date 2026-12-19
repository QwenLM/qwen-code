package com.alibaba.qwen.code.managedagent.adapters.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

public final class LocalWorktreeFiles implements WorktreeFiles {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Override
    public String verify(Plan plan, String savedIdentity) {
        if (plan.isSsh()) {
            return verifyRemoteIdentity(plan, savedIdentity);
        }
        return SessionWorktreeGit.verify(plan, savedIdentity);
    }

    @Override
    public void requireRoot(Plan plan) {
        if (plan.isSsh()) {
            if (plan.root() == null || plan.root().isBlank()
                    || plan.rootIdentity() == null || plan.rootIdentity().isBlank()) {
                throw new ManagedAgentException(409, "worktree_identity_conflict",
                        "Remote SSH worktree root identity is missing.");
            }
            return;
        }
        SessionWorktreeGit.requireRoot(plan);
    }

    @Override
    public String currentBranch(String verifiedIdentity) {
        if (verifiedIdentity != null && verifiedIdentity.startsWith("{")) {
            try {
                JsonNode node = JSON.readTree(verifiedIdentity);
                if (node.has("sshNodeId")) {
                    String branch = node.path("branch").asText("");
                    return branch.isBlank() ? null : branch;
                }
            } catch (IOException ignored) {
                return null;
            }
        }
        return SessionWorktreeGit.currentBranch(verifiedIdentity);
    }

    @Override
    public String identity(Path path) {
        return SessionWorktreeGit.identity(path);
    }

    @Override
    public Map<String, String> reattest(Plan plan, String savedIdentity, String volumeUuid) {
        return SessionWorktreeGit.reattest(plan, savedIdentity, volumeUuid);
    }

    @Override
    public boolean exists(Plan plan) {
        if (plan.isSsh()) {
            return false;
        }
        return Files.exists(Path.of(plan.root()).resolve(plan.worktreeRoot()));
    }

    private static String verifyRemoteIdentity(Plan plan, String savedIdentity) {
        if (savedIdentity == null || savedIdentity.isBlank()) {
            throw new ManagedAgentException(409, "worktree_identity_conflict",
                    "Remote worktree identity is missing.");
        }
        try {
            JsonNode node = JSON.readTree(savedIdentity);
            String recordedNode = node.path("sshNodeId").asText("");
            String worktreeId = node.path("worktreeId").asText("");
            String gitdir = node.path("gitdir").asText("");
            if (!plan.sshNodeId().equals(recordedNode)
                    || !plan.worktreeId().equals(worktreeId)
                    || gitdir.isBlank()
                    || !node.path("target").isObject()) {
                throw new ManagedAgentException(409, "worktree_identity_conflict",
                        "Remote worktree identity does not match its plan.");
            }
            return savedIdentity;
        } catch (IOException failure) {
            throw new ManagedAgentException(409, "worktree_identity_conflict",
                    "Remote worktree identity is malformed.");
        }
    }
}
