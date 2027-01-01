package com.alibaba.qwen.code.managedagent.starter;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.DeploymentEvidenceHost;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;

import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedAgentStarterTest {
    private static final DeploymentEvidence.Scope SCOPE =
            new DeploymentEvidence.Scope("provider", "pool", "revision", "policy", "trust");
    private ApplicationContextRunner runner() {
        return new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(
                        ManagedAgentAutoConfiguration.class,
                        JacksonAutoConfiguration.class,
                        TaskSchedulingAutoConfiguration.class));
    }

    @Test
    void dependencyAloneKeepsManagedResourcesDisabled() {
        runner().run(context -> {
            assertThat(context).hasNotFailed();
            assertThat(context.getBeansOfType(ManagedAgentService.class)).isEmpty();
            assertThat(context.getBeansOfType(DataSource.class)).isEmpty();
            assertThat(context.containsBean("managedAgentExecutor")).isFalse();
            assertThat(context.containsBean("managedAgentDataSource")).isFalse();
        });
    }

    @Test
    void explicitEnableStartsJavaServicesWithoutServletSurfaces() {
        runner().withPropertyValues(
                "qwen.managed-agent.enabled=true",
                "qwen.managed-agent.datasource.url=" + url())
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context.getBean(ManagedAgentService.class)).isNotNull();
                    assertThat(context.getBeansWithAnnotation(RestController.class)).isEmpty();
                    assertThat(context.getBeansOfType(TenantContextFilter.class)).isEmpty();
                });
    }

    @Test
    void coexistsWithExplicitManagedAgentConfigurationImport() {
        runner().withUserConfiguration(ExplicitHostImport.class)
                .withPropertyValues(
                        "qwen.managed-agent.enabled=true",
                        "qwen.managed-agent.datasource.url=" + url())
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context.getBean(ManagedAgentService.class)).isNotNull();
                });
    }

    @Test
    void servletHostWithRuntimeBrokerBootsWithoutTerminalBean() {
        brokerRunner().run(context -> {
            assertThat(context).hasNotFailed();
            assertThat(context.getBean(ManagedAgentService.class)).isNotNull();
        });
    }

    @Test
    void sharedProfilesRejectBeforeHostAttachment() {
        for (String profile : new String[] {"enterprise", "untrusted-saas"}) {
            AtomicInteger attachments = new AtomicInteger();
            brokerRunner()
                    .withBean(DeploymentEvidenceHost.class,
                            () -> new DeploymentEvidenceHost(SCOPE, ignored -> attachments.incrementAndGet()))
                    .withPropertyValues("qwen.managed-agent.security.profile=" + profile)
                    .run(context -> {
                        assertThat(context).hasFailed();
                        assertThat(context.getStartupFailure()).hasRootCauseMessage(
                                "Shared Managed security profiles are not supported.");
                        assertThat(attachments.get()).isZero();
                    });
        }
    }

    @Test
    void sharedProfilesRejectWithoutHost() {
        for (String profile : new String[] {"enterprise", "untrusted-saas"}) {
            brokerRunner()
                    .withPropertyValues("qwen.managed-agent.security.profile=" + profile)
                    .run(context -> {
                        assertThat(context).hasFailed();
                        assertThat(context.getStartupFailure()).hasRootCauseMessage(
                                "Shared Managed security profiles are not supported.");
                    });
        }
    }

    @Test
    void unknownProfilesRejectWithoutHost() {
        brokerRunner()
                .withPropertyValues("qwen.managed-agent.security.profile=unrecognised")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure()).hasRootCauseMessage(
                            "Unknown Managed security profile.");
                });
    }

    @Test
    void hostStartsWhenSecurityProfileOmitted() {
        AtomicInteger attachments = new AtomicInteger();
        brokerRunner()
                .withBean(DeploymentEvidenceHost.class,
                        () -> new DeploymentEvidenceHost(SCOPE, ignored -> attachments.incrementAndGet()))
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context.getBean(EmbeddedRuntimeBroker.class)).isNotNull();
                    assertThat(attachments.get()).isEqualTo(1);
                });
    }

    private static WebApplicationContextRunner brokerRunner() {
        return new WebApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(
                        ManagedAgentAutoConfiguration.class,
                        JacksonAutoConfiguration.class,
                        TaskSchedulingAutoConfiguration.class))
                .withPropertyValues(
                        "qwen.managed-agent.enabled=true",
                        "qwen.managed-agent.datasource.url=" + url(),
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.provisioner=static",
                        "qwen.managed-agent.runtime-broker.isolation-class=workspace",
                        "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "qwen.managed-agent.runtime-broker.workspace-id=ws-1",
                        "qwen.managed-agent.runtime-broker.workspace-generation=1",
                        "qwen.managed-agent.runtime-broker.workspace-cwd=/tmp",
                        "qwen.managed-agent.runtime-broker.static-endpoint=http://127.0.0.1:9",
                        "qwen.managed-agent.runtime-broker.static-token=tok",
                        "qwen.managed-agent.runtime-broker.token=broker-tok",
                        "qwen.managed-agent.harness.capability-digest=cap-1",
                        "qwen.managed-agent.runtime-broker.credential-key-id=k1",
                        "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=");
    }

    @Configuration(proxyBeanMethods = false)
    @Import(ManagedAgentConfiguration.class)
    static class ExplicitHostImport {
    }

    @Test
    void validationOnlyRejectsAnEmptyCatalogWithoutCreatingTables() {
        String url = url();
        runner().withPropertyValues(
                "qwen.managed-agent.enabled=true",
                "qwen.managed-agent.schema.initialize-enabled=false",
                "qwen.managed-agent.datasource.url=" + url)
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .hasStackTraceContaining("Managed schema validation failed");
                });
        try (var connection = java.sql.DriverManager.getConnection(url, "", "");
                var tables = connection.getMetaData().getTables(connection.getCatalog(), null, "ma_%", new String[] {"TABLE"})) {
            assertThat(tables.next()).isFalse();
        } catch (java.sql.SQLException failure) {
            throw new AssertionError(failure);
        }
    }

    private static String url() {
        return "jdbc:h2:mem:starter-test-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1";
    }
}
