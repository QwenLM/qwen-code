package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ManagedWorkspaceOrderStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.UUID;

import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.empty;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class WorkspaceOrderControllerTest {
    private static final String TENANT = "tenant-order";
    private ManagedSchemaJdbcTemplate jdbc;
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:ws-order-ctrl-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var mapper = new ObjectMapper();
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var orderStore = new ManagedWorkspaceOrderStore(jdbc, registry);
        var discovery = new WorkspaceDiscoveryController(
                new WorkspaceDiscoveryService(registry, mapper),
                mock(WorkspaceCreationStore.class),
                new ManagedAgentProperties(),
                mock(ManagedArtifactReader.class));
        discovery.configureWorkspaceOrder(orderStore);
        mvc = MockMvcBuilders.standaloneSetup(new WorkspaceOrderController(orderStore), discovery)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(mapper))
                .build();
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, display_name, workspace_generation,"
                        + " storage_id, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-a', 'Alpha', 1, 'st-a', 'cfg', 'pol', 'ACTIVE')",
                TENANT);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, display_name, workspace_generation,"
                        + " storage_id, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-b', 'Beta', 1, 'st-b', 'cfg', 'pol', 'ACTIVE')",
                TENANT);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-a', 'actor-1', 'OPERATOR')",
                TENANT);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-b', 'actor-1', 'READER')",
                TENANT);
    }

    @Test
    void queriesSetsAndAdvertisesWorkspaceOrderCapability() throws Exception {
        AuthenticatedTenantActor principal = actor(TENANT, "actor-1");

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities.workspaceOrder").value(true));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/query")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.workspaceIds", empty()));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/set")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceIds\":[\"ws-b\",\"ws-unknown\",\"ws-a\",\"ws-b\"]}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.workspaceIds", contains("ws-b", "ws-a")));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/query")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspaceIds", contains("ws-b", "ws-a")));
    }

    @Test
    void rejectsUnauthenticatedAndUnknownFields() throws Exception {
        AuthenticatedTenantActor principal = actor(TENANT, "actor-1");

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/query")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/set")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/set")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceIds\":[],\"extra\":1}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));

        mvc.perform(post("/api/agent/web-shell/v1/workspaces/order/query")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(principal)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"extra\":1}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    @Test
    void reportsConcurrentConflictWithoutPretendingSuccess() throws Exception {
        var store = mock(ManagedWorkspaceOrderStore.class);
        org.mockito.Mockito.when(store.set(
                        org.mockito.ArgumentMatchers.any(),
                        org.mockito.ArgumentMatchers.any(),
                        org.mockito.ArgumentMatchers.any()))
                .thenThrow(new com.alibaba.qwen.code.managedagent.exception.ManagedAgentException(
                        409, "workspace_order_conflict", "retry"));
        var conflictMvc = MockMvcBuilders
                .standaloneSetup(new WorkspaceOrderController(store))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(new ObjectMapper()))
                .build();

        conflictMvc.perform(post("/api/agent/web-shell/v1/workspaces/order/set")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .principal(actor(TENANT, "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceIds\":[]}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_order_conflict"));
    }

    private static AuthenticatedTenantActor actor(String tenantId, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String tenantId() {
                return tenantId;
            }

            @Override
            public String actorId() {
                return actorId;
            }

            @Override
            public String getName() {
                return actorId;
            }
        };
    }
}
