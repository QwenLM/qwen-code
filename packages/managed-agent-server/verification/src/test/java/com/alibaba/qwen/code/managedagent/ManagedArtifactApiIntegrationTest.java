package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.ManagedArtifactController;
import com.alibaba.qwen.code.managedagent.api.ManagedToolDetailsController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.artifact.ManagedToolDetailsService;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellEvent;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolDetailsStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.MapConfigurationPropertySource;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedArtifactApiIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ROOT = "/v1/agents/sessions/session-1";
    ToolPublicationStoreTest.ApiFixture fixture;
    ManagedAgentService sessions;
    MockMvc mvc;
    JsonNode stdout;
    JsonNode stderr;
    String itemId;

    void setup() {
        setupApi(ToolPublicationStoreTest.apiFixture(dataSource()));
        var artifacts = fixture.results().listArtifacts("tenant-1", "session-1", null, null, null, 100).artifacts();
        stdout = artifacts.stream().filter(a -> "stdout".equals(a.streamId())).findFirst().orElseThrow().descriptor();
        stderr = artifacts.stream().filter(a -> "stderr".equals(a.streamId())).findFirst().orElseThrow().descriptor();
    }

    private void setupApi(ToolPublicationStoreTest.ApiFixture selected) {
        fixture = selected;
        configureApi();
        itemId = fixture.sessions().findMessagePage("tenant-1", "session-1", null, 100, false)
                .items().getFirst().itemId();
    }

    protected javax.sql.DataSource dataSource() {
        return ToolPublicationStoreTest.h2PublicationDataSource();
    }

    void configureApi() {
        fixture.jdbc().update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant-1', 'workspace-1', 1, 'storage-1', 'Test', 'config', 'policy', 'ACTIVE')");
        for (String actor : new String[] {"reader", "metadata-reader"}) {
            fixture.jdbc().update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id,"
                    + " role) VALUES ('tenant-1', 'workspace-1', ?, 'READER')",
                    actor.getBytes(StandardCharsets.UTF_8));
        }
        sessions = new ManagedAgentService(fixture.sessions(), new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext();
        context.registerBean(com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.class,
                fixture::properties);
        context.registerBean(ToolPublicationArtifactReader.class,
                fixture::reader);
        context.registerBean(JdbcManagedActionStore.class,
                () -> mock(JdbcManagedActionStore.class));
        context.registerBean("managedAgentClock", java.time.Clock.class, () -> java.time.Clock.systemUTC());
        context.registerBean(ManagedAgentService.class, () -> sessions);
        context.refresh();
        context.close();
        ManagedArtifactPolicy policy = new ManagedArtifactPolicy() {
            public String version() { return fixture.policy().version(); }
            public boolean publishOriginal(String tenant, String workspace, String session) { return true; }
            public boolean publishPreview(String tenant, String workspace, String session) { return true; }
            public boolean readOriginal(String tenant, String actor, String workspace, String session) {
                return "reader".equals(actor);
            }
        };
        var service = new ManagedArtifactService(sessions, fixture.results(), fixture.reader(),
                policy, fixture.properties(), new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        var details = new ManagedToolDetailsService(sessions,
                new JdbcManagedToolDetailsStore(fixture.jdbc(), new JdbcManagedExtensionRecordStore(fixture.jdbc()), JSON));
        mvc = MockMvcBuilders.standaloneSetup(new ManagedArtifactController(service), new ManagedToolDetailsController(details))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(JSON))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON))
                .alwaysDo(exchange -> {
                    var response = exchange.getResponse();
                    if (response.getStatus() == 200 && response.getContentType() != null
                            && response.getContentType().startsWith("application/json")) {
                        assertThat(response.getHeader("Cache-Control")).isEqualTo("private, no-store");
                    }
                }).build();
    }

    @Test
    void readsCommittedFileErrorsWithoutAnArtifactPublication() throws Exception {
        savedDetails("read_file", "error", "Path must be relative to the Workspace.",
                JSON.createObjectNode().put("file_path", "/tmp/pr-14599.diff").put("offset", 10).put("limit", 100));
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_artifact", Long.class)).isZero();
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_output_capture", Long.class)).isZero();
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.file_path").value("/tmp/pr-14599.diff"))
                .andExpect(jsonPath("$.input.offset").doesNotExist())
                .andExpect(jsonPath("$.input.limit").doesNotExist())
                .andExpect(jsonPath("$.output").value("Path must be relative to the Workspace."))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void preservesSavedShellTextAndDistinguishesEmptyOutput() throws Exception {
        String text = "Command: printf sentinel\nDirectory: /workspace\nOutput: sentinel\nExit Code: 0";
        savedDetails("run_shell_command", "output", text);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.command").value("printf sentinel"))
                .andExpect(jsonPath("$.output").value(text));
        savedDetails("run_shell_command", "output", "");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value(""));
    }

    @Test
    void preservesBothSavedShellOutputAndFailureText() throws Exception {
        savedDetails("run_shell_command", JSON.createObjectNode().put("command", "false"),
                JSON.createObjectNode().put("output", "saved stdout").put("error", "saved failure"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved stdout\n\nsaved failure"));
    }

    @Test
    void preservesUpstreamTruncationForShortSavedShellPreviews() throws Exception {
        for (boolean nested : new boolean[] {false, true}) {
            var response = JSON.createObjectNode().put("output", "short preview");
            if (nested) {
                response.set("capture", JSON.createObjectNode().put("previewTruncated", true));
            } else {
                response.put("previewTruncated", true);
            }
            savedDetails("run_shell_command", JSON.createObjectNode().put("command", "printf sentinel"), response);
            mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                    .andExpect(jsonPath("$.output").value("short preview"))
                    .andExpect(jsonPath("$.truncated").value(true));
        }
    }

    @Test
    void readsSavedStructuredShellResultsThroughTheExistingDetailsRoute() throws Exception {
        var display = savedShellDisplay();
        display.put("privateCaptureRef", "must-not-leave-history");
        savedDetails("run_shell_command", JSON.createObjectNode().put("command", "exit 7"),
                JSON.createObjectNode().put("output", "legacy text"), display, "model-1");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("legacy text"))
                .andExpect(jsonPath("$.shellResult.type").value("shell_result"))
                .andExpect(jsonPath("$.shellResult.version").value(1))
                .andExpect(jsonPath("$.shellResult.output").value("saved stdout"))
                .andExpect(jsonPath("$.shellResult.directory").value("/workspace/project"))
                .andExpect(jsonPath("$.shellResult.exitCode").value(7))
                .andExpect(jsonPath("$.shellResult.pid").value(123))
                .andExpect(jsonPath("$.shellResult.signal").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.shellResult.outcome").value("failed"))
                .andExpect(jsonPath("$.shellResult.error").value("saved failure"))
                .andExpect(jsonPath("$.shellResult.notices[0]").value("saved notice"))
                .andExpect(jsonPath("$.shellResult.outputFiles[0]").value("/tmp/saved.log"))
                .andExpect(jsonPath("$.shellResult.truncated").value(false))
                .andExpect(jsonPath("$.shellResult.privateCaptureRef").doesNotExist())
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void structuredShellResultsPreserveTimeoutSignalAndUpstreamTruncationWithoutLegacyText() throws Exception {
        var display = savedShellDisplay().put("outcome", "timed_out").put("signal", 15).put("truncated", true);
        display.putNull("exitCode").putNull("pid");
        savedDetails("run_shell_command", JSON.createObjectNode(), JSON.createObjectNode(), display, "model-1");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved display text"))
                .andExpect(jsonPath("$.shellResult.outcome").value("timed_out"))
                .andExpect(jsonPath("$.shellResult.signal").value(15))
                .andExpect(jsonPath("$.shellResult.truncated").value(true))
                .andExpect(jsonPath("$.truncated").value(true));
    }

    @Test
    void boundsCombinedStructuredShellTextWithoutDroppingExecutionMetadata() throws Exception {
        var display = savedShellDisplay().put("text", "界\n".repeat(3000)).put("output", "界".repeat(5000))
                .put("error", "error\n".repeat(3000));
        display.putArray("notices").add("notice\n".repeat(3000));
        savedDetails("run_shell_command", JSON.createObjectNode(), JSON.createObjectNode().put("output", "legacy"), display, "model-1");
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.shellResult.exitCode").value(7))
                .andExpect(jsonPath("$.shellResult.truncated").value(true))
                .andExpect(jsonPath("$.truncated").value(false))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        JsonNode result = JSON.readTree(body).path("shellResult");
        int bytes = 0;
        int lines = 0;
        for (String field : new String[] {"text", "output", "error"}) {
            String value = result.path(field).textValue();
            bytes += value.getBytes(StandardCharsets.UTF_8).length;
            lines += (int) value.lines().count();
            assertThat(value).doesNotContain("\uFFFD");
        }
        for (JsonNode value : result.path("notices")) {
            bytes += value.textValue().getBytes(StandardCharsets.UTF_8).length;
            lines += (int) value.textValue().lines().count();
        }
        assertThat(bytes).isLessThanOrEqualTo(8192);
        assertThat(lines).isLessThanOrEqualTo(200);
    }

    @Test
    void malformedUnsupportedAndMismatchedShellDisplaysFallBackToText() throws Exception {
        var invalid = new java.util.ArrayList<JsonNode>();
        invalid.add(savedShellDisplay().put("version", 2));
        invalid.add(savedShellDisplay().put("version", new java.math.BigInteger("18446744073709551617")));
        invalid.add(savedShellDisplay().put("exitCode", "7"));
        invalid.add(savedShellDisplay().put("signal", 9007199254740992L));
        invalid.add(savedShellDisplay().put("outcome", "unknown"));
        invalid.add(savedShellDisplay().put("output", 42));
        invalid.add(savedShellDisplay().put("directory", "x".repeat(8193)));
        var oversizedList = savedShellDisplay();
        for (int index = 0; index < 33; index++) {
            oversizedList.withArray("notices").add("notice");
        }
        invalid.add(oversizedList);
        invalid.add(savedShellDisplay().set("outputFiles", JSON.createArrayNode().add(123)));
        var missingError = savedShellDisplay();
        missingError.remove("error");
        invalid.add(missingError);
        for (JsonNode display : invalid) {
            assertShellDisplayFallback("run_shell_command", display, "model-1");
        }
        assertShellDisplayFallback("run_shell_command", savedShellDisplay(), "other-call");
        assertShellDisplayFallback("read_file", savedShellDisplay(), "model-1");
    }

    private void assertShellDisplayFallback(String tool, JsonNode display, String callId) throws Exception {
        savedDetails(tool, JSON.createObjectNode(), JSON.createObjectNode().put("output", "legacy text"), display, callId);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("legacy text"))
                .andExpect(jsonPath("$.shellResult").doesNotExist());
    }

    private com.fasterxml.jackson.databind.node.ObjectNode savedShellDisplay() {
        var display = JSON.createObjectNode().put("type", "shell_result").put("version", 1)
                .put("text", "saved display text").put("output", "saved stdout").put("directory", "/workspace/project")
                .put("exitCode", 7).putNull("signal").put("pid", 123).put("error", "saved failure")
                .put("outcome", "failed").put("truncated", false);
        display.putArray("notices").add("saved notice");
        display.putArray("outputFiles").add("/tmp/saved.log");
        return display;
    }

    @Test
    void toolDetailsRequireActorAndCurrentWorkspaceGrant() throws Exception {
        savedDetails("read_file", "error", "private error");
        mvc.perform(toolDetails().header(TenantContextFilter.HEADER, "tenant-1"))
                .andExpect(status().isUnauthorized());
        mvc.perform(asActor(toolDetails(), "other-tenant", "reader")).andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetails(), "tenant-1", "no-grant")).andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetails(), "tenant-1", "metadata-reader"))
                .andExpect(status().isOk());
        fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?", "reader".getBytes(StandardCharsets.UTF_8));
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    @Test
    void toolDetailsIgnoreObsoleteDisableConfiguration() throws Exception {
        savedDetails("read_file", "error", "saved error");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved error"));
        var source = new MapConfigurationPropertySource(Map.of(
                "qwen.managed-agent.harness.tool-details-enabled", "false"));
        new Binder(source).bind("qwen.managed-agent", Bindable.ofInstance(fixture.properties()));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved error"));
    }

    @Test
    void oversizedArgumentsDoNotMarkCompleteOutputAsTruncated() throws Exception {
        savedDetails("run_shell_command", "output", "complete output",
                JSON.createObjectNode().put("command", "x".repeat(5000)));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.inputStatus").value("too_large"))
                .andExpect(jsonPath("$.output").value("complete output"))
                .andExpect(jsonPath("$.truncated").value(false));
    }

    @Test
    void toolDetailsExcludePrivateShellArgumentsAndMismatchedNames() throws Exception {
        savedDetails("run_shell_command", "output", "saved output",
                JSON.createObjectNode().put("command", "true").put("timeout", "not-a-number")
                        .put("captureRef", "private"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.command").value("true"))
                .andExpect(jsonPath("$.input.timeout").doesNotExist())
                .andExpect(jsonPath("$.input.captureRef").doesNotExist());
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?",
                JSON.createObjectNode().put("name", "mcp__private").put("toolCallId", "model-1").toString(), itemId);
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    @Test
    void toolDetailsDoNotSubstituteAnotherPromptOrExposeDeletingSessions() throws Exception {
        savedDetails("read_file", "error", "private error");
        fixture.jdbc().update("UPDATE ma_turn SET prompt_id = ?", "other-prompt");
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
        fixture.jdbc().update("UPDATE ma_session SET status='DELETING'");
        mvc.perform(asReader(toolDetails())).andExpect(status().isNotFound());
    }

    @Test
    void readsRecordedMcpCallsThroughTheExistingDetailsRoute() throws Exception {
        var input = JSON.createObjectNode().put("query", "open pull requests");
        input.putObject("filter").put("limit", 3);
        savedDetails("mcp_" + "0123456789abcdef".repeat(2), input,
                JSON.createObjectNode().put("output", "[{\"number\":1}]").put("executionStatus", "success"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.query").value("open pull requests"))
                .andExpect(jsonPath("$.input.filter.limit").value(3))
                .andExpect(jsonPath("$.inputStatus").value("available"))
                .andExpect(jsonPath("$.output").value("[{\"number\":1}]"))
                .andExpect(jsonPath("$.error").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.resultStatus").value("available"))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(jsonPath("$.mediaOmitted").value(false))
                .andExpect(jsonPath("$.shellResult").doesNotExist())
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void separatesTheRecordedErrorOfADeniedCall() throws Exception {
        savedDetails("write_file", JSON.createObjectNode().put("file_path", "notes.md").put("content", "draft"),
                JSON.createObjectNode().put("error", "Denied by the Session permission rules.")
                        .put("executionStatus", "not_started"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.file_path").value("notes.md"))
                .andExpect(jsonPath("$.input.content").value("draft"))
                .andExpect(jsonPath("$.error").value("Denied by the Session permission rules."))
                .andExpect(jsonPath("$.output").value("Denied by the Session permission rules."))
                .andExpect(jsonPath("$.resultStatus").value("available"));
    }

    @Test
    void reportsOversizedInputOmittedOutputAndMediaWithoutPrivateResponseFields() throws Exception {
        var response = JSON.createObjectNode().put("error", "Output exceeds the durable Session limit and was omitted.")
                .put("executionStatus", "success").put("outputOmitted", true);
        response.putObject("runtimeError").put("message", "private runtime detail");
        response.putObject("manifestRef").put("resourceId", "private-manifest");
        var media = JSON.createArrayNode();
        media.addObject().putObject("inlineData").put("mimeType", "image/png").put("data", "iVBORw0KGgo=");
        savedDetails("web_fetch", JSON.createObjectNode().put("url", "https://example.com/" + "界".repeat(1500)),
                response, null, null, media);
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.inputStatus").value("too_large"))
                .andExpect(jsonPath("$.error").value("Output exceeds the durable Session limit and was omitted."))
                .andExpect(jsonPath("$.resultStatus").value("omitted"))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(jsonPath("$.mediaOmitted").value(true))
                .andExpect(result -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        result.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(body).doesNotContain("private runtime detail", "private-manifest", "iVBORw0KGgo=");
    }

    @Test
    void reportsUpstreamTruncationAndBoundsTheSeparateErrorPreview() throws Exception {
        savedDetails("agent", JSON.createObjectNode().put("prompt", "summarize"),
                JSON.createObjectNode().put("output", "folded child result").put("outputTruncated", true));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("folded child result"))
                .andExpect(jsonPath("$.truncated").value(true));
        savedDetails("glob", JSON.createObjectNode().put("pattern", "**/*.md"),
                JSON.createObjectNode().put("error", "界".repeat(4000)));
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.truncated").value(true))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(JSON.readTree(body).path("error").asText().getBytes(StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(8192).isGreaterThan(0);
    }

    @Test
    void answersACallWithoutARecordedResultWithoutScanningOlderHistory() throws Exception {
        savedDetails("run_shell_command", "output", "never committed");
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        byte[] full = fixture.jdbc().queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = ?",
                byte[].class, last);
        byte[] call = new String(full, StandardCharsets.UTF_8).split("\n")[0].getBytes(StandardCharsets.UTF_8);
        byte[] oversized = new byte[8 * 1024 * 1024 + 1];
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", call, call.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(call), last);
        assertThat(fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?,"
                        + " record_digest = ? WHERE journal_revision < ?", oversized, oversized.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized), last)).isPositive();
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.command").value("printf sentinel"))
                .andExpect(jsonPath("$.inputStatus").value("available"))
                .andExpect(jsonPath("$.output").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.error").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.resultStatus").value("unavailable"))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void readsACallAndItsResultFromSeparateTransactions() throws Exception {
        savedDetails("glob", JSON.createObjectNode().put("pattern", "**/*.md"),
                JSON.createObjectNode().put("output", "README.md"));
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        String[] lines = new String(fixture.jdbc().queryForObject("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE journal_revision = ?", byte[].class, last), StandardCharsets.UTF_8).split("\n");
        journal(lines[0], "journal_revision < ?", last);
        journal(lines[1], "journal_revision = ?", last);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input.pattern").value("**/*.md"))
                .andExpect(jsonPath("$.inputStatus").value("available"))
                .andExpect(jsonPath("$.output").value("README.md"))
                .andExpect(jsonPath("$.resultStatus").value("available"));
        journal(lines[1], "journal_revision < ?", last);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.input").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.inputStatus").value("unavailable"))
                .andExpect(jsonPath("$.output").value("README.md"))
                .andExpect(jsonPath("$.resultStatus").value("available"))
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void reportsUpstreamTruncationAndFileMediaOfAResultWithoutText() throws Exception {
        var media = JSON.createArrayNode();
        media.addObject().putObject("fileData").put("mimeType", "application/pdf").put("fileUri", "files/report.pdf");
        savedDetails("read_file", JSON.createObjectNode().put("file_path", "report.pdf"),
                JSON.createObjectNode().put("previewTruncated", true), null, null, media);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.error").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(jsonPath("$.truncated").value(true))
                .andExpect(jsonPath("$.resultStatus").value("available"))
                .andExpect(jsonPath("$.mediaOmitted").value(true))
                .andExpect(response -> contract("getWebShellToolDetails", "WebShellToolDetails",
                        response.getResponse().getContentAsString()));
    }

    @Test
    void refusesAnItemRequestedThroughAnotherReadableSession() throws Exception {
        savedDetails("read_file", "error", "private error");
        fixture.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " SELECT tenant_id, 'session-2', agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref FROM ma_session"
                + " WHERE tenant_id = 'tenant-1' AND session_id = 'session-1'");
        fixture.jdbc().update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('tenant-1', 'session-2', 'SESSION', '', 1)");
        sessions.requireReadableSession("tenant-1", "reader", "session-2");
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-details/get").contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.createObjectNode().put("sessionId", "session-2").put("itemId", itemId).toString())))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("tool_details_not_found"));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("private error"));
    }

    @Test
    void boundsToolDetailsAndRejectsCorruptCommittedBytes() throws Exception {
        savedDetails("read_file", "output", "界".repeat(4000));
        String body = mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.truncated").value(true)).andReturn().getResponse().getContentAsString();
        assertThat(JSON.readTree(body).path("output").asText().getBytes(StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(8192);
        fixture.jdbc().update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = ?",
                "changed".getBytes(StandardCharsets.UTF_8), "details-result");
        mvc.perform(asReader(toolDetails())).andExpect(status().isConflict());
    }

    @Test
    void readsChunkedToolMessagesAndRefusesOversizedJournalRows() throws Exception {
        savedDetails("read_file", "output", "saved chunk\n".repeat(7000));
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.truncated").value(true));
        byte[] oversized = new byte[8 * 1024 * 1024 + 1];
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?",
                oversized, oversized.length, org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized));
        mvc.perform(asReader(toolDetails())).andExpect(status().isPayloadTooLarge());
    }

    @Test
    void readsTheLaterCommittedMessageWhenO3KeptAnEarlierItemSequence() throws Exception {
        savedDetails("read_file", "error", "saved file error");
        long first = fixture.jdbc().queryForObject("SELECT MIN(journal_revision) FROM ma_session_journal_tx", Long.class);
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        assertThat(last).isGreaterThan(first);
        long earlier = fixture.jdbc().queryForObject("SELECT first_sequence FROM ma_session_journal_tx WHERE journal_revision = ?",
                Long.class, first);
        long later = fixture.jdbc().queryForObject("SELECT last_sequence FROM ma_session_journal_tx WHERE journal_revision = ?",
                Long.class, last);
        byte[] full = fixture.jdbc().queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = ?",
                byte[].class, last);
        byte[] call = new String(full, StandardCharsets.UTF_8).split("\n")[0].getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision < ?", call, call.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(call), last);
        var attributes = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.readTree(fixture.jdbc().queryForObject(
                "SELECT attributes_json FROM ma_message WHERE item_id = ?", String.class, itemId));
        attributes.put("sourceSequence", earlier);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        fixture.jdbc().update("UPDATE ma_public_event SET event_type = 'item.tool_call.updated', source_key = ?",
                "boot:epoch:" + later);
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved file error"));
        attributes.put("sourceSequence", later);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        fixture.jdbc().update("DELETE FROM ma_public_event");
        mvc.perform(asReader(toolDetails())).andExpect(status().isOk())
                .andExpect(jsonPath("$.output").value("saved file error"));
    }

    @Test
    void batchToolDetailsMatchesSingleReadsDeduplicatesAndIsolatesSessions() throws Exception {
        setupApi(ToolPublicationStoreTest.toolDetailsFixture(dataSource()));
        String prompt = fixture.jdbc().queryForObject(
                "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        String turnId = fixture.jdbc().queryForObject(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        String readItem = itemId;
        String shellItem = "item-batch-shell";
        String mcpItem = "item-batch-mcp";
        String emptyItem = "item-batch-empty";
        String otherSessionItem = "item-other-session";
        updateToolMessage(readItem, "read_file", "call-read", 0);
        insertToolMessage("session-1", turnId, shellItem, "run_shell_command", "call-shell", 0);
        insertToolMessage("session-1", turnId, mcpItem, "mcp_" + "0123456789abcdef".repeat(2), "call-mcp", 0);
        insertToolMessage("session-1", turnId, emptyItem, "run_shell_command", "call-empty", 0);

        createSecondReadableSession("session-2", otherSessionItem);

        var assistantRecord = JSON.createObjectNode().put("uuid", "batch-call").put("daemonPromptId", prompt);
        var callParts = assistantRecord.putObject("message").putArray("parts");
        callParts.addObject().putObject("functionCall").put("id", "call-read").put("name", "read_file")
                .set("args", JSON.createObjectNode().put("file_path", "README.md").put("offset", 1));
        callParts.addObject().putObject("functionCall").put("id", "call-shell").put("name", "run_shell_command")
                .set("args", JSON.createObjectNode().put("command", "exit 7").put("secret", "hidden"));
        callParts.addObject().putObject("functionCall").put("id", "call-mcp")
                .put("name", "mcp_" + "0123456789abcdef".repeat(2))
                .set("args", JSON.createObjectNode().put("query", "prs"));
        callParts.addObject().putObject("functionCall").put("id", "call-empty").put("name", "run_shell_command")
                .set("args", JSON.createObjectNode().put("command", "true"));

        var readResp = JSON.createObjectNode().put("uuid", "batch-res-read").put("daemonPromptId", prompt);
        readResp.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-read").put("name", "read_file")
                .set("response", JSON.createObjectNode().put("output", "hello readme"));

        var shellResp = JSON.createObjectNode().put("uuid", "batch-res-shell").put("daemonPromptId", prompt);
        shellResp.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-shell").put("name", "run_shell_command")
                .set("response", JSON.createObjectNode().put("output", "saved stdout").put("error", "command failed"));
        shellResp.putObject("toolCallResult").put("callId", "call-shell").set("resultDisplay", savedShellDisplay());

        var mcpResp = JSON.createObjectNode().put("uuid", "batch-res-mcp").put("daemonPromptId", prompt);
        mcpResp.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-mcp").put("name", "mcp_" + "0123456789abcdef".repeat(2))
                .set("response", JSON.createObjectNode().put("output", "界".repeat(4000)).put("outputTruncated", true));

        var emptyResp = JSON.createObjectNode().put("uuid", "batch-res-empty").put("daemonPromptId", prompt);
        emptyResp.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-empty").put("name", "run_shell_command")
                .set("response", JSON.createObjectNode().put("output", ""));

        // Trailing record matching session-2's prompt/call ensures removing the metadata session_id filter turns red.
        var foreignSentinel = JSON.createObjectNode().put("uuid", "batch-other-sentinel")
                .put("daemonPromptId", "prompt-other");
        foreignSentinel.putObject("message").putArray("parts").addObject().putObject("functionCall")
                .put("id", "call-other").put("name", "read_file")
                .set("args", JSON.createObjectNode().put("file_path", "secret.txt"));

        String records = String.join("\n",
                detailsEvent("assistant", assistantRecord),
                detailsEvent("tool_result", readResp),
                detailsEvent("tool_result", shellResp),
                detailsEvent("tool_result", mcpResp),
                detailsEvent("tool_result", emptyResp),
                detailsEvent("assistant", foreignSentinel));
        byte[] bytes = records.getBytes(StandardCharsets.UTF_8);
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", bytes, bytes.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes), last);

        var resourceSpy = org.mockito.Mockito.spy(new JdbcManagedExtensionRecordStore(fixture.jdbc()));
        var batchService = new ManagedToolDetailsService(sessions,
                new JdbcManagedToolDetailsStore(fixture.jdbc(), resourceSpy, JSON));
        var batchMvc = MockMvcBuilders.standaloneSetup(new ManagedToolDetailsController(batchService))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(JSON))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON)).build();

        String batchBody = batchMvc.perform(asReader(toolDetailsBatch("session-1",
                        readItem, shellItem, mcpItem, emptyItem, readItem, "item-unknown", otherSessionItem)))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(response -> contract("batchGetWebShellToolDetails",
                        "WebShellToolDetailsBatchResponse", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);

        // One backward scan reads the shared assistant message and each result message once.
        org.mockito.Mockito.verify(resourceSpy, org.mockito.Mockito.times(5))
                .readCommittedResource(org.mockito.ArgumentMatchers.eq("tenant-1"),
                        org.mockito.ArgumentMatchers.eq("session-1"), org.mockito.ArgumentMatchers.any());

        JsonNode items = JSON.readTree(batchBody).path("items");
        assertThat(items.size()).isEqualTo(6);
        for (String authorized : new String[] {readItem, shellItem, mcpItem, emptyItem}) {
            String singleBody = mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-details/get")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(JSON.createObjectNode().put("sessionId", "session-1")
                                    .put("itemId", authorized).toString())))
                    .andExpect(status().isOk())
                    .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
            assertThat(items.path(authorized).path("status").asText()).isEqualTo("available");
            assertThat(items.path(authorized).path("details")).isEqualTo(JSON.readTree(singleBody));
        }
        assertThat(items.path(shellItem).path("details").path("error").asText()).isEqualTo("command failed");
        assertThat(items.path(shellItem).path("details").path("shellResult").path("outcome").asText()).isEqualTo("failed");
        assertThat(items.path(mcpItem).path("details").path("truncated").asBoolean()).isTrue();
        assertThat(items.path(emptyItem).path("details").path("output").asText()).isEmpty();
        assertThat(items.path(emptyItem).path("details").path("resultStatus").asText()).isEqualTo("available");
        assertThat(items.path("item-unknown").path("status").asText()).isEqualTo("unavailable");
        assertThat(items.path("item-unknown").has("details")).isFalse();
        assertThat(items.path(otherSessionItem).path("status").asText()).isEqualTo("unavailable");
        assertThat(items.path(otherSessionItem).has("details")).isFalse();

        // Authorization: missing actor, wrong tenant, no grant, revoked grant, DELETING Session.
        mvc.perform(toolDetailsBatch("session-1", readItem).header(TenantContextFilter.HEADER, "tenant-1"))
                .andExpect(status().isUnauthorized());
        mvc.perform(asActor(toolDetailsBatch("session-1", readItem), "other-tenant", "reader"))
                .andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetailsBatch("session-1", readItem), "tenant-1", "no-grant"))
                .andExpect(status().isNotFound());
        fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?",
                "reader".getBytes(StandardCharsets.UTF_8));
        mvc.perform(asReader(toolDetailsBatch("session-1", readItem)))
                .andExpect(status().isNotFound());
        mvc.perform(asActor(toolDetailsBatch("session-1", readItem), "tenant-1", "metadata-reader"))
                .andExpect(status().isOk());
        fixture.jdbc().update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session-1'");
        mvc.perform(asActor(toolDetailsBatch("session-1", readItem), "tenant-1", "metadata-reader"))
                .andExpect(status().isNotFound());
    }

    @Test
    void batchToolDetailsEnforcesValidationHistoryLimitsResponseCapAndIntegrity() throws Exception {
        setupApi(ToolPublicationStoreTest.toolDetailsFixture(dataSource()));
        String prompt = fixture.jdbc().queryForObject(
                "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        String turnId = fixture.jdbc().queryForObject(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");

        // Validation: empty list, >20 items (even duplicates), blank ID, unknown field.
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-details/batch-get")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\",\"itemIds\":[]}")))
                .andExpect(status().isBadRequest());
        var tooMany = JSON.createArrayNode();
        for (int index = 0; index < 21; index++) {
            tooMany.add(itemId);
        }
        var tooManyBody = JSON.createObjectNode().put("sessionId", "session-1");
        tooManyBody.set("itemIds", tooMany);
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-details/batch-get")
                        .contentType(MediaType.APPLICATION_JSON).content(tooManyBody.toString())))
                .andExpect(status().isBadRequest());
        mvc.perform(asReader(toolDetailsBatch("session-1", "   ")))
                .andExpect(status().isBadRequest());
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-details/batch-get")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\",\"itemIds\":[\"" + itemId + "\"],\"extra\":true}")))
                .andExpect(status().isBadRequest());

        // History limit hit mid-scan keeps already-settled newer item and marks older item limit_exceeded.
        long first = fixture.jdbc().queryForObject("SELECT MIN(journal_revision) FROM ma_session_journal_tx", Long.class);
        long last = fixture.jdbc().queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET first_sequence = 1, last_sequence = 1"
                + " WHERE journal_revision = ?", first);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET first_sequence = 2, last_sequence = 2"
                + " WHERE journal_revision = ?", last);
        long firstSeq = 1L;
        long lastSeq = 2L;
        String newerItem = itemId;
        String olderItem = "item-older-limit";
        updateToolMessage(newerItem, "read_file", "call-new", lastSeq);
        insertToolMessage("session-1", turnId, olderItem, "read_file", "call-old", firstSeq);

        var newCall = JSON.createObjectNode().put("uuid", "new-call").put("daemonPromptId", prompt);
        newCall.putObject("message").putArray("parts").addObject().putObject("functionCall")
                .put("id", "call-new").put("name", "read_file")
                .set("args", JSON.createObjectNode().put("file_path", "new.txt"));
        var newRes = JSON.createObjectNode().put("uuid", "new-res").put("daemonPromptId", prompt);
        newRes.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-new").put("name", "read_file")
                .set("response", JSON.createObjectNode().put("output", "fresh content"));
        String newerLines = detailsEvent("assistant", newCall) + "\n" + detailsEvent("tool_result", newRes);
        byte[] newerBytes = newerLines.getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", newerBytes, newerBytes.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(newerBytes), last);
        byte[] oversized = new byte[8 * 1024 * 1024 + 1];
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision < ?", oversized, oversized.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized), last);

        mvc.perform(asReader(toolDetailsBatch("session-1", newerItem, olderItem)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + newerItem + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + newerItem + "'].details.output").value("fresh content"))
                .andExpect(jsonPath("$.items['" + olderItem + "'].status").value("limit_exceeded"))
                .andExpect(jsonPath("$.items['" + olderItem + "'].details").doesNotExist())
                .andExpect(response -> contract("batchGetWebShellToolDetails",
                        "WebShellToolDetailsBatchResponse", response.getResponse().getContentAsString()));

        // An oversized newer row blocks only newer targets without discarding older targets below it.
        var oldCall = JSON.createObjectNode().put("uuid", "old-call").put("daemonPromptId", prompt);
        oldCall.putObject("message").putArray("parts").addObject().putObject("functionCall")
                .put("id", "call-old").put("name", "read_file")
                .set("args", JSON.createObjectNode().put("file_path", "old.txt"));
        var oldRes = JSON.createObjectNode().put("uuid", "old-res").put("daemonPromptId", prompt);
        oldRes.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-old").put("name", "read_file")
                .set("response", JSON.createObjectNode().put("output", "older content"));
        byte[] olderBytes = (detailsEvent("assistant", oldCall) + "\n" + detailsEvent("tool_result", oldRes))
                .getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", olderBytes, olderBytes.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(olderBytes), first);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", oversized, oversized.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized), last);
        mvc.perform(asReader(toolDetailsBatch("session-1", newerItem, olderItem)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + newerItem + "'].status").value("limit_exceeded"))
                .andExpect(jsonPath("$.items['" + newerItem + "'].details").doesNotExist())
                .andExpect(jsonPath("$.items['" + olderItem + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + olderItem + "'].details.output").value("older content"));

        // Response size cap (1 MiB): 20 heavily JSON-escaped items fit partially and degrade tail to limit_exceeded.
        var escapedLines = new java.util.ArrayList<String>();
        String[] twentyIds = new String[20];
        String controlPayload = "\u0001".repeat(8192);
        var callMsg = JSON.createObjectNode().put("uuid", "cap-calls").put("daemonPromptId", prompt);
        var capCallParts = callMsg.putObject("message").putArray("parts");
        for (int index = 0; index < 20; index++) {
            String id = index == 0 ? newerItem : "item-cap-" + index;
            twentyIds[index] = id;
            String callId = "cap-call-" + index;
            if (index == 0) {
                updateToolMessage(id, "run_shell_command", callId, lastSeq);
            } else {
                insertToolMessage("session-1", turnId, id, "run_shell_command", callId, lastSeq);
            }
            capCallParts.addObject().putObject("functionCall").put("id", callId).put("name", "run_shell_command")
                    .set("args", JSON.createObjectNode().put("command", "echo " + index));
            var resMsg = JSON.createObjectNode().put("uuid", "cap-res-" + index).put("daemonPromptId", prompt);
            resMsg.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                    .put("id", callId).put("name", "run_shell_command")
                    .set("response", JSON.createObjectNode().put("output", controlPayload).put("error", controlPayload));
            escapedLines.add(detailsEvent("tool_result", resMsg));
        }
        escapedLines.add(0, detailsEvent("assistant", callMsg));
        byte[] capTx = String.join("\n", escapedLines).getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", capTx, capTx.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(capTx), last);

        String capBody = mvc.perform(asReader(toolDetailsBatch("session-1", twentyIds)))
                .andExpect(status().isOk())
                .andExpect(response -> contract("batchGetWebShellToolDetails",
                        "WebShellToolDetailsBatchResponse", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(capBody.getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(1024 * 1024);
        JsonNode capItems = JSON.readTree(capBody).path("items");
        assertThat(capItems.size()).isEqualTo(20);
        assertThat(capItems.path(twentyIds[0]).path("status").asText()).isEqualTo("available");
        assertThat(capItems.path(twentyIds[19]).path("status").asText()).isEqualTo("limit_exceeded");
        int availableCount = 0;
        int limitCount = 0;
        boolean sawLimit = false;
        for (String id : twentyIds) {
            String status = capItems.path(id).path("status").asText();
            if ("available".equals(status)) {
                assertThat(sawLimit).isFalse();
                availableCount++;
            } else if ("limit_exceeded".equals(status)) {
                sawLimit = true;
                limitCount++;
            }
        }
        assertThat(availableCount).isGreaterThan(0);
        assertThat(limitCount).isGreaterThan(0);
        assertThat(availableCount + limitCount).isEqualTo(20);

        // Corrupt committed resource fails closed with 409.
        fixture.jdbc().update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = ?",
                "corrupt".getBytes(StandardCharsets.UTF_8), "cap-calls");
        mvc.perform(asReader(toolDetailsBatch("session-1", newerItem)))
                .andExpect(status().isConflict());
    }

    @Test
    void batchToolDetailsEnforcesMidTxReadLimitCumulativeBudgetPageCapAndMidReadRevocation() throws Exception {
        setupApi(ToolPublicationStoreTest.toolDetailsFixture(dataSource()));
        String prompt = fixture.jdbc().queryForObject(
                "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        String turnId = fixture.jdbc().queryForObject(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        long last = fixture.jdbc().queryForObject(
                "SELECT MAX(journal_revision) FROM ma_session_journal_tx", Long.class);
        long first = fixture.jdbc().queryForObject(
                "SELECT MIN(journal_revision) FROM ma_session_journal_tx", Long.class);

        // 1. Same-transaction readLimitHit keeps already-completed item A available and degrades item B.
        String itemA = itemId;
        String itemB = "item-mid-tx-limit";
        updateToolMessage(itemA, "read_file", "call-a", 0);
        insertToolMessage("session-1", turnId, itemB, "read_file", "call-b", 0);
        var callA = JSON.createObjectNode().put("uuid", "mid-call-a").put("daemonPromptId", prompt);
        callA.putObject("message").putArray("parts").addObject().putObject("functionCall")
                .put("id", "call-a").put("name", "read_file")
                .set("args", JSON.createObjectNode().put("file_path", "a.txt"));
        var resA = JSON.createObjectNode().put("uuid", "mid-res-a").put("daemonPromptId", prompt);
        resA.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", "call-a").put("name", "read_file")
                .set("response", JSON.createObjectNode().put("output", "completed before limit"));
        var overBudgetEvent = JSON.createObjectNode();
        var ms = overBudgetEvent.putObject("managedSession").put("kind", "message.committed");
        ms.putObject("sessionKey").put("tenantId", "tenant-1")
                .put("workspaceId", "workspace-1").put("sessionId", "session-1");
        var overPayload = ms.putObject("payload").put("role", "assistant").put("messageId", "mid-call-b");
        overPayload.putObject("contentRef").put("kind", "managed-message")
                .put("resourceId", "missing-huge").put("byteLength", 16 * 1024 * 1024 + 1);
        String callAEvent = detailsEvent("assistant", callA);
        String resAEvent = detailsEvent("tool_result", resA);
        byte[] midTx = String.join("\n", callAEvent, resAEvent, overBudgetEvent.toString())
                .getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", midTx, midTx.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(midTx), last);

        mvc.perform(asReader(toolDetailsBatch("session-1", itemA, itemB)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + itemA + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + itemA + "'].details.output").value("completed before limit"))
                .andExpect(jsonPath("$.items['" + itemB + "'].status").value("limit_exceeded"))
                .andExpect(jsonPath("$.items['" + itemB + "'].details").doesNotExist());

        // 2. Post-read authorize rejects mid-read grant revocation for both single and batch routes.
        var realStore = new JdbcManagedToolDetailsStore(fixture.jdbc(),
                new JdbcManagedExtensionRecordStore(fixture.jdbc()), JSON);
        var revokingStore = new com.alibaba.qwen.code.managedagent.repository.ManagedToolDetailsStore() {
            @Override
            public com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails read(
                    String tenant, String workspace, String session, String id) {
                var result = realStore.read(tenant, workspace, session, id);
                fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?",
                        "reader".getBytes(StandardCharsets.UTF_8));
                return result;
            }

            @Override
            public com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse readBatch(
                    String tenant, String workspace, String session, java.util.List<String> ids) {
                var result = realStore.readBatch(tenant, workspace, session, ids);
                fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?",
                        "reader".getBytes(StandardCharsets.UTF_8));
                return result;
            }
        };
        var revokingMvc = MockMvcBuilders.standaloneSetup(
                        new ManagedToolDetailsController(new ManagedToolDetailsService(sessions, revokingStore)))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(JSON))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON)).build();
        revokingMvc.perform(asReader(toolDetailsBatch("session-1", itemA)))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.items").doesNotExist());
        fixture.jdbc().update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant-1', 'workspace-1', 'reader', 'READER')");
        revokingMvc.perform(asReader(toolDetails()))
                .andExpect(status().isNotFound());
        fixture.jdbc().update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant-1', 'workspace-1', 'reader', 'READER')");

        // 3. Cumulative 16 MiB read budget across valid <= 8 MiB rows keeps settled newer item available.
        fixture.jdbc().update("DELETE FROM ma_public_event WHERE tenant_id = 'tenant-1'"
                + " AND session_id = 'session-1' AND item_id = ?", itemA);
        long midRev = last + 1;
        long topRev = last + 2;
        byte[] padSixMiB = ("{\"managedSession\":{\"kind\":\"noop\",\"pad\":\""
                + "x".repeat(6 * 1024 * 1024) + "\"}}").getBytes(StandardCharsets.UTF_8);
        String padDigest = org.apache.commons.codec.digest.DigestUtils.sha256Hex(padSixMiB);
        byte[] topWithItemA = (callAEvent + "\n" + resAEvent + "\n"
                + "{\"managedSession\":{\"kind\":\"noop\",\"pad\":\""
                + "y".repeat(6 * 1024 * 1024) + "\"}}").getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("DELETE FROM ma_session_journal_tx WHERE journal_revision > ?", first);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", padSixMiB, padSixMiB.length, padDigest, first);
        insertJournalTx(first, midRev, padSixMiB, padDigest);
        insertJournalTx(first, topRev, topWithItemA,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(topWithItemA));

        mvc.perform(asReader(toolDetailsBatch("session-1", itemA, itemB)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + itemA + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + itemA + "'].details.output").value("completed before limit"))
                .andExpect(jsonPath("$.items['" + itemB + "'].status").value("limit_exceeded"))
                .andExpect(jsonPath("$.items['" + itemB + "'].details").doesNotExist());

        // 4. 512-page scan cap keeps an already-answered partial item available while degrading an unresolved item.
        fixture.jdbc().update("DELETE FROM ma_session_journal_tx WHERE journal_revision > ?", first);
        byte[] noopRow = "{\"managedSession\":{\"kind\":\"noop\"}}".getBytes(StandardCharsets.UTF_8);
        String noopDigest = org.apache.commons.codec.digest.DigestUtils.sha256Hex(noopRow);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE journal_revision = ?", noopRow, noopRow.length, noopDigest, first);
        var fillerRows = new java.util.ArrayList<Object[]>(512);
        for (int index = 1; index <= 512; index++) {
            long rev = first + index;
            byte[] cmdRef = ("cmd-page-" + rev).getBytes(StandardCharsets.UTF_8);
            fillerRows.add(new Object[] {
                    rev, cmdRef, "tx-page-" + rev, "cmd-page-" + rev, noopRow, noopRow.length, noopDigest, first
            });
        }
        fixture.jdbc().batchUpdate("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id,"
                        + " journal_revision, command_ref, transaction_id, operation, command_id, content_digest,"
                        + " first_sequence, last_sequence, event_count, writer_generation, writer_id,"
                        + " writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length,"
                        + " record_digest, gmt_create)"
                        + " SELECT tenant_id, workspace_id, session_id, ?, ?, ?, operation, ?, content_digest,"
                        + " 0, 0, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                        + " record_encoding, ?, ?, ?, gmt_create"
                        + " FROM ma_session_journal_tx WHERE journal_revision = ?",
                fillerRows);
        byte[] answerOnly = resAEvent.getBytes(StandardCharsets.UTF_8);
        insertJournalTx(first, first + 513, answerOnly,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(answerOnly));

        mvc.perform(asReader(toolDetailsBatch("session-1", itemA, itemB)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + itemA + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + itemA + "'].details.inputStatus").value("unavailable"))
                .andExpect(jsonPath("$.items['" + itemA + "'].details.resultStatus").value("available"))
                .andExpect(jsonPath("$.items['" + itemA + "'].details.output").value("completed before limit"))
                .andExpect(jsonPath("$.items['" + itemB + "'].status").value("limit_exceeded"))
                .andExpect(jsonPath("$.items['" + itemB + "'].details").doesNotExist());

        // Exactly 512 total transactions (history completely walked) reports unavailable matching /get.
        fixture.jdbc().update("DELETE FROM ma_session_journal_tx WHERE journal_revision <= ?", first + 1);
        mvc.perform(asReader(toolDetailsBatch("session-1", itemA, itemB)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items['" + itemA + "'].status").value("available"))
                .andExpect(jsonPath("$.items['" + itemB + "'].status").value("unavailable"))
                .andExpect(jsonPath("$.items['" + itemB + "'].details").doesNotExist());
    }

    private void insertJournalTx(long templateRevision, long revision, byte[] bytes, String digest) {
        byte[] cmdRef = ("cmd-batch-" + revision).getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id,"
                        + " journal_revision, command_ref, transaction_id, operation, command_id, content_digest,"
                        + " first_sequence, last_sequence, event_count, writer_generation, writer_id,"
                        + " writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length,"
                        + " record_digest, gmt_create)"
                        + " SELECT tenant_id, workspace_id, session_id, ?, ?, ?, operation, ?, content_digest,"
                        + " 0, 0, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                        + " record_encoding, ?, ?, ?, gmt_create"
                        + " FROM ma_session_journal_tx WHERE journal_revision = ?",
                revision, cmdRef, "tx-batch-" + revision, "cmd-batch-" + revision,
                bytes, bytes.length, digest, templateRevision);
    }

    private MockHttpServletRequestBuilder toolDetails() {
        return post("/api/agent/web-shell/v1/tool-details/get").contentType(MediaType.APPLICATION_JSON)
                .content(JSON.createObjectNode().put("sessionId", "session-1").put("itemId", itemId).toString());
    }

    private MockHttpServletRequestBuilder toolDetailsBatch(String sessionId, String... itemIds) {
        var body = JSON.createObjectNode().put("sessionId", sessionId);
        var ids = body.putArray("itemIds");
        for (String id : itemIds) {
            ids.add(id);
        }
        return post("/api/agent/web-shell/v1/tool-details/batch-get").contentType(MediaType.APPLICATION_JSON)
                .content(body.toString());
    }

    private void updateToolMessage(String targetItemId, String toolName, String callId, long sourceSequence) {
        var attrs = JSON.createObjectNode().put("name", toolName).put("toolCallId", callId);
        if (sourceSequence > 0) {
            attrs.put("sourceSequence", sourceSequence);
        }
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE tenant_id = 'tenant-1'"
                        + " AND session_id = 'session-1' AND item_id = ?",
                attrs.toString(), targetItemId);
    }

    private void insertToolMessage(String sessionId, String turnId, String targetItemId, String toolName,
            String callId, long sourceSequence) {
        var attrs = JSON.createObjectNode().put("name", toolName).put("toolCallId", callId);
        if (sourceSequence > 0) {
            attrs.put("sourceSequence", sourceSequence);
        }
        fixture.jdbc().update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                        + " item_role, item_status, attributes_json, first_sequence, last_sequence, gmt_create,"
                        + " gmt_modified, revision, parts_json)"
                        + " SELECT tenant_id, ?, ?, ?, 'tool_call', item_role, item_status, ?, first_sequence,"
                        + " last_sequence, gmt_create, gmt_modified, 1, parts_json FROM ma_message"
                        + " WHERE tenant_id = 'tenant-1' AND session_id = 'session-1' AND item_id = ?",
                sessionId, targetItemId, turnId, attrs.toString(), itemId);
    }

    private void createSecondReadableSession(String sessionId, String otherItemId) {
        fixture.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " SELECT tenant_id, ?, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref FROM ma_session"
                + " WHERE tenant_id = 'tenant-1' AND session_id = 'session-1'", sessionId);
        fixture.jdbc().update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                + " VALUES ('tenant-1', ?, 'SESSION', '', 1)", sessionId);
        fixture.jdbc().update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                + " payload_digest, status, gmt_create, gmt_modified)"
                + " SELECT tenant_id, ?, 'turn-other', 'prompt-other', input_json, payload_digest, status,"
                + " gmt_create, gmt_modified FROM ma_turn WHERE tenant_id = 'tenant-1' AND session_id = 'session-1'",
                sessionId);
        insertToolMessage(sessionId, "turn-other", otherItemId, "read_file", "call-other", 0);
        sessions.requireReadableSession("tenant-1", "reader", sessionId);
    }

    private void journal(String line, String where, long revision) {
        byte[] bytes = line.getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                + " WHERE " + where, bytes, bytes.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes), revision);
    }

    private void savedDetails(String tool, String field, String output) throws Exception {
        var input = JSON.createObjectNode();
        input.put("read_file".equals(tool) ? "file_path" : "command",
                "read_file".equals(tool) ? "/tmp/pr-14599.diff" : "printf sentinel");
        savedDetails(tool, field, output, input);
    }

    private void savedDetails(String tool, String field, String output, JsonNode input) throws Exception {
        savedDetails(tool, input, JSON.createObjectNode().put(field, output));
    }

    private void savedDetails(String tool, JsonNode input, JsonNode result) throws Exception {
        savedDetails(tool, input, result, null, null);
    }

    private void savedDetails(String tool, JsonNode input, JsonNode result, JsonNode display, String displayCallId) throws Exception {
        savedDetails(tool, input, result, display, displayCallId, null);
    }

    private void savedDetails(String tool, JsonNode input, JsonNode result, JsonNode display, String displayCallId,
            JsonNode mediaParts) throws Exception {
        if (fixture == null) {
            setupApi(ToolPublicationStoreTest.toolDetailsFixture(dataSource()));
        } else {
            fixture.jdbc().update("DELETE FROM ma_resource WHERE resource_id IN (?, ?)", "details-call", "details-result");
        }
        String prompt = fixture.jdbc().queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, "tenant-1", "session-1");
        var attributes = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.readTree(fixture.jdbc().queryForObject(
                "SELECT attributes_json FROM ma_message WHERE item_id = ?", String.class, itemId));
        attributes.put("name", tool);
        fixture.jdbc().update("UPDATE ma_message SET attributes_json = ? WHERE item_id = ?", attributes.toString(), itemId);
        var call = JSON.createObjectNode().put("id", "model-1").put("name", tool).set("args", input);
        var response = JSON.createObjectNode().put("id", "model-1").put("name", tool);
        response.set("response", result);
        if (mediaParts != null) {
            response.set("parts", mediaParts);
        }
        var callRecord = JSON.createObjectNode().put("uuid", "details-call").put("daemonPromptId", prompt);
        callRecord.putObject("message").putArray("parts").addObject().set("functionCall", call);
        var resultRecord = JSON.createObjectNode().put("uuid", "details-result").put("daemonPromptId", prompt);
        resultRecord.putObject("message").putArray("parts").addObject().set("functionResponse", response);
        if (display != null) {
            resultRecord.putObject("toolCallResult").put("callId", displayCallId).set("resultDisplay", display);
        }
        String records = detailsEvent("assistant", callRecord) + "\n" + detailsEvent("tool_result", resultRecord);
        byte[] bytes = records.getBytes(StandardCharsets.UTF_8);
        fixture.jdbc().update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?",
                bytes, bytes.length, org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes));
    }

    private String detailsEvent(String role, JsonNode record) throws Exception {
        String id = record.path("uuid").asText();
        byte[] bytes = JSON.writeValueAsBytes(record);
        JsonNode ref;
        if (bytes.length > 64 * 1024) {
            var manifest = JSON.createObjectNode();
            var parts = manifest.putArray("parts");
            for (int offset = 0; offset < bytes.length; offset += 60 * 1024) {
                parts.add(detailsResource(id + "-" + offset, "managed-message-part",
                        java.util.Arrays.copyOfRange(bytes, offset, Math.min(offset + 60 * 1024, bytes.length))));
            }
            ref = detailsResource(id, "managed-message-chunks", JSON.writeValueAsBytes(manifest));
        } else {
            ref = detailsResource(id, "managed-message", bytes);
        }
        var event = JSON.createObjectNode().put("kind", "message.committed");
        event.putObject("sessionKey").put("tenantId", "tenant-1").put("workspaceId", "workspace-1").put("sessionId", "session-1");
        event.putObject("payload").put("role", role).put("messageId", id).set("contentRef", ref);
        return JSON.createObjectNode().set("managedSession", event).toString();
    }

    private JsonNode detailsResource(String id, String kind, byte[] bytes) {
        String digest = org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes);
        fixture.jdbc().update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id,"
                        + " resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 1)",
                "tenant-1", "workspace-1", "session-1",
                id, kind, bytes.length, digest, bytes);
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind)
                .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
    }

    @Test
    void unboundReadableSessionHasNoArtifactCapabilityOrRoutes() throws Exception {
        setup();
        fixture.jdbc().update("UPDATE ma_session SET workspace_id=NULL, workspace_generation=NULL, workspace_storage_id=NULL, cwd_relative=NULL, context_config_ref=NULL, context_revision=NULL, workspace_config_ref=NULL, workspace_policy_ref=NULL");
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        for (String path : new String[] {"/items/" + itemId + "/tool-result", "/artifacts",
                "/artifacts/" + stdout.path("id").asText(), "/artifacts/" + stdout.path("id").asText() + "/content"}) {
            mvc.perform(asReader(get(ROOT + path))).andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("artifact_not_found"));
        }
        for (String route : new String[] {"tool-results/get", "artifacts/get", "artifacts/query"}) {
            var body = JSON.createObjectNode().put("sessionId", "session-1");
            if (route.equals("tool-results/get")) {
                body.put("itemId", itemId);
            } else if (route.equals("artifacts/get")) {
                body.put("artifactId", stdout.path("id").asText());
            }
            mvc.perform(asReader(post("/api/agent/web-shell/v1/" + route))
                    .contentType(MediaType.APPLICATION_JSON).content(body.toString()))
                    .andExpect(status().isNotFound()).andExpect(jsonPath("$.error.code").value("artifact_not_found"));
        }
    }

    @Test
    void contentAdmissionChecksCatalogOnceAndChunkGuardsStillRun() throws Exception {
        setup();
        var reader = org.mockito.Mockito.spy(fixture.reader());
        var policy = org.mockito.Mockito.spy(fixture.policy());
        var service = new ManagedArtifactService(sessions, fixture.results(), reader, policy, fixture.properties(),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        var response = new org.springframework.mock.web.MockHttpServletResponse();
        service.content(new com.alibaba.qwen.code.managedagent.model.TenantContext("tenant-1", "reader"),
                "session-1", stdout.path("id").asText(), stdout.path("revision").asText(), "bytes=0-2", null, null, response);
        assertThat(response.getContentAsByteArray()).isEqualTo("abc".getBytes(StandardCharsets.UTF_8));
        org.mockito.Mockito.verify(reader, org.mockito.Mockito.times(1)).available(org.mockito.ArgumentMatchers.any());
        org.mockito.Mockito.verify(policy, org.mockito.Mockito.atLeast(2)).readOriginal("tenant-1", "reader", "workspace-1", "session-1");
    }

    @Test
    void advertisesConfiguredArtifactReadsUntilSessionDeletion() {
        setup();
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isTrue();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isTrue();
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().sessionClose()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().sessionClose()).isFalse();
        fixture.jdbc().update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session-1'");
        assertThat(sessions.getPublicSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
        assertThat(sessions.getWebShellSession("tenant-1", "reader", "session-1").capabilities().artifacts()).isFalse();
    }

    @Test
    void exposesOriginalCommittedBytesAfterWriterSealAndSessionClose() throws Exception {
        setup();
        new TransactionTemplate(fixture.manager()).executeWithoutResult(ignored ->
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc()).sealWriter("tenant-1", "session-1", "a".repeat(32),
                        new SealWriterRequest("workspace-1", "writer-1", 1)));
        assertThat(fixture.jdbc().queryForObject("SELECT state FROM ma_session_head", String.class))
                .isEqualTo("SEALED");
        assertThat(fixture.sessions().requireSession("tenant-1", "session-1").status()).isEqualTo("CLOSED");

        var result = mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store")).andExpect(jsonPath("$.result.turn_id").value("turn_public_1"))
                .andExpect(jsonPath("$.result.execution_status").value("success"))
                .andExpect(jsonPath("$.result.capture_status").value("complete"))
                .andExpect(jsonPath("$.result.delivery_status").value("committed"))
                .andExpect(jsonPath("$.access.can_read_content").value(true))
                .andExpect(response ->
                                        contract(
                                                "getToolResult",
                                                "ToolResultResponse", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString();
        assertThat(result).doesNotContain("publicationId", "manifestRef", "object_key", "writerToken", "runtime-call-1");
        var list = mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(response ->
                                        contract(
                                                "listArtifacts",
                                                "PublicArtifactList", response.getResponse().getContentAsString()))
                .andReturn().getResponse().getContentAsString();
        mvc.perform(asReader(bytes(stdout)).header("Range", "bytes=1-2")
                        .header("If-Match", "\"" + stdout.path("sha256").asText() + "\""))
                .andExpect(status().isPartialContent()).andExpect(content().bytes(new byte[] {'b', 'c'}))
                .andExpect(header().string("Content-Range", "bytes 1-2/3"))
                .andExpect(header().string("Content-Length", "2"))
                .andExpect(header().string("Repr-Digest", reprDigest()))
                .andExpect(response -> binaryContract(response.getResponse()))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Cache-Control", "private, no-store, no-transform"));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isOk())
                .andExpect(content().bytes("abc".getBytes(StandardCharsets.UTF_8)))
                .andExpect(header().string("Repr-Digest", reprDigest()))
                .andExpect(response -> binaryContract(response.getResponse()));
        mvc.perform(asReader(bytes(stderr))).andExpect(status().isOk()).andExpect(content().bytes(new byte[0]))
                .andExpect(header().string("Content-Length", "0"));
        mvc.perform(asReader(bytes(stdout)).header("If-Match", "\"outdated\""))
                .andExpect(status().isPreconditionFailed());
        mvc.perform(asReader(bytes(stdout)).header("Range", "bytes=3-"))
                .andExpect(status().isRequestedRangeNotSatisfiable()).andExpect(header().string("Content-Range", "bytes */3"));
        assertThat(fixture.jdbc().queryForObject("SELECT state FROM ma_session_head", String.class))
                .isEqualTo("SEALED");
        assertThat(fixture.sessions().findEvents("tenant-1", "session-1", 0, 100)).hasSize(1);

        var fixtureJson = JSON.createObjectNode();
        fixtureJson.set("toolResult", JSON.readTree(result));
        fixtureJson.set("artifactList", JSON.readTree(list));
        fixtureJson.set("transcript", JSON.valueToTree(sessions.transcript("tenant-1", "reader", "session-1", null, 100)));
        var events = fixture.sessions().findEvents("tenant-1", "session-1", 0, 100);
        fixtureJson.set("events", JSON.valueToTree(events.stream().map(event -> new WebShellEvent(
                event.schemaVersion(), event.projectionVersion(), event.sequence(), event.eventId(),
                event.sessionId(), event.turnId(), event.itemId(), event.contentPartId(), event.type(),
                event.createdAt(), event.data(), event.terminal())).toList()));
        String output = System.getProperty("qwen.o3.fixture-output");
        if (output != null) {
            Files.writeString(Path.of(output), JSON.writerWithDefaultPrettyPrinter().writeValueAsString(fixtureJson));
        }
        JsonNode committed =
                JSON.readTree(
                        Files.readString(
                                VerificationFixtures.moduleRoot().resolve("../web-shell/client/components/managed/managed-tool-result.java-fixture.json")));
        assertThat(JSON.readTree(normalizeTimes(fixtureJson).toString()))
                .isEqualTo(JSON.readTree(normalizeTimes(committed).toString()));
    }

    @Test
    void distinguishesTrustedActorWorkspaceGrantAndOriginalContentPolicy() throws Exception {
        setup();
        mvc.perform(bytes(stdout).header(TenantContextFilter.HEADER, "tenant-1"))
                .andExpect(status().isUnauthorized()).andExpect(jsonPath("$.error.code").value("actor_required"));
        mvc.perform(asActor(bytes(stdout), "tenant-1", "no-grant"))
                .andExpect(status().isNotFound()).andExpect(header().doesNotExist("ETag"));
        mvc.perform(asActor(bytes(stdout), "other-tenant", "reader"))
                .andExpect(status().isNotFound());
        mvc.perform(asReader(get("/v1/agents/sessions/other-session/artifacts/" + stdout.path("id").asText())))
                .andExpect(status().isNotFound());
        mvc.perform(asActor(get(ROOT + "/artifacts/" + stdout.path("id").asText()), "tenant-1", "metadata-reader"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.access.can_read_content").value(false))
                .andExpect(response ->
                                contract(
                                        "getArtifact",
                                        "ArtifactResponse", response.getResponse().getContentAsString()));
        mvc.perform(asActor(bytes(stdout), "tenant-1", "metadata-reader").header("Range", "malformed"))
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.error.code").value("artifact_content_forbidden"))
                .andExpect(header().doesNotExist("Content-Range"));
        fixture.jdbc().update("DELETE FROM ma_workspace_access WHERE actor_id = ?",
                "reader".getBytes(StandardCharsets.UTF_8));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isNotFound());
    }

    @Test
    void webShellRoutesUseTheSameStoredResultsAndBoundedCursor() throws Exception {
        setup();
        mvc.perform(asReader(post("/api/agent/web-shell/v1/tool-results/get"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "itemId", itemId))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.item_id").value(itemId))
                .andExpect(response ->
                                contract(
                                        "getWebShellToolResult",
                                        "ToolResultResponse", response.getResponse().getContentAsString()));
        mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/get"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "artifactId", stdout.path("id").asText()))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.artifact.byte_length").value(3))
                .andExpect(response ->
                                contract(
                                        "getWebShellArtifact",
                                        "ArtifactResponse", response.getResponse().getContentAsString()));
        var first = mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/query"))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"sessionId\":\"session-1\",\"limit\":1}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.hasMore").value(true))
                .andExpect(response ->
                                        contract(
                                                "queryWebShellArtifacts",
                                                "WebShellArtifactPage", response.getResponse().getContentAsString())).andReturn();
        JsonNode firstPage = JSON.readTree(first.getResponse().getContentAsString());
        var second = mvc.perform(asReader(post("/api/agent/web-shell/v1/artifacts/query"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(java.util.Map.of("sessionId", "session-1", "limit", 1,
                                "cursor", firstPage.path("nextCursor").asText()))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.hasMore").value(false))
                .andExpect(response ->
                                        contract(
                                                "queryWebShellArtifacts",
                                                "WebShellArtifactPage", response.getResponse().getContentAsString())).andReturn();
        assertThat(JSON.readTree(second.getResponse().getContentAsString()).path("data").get(0).path("artifact").path("id"))
                .isNotEqualTo(firstPage.path("data").get(0).path("artifact").path("id"));
    }

    @Test
    void quarantineBeforeFirstProjectionPreservesExecutionFactsWithoutContent() throws Exception {
        var source = dataSource();
        setupApi(ToolPublicationStoreTest.apiFixture(source, true));
        assertThat(fixture.jdbc().getDataSource()).isSameAs(source);
        mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.result.execution_status").value("success"))
                .andExpect(jsonPath("$.result.capture_status").value("complete"))
                .andExpect(jsonPath("$.result.delivery_status").value("committed"))
                .andExpect(jsonPath("$.result.artifacts").isEmpty())
                .andExpect(jsonPath("$.result.preview").doesNotExist())
                .andExpect(jsonPath("$.access.can_read_content").value(false));
        mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.data").isEmpty());
        assertThat(fixture.jdbc().queryForObject("SELECT is_quarantined FROM ma_output_capture", Boolean.class))
                .isTrue();
    }

    @Test
    void deletionAndQuarantineHideContentWithoutChangingExecutionFacts() throws Exception {
        setup();
        fixture.jdbc().update("UPDATE ma_output_capture SET is_quarantined = TRUE WHERE publication_id = 'pub-1'");
        mvc.perform(asReader(get(ROOT + "/artifacts/" + stdout.path("id").asText())))
                .andExpect(status().isOk()).andExpect(jsonPath("$.artifact.availability").value("unavailable"))
                .andExpect(jsonPath("$.access.can_read_content").value(false));
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isServiceUnavailable());
        mvc.perform(asReader(get(ROOT + "/items/" + itemId + "/tool-result")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.execution_status").value("success"));
        fixture.jdbc().update("UPDATE ma_session SET status = 'DELETING' WHERE session_id = 'session-1'");
        mvc.perform(asReader(get(ROOT + "/artifacts"))).andExpect(status().isNotFound());
        mvc.perform(asReader(bytes(stdout))).andExpect(status().isNotFound());
    }

    @Test
    void rejectsInvalidCursorLimitsAndRangesWithStableCodes() throws Exception {
        setup();
        for (String limit : new String[] {"0", "101"}) {
            mvc.perform(asReader(get(ROOT + "/artifacts").param("limit", limit)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_limit"));
        }
        for (String cursor :
                new String[] {
                    "invalid",
                    Base64.getUrlEncoder()
                            .withoutPadding()
                            .encodeToString(
                                    JSON.createObjectNode()
                                            .put("v", 1)
                                            .put("tenant", "other-tenant")
                                            .put("session", "session-1")
                                            .put("watermark", 1)
                                            .put("before", 1)
                                            .put("id", stdout.path("id").asText())
                                            .toString()
                                            .getBytes(StandardCharsets.UTF_8))
                }) {
            mvc.perform(asReader(get(ROOT + "/artifacts").param("cursor", cursor)))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_cursor"));
        }
        for (String[] range :
                new String[][] {{"bad", "invalid_range"}, {"bytes=0-1,2-2", "unsupported_range"}}) {
            mvc.perform(asReader(bytes(stdout)).header("Range", range[0]))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value(range[1]));
        }
        mvc.perform(asReader(get(ROOT + "/artifacts/" + stdout.path("id").asText() + "/content")))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("revision_required"));
    }

    @Test
    void ifRangeUsesTheWholeRepresentationWhenItsValidatorDoesNotMatch() throws Exception {
        setup();
        mvc.perform(
                        asReader(bytes(stdout))
                                .header("Range", "bytes=1-2")
                                .header("If-Range", "\"" + stdout.path("sha256").asText() + "\""))
                .andExpect(status().isPartialContent())
                .andExpect(content().bytes(new byte[] {'b', 'c'}));
        mvc.perform(
                        asReader(bytes(stdout))
                                .header("Range", "bytes=1-2")
                                .header("If-Range", "\"old\""))
                .andExpect(status().isOk())
                .andExpect(content().bytes("abc".getBytes(StandardCharsets.UTF_8)))
                .andExpect(header().doesNotExist("Content-Range"));
    }

    @Test
    void hidesMetadataFromActorsWithoutGrantsAndAllWebBodyRoutesFromForeignTenants()
            throws Exception {
        setup();
        for (String path :
                new String[] {
                    ROOT + "/items/" + itemId + "/tool-result",
                    ROOT + "/artifacts",
                    ROOT + "/artifacts/" + stdout.path("id").asText()
                }) {
            mvc.perform(asActor(get(path), "tenant-1", "no-grant"))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("session_not_found"));
        }
        for (String route : new String[] {"tool-results/get", "artifacts/get", "artifacts/query"}) {
            var body = JSON.createObjectNode().put("sessionId", "session-1");
            if (route.equals("tool-results/get")) {
                body.put("itemId", itemId);
            }
            if (route.equals("artifacts/get")) {
                body.put("artifactId", stdout.path("id").asText());
            }
            mvc.perform(
                            asActor(
                                            post("/api/agent/web-shell/v1/" + route),
                                            "other-tenant",
                                            "reader")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(body.toString()))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("session_not_found"));
        }
    }

    @Test
    void contractRejectsUnknownCaptureScopesAndReasons() throws Exception {
        setup();
        var result = fixture.results().findResult("tenant-1", "session-1", itemId).orElseThrow();
        var contract = OpenApiContract.load();
        for (String field : new String[] {"capture_scope", "reason_code"}) {
            var changed = result.deepCopy();
            ((com.fasterxml.jackson.databind.node.ObjectNode) changed).put(field, "unknown");
            assertThat(contract.validate("/components/schemas/PublicToolResult", changed)).isNotEmpty();
        }
    }

    @Test
    void deletionDuringLeaseAdmissionPreservesPublicNotFound() {
        setup();
        var reader = org.mockito.Mockito.spy(fixture.reader());
        org.mockito.Mockito.doAnswer(call -> {
            fixture.jdbc().update("UPDATE ma_session SET status = 'DELETED' WHERE session_id = 'session-1'");
            throw new com.alibaba.qwen.code.managedagent.exception.ManagedAgentException(409,
                    "tool_output_session_retired", "Retired during lease admission");
        }).when(reader).lease(org.mockito.ArgumentMatchers.any());
        var service = new ManagedArtifactService(sessions, fixture.results(), reader, fixture.policy(), fixture.properties(),
                new JdbcManagedWorkspaceRegistry(fixture.jdbc()));
        assertThatThrownBy(() -> service.content(new com.alibaba.qwen.code.managedagent.model.TenantContext("tenant-1", "reader"),
                "session-1", stdout.path("id").asText(), stdout.path("revision").asText(), null, null, null,
                new org.springframework.mock.web.MockHttpServletResponse()))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(org.springframework.http.HttpStatus.NOT_FOUND.value()));
    }

    private static MockHttpServletRequestBuilder bytes(JsonNode artifact) {
        return get(ROOT + "/artifacts/" + artifact.path("id").asText() + "/content")
                .param("revision", artifact.path("revision").asText());
    }

    private static void contract(String operationId, String component, String json)
            throws Exception {
        var contract = OpenApiContract.load();
        String response = contract.responsePointer(contract.operation(operationId), 200);
        String schema = response + "/content/application~1json/schema";
        assertThat(contract.node(schema).path("$ref").asText())
                .isEqualTo("#/components/schemas/" + component);
        assertThat(contract.validate(schema, JSON.readTree(json))).isEmpty();
    }

    private static void binaryContract(
            org.springframework.mock.web.MockHttpServletResponse response) {
        var contract = OpenApiContract.load();
        String pointer =
                contract.responsePointer(
                        contract.operation("getArtifactContent"), response.getStatus());
        assertThat(
                        contract.node(pointer + "/content/application~1octet-stream/schema/format")
                                .asText())
                .isEqualTo("binary");
        for (String name :
                Set.of(
                        "ETag",
                        "Repr-Digest",
                        "Content-Length",
                        "Content-Disposition",
                        "Accept-Ranges",
                        "Cache-Control")) {
            assertThat(contract.node(pointer + "/headers/" + name).isMissingNode())
                    .as(name)
                    .isFalse();
            assertThat(response.getHeader(name)).as(name).isNotBlank();
        }
        assertThat(contract.node(pointer + "/headers/Content-Range").isMissingNode())
                .isEqualTo(response.getStatus() == 200);
        if (response.getStatus() == 206) {
            assertThat(response.getHeader("Content-Range")).isNotBlank();
            assertThat(response.getHeader("Connection")).isNull();
        } else {
            assertThat(response.getHeader("Content-Range")).isNull();
            assertThat(response.getHeader("Connection")).isEqualTo("close");
        }
    }

    private static String reprDigest() throws Exception {
        return "sha-256=:"
                + Base64.getEncoder()
                        .encodeToString(
                                MessageDigest.getInstance("SHA-256")
                                        .digest("abc".getBytes(StandardCharsets.UTF_8)))
                + ":";
    }

    private static JsonNode normalizeTimes(JsonNode value) {
        JsonNode copy = value.deepCopy();
        if (copy.isObject()) {
            for (var field : copy.properties()) {
                if (Set.of("created_at", "createdAt", "updatedAt").contains(field.getKey())) {
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy).put(field.getKey(), 0);
                } else if ("eventId".equals(field.getKey())) {
                    assertThat(field.getValue().asText()).matches("evt_[0-9a-f]{32}");
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy)
                            .put(field.getKey(), "evt_fixture");
                } else {
                    ((com.fasterxml.jackson.databind.node.ObjectNode) copy)
                            .set(field.getKey(), normalizeTimes(field.getValue()));
                }
            }
        } else if (copy.isArray()) {
            for (int index = 0; index < copy.size(); index++) {
                ((com.fasterxml.jackson.databind.node.ArrayNode) copy)
                        .set(index, normalizeTimes(copy.get(index)));
            }
        }
        return copy;
    }

    private static MockHttpServletRequestBuilder asReader(MockHttpServletRequestBuilder request) {
        return asActor(request, "tenant-1", "reader");
    }

    private static MockHttpServletRequestBuilder asActor(MockHttpServletRequestBuilder request, String tenant, String actor) {
        return request.header(TenantContextFilter.HEADER, tenant).principal(new AuthenticatedTenantActor() {
            public String getName() { return actor; }
            public String tenantId() { return tenant; }
            public String actorId() { return actor; }
        });
    }
}
