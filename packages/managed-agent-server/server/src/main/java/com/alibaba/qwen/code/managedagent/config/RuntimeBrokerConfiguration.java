package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcJournalPacks;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedExtensionCommandVerifier;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.BeanFactoryUtils;
import org.springframework.beans.factory.ListableBeanFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.util.concurrent.CompletableFuture;

@Configuration
public class RuntimeBrokerConfiguration {
    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public SecretProtector runtimeCredentialProtector(
            ManagedAgentProperties properties) {
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        require(broker.getCredentialKeyId(),
                "Runtime Broker credential key ID");
        require(broker.getCredentialKey(),
                "Runtime Broker credential key");
        return AesGcmSecretProtector.fromBase64(
                broker.getCredentialKeyId(), broker.getCredentialKey(),
                broker.getPreviousCredentialKeys());
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeBindingRepository runtimeBindingRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource, SecretProtector secretProtector,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ObjectProvider<ToolPublicationObjectStore> objects,
            ObjectProvider<ManagedAgentSettings> settings,
            ObjectProvider<ManagedTracer> tracer) {
        // Same bundle construction as JdbcManagedSessionStore: without session-resource
        // settings the bundle stays null and CSI admission keeps its fail-closed behavior.
        var sessionResourceSettings = settings.getIfAvailable();
        var bindings = new JdbcRuntimeBindingRepository(dataSource, secretProtector,
                sessionResourceSettings == null ? null
                        : new JdbcJournalPacks(
                                jdbc, objects.getIfAvailable(), sessionResourceSettings));
        bindings.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
        return bindings;
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeSessionRepository runtimeSessionRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource) {
        return new JdbcRuntimeSessionRepository(dataSource);
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public ToolExecutionRepository toolExecutionRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource, RuntimeBindingRepository bindings,
            ManagedAgentProperties properties) {
        return new JdbcToolExecutionRepository(dataSource,
                bindings instanceof JdbcRuntimeBindingRepository original ? original : null,
                properties.getDiagnostics().isPhaseTimingsPersistenceEnabled());
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public EmbeddedRuntimeBroker embeddedRuntimeBroker(
            AgentStateStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ObjectProvider<ToolPublicationStore> publications,
            ObjectProvider<ToolPublicationDataStore> publicationData,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            SshWorkspaceService ssh,
            ObjectProvider<ExternalRuntimeClient> externalRuntime,
            ObjectProvider<WorkspacePhysicalTransport> externalRuntimeTransport,
            ManagedExtensionPackageService extensions,
            ObjectProvider<ManagedSessionSkills> sessionSkills,
            ManagedExtensionCommandVerifier extensionCommands,
            ObjectProvider<ManagedTracer> tracer,
            ObjectProvider<ActionParkingMetrics> actionParkingMetrics,
            ObjectProvider<ManagedMetrics> metrics,
            @Value("${qwen.managed-agent.runtime-observation.enabled:false}") boolean runtimeObservation,
            ListableBeanFactory beans) {
        properties.rejectSharedSecurityProfile();
        // A primary candidate must not hide a second host, nor a null factory result look like opt-out.
        String[] hosts = BeanFactoryUtils.beanNamesForTypeIncludingAncestors(beans, DeploymentEvidenceHost.class);
        if (hosts.length > 1 || hosts.length == 1 && !beans.isSingleton(hosts[0])) {
            throw new IllegalStateException("Expected a single deployment evidence host singleton");
        }
        DeploymentEvidenceHost host = hosts.length == 0 ? null : beans.getBean(hosts[0], DeploymentEvidenceHost.class);
        var broker = new EmbeddedRuntimeBroker(store, properties,
                bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications.getIfAvailable(),
                publicationData.getIfAvailable(), jdbc, manager, ssh, externalRuntime.getIfAvailable(),
                externalRuntimeTransport.getIfAvailable());
        try {
            if (host != null) {
                host.attach().accept(broker.service().requireDeploymentEvidence(host.scope()));
            }
            broker.configureExtensions(extensions, sessionSkills.getIfAvailable());
            broker.service().configureExtensionCommandVerifier(extensionCommands);
            broker.configureTracer(tracer.getIfAvailable(() -> ManagedTracer.NOOP));
            broker.configureActionParkingMetrics(
                    actionParkingMetrics.getIfAvailable(() -> ActionParkingMetrics.NOOP));
            broker.configureMetrics(metrics.getIfAvailable(() -> ManagedMetrics.NOOP));
            if (runtimeObservation) {
                broker.service().enableExternalBackgroundWork();
            }
            return broker;
        } catch (RuntimeException | Error failure) {
            try {
                broker.close();
            } catch (RuntimeException | Error closeFailure) {
                failure.addSuppressed(closeFailure);
            }
            throw failure;
        }
    }

    // The child result relay and the close cascade probe bindings across
    // this Broker: it must be a bean, but its lifecycle stays with the
    // owning EmbeddedRuntimeBroker — destroyMethod "" keeps Spring from
    // closing the same service a second time.
    @Bean(destroyMethod = "")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeBrokerService runtimeBrokerService(
            EmbeddedRuntimeBroker broker) {
        return broker.service();
    }

    // The terminal capability hint must resolve placement through the same
    // authority the Broker uses. Expose the resolver the Broker already built
    // (null when there is no workspace execution store) so the ObjectProvider
    // in ManagedAgentService finds it instead of always yielding null and
    // pinning capabilities.terminal to false.
    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public WorkspaceRuntimeResolver workspaceRuntimeResolver(
            EmbeddedRuntimeBroker broker) {
        return broker.workspaceRuntimeResolver();
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public ExternalOwnerLossDeclarer externalOwnerLossDeclarer(
            EmbeddedRuntimeBroker broker) {
        return broker.externalOwnerLossDeclarer();
    }

    @Bean
    @ConditionalOnMissingBean(RuntimeWarmer.class)
    public RuntimeWarmer runtimeWarmer() {
        return new RuntimeWarmer() {
            @Override
            public boolean isEnabled() {
                return false;
            }

            @Override
            public CompletableFuture<Void> warm(String sessionId) {
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public CompletableFuture<Void> drain(String sessionId) {
                return CompletableFuture.completedFuture(null);
            }
        };
    }

    private static void require(String value, String name) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException(name + " is required");
        }
    }
}
