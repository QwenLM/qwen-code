package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.net.InetAddress;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ExternalWorkspaceReleaseControllerTest {
    private static final String BODY = "{\"workspaceId\":\"ws-1\",\"provisionRequestId\":\"binding:1\"}";
    private final RuntimeBrokerService broker = mock(RuntimeBrokerService.class);
    private MockMvc mvc;

    @BeforeEach
    void setUp() throws Exception {
        mvc = mvc(broker);
    }

    @Test
    void releasesTheNamedGenerationOfTheTenant() throws Exception {
        when(broker.releaseIdleWorkspace("tenant-1", "ws-1", "binding:1"))
                .thenReturn(CompletableFuture.completedFuture(null));
        mvc.perform(operator().content(BODY.replace("}", ",\"requestId\":\"req-1\"}")))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("X-Request-Id", "req-1"))
                .andExpect(jsonPath("$.released").value(true));
    }

    @Test
    void reportsWhyAWorkspaceIsNotReleased() throws Exception {
        when(broker.releaseIdleWorkspace(any(), any(), any())).thenReturn(CompletableFuture.failedFuture(
                new RuntimeBrokerException(409, "workspace_busy", "A Session still uses this Workspace.", true)));
        mvc.perform(operator().content(BODY)).andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_busy"));
        when(broker.releaseIdleWorkspace(any(), any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("private detail")));
        mvc.perform(operator().content(BODY)).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("runtime_binding_unavailable"));
        mvc(null).perform(operator().content(BODY)).andExpect(status().isServiceUnavailable());
    }

    @Test
    void refusesOtherCallersAndInvalidBodies() throws Exception {
        mvc.perform(post("/internal/managed-workspaces/v1/workspace:release-external").contentType("application/json")
                .header("X-Qwen-Tenant-Id", "tenant-1").content(BODY)).andExpect(status().isForbidden());
        for (String body : List.of("{}", "null", BODY + "{}", BODY.replace("ws-1", "ws/1"), BODY.replace("binding:1", ""),
                BODY.replace("}", ",\"force\":true}"), BODY.replace("}", ",\"requestId\":\"a b\"}"))) {
            mvc.perform(operator().content(body)).andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_external_workspace_release"));
        }
        mvc.perform(operator().content(BODY.replace("ws-1", "a".repeat(17_000)))).andExpect(status().isPayloadTooLarge());
        verify(broker, never()).releaseIdleWorkspace(any(), any(), any());
    }

    private static MockHttpServletRequestBuilder operator() {
        return post("/internal/managed-workspaces/v1/workspace:release-external").contentType("application/json")
                .header("X-Qwen-Tenant-Id", "tenant-1").header("Authorization", "Bearer operator-secret");
    }

    private static MockMvc mvc(RuntimeBrokerService broker) throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        return MockMvcBuilders.standaloneSetup(new ExternalWorkspaceReleaseController(broker, properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(new ObjectMapper())).build();
    }
}
