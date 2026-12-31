package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import jakarta.websocket.server.ServerContainer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.web.context.ConfigurableWebApplicationContext;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:runtime-broker-config;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.harness.capability-digest=sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "qwen.managed-agent.runtime-broker.enabled=true",
        "qwen.managed-agent.runtime-broker.token=broker-token",
        "qwen.managed-agent.runtime-broker.credential-key-id=test-key",
        "qwen.managed-agent.runtime-broker.credential-key="
                + "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
        "qwen.managed-agent.runtime-broker.previous-credential-keys.previous-key="
                + "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=",
        "qwen.managed-agent.runtime-broker.provisioner=static",
        "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
        "qwen.managed-agent.runtime-broker.workspace-id=workspace",
        "qwen.managed-agent.runtime-broker.workspace-cwd=workspace",
        "qwen.managed-agent.runtime-broker.isolation-class=workspace",
        "qwen.managed-agent.runtime-broker.static-endpoint=http://127.0.0.1:9",
        "qwen.managed-agent.runtime-broker.static-token=runtime-token"
})
@ContextConfiguration(initializers =
        RuntimeBrokerConfigurationIntegrationTest.PublishWebSocketContainer.class)
class RuntimeBrokerConfigurationIntegrationTest {
    @Autowired
    private RuntimeWarmer runtimeWarmer;
    @Autowired
    private RuntimeBindingRepository bindingRepository;
    @Autowired
    private RuntimeSessionRepository sessionRepository;
    @Autowired
    private ToolExecutionRepository executionRepository;
    @Autowired
    private SecretProtector secretProtector;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbcTemplate;
    @Autowired
    private org.springframework.context.ApplicationContext context;

    @Test
    void recoveryTickRunsOnADedicatedScheduler() throws Exception {
        assertThat(context.containsBean("runtimeRecoveryScheduler")).isTrue();
        assertThat(context.getBean("runtimeRecoveryScheduler"))
                .isNotSameAs(context.getBean("managedAgentScheduler"));
        assertThat(context.containsBean("runtimeRetentionScheduler")).isTrue();
        assertThat(context.getBean("runtimeRetentionScheduler"))
                .isNotSameAs(context.getBean("managedAgentScheduler"));
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRetentionJob.class))
                .isNotNull();
        var scheduled = EmbeddedRuntimeBroker.class.getMethod("recoverSavedRuntimes")
                .getAnnotation(org.springframework.scheduling.annotation.Scheduled.class);
        assertThat(scheduled.scheduler()).isEqualTo("runtimeRecoveryScheduler");
    }

    @Test
    void selectsTheEmbeddedBrokerAsTheRuntimeWarmer() {
        assertThat(runtimeWarmer).isInstanceOf(EmbeddedRuntimeBroker.class);
        assertThat(bindingRepository)
                .isInstanceOf(JdbcRuntimeBindingRepository.class);
        assertThat(sessionRepository)
                .isInstanceOf(JdbcRuntimeSessionRepository.class);
        assertThat(executionRepository)
                .isInstanceOf(JdbcToolExecutionRepository.class);
        assertThat(secretProtector).isNotNull();
        assertThat(columnCount("provision_seed_ciphertext")).isEqualTo(1);
        assertThat(columnCount("runtime_credential_ciphertext")).isEqualTo(1);
        assertThat(columnCount("runtime_token")).isZero();
    }

    @Test
    void forwardsTheRetryToTheBrokerForTheOriginalSession() {
        jdbcTemplate.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('retry-tenant', 'retry-session', 'qwen-code', 1, 1)");
        jdbcTemplate.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('retry-tenant', 'retry-session', 'SESSION', '', 1)");
        assertThatThrownBy(() -> runtimeWarmer.retryInitialWorkspaceRuntime("retry-tenant", "retry-session")
                .toCompletableFuture().join()).cause().isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("runtime_broker_recovery_blocked"));
    }

    @Test
    void decryptsCredentialsWrittenWithAConfiguredPreviousKey() {
        byte[] previousKey = new byte[32];
        Arrays.fill(previousKey, (byte) 2);
        byte[] plaintext = "previous-runtime-secret"
                .getBytes(StandardCharsets.UTF_8);
        var encrypted = new AesGcmSecretProtector("previous-key", previousKey)
                .protect("binding-1", plaintext);

        assertThat(secretProtector.unprotect("binding-1", encrypted))
                .containsExactly(plaintext);
        assertThat(secretProtector.protect("binding-2", plaintext).getKeyId())
                .isEqualTo("test-key");
    }

    @Test
    void wiresTheTerminalEndpointThroughTheRealServletEntry() {
        // With the Broker on, the API component scan creates the ticket
        // controller; the only producers of its dependencies are
        // TerminalWebSocketConfig's beans, which the servlet configuration
        // must import. A missing import fails the whole context at startup
        // (NoSuchBeanDefinitionException), even with the web-terminal opt-in
        // still off — the isolated config test cannot catch that wiring.
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.api.TerminalTicketStore.class))
                .isNotNull();
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService.class))
                .isNotNull();
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.api.TerminalTicketController.class))
                .isNotNull();
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService.class))
                .isNotNull();
        assertThat(context.getBean(
                com.alibaba.qwen.code.managedagent.api.UserShellController.class))
                .isNotNull();
    }

    private Integer columnCount(String columnName) {
        return jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM information_schema.columns "
                        + "WHERE table_name = 'ma_runtime_binding' "
                        + "AND column_name = ?",
                Integer.class, columnName);
    }

    /**
     * The mock servlet context never runs the container's WebSocket
     * initializer, so the terminal {@code ServletServerContainerFactoryBean}
     * finds no {@code ServerContainer} to bind its buffer ceiling to. Publish
     * a stub before the context refreshes; the wiring under test is untouched.
     */
    static class PublishWebSocketContainer
            implements ApplicationContextInitializer<ConfigurableApplicationContext> {
        @Override
        public void initialize(ConfigurableApplicationContext context) {
            if (context instanceof ConfigurableWebApplicationContext webContext
                    && webContext.getServletContext() != null) {
                webContext.getServletContext().setAttribute(
                        "jakarta.websocket.server.ServerContainer",
                        mock(ServerContainer.class));
            }
        }
    }
}
