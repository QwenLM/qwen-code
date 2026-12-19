package com.alibaba.qwen.code.managedagent.contracts.workspace;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;

import java.nio.file.Path;
import java.util.Map;
public interface WorktreeFiles {
    public String verify(Plan plan, String savedIdentity);
    public void requireRoot(Plan plan);
    public String currentBranch(String verifiedIdentity);
    public String identity(Path path);

    default Map<String, String> reattest(Plan plan, String savedIdentity, String volumeUuid) {
        throw new UnsupportedOperationException("Offline worktree re-attestation is unavailable");
    }

    default boolean exists(Plan plan) {
        return java.nio.file.Files.exists(Path.of(plan.root()).resolve(plan.worktreeRoot()));
    }
}
