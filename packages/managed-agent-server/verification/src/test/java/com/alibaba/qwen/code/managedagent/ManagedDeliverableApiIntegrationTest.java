package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.ManagedDeliverableController;
import com.alibaba.qwen.code.managedagent.api.ManagedDeliverableSessionController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.artifact.ManagedDeliverableService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedDeliverableStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.UpsertCommand;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedDeliverableApiIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant-1";
    private static final String WORKSPACE = "workspace-1";
    private static final String SESSION = "11111111-1111-4111-a111-111111111111";
    private static final String OPERATOR = "operator";
    private static final String READER = "reader";
    private static final String STRANGER = "stranger";
    private static final String WRITER_ID = "writer-1";
    private static final String BINDING_KEY = "0123456789abcdef0123456789abcdef";

    JdbcTemplate jdbc;
    TransactionTemplate txTemplate;
    JdbcManagedSessionStore internalSessions;
    JdbcManagedDeliverableStore deliverableStore;
    ManagedDeliverableService service;
    MockMvc mvc;
    InMemoryPathObjectStore objectStore;
    List<EventRecord> publishedEvents;
    String writerToken;
    long writerGeneration;
    AtomicLong clockMillis;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:deliverables-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        source.setUser("sa");
        source.setPassword("");
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        var txManager = new DataSourceTransactionManager(source);
        txTemplate = new TransactionTemplate(txManager);
        clockMillis = new AtomicLong(1_700_000_000_000L);
        Clock clock = new Clock() {
            @Override
            public ZoneOffset getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(clockMillis.getAndAdd(100));
            }
        };

        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBindingKey(BINDING_KEY);
        properties.getDeliverables().setMaxContentBytes(256L * 1024);

        publishedEvents = new CopyOnWriteArrayList<>();
        CommittedEventPublisher publisher = publishedEvents::addAll;
        var workspaces = new JdbcManagedWorkspaceRegistry(jdbc);
        var agentStore = new ManagedAgentStore(jdbc, JSON, clock, publisher,
                workspaces, properties, new SdkHarnessRules());
        var sessions = new ManagedAgentService(agentStore, new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class),
                workspaces, new SdkHarnessRules());
        var credentials = new WriterCredentialPolicy(properties);
        internalSessions = new JdbcManagedSessionStore(jdbc,
                new JdbcManagedExtensionRecordStore(jdbc), null,
                new SdkHarnessRules(), null, null, null, null, null,
                credentials, properties);
        deliverableStore = new JdbcManagedDeliverableStore(jdbc, txManager,
                agentStore, internalSessions, JSON, clock);
        objectStore = new InMemoryPathObjectStore();
        service = new ManagedDeliverableService(sessions, workspaces,
                deliverableStore, internalSessions, objectStore, properties,
                JSON);

        mvc = MockMvcBuilders.standaloneSetup(
                        new ManagedDeliverableController(service),
                        new ManagedDeliverableSessionController(service))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(JSON))
                .addFilters(new RequestIdFilter(), new TenantContextFilter(JSON))
                .build();

        seedWorkspaceAndSession(credentials, internalSessions);
    }

    private void seedWorkspaceAndSession(WriterCredentialPolicy credentials,
            JdbcManagedSessionStore internalSessions) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage-1', 'Test', 'cfg', 'pol', 'ACTIVE')",
                TENANT, WORKSPACE);
        insertAccess(OPERATOR, "OPERATOR");
        insertAccess(READER, "READER");
        String creatorKey = new WorkspaceActor(TENANT, OPERATOR).getActorId();
        String descriptorRef = "sha256:" + DigestUtils.sha256Hex(
                ("cfg\u0000pol").getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id,"
                        + " status, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id,"
                        + " cwd_relative, context_config_ref, context_revision,"
                        + " workspace_config_ref, workspace_policy_ref,"
                        + " creator_actor_key, owner_actor_key, owner_only,"
                        + " session_kind) VALUES (?, ?, 'qwen-code', 'ACTIVE',"
                        + " 1, 1, ?, 1, 'storage-1', '.', ?, 1, 'cfg', 'pol',"
                        + " ?, ?, 0, 'PUBLIC')",
                TENANT, SESSION, WORKSPACE, descriptorRef, creatorKey, creatorKey);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id,"
                        + " stream_kind, stream_id, last_sequence,"
                        + " replay_floor_sequence, covered_sequence,"
                        + " projection_version, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1, 1)",
                TENANT, SESSION);
        seedTurn("turn-1", "prompt-1");
        seedTurn("turn-2", "prompt-2");
        seedTurn("turn-3", "prompt-3");

        writerToken = credentials.issue(TENANT, WORKSPACE, SESSION);
        var grant = internalSessions.acquireWriter(TENANT, SESSION, writerToken,
                new AcquireWriterRequest(WORKSPACE, WRITER_ID, 60_000L));
        writerGeneration = grant.writerGeneration();
    }

    private void insertAccess(String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id,"
                        + " actor_id, role) VALUES (?, ?, ?, ?)",
                TENANT, WORKSPACE, actor.getBytes(StandardCharsets.UTF_8), role);
    }

    private void seedTurn(String turnId, String promptId) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id,"
                        + " prompt_id, input_json, payload_digest, status,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, 'COMPLETED', 1, 1)",
                TENANT, SESSION, turnId, promptId, "sha256:" + "a".repeat(64));
    }

    @Test
    void lifecycleCrossTurnAttributionFilteringAndEvents() throws Exception {
        // Turn 1: create workspace deliverable
        JsonNode created = readJson(mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Sales Report",
                                  "workspace_path": "reports/sales.csv",
                                  "mime_type": "text/csv",
                                  "size_bytes": 120,
                                  "turn_id": "turn-1",
                                  "metadata": {"rows": 10, "published": false}
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.object").value("agent.deliverable"))
                .andExpect(jsonPath("$.storage").value("workspace"))
                .andExpect(jsonPath("$.kind").value("file"))
                .andExpect(jsonPath("$.status").value("available"))
                .andExpect(jsonPath("$.content_status").value("none"))
                .andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.turn_id").value("turn-1"))
                .andExpect(jsonPath("$.turn_attributions[0].turn_id").value("turn-1"))
                .andExpect(jsonPath("$.turn_attributions[0].action").value("created"))
                .andReturn());
        String id = created.path("id").asText();

        // Turn 1 refine: preserves 'created' action on turn-1, bumps revision to 2
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Sales Report v1",
                                  "workspace_path": "reports/sales.csv",
                                  "turn_id": "turn-1"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(2))
                .andExpect(jsonPath("$.turn_attributions.length()").value(1))
                .andExpect(jsonPath("$.turn_attributions[0].action").value("created"))
                .andExpect(jsonPath("$.turn_attributions[0].revision").value(2));

        // Turn 2 edit: appends 'updated' for turn-2, preserves turn-1 'created'
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Sales Report v2",
                                  "workspace_path": "reports/sales.csv",
                                  "turn_id": "turn-2"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(3))
                .andExpect(jsonPath("$.turn_id").value("turn-2"))
                .andExpect(jsonPath("$.turn_attributions.length()").value(2))
                .andExpect(jsonPath("$.turn_attributions[0].turn_id").value("turn-1"))
                .andExpect(jsonPath("$.turn_attributions[0].action").value("created"))
                .andExpect(jsonPath("$.turn_attributions[1].turn_id").value("turn-2"))
                .andExpect(jsonPath("$.turn_attributions[1].action").value("updated"));

        // Turn 3 unchanged reference: records 'referenced' WITHOUT bumping revision
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Sales Report v2",
                                  "workspace_path": "reports/sales.csv",
                                  "turn_id": "turn-3"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(3))
                .andExpect(jsonPath("$.turn_id").value("turn-3"))
                .andExpect(jsonPath("$.turn_attributions.length()").value(3))
                .andExpect(jsonPath("$.turn_attributions[2].turn_id").value("turn-3"))
                .andExpect(jsonPath("$.turn_attributions[2].action").value("referenced"));

        int eventsBeforeReplay = publishedEvents.size();
        // Same-turn identical replay: idempotent no-op, emits NO event
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Sales Report v2",
                                  "workspace_path": "reports/sales.csv",
                                  "turn_id": "turn-3"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(3));
        assertThat(publishedEvents).hasSize(eventsBeforeReplay);

        // Additional storage kinds: external_url, published, managed
        mvc.perform(authed(
                        post("/api/agent/web-shell/v1/deliverables/create"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "sessionId": "%s",
                                  "title": "Pull Request",
                                  "storage": "external_url",
                                  "url": "https://github.com/QwenLM/qwen-code/pull/19872",
                                  "turnId": "turn-2"
                                }
                                """.formatted(SESSION)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.storage").value("external_url"))
                .andExpect(jsonPath("$.kind").value("link"));

        mvc.perform(authed(
                        post("/api/agent/web-shell/v1/deliverables/create"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "sessionId": "%s",
                                  "title": "Published Dashboard",
                                  "storage": "published",
                                  "kind": "html",
                                  "url": "https://artifacts.example.com/view/123",
                                  "turnId": "turn-3"
                                }
                                """.formatted(SESSION)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.storage").value("published"));

        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "Managed Entity",
                                  "storage": "managed",
                                  "managed_id": "entity-42",
                                  "turn_id": "turn-1"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.storage").value("managed"));

        // Per-turn query: turn-1 matches sales.csv (via earlier attribution!) and entity-42
        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION
                                + "/deliverables?turn_id=turn-1"),
                        READER))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.object").value("list"))
                .andExpect(jsonPath("$.data.length()").value(2));

        // Batch turnIds query via WebShell BFF with pagination
        JsonNode firstPage = readJson(mvc.perform(authed(
                        post("/api/agent/web-shell/v1/deliverables/query"),
                        READER)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "sessionId": "%s",
                                  "turnIds": ["turn-2", "turn-3"],
                                  "limit": 2
                                }
                                """.formatted(SESSION)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.hasMore").value(true))
                .andReturn());
        String cursor = firstPage.path("nextCursor").asText();

        mvc.perform(authed(
                        post("/api/agent/web-shell/v1/deliverables/query"),
                        READER)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "sessionId": "%s",
                                  "turnIds": ["turn-2", "turn-3"],
                                  "cursor": "%s",
                                  "limit": 2
                                }
                                """.formatted(SESSION, cursor)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.hasMore").value(false));

        // Filter-bound cursor rejected on mismatched filter
        mvc.perform(authed(
                        post("/api/agent/web-shell/v1/deliverables/query"),
                        READER)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "sessionId": "%s",
                                  "turnId": "turn-1",
                                  "cursor": "%s"
                                }
                                """.formatted(SESSION, cursor)))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_cursor"));

        // Delete with turn attribution emits artifact.removed and hides from default list
        mvc.perform(authed(
                        delete("/v1/agents/sessions/" + SESSION
                                + "/deliverables/" + id + "?turn_id=turn-3"),
                        OPERATOR))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("removed"))
                .andExpect(jsonPath("$.revision").value(4));

        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION
                                + "/deliverables?turn_id=turn-1"),
                        READER))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1));

        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION
                                + "/deliverables?turn_id=turn-1&include_removed=true"),
                        READER))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2));

        // Verify transactional public events & zero pollution of ma_artifact/ma_output_capture
        List<String> eventTypes = publishedEvents.stream()
                .map(EventRecord::type).toList();
        assertThat(eventTypes).contains("artifact.created", "artifact.updated",
                "artifact.removed");
        Integer legacyArtifacts = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_artifact", Integer.class);
        Integer legacyCaptures = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_output_capture", Integer.class);
        assertThat(legacyArtifacts).isZero();
        assertThat(legacyCaptures).isZero();
    }

    @Test
    void internalRecordStreamingUploadUniqueKeysAndSafeContentDownload()
            throws Exception {
        // Internal record resolves prompt-1 -> turn-1 and keeps oversized metadata row
        JsonNode recorded = readJson(mvc.perform(
                        post("/internal/managed-session-store/v1/sessions/"
                                + SESSION + "/deliverables:record")
                                .header(TenantContextFilter.HEADER, TENANT)
                                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                        writerToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {
                                          "workspaceId": "%s",
                                          "writerId": "%s",
                                          "writerGeneration": %d,
                                          "promptId": "prompt-1",
                                          "deliverables": [
                                            {
                                              "title": "Interactive Report",
                                              "kind": "html",
                                              "storage": "workspace",
                                              "source": "hook",
                                              "workspacePath": "out/report.html",
                                              "mimeType": "text/html",
                                              "toolName": "run_shell_command",
                                              "toolCallId": "call-1",
                                              "hookEventName": "PostToolUse"
                                            },
                                            {
                                              "title": "Huge Dump",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "contentStatus": "oversized",
                                              "workspacePath": "out/huge.bin",
                                              "sizeBytes": 100000000
                                            }
                                          ]
                                        }
                                        """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.turnId").value("turn-1"))
                .andExpect(jsonPath("$.deliverables.length()").value(2))
                .andReturn());

        String htmlId = null;
        String oversizedId = null;
        for (JsonNode item : recorded.path("deliverables")) {
            if ("out/report.html".equals(item.path("workspace_path").asText())) {
                htmlId = item.path("id").asText();
            } else if ("out/huge.bin".equals(item.path("workspace_path").asText())) {
                oversizedId = item.path("id").asText();
                assertThat(item.path("content_status").asText())
                        .isEqualTo("oversized");
                assertThat(item.path("can_read_content").asBoolean()).isFalse();
            }
        }
        assertThat(htmlId).isNotBlank();
        assertThat(oversizedId).isNotBlank();

        // Subsequent plain metadata re-record (default contentStatus=none) must preserve oversized status
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-1",
                                  "deliverables": [
                                    {
                                      "title": "Huge Dump",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/huge.bin",
                                      "sizeBytes": 100000000
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].id").value(oversizedId))
                .andExpect(jsonPath("$.deliverables[0].content_status")
                        .value("oversized"))
                .andExpect(jsonPath("$.deliverables[0].revision").value(1));

        // Explicit upload exceeding 256 KiB cap returns 413 and writes nothing to object store
        byte[] tooLarge = new byte[256 * 1024 + 1];
        Arrays.fill(tooLarge, (byte) 'x');
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables/" + htmlId
                        + "/content:upload?workspaceId=" + WORKSPACE
                        + "&writerId=" + WRITER_ID
                        + "&writerGeneration=" + writerGeneration
                        + "&expectedRevision=1")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(tooLarge))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code")
                        .value("deliverable_content_too_large"));
        assertThat(objectStore.storedKeys()).isEmpty();

        // Streaming upload uses putIfAbsent(key, Path) under managed-deliverables/
        byte[] htmlBytes = "<html><script>alert(1)</script></html>"
                .getBytes(StandardCharsets.UTF_8);
        String sha256 = DigestUtils.sha256Hex(htmlBytes);
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables/" + htmlId
                        + "/content:upload?workspaceId=" + WORKSPACE
                        + "&writerId=" + WRITER_ID
                        + "&writerGeneration=" + writerGeneration
                        + "&expectedRevision=1&sha256=" + sha256)
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(htmlBytes))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverable.content_status")
                        .value("available"))
                .andExpect(jsonPath("$.deliverable.sha256").value(sha256))
                .andExpect(jsonPath("$.deliverable.can_read_content")
                        .value(true));
        assertThat(objectStore.byteArrayPutCount).isEqualTo(1);
        assertThat(objectStore.pathPutCount).isZero();
        final String uploadedHtmlId = htmlId;
        assertThat(objectStore.storedKeys()).singleElement()
                .satisfies(key -> assertThat(key)
                        .startsWith("managed-deliverables/")
                        .contains("/" + uploadedHtmlId + "/1/"));
        String v1ObjectKey = objectStore.storedKeys().getFirst();

        // An updateOnly probe omitting contentStatus and carrying a generic filename title
        // must preserve the existing title, revision, content_status='available', object_key,
        // and sha256 without clearing readable bytes before a follow-up upload.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-1",
                                  "deliverables": [
                                    {
                                      "title": "report.html",
                                      "kind": "file",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/report.html",
                                      "toolName": "edit",
                                      "toolCallId": "call-probe",
                                      "updateOnly": true
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].id").value(htmlId))
                .andExpect(jsonPath("$.deliverables[0].title").value("Interactive Report"))
                .andExpect(jsonPath("$.deliverables[0].kind").value("html"))
                .andExpect(jsonPath("$.deliverables[0].revision").value(1))
                .andExpect(jsonPath("$.deliverables[0].content_status").value("available"))
                .andExpect(jsonPath("$.deliverables[0].sha256").value(sha256))
                .andExpect(jsonPath("$.deliverables[0].can_read_content").value(true));
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, htmlId)
                .orElseThrow().objectKey()).isEqualTo(v1ObjectKey);
        assertThat(objectStore.storedKeys()).containsExactly(v1ObjectKey);
        assertThat(objectStore.deletedKeys).isEmpty();

        // Retry with mismatched revision fails cleanly AND uses a distinct immutable key
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables/" + htmlId
                        + "/content:upload?workspaceId=" + WORKSPACE
                        + "&writerId=" + WRITER_ID
                        + "&writerGeneration=" + writerGeneration
                        + "&expectedRevision=99")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(htmlBytes))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("deliverable_revision_conflict"));

        // Turn 2 probes the existing deliverable without material change -> 'referenced' rev 1.
        // Then Turn 2 uploads different bytes of the same length -> bumps rev 2, upgrades turn-2 attribution
        // to 'updated' at rev 2, writes a brand-new immutable key, and quietly deletes the superseded v1 key
        byte[] htmlBytesV2 = "<html><body>updated-v2-same-length!!</body></html>"
                .substring(0, htmlBytes.length)
                .getBytes(StandardCharsets.UTF_8);
        assertThat(htmlBytesV2).hasSize(htmlBytes.length);
        assertThat(htmlBytesV2).isNotEqualTo(htmlBytes);
        String sha256V2 = DigestUtils.sha256Hex(htmlBytesV2);
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "report.html",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/report.html",
                                      "toolName": "edit",
                                      "toolCallId": "call-2",
                                      "updateOnly": true
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(1))
                .andExpect(jsonPath("$.deliverables[0].turn_id").value("turn-2"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].turn_id").value("turn-2"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].action").value("referenced"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].revision").value(1));

        String uploadUrl = "/internal/managed-session-store/v1/sessions/" + SESSION
                + "/deliverables/" + htmlId + "/content:upload?workspaceId=" + WORKSPACE
                + "&writerId=" + WRITER_ID + "&writerGeneration=" + writerGeneration
                + "&expectedRevision=1&sha256=" + sha256V2;
        var beforeUnattributedUpload = deliverableStore.findDeliverable(TENANT, SESSION, htmlId).orElseThrow();
        int eventsBeforeUnattributedUpload = publishedEvents.size();
        mvc.perform(post(uploadUrl)
                        .param("turnId", "turn-3")
                        .param("source", "tool")
                        .param("toolName", "edit")
                        .param("toolCallId", "call-unattributed")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(htmlBytesV2))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("deliverable_not_found"));
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, htmlId))
                .contains(beforeUnattributedUpload);
        assertThat(publishedEvents).hasSize(eventsBeforeUnattributedUpload);
        assertThat(objectStore.storedKeys()).containsExactly(v1ObjectKey);

        // Another reference can move latest_turn_id without invalidating the upload's revision.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-3",
                                  "deliverables": [{
                                    "title": "Interactive Report",
                                    "workspacePath": "out/report.html",
                                    "toolName": "record_artifact",
                                    "toolCallId": "call-ref"
                                  }]
                                }
                                """.formatted(WORKSPACE, WRITER_ID, writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(1))
                .andExpect(jsonPath("$.deliverables[0].turn_id").value("turn-3"))
                .andExpect(jsonPath("$.deliverables[0].tool_call_id").value("call-1"));

        JsonNode updated = readJson(mvc.perform(post(uploadUrl)
                        .param("turnId", "turn-2")
                        .param("source", "tool")
                        .param("toolName", "edit")
                        .param("toolCallId", "call-2")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(htmlBytesV2))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverable.revision").value(2))
                .andExpect(jsonPath("$.deliverable.sha256").value(sha256V2))
                .andExpect(jsonPath("$.deliverable.turn_id").value("turn-2"))
                .andExpect(jsonPath("$.deliverable.source").value("tool"))
                .andExpect(jsonPath("$.deliverable.tool_name").value("edit"))
                .andExpect(jsonPath("$.deliverable.tool_call_id").value("call-2"))
                .andExpect(jsonPath("$.deliverable.hook_event_name").doesNotExist())
                .andExpect(jsonPath("$.deliverable.turn_attributions.length()").value(3))
                .andExpect(jsonPath("$.deliverable.turn_attributions[0].turn_id").value("turn-1"))
                .andExpect(jsonPath("$.deliverable.turn_attributions[0].action").value("created"))
                .andExpect(jsonPath("$.deliverable.turn_attributions[0].revision").value(1))
                .andExpect(jsonPath("$.deliverable.turn_attributions[0].tool_name").value("run_shell_command"))
                .andExpect(jsonPath("$.deliverable.turn_attributions[0].tool_call_id").value("call-1"))
                .andReturn());
        JsonNode attributions = updated.required("deliverable").required("turn_attributions");
        assertThat(attributions).filteredOn(row -> "turn-2".equals(row.path("turn_id").asText()))
                .singleElement().satisfies(row -> {
                    assertThat(row.path("action").asText()).isEqualTo("updated");
                    assertThat(row.path("revision").asInt()).isEqualTo(2);
                    assertThat(row.path("tool_name").asText()).isEqualTo("edit");
                    assertThat(row.path("tool_call_id").asText()).isEqualTo("call-2");
                });
        assertThat(attributions).filteredOn(row -> "turn-3".equals(row.path("turn_id").asText()))
                .singleElement().satisfies(row -> {
                    assertThat(row.path("action").asText()).isEqualTo("referenced");
                    assertThat(row.path("tool_call_id").asText()).isEqualTo("call-ref");
                });
        assertThat(publishedEvents).filteredOn(event -> event.sourceKey().endsWith(":content:" + sha256V2))
                .singleElement().satisfies(event -> {
                    assertThat(event.turnId()).isEqualTo("turn-2");
                    assertThat(event.type()).isEqualTo("artifact.updated");
                    JsonNode payload = JSON.valueToTree(event.data().get("deliverable"));
                    assertThat(payload.path("tool_name").asText()).isEqualTo("edit");
                    assertThat(payload.path("tool_call_id").asText()).isEqualTo("call-2");
                });
        assertThat(objectStore.byteArrayPutCount).isEqualTo(3);
        assertThat(objectStore.pathPutCount).isZero();
        assertThat(objectStore.storedKeys()).singleElement()
                .satisfies(key -> assertThat(key)
                        .startsWith("managed-deliverables/")
                        .isNotEqualTo(v1ObjectKey));
        assertThat(objectStore.deletedKeys).contains(v1ObjectKey);

        var beforeReplay = deliverableStore.findDeliverable(TENANT, SESSION, htmlId).orElseThrow();
        int eventsBeforeReplay = publishedEvents.size();
        mvc.perform(post(uploadUrl.replace("expectedRevision=1", "expectedRevision=2"))
                        .param("turnId", "turn-3")
                        .param("source", "tool")
                        .param("toolName", "edit")
                        .param("toolCallId", "call-replay")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(htmlBytesV2))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverable.tool_call_id").value("call-2"));
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, htmlId)).contains(beforeReplay);
        assertThat(publishedEvents).hasSize(eventsBeforeReplay);

        // Safe content download enforces octet-stream, nosniff, no-store/no-transform, attachment
        MvcResult fullDownload = mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + htmlId + "/content?revision=2"),
                        READER))
                .andExpect(status().isOk())
                .andExpect(header().string("Content-Type",
                        "application/octet-stream"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Cache-Control",
                        "private, no-store, no-transform"))
                .andExpect(header().string("Content-Disposition",
                        "attachment; filename=\"report.html\""))
                .andExpect(header().string("ETag", "\"" + sha256V2 + "\""))
                .andReturn();
        assertThat(fullDownload.getResponse().getContentAsByteArray())
                .isEqualTo(htmlBytesV2);

        // Non-positive revision rejected with 400
        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + htmlId + "/content?revision=0"),
                        READER))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_revision"));

        // Partial Range download + If-Match mismatch
        MvcResult partial = mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + htmlId + "/content")
                                .header("Range", "bytes=0-5"),
                        READER))
                .andExpect(status().isPartialContent())
                .andExpect(header().string("Content-Range",
                        "bytes 0-5/" + htmlBytesV2.length))
                .andReturn();
        assertThat(partial.getResponse().getContentAsString())
                .isEqualTo("<html>");

        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + htmlId + "/content")
                                .header("If-Match", "\"deadbeef\""),
                        READER))
                .andExpect(status().isPreconditionFailed());

        // Transitioning an available deliverable to unavailable clears stale digest/content access
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "Interactive Report",
                                      "kind": "html",
                                      "storage": "workspace",
                                      "source": "hook",
                                      "contentStatus": "unavailable",
                                      "workspacePath": "out/report.html"
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].content_status")
                        .value("unavailable"))
                .andExpect(jsonPath("$.deliverables[0].sha256").doesNotExist())
                .andExpect(jsonPath("$.deliverables[0].can_read_content")
                        .value(false));

        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + htmlId + "/content"),
                        READER))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("deliverable_content_not_found"));

        // Multi-chunk (> 64 KiB) Range download streams cleanly in 64 KiB chunks
        JsonNode largeRecorded = readJson(mvc.perform(
                        post("/internal/managed-session-store/v1/sessions/"
                                + SESSION + "/deliverables:record")
                                .header(TenantContextFilter.HEADER, TENANT)
                                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                        writerToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {
                                          "workspaceId": "%s",
                                          "writerId": "%s",
                                          "writerGeneration": %d,
                                          "promptId": "prompt-3",
                                          "deliverables": [
                                            {
                                              "title": "Large Binary",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/large.bin"
                                            }
                                          ]
                                        }
                                        """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andReturn());
        String largeId = largeRecorded.path("deliverables").get(0).path("id").asText();
        byte[] largeBytes = new byte[128 * 1024];
        for (int index = 0; index < largeBytes.length; index++) {
            largeBytes[index] = (byte) (index % 251);
        }
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables/" + largeId
                        + "/content:upload?workspaceId=" + WORKSPACE
                        + "&writerId=" + WRITER_ID
                        + "&writerGeneration=" + writerGeneration
                        + "&expectedRevision=1")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(largeBytes))
                .andExpect(status().isOk());

        int rangeStart = 1024;
        int rangeLength = 96 * 1024;
        int rangeEnd = rangeStart + rangeLength - 1;
        MvcResult streamedRange = mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                + largeId + "/content")
                                .header("Range", "bytes=" + rangeStart + "-" + rangeEnd),
                        READER))
                .andExpect(status().isPartialContent())
                .andExpect(header().string("Content-Range",
                        "bytes " + rangeStart + "-" + rangeEnd + "/" + largeBytes.length))
                .andExpect(header().string("Content-Length", String.valueOf(rangeLength)))
                .andExpect(header().string("Connection", "close"))
                .andReturn();
        assertThat(streamedRange.getResponse().getContentAsByteArray())
                .isEqualTo(Arrays.copyOfRange(largeBytes, rangeStart, rangeEnd + 1));

        // Truncated small Range stream fails closed with 503 before headers commit
        objectStore.truncateRangeBy = 2;
        try {
            mvc.perform(authed(
                            get("/v1/agents/sessions/" + SESSION + "/deliverables/"
                                    + largeId + "/content")
                                    .header("Range", "bytes=0-15"),
                            READER))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code")
                            .value("deliverable_content_unavailable"));
        } finally {
            objectStore.truncateRangeBy = 0;
        }
    }

    @Test
    void enforcesUrlWorkspaceMetadataValidationAndAuthorization()
            throws Exception {
        for (String badUrl : List.of(
                "javascript:alert(1)",
                "data:text/html,<h1>x</h1>",
                "file:///etc/passwd",
                "ftp://example.com/file",
                "https://user:pass@example.com/secret",
                "https://example.com/bad\\nline")) {
            mvc.perform(authed(
                            post("/v1/agents/sessions/" + SESSION
                                    + "/deliverables"),
                            OPERATOR)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"title\":\"bad\",\"url\":\"" + badUrl + "\"}"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code")
                            .value("invalid_deliverable_url"));
        }

        for (String badPath : List.of("../secret.txt", "/etc/passwd", "a//b.txt")) {
            mvc.perform(authed(
                            post("/v1/agents/sessions/" + SESSION
                                    + "/deliverables"),
                            OPERATOR)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"title\":\"bad\",\"workspace_path\":\""
                                    + badPath + "\"}"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code")
                            .value("invalid_workspace_path"));
        }

        // Reject forbidden metadata keys and unknown request properties
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"bad\",\"url\":\"https://example.com\","
                                + "\"metadata\":{\"__proto__\":\"pollute\"}}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_deliverable_metadata"));

        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"bad\",\"url\":\"https://example.com\","
                                + "\"unexpected_field\":true}"))
                .andExpect(status().isBadRequest());

        // READER cannot mutate; STRANGER gets 404; bad writer token gets 403
        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        READER)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"ok\",\"url\":\"https://example.com\"}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("session_operation_forbidden"));

        mvc.perform(authed(
                        get("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        STRANGER))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));

        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                "wrong-token")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "deliverables": [{"title": "x", "url": "https://example.com"}]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("writer_credential_invalid"));
    }

    @Test
    void concurrentReversedBatchesConvergeWithoutDeadlock() throws Exception {
        int threads = 4;
        var pool = Executors.newFixedThreadPool(threads);
        var start = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();
        try {
            for (int worker = 0; worker < threads; worker++) {
                final int workerIndex = worker;
                futures.add(pool.submit(() -> {
                    start.await(5, TimeUnit.SECONDS);
                    List<UpsertCommand> batch = new ArrayList<>();
                    for (int item = 0; item < 6; item++) {
                        String path = "concurrent/file-" + item + ".txt";
                        String dedupeKey = DigestUtils.sha256Hex("workspace\0" + path);
                        String id = "dlv_" + dedupeKey.substring(0, 32);
                        batch.add(new UpsertCommand(id, dedupeKey, "file",
                                "workspace", "tool", "none",
                                "Title w" + workerIndex + "-" + item, null,
                                path, null, null, "text/plain",
                                (long) (workerIndex * 10 + item), null,
                                "write_file", "call-" + workerIndex, null, false));
                    }
                    if (workerIndex % 2 == 1) {
                        Collections.reverse(batch);
                    }
                    deliverableStore.recordBatch(TENANT, SESSION,
                            "turn-" + ((workerIndex % 3) + 1), batch);
                    return null;
                }));
            }
            start.countDown();
            for (Future<?> future : futures) {
                future.get(15, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }
        var page = deliverableStore.listDeliverables(TENANT, SESSION, null,
                false, null, null, 20);
        assertThat(page.deliverables()).hasSize(6);
    }

    @Test
    void downgradeAndRestoreFromRemovedCleanUpObsoleteObjects()
            throws Exception {
        // 1. Upload content then downgrade available -> oversized and available -> unavailable.
        JsonNode recorded = readJson(mvc.perform(
                        post("/internal/managed-session-store/v1/sessions/"
                                + SESSION + "/deliverables:record")
                                .header(TenantContextFilter.HEADER, TENANT)
                                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                        writerToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {
                                          "workspaceId": "%s",
                                          "writerId": "%s",
                                          "writerGeneration": %d,
                                          "promptId": "prompt-1",
                                          "deliverables": [
                                            {
                                              "title": "grow.bin",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/grow.bin"
                                            },
                                            {
                                              "title": "vanish.bin",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/vanish.bin"
                                            },
                                            {
                                              "title": "recreate.md",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/recreate.md"
                                            }
                                          ]
                                        }
                                        """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andReturn());

        String growId = null;
        String vanishId = null;
        String recreateId = null;
        for (JsonNode item : recorded.path("deliverables")) {
            switch (item.path("workspace_path").asText()) {
                case "out/grow.bin" -> growId = item.path("id").asText();
                case "out/vanish.bin" -> vanishId = item.path("id").asText();
                case "out/recreate.md" -> recreateId = item.path("id").asText();
                default -> throw new AssertionError("Unexpected deliverable: " + item);
            }
        }
        assertThat(growId).isNotBlank();
        assertThat(vanishId).isNotBlank();
        assertThat(recreateId).isNotBlank();

        for (String id : List.of(growId, vanishId, recreateId)) {
            mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                            + SESSION + "/deliverables/" + id + "/content:upload")
                            .header(TenantContextFilter.HEADER, TENANT)
                            .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                    writerToken)
                            .param("workspaceId", WORKSPACE)
                            .param("writerId", WRITER_ID)
                            .param("writerGeneration", String.valueOf(writerGeneration))
                            .contentType(MediaType.APPLICATION_OCTET_STREAM)
                            .content(("payload-" + id).getBytes(StandardCharsets.UTF_8)))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.deliverable.content_status").value("available"));
        }

        String growKey = deliverableStore.findDeliverable(TENANT, SESSION, growId)
                .orElseThrow().objectKey();
        String vanishKey = deliverableStore.findDeliverable(TENANT, SESSION, vanishId)
                .orElseThrow().objectKey();
        String recreateKey1 = deliverableStore.findDeliverable(TENANT, SESSION, recreateId)
                .orElseThrow().objectKey();
        assertThat(objectStore.storedKeys()).containsExactlyInAnyOrder(
                growKey, vanishKey, recreateKey1);

        // Downgrade grow.bin -> oversized and vanish.bin -> unavailable.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "grow.bin",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "contentStatus": "oversized",
                                      "workspacePath": "out/grow.bin",
                                      "sizeBytes": 99999999
                                    },
                                    {
                                      "title": "vanish.bin",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "contentStatus": "unavailable",
                                      "workspacePath": "out/vanish.bin"
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk());

        assertThat(objectStore.deletedKeys).contains(growKey, vanishKey);
        assertThat(objectStore.storedKeys()).doesNotContain(growKey, vanishKey);
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, growId)
                .orElseThrow().objectKey()).isNull();
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, vanishId)
                .orElseThrow().objectKey()).isNull();

        // 2. Delete then recreate via public create() cleans up removed tombstone's object key.
        mvc.perform(authed(
                        delete("/v1/agents/sessions/" + SESSION
                                + "/deliverables/" + recreateId + "?turn_id=turn-2"),
                        OPERATOR))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("removed"));

        mvc.perform(authed(
                        post("/v1/agents/sessions/" + SESSION + "/deliverables"),
                        OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "title": "recreate.md",
                                  "storage": "workspace",
                                  "workspace_path": "out/recreate.md",
                                  "tool_name": "write_file",
                                  "tool_call_id": "call-before-attach"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("available"))
                .andExpect(jsonPath("$.content_status").value("none"));

        assertThat(objectStore.deletedKeys).contains(recreateKey1);
        assertThat(objectStore.storedKeys()).doesNotContain(recreateKey1);

        // The restored deliverable is live, but its old removal Turn cannot attach content.
        var restored = deliverableStore.findDeliverable(TENANT, SESSION, recreateId).orElseThrow();
        int eventsBeforeRemovedAttach = publishedEvents.size();
        mvc.perform(recreateContentUpload(recreateId, "turn-2").param("toolCallId", "call-removed"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("deliverable_not_found"));
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, recreateId)).contains(restored);
        assertThat(publishedEvents).hasSize(eventsBeforeRemovedAttach);
        assertThat(objectStore.storedKeys()).isEmpty();

        mvc.perform(authed(post("/v1/agents/sessions/" + SESSION + "/deliverables"), OPERATOR)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"title":"recreate.md","workspace_path":"out/recreate.md","turn_id":"turn-3"}
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.tool_call_id").value("call-before-attach"))
                .andExpect(jsonPath("$.revision").value(restored.revision()));

        // First attach assigns the producer (even without a call ID) but does not promote the reference.
        JsonNode firstAttach = readJson(mvc.perform(recreateContentUpload(recreateId, "turn-3")
                        .param("toolCallId", "   "))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverable.content_status").value("available"))
                .andExpect(jsonPath("$.deliverable.revision").value(restored.revision()))
                .andExpect(jsonPath("$.deliverable.turn_id").value("turn-3"))
                .andExpect(jsonPath("$.deliverable.source").value("tool"))
                .andExpect(jsonPath("$.deliverable.tool_name").value("edit"))
                .andExpect(jsonPath("$.deliverable.tool_call_id").doesNotExist())
                .andReturn());
        assertThat(firstAttach.required("deliverable").required("turn_attributions"))
                .filteredOn(row -> "turn-3".equals(row.path("turn_id").asText()))
                .singleElement().satisfies(row -> {
                    assertThat(row.path("action").asText()).isEqualTo("referenced");
                    assertThat(row.path("tool_name").asText()).isEqualTo("edit");
                    assertThat(row.hasNonNull("tool_call_id")).isFalse();
                });
        String recreateKey2 = deliverableStore.findDeliverable(TENANT, SESSION, recreateId)
                .orElseThrow().objectKey();
        assertThat(objectStore.storedKeys()).contains(recreateKey2);

        mvc.perform(authed(
                        delete("/v1/agents/sessions/" + SESSION
                                + "/deliverables/" + recreateId),
                        OPERATOR))
                .andExpect(status().isOk());

        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-3",
                                  "deliverables": [
                                    {
                                      "title": "recreate.md",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/recreate.md"
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].status").value("available"))
                .andExpect(jsonPath("$.deliverables[0].content_status").value("none"));

        assertThat(objectStore.deletedKeys).contains(recreateKey2);
        assertThat(objectStore.storedKeys()).isEmpty();
    }

    private MockHttpServletRequestBuilder recreateContentUpload(String id, String turnId) {
        return post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables/" + id + "/content:upload")
                .header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, writerToken)
                .param("workspaceId", WORKSPACE)
                .param("writerId", WRITER_ID)
                .param("writerGeneration", String.valueOf(writerGeneration))
                .param("turnId", turnId)
                .param("source", "tool")
                .param("toolName", "edit")
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .content("recreate-v2".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void emptyMetadataReplaysIdempotentlyWithoutSpuriousRevisionOrEvents()
            throws Exception {
        JsonNode created = readJson(mvc.perform(
                        post("/internal/managed-session-store/v1/sessions/"
                                + SESSION + "/deliverables:record")
                                .header(TenantContextFilter.HEADER, TENANT)
                                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                        writerToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {
                                          "workspaceId": "%s",
                                          "writerId": "%s",
                                          "writerGeneration": %d,
                                          "promptId": "prompt-1",
                                          "deliverables": [
                                            {
                                              "title": "Empty Meta Doc",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/empty-meta.md",
                                              "metadata": {}
                                            }
                                          ]
                                        }
                                        """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(1))
                .andReturn());
        String id = created.path("deliverables").get(0).path("id").asText();
        long versionAfterCreate = deliverableStore
                .findDeliverable(TENANT, SESSION, id).orElseThrow().version();
        int eventsAfterCreate = publishedEvents.size();

        // Same-turn replay with explicit empty metadata object must stay revision 1 and emit no event.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-1",
                                  "deliverables": [
                                    {
                                      "title": "Empty Meta Doc",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/empty-meta.md",
                                      "metadata": {}
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(1));
        assertThat(deliverableStore.findDeliverable(TENANT, SESSION, id)
                .orElseThrow().version()).isEqualTo(versionAfterCreate);
        assertThat(publishedEvents).hasSize(eventsAfterCreate);

        // Cross-turn replay with empty metadata object must record 'referenced' without bumping revision.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "Empty Meta Doc",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/empty-meta.md",
                                      "metadata": {}
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(1))
                .andExpect(jsonPath("$.deliverables[0].turn_id").value("turn-2"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].turn_id")
                        .value("turn-2"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].action")
                        .value("referenced"))
                .andExpect(jsonPath("$.deliverables[0].turn_attributions[1].revision")
                        .value(1));

        // Setting non-empty metadata bumps revision to 2, and passing {} clears it at revision 3.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "Empty Meta Doc",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/empty-meta.md",
                                      "metadata": {"env": "prod"}
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(2))
                .andExpect(jsonPath("$.deliverables[0].metadata.env").value("prod"));

        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-3",
                                  "deliverables": [
                                    {
                                      "title": "Empty Meta Doc",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/empty-meta.md",
                                      "metadata": {}
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.deliverables[0].revision").value(3))
                .andExpect(jsonPath("$.deliverables[0].metadata").doesNotExist());
    }

    @Test
    void staleWriterRejectedAtomicallyOnRecordAndUploadAfterLeaseTakeover()
            throws Exception {
        JsonNode created = readJson(mvc.perform(
                        post("/internal/managed-session-store/v1/sessions/"
                                + SESSION + "/deliverables:record")
                                .header(TenantContextFilter.HEADER, TENANT)
                                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                        writerToken)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("""
                                        {
                                          "workspaceId": "%s",
                                          "writerId": "%s",
                                          "writerGeneration": %d,
                                          "promptId": "prompt-1",
                                          "deliverables": [
                                            {
                                              "title": "Fenced Report",
                                              "storage": "workspace",
                                              "source": "tool",
                                              "workspacePath": "out/fenced.txt"
                                            }
                                          ]
                                        }
                                        """.formatted(WORKSPACE, WRITER_ID,
                                        writerGeneration)))
                .andExpect(status().isOk())
                .andReturn());
        String id = created.path("deliverables").get(0).path("id").asText();
        long initialVersion = deliverableStore
                .findDeliverable(TENANT, SESSION, id).orElseThrow().version();
        int initialEvents = publishedEvents.size();

        // Seal writer-1 and let writer-2 take over the session lease (generation 2).
        txTemplate.executeWithoutResult(status -> internalSessions.sealWriter(
                TENANT, SESSION, writerToken,
                new SealWriterRequest(WORKSPACE, WRITER_ID, writerGeneration)));
        var writer2 = internalSessions.acquireWriter(TENANT, SESSION, writerToken,
                new AcquireWriterRequest(WORKSPACE, "writer-2", 60_000L));
        assertThat(writer2.writerGeneration()).isGreaterThan(writerGeneration);

        // Stale writer-1 cannot commit a deliverable update or event.
        mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                        + SESSION + "/deliverables:record")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                writerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "workspaceId": "%s",
                                  "writerId": "%s",
                                  "writerGeneration": %d,
                                  "promptId": "prompt-2",
                                  "deliverables": [
                                    {
                                      "title": "Stale Overwrite",
                                      "storage": "workspace",
                                      "source": "tool",
                                      "workspacePath": "out/fenced.txt"
                                    }
                                  ]
                                }
                                """.formatted(WORKSPACE, WRITER_ID,
                                writerGeneration)))
                .andExpect(status().isConflict());
        var afterStaleRecord = deliverableStore
                .findDeliverable(TENANT, SESSION, id).orElseThrow();
        assertThat(afterStaleRecord.title()).isEqualTo("Fenced Report");
        assertThat(afterStaleRecord.revision()).isEqualTo(1);
        assertThat(afterStaleRecord.version()).isEqualTo(initialVersion);
        assertThat(publishedEvents).hasSize(initialEvents);

        // Simulate writer-2 losing its lease AFTER pre-check + body spool + object upload
        // and BEFORE the attachContent write transaction commits.
        objectStore.onPathPut = () -> {
            txTemplate.executeWithoutResult(status -> internalSessions.sealWriter(
                    TENANT, SESSION, writerToken,
                    new SealWriterRequest(WORKSPACE, "writer-2",
                            writer2.writerGeneration())));
            internalSessions.acquireWriter(TENANT, SESSION, writerToken,
                    new AcquireWriterRequest(WORKSPACE, "writer-3", 60_000L));
        };
        try {
            mvc.perform(post("/internal/managed-session-store/v1/sessions/"
                            + SESSION + "/deliverables/" + id + "/content:upload")
                            .header(TenantContextFilter.HEADER, TENANT)
                            .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                    writerToken)
                            .param("workspaceId", WORKSPACE)
                            .param("writerId", "writer-2")
                            .param("writerGeneration",
                                    String.valueOf(writer2.writerGeneration()))
                            .param("expectedRevision", "1")
                            .contentType(MediaType.APPLICATION_OCTET_STREAM)
                            .content("stale-writer-bytes".getBytes(
                                    StandardCharsets.UTF_8)))
                    .andExpect(status().isConflict());
        } finally {
            objectStore.onPathPut = null;
        }
        var afterStaleUpload = deliverableStore
                .findDeliverable(TENANT, SESSION, id).orElseThrow();
        assertThat(afterStaleUpload.contentStatus()).isEqualTo("none");
        assertThat(afterStaleUpload.objectKey()).isNull();
        assertThat(afterStaleUpload.revision()).isEqualTo(1);
        assertThat(afterStaleUpload.version()).isEqualTo(initialVersion);
        assertThat(publishedEvents).hasSize(initialEvents);
        // The uploaded temporary object must be cleaned up when the fenced commit rolls back.
        assertThat(objectStore.storedKeys()).isEmpty();
        assertThat(objectStore.deletedKeys).hasSize(1);
    }

    private MockHttpServletRequestBuilder authed(
            MockHttpServletRequestBuilder builder, String actor) {
        builder.header(TenantContextFilter.HEADER, TENANT);
        if (actor != null) {
            builder.principal(new AuthenticatedTenantActor() {
                @Override
                public String getName() {
                    return actor;
                }

                @Override
                public String tenantId() {
                    return TENANT;
                }

                @Override
                public String actorId() {
                    return actor;
                }
            });
        }
        return builder;
    }

    private static JsonNode readJson(MvcResult result) throws Exception {
        return JSON.readTree(result.getResponse().getContentAsString());
    }

    static final class InMemoryPathObjectStore
            implements ToolPublicationObjectStore {
        private final Map<String, byte[]> data = new ConcurrentHashMap<>();
        final List<String> deletedKeys = new CopyOnWriteArrayList<>();
        int pathPutCount;
        int byteArrayPutCount;
        int truncateRangeBy;
        Runnable onPathPut;

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            byteArrayPutCount++;
            if (data.putIfAbsent(key, bytes.clone()) != null) {
                throw new IllegalStateException("Key already exists: " + key);
            }
            if (onPathPut != null) {
                onPathPut.run();
            }
        }

        @Override
        public void putIfAbsent(String key, Path file) throws IOException {
            pathPutCount++;
            byte[] bytes = Files.readAllBytes(file);
            if (data.putIfAbsent(key, bytes) != null) {
                throw new IllegalStateException("Key already exists: " + key);
            }
            if (onPathPut != null) {
                onPathPut.run();
            }
        }

        @Override
        public InputStream open(String key) {
            byte[] bytes = data.get(key);
            if (bytes == null) {
                throw new IllegalStateException("Missing object: " + key);
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String key, long offset, long length,
                Runnable guard) {
            guard.run();
            byte[] bytes = data.get(key);
            if (bytes == null) {
                throw new IllegalStateException("Missing object: " + key);
            }
            int effectiveLength = Math.max(0, (int) length - truncateRangeBy);
            return new ByteArrayInputStream(bytes, (int) offset, effectiveLength);
        }

        @Override
        public void deleteIfPresent(String key) {
            deletedKeys.add(key);
            data.remove(key);
        }

        @Override
        public void validateConfiguration() {
        }

        List<String> storedKeys() {
            return List.copyOf(data.keySet());
        }
    }
}
