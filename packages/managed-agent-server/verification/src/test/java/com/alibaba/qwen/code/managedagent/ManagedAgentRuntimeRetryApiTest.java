package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-runtime-retry;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
@Import(ManagedAgentServerIntegrationTest.FixtureConfiguration.class)
class ManagedAgentRuntimeRetryApiTest {
    private static final String TENANT = TenantContextFilter.HEADER;

    @Autowired
    private MockMvc mvc;
    @Autowired
    private ObjectMapper mapper;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @MockitoSpyBean
    private RuntimeWarmer runtimeWarmer;

    @Test
    void runtimeRetryWaitsForTheBrokerAndRequiresWorkspaceOperator() throws Exception {
        String tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'ws-retry', 1, 'storage-retry',"
                + " 'Retry Workspace', 'config', 'policy', 'ACTIVE')", tenant);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'ws-retry', ?, 'OPERATOR')", tenant, "actor-a".getBytes(StandardCharsets.UTF_8));
        var created = mvc.perform(
                post("/v1/agents/sessions").principal(actor(tenant)).header(TENANT, tenant)
                        .header("Idempotency-Key", "runtime-retry-contract")
                        .contentType(MediaType.APPLICATION_JSON).content("""
                        {"agent_id":"qwen-code","input":[],"workspace":{"workspace_id":"ws-retry","cwd_relative":"."}}
                        """)).andExpect(status().isAccepted()).andReturn().getResponse();
        String sessionId = mapper.readTree(created.getContentAsString()).path("id").asText();
        assertThat(sessionId).isNotBlank();
        String path = "/v1/agents/sessions/" + sessionId + "/runtime/retry";
        doReturn(true).when(runtimeWarmer).isEnabled();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ? AND workspace_id = 'ws-retry'",
                tenant);
        mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andExpect(status().isForbidden());
        String otherTenant = UUID.randomUUID().toString();
        mvc.perform(post(path).header(TENANT, otherTenant).principal(actor(otherTenant))).andExpect(status().isNotFound());
        mvc.perform(post(path).header(TENANT, tenant)).andExpect(status().isUnauthorized());
        verify(runtimeWarmer, never()).retryInitialWorkspaceRuntime(anyString(), anyString());
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE tenant_id = ? AND workspace_id = 'ws-retry'",
                tenant);

        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andExpect(status().isConflict());
        verify(runtimeWarmer, never()).retryInitialWorkspaceRuntime(anyString(), anyString());
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE' WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);

        var pending = new CompletableFuture<Void>();
        doReturn(pending).when(runtimeWarmer).retryInitialWorkspaceRuntime(tenant, sessionId);
        var request = mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andReturn();
        assertThat(request.getRequest().isAsyncStarted()).isTrue();
        pending.complete(null);
        var done = mvc.perform(asyncDispatch(request)).andExpect(status().isNoContent()).andReturn().getResponse();
        assertThat(done.getContentAsString()).isEmpty();
        assertThat(done.getHeader("Cache-Control")).contains("no-store");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, sessionId)).isZero();
        var retryable = CompletableFuture.<Void>failedFuture(new RuntimeBrokerException(503,
                "backend_only", "Backend detail", true));
        doReturn(retryable).when(runtimeWarmer).retryInitialWorkspaceRuntime(tenant, sessionId);
        var retry = mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andReturn();
        var unavailable = mvc.perform(asyncDispatch(retry)).andExpect(status().isServiceUnavailable())
                .andReturn().getResponse().getContentAsString();
        assertThat(mapper.readTree(unavailable).at("/error/code").asText()).isEqualTo("runtime_retry_pending");
        assertThat(unavailable).doesNotContain("Backend detail");

        doReturn(CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                "runtime_broker_attestation_conflict", "Wrong Worker", false)))
                .when(runtimeWarmer).retryInitialWorkspaceRuntime(tenant, sessionId);
        var rejected = mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andReturn();
        var conflict = mvc.perform(asyncDispatch(rejected)).andExpect(status().isConflict())
                .andReturn().getResponse().getContentAsString();
        assertThat(mapper.readTree(conflict).at("/error/code").asText()).isEqualTo("runtime_retry_unavailable");

        doReturn(CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                "workspace_migrating", "Storage is under maintenance.", false)))
                .when(runtimeWarmer).retryInitialWorkspaceRuntime(tenant, sessionId);
        var fenced = mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andReturn();
        var maintenance = mvc.perform(asyncDispatch(fenced)).andExpect(status().isServiceUnavailable())
                .andReturn().getResponse().getContentAsString();
        assertThat(mapper.readTree(maintenance).at("/error/code").asText()).isEqualTo("runtime_retry_pending");

        var held = new CompletableFuture<Void>();
        doReturn(held).when(runtimeWarmer).retryInitialWorkspaceRuntime(tenant, sessionId);
        var timed = mvc.perform(post(path).header(TENANT, tenant).principal(actor(tenant))).andReturn();
        timed.getAsyncResult(30_000);
        var timeout = mvc.perform(asyncDispatch(timed)).andExpect(status().isServiceUnavailable())
                .andReturn().getResponse().getContentAsString();
        assertThat(mapper.readTree(timeout).at("/error/code").asText()).isEqualTo("runtime_retry_pending");
        assertThat(held).isNotDone();
        held.complete(null);
    }

    private static AuthenticatedTenantActor actor(String tenant) {
        return new AuthenticatedTenantActor() {
            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return "actor-a";
            }

            @Override
            public String getName() {
                return actorId();
            }
        };
    }
}
