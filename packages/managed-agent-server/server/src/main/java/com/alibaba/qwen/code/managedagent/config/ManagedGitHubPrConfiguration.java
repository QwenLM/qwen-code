package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreview;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionPrStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionPrStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

@Configuration(proxyBeanMethods = false)
public class ManagedGitHubPrConfiguration {
    @Bean
    public ManagedSessionPrStore managedSessionPrStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        return new JdbcManagedSessionPrStore(jdbc, transactionManager, json);
    }

    @Bean
    public WorkspaceGitHubCredentialStore workspaceGitHubCredentialStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secretProtectorProvider) {
        return new JdbcWorkspaceGitHubCredentialStore(
                jdbc, transactionManager, json, secretProtectorProvider.getIfAvailable());
    }

    @Bean
    public ManagedGitHubPrPreview managedGitHubPrPreview(WorkspaceGitHubCredentialStore credentials,
            ObjectProvider<WorkspaceGitHubExecutor> executor,
            @Value("${QWEN_MANAGED_GITHUB_PR_CI_PREVIEW:false}") boolean enabled,
            @Value("${QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE:false}") boolean previewCacheEnabled,
            @Value("${QWEN_MANAGED_GITHUB_PR_PREVIEW_CACHE_APPROVED:false}") boolean previewCacheApproved) {
        return new ManagedGitHubPrPreview(enabled, previewCacheEnabled, previewCacheApproved,
                executor.getIfAvailable(), credentials, System::nanoTime);
    }

    @Bean
    public ManagedGitHubPrService managedGitHubPrService(
            ManagedAgentService sessions,
            ManagedWorkspaceRegistry workspaces,
            ManagedSessionPrStore prStore,
            WorkspaceGitHubCredentialStore credentialStore,
            ObjectProvider<WorkspaceGitHubExecutor> executorProvider,
            ObjectProvider<ManagedSessionStore> internalSessionsProvider,
            ManagedAgentProperties properties,
            @Value("${QWEN_MANAGED_GITHUB_PR_LIST_CACHE:false}") boolean listCache,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        return new ManagedGitHubPrService(
                sessions,
                workspaces,
                prStore,
                credentialStore,
                executorProvider.getIfAvailable(),
                internalSessionsProvider.getIfAvailable(),
                properties,
                json, listCache);
    }
}
