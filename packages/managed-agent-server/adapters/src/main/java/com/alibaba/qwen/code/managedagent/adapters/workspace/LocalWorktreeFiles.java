package com.alibaba.qwen.code.managedagent.adapters.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorktreeVerifier;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

public final class LocalWorktreeFiles implements WorktreeFiles {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final SshWorktreeVerifier sshVerifier;

    public LocalWorktreeFiles() {
        this(null);
    }

    public LocalWorktreeFiles(SshWorktreeVerifier sshVerifier) {
        this.sshVerifier = sshVerifier;
    }

    @Override
    public String verify(Plan plan, String savedIdentity) {
        if (plan != null && plan.isSsh()) {
            return sshVerifier != null ? sshVerifier.verify(plan, savedIdentity)
                    : verifyRemoteIdentity(savedIdentity);
        }
        return SessionWorktreeGit.verify(plan, savedIdentity);
    }

    @Override
    public String deliveryHead(Plan plan, String savedIdentity, String executable, Duration timeout) {
        if (plan.isSsh() || isBlank(savedIdentity)) {
            return null;
        }
        long deadlineNanos = System.nanoTime() + timeout.toNanos();
        var git = new ChildWorktreeGit(executable, timeout);
        try {
            git.shareDeadline(deadlineNanos);
            git.requireSupportedVersion();
            String verified = SessionWorktreeGit.verify(plan, savedIdentity);
            Path root = Path.of(plan.root());
            var checkout = git.sessionOpen(root, plan.worktreeRoot());
            if (!checkout.commonDir().toString().equals(plan.commonDirectory())
                    || !checkout.gitDir().toString().equals(JSON.readTree(verified).path("gitdir").textValue())
                    || !plan.branch().equals(SessionWorktreeGit.currentBranch(verified))) {
                return null;
            }
            List<String> resolve = List.of("rev-parse", "--verify", "--end-of-options", "HEAD");
            String head = new String(git.sessionCommand(checkout.top(), root, resolve), StandardCharsets.UTF_8).strip();
            if (!head.matches("[a-f0-9]{40}|[a-f0-9]{64}") || !"commit".equals(new String(
                    git.sessionCommand(checkout.top(), root, List.of("cat-file", "-t", head)), StandardCharsets.UTF_8).strip())) {
                return null;
            }
            return head.equals(new String(git.sessionCommand(checkout.top(), root, resolve), StandardCharsets.UTF_8).strip())
                    && plan.branch().equals(SessionWorktreeGit.currentBranch(SessionWorktreeGit.verify(plan, savedIdentity)))
                    ? head : null;
        } catch (IOException exception) {
            return null;
        } finally {
            git.close();
        }
    }

    @Override
    public void requireRoot(Plan plan) {
        if (plan != null && plan.isSsh()) {
            if (isBlank(plan.root()) || isBlank(plan.rootIdentity())
                    || isBlank(plan.commonDirectory()) || isBlank(plan.commonIdentity())) {
                throw SessionWorktreeOperations.error("worktree_identity_conflict",
                        "Remote SSH worktree identity is incomplete.");
            }
            return;
        }
        SessionWorktreeGit.requireRoot(plan);
    }

    @Override
    public String currentBranch(String verifiedIdentity) {
        try {
            JsonNode node = JSON.readTree(verifiedIdentity);
            if (node != null && node.isObject() && node.has("branch") && node.get("branch").isTextual()) {
                String branch = node.get("branch").asText();
                if (!branch.isBlank()) {
                    return branch;
                }
            }
        } catch (IOException ignored) {
            // Fall through to local HEAD read.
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

    public static String verifyRemoteIdentity(String savedIdentity) {
        if (isBlank(savedIdentity)) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Remote SSH worktree identity is missing.");
        }
        try {
            JsonNode node = JSON.readTree(savedIdentity);
            JsonNode target = node.path("target");
            if (!node.isObject() || isBlank(node.path("gitdir").asText(""))
                    || !target.isObject()
                    || isBlank(target.path("device").asText(""))
                    || isBlank(target.path("inode").asText(""))) {
                throw SessionWorktreeOperations.error("worktree_identity_conflict",
                        "Remote SSH worktree identity is invalid.");
            }
            return savedIdentity;
        } catch (IOException error) {
            throw SessionWorktreeOperations.error("worktree_identity_conflict",
                    "Remote SSH worktree identity could not be parsed.");
        }
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }
}
