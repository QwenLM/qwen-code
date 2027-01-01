package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ExternalStorageRegistrationController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.net.InetAddress;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ExternalStorageUpdateCapabilitiesHttpTest {
    private static final String ROUTE = "/internal/managed-workspaces/v1/storage:update-capabilities";
    private final ObjectMapper json = new ObjectMapper();
    private ExternalStorageRegistrationStore store;
    private MockMvc mvc;

    @BeforeEach
    void setUp() throws Exception {
        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:external-cap-http-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "sa", "");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        store = new ExternalStorageRegistrationStore(jdbc, manager);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new ExternalStorageRegistrationController(store,
                        new ExternalWorkspaceMaterializationStore(jdbc, manager), properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json))
                .build();

        store.registerExternalStorage("tenant-1", "idem-http-1", new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", "phys-http-1", 1),
                new StorageAlias("pw_ws_http", "/workspace", "/workspace", "session", "actor-alice", true)));
    }

    @Test
    void updatesCapabilitiesReturnsReceiptHeadersAndEnforcesValidationLimitsAndOwnership() throws Exception {
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", false,
                        "requestId", "req-cap-1"))))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Request-Id", "req-cap-1"))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.tenantWorkspaceId").value("pw_ws_http"))
                .andExpect(jsonPath("$.providerId").value("worker-gateway"))
                .andExpect(jsonPath("$.foregroundShellSupported").value(false))
                .andExpect(jsonPath("$.updated").value(true));

        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", false,
                        "requestId", "req-cap-2"))))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Request-Id", "req-cap-2"))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.updated").value(false));

        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http"))))
                .andExpect(status().isBadRequest())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.error.code").value("invalid_external_storage_capability_update"));

        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", true,
                        "unexpectedField", "nope"))))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_external_storage_capability_update"));

        String oversized = "{\"providerId\":\"worker-gateway\",\"tenantWorkspaceId\":\"pw_ws_http\","
                + "\"foregroundShellSupported\":false,\"requestId\":\"" + "a".repeat(17_000) + "\"}";
        mvc.perform(operator().content(oversized))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code").value("payload_too_large"));

        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "other-provider",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", false))))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("external_storage_provider_mismatch"));

        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_missing",
                        "foregroundShellSupported", false))))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("external_storage_not_found"));
    }

    @Test
    void rejectsNonBooleanGrepWithoutChangingEitherCapability() throws Exception {
        for (Object value : List.of(-1, 0, "true", "false", "")) {
            mvc.perform(operator().content(json.writeValueAsBytes(Map.of(
                            "providerId", "worker-gateway",
                            "tenantWorkspaceId", "pw_ws_http",
                            "foregroundShellSupported", true,
                            "grepSupported", value))))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_external_storage_capability_update"));
        }
        var stored = store.find("tenant-1", "pw_ws_http").orElseThrow();
        assertThat(stored.foregroundShellSupported()).isNull();
        assertThat(stored.grepSupported()).isNull();
    }

    @Test
    void acceptsOptionalGrepSupportedWhileRemainingCompatibleWithLegacyRequests() throws Exception {
        // Legacy request omitting grepSupported succeeds and omits grepSupported from receipt.
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", true))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.foregroundShellSupported").value(true))
                .andExpect(jsonPath("$.grepSupported").doesNotExist())
                .andExpect(jsonPath("$.updated").value(true));

        // Upgraded gateway sets grepSupported=true.
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", true,
                        "grepSupported", true))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.foregroundShellSupported").value(true))
                .andExpect(jsonPath("$.grepSupported").value(true))
                .andExpect(jsonPath("$.updated").value(true));

        // Repeating same capabilities is idempotent (updated=false).
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", true,
                        "grepSupported", true))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.grepSupported").value(true))
                .andExpect(jsonPath("$.updated").value(false));

        // Downgrading grepSupported to false updates persisted state.
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", true,
                        "grepSupported", false))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.grepSupported").value(false))
                .andExpect(jsonPath("$.updated").value(true));

        // Legacy request omitting grepSupported preserves persisted grepSupported=false.
        mvc.perform(operator().content(json.writeValueAsString(Map.of(
                        "providerId", "worker-gateway",
                        "tenantWorkspaceId", "pw_ws_http",
                        "foregroundShellSupported", false))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.foregroundShellSupported").value(false))
                .andExpect(jsonPath("$.grepSupported").value(false))
                .andExpect(jsonPath("$.updated").value(true));
    }

    private static MockHttpServletRequestBuilder operator() {
        return post(ROUTE)
                .with(req -> {
                    req.setRemoteAddr("127.0.0.1");
                    return req;
                })
                .header("Authorization", "Bearer operator-secret")
                .header(TenantContextFilter.HEADER, "tenant-1")
                .contentType("application/json");
    }
}
