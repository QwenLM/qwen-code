package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ManagedUsageRollupStore;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.RollupRecordInput;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedUsageStatusControllerTest {
    private static final Instant NOW = Instant.parse("2026-12-19T12:30:00Z");
    private static final long HOUR_12 = Instant.parse("2026-12-19T12:00:00Z").toEpochMilli();

    private MockMvc mvc;
    private ManagedUsageRollupService service;

    @BeforeEach
    void setUp() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:usage-status-ctrl-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        source.setUser("sa");
        source.setPassword("");
        ManagedSchema.initialize(source);

        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES ('tenant-a', 'ws-1', 1, 'storage-1', 'Primary WS', ?, ?, 'ACTIVE')",
                "cfg".getBytes(StandardCharsets.UTF_8),
                "pol".getBytes(StandardCharsets.UTF_8));
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant-a', 'ws-1', 'actor-1', 'READER')");

        ManagedUsageRollupStore store = new ManagedUsageRollupStore(jdbc);
        JdbcManagedWorkspaceRegistry workspaces = new JdbcManagedWorkspaceRegistry(jdbc);
        service = new ManagedUsageRollupService(
                store, workspaces, Clock.fixed(NOW, ZoneOffset.UTC), Runnable::run);

        service.recordSettledUsage(new RollupRecordInput(
                "tenant-a", "ws-1", "main", null, "qwen3-coder-plus", HOUR_12,
                4, 3, 1, 2000, 600, 800, 2000, 4,
                800, 4, 5200, 3, 600, 600, 5400,
                2, 1, 0, 0, 0, 900, 1, 200, 2));

        mvc = MockMvcBuilders.standaloneSetup(new ManagedUsageStatusController(service))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
    }

    @Test
    void usageAndPerformanceEndpointsReturnNoStoreAndContainNoPhysicalFields() throws Exception {
        String usageJson = mvc.perform(post("/api/agent/web-shell/v1/status/usage/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-a", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"range\":\"7d\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.schemaVersion").value("managed-usage-rollup.v1"))
                .andExpect(jsonPath("$.workspaceScope").value("authorized_all"))
                .andExpect(jsonPath("$.totals.requestsTotal").value(4))
                .andExpect(jsonPath("$.totals.cacheHitUnknown").value(false))
                .andExpect(jsonPath("$.totals.cacheHitRate").value(0.4))
                .andReturn()
                .getResponse()
                .getContentAsString();

        String perfJson = mvc.perform(post("/api/agent/web-shell/v1/status/performance/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-a", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws-1\",\"range\":\"24h\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.schemaVersion").value("managed-performance-slo.v1"))
                .andExpect(jsonPath("$.workspaceScope").value("single"))
                .andExpect(jsonPath("$.summary.effectiveOutputTokensPerSec").value(100.0))
                .andExpect(jsonPath("$.summary.retryRate").value(0.5))
                .andExpect(jsonPath("$.failures.rateLimit429").value(1))
                .andReturn()
                .getResponse()
                .getContentAsString();

        for (String payload : new String[] {usageJson, perfJson}) {
            assertThat(payload)
                    .doesNotContain("pid")
                    .doesNotContain("runtime_endpoint")
                    .doesNotContain("binding_id")
                    .doesNotContain("boot_id")
                    .doesNotContain("storage_id")
                    .doesNotContain("stackTrace");
        }
    }

    @Test
    void endpointsRequireTrustedActorAndFailClosedOnUnauthorizedWorkspace() throws Exception {
        mvc.perform(post("/api/agent/web-shell/v1/status/usage/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-a", null))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));

        mvc.perform(post("/api/agent/web-shell/v1/status/performance/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-a", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws-unauthorized\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("workspace_not_found"));

        mvc.perform(post("/api/agent/web-shell/v1/status/usage/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-a", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"range\":\"invalid\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_usage_query"));
    }
}
