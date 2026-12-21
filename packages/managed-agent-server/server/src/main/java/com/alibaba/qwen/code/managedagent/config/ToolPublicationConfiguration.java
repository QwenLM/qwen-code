package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.artifact.ToolPublicationRetentionObserver;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.SessionResourceCollectionCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.transaction.PlatformTransactionManager;

@Configuration
@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
        name = "enabled", havingValue = "true")
public class ToolPublicationConfiguration {
    @Bean
    public ToolPublicationStore toolPublicationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, JdbcManagedSessionStore sessions,
            ToolExecutionRepository executions, RuntimeBindingRepository bindings,
            ManagedAgentProperties properties) {
        var settings = properties.getToolPublication();
        if (!RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(
                properties.getRuntimeBroker().getProvisioner())) {
            required(settings.getServiceBaseUrl(), "publication service URL");
        }
        var capacity = new ToolPublicationStore.Capacity(
                required(settings.getExecutionBytes(), "execution byte capacity"),
                required(settings.getSessionBytes(), "Session byte capacity"),
                required(settings.getTenantBytes(), "tenant byte capacity"),
                required(settings.getActiveCaptures(), "active capture capacity"));
        if (settings.getEntryConcurrency() == null || settings.getEntryConcurrency() < 1) {
            throw new IllegalStateException("Tool publication entry concurrency is required");
        }
        return new ToolPublicationStore(jdbc, manager, sessions, executions,
                bindings, capacity);
    }

    @Bean
    public ToolPublicationDataStore toolPublicationDataStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, ToolPublicationStore grants,
            JdbcManagedSessionStore sessions, ToolPublicationObjectStore objects,
            ManagedAgentProperties properties, ObjectProvider<ManagedTracer> tracer) {
        var settings = properties.getToolPublication();
        if (settings.getOperationTimeout() == null || settings.getClaimTimeout() == null
                || settings.getMaxVerificationTimeout() == null) {
            throw new IllegalStateException("Tool publication operation and verification deadlines are required");
        }
        var budget = new ToolPublicationDataStore.VerificationBudget(
                required(settings.getVerificationBytesPerSecond(), "verification throughput floor"),
                settings.getMaxVerificationTimeout());
        budget.timeout(settings.getOperationTimeout(), Math.addExact(
                required(settings.getExecutionBytes(), "execution byte capacity"), ToolPublicationContract.PRODUCER_BYTES));
        var store = new ToolPublicationDataStore(jdbc, manager, grants, sessions, objects,
                settings.getOperationTimeout(), settings.getClaimTimeout(), budget);
        store.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return store;
    }

    @Bean
    public ToolPublicationAdmissionStore toolPublicationAdmissionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, JdbcManagedSessionStore sessions,
            ToolPublicationDataStore data) {
        return new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
    }

    @Bean
    public ToolPublicationRetentionStore toolPublicationRetentionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, ManagedAgentProperties properties) {
        var grace = properties.getToolPublication().getDeletionGrace();
        if (grace == null || grace.isNegative()) {
            throw new IllegalStateException("Tool output deletion grace must be nonnegative");
        }
        return new ToolPublicationRetentionStore(jdbc, manager);
    }

    @Bean
    public ToolPublicationRetentionObserver toolPublicationRetentionObserver(ToolPublicationRetentionStore retention,
            ManagedAgentProperties properties) {
        return new ToolPublicationRetentionObserver(retention, properties);
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedToolOutputScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("managed-tool-output-").build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedToolVerificationScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("managed-tool-verification-scan-").build();
    }

    @Bean(destroyMethod = "close")
    public ToolPublicationVerifier toolPublicationVerifier(ToolPublicationDataStore data,
            ManagedAgentProperties properties) {
        return new ToolPublicationVerifier(data, properties.getToolPublication().getVerificationConcurrency());
    }

    @Bean
    public ToolPublicationCollector toolPublicationCollector(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ToolPublicationRetentionStore retention, ToolPublicationObjectStore objects, ManagedAgentProperties properties) {
        return new ToolPublicationCollector(jdbc, manager, retention, objects, properties);
    }

    @Bean
    public SessionResourceCollectionCollector sessionResourceCollectionCollector(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ToolPublicationObjectStore objects, ManagedAgentProperties properties) {
        return new SessionResourceCollectionCollector(jdbc, manager, properties, objects);
    }

    private static String required(String value, String label) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Tool publication " + label + " is required");
        }
        return value;
    }

    private static long required(Long value, String label) {
        if (value == null || value < 1) {
            throw new IllegalStateException("Tool publication " + label + " is required");
        }
        return value;
    }
}
