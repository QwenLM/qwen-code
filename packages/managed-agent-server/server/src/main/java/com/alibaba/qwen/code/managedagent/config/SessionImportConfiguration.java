package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.session.SessionImportStagingGc;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.io.Closeable;
import java.time.Duration;
import java.util.concurrent.ScheduledFuture;

/**
 * Validates runtime prerequisites and schedules staging cleanup when cloud-native JSONL
 * Session import is enabled.
 */
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-import",
        name = "enabled", havingValue = "true")
public class SessionImportConfiguration {
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedSessionImportGcScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("managed-session-import-gc-").build();
    }

    @Bean(destroyMethod = "close")
    public StagingGcRunner sessionImportStagingGcRunner(
            SessionImportStagingGc gc,
            ManagedAgentProperties properties,
            ObjectProvider<ToolPublicationObjectStore> objects,
            @Qualifier("managedSessionImportGcScheduler") ThreadPoolTaskScheduler scheduler) {
        if (!properties.getSessionStore().isEnabled()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.session-import.enabled requires qwen.managed-agent.session-store.enabled");
        }
        if (!properties.getSessionResources().isEnabled()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.session-import.enabled requires"
                            + " qwen.managed-agent.session-resources.enabled");
        }
        if (objects.getIfAvailable() == null) {
            throw new IllegalStateException(
                    "qwen.managed-agent.session-import.enabled requires object storage"
                            + " (qwen.managed-agent.object-storage.enabled=true)");
        }
        Duration interval = properties.getSessionImport().getStagingGcInterval();
        ScheduledFuture<?> task = scheduler.scheduleWithFixedDelay(gc::sweep, interval);
        return new StagingGcRunner(task);
    }

    static final class StagingGcRunner implements Closeable {
        private final ScheduledFuture<?> task;

        StagingGcRunner(ScheduledFuture<?> task) {
            this.task = task;
        }

        @Override
        public void close() {
            if (task != null) {
                task.cancel(false);
            }
        }
    }
}
