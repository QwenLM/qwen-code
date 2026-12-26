package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileUploadStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class WorkspaceFileSaveControllerTest {
    private final String id = UUID.randomUUID().toString();
    private final String revision = "a".repeat(64);
    private final String hash = "b".repeat(64);
    private final WorkspaceFileUploadStore store = mock(WorkspaceFileUploadStore.class);
    private final ObjectMapper mapper = new ObjectMapper();
    private MockMvc mvc;

    @BeforeEach
    void setup() {
        mvc = MockMvcBuilders.standaloneSetup(new WorkspaceFileSaveController(store, mapper))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
    }

    private MockHttpServletRequestBuilder request(String body) {
        return post("/api/agent/web-shell/v1/workspaces/files/save")
                .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                .contentType(MediaType.APPLICATION_JSON).content(body);
    }

    @Test
    void preservesOriginalTextAndExposesOnlyTheResult() throws Exception {
        String text = "\ufeffprivate-source\r\n";
        var input = new WorkspaceFileSaveController.SaveRequest("session", null, null, "a", revision, hash, id, text);
        assertThat(input.toString()).doesNotContain("private-source");
        when(store.save("tenant", "actor", new WorkspaceFileStore.Locator("session", null, null), "a", revision, hash, id, text))
                .thenReturn(new WorkspaceFileUploadStore.UploadResult(revision, id, "a", 19, "c".repeat(64)));
        mvc.perform(request(mapper.writeValueAsString(input)))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.uploadId").value(id)).andExpect(jsonPath("$.text").doesNotExist());
    }

    @Test
    void forwardsEmptyWorkspaceSaveAndPropagatesConflict() throws Exception {
        var input = new WorkspaceFileSaveController.SaveRequest(null, "workspace", ".", "a", revision, hash, id, "");
        when(store.save("tenant", "actor", new WorkspaceFileStore.Locator(null, "workspace", "."), "a", revision, hash, id, ""))
                .thenThrow(new ManagedAgentException(409, "ssh_runtime_file_hash_mismatch", "Conflict"));
        mvc.perform(request(mapper.writeValueAsString(input))).andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("ssh_runtime_file_hash_mismatch"));
    }

    @Test
    void rejectsMissingActorMixedScopeAndAmbiguousOrUnboundedJson() throws Exception {
        mvc.perform(request("{}").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", null)))
                .andExpect(status().isUnauthorized());
        mvc.perform(request("{}").header("Content-Encoding", "gzip")).andExpect(status().isUnsupportedMediaType());
        mvc.perform(request("{}").contentType(MediaType.APPLICATION_OCTET_STREAM)).andExpect(status().isUnsupportedMediaType());
        mvc.perform(request(" ".repeat(2 * 1024 * 1024 + 1))).andExpect(status().is(413));
        for (String body : List.of("null", "{}", "{\"workspaceId\":\"w\"}", "{\"sessionId\":\"s\",\"cwdRelative\":\".\"}",
                "{\"sessionId\":\"s\",\"extra\":1}", "{\"sessionId\":\"s\",\"text\":false}", "{\"sessionId\":\"s\"}{}",
                "{\"sessionId\":\"s\",\"text\":1}", "{\"sessionId\":\"s\",\"text\":\"a\",\"text\":\"b\"}")) {
            mvc.perform(request(body)).andExpect(status().isBadRequest());
        }
        mvc.perform(request("{}").header("Content-Encoding", "identity").header("Content-Encoding", "gzip"))
                .andExpect(status().isUnsupportedMediaType());
        verifyNoInteractions(store);
    }
}
