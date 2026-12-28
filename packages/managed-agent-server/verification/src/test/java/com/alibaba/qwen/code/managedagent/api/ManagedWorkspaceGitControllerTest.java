package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitInspector;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.Jackson2ObjectMapperBuilder;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

class ManagedWorkspaceGitControllerTest {
    private final ObjectMapper mapper = Jackson2ObjectMapperBuilder.json().build();

    private static MockMvc http(WorkspaceFileStore files, WorkspaceGitInspector inspector, ObjectMapper mapper) {
        return MockMvcBuilders.standaloneSetup(new ManagedWorkspaceGitController(files, inspector, mapper))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
    }

    private static Map<String, Object> reply(String patch) {
        return Map.of("operation", "patch", "data", Map.of("v", 1, "patch", patch));
    }

    @Test
    void inspectRequiresBodyAndDoesNotCacheSessionData() throws Exception {
        var files = mock(WorkspaceFileStore.class);
        var inspector = mock(WorkspaceGitInspector.class);
        var controller = new ManagedWorkspaceGitController(files, inspector, mapper);
        var tenant = new TenantContext("tenant", "actor");
        assertThatThrownBy(() -> controller.inspect(tenant, null)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getStatus()).isEqualTo(400));
        verifyNoInteractions(files, inspector);
        Map<String, Object> request = Map.of("sessionId", "s", "operation", "changes");
        Map<String, Object> result = Map.of("operation", "changes", "data", Map.of());
        when(inspector.inspect("tenant", "actor", request)).thenReturn(result);
        var response = controller.inspect(tenant, request);
        assertThat(response.getBody()).isEqualTo(mapper.writeValueAsBytes(result));
        assertThat(response.getHeaders().getCacheControl()).contains("no-store");
    }

    @Test
    void inspectLimitsTheSerializedHttpBytesWithoutTruncatingContent() throws Exception {
        var files = mock(WorkspaceFileStore.class);
        var inspector = mock(WorkspaceGitInspector.class);
        var escaped = Jackson2ObjectMapperBuilder.json().featuresToEnable(JsonGenerator.Feature.ESCAPE_NON_ASCII).build();
        MockMvc mvc = http(files, inspector, escaped);
        var request = Map.of("sessionId", "s", "operation", "patch", "snapshot", "a".repeat(64));

        String emojiPatch = "diff --git a/f b/f\n+" + "😀".repeat(1_000) + "\n";
        when(inspector.inspect(any(), any(), any())).thenReturn(reply(emojiPatch));
        var ok = mvc.perform(post("/api/agent/web-shell/v1/workspaces/git/inspect")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(request)))
                .andReturn().getResponse();
        assertThat(ok.getStatus()).isEqualTo(200);
        assertThat(ok.getContentType()).startsWith(MediaType.APPLICATION_JSON_VALUE);
        assertThat(ok.getHeader("Cache-Control")).contains("no-store");
        byte[] body = ok.getContentAsByteArray();
        assertThat(body.length).isLessThanOrEqualTo(2097152);
        assertThat(escaped.readTree(body).get("data").get("patch").asText()).isEqualTo(emojiPatch);

        String exact = "x".repeat(2097152 - mapper.writeValueAsBytes(reply("")).length);
        assertThat(mapper.writeValueAsBytes(reply(exact)).length).isEqualTo(2097152);
        when(inspector.inspect(any(), any(), any())).thenReturn(reply(exact));
        var boundary = mvc.perform(post("/api/agent/web-shell/v1/workspaces/git/inspect")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(request)))
                .andReturn().getResponse();
        assertThat(boundary.getStatus()).isEqualTo(200);
        assertThat(boundary.getContentAsByteArray()).hasSize(2097152);
        assertThat(escaped.readTree(boundary.getContentAsByteArray()).get("data").get("patch").asText()).isEqualTo(exact);

        when(inspector.inspect(any(), any(), any())).thenReturn(reply(exact + "x"));
        var over = mvc.perform(post("/api/agent/web-shell/v1/workspaces/git/inspect")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(request)))
                .andReturn().getResponse();
        assertThat(over.getStatus()).isEqualTo(409);
        assertThat(over.getContentAsString(StandardCharsets.UTF_8)).contains("workspace_git_too_large");

        String big = "diff --git a/f b/f\n+" + "😀".repeat(200_000) + "\n";
        assertThat(big.length()).isLessThan(2097152);
        assertThat(escaped.writeValueAsBytes(reply(big)).length).isGreaterThan(2097152);
        when(inspector.inspect(any(), any(), any())).thenReturn(reply(big));
        var bigMvc = mvc.perform(post("/api/agent/web-shell/v1/workspaces/git/inspect")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(request)))
                .andReturn().getResponse();
        assertThat(bigMvc.getStatus()).isEqualTo(409);
        assertThat(bigMvc.getContentAsString(StandardCharsets.UTF_8)).contains("workspace_git_too_large");
    }

    @Test
    void mapsNullAndInvalidCwdBodiesToInvalidRequestWithoutDispatch() {
        var files = mock(WorkspaceFileStore.class);
        var inspector = mock(WorkspaceGitInspector.class);
        var controller = new ManagedWorkspaceGitController(files, inspector, mapper);
        var tenant = new TenantContext("tenant", "actor");
        for (var bad : List.<Map<String, Object>>of(Map.of(), Map.of("sessionId", "s", "workspaceId", "ws"),
                Map.of("workspaceId", "ws", "cwdRelative", "../x", "operation", "status"))) {
            assertThatThrownBy(() -> controller.read(tenant, bad)).isInstanceOfSatisfying(ManagedAgentException.class,
                    e -> {
                        assertThat(e.getStatus()).isEqualTo(400);
                        assertThat(e.getCode()).isEqualTo("invalid_request");
                    });
        }
        assertThatThrownBy(() -> controller.read(tenant, null)).isInstanceOfSatisfying(ManagedAgentException.class,
                e -> assertThat(e.getStatus()).isEqualTo(400));
        verifyNoInteractions(files, inspector);

        when(files.git(any(), any(), any(), any())).thenReturn(Map.of("operation", "status", "data", Map.of()));
        var ok = controller.read(tenant, Map.of("sessionId", "s1", "operation", "status"));
        assertThat(ok.getStatusCode().value()).isEqualTo(200);
        assertThat(ok.getHeaders().getCacheControl()).contains("no-store");
    }
}
