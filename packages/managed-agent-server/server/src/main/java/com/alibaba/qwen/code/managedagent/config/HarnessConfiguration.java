package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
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
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionInstructions;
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
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.Duration;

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
            JdbcManagedSessionSkills skills, JdbcManagedSessionInstructions instructions,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            JdbcManagedExtensionRecordStore extensionRecords, ObjectProvider<ToolPublicationObjectStore> objects,
            ObjectProvider<HostTurnActionStore> hostActions,
            ObjectProvider<ManagedTracer> tracerProvider,
            ObjectProvider<ManagedMetrics> metricsProvider) {
        BrokerSecurity.checkHarnessTransport(properties);
        var hostActionStore = hostActions == null ? null : hostActions.getIfAvailable();
        var pooled = new HarnessPoolConnector(properties, placements, requests,
                () -> {
                    var connector = new QwenHostedHarnessConnector(properties, sessions, workspaceExecution,
                            actions, definitions, resources, ssh);
                    connector.configureExtensionResources(extensionRecords, json);
                    connector.configureHostActions(hostActionStore);
                    connector.configureSessionInstructions(instructions);
                    return connector;
                }, skills);
        pooled.configureTracer(tracerProvider.getIfAvailable(() -> ManagedTracer.NOOP));
        pooled.configureMetrics(metricsProvider.getIfAvailable(() -> ManagedMetrics.NOOP));
        ToolPublicationObjectStore store = objects.getIfAvailable();
        if (store != null) {
            Duration claimDeadline = properties.getHarness().getClaimDeadline();
            Duration deadline = claimDeadline == null ? Duration.ofSeconds(120) : claimDeadline;
            if (deadline.isNegative() || deadline.isZero()) {
                throw new IllegalStateException("Hosted Harness claim deadline must be positive");
            }
            pooled.usePackagePreparationLinks(store, deadline.toMillis());
        }
        return new SdkHarnessBoundary(pooled);
    }

    /** {@code harnessContract}: deployments include it in their readiness group. Actuator is optional. */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "org.springframework.boot.actuate.health.HealthIndicator")
    static class ContractHealth {
        @Bean
        HealthIndicator harnessContractHealthIndicator(HarnessConnector harness) {
            return () -> harness.awaitsContract() ? Health.down().build() : Health.up().build();
        }
    }

    /** Claim demand gauges for scaling Hosted Harness pollers. Micrometer is optional, like the actuator. */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "io.micrometer.core.instrument.binder.MeterBinder")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.harness", name = "enabled", havingValue = "true")
    static class ClaimDemandGauges {
        @Bean
        MeterBinder harnessClaimDemandGauges(HarnessPlacementStore placements) {
            return new HarnessClaimDemandGauges(placements);
        }
    }

    /** Action parking lifecycle and Harness suspension metrics. Micrometer is optional, like the actuator. */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = "io.micrometer.core.instrument.binder.MeterBinder")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.harness", name = "enabled", havingValue = "true")
    static class ActionParkingObservability {
        @Bean
        MicrometerActionParkingMetrics actionParkingMetrics() {
            return new MicrometerActionParkingMetrics();
        }
    }

    @Bean
    @ConditionalOnMissingBean(HarnessConnector.class)
    public HarnessConnector unavailableHarnessConnector() {
        return new UnavailableHarnessConnector();
    }
}
