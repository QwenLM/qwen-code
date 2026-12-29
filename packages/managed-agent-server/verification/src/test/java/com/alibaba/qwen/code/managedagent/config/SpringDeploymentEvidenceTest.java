package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedExtensionCommandVerifier;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.config.ConfigurableBeanFactory;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.net.InetAddress;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class SpringDeploymentEvidenceTest {
    private static final String SESSION = UUID.randomUUID().toString();
    private static final DeploymentEvidence.Scope SCOPE =
            new DeploymentEvidence.Scope("provider", "pool", "revision", "policy", "trust");
    private final AtomicReference<DeploymentEvidence> gate = new AtomicReference<>();
    private final DeploymentEvidenceHost host = new DeploymentEvidenceHost(SCOPE, gate::set);

    @Test
    void absentHostKeepsWarmEnabled() {
        context(null).run(ctx -> {
            var warmer = ctx.getBean(RuntimeWarmer.class);
            assertThat(warmer).isInstanceOf(EmbeddedRuntimeBroker.class);
            assertThat(((EmbeddedRuntimeBroker) warmer).service()).isSameAs(ctx.getBean(RuntimeBrokerService.class));
            warmer.warm(SESSION).toCompletableFuture().join();
        });
    }

    @Test
    void gatesFirstWarmAndReuseButNotDrain() {
        context(null).withBean(DeploymentEvidenceHost.class, () -> host).run(ctx -> {
            var warmer = ctx.getBean(RuntimeWarmer.class);
            var service = ctx.getBean(RuntimeBrokerService.class);
            assertThat(((EmbeddedRuntimeBroker) warmer).service()).isSameAs(service);
            denied(warmer);
            gate.get().replace(1, new DeploymentEvidence.Snapshot(SCOPE, Instant.MAX, Instant.MAX));
            warmer.warm(SESSION).toCompletableFuture().join();
            assertThat(service.warm(SESSION).toCompletableFuture().join()).isNotNull();
            gate.get().replace(2, null);
            denied(warmer);
            service.requestHarnessDrain("tenant", SESSION);
            service.drainHarnessSession("tenant", SESSION).toCompletableFuture().join();
            assertThat(ctx.getBean(RuntimeBindingRepository.class).isHarnessDraining("tenant", SESSION)).isTrue();
        });
    }

    private static void denied(RuntimeWarmer warmer) {
        assertThatThrownBy(() -> warmer.warm(SESSION).toCompletableFuture().join())
                .cause().isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_deployment_evidence_required"));
    }

    @Test
    void hostInParentContextIsFound() {
        var parent = new AnnotationConfigApplicationContext();
        parent.registerBean(DeploymentEvidenceHost.class, () -> host);
        parent.refresh();
        try {
            context(null).withParent(parent).run(ctx -> {
                var warmer = ctx.getBean(RuntimeWarmer.class);
                assertThat(((EmbeddedRuntimeBroker) warmer).service())
                        .isSameAs(ctx.getBean(RuntimeBrokerService.class));
                denied(warmer);
                gate.get().replace(1, new DeploymentEvidence.Snapshot(SCOPE, Instant.MAX, Instant.MAX));
                warmer.warm(SESSION).toCompletableFuture().join();
            });
        } finally {
            parent.close();
        }
    }

    @Test
    void primaryDoesNotMaskAmbiguity() {
        context(null).withBean("first", DeploymentEvidenceHost.class, () -> host, bean -> bean.setPrimary(true))
                .withBean("second", DeploymentEvidenceHost.class, () -> host)
                .run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage(
                        "Expected a single deployment evidence host singleton"));
        assertThat(gate.get()).isNull();
    }

    @Test
    void prototypeHostIsRejected() {
        context(null).withBean("prototype", DeploymentEvidenceHost.class, () -> host,
                        bean -> bean.setScope(ConfigurableBeanFactory.SCOPE_PROTOTYPE))
                .run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage(
                        "Expected a single deployment evidence host singleton"));
        assertThat(gate.get()).isNull();
    }

    @Test
    void nullFactoryResultDoesNotOptOut() {
        context(null).withBean(DeploymentEvidenceHost.class, () -> null)
                .run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseInstanceOf(
                        org.springframework.beans.factory.BeanNotOfRequiredTypeException.class));
    }

    @Test
    void invalidScopeAndFailedAttachmentAbortStartup() {
        context(null).withBean(DeploymentEvidenceHost.class, () -> new DeploymentEvidenceHost(null, gate::set))
                .run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage("Deployment scope required"));
        context(null).withBean(DeploymentEvidenceHost.class, () -> new DeploymentEvidenceHost(SCOPE, evidence -> {
            throw new IllegalStateException("attachment failed");
        })).run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage("attachment failed"));
    }

    @Test
    void failedAttachmentClosesConstructedBroker() {
        try (var construction = mockConstruction(EmbeddedRuntimeBroker.class, (broker, context) -> {
            var service = mock(RuntimeBrokerService.class);
            when(broker.service()).thenReturn(service);
            when(service.requireDeploymentEvidence(any())).thenReturn(mock(DeploymentEvidence.class));
        })) {
            context(null).withBean(DeploymentEvidenceHost.class,
                    () -> new DeploymentEvidenceHost(SCOPE, evidence -> {
                        throw new IllegalStateException("attachment failed");
                    })).run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage("attachment failed"));
            assertThat(construction.constructed()).hasSize(1);
            verify(construction.constructed().get(0)).close();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"enterprise", "untrusted-saas"})
    void hostCannotEnableSharedProfiles(String profile) {
        context(profile).withBean(DeploymentEvidenceHost.class, () -> host)
                .run(ctx -> assertThat(ctx.getStartupFailure()).hasRootCauseMessage(
                        "Shared Managed security profiles are not supported."));
    }

    private static ApplicationContextRunner context(String profile) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var store = mock(AgentStateStore.class);
        when(store.findSessionById(SESSION)).thenReturn(Optional.of(new SessionRecord("tenant", SESSION,
                "qwen-code", null, "ACTIVE", null, null, 0, 0, 1, 1, null, 0)));
        var properties = new ManagedAgentProperties();
        properties.getSecurity().setProfile(profile);
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        var broker = properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setToken("broker-token");
        broker.setCredentialKeyId("test");
        broker.setCredentialKey("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=");
        broker.setProvisioner("static");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setWorkspaceId("workspace");
        broker.setWorkspaceCwd("workspace");
        broker.setIsolationClass("workspace");
        broker.setStaticEndpoint("http://127.0.0.1:9");
        broker.setStaticToken("runtime-token");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getLoopbackAddress());
        return new ApplicationContextRunner().withPropertyValues("qwen.managed-agent.runtime-broker.enabled=true")
                .withUserConfiguration(RuntimeBrokerConfiguration.class, BrokerSecurity.class)
                .withBean(ManagedAgentProperties.class, () -> properties)
                .withBean(ServerProperties.class, () -> server)
                .withBean(WebMvcProperties.class)
                .withBean("managedAgentDataSource", JdbcDataSource.class, () -> source)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> new JdbcTemplate(source))
                .withBean("managedAgentTransactionManager", DataSourceTransactionManager.class,
                        () -> new DataSourceTransactionManager(source))
                .withBean(AgentStateStore.class, () -> store)
                .withInitializer(ctx -> {
                    var beans = ctx.getBeanFactory();
                    beans.registerSingleton("workspaces", mock(JdbcWorkspaceExecutionStore.class));
                    beans.registerSingleton("ssh", mock(SshWorkspaceService.class));
                    beans.registerSingleton("extensions", mock(ManagedExtensionPackageService.class));
                    beans.registerSingleton("commands", mock(ManagedExtensionCommandVerifier.class));
                });
    }
}
