package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ManagedLocalWorkspaceSessionsController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellContentPart;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellExportPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellItem;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedLocalWorkspaceSessionsTest {
    private static final TenantContext ADMIN = new TenantContext("tenant", "admin");
    private static final TenantContext CREATOR = new TenantContext("tenant", "author");
    private static final TenantContext READER = new TenantContext("tenant", "reader");
    private static final Map<String, Object> CHAT = Map.of("workspaceId", "w", "sessionId", "a");
    private static final Map<String, Object> QUERY = Map.of("workspaceId", "w", "limit", 1);
    private static final Map<String, Object> READ = Map.of("workspaceId", "w", "sessionId", "a", "limit", 10);
    private static final Map<String, Object> SHARE = Map.of("workspaceId", "w", "sessionId", "a", "shared", true);
    private final ManagedAgentService service = mock(ManagedAgentService.class);
    private final BrokerSecurity security = mock(BrokerSecurity.class);
    private JdbcTemplate jdbc;
    private DataSource source;
    private ManagedAgentStore store;
    private ManagedLocalWorkspaceSessions sessions;
    private ManagedLocalWorkspaceSessionsController controller;
    private ManagedAgentService agent;
    private ManagedLocalWorkspaceMembers members;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:team-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var mapper = new ObjectMapper();
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var rules = new SdkHarnessRules();
        store = new ManagedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {},
                registry, new ManagedAgentProperties(), rules);
        agent = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                mock(HarnessConnector.class), registry, rules);
        sessions = new ManagedLocalWorkspaceSessions(jdbc, manager, store, mapper);
        members = new ManagedLocalWorkspaceMembers(jdbc, manager);
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.SIGNED);
        controller = new ManagedLocalWorkspaceSessionsController(sessions, service, security, "tenant", "true");
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind, physical_id, registration_state,"
                + " registration_revision, registration_json) VALUES ('tenant', 's', 'LOCAL', 'p', 'REGISTERED', 1, '{}')");
        for (String workspace : List.of("w", "other")) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES ('tenant', ?, 1, 's', ?, 'c', 'p', 'ACTIVE')",
                    workspace, workspace);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES ('tenant', ?, 'admin', 'OWNER'), ('tenant', ?, 'author', 'OPERATOR'),"
                    + " ('tenant', ?, 'reader', 'READER')", workspace, workspace, workspace);
        }
        insert("a", "w", true);
    }

    private void insert(String session, String workspace, boolean ownerOnly) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, title, agent_id, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref, creator_actor_key, owner_actor_key, owner_only)"
                + " VALUES ('tenant', ?, ?, 'agent', 1, 1, ?, 1, 's', '.', ?, 1, 'c', 'p', 'author', 'author', ?)",
                session, session, workspace, JdbcManagedWorkspaceRegistry.descriptorRef("c", "p"), ownerOnly ? 1 : 0);
    }

    private String chatVersion() {
        return (String) controller.chatContext(CREATOR, CHAT).get("version");
    }

    private Map<String, Object> commit(String version, String input, String reply) {
        return Map.of("workspaceId", "w", "sessionId", "a", "version", version, "input", input, "reply", reply);
    }

    String startChat() {
        createStream();
        return chatVersion();
    }

    int tryCommit(String version) {
        try {
            controller.chatCommit(CREATOR, commit(version, "q", "a"));
            return 200;
        } catch (ManagedAgentException error) {
            return error.getStatus();
        }
    }

    private void createStream() {
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, covered_sequence,"
                + " gmt_modified) VALUES ('tenant', 'a', 'SESSION', '', 0, 0)");
    }

    @Test
    void projectsRestrictedPairsWithoutTurnsAndSupportsExplicitTranscriptSharing() {
        createStream();
        String version = chatVersion();
        assertThat(controller.chatContext(CREATOR, CHAT)).isEqualTo(Map.of("version", version, "messages", List.of()));
        var body = commit(version, "你好", "answer\n🙂");
        assertThat(controller.chatCommit(CREATOR, body)).isEqualTo(Map.of("saved", true));
        rejects(409, () -> controller.chatCommit(CREATOR, body));
        assertThat(chatVersion()).isNotEqualTo(version);
        assertThat(controller.chatContext(CREATOR, CHAT).get("messages")).isEqualTo(List.of(
                Map.of("role", "user", "content", "你好"), Map.of("role", "assistant", "content", "answer\n🙂")));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_message", Integer.class)).isEqualTo(2);
        verifyNoInteractions(service);
        hidden(() -> controller.read(READER, READ));
        controller.share(CREATOR, SHARE);
        var items = agent.recentTranscriptItems("tenant", "reader", "a", null, 10).items();
        assertThat(items).hasSize(2);
        assertThat(items.getLast().status()).isEqualTo("completed");
        assertThat(transcriptApi().read(READER, READ)).containsEntry("items", List.of(
                Map.of("itemId", items.getFirst().itemId(), "role", "user",
                        "content", List.of(Map.of("type", "input_text", "text", "你好"))),
                Map.of("itemId", items.getLast().itemId(), "role", "assistant",
                        "content", List.of(Map.of("type", "output_text", "text", "answer\n🙂")))));
    }

    @Test
    void limitsHistoryToTenRecentPairsAndDoesNotMixOtherSources() {
        createStream();
        for (int i = 0; i < 11; i++) {
            controller.chatCommit(CREATOR, commit(chatVersion(), "q" + i, "a" + i));
        }
        var recent = (List<?>) controller.chatContext(CREATOR, CHAT).get("messages");
        assertThat(recent.size()).isEqualTo(20);
        assertThat(recent.getFirst()).isEqualTo(Map.of("role", "user", "content", "q1"));
        assertThat(recent.getLast()).isEqualTo(Map.of("role", "assistant", "content", "a10"));
        jdbc.update("UPDATE ma_public_event SET source_key = 'other' WHERE sequence_id = 32");
        jdbc.update("UPDATE ma_public_event SET event_type = 'item.reasoning.delta' WHERE sequence_id = 29");
        jdbc.update("UPDATE ma_public_event SET data_json = ? WHERE sequence_id = 31",
                "{\"input\":[{\"type\":\"resource\",\"text\":\"/workspace/file\"}]}");
        var messages = (List<?>) controller.chatContext(CREATOR, CHAT).get("messages");
        assertThat(messages.size()).isLessThanOrEqualTo(20);
        assertThat(messages.getFirst()).isEqualTo(Map.of("role", "assistant", "content", "a0"));
        assertThat(messages.getLast()).isEqualTo(Map.of("role", "user", "content", "q9"));
        assertThat(messages.toString()).doesNotContain("/workspace/file", "a9", "a10", "q0");
    }

    @Test
    void rechecksPrivateCreatorGrantAndRejectsStaleShareAndGrantVersions() {
        createStream();
        var body = commit(chatVersion(), "q", "a");
        hidden(() -> controller.chatContext(ADMIN, CHAT));
        hidden(() -> controller.chatCommit(ADMIN, body));
        controller.share(CREATOR, SHARE);
        notChattable(() -> controller.chatContext(CREATOR, CHAT));
        notChattable(() -> controller.chatCommit(CREATOR, body));
        controller.share(CREATOR, Map.of("workspaceId", "w", "sessionId", "a", "shared", false));
        rejects(409, () -> controller.chatCommit(CREATOR, body));
        var current = commit(chatVersion(), "q", "a");
        members.set(ADMIN, "w", "author", "READER");
        forbidden(() -> controller.chatContext(CREATOR, CHAT));
        forbidden(() -> controller.chatCommit(CREATOR, current));
        members.set(ADMIN, "w", "author", "NONE");
        hidden(() -> controller.chatCommit(CREATOR, current));
        members.set(ADMIN, "w", "author", "OPERATOR");
        rejects(409, () -> controller.chatCommit(CREATOR, current));
        jdbc.update("UPDATE ma_session SET status = 'DELETING'");
        notChattable(() -> controller.chatContext(CREATOR, CHAT));
        notChattable(() -> controller.chatCommit(CREATOR, current));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Integer.class)).isZero();
    }

    @Test
    void rollsBackBothMessagesAndTheJournalOnProjectionFailure() {
        String version = startChat();
        jdbc.execute("ALTER TABLE ma_message ADD CONSTRAINT ck_test_no_reply CHECK (item_role <> 'assistant')");
        try {
            assertThatThrownBy(() -> controller.chatCommit(CREATOR, commit(version, "q", "a")))
                    .isInstanceOf(DataAccessException.class);
            assertThat(chatVersion()).isEqualTo(version);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Integer.class)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_message", Integer.class)).isZero();
        } finally {
            jdbc.execute("ALTER TABLE ma_message DROP CONSTRAINT ck_test_no_reply");
        }
    }

    @Test
    void enforcesClosedBodiesAndUtf16Limits() {
        createStream();
        String input = "🙂".repeat(2000);
        String reply = "🙂".repeat(8000);
        String version = chatVersion();
        rejects(400, () -> controller.chatContext(CREATOR, READ));
        rejects(400, () -> controller.chatCommit(CREATOR, CHAT));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, input + "x", reply)));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, input, reply + "x")));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, " ", reply)));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, input, "\ud800")));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, "\u001c", reply)));
        rejects(400, () -> controller.chatCommit(CREATOR, commit(version, input, "\u001c")));
        assertThat(controller.chatCommit(CREATOR, commit(version, input, reply))).containsEntry("saved", true);
    }

    @Test
    void excludesForeignTurnsFromChatContext() {
        createStream();
        store.appendPublicEventIfAbsent("tenant", "a", "turn-agent", "item.input.added",
                AgentEventJournal.acceptedData("turn-agent", List.of(Map.of("type", "text", "text", "foreign"))),
                false, "turn-agent:user");
        String version = chatVersion();
        assertThat(controller.chatContext(CREATOR, CHAT)).isEqualTo(Map.of("version", version, "messages", List.of()));
        assertThat(controller.chatCommit(CREATOR, commit(version, "你好", "回答"))).isEqualTo(Map.of("saved", true));
        assertThat(controller.chatContext(CREATOR, CHAT).get("messages")).isEqualTo(List.of(
                Map.of("role", "user", "content", "你好"), Map.of("role", "assistant", "content", "回答")));
    }

    @Test
    void catchesUpProjectionBacklogBeforeCommittingChat() {
        createStream();
        for (int i = 0; i < 70; i++) {
            store.appendPublicEventIfAbsent("tenant", "a", "busy", "item.usage.updated",
                    Map.of("seq", i), false, "busy:" + i);
        }
        assertThat(lastSequence()).isEqualTo(70L);
        String version = chatVersion();
        assertThat(controller.chatCommit(CREATOR, commit(version, "q", "a"))).isEqualTo(Map.of("saved", true));
        assertThat(coveredSequence()).isEqualTo(73L);
    }

    @Test
    void rollsBackChatCommitWhenProjectionStalls() {
        createStream();
        var stalledStore = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules()) {
            @Override
            public MaterializationResult materializeNextBatch(String tenantId, String sessionId, int limit) {
                return new MaterializationResult(false, 0);
            }
        };
        var stalled = new ManagedLocalWorkspaceSessions(jdbc, new DataSourceTransactionManager(source),
                stalledStore, new ObjectMapper());
        var stalledController = new ManagedLocalWorkspaceSessionsController(
                stalled, service, security, "tenant", "true");
        String version = (String) stalledController.chatContext(CREATOR, CHAT).get("version");
        long versionBefore = jdbc.queryForObject("SELECT version FROM ma_session", Long.class);
        assertThatThrownBy(() -> stalledController.chatCommit(CREATOR, commit(version, "q", "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("message_projection_pending");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_message", Integer.class)).isZero();
        assertThat(lastSequence()).isZero();
        assertThat(coveredSequence()).isZero();
        assertThat(jdbc.queryForObject("SELECT version FROM ma_session", Long.class)).isEqualTo(versionBefore);
    }

    private long lastSequence() {
        return jdbc.queryForObject("SELECT last_sequence FROM ma_event_stream WHERE tenant_id = 'tenant'"
                + " AND session_id = 'a' AND stream_kind = 'SESSION' AND stream_id = ''", Long.class);
    }

    private long coveredSequence() {
        return jdbc.queryForObject("SELECT covered_sequence FROM ma_event_stream WHERE tenant_id = 'tenant'"
                + " AND session_id = 'a' AND stream_kind = 'SESSION' AND stream_id = ''", Long.class);
    }

    @Test
    void scopesBeforePagingAndChecksTheExactBindingBeforeTranscriptAccess() {
        insert("b", "other", false);
        insert("c", "w", false);
        insert("d", "w", false);
        var first = controller.query(READER, QUERY);
        assertThat(first).isEqualTo(Map.of("data", List.of(Map.of("sessionId", "c", "title", "c", "mine", false,
                "shared", true, "canShare", false, "canChat", false)), "hasMore", true, "nextCursor", "c"));
        assertThat(controller.query(READER, Map.of("workspaceId", "w", "limit", 1, "cursor", first.get("nextCursor"))))
                .isEqualTo(Map.of("data", List.of(Map.of("sessionId", "d", "title", "d", "mine", false,
                        "shared", true, "canShare", false, "canChat", false)), "hasMore", false));
        hidden(() -> controller.read(READER, Map.of("workspaceId", "w", "sessionId", "b", "limit", 1)));
        hidden(() -> controller.share(CREATOR, Map.of("workspaceId", "w", "sessionId", "b", "shared", false)));
        verifyNoInteractions(service);
    }

    @Test
    void returnsOnlyRoleMatchedTextInTeamHttpResponse() throws Exception {
        controller.share(CREATOR, SHARE);
        var input = new WebShellContentPart("p1", "input_text", "question", 1, 1);
        var output = new WebShellContentPart("p2", "output_text", "answer", 2, 2);
        var mixed = List.of(input, output, new WebShellContentPart("p3", "reasoning", "private", 3, 3),
                new WebShellContentPart("p4", "attachment", "file", 4, 4));
        var items = List.of(item("u", "message", "user", mixed), item("a", "message", "assistant", mixed),
                item("t", "tool_call", "assistant", mixed), item("r", "tool_result", "user", mixed),
                item("s", "message", "system", mixed), item("n", "message", "assistant", List.of(input)));
        when(service.recentTranscriptItems("tenant", "reader", "a", null, 10))
                .thenReturn(new WebShellExportPage(items, "older", true, 10));
        var mapper = new ObjectMapper();
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        var response = mvc.perform(post("/internal/managed-workspaces/v1/sessions/read")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, READER)
                        .contentType("application/json").content(mapper.writeValueAsBytes(READ)))
                .andExpect(status().isOk()).andReturn().getResponse();
        assertThat(mapper.readTree(response.getContentAsByteArray())).isEqualTo(mapper.readTree("""
                {"items":[
                  {"itemId":"u","role":"user","content":[{"type":"input_text","text":"question"}]},
                  {"itemId":"a","role":"assistant","content":[{"type":"output_text","text":"answer"}]}
                ],"hasMore":true,"nextCursor":"older"}
                """));
    }

    private static WebShellItem item(String id, String type, String role, List<WebShellContentPart> content) {
        return new WebShellItem(id, "a", "turn", type, role, "completed", content,
                Map.of("arguments", "private"), 1, 2, 0, 0);
    }

    private ManagedLocalWorkspaceSessionsController transcriptApi() {
        return new ManagedLocalWorkspaceSessionsController(sessions, agent, security, "tenant", "true");
    }

    @Test
    void pagesRealTranscriptAsReaderUntilRevoked() {
        var api = transcriptApi();
        api.share(CREATOR, SHARE);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                + " covered_sequence, gmt_modified) VALUES ('tenant', 'a', 'SESSION', '', 2, 2, 0)");
        for (int i = 1; i <= 2; i++) {
            jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type, item_role,"
                    + " item_status, attributes_json, first_sequence, last_sequence, gmt_create, gmt_modified, parts_json)"
                    + " VALUES ('tenant', 'a', ?, 'turn', 'message', 'assistant', 'completed', '{}', ?, ?, 0, 0, ?)",
                    "item" + i, i, i, i == 2 ? "[]" : "[{\"partId\":\"p\",\"type\":\"output_text\",\"text\":\"older\"}]");
        }
        var page = api.read(READER, Map.of("workspaceId", "w", "sessionId", "a", "limit", 1));
        assertThat(page).containsOnlyKeys("items", "hasMore", "nextCursor").containsEntry("hasMore", true);
        assertThat(page.get("items")).isEqualTo(List.of());
        assertThat(agent.recentTranscriptItems("tenant", "reader", "a", null, 1).items())
                .containsExactly(new WebShellItem("item2", "a", "turn", "message", "assistant", "completed",
                        List.of(), Map.of(), 2, 2, 0, 0));
        var next = Map.of("workspaceId", "w", "sessionId", "a", "limit", 1, "cursor", page.get("nextCursor"));
        assertThat(api.read(READER, next)).containsEntry("hasMore", false).containsEntry("nextCursor", null)
                .containsEntry("items", List.of(Map.of("itemId", "item1", "role", "assistant",
                        "content", List.of(Map.of("type", "output_text", "text", "older")))));
        members.set(ADMIN, "w", "reader", "NONE");
        hidden(() -> api.read(READER, next));
    }

    @Test
    void onlyCreatorWithOperatorGrantCanToggleSharingAndEachRequestRechecksAccess() {
        assertThat(controller.query(CREATOR, QUERY)).isEqualTo(Map.of("data", List.of(Map.of("sessionId", "a",
                "title", "a", "mine", true, "shared", false, "canShare", true, "canChat", true)), "hasMore", false));
        assertThat(controller.query(ADMIN, QUERY)).isEqualTo(Map.of("data", List.of(), "hasMore", false));
        hidden(() -> controller.share(ADMIN, SHARE));
        hidden(() -> controller.read(ADMIN, READ));
        assertThat(controller.share(CREATOR, SHARE)).isEqualTo(Map.of("shared", true, "canChat", false));
        controller.share(CREATOR, SHARE);
        assertThat(jdbc.queryForObject("SELECT version FROM ma_session", Long.class)).isEqualTo(1L);
        var close = Map.<String, Object>of("workspaceId", "w", "sessionId", "a", "shared", false);
        forbidden(() -> controller.share(ADMIN, close));
        members.set(ADMIN, "w", "author", "READER");
        forbidden(() -> controller.share(CREATOR, close));
        assertThat(controller.query(CREATOR, QUERY)).isEqualTo(Map.of("data", List.of(Map.of("sessionId", "a",
                "title", "a", "mine", true, "shared", true, "canShare", false, "canChat", false)), "hasMore", false));
        members.set(ADMIN, "w", "author", "OPERATOR");
        assertThat(controller.share(CREATOR, close)).isEqualTo(Map.of("shared", false, "canChat", true));
        hidden(() -> controller.read(READER, READ));
        controller.share(CREATOR, SHARE);
        members.set(ADMIN, "w", "author", "NONE");
        hidden(() -> controller.query(CREATOR, QUERY));
        hidden(() -> controller.read(CREATOR, READ));
        hidden(() -> controller.share(CREATOR, close));
        verifyNoInteractions(service);
    }

    @Test
    void closedSessionsStayReadableAndShareableWithoutChat() {
        createStream();
        assertThat(controller.chatCommit(CREATOR, commit(chatVersion(), "closed question", "closed reply")))
                .isEqualTo(Map.of("saved", true));
        var items = agent.recentTranscriptItems("tenant", "author", "a", null, 10).items();
        assertThat(items).hasSize(2);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'");
        var api = transcriptApi();
        assertThat(api.query(CREATOR, QUERY)).containsEntry("data", List.of(Map.of("sessionId", "a",
                "title", "a", "mine", true, "shared", false, "canShare", true, "canChat", false)));
        assertThat(api.read(CREATOR, READ)).containsEntry("items", List.of(
                Map.of("itemId", items.getFirst().itemId(), "role", "user",
                        "content", List.of(Map.of("type", "input_text", "text", "closed question"))),
                Map.of("itemId", items.getLast().itemId(), "role", "assistant",
                        "content", List.of(Map.of("type", "output_text", "text", "closed reply")))));
        api.share(CREATOR, SHARE);
        assertThat(api.share(CREATOR, Map.of("workspaceId", "w", "sessionId", "a", "shared", false)))
                .isEqualTo(Map.of("shared", false, "canChat", false));
        notChattable(() -> api.chatContext(CREATOR, CHAT));
        notChattable(() -> api.chatCommit(CREATOR, commit("0".repeat(64), "q", "a")));
    }

    @Test
    void excludesNonTeamSessionsAndInactiveRegistrations() {
        for (String change : List.of("memory_store_id = 'personal'", "parent_session_id = 'parent'",
                "session_kind = 'CONTROL'", "status = 'DELETED'", "workspace_generation = 2",
                "workspace_storage_id = 'stale'", "owner_actor_key = 'admin'")) {
            jdbc.update("UPDATE ma_session SET " + change);
            assertThat(controller.query(CREATOR, QUERY)).isEqualTo(Map.of("data", List.of(), "hasMore", false));
            hidden(() -> controller.read(CREATOR, READ));
            hidden(() -> controller.share(CREATOR, SHARE));
            hidden(() -> controller.chatContext(CREATOR, CHAT));
            hidden(() -> controller.chatCommit(CREATOR, commit("0".repeat(64), "q", "a")));
            jdbc.update("DELETE FROM ma_session");
            insert("a", "w", true);
        }
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'");
        hidden(() -> controller.query(CREATOR, QUERY));
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE'");
        jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED'");
        hidden(() -> controller.read(CREATOR, READ));
        hidden(() -> controller.share(CREATOR, SHARE));
        verifyNoInteractions(service);
    }

    @Test
    void rejectsWrongModeTenantAndMalformedBodies() {
        var disabled = new ManagedLocalWorkspaceSessionsController(sessions, service, security, "tenant", "false");
        hidden(() -> disabled.query(CREATOR, QUERY));
        hidden(() -> controller.read(new TenantContext("foreign", "author"), READ));
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.OPEN);
        hidden(() -> controller.share(CREATOR, SHARE));
        when(security.getMode()).thenReturn(BrokerSecurity.Mode.SIGNED);
        rejects(401, () -> controller.query(new TenantContext("tenant", null), QUERY));
        rejects(400, () -> controller.query(CREATOR, READ));
        rejects(400, () -> controller.query(CREATOR, Map.of("workspaceId", "w", "limit", 101)));
        rejects(400, () -> controller.read(CREATOR, SHARE));
        rejects(400, () -> controller.share(CREATOR, Map.of("workspaceId", "w", "sessionId", "a", "shared", "true")));
        verifyNoInteractions(service);
    }

    private static void hidden(Runnable call) {
        rejects(404, call);
    }

    private static void notChattable(Runnable call) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("session_not_chattable");
        });
    }

    private static void forbidden(Runnable call) {
        rejects(403, call);
    }

    private static void rejects(int status, Runnable call) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getStatus()).isEqualTo(status));
    }
}
