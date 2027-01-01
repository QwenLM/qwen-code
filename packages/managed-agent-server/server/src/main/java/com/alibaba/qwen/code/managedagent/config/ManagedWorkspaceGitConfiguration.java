package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitFence;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Runner;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.transaction.PlatformTransactionManager;

import java.util.Map;

@Configuration(proxyBeanMethods = false)
public class ManagedWorkspaceGitConfiguration {
    public interface Supervisor {
        boolean exclusive(ContextBinding binding, String physicalId);

        int authorizedIndexVersion(ContextBinding binding, String physicalId, String actor, Locator locator, String operation);
    }

    @FunctionalInterface
    public interface StopVerifier {
        boolean verify(WorkspaceGitJournal.Entry entry, Map<String, Object> proof);
    }

    @FunctionalInterface
    public interface JobStopVerifier {
        boolean verify(WorkspaceGitJournal.Entry entry, Map<String, Object> proof);
    }

    @FunctionalInterface
    public interface JobCommands {
        Map<String, Object> handle(String tenant, String actor, Map<String, Object> request);
    }

    static StopVerifier stopVerifier(@Nullable StopVerifier verifier, @Nullable JobStopVerifier jobVerifier) {
        return (entry, proof) -> entry != null && (entry.cloneJob()
                ? jobVerifier != null && jobVerifier.verify(entry, proof)
                : entry.checkoutWrite() && verifier != null && verifier.verify(entry, proof));
    }

    @Bean
    WorkspaceGitJournal workspaceGitJournal(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            @Nullable StopVerifier verifier, @Nullable JobStopVerifier jobVerifier) {
        StopVerifier combined = stopVerifier(verifier, jobVerifier);
        return new WorkspaceGitJournal(jdbc, manager, combined::verify);
    }

    @Bean
    @Nullable
    WorkspaceGitService workspaceGitService(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            WorkspaceFileStore files, JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard,
            WorktreeFiles worktrees, @Nullable Runner runner,
            @Nullable Supervisor supervisor, @Nullable StopVerifier verifier,
            WorkspaceGitJournal journal, @Nullable JobCommands jobs) {
        boolean checkout = runner != null && supervisor != null && verifier != null && runner != verifier;
        if (!checkout && jobs == null) {
            return null;
        }
        return new WorkspaceGitService(jobs,
                check -> new WorkspaceGitAccess(files, registry, guard, jdbc, manager, check),
                new WorkspaceGitFence(jdbc, manager, guard, worktrees), journal,
                checkout ? runner : null, checkout ? supervisor : null);
    }
}
