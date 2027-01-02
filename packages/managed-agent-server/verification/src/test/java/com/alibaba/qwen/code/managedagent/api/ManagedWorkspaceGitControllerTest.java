package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitInspector;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.Jackson2ObjectMapperBuilder;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedWorkspaceGitControllerTest {
    private final ObjectMapper mapper = Jackson2ObjectMapperBuilder.json().build();
    private static final String BASE = "/api/agent/web-shell/v1/workspaces/git/";
    private static final String HASH = "a".repeat(64);
    private static final String HEAD = "b".repeat(40);
    private static final String JOB = "c".repeat(32);
    private static final String COMMON = "\"workspaceId\":\"w\",\"cwdRelative\":\".\",\"requestId\":\"r\",\"target\":\""
            + HASH + "\",\"expectedHead\":\"" + HEAD + "\",";
    private static final String FILE = "{\"path\":\"a b\",\"version\":\"" + HASH + "\"}";
    private static final String STAGE = "{" + COMMON + "\"operation\":\"stage\",\"previewId\":\"" + HASH + "\",\"files\":[" + FILE + "]}";
    private static final String PREVIEW = "{\"operation\":\"preview\",\"sessionId\":\"s\"}";
    private static final String CLONE = "{\"operation\":\"cloneStart\",\"name\":\"n\",\"requestId\":\"r\",\"url\":\"https://github.com/o/r.git\"}";
    private final WorkspaceFileStore files = mock(WorkspaceFileStore.class);
    private final WorkspaceGitInspector inspector = mock(WorkspaceGitInspector.class);
    private final WorkspaceGitCommands commands = mock(WorkspaceGitCommands.class);
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new ManagedWorkspaceGitController(
            files, inspector, mapper, Optional.of(commands)))
            .addFilters(new RequestIdFilter())
            .setControllerAdvice(new ApiExceptionHandler()).setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();

    private static MockMvc http(WorkspaceFileStore files, WorkspaceGitInspector inspector, ObjectMapper mapper) {
        return MockMvcBuilders.standaloneSetup(new ManagedWorkspaceGitController(files, inspector, mapper, Optional.empty()))
                .addFilters(new RequestIdFilter())
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
    }

    private static Map<String, Object> reply(String patch) {
        return Map.of("operation", "patch", "data", Map.of("v", 1, "patch", patch));
    }

    @Test
    void rejectsNullAndFailsClosedWithoutCommandSupport() throws Exception {
        var files = mock(WorkspaceFileStore.class);
        var inspector = mock(WorkspaceGitInspector.class);
        MockMvc disabled = http(files, inspector, mapper);
        for (String json : List.of("null", PREVIEW, PREVIEW.replace("preview", "refs"), STAGE, CLONE)) {
            String route = json.equals(STAGE) ? "mutate" : json.equals(CLONE) ? "clone" : "inspect";
            var response = disabled.perform(post(BASE + route).contentType(MediaType.APPLICATION_JSON).content(json)
                    .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor")))
                    .andExpect(header().string("Cache-Control", "no-store"));
            if (json.equals("null")) {
                response.andExpect(status().isBadRequest());
            } else {
                response.andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
                if (!route.equals("inspect")) {
                    response.andExpect(header().string(RequestIdFilter.HEADER, "r"))
                            .andExpect(jsonPath("$.error.request_id").value("r"));
                }
            }
        }
        verifyNoInteractions(files, inspector);
    }

    @Test
    void commandAdmissionCountsUtf8BytesBeforeDispatch() throws Exception {
        var disabled = http(files, inspector, mapper);
        for (var entry : Map.of("inspect", PREVIEW, "mutate", STAGE, "clone", CLONE.replace("\"n\"", "\"项目\"")).entrySet()) {
            String body = entry.getValue();
            String exact = body + " ".repeat(2097152 - body.getBytes(StandardCharsets.UTF_8).length);
            disabled.perform(post(BASE + entry.getKey()).contentType(MediaType.APPLICATION_JSON).content(exact)
                    .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a")))
                    .andExpect(status().isConflict()).andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
            send(entry.getKey(), exact + " ", 400).andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verifyNoInteractions(commands, files, inspector);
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
        var controller = new ManagedWorkspaceGitController(files, inspector, mapper, Optional.empty());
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

    private ResultActions send(String route, String json, int expected) throws Exception {
        return mvc.perform(post(BASE + route).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                .contentType("application/json").content(json)).andExpect(status().is(expected))
                .andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void rejectsSyncPublicationAndPrCreationBeforeDispatch() throws Exception {
        for (String operation : List.of("fetch", "pull", "switchLocalBranch", "setUpstream", "push", "createPr")) {
            send("mutate", "{" + COMMON + "\"operation\":\"" + operation + "\"}", 400)
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verifyNoInteractions(commands, files, inspector);
    }

    @Test
    void keepsSessionChangesOnG6() throws Exception {
        var json = new ObjectMapper();
        for (var query : List.of(Map.<String, Object>of("sessionId", "s", "operation", "changes"),
                Map.<String, Object>of("sessionId", "s", "operation", "patch", "snapshot", HASH))) {
            when(inspector.inspect("t", "a", query)).thenReturn(Map.of("operation", query.get("operation")));
            send("inspect", json.writeValueAsString(query), 200).andExpect(jsonPath("$.operation").value(query.get("operation")));
            verify(inspector).inspect("t", "a", query);
        }
        verifyNoInteractions(commands);
    }

    @Test
    void dispatchesOnlyValidatedCommandsWithTrustedActor() throws Exception {
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenAnswer(call -> {
            Map<String, Object> query = call.getArgument(2);
            String op = (String) query.get("operation");
            return Map.of("operation", op, "data", switch (op) {
                case "preview" -> Map.of("v", 1, "target", HASH, "head", HEAD, "previewId", HASH, "files", List.of(), "stagedPatch", "");
                case "refs" -> Map.of("v", 1, "target", HASH, "head", HEAD, "refsVersion", HASH, "branches", List.of(), "remotes", List.of());
                case "cloneStart", "cloneCancel", "cloneStatus", "cloneRetry" -> Map.of("v", 1, "jobId", JOB, "state", "queued");
                default -> Map.of("v", 1, "head", HEAD);
            });
        });
        var disabled = http(files, inspector, mapper);
        command(disabled, "inspect", PREVIEW).andExpect(jsonPath("$.data.target").value(HASH));
        command(disabled, "inspect", PREVIEW.replace("preview", "refs"));
        command(disabled, "mutate", STAGE).andExpect(jsonPath("$.operation").value("stage"))
                .andExpect(header().string(RequestIdFilter.HEADER, "r"));
        command(disabled, "mutate", STAGE.replace("stage", "unstage"));
        command(disabled, "mutate", "{" + COMMON + "\"operation\":\"commit\",\"previewId\":\"" + HASH
                + "\",\"identity\":{\"name\":\"A\",\"email\":\"a@b\"},\"message\":\"msg\"}");
        for (String op : List.of("createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote")) {
            String url = op.equals("addRemote") || op.equals("setRemote") ? ",\"url\":\"https://github.com/a/b\"" : "";
            command(disabled, "mutate", "{" + COMMON + "\"operation\":\"" + op + "\",\"name\":\"topic\",\"refsVersion\":\"" + HASH + "\"" + url + "}");
        }
        command(disabled, "clone", CLONE).andExpect(jsonPath("$.data.jobId").value(JOB))
                .andExpect(header().string(RequestIdFilter.HEADER, "r"));
        for (String op : List.of("cloneStatus", "cloneRetry", "cloneCancel")) {
            command(disabled, "clone", "{\"operation\":\"" + op + "\",\"jobId\":\"" + JOB + "\"" + (op.equals("cloneStatus") ? "}" : ",\"requestId\":\"r\"}"));
        }
        verify(commands, times(14)).handle(eq("t"), eq("a"), anyMap());
        verifyNoInteractions(files, inspector);
    }

    private ResultActions command(MockMvc noExecutor, String route, String json) throws Exception {
        noExecutor.perform(post(BASE + route).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                .contentType(MediaType.APPLICATION_JSON).content(json))
                .andExpect(status().isConflict()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
        return send(route, json, 200);
    }

    @Test
    void rejectsUntrustedOrAmbiguousInputBeforeDispatch() throws Exception {
        for (String route : List.of("inspect", "mutate", "clone")) {
            mvc.perform(post(BASE + route).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", null))
                    .contentType("application/json").content("{}")).andExpect(status().isUnauthorized());
        }
        for (String body : List.of("null", "[]", PREVIEW + "{}", PREVIEW.replace("{", "{\"operation\":\"changes\","),
                PREVIEW.replace("{", "{\"workspaceId\":null,"), PREVIEW.replace("{", "{\"root\":\"/tmp\","),
                PREVIEW.replace("preview", "unknown"), STAGE, " ".repeat(2097152) + PREVIEW)) {
            send("inspect", body, 400);
        }
        for (String body : List.of(PREVIEW, STAGE.replace(HEAD, "abc"), STAGE.replace(HASH, HASH.toUpperCase()),
                STAGE.replace(FILE, FILE + "," + FILE), STAGE.replace(FILE, ""), STAGE.replace("a b", "../x"),
                STAGE.replace("a b", ".GiT/index"), STAGE.replace("\"path\"", "\"path\":1,\"path\""), STAGE.replace("\"r\"", "42"))) {
            send("mutate", body, 400);
        }
        send("mutate", STAGE.replace("previewId", "refsVersion"), 400);
        send("mutate", STAGE.replace("\".\"", "\"../x\""), 400)
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        send("mutate", STAGE.replace("\"r\"", "\"bad id\""), 400);
        var rejectedId = mvc.perform(post(BASE + "mutate")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                        .contentType("application/json").content(STAGE.replace(HEAD, "abc")))
                .andExpect(status().isBadRequest()).andReturn().getResponse();
        assertThat(rejectedId.getHeader(RequestIdFilter.HEADER)).isNotEqualTo("r");
        assertThat(mapper.readTree(rejectedId.getContentAsString()).path("error").path("request_id").asText())
                .isNotEqualTo("r");
        send("inspect", PREVIEW.replace("sessionId", "scopeVersion"), 400);
        send("clone", CLONE.replace("requestId", "actor"), 400);
        send("clone", CLONE.replace("/o/", "/a--b/"), 400);
        send("clone", CLONE.replace("{", "{\"credentialWorkspaceId\":\"w\","), 400);
        for (String name : List.of(".", "..", ".git", ".GIT", "a/b", "a\\b", ".git ", ".git.", "\u00a0", " foo")) {
            send("clone", CLONE.replace("\"n\"", mapper.writeValueAsString(name)), 400);
        }
        for (String path : List.of("a\uFFFD", "a\u202Eb", "K:dir", "\u212A:dir", "\u017F:dir")) {
            send("mutate", STAGE.replace("a b", path), 400);
        }
        String commit = "{" + COMMON + "\"operation\":\"commit\",\"previewId\":\"" + HASH
                + "\",\"identity\":{\"name\":\"%s\",\"email\":\"a@b\"},\"message\":\"msg\"}";
        for (String name : List.of("\\\"alice\\\"", "alice.", "<alice>", " alice")) {
            send("mutate", commit.formatted(name), 400);
        }
        send("inspect", mapper.writeValueAsString(Map.of("operation", "preview", "workspaceId", "ws", "cwdRelative", "./services/api")), 400);
        for (String badBranch : List.of("a..b", "topic.", "a/.b", "a//b", "foo.lock", "v1.0+build", "HEAD")) {
            send("mutate", mapper.writeValueAsString(Map.of("operation", "switchBranch", "sessionId", "s", "requestId", "r", "target", HASH,
                    "expectedHead", HEAD, "refsVersion", HASH, "name", badBranch)), 400);
        }
        for (String escape : List.of("m\\uD800", "m\\uDC00")) {
            send("mutate", "{\"operation\":\"commit\",\"sessionId\":\"s\",\"requestId\":\"r\",\"target\":\"" + HASH
                    + "\",\"expectedHead\":\"" + HEAD + "\",\"previewId\":\"" + HASH
                    + "\",\"identity\":{\"name\":\"A\",\"email\":\"a@b\"},\"message\":\"" + escape + "\"}", 400);
        }
        verifyNoInteractions(commands, files, inspector);
    }

    @Test
    void acceptsCommandHandlerEnvelopesAndBoundsResults() throws Exception {
        Map<String, Object> refsData = mapper.readValue("""
                {"v":1,"target":"%s","head":"%s","refsVersion":"%s",
                 "branches":[{"name":"main","oid":"%s","current":true,"occupied":false},
                             {"name":"topic","oid":"%s","current":false,"occupied":true,"upstream":"origin/topic","ahead":0,"behind":3}],
                 "remotes":[{"name":"company.com"},{"name":"origin","url":"https://github.com/a/b"}]}
                """.formatted(HASH, HEAD, HASH, HEAD, HASH), new TypeReference<>() { });
        MockMvc disabled = http(files, inspector, mapper);
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(Map.of("operation", "refs", "data", refsData));
        command(disabled, "inspect", PREVIEW.replace("preview", "refs")).andExpect(jsonPath("$.data.remotes[0].name").value("company.com"))
                .andExpect(jsonPath("$.data.branches[1].behind").value(3));
        WorkspaceGitHttp.result("refs", null, Map.of("operation", "refs", "data",
                withField(refsData, "branches", List.of(Map.of("name", "qüx-分支", "oid", HEAD, "current", true, "occupied", false)))));

        Map<String, Object> previewData = mapper.readValue("""
                {"v":1,"target":"%s","head":"%s","previewId":"%s",
                 "files":[{"path":"src/a.txt","version":"%s","staged":true,"unstaged":false}],
                 "stagedPatch":"diff --git a/x b/x\\n","identity":{"name":"Jane (Dev)","email":"Jane.Doe+dev@Example.COM"}}
                """.formatted(HASH, HEAD, HASH, HASH), new TypeReference<Map<String, Object>>() { });
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(Map.of("operation", "preview", "data", previewData));
        command(disabled, "inspect", PREVIEW).andExpect(jsonPath("$.data.identity.name").value("Jane (Dev)"));

        Map<String, Object> succeeded = Map.of("v", 1, "jobId", JOB, "state", "succeeded", "percent", 100, "workspaceId", "w-1");
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(Map.of("operation", "cloneStart", "data", succeeded));
        command(disabled, "clone", CLONE).andExpect(jsonPath("$.data.workspaceId").value("w-1"));

        String successor = "d".repeat(32);
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(
                Map.of("operation", "cloneRetry", "data", Map.of("v", 1, "jobId", successor, "state", "queued")));
        command(disabled, "clone", "{\"operation\":\"cloneRetry\",\"jobId\":\"" + JOB + "\",\"requestId\":\"r\"}")
                .andExpect(jsonPath("$.data.jobId").value(successor));

        for (var broken : List.<Map<String, Object>>of(
                Map.of("operation", "refs", "data", withField(refsData, "remotes", List.of(Map.of("name", "a..b")))),
                Map.of("operation", "refs", "data", withField(refsData, "branches", List.of(Map.of(
                        "name", "b", "oid", HEAD, "current", false, "occupied", false, "ahead", 9007199254740992L)))),
                Map.of("operation", "preview", "data", withField(previewData, "identity", Map.of("name", "\"alice\"", "email", "a@b"))),
                Map.of("operation", "cloneStatus", "data", Map.of("v", 1, "jobId", JOB, "state", "queued", "percent", 250)),
                Map.of("operation", "cloneStatus", "data", Map.of("v", 1, "jobId", JOB, "state", "paused")),
                Map.of("operation", "refs", "data", withField(refsData, "branches", List.of(
                        Map.of("name", "\u202Emain", "oid", HEAD, "current", false, "occupied", false)))),
                Map.of("operation", "refs", "data", withField(refsData, "branches", List.of(
                        Map.of("name", "main", "oid", HEAD, "current", false, "occupied", false, "upstream", "origin/\u202Etopic")))))) {
            String op = (String) broken.get("operation");
            assertThatThrownBy(() -> WorkspaceGitHttp.result(op, null, broken))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(503));
        }

        assertThatThrownBy(() -> WorkspaceGitHttp.result("refs", null, Map.of("operation", "refs", "data",
                withField(refsData, "branches", List.of(Map.of("name", " ", "oid", HEAD, "current", false, "occupied", false))))))
                .isInstanceOf(ManagedAgentException.class);
        for (String ws : List.of("\u00a0", "\u3000", "\uFEFF")) {
            assertThatThrownBy(() -> WorkspaceGitHttp.result("refs", null, Map.of("operation", "refs", "data",
                    withField(refsData, "branches", List.of(Map.of("name", ws, "oid", HEAD, "current", false, "occupied", false))))))
                    .isInstanceOf(ManagedAgentException.class);
        }
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(Map.of("operation", "preview", "data",
                withField(previewData, "stagedPatch", "x".repeat(2097152))));
        send("inspect", PREVIEW, 409).andExpect(jsonPath("$.error.code").value("workspace_git_too_large"));
    }

    private static Map<String, Object> withField(Map<String, Object> data, String key, Object value) {
        var copy = new LinkedHashMap<>(data);
        copy.put(key, value);
        return copy;
    }

    @Test
    void rejectsNonUtf8BodiesBeforeDispatchAndAcceptsUtf8Bom() throws Exception {
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenAnswer(call -> {
            Map<String, Object> req = call.getArgument(2);
            String op = (String) req.get("operation");
            return Map.of("operation", op, "data", Map.of("v", 1, "jobId", JOB, "state", "queued"));
        });
        String statusJson = "{\"operation\":\"cloneStatus\",\"jobId\":\"" + JOB + "\"}";
        String startPrefix = "{\"operation\":\"cloneStart\",\"name\":\"n";
        String startSuffix = "\",\"requestId\":\"r\",\"url\":\"https://github.com/o/r\"}";
        byte[] malformed = concat(startPrefix.getBytes(StandardCharsets.UTF_8),
                new byte[] {(byte) 0xFF}, startSuffix.getBytes(StandardCharsets.UTF_8));
        for (byte[] body : List.of(concat(new byte[] {(byte) 0xFF, (byte) 0xFE}, statusJson.getBytes(StandardCharsets.UTF_16LE)),
                concat(new byte[] {(byte) 0xFE, (byte) 0xFF}, statusJson.getBytes(StandardCharsets.UTF_16BE)), malformed)) {
            mvc.perform(post(BASE + "clone").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                    .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verifyNoInteractions(commands);

        String replacementName = "{\"operation\":\"cloneStart\",\"name\":\"n\uFFFD\",\"requestId\":\"r\",\"url\":\"https://github.com/o/r\"}";
        mvc.perform(post(BASE + "clone").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                .contentType(MediaType.APPLICATION_JSON).content(replacementName))
                .andExpect(status().isOk());
        mvc.perform(post(BASE + "clone").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(concat(new byte[] {(byte) 0xEF, (byte) 0xBB, (byte) 0xBF}, statusJson.getBytes(StandardCharsets.UTF_8))))
                .andExpect(status().isOk());
        verify(commands, times(2)).handle(eq("t"), eq("a"), anyMap());
        verifyNoInteractions(files, inspector);
    }

    @Test
    void acceptsCodePointPathsAtCanonicalLimit() throws Exception {
        MockMvc noExecutor = http(files, inspector, mapper);
        String s = "a".repeat(127);
        String cwd = (s + "/").repeat(7) + s + "😀";
        assertThat(cwd.codePointCount(0, cwd.length())).isEqualTo(1024);
        List<Map<String, Object>> payloads = List.of(
                Map.of("operation", "preview", "workspaceId", "ws", "cwdRelative", cwd),
                Map.of("operation", "refs", "workspaceId", "ws", "cwdRelative", cwd),
                Map.of("operation", "createBranch", "workspaceId", "ws", "cwdRelative", cwd,
                        "requestId", "r", "target", HASH, "expectedHead", HEAD, "refsVersion", HASH, "name", "topic"));
        List<String> routes = List.of("inspect", "inspect", "mutate");
        for (int i = 0; i < routes.size(); i++) {
            noExecutor.perform(post(BASE + routes.get(i)).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(payloads.get(i))))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
            var tooLong = new LinkedHashMap<>(payloads.get(i));
            tooLong.put("cwdRelative", cwd + "b");
            noExecutor.perform(post(BASE + routes.get(i)).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(tooLong)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verifyNoInteractions(files, inspector);
    }

    @Test
    void acceptsReviewerBoundaryVectorsForDownstreamAlignment() throws Exception {
        MockMvc noExecutor = http(files, inspector, mapper);
        String s = "a".repeat(127);
        String path = (s + "/").repeat(7) + s + "😀";
        String name = s + "😀";
        assertThat(name.codePointCount(0, name.length())).isEqualTo(128);
        List<List<String>> cases = List.of(
                List.of("clone",
                        mapper.writeValueAsString(Map.of("operation", "cloneStart", "name", name,
                                "requestId", "r", "url", "https://github.com/o/r")),
                        mapper.writeValueAsString(Map.of("operation", "cloneStart", "name", name + "b",
                                "requestId", "r", "url", "https://github.com/o/r"))),
                List.of("mutate", stageJson("stage", path), stageJson("stage", path + "x")),
                List.of("mutate", stageJson("unstage", path), stageJson("unstage", path + "x")));
        for (List<String> row : cases) {
            noExecutor.perform(post(BASE + row.get(0)).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(row.get(1)))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
            noExecutor.perform(post(BASE + row.get(0)).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(row.get(2)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verifyNoInteractions(files, inspector);
    }

    private String stageJson(String op, String path) throws Exception {
        return mapper.writeValueAsString(Map.of("operation", op, "sessionId", "s", "requestId", "r",
                "target", HASH, "expectedHead", HEAD, "previewId", HASH, "files", List.of(Map.of("path", path, "version", HASH))));
    }

    private static byte[] concat(byte[]... arrays) {
        var out = new ByteArrayOutputStream();
        for (byte[] part : arrays) {
            out.write(part, 0, part.length);
        }
        return out.toByteArray();
    }

    @Test
    void acceptsVendorJsonAndMissingContentTypeWithoutMediaGate() throws Exception {
        var disabled = http(files, inspector, mapper);
        for (String type : new String[] {"application/vnd.api+json", null}) {
            var request = post(BASE + "mutate").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a")).content(STAGE);
            if (type != null) {
                request.contentType(type);
            }
            disabled.perform(request).andExpect(status().isConflict())
                    .andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(jsonPath("$.error.code").value("workspace_git_unsupported"));
        }
        verifyNoInteractions(commands, files, inspector);
    }

    @Test
    void rejectsMalformedOrMismatchedEnvelopes() throws Exception {
        when(commands.handle(eq("t"), eq("a"), anyMap()))
                .thenReturn(Map.of("operation", "unstage", "data", Map.of("v", 1, "head", HEAD)))
                .thenReturn(Map.of("operation", "stage", "data", Map.of("v", 2, "head", HEAD)))
                .thenReturn(Map.of("operation", "stage", "data", Map.of("v", 1, "head", HEAD, "stderr", "secret")))
                .thenReturn(Map.of("operation", "cloneStart", "data", Map.of("v", 1, "jobId", JOB, "state", "queued", "workspaceId", "w")));
        send("mutate", STAGE, 503);
        send("mutate", STAGE, 503);
        send("mutate", STAGE, 503).andExpect(jsonPath("$.data").doesNotExist())
                .andExpect(result -> assertThat(result.getResponse().getContentAsString()).doesNotContain("secret"));
        send("clone", CLONE, 503);
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(
                Map.of("operation", "cloneStatus", "data", Map.of("v", 1, "jobId", JOB, "state", "running")));
        send("clone", "{\"operation\":\"cloneStatus\",\"jobId\":\"" + "d".repeat(32) + "\"}", 503);
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenReturn(
                Map.of("operation", "cloneCancel", "data", Map.of("v", 1, "jobId", JOB, "state", "cancelled")));
        send("clone", "{\"operation\":\"cloneCancel\",\"jobId\":\"" + "e".repeat(32) + "\",\"requestId\":\"r\"}", 503)
                .andExpect(jsonPath("$.error.code").value("workspace_git_unavailable"));
    }

    @Test
    void appliesCodePointLimitsToNamesMessagesAndPaths() throws Exception {
        when(commands.handle(eq("t"), eq("a"), anyMap())).thenAnswer(call -> {
            Map<String, Object> req = call.getArgument(2);
            String op = (String) req.get("operation");
            return switch (op) {
                case "cloneStart" -> Map.of("operation", op, "data", Map.of("v", 1, "jobId", JOB, "state", "queued"));
                case "commit" -> Map.of("operation", op, "data", Map.of("v", 1, "head", HEAD));
                default -> Map.of("operation", op, "data", Map.of("v", 1, "head", HEAD));
            };
        });
        Map<String, Object> commitBase = Map.of("operation", "commit", "sessionId", "s", "requestId", "r", "target", HASH,
                "expectedHead", HEAD, "previewId", HASH, "identity", Map.of("name", "A", "email", "a@b"), "message", "m");
        List<String[]> good = List.of(
                new String[] {"clone", mapper.writeValueAsString(Map.of("operation", "cloneStart", "name", "😀".repeat(128), "requestId", "r", "url", "https://github.com/o/r"))},
                new String[] {"mutate", mapper.writeValueAsString(withField(commitBase, "message", "😀".repeat(8192)))},
                new String[] {"mutate", mapper.writeValueAsString(Map.of("operation", "stage", "sessionId", "s", "requestId", "r", "target", HASH,
                        "expectedHead", HEAD, "previewId", HASH, "files", List.of(Map.of("path", "😀".repeat(1024), "version", HASH))))},
                new String[] {"mutate", mapper.writeValueAsString(withField(commitBase, "identity", Map.of("name", "😀".repeat(128), "email", "a@b")))});
        for (String[] c : good) {
            mvc.perform(post(BASE + c[0]).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(c[1]))
                    .andExpect(status().isOk());
        }
        List<String[]> over = List.of(
                new String[] {"clone", good.get(0)[1].replace("😀".repeat(128), "😀".repeat(129))},
                new String[] {"mutate", mapper.writeValueAsString(withField(commitBase, "message", "😀".repeat(8193)))},
                new String[] {"mutate", mapper.writeValueAsString(Map.of("operation", "stage", "sessionId", "s", "requestId", "r", "target", HASH,
                        "expectedHead", HEAD, "previewId", HASH, "files", List.of(Map.of("path", "😀".repeat(1025), "version", HASH))))},
                new String[] {"mutate", mapper.writeValueAsString(withField(commitBase, "identity", Map.of("name", "😀".repeat(129), "email", "a@b")))});
        for (String[] c : over) {
            mvc.perform(post(BASE + c[0]).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("t", "a"))
                            .contentType(MediaType.APPLICATION_JSON).content(c[1]))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verify(commands, times(4)).handle(eq("t"), eq("a"), anyMap());
        verifyNoInteractions(files, inspector);
    }
}
