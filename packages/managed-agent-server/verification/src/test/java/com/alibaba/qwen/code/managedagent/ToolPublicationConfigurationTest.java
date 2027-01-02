package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ToolPublicationConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ToolPublicationConfigurationTest {
    @Test
    void disabledPublicationHasNoImplicitVerificationBudget() {
        var settings = new ManagedAgentProperties().getToolPublication();
        assertThat(settings.isEnabled()).isFalse();
        assertThat(settings.getVerificationConcurrency()).isEqualTo(2);
        assertThat(settings.getVerificationBytesPerSecond()).isNull();
        assertThat(settings.getMaxVerificationTimeout()).isNull();
    }

    @Test
    void verificationRequiresASeparateBoundedPool() {
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setVerificationConcurrency(0);
        assertThatThrownBy(() -> new ToolPublicationConfiguration().toolPublicationVerifier(
                mock(ToolPublicationDataStore.class), properties)).hasMessageContaining("Invalid verification concurrency");
    }

    @Test
    void requiresExplicitBudgetAndRejectsCapacityThatCannotFit() {
        var properties = new ManagedAgentProperties();
        var settings = properties.getToolPublication();
        settings.setOperationTimeout(Duration.ofSeconds(10));
        settings.setClaimTimeout(Duration.ofSeconds(5));
        settings.setExecutionBytes(1024L * 1024 * 1024);
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("deadlines are required");
        settings.setMaxVerificationTimeout(Duration.ofMinutes(20));
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("throughput floor");
        settings.setVerificationBytesPerSecond(1024L);
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("exceeds its configured budget");
        settings.setVerificationBytesPerSecond(1024L * 1024);
        assertThat(data(properties)).isNotNull();
        settings.setMaxVerificationTimeout(Duration.ofMinutes(26));
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("Invalid publication verification budget");
    }

    @Test
    void roundsWorkUpAndNeverClampsAnInsufficientBudget() {
        var budget = new ToolPublicationDataStore.VerificationBudget(1024, Duration.ofSeconds(5));
        assertThat(budget.timeout(Duration.ofSeconds(1), 0)).isEqualTo(Duration.ofSeconds(1));
        assertThat(budget.timeout(Duration.ofSeconds(1), 1025)).isEqualTo(Duration.ofSeconds(3));
        assertThatThrownBy(() -> budget.timeout(Duration.ofSeconds(1), 4097))
                .hasMessageContaining("exceeds its configured budget");
        assertThatThrownBy(() -> budget.timeout(Duration.ofSeconds(1), -1))
                .hasMessageContaining("Invalid publication verification size");
    }

    @Test
    void directStoreConstructorRejectsBaseTimeoutExceedingVerificationMaximum() {
        var budget = new ToolPublicationDataStore.VerificationBudget(1024, Duration.ofSeconds(9));
        assertThatThrownBy(() -> new ToolPublicationDataStore(mock(JdbcTemplate.class),
                mock(PlatformTransactionManager.class), mock(ToolPublicationStore.class),
                mock(JdbcManagedSessionStore.class), mock(ToolPublicationObjectStore.class),
                Duration.ofSeconds(10), Duration.ofSeconds(5), budget))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("exceeds its configured budget");
        var exact = new ToolPublicationDataStore.VerificationBudget(1024, Duration.ofSeconds(10));
        assertThat(new ToolPublicationDataStore(mock(JdbcTemplate.class),
                mock(PlatformTransactionManager.class), mock(ToolPublicationStore.class),
                mock(JdbcManagedSessionStore.class), mock(ToolPublicationObjectStore.class),
                Duration.ofSeconds(10), Duration.ofSeconds(5), exact)).isNotNull();
        assertThat(ToolPublicationDataStore.MAX_VERIFICATION_TIMEOUT)
                .isLessThan(ToolPublicationDataStore.OBSERVATION_TIMEOUT);
    }

    @Test
    void sharedOssFactoryPreservesEndpointSigningAndRetryPolicy() {
        var properties = new ManagedAgentProperties();
        var settings = properties.getToolPublication();
        settings.setOssRegion("cn-hangzhou");
        settings.setOssEndpoint("https://oss-cn-hangzhou.aliyuncs.com");
        settings.setOssBucket("private-test-bucket");
        settings.setServiceBaseUrl("https://test.invalid");
        var credentials = new com.aliyun.oss.common.auth.DefaultCredentialProvider(
                new com.aliyun.oss.common.auth.DefaultCredentials("test", "test"));
        var client = (com.aliyun.oss.OSSClient) com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties, credentials);
        try {
            assertThat(client.getCredentialsProvider()).isSameAs(credentials);
            assertThat(client.getClientConfiguration().getSignatureVersion())
                    .isEqualTo(com.aliyun.oss.common.comm.SignVersion.V4);
            assertThat(client.getClientConfiguration().getMaxErrorRetry()).isEqualTo(1);
            var request = new com.aliyun.oss.common.comm.RequestMessage("private-test-bucket", "key");
            request.setMethod(com.aliyun.oss.HttpMethod.PUT);
            var response = new com.aliyun.oss.common.comm.ResponseMessage(
                    new com.aliyun.oss.common.comm.ServiceClient.Request());
            response.setStatusCode(503);
            assertThat(client.getClientConfiguration().getRetryStrategy().shouldRetry(
                    new com.aliyun.oss.OSSException("write failure"), request, response, 0)).isFalse();
        } finally {
            client.shutdown();
        }
        settings.setOssEndpoint("http://oss-cn-hangzhou.aliyuncs.com");
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties, credentials))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("regional HTTPS");
    }

    private ToolPublicationDataStore data(ManagedAgentProperties properties) {
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedTracer> tracer = mock(ObjectProvider.class);
        when(tracer.getIfAvailable(any())).thenReturn(ManagedTracer.NOOP);
        return new ToolPublicationConfiguration().toolPublicationDataStore(mock(JdbcTemplate.class),
                mock(PlatformTransactionManager.class), mock(ToolPublicationStore.class),
                mock(JdbcManagedSessionStore.class), mock(ToolPublicationObjectStore.class), properties, tracer);
    }
}
