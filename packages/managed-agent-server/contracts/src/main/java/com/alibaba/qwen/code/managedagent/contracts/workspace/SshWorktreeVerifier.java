package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;

/** Verifies a READY remote checkout against its saved identity. */
@FunctionalInterface
public interface SshWorktreeVerifier {
    String verify(Plan plan, String savedIdentity);
}
