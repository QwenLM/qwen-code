package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ToolPublicationControllerTest {
    @ParameterizedTest
    @ValueSource(strings = {"segment", "resource", "seal", "prefix", "finish"})
    void producerRoutesAcceptPendingWorkAndReturnCompletedReplays(String route) throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setEntryConcurrency(1);
        var data = mock(ToolPublicationDataStore.class);
        var controller = new ToolPublicationController(mock(ToolPublicationStore.class), data,
                mock(ToolPublicationAdmissionStore.class), properties);
        var result = new ObjectMapper().createObjectNode().put("state", "PENDING");
        when(data.publishSegment(any(), eq("publication"), eq("token"), eq("operation"),
                eq("stdout"), eq(0), any(), eq(null))).thenReturn(result);
        when(data.publishResource(any(), eq("publication"), eq("token"), eq("operation"),
                eq("content:test"), eq("managed-tool-result-content"), any())).thenReturn(result);
        when(data.seal(any(), eq("publication"), eq("token"), eq("operation"), eq("stdout"),
                eq(1), eq(1L), eq("digest"))).thenReturn(result);
        when(data.prefix(any(), eq("publication"), eq("token"), eq("operation"), eq("stdout")))
                .thenReturn(result);
        when(data.finish(any(), eq("publication"), eq("token"), eq("operation"), any()))
                .thenReturn(result);
        for (String state : new String[] {"PENDING", "SUCCEEDED", "FAILED"}) {
            result.put("state", state);
            var request = new MockHttpServletRequest();
            request.setContent("{\"segmentCount\":1,\"byteLength\":1,\"digest\":\"digest\"}"
                    .getBytes(StandardCharsets.UTF_8));
            var tenant = new TenantContext("tenant", null);
            var response = switch (route) {
                case "segment" -> controller.segment(tenant, "session", "publication", "stdout", 0,
                        "workspace", "token", "operation", null, request);
                case "resource" -> controller.resource(tenant, "session", "publication", "managed-tool-result-content",
                        "content:test", "workspace", "token", "operation", request);
                case "seal" -> controller.seal(tenant, "session", "publication", "stdout", "workspace", "token", "operation", request);
                case "prefix" -> controller.prefix(tenant, "session", "publication", "stdout", "workspace", "token", "operation");
                case "finish" -> controller.finish(tenant, "session", "publication", "workspace", "token", "operation", request);
                default -> throw new AssertionError(route);
            };
            assertThat(response.getStatusCode().value()).isEqualTo(state.equals("PENDING") ? 202 : 200);
            assertThat(response.getBody()).isSameAs(result);
            assertThat(response.getHeaders().getCacheControl()).isEqualTo("no-store");
        }
    }

    @Test
    void fastPathAwaitsVerificationWhenActiveVerifierCompletesAndFallsBackToPending() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setEntryConcurrency(1);
        var data = mock(ToolPublicationDataStore.class);
        var controller = new ToolPublicationController(mock(ToolPublicationStore.class), data,
                mock(ToolPublicationAdmissionStore.class), properties);
        var pending = new ObjectMapper().createObjectNode().put("state", "PENDING");
        var succeeded = new ObjectMapper().createObjectNode().put("state", "SUCCEEDED");
        var failed = new ObjectMapper().createObjectNode().put("state", "FAILED");
        failed.putObject("error").put("status", 409).put("code", "managed_tool_publication_failed");
        when(data.hasActiveVerifier()).thenReturn(true);
        when(data.publishSegment(any(), eq("publication"), eq("token"), eq("op-fast"),
                eq("stdout"), eq(0), any(), eq(null))).thenReturn(pending);
        when(data.awaitVerification(any(), eq("publication"), eq("token"), eq("op-fast"), eq(100L)))
                .thenReturn(succeeded);
        var request = new MockHttpServletRequest();
        request.setContent("hi".getBytes(StandardCharsets.UTF_8));
        var ok = controller.segment(new TenantContext("tenant", null), "session", "publication",
                "stdout", 0, "workspace", "token", "op-fast", null, request);
        assertThat(ok.getStatusCode().value()).isEqualTo(200);
        assertThat(ok.getBody()).isSameAs(succeeded);

        when(data.publishSegment(any(), eq("publication"), eq("token"), eq("op-failed"),
                eq("stdout"), eq(1), any(), eq(null))).thenReturn(pending);
        when(data.awaitVerification(any(), eq("publication"), eq("token"), eq("op-failed"), eq(100L)))
                .thenReturn(failed);
        var terminalRefusal = controller.segment(new TenantContext("tenant", null), "session", "publication",
                "stdout", 1, "workspace", "token", "op-failed", null, request);
        assertThat(terminalRefusal.getStatusCode().value()).isEqualTo(200);
        assertThat(terminalRefusal.getBody()).isSameAs(failed);

        when(data.publishSegment(any(), eq("publication"), eq("token"), eq("op-fallback"),
                eq("stdout"), eq(2), any(), eq(null))).thenReturn(pending);
        when(data.awaitVerification(any(), eq("publication"), eq("token"), eq("op-fallback"), eq(100L)))
                .thenThrow(new IllegalStateException("transient"));
        var accepted = controller.segment(new TenantContext("tenant", null), "session", "publication",
                "stdout", 2, "workspace", "token", "op-fallback", null, request);
        assertThat(accepted.getStatusCode().value()).isEqualTo(202);
        assertThat(accepted.getBody()).isSameAs(pending);
    }

    private static final String TENANT = "tenant";
    private static final String WORKSPACE = "workspace";
    private static final String SESSION = "session";
    private static final String PUBLICATION_URL = "/internal/managed-tool-publications/v1/sessions/"
            + SESSION + "/publications/missing-publication";
    private MockMvc mvc;
    private String writerToken;

    @ParameterizedTest
    @ValueSource(strings = {"/finished", "/admissions/prepare", "/range"})
    void returnsNotFoundForUnknownPublication(String route) throws Exception {
        setupPublicationReads();
        mvc.perform(publicationRequest(route, writerToken))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("managed_tool_publication_unknown"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"/finished", "/admissions/prepare", "/range"})
    void authenticatesWriterBeforeLookingUpPublication(String route) throws Exception {
        setupPublicationReads();
        mvc.perform(publicationRequest(route, "invalid-writer-token-invalid-writer-token"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("writer_credential_invalid"));
    }

    @Test
    void rejectsCoercedOrOverflowedRangeNumbersBeforeReading() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getToolPublication().setEntryConcurrency(1);
        ToolPublicationDataStore data = mock(ToolPublicationDataStore.class);
        ToolPublicationController controller = new ToolPublicationController(
                mock(ToolPublicationStore.class), data,
                mock(ToolPublicationAdmissionStore.class), properties);
        for (String pair : new String[] {
                "\"offset\":\"1\",\"length\":2",
                "\"offset\":1.5,\"length\":2",
                "\"offset\":0,\"length\":4294967297",
                "\"offset\":9223372036854775808,\"length\":1",
                "\"offset\":0,\"length\":\"2\""}) {
            MockHttpServletRequest request = new MockHttpServletRequest();
            request.setContent(("{\"manifestRef\":{},\"expectedIdentity\":{},\"streamId\":\"stdout\","
                    + pair + "}").getBytes(StandardCharsets.UTF_8));
            assertThatThrownBy(() -> controller.range(new TenantContext("tenant", null),
                    "session", "publication", "workspace", "writer-token", request))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessageContaining("Invalid publication range");
        }
        verifyNoInteractions(data);
    }

    private void setupPublicationReads() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:publication-controller-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        DataSourceTransactionManager manager = new DataSourceTransactionManager(source);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getToolPublication().setEntryConcurrency(1);
        WriterCredentialPolicy credentials = new WriterCredentialPolicy(properties);
        JdbcManagedSessionStore sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, credentials);
        writerToken = credentials.issue(TENANT, WORKSPACE, SESSION);
        var grant = new TransactionTemplate(manager).execute(transaction -> sessions.acquireWriter(
                TENANT, SESSION, writerToken, new AcquireWriterRequest(WORKSPACE, "writer", 60_000L)));
        assertThat(grant.writerGeneration()).isEqualTo(1);
        assertThat(sessions.restore(TENANT, WORKSPACE, SESSION, writerToken).state()).isEqualTo("ACTIVE");
        ToolPublicationStore grants = new ToolPublicationStore(jdbc, manager, sessions,
                mock(ToolExecutionRepository.class), mock(RuntimeBindingRepository.class),
                new ToolPublicationStore.Capacity(1024L * 1024 * 1024,
                        1024L * 1024 * 1024, 1024L * 1024 * 1024, 4));
        ToolPublicationDataStore data = new ToolPublicationDataStore(jdbc, manager, grants,
                sessions, mock(ToolPublicationObjectStore.class), Duration.ofSeconds(10),
                Duration.ofSeconds(5), new ToolPublicationDataStore.VerificationBudget(
                        1024 * 1024, Duration.ofMinutes(25)));
        ToolPublicationController controller = new ToolPublicationController(grants, data,
                new ToolPublicationAdmissionStore(jdbc, manager, sessions, data), properties);
        mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new TenantContextFilter(new ObjectMapper()))
                .build();
    }

    private MockHttpServletRequestBuilder publicationRequest(String route, String token) {
        MockHttpServletRequestBuilder request = "/finished".equals(route)
                ? get(PUBLICATION_URL + route) : post(PUBLICATION_URL + route);
        if ("/admissions/prepare".equals(route)) {
            request.header("X-Qwen-Managed-Writer-Id", "writer")
                    .header("X-Qwen-Managed-Writer-Generation", 1)
                    .content("{\"schemaVersion\":1}");
        } else if ("/range".equals(route)) {
            request.content("{\"manifestRef\":{},\"expectedIdentity\":{},"
                    + "\"streamId\":\"stdout\",\"offset\":0,\"length\":1}");
        }
        return request.header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .param("workspaceId", WORKSPACE)
                .contentType(MediaType.APPLICATION_JSON);
    }
}
