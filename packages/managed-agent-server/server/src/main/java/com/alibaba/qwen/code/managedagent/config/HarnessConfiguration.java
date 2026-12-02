package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.HarnessDiscovery;
import com.alibaba.qwen.code.managedagent.harness.HarnessPoolConnector;
import com.alibaba.qwen.code.managedagent.harness.QwenHostedHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.binder.MeterBinder;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.convert.DurationStyle;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.HashSet;
import java.util.Objects;

@Configuration
public class HarnessConfiguration {
    @Bean
    public HarnessRules managedHarnessRules() {
        return new SdkHarnessRules();
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnProperty(
            prefix = "qwen.managed-agent.harness",
            name = "enabled",
            havingValue = "true")
    public HarnessConnector hostedHarnessConnector(
            ManagedAgentProperties properties,
            AgentStateStore sessions,
            JdbcWorkspaceExecutionStore workspaceExecution,
            JdbcManagedActionStore actions, JdbcManagedAgentDefinitionStore definitions,
            JdbcManagedSessionStore resources, JdbcSshWorkspaceStore ssh, JdbcHarnessPlacementStore placements,
            HarnessRequestStore requests,
            JdbcManagedSessionSkills skills, @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            JdbcManagedExtensionRecordStore extensionRecords, ObjectProvider<ToolPublicationObjectStore> objects,
            @Value("${qwen.managed-agent.harness-pull.claim-deadline:120s}") String claimDeadline,
            @Value("${qwen.managed-agent.harness-pull.enabled:false}") boolean workPull,
            @Value("${qwen.managed-agent.harness-pull.first-placement.enabled:false}") boolean firstPlacement,
            @Value("${qwen.managed-agent.event-ingest.enabled:false}") boolean eventIngest,
            ObjectProvider<HostTurnActionStore> hostActions) {
        BrokerSecurity.checkHarnessTransport(properties);
        var hostActionStore = hostActions == null ? null : hostActions.getIfAvailable();
        var pool = properties.getHarness().getPool();
        if (workPull && !pool.isEnabled()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.harness-pull.enabled requires qwen.managed-agent.harness.pool.enabled");
        }
        if (pool.isEnabled()) {
            HarnessDiscovery discovery;
            if ("static".equals(pool.getDiscovery())) {
                // Without instances the pool is pull-only: pollers claim every Session, so nothing may assign one.
                if (pool.getInstances().isEmpty() && !(workPull && eventIngest && firstPlacement)) {
                    throw new IllegalStateException("A Harness pool without instances requires"
                            + " qwen.managed-agent.harness-pull.enabled, qwen.managed-agent.event-ingest.enabled"
                            + " and qwen.managed-agent.harness-pull.first-placement.enabled");
                }
                if (pool.getInstances().size() > 256) {
                    throw new IllegalStateException("Static Harness pool requires 1..256 instances");
                }
                var identities = new HashSet<String>();
                var endpoints = pool.getInstances().stream().map(instance -> {
                    if (!identities.add(instance.getInstanceId())) {
                        throw new IllegalStateException("Duplicate Harness instance identity");
                    }
                    return poolEndpoint(instance);
                }).toList();
                discovery = () -> new HarnessDiscovery.Snapshot(endpoints, true);
            } else {
                throw new IllegalStateException("Harness pool discovery must be static");
            }
            try {
                var pooled = new HarnessPoolConnector(properties, placements, discovery,
                        endpoint -> {
                            var connector = new QwenHostedHarnessConnector(properties, sessions, workspaceExecution,
                                    actions, definitions, resources, ssh);
                            connector.configureExtensionResources(extensionRecords, json);
                            connector.configureHostActions(hostActionStore);
                            return connector;
                        }, skills);
                if (workPull) {
                    // A poller outside the pool claims only with ingest, which serves its Sessions' Turns.
                    pooled.enableWorkPull(eventIngest);
                    if (firstPlacement) {
                        pooled.enableFirstPlacement();
                    }
                }
                if (pool.getInstances().isEmpty()) {
                    pooled.enablePullOnly();
                }
                // Whatever the flag says now, a Session a poller holds is reached only through its poll.
                pooled.useHolderChannel(requests);
                ToolPublicationObjectStore store = pool.getInstances().isEmpty() ? objects.getIfAvailable() : null;
                if (store != null) {
                    pooled.usePackagePreparationLinks(store, DurationStyle.detectAndParse(claimDeadline).toMillis());
                }
                return new SdkHarnessBoundary(pooled);
            } catch (RuntimeException error) {
                discovery.close();
                throw error;
            }
        }
        var connector = new QwenHostedHarnessConnector(properties, sessions, workspaceExecution, actions, definitions, resources, ssh);
        connector.configureSessionSkills(skills);
        connector.configureExtensionResources(extensionRecords, json);
        connector.configureHostActions(hostActionStore);
        return new SdkHarnessBoundary(connector);
    }

    static HarnessDiscovery.Endpoint poolEndpoint(ManagedAgentProperties.HarnessInstance instance) {
        try {
            return new HarnessDiscovery.Endpoint(instance.getInstanceId(), new URI(Objects.toString(instance.getBaseUrl(), "")), true);
        } catch (URISyntaxException malformed) {
            throw new IllegalStateException("Invalid Harness pool endpoint URL");
        }
    }

    /** {@code harnessContract}: a pull-only deployment includes it in its readiness group. Actuator is optional. */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "org.springframework.boot.actuate.health.HealthIndicator")
    static class ContractHealth {
        @Bean
        HealthIndicator harnessContractHealthIndicator(HarnessConnector harness) {
            return () -> harness.awaitsContract() ? Health.down().build() : Health.up().build();
        }
    }

    /** Claim demand gauges for scaling a pull deployment. Micrometer is optional, like the actuator. */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "io.micrometer.core.instrument.binder.MeterBinder")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.harness-pull", name = "enabled", havingValue = "true")
    static class ClaimDemandGauges {
        @Bean
        MeterBinder harnessClaimDemandGauges(HarnessPlacementStore placements) {
            return new HarnessClaimDemandGauges(placements);
        }
    }

    @Bean
    @ConditionalOnMissingBean(HarnessConnector.class)
    public HarnessConnector unavailableHarnessConnector() {
        return new UnavailableHarnessConnector();
    }
}
