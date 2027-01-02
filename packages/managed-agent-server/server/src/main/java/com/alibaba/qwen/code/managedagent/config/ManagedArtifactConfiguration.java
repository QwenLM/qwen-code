package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.event.MaterializePassTrigger;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.extensions.DefaultManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@Configuration
public class ManagedArtifactConfiguration {
    private static ThreadPoolTaskScheduler singleThreadScheduler(
            ThreadPoolTaskSchedulerBuilder builder, String threadNamePrefix) {
        return builder.poolSize(1).threadNamePrefix(threadNamePrefix).build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedAgentScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(4).threadNamePrefix("managed-agent-").build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedArtifactScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "managed-artifact-");
    }

    /**
     * The automation scanner relays each fire to the Hosted Harness over
     * blocking HTTP (up to the Harness request timeout per call), so it must
     * not share the one-thread default pool with the message materializer
     * and the dispatch and lifecycle recovery ticks.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedAutomationScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "managed-automation-");
    }

    /**
     * Scheduled scans return after submission. The separate delivery pool
     * keeps blocking Harness calls off the scanner workers. Both pools shut
     * down without interrupting running tasks. Shutdown does not wait for
     * completion before JVM exit. Durable claims survive a lost answer.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor automationScannerExecutor(
            ManagedAgentProperties properties) {
        return automationPool(properties, "automation-scan-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor automationDeliveryExecutor(
            ManagedAgentProperties properties) {
        return automationPool(properties, "automation-delivery-");
    }

    private ThreadPoolTaskExecutor automationPool(ManagedAgentProperties properties,
            String prefix) {
        // With automation off the positive-count validation stays out, so a
        // dormant value must still boot: the JDK refuses a 0-size pool, and
        // a non-positive queue would silently change the queue policy.
        int threads = Math.max(1, properties.getAutomation()
                .getScannerThreads());
        int queueCapacity = Math.max(1, properties.getAutomation()
                .getScannerQueueCapacity());
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(threads);
        executor.setMaxPoolSize(threads);
        executor.setQueueCapacity(queueCapacity);
        executor.setThreadNamePrefix(prefix);
        executor.setWaitForTasksToCompleteOnShutdown(true);
        executor.setAwaitTerminationSeconds(0);
        return executor;
    }

    /**
     * The replay-floor pass's own tick: a first pass after an operator opts
     * in drains every Session with a Snapshot, which on a large deployment
     * takes minutes, and on the shared one-thread default taskScheduler it
     * would hold off the message materializer and every recovery tick for
     * that long.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler replayFloorScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "replay-floor-");
    }

    /**
     * The child result relay's own tick, apart from the shared default
     * taskScheduler that also runs every sibling recovery. Unconditional —
     * the @Scheduled wiring binds by name at context refresh whether or not
     * the broker lane is on.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler childRelayScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "child-relay-");
    }

    /** The child result relay's work, one task per parent Session. */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor childRelayExecutor() {
        return relayExecutor("child-relay-work-");
    }

    /** The session message relay's work, one task per Session tree. */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor messageRelayExecutor() {
        return relayExecutor("message-relay-work-");
    }

    // One pool per relay, so neither stalls the other. Each task may load a
    // Session, and one Harness process opens eight at once: four threads each
    // keep this instance's two relays within that. Platform threads, because
    // a virtual one would wait inside each call for a Harness to claim the
    // Session instead of retrying on a later scan.
    private static ThreadPoolTaskExecutor relayExecutor(String threadNamePrefix) {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(4);
        executor.setThreadNamePrefix(threadNamePrefix);
        return executor;
    }

    /**
     * The session message relay's own tick (H4d-b), apart from the child
     * result relay's and from the recoveries.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler messageRelayScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "message-relay-");
    }

    /**
     * The journal compaction sweep's own tick: building and publishing packs does blocking
     * object-storage IO (a PUT plus a verifying read-back per pack, then grace eviction and
     * orphan collection), which must not hold the shared one-thread default pool that drives
     * the message materializer and the dispatch and lifecycle recovery ticks. Unconditional —
     * the @Scheduled wiring binds by name at context refresh even when session-resource OSS
     * storage is off and every pass is a no-op.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler journalCompactionScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "journal-compaction-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler wakeRecoveryScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "wake-recovery-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor wakeRecoveryExecutor(ManagedAgentProperties properties) {
        int threads = Math.max(1, properties.getWakeRecovery().getThreads());
        int queueCapacity = Math.max(1, properties.getWakeRecovery().getQueueCapacity());
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(threads);
        executor.setMaxPoolSize(threads);
        executor.setQueueCapacity(queueCapacity);
        executor.setThreadNamePrefix("wake-recovery-worker-");
        executor.setWaitForTasksToCompleteOnShutdown(true);
        executor.setAwaitTerminationSeconds(0);
        return executor;
    }

    /**
     * The child Workspace scan's own tick (#13753 I1): its steps run Git
     * for up to the Git timeout each, which must stall neither the relay
     * nor the shared recoveries.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler childWorkspaceScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "child-workspace-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler sessionWorktreeScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "session-worktree-");
    }

    /**
     * The materialize pass runs sequential JDBC transactions; sharing the
     * one-thread default scheduler would delay turn recovery by a whole pass
     * whenever a materialization stalls.
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler messageMaterializerScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "message-materialize-");
    }

    // The spacing is the typed Events.materializeInterval field, bound from
    // qwen.managed-agent.events.materialize-interval (application.yml ships
    // '100ms') with a 100 ms field default for property-less boots — one
    // driving source, no annotation placeholder to drift from.
    @Bean
    public MaterializePassTrigger messageMaterializerTrigger(
            @Qualifier("messageMaterializerScheduler")
                    ThreadPoolTaskScheduler messageMaterializerScheduler,
            ManagedAgentProperties properties) {
        return new MaterializePassTrigger(messageMaterializerScheduler,
                properties.getEvents().getMaterializeInterval(),
                properties.getEvents().getDeltaMaterializeDelay());
    }

    @Bean(destroyMethod = "close")
    public AutoCloseable messageMaterializerTask(
            MaterializePassTrigger messageMaterializerTrigger,
            MessageMaterializer materializer) {
        return messageMaterializerTrigger.start(materializer::materialize);
    }

    /**
     * The recovery tick runs blocking JDBC, so it must never share the
     * one-thread default pool. Gated exactly like the Broker bean that carries
     * the tick: a deployment with the Broker off must not pay for an idle
     * scheduler thread.
     */
    @Bean(defaultCandidate = false)
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public ThreadPoolTaskScheduler runtimeRecoveryScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "runtime-recovery-");
    }

    @Bean
    @ConditionalOnMissingBean(ManagedArtifactPolicy.class)
    public ManagedArtifactPolicy managedArtifactPolicy(ManagedAgentProperties properties) {
        var settings = properties.getArtifacts();
        return new ManagedArtifactPolicy() {
            public String version() {
                return "o3-v1:" + settings.isEnabled() + ":" + settings.isPublishOriginal() + ":"
                        + settings.isPublishPreview();
            }

            public boolean publishOriginal(String tenantId, String workspaceId,
                    String sessionId) {
                return settings.isEnabled() && settings.isPublishOriginal();
            }

            public boolean publishPreview(String tenantId, String workspaceId,
                    String sessionId) {
                return publishOriginal(tenantId, workspaceId, sessionId)
                        && settings.isPublishPreview();
            }

            public boolean readOriginal(String tenantId, String actorId,
                    String workspaceId, String sessionId) {
                return StringUtils.isNotBlank(actorId)
                        && publishOriginal(tenantId, workspaceId, sessionId);
            }
        };
    }

    @Bean
    @ConditionalOnMissingBean(ManagedExtensionPermissionPolicy.class)
    public ManagedExtensionPermissionPolicy managedExtensionPermissionPolicy(
            ManagedAgentProperties properties,
            HarnessRules harnessRules) {
        return new DefaultManagedExtensionPermissionPolicy(properties, harnessRules);
    }
}
