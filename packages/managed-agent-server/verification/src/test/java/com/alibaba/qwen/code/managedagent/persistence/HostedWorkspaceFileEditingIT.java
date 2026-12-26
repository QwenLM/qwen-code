package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.WorkspaceFileController;
import com.alibaba.qwen.code.managedagent.api.WorkspaceFileSaveController;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.http.MediaType;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class HostedWorkspaceFileEditingIT extends WorkspaceFileStoreFixture {
    private final ObjectMapper json = new ObjectMapper();
    private MockMvc mvc;

    @Override
    StorageIdentityReader identities() {
        return new NativeStorageIdentityReader();
    }

    @Test
    @Timeout(90)
    void webShellReadsWholeFilesAndCommitsOnlyTheVersionItOpened() throws Exception {
        var broker = properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setStateDirectory(temp.toRealPath().resolve("state").toString());
        broker.setNodeExecutable(System.getProperty("node.executable", "node"));
        broker.setWorkerEntry(Path.of(System.getProperty("qwen.cli.entry")).toAbsolutePath().normalize().toString());
        var uploads = VerificationFixtures.configure(new WorkspaceFileUploadStore(files, registry, guard, ssh,
                properties, jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), json, Runnable::run));
        mvc = MockMvcBuilders.standaloneSetup(new WorkspaceFileController(files, uploads), new WorkspaceFileSaveController(uploads, json))
                .setControllerAdvice(new ApiExceptionHandler()).setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        var root = Path.of(guard.fileRoot(files.scope("tenant", "actor", workspace, ".").binding()).get("root"));
        Path file = root.resolve("src/notes.txt");
        String original = "\ufeff" + "你好\r\n".repeat(9000);
        Files.writeString(file, original);
        for (int i = 0; i < 53; i++) {
            Files.createFile(root.resolve("src/a" + i));
        }
        var first = call("query", Map.of("directory", "."), 200);
        String scope = first.required("scopeRevision").asText();
        assertThat(first.required("maxEditBytes").asInt()).isEqualTo(262144);
        var next = call("query", Map.of("directory", ".", "cursor", first.required("nextCursor").asText(), "expectedScopeRevision", scope), 200);
        assertThat(first.required("entries").size() + next.required("entries").size()).isEqualTo(54);
        var read = Map.of("path", "notes.txt", "expectedScopeRevision", scope, "editor", true);
        var snapshot = call("read", read, 200);
        assertThat(snapshot.required("text").asText()).isEqualTo(original);
        String digest = snapshot.required("sha256").asText();
        assertThat(digest).isEqualTo(DigestUtils.sha256Hex(original));
        var request = Map.of("path", "notes.txt", "expectedScopeRevision", scope, "expectedSha256", digest,
                "uploadId", UUID.randomUUID().toString(), "text", "");
        var saved = call("save", request, 200);
        assertThat(saved.required("sha256").asText()).isEqualTo(DigestUtils.sha256Hex(""));
        assertThat(Files.size(file)).isZero();
        assertThat(call("read", read, 200).required("text").asText()).isEmpty();
        Files.writeString(file, "external");
        assertThat(call("save", request, 200)).isEqualTo(saved);
        var stale = call("save", Map.of("path", "notes.txt", "expectedScopeRevision", scope, "expectedSha256", digest,
                "uploadId", UUID.randomUUID().toString(), "text", "stale"), 409);
        assertThat(stale.at("/error/code").asText()).isEqualTo("ssh_runtime_file_hash_mismatch");
        assertThat(Files.readString(file)).isEqualTo("external");
    }

    private JsonNode call(String action, Map<String, ?> fields, int expected) throws Exception {
        var body = json.createObjectNode().put("workspaceId", workspace).put("cwdRelative", "src");
        fields.forEach((key, value) -> body.set(key, json.valueToTree(value)));
        var result = mvc.perform(post("/api/agent/web-shell/v1/workspaces/files/" + action)
                .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)))
                .andExpect(status().is(expected));
        if (expected == 200) {
            result.andExpect(header().string("Cache-Control", "no-store"));
        }
        return json.readTree(result.andReturn().getResponse().getContentAsByteArray());
    }
}
