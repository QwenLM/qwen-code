package com.alibaba.qwen.code.managedagent;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.session.ActionResponseCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.stubbing.Answer;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.AdditionalAnswers.delegatesTo;
import static org.mockito.Mockito.RETURNS_DEFAULTS;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        properties = {
            "spring.datasource.url=${d6b.mysql.url:jdbc:h2:mem:managed-actions;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE}",
            "spring.datasource.driver-class-name=${d6b.mysql.driver:org.h2.Driver}",
            "spring.datasource.username=${d6b.mysql.user:sa}",
            "spring.datasource.password=${d6b.mysql.password:}",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.dispatch.retry-initial-delay=20ms",
            "qwen.managed-agent.dispatch.scan-delay=50ms"
        })
@AutoConfigureMockMvc
@Import(ManagedActionsTest.Configuration.class)
class ManagedActionsTest {
    @Autowired private MockMvc mvc;
    @Autowired private ObjectMapper json;
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private JdbcManagedSessionStore journals;
    @Autowired private JdbcManagedActionStore actions;
    @Autowired private AgentStateStore sessions;
    @Autowired private ManagedAgentStore store;
    @Autowired private ManagedAgentService readableSessions;
    @Autowired private JdbcManagedExtensionRecordStore records;

    @TestBean(methodName = "createHarness")
    private HarnessConnector harness;

    // The logback context is JVM-wide, so a failed assertion must not leave the
    // capture attached for the rest of the surefire fork.
    private final Logger serviceLog = (Logger) LoggerFactory.getLogger(ManagedActionService.class);
    private final ListAppender<ILoggingEvent> logged = new ListAppender<>();

    @BeforeEach
    void captureServiceLog() {
        logged.start();
        serviceLog.addAppender(logged);
    }

    @AfterEach
    void releaseServiceLog() {
        serviceLog.detachAppender(logged);
        logged.stop();
    }

    @TestConfiguration
    static class Configuration {
        @Bean @Primary
        ManagedAgentStore actionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, ObjectMapper mapper,
                JdbcManagedWorkspaceRegistry registry, @Qualifier("managedAgentClock") Clock clock,
                com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher publisher,
                WorktreeFiles worktreeFiles, JdbcManagedSessionSkills skills, ExtensionPackages extensions,
                @Nullable JdbcWorkspaceLifecycleStore lifecycle, @Nullable JdbcManagedAgentDefinitionStore definitions,
                @Nullable JdbcSessionWorktreeStore worktrees,
                @Lazy @Nullable JdbcManagedExtensionRecordStore records) {
            var properties = new ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);
            return new ManagedAgentStore(jdbc, mapper, clock, publisher, registry,
                    properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), worktreeFiles,
                    skills, extensions, lifecycle, definitions, worktrees, records);
        }
    }

    private static final Map<String, Answer<Void>> responses = new ConcurrentHashMap<>();

    static HarnessConnector createHarness() {
        return mock(
                HarnessConnector.class,
                call -> {
                    if ("isAvailable".equals(call.getMethod().getName())) {
                        return true;
                    }
                    if ("resolveAction".equals(call.getMethod().getName())) {
                        Answer<Void> answer = responses.get(call.getArgument(2));
                        return answer == null ? null : answer.answer(call);
                    }
                    return RETURNS_DEFAULTS.answer(call);
                });
    }

    @Test
    void structuredQuestionsSurviveRefreshAndReplayAcrossPublicAndWebShell() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        JsonNode input = json.readTree("""
                {"questions":[{"question":"Which targets?","header":"Targets","multiSelect":true,
                "options":[{"label":"Same","description":"First"},{"label":"Same","description":"Second"}]}]}
                """);
        ActionJournal journal = new ActionJournal(journals, tenant, session, System.currentTimeMillis(), 9007199254740991L)
                .withQuestions(input);
        journal.change("requested", null);
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                Boolean.class, tenant, session)).isFalse();
        for (JsonNode view : inputViews(tenant, session, journal.id)) {
            boolean web = view.has("actionId");
            assertThat(view.path("kind").asText()).isEqualTo("question");
            assertThat(view.path(web ? "toolName" : "tool_name").asText()).isEqualTo("ask_user_question");
            assertThat(view.path(web ? "functionCallId" : "function_call_id").asText()).isEqualTo("call-actions");
            assertThat(view.path("questions").get(0).path(web ? "allowText" : "allow_text").asBoolean()).isTrue();
            assertThat(view.at("/questions/0/options/1/id").asText()).isEqualTo("q1o2");
        }
        String body = """
                {"kind":"question","input_revision":1,"policy_revision":"hosted-user-question/1",
                 "answers":[{"question_id":"q1","option_ids":["q1o2","q1o1"],"text":"Extra 中😀"}]}
                """;
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "other")
                        .header("Idempotency-Key", "question-answer").contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isForbidden());
        mvc.perform(auth(get(path(session, journal.id)), tenant(), "owner")).andExpect(status().isNotFound());
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                        .header("Idempotency-Key", "invalid-question").contentType(MediaType.APPLICATION_JSON)
                        .content(body.replace("q1o2", "unknown")))
                .andExpect(status().isBadRequest());
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state()).isEqualTo("requested");
        AtomicInteger delivered = new AtomicInteger();
        responses.put(journal.id, call -> {
            delivered.incrementAndGet();
            JsonNode response = call.getArgument(3);
            assertThat(response.at("/answers/0/optionIds/0").asText()).isEqualTo("q1o1");
            journal.change("decided", response);
            throw WorkspaceExecutionStore.unavailable();
        });
        JsonNode admitted = readAccepted(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                .header("Idempotency-Key", "question-answer").contentType(MediaType.APPLICATION_JSON).content(body));
        String operation = admitted.path("id").asText();
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(sessions.findOperation(tenant, session, operation)
                .orElseThrow().state()).isEqualTo("COMPLETED"));
        JsonNode replay = readAccepted(auth(post("/api/agent/web-shell/v1/actions/respond"), tenant, "owner")
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsString(Map.of(
                        "sessionId", session, "actionId", journal.id, "idempotencyKey", "question-answer",
                        "response", Map.of("kind", "question", "inputRevision", 1, "policyRevision", "hosted-user-question/1",
                                "answers", List.of(Map.of("questionId", "q1", "optionIds", List.of("q1o1", "q1o2"), "text", "Extra 中😀")))))));
        assertThat(replay.path("operationId").asText()).isEqualTo(operation);
        assertThat(replay.path("replayed").asBoolean()).isTrue();
        assertThat(delivered.get()).isEqualTo(1);
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state()).isEqualTo("decided");
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                        .header("Idempotency-Key", "question-answer").contentType(MediaType.APPLICATION_JSON)
                        .content(body.replace("Extra 中😀", "Different")))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"cancelled", "expired"})
    void terminalQuestionsCannotInventAnAnswer(String state) throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        JsonNode input = json.readTree("""
                {"questions":[{"question":"Which target?","header":"Target",
                "options":[{"label":"First","description":"First"},{"label":"Second","description":"Second"}]}]}
                """);
        ActionJournal journal = new ActionJournal(journals, tenant, session, System.currentTimeMillis(), 9007199254740991L)
                .withQuestions(input);
        journal.change("requested", null);
        journal.change(state, null);
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                        .header("Idempotency-Key", "terminal-question").contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"kind":"question","input_revision":1,"policy_revision":"hosted-user-question/1",
                                 "answers":[{"question_id":"q1","text":"Custom"}]}
                                """))
                .andExpect(status().isConflict());
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state()).isEqualTo(state);
    }

    @Test
    void aggregatesDirectChildActionsWithOwnerAndScopeBoundPagination() throws Exception {
        String tenant = tenant();
        String root = session(tenant);
        String child = session(tenant);
        String other = session(tenant);
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?", tenant, root);
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1, parent_session_id = ?, root_session_id = ?, parent_child_run_id = 'run-1', child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                root, root, tenant, child);
        long now = System.currentTimeMillis();
        ActionJournal own = new ActionJournal(journals, tenant, root, now, 9_007_199_254_740_991L);
        own.id = "command_approval_" + "d".repeat(48);
        own.options.put("requestId", own.id);
        own.change("requested", null);
        ActionJournal nested = new ActionJournal(journals, tenant, child, now + 1, 9_007_199_254_740_991L);
        nested.id = "command_approval_" + "e".repeat(48);
        nested.options.put("requestId", nested.id);
        nested.change("requested", null);
        action(tenant, other, now + 2, 9_007_199_254_740_991L);
        JsonNode first = read(auth(get("/v1/agents/sessions/" + root + "/actions")
                .param("include_children", "true").param("limit", "1"), tenant, "owner"));
        assertThat(first.path("data").get(0).path("id").asText()).isEqualTo(nested.id);
        assertThat(first.path("data").get(0).path("session_id").asText()).isEqualTo(child);
        String cursor = first.path("next_cursor").asText();
        JsonNode second = read(auth(get("/v1/agents/sessions/" + root + "/actions")
                .param("include_children", "true").param("cursor", cursor), tenant, "owner"));
        assertThat(second.path("data").get(0).path("id").asText()).isEqualTo(own.id);
        JsonNode legacy = read(auth(get("/v1/agents/sessions/" + root + "/actions"), tenant, "owner"));
        assertThat(legacy.path("data").size()).isEqualTo(1);
        mvc.perform(auth(get("/v1/agents/sessions/" + other + "/actions")
                        .param("include_children", "true").param("cursor", cursor), tenant, "owner"))
                .andExpect(status().isBadRequest());
        mvc.perform(auth(get("/v1/agents/sessions/" + root + "/actions")
                        .param("cursor", cursor), tenant, "owner"))
                .andExpect(status().isBadRequest());
        mvc.perform(auth(post(path(root, nested.id) + "/responses"), tenant, "owner")
                        .header("Idempotency-Key", "wrong-owner").contentType(MediaType.APPLICATION_JSON)
                        .content(response("allow")))
                .andExpect(status().isNotFound());
    }

    @Test
    void pagesMultipleChildActionsAcrossSessionAndActionTies() throws Exception {
        String tenant = tenant();
        String root = session(tenant);
        List<String> children = List.of(childSession(tenant, root), childSession(tenant, root))
                .stream().sorted(Comparator.reverseOrder()).toList();
        String lowId = "command_approval_" + "a".repeat(48);
        String highId = "command_approval_" + "b".repeat(48);
        List<String> expected = new ArrayList<>();
        for (String child : children) {
            ActionJournal low = new ActionJournal(journals, tenant, child, 100, 9_007_199_254_740_991L);
            low.id = lowId;
            low.options.put("requestId", low.id);
            low.change("requested", null);
            ActionJournal high = new ActionJournal(low, 100, 9_007_199_254_740_991L);
            high.id = highId;
            high.options.put("requestId", high.id);
            high.change("requested", null);
            expected.add(child + ":" + highId);
            expected.add(child + ":" + lowId);
        }
        ActionJournal own = action(tenant, root, 90, 9_007_199_254_740_991L);
        expected.add(root + ":" + own.id);
        for (int limit = 1; limit <= expected.size(); limit++) {
            List<String> actual = new ArrayList<>();
            String cursor = null;
            for (int offset = 0; offset < expected.size(); offset += limit) {
                var request = auth(get("/v1/agents/sessions/" + root + "/actions")
                        .param("include_children", "true").param("limit", Integer.toString(limit)), tenant, "owner");
                if (cursor != null) {
                    request.param("cursor", cursor);
                }
                JsonNode page = read(request);
                assertThat(page.path("data")).hasSize(Math.min(limit, expected.size() - offset));
                page.path("data").forEach(row -> actual.add(row.path("session_id").asText()
                        + ":" + row.path("id").asText()));
                boolean more = offset + limit < expected.size();
                assertThat(page.path("has_more").asBoolean()).isEqualTo(more);
                cursor = page.path("next_cursor").asText(null);
                if (more) {
                    assertThat(cursor).isNotBlank();
                } else {
                    assertThat(cursor).isNull();
                }
            }
            assertThat(actual).as("limit %d", limit).containsExactlyElementsOf(expected);
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {2, 4, 5})
    void authorizesEachDistinctChildOncePerRequestAndRejectsRevokedAccess(int limit) throws Exception {
        String tenant = tenant();
        String root = session(tenant);
        String first = childSession(tenant, root);
        String second = childSession(tenant, root);
        for (String child : List.of(first, second)) {
            long created = child.equals(first) ? 200 : 100;
            ActionJournal one = action(tenant, child, created, 9_007_199_254_740_991L);
            new ActionJournal(one, created, 9_007_199_254_740_991L).change("requested", null);
        }
        action(tenant, root, 50, 9_007_199_254_740_991L);
        var checked = mock(ManagedAgentService.class, delegatesTo(readableSessions));
        var service = new ManagedActionService(checked, actions, mock(ManagedExtensionRecordStore.class),
                mock(ActionResponseCoordinator.class), new RequestDigests(), Clock.systemUTC(), json);
        List<String> expected = List.of(first, first, second, second, root).subList(0, limit);
        var publicPage = service.listPublic(tenant, "owner", root, null, limit, true);
        assertThat(publicPage.data()).extracting(row -> row.path("session_id").asText())
                .containsExactlyElementsOf(expected);
        assertThat(publicPage.hasMore()).isEqualTo(limit < 5);
        for (String session : List.of(root, first, second)) {
            verify(checked).requireReadableSession(tenant, "owner", session);
        }
        var webPage = service.listWebShell(tenant, "owner", root, null, limit, true);
        assertThat(webPage.data()).extracting(row -> row.path("sessionId").asText())
                .containsExactlyElementsOf(expected);
        assertThat(webPage.hasMore()).isEqualTo(limit < 5);
        for (String session : List.of(root, first, second)) {
            verify(checked, times(2)).requireReadableSession(tenant, "owner", session);
        }
        assertThat(jdbc.update("UPDATE ma_session SET owner_only = TRUE, owner_actor_key = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                "other", tenant, second)).isEqualTo(1);
        // At limit 2 the unreadable child is the lookahead row, not a returned Action.
        assertThatThrownBy(() -> service.listPublic(tenant, "owner", root, null, limit, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                });
        for (String session : List.of(root, first, second)) {
            verify(checked, times(3)).requireReadableSession(tenant, "owner", session);
        }
        verifyNoMoreInteractions(checked);
        mvc.perform(auth(get("/v1/agents/sessions/" + root + "/actions")
                        .param("include_children", "true").param("limit", Integer.toString(limit)), tenant, "owner"))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.error.code").value("session_not_found"));
    }

    @Test
    void childCursorAndDirectEligibilityUseCanonicalSessionId() throws Exception {
        String tenant = tenant();
        String root = session(tenant);
        String child = childSession(tenant, root);
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/1'"
                + " WHERE tenant_id=? AND session_id IN (?,?)", tenant, root, child);
        var rootAction = new ActionJournal(journals, tenant, root, 200, 9_007_199_254_740_991L)
                .withInput(inputBytes(root, "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"notes.md\",\"content\":\"hello\"}}"));
        rootAction.change("requested", null);
        action(tenant, child, 100, 9_007_199_254_740_991L);
        String requested = root + " ";
        var checked = mock(ManagedAgentService.class, delegatesTo(readableSessions));
        var service = new ManagedActionService(checked, actions, records,
                mock(ActionResponseCoordinator.class), new RequestDigests(), Clock.systemUTC(), json);
        doReturn(readableSessions.requireReadableSession(tenant, "owner", root))
                .when(checked).requireReadableSession(tenant, "owner", requested);
        assertThat(service.get(tenant, "owner", requested, rootAction.id, true)
                        .path("inboxResponseEligible").asBoolean()).isTrue();
        var first = service.listWebShell(tenant, "owner", requested, null, 1, true);
        assertThat(first.data()).extracting(row -> row.path("sessionId").asText()).containsExactly(root);
        assertThat(first.data().get(0).path("inboxResponseEligible").asBoolean()).isTrue();
        var second = service.listWebShell(tenant, "owner", requested, first.nextCursor(), 1, true);
        assertThat(second.data()).extracting(row -> row.path("sessionId").asText()).containsExactly(child);
        assertThat(second.data().get(0).path("inboxResponseEligible").asBoolean()).isFalse();
    }

    @Test
    void childAggregationDoesNotJoinActionsFromAnotherScope() throws Exception {
        String tenant = tenant();
        String root = session(tenant);
        String child = childSession(tenant, root);
        String other = session(tenant);
        ActionJournal own = action(tenant, root, 100, 9_007_199_254_740_991L);
        ActionJournal nested = action(tenant, child, 200, 9_007_199_254_740_991L);
        action(tenant, other, 300, 9_007_199_254_740_991L);
        for (String session : List.of(root, child, other)) {
            assertThat(jdbc.queryForObject("SELECT session_id FROM ma_session"
                            + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                    .isEqualTo(session);
        }
        assertThat(actions.listWithChildren(tenant, root, null, null, null, 10))
                .extracting(row -> row.sessionId() + ":" + row.action().id())
                .containsExactly(child + ":" + nested.id, root + ":" + own.id);
        JsonNode page = read(auth(get("/v1/agents/sessions/" + root + "/actions")
                .param("include_children", "true"), tenant, "owner"));
        assertThat(page.path("data")).extracting(row -> row.path("session_id").asText()
                        + ":" + row.path("id").asText())
                .containsExactly(child + ":" + nested.id, root + ":" + own.id);
        assertThat(page.path("has_more").asBoolean()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"web_fetch", "read_file", "write_file", "edit", "run_shell_command", "record_artifact",
            "todo_write", "loop_wakeup", "cron_create", "cron_list", "cron_delete", "context_search", "context_remember", "context_get", "context_forget",
            "team_create", "task_create", "task_update", "workflow", "wait_sub_sessions",
            "request_shutdown", "exit_plan_mode", "team_plan_approval"})
    void previewsExactInputOnPublicAndWebShellListsAndDetails(String tool) throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        String arguments = switch (tool) {
            case "web_fetch" -> "{ \"url\" : \"https://example.com/docs\", \"prompt\" : \"Summarize\" }";
            case "read_file" -> "{ \"file_path\" : \"notes.md\", \"offset\" : 1e2 }";
            case "write_file" -> "{ \"file_path\" : \"notes.md\", \"content\" : \"\\u4e2d\\n\" }";
            case "edit" -> "{ \"file_path\" : \"notes.md\", \"old_string\" : \"a\", \"new_string\" : \"b\" }";
            case "run_shell_command" -> "{ \"command\" : \"printf 'text'\" }";
            case "record_artifact" -> "{ \"title\" : \"PR 42\", \"kind\" : \"link\", \"url\" : \"https://example.com/pr/42\" }";
            // #15076: the task list is the only preview this profile adds.
            case "todo_write" -> "{ \"todos\" : [ { \"id\" : \"1\", \"content\" : \"audit\", \"status\" : \"pending\" } ] }";
            case "loop_wakeup" -> "{ \"delaySeconds\" : 60, \"prompt\" : \"/loop tick\" }";
            case "cron_create" -> "{ \"cron\" : \"*/5 * * * *\", \"prompt\" : \"/loop tick\", \"recurring\" : true }";
            case "cron_list" -> "{}";
            case "cron_delete" -> "{ \"id\" : \"loop:wakeup-1\" }";
            case "context_search" -> "{ \"query\" : \"preferences\" }";
            case "context_remember" -> "{ \"content\" : \"Prefer concise answers\" }";
            case "context_get" -> "{ \"memoryId\" : \"memory-1\" }";
            case "context_forget" -> "{ \"memoryId\" : \"memory-1\", \"expectedContent\" : \"Prefer concise answers\" }";
            case "team_create" -> "{ \"team_name\" : \"review\" }";
            case "task_create" -> "{ \"subject\" : \"Audit\", \"description\" : \"the diff\" }";
            case "task_update" -> "{ \"taskId\" : \"1\", \"status\" : \"in_progress\", \"owner\" : \"alice\" }";
            case "workflow" -> "{ \"script\" : \"return 1;\" }";
            case "wait_sub_sessions" -> "{ \"taskId\" : \"task_" + "a".repeat(64) + "\", \"timeoutMs\" : 800 }";
            case "request_shutdown" -> "{ \"to\" : \"alice\" }";
            case "exit_plan_mode" -> "{ \"plan\" : \"Read then edit\" }";
            case "team_plan_approval" -> "{ \"request_id\" : \"cmd_plan\", \"decision\" : \"approve\" }";
            default -> throw new AssertionError(tool);
        };
        String payload = " { \"toolName\" : \"" + tool + "\", \"input\" : " + arguments + " } ";
        ActionJournal journal = inputJournal(tenant, session, payload);
        journal.options.put("toolName", tool);
        journal.change("requested", null);
        for (JsonNode view : inputViews(tenant, session, journal.id)) {
            boolean web = view.has("actionId");
            JsonNode preview = view.path(web ? "inputPreview" : "input_preview");
            assertThat(preview.path("text").asText()).isEqualTo(payload);
            assertThat(preview.path("truncated").asBoolean()).isFalse();
            assertThat(preview.path(web ? "byteLength" : "byte_length").asLong())
                    .isEqualTo(payload.getBytes(StandardCharsets.UTF_8).length);
        }
        mvc.perform(auth(get(path(session, journal.id)), tenant(), "owner"))
                .andExpect(status().isNotFound());
    }

    @Test
    void previewLeavesOutTheHostShellEnvironment() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal = inputJournal(tenant, session, "{\"toolName\":\"run_shell_command\",\"input\":"
                + "{\"command\":\"printenv\",\"managedEnvironment\":{\"PROJECT_ID\":\"private\"}}}");
        journal.options.put("toolName", "run_shell_command");
        journal.change("requested", null);
        assertPreview(tenant, session, journal.id,
                "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printenv\"}}");

        // The !{...} step of an extension command saves its input without a wrapper.
        String other = session(tenant);
        ActionJournal step = new ActionJournal(journals, tenant, other, 100, 9007199254740991L)
                .withInput("{\"command\":\"printenv\",\"managedEnvironment\":{\"PROJECT_ID\":\"private\"}}"
                        .getBytes(StandardCharsets.UTF_8));
        step.options.put("toolName", "run_shell_command");
        step.change("requested", null);
        ObjectNode ref = (ObjectNode) step.options.path("inputRef");
        ref.put("kind", "managed-extension-command-input");
        corruptOptions(tenant, other, step);
        jdbc.update("UPDATE ma_resource SET kind = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                ref.path("kind").asText(), tenant, other, ref.path("resourceId").asText());
        assertPreview(tenant, other, step.id, "{\"command\":\"printenv\"}");
    }

    private void assertPreview(String tenant, String session, String id, String visible) throws Exception {
        for (JsonNode view : inputViews(tenant, session, id)) {
            boolean web = view.has("actionId");
            JsonNode preview = view.path(web ? "inputPreview" : "input_preview");
            assertThat(preview.path("text").asText()).isEqualTo(visible);
            assertThat(preview.path(web ? "byteLength" : "byte_length").asInt()).isEqualTo(visible.length());
        }
    }

    @Test
    void previewsOnlyTheArgumentsOfTheMcpOperationBoundToTheActionAlias() throws Exception {
        String alias = "mcp_972792a18f81d1657032366472aa818b";
        for (int generation : List.of(4, 5)) {
            String tenant = tenant();
            String session = session(tenant);
            ObjectNode payload = json.createObjectNode().put("toolName", "managed_mcp_call");
            ObjectNode input = payload.putObject("input").put("kind", "mcp-invoke").put("serverId", "suite:echo")
                    .put("serverRevision", 2).put("configRevision", 1).put("catalogRevision", 3).put("connectionGeneration", generation);
            input.putObject("sessionKey").put("tenantId", tenant).put("sessionId", session).put("workspaceId", "private-workspace");
            input.putObject("grant").put("ownerId", "private-owner").put("token", "private-token");
            input.putObject("request").put("kind", "tool_call").put("name", "ping").putObject("arguments").put("message", "hello");
            ActionJournal journal = inputJournal(tenant, session, payload.toString());
            journal.options.put("toolName", alias);
            journal.change("requested", null);
            if (generation != 4) {
                assertNoInputPreview(tenant, session, journal.id);
                continue;
            }
            for (JsonNode view : inputViews(tenant, session, journal.id)) {
                String preview = view.path(view.has("actionId") ? "inputPreview" : "input_preview").path("text").asText();
                assertThat(json.readTree(preview)).isEqualTo(json.readTree("""
                        {"toolName":"managed_mcp_call","input":{"serverId":"suite:echo","operation":"ping","arguments":{"message":"hello"}}}
                        """));
            }
        }
    }

    @Test
    void boundsInputByUtf8BytesWithoutSplittingCodePoints() throws Exception {
        String prefix = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"notes.md\",\"content\":\"";
        String suffix = "\"}}";
        for (String boundary : List.of("exact", "ascii-over", "multibyte")) {
            String tenant = tenant();
            String session = session(tenant);
            boolean multibyte = "multibyte".equals(boundary);
            int length = "ascii-over".equals(boundary) ? 8193 : 8192;
            int prefixBytes = multibyte ? 8191 : 8192;
            String payload = multibyte
                    ? prefix + "a".repeat(8191 - prefix.length()) + "😀tail" + suffix
                    : prefix + "a".repeat(length - prefix.length() - suffix.length()) + suffix;
            ActionJournal journal = inputAction(tenant, session, payload);
            jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/1' WHERE tenant_id=? AND session_id=?", tenant, session);
            for (JsonNode view : inputViews(tenant, session, journal.id)) {
                boolean web = view.has("actionId");
                assertThat(view.has("inboxResponseEligible")).isEqualTo(web);
                assertThat(view.path("inboxResponseEligible").asBoolean()).isEqualTo(web && "exact".equals(boundary));
                JsonNode preview = view.path(web ? "inputPreview" : "input_preview");
                String text = preview.path("text").asText();
                assertThat(text).isEqualTo(payload.substring(0, prefixBytes));
                assertThat(text.getBytes(StandardCharsets.UTF_8).length)
                        .isEqualTo(prefixBytes);
                assertThat(preview.path("truncated").asBoolean())
                        .isEqualTo(!"exact".equals(boundary));
                assertThat(preview.path(web ? "byteLength" : "byte_length").asLong())
                        .isEqualTo(payload.getBytes(StandardCharsets.UTF_8).length);
            }
        }
    }

    @Test
    void missingInvalidAndCorruptInputNeverFailsTheActionRead() throws Exception {
        for (String fault : List.of("missing", "null", "scalar", "shape", "kind", "version", "length", "digest",
                "corrupt", "unreferenced", "null-bytes")) {
            String tenant = tenant();
            String session = session(tenant);
            ActionJournal journal = inputJournal(tenant, session, "{\"toolName\":\"write_file\",\"input\":{}}");
            ObjectNode ref = (ObjectNode) journal.options.path("inputRef");
            String resourceId = ref.path("resourceId").asText();
            journal.change("requested", null);
            switch (fault) {
                case "missing" -> ref.put("resourceId", "missing-input");
                case "null" -> journal.options.putNull("inputRef");
                case "scalar" -> journal.options.put("inputRef", 1);
                case "shape" -> ref.remove("digest");
                case "kind" -> ref.put("kind", "managed-action-options");
                case "version" -> ref.put("schemaVersion", 2);
                case "length" -> ref.put("byteLength", 1);
                case "digest" -> ref.put("digest", "0".repeat(64));
            }
            if ("corrupt".equals(fault)) {
                jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                        new byte[] {1}, tenant, session, resourceId);
            } else if ("null-bytes".equals(fault)) {
                // The damage shape the other two arms miss: the row is still
                // committed and REFERENCED, but its bytes are gone.
                jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                        tenant, session, resourceId);
            } else if ("unreferenced".equals(fault)) {
                jdbc.update("UPDATE ma_resource SET state = 'UNREFERENCED'"
                                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                        tenant, session, resourceId);
            } else {
                corruptOptions(tenant, session, journal);
            }
            logged.list.clear();
            assertNoInputPreview(tenant, session, journal.id);
            if (List.of("missing", "digest", "corrupt", "unreferenced", "null-bytes").contains(fault)) {
                // Omitting the preview is deliberate; its cause must still be
                // greppable, and must never carry the stored payload.
                assertThat(logged.list).anySatisfy(event ->
                        assertThat(event.getFormattedMessage()).contains(journal.id));
                assertThat(logged.list).allSatisfy(event ->
                        assertThat(event.getFormattedMessage()).doesNotContain("toolName"));
            }
        }
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal plain = action(tenant, session, 100, 1000);
        logged.list.clear();
        inputViews(tenant, session, plain.id);
        // A version 1 Action stops at the eligibility gate and must not warn.
        assertThat(logged.list).isEmpty();
    }

    @Test
    void refusesCrossSessionAndCrossTenantInputReferences() throws Exception {
        for (boolean otherTenant : List.of(false, true)) {
            String tenant = tenant();
            String session = session(tenant);
            String foreignTenant = otherTenant ? tenant() : tenant;
            String foreignSession = session(foreignTenant);
            ActionJournal foreign = new ActionJournal(journals, foreignTenant, foreignSession, 100, 1000)
                    .withInput(inputBytes(session, "{\"toolName\":\"write_file\",\"input\":{\"content\":\"foreign secret\"}}"));
            foreign.change("requested", null);
            ActionJournal local = new ActionJournal(journals, tenant, session, 100, 1000);
            local.options.put("v", 3);
            local.options.set("inputRef", foreign.options.path("inputRef").deepCopy());
            assertThatThrownBy(() -> local.change("requested", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo("managed_session_resource_missing"));
            assertThat(actions.find(tenant, session, local.id)).isEmpty();
            ActionJournal committed = new ActionJournal(local, 100, 1000)
                    .withInput(inputBytes(session, "{\"toolName\":\"write_file\",\"input\":{\"content\":\"local input\"}}"));
            committed.change("requested", null);
            committed.options.set("inputRef", foreign.options.path("inputRef").deepCopy());
            corruptOptions(tenant, session, committed);
            assertNoInputPreview(tenant, session, committed.id);
        }
    }

    @Test
    void omitsMalformedPayloadsAndInternalMcpInputs() throws Exception {
        for (String fault : List.of("session", "runtime", "extra", "json", "duplicate", "tool",
                "scalar", "mcp", "utf8", "empty", "surrogate", "payloadField", "blankRuntime")) {
            String tenant = tenant();
            String session = session(tenant);
            ObjectNode wrapper = (ObjectNode) json.readTree(inputBytes(session, "{\"toolName\":\"write_file\",\"input\":{}}"));
            switch (fault) {
                case "session" -> wrapper.put("harnessSessionId", "other-session");
                case "runtime" -> wrapper.put("runtimeSessionId", 1);
                case "extra" -> wrapper.put("extra", "not part of the wrapper");
                case "json" -> wrapper.put("payloadJson", "{broken");
                case "duplicate" -> wrapper.put("payloadJson", "{\"toolName\":\"write_file\",\"toolName\":\"edit\",\"input\":{}}");
                case "tool" -> wrapper.put("payloadJson", "{\"toolName\":\"edit\",\"input\":{}}");
                case "scalar" -> wrapper.put("payloadJson", "{\"toolName\":\"write_file\",\"input\":\"not an object\"}");
                case "mcp" -> wrapper.put("payloadJson", "{\"toolName\":\"managed_mcp_call\",\"input\":{\"grant\":\"internal authorization\"}}");
                // The two guards no other arm reaches: a producer-added payload field, and a
                // blank (not merely non-textual) runtimeSessionId.
                case "payloadField" -> wrapper.put(
                        "payloadJson", "{\"toolName\":\"write_file\",\"input\":{},\"grant\":\"internal authorization\"}");
                case "blankRuntime" -> wrapper.put("runtimeSessionId", "");
            }
            byte[] bytes = json.writeValueAsBytes(wrapper);
            if ("empty".equals(fault)) {
                bytes = new byte[] {32};
            } else if ("utf8".equals(fault)) {
                int offset = new String(bytes, StandardCharsets.UTF_8).indexOf("runtime-actions");
                bytes[offset] = (byte) 0xff;
            } else if ("surrogate".equals(fault)) {
                // The escape has to sit in the wrapper bytes, so that readJson
                // decodes it into an unpaired surrogate inside payloadJson: the
                // wrapper stays valid UTF-8 while the payload text no longer
                // round-trips through it, which is what the reader must reject.
                bytes = ("{\"harnessSessionId\":\"" + session + "\",\"runtimeSessionId\":\"runtime-actions\","
                                + "\"payloadJson\":\"{\\\"toolName\\\":\\\"write_file\\\","
                                + "\\\"input\\\":{\\\"content\\\":\\\"\\uD800\\\"}}\"}")
                        .getBytes(StandardCharsets.UTF_8);
            }
            ActionJournal journal = new ActionJournal(journals, tenant, session, 100, 1000).withInput(bytes);
            if ("mcp".equals(fault)) {
                journal.options.put("toolName", "managed_mcp_call");
            }
            journal.change("requested", null);
            assertNoInputPreview(tenant, session, journal.id);
        }
    }

    @Test
    void stillRejectsUnknownOptionsVersionsAndFields() throws Exception {
        for (String fault : List.of("oldExtra", "missingRef", "version", "extra", "danglingRef",
                "nullRef", "scalarRef", "missingRefField", "extraRefField", "refKind", "refVersion",
                "refLength", "refDigest")) {
            String tenant = tenant();
            String session = session(tenant);
            ActionJournal journal = new ActionJournal(journals, tenant, session, 100, 1000);
            switch (fault) {
                case "oldExtra" -> journal.options.putNull("inputRef");
                case "missingRef" -> journal.options.put("v", 2);
                case "version" -> journal.options.put("v", 5);
                case "extra" -> {
                    journal.withInput(inputBytes(session, "{\"toolName\":\"write_file\",\"input\":{}}"));
                    journal.options.put("extra", true);
                }
                default -> {
                    journal.withInput(inputBytes(session, "{\"toolName\":\"write_file\",\"input\":{}}"));
                    ObjectNode ref = (ObjectNode) journal.options.path("inputRef");
                    switch (fault) {
                        case "danglingRef" -> ref.put("resourceId", "missing-input");
                        case "nullRef" -> journal.options.putNull("inputRef");
                        case "scalarRef" -> journal.options.put("inputRef", 1);
                        case "missingRefField" -> ref.remove("digest");
                        case "extraRefField" -> ref.put("extra", true);
                        case "refKind" -> ref.put("kind", "managed-action-options");
                        case "refVersion" -> ref.put("schemaVersion", 2);
                        case "refLength" -> ref.put("byteLength", 1);
                        case "refDigest" -> ref.put("digest", "0".repeat(64));
                        default -> throw new AssertionError(fault);
                    }
                }
            }
            assertThatThrownBy(() -> journal.change("requested", null), "invalid inputRef (%s)", fault)
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo("danglingRef".equals(fault)
                                    ? "managed_session_resource_missing" : "managed_session_action_rejected"));
            assertThat(actions.find(tenant, session, journal.id)).isEmpty();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny"})
    void answersV2WithTheExistingPolicyAndKeepsTerminalDetail(String option) throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal = inputAction(tenant, session, "{\"toolName\":\"write_file\",\"input\":{}}");
        responses.put(journal.id, call -> {
            journal.change("decided", call.getArgument(3));
            return null;
        });
        JsonNode operation = readAccepted(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                .header("Idempotency-Key", "v2-answer")
                .contentType(MediaType.APPLICATION_JSON).content(response(option)));
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(
                sessions.findOperation(tenant, session, operation.path("id").asText()).orElseThrow().state())
                .isEqualTo("COMPLETED"));
        JsonNode terminal = read(auth(get(path(session, journal.id)), tenant, "owner"));
        assertThat(terminal.path("state").asText()).isEqualTo("decided");
        assertThat(terminal.has("input_preview")).isFalse();
        assertThat(terminal.path("decision_receipt_id").asText()).startsWith("decision_");
        assertThat(OpenApiContract.load().validate("/components/schemas/PublicAction", terminal)).isEmpty();
    }

    @Test
    void refusesNewActionResponsesAtTheHttpBoundaryDuringMigration() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal = action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        String storage = "storage-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, ?, 'workspace', ?, ?, 'ACTIVE')",
                tenant, storage, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "owner".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_session SET workspace_storage_id = ?, workspace_id = 'workspace',"
                + " workspace_generation = 1, cwd_relative = '.', context_config_ref = ?, context_revision = 1,"
                + " workspace_config_ref = ?, workspace_policy_ref = ? WHERE tenant_id = ? AND session_id = ?",
                storage, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF, tenant, session);
        new JdbcRuntimeBindingRepository(jdbc.getDataSource(), new AesGcmSecretProtector("test", new byte[32]))
                .requestStorageFence(tenant, storage, UUID.randomUUID().toString());
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                .header("Idempotency-Key", "fenced-answer").contentType(MediaType.APPLICATION_JSON)
                .content(response("allow")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"))
                .andExpect(jsonPath("$.error.retryable").value(false));
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state()).isEqualTo("requested");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session)).isZero();
        jdbc.update("DELETE FROM ma_storage WHERE tenant_id = ? AND storage_id = ?", tenant, storage);
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                .header("Idempotency-Key", "fenced-answer").contentType(MediaType.APPLICATION_JSON)
                .content(response("allow"))).andExpect(status().isAccepted());
    }

    @Test
    void rejectsMalformedActionJournalWithoutProjectingIt() throws Exception {
        for (String field :
                java.util.List.of(
                        "version", "revision", "unsafeRevision", "refVersion", "refLength")) {
            String tenant = tenant();
            String session = session(tenant);
            ActionJournal action = new ActionJournal(journals, tenant, session, 100, 1000);
            ObjectNode request = json.valueToTree(action.request("requested", null));
            String records =
                    new String(
                            Base64.getDecoder().decode(request.path("recordBytesBase64").asText()),
                            java.nio.charset.StandardCharsets.UTF_8);
            String[] lines = records.split("\n");
            ObjectNode record = (ObjectNode) json.readTree(lines[0]);
            ObjectNode event = (ObjectNode) record.path("managedSession");
            ObjectNode payload = (ObjectNode) event.path("payload");
            switch (field) {
                case "version" -> event.put("v", 1.9);
                case "revision" -> payload.put("inputRevision", "1");
                case "unsafeRevision" -> payload.put("inputRevision", 9007199254740992L);
                case "refVersion" ->
                        ((ObjectNode) payload.path("optionsRef")).put("schemaVersion", 2);
                case "refLength" -> ((ObjectNode) payload.path("optionsRef")).put("byteLength", 1);
                default -> throw new AssertionError(field);
            }
            String changed = record + "\n" + lines[1] + "\n";
            request.put(
                    "recordBytesBase64",
                    Base64.getEncoder()
                            .encodeToString(
                                    changed.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            request.put("recordDigest", ExtensionRecordJournal.sha256(changed));
            CommitTransactionRequest invalid =
                    json.treeToValue(request, CommitTransactionRequest.class);
            // The journal itself now owns event-envelope validation, so an
            // envelope that is not a well-formed event is refused before
            // the Action store reads it.
            String expected =
                    "version".equals(field)
                            ? "managed_session_extension_record_rejected"
                            : "managed_session_action_rejected";
            assertThatThrownBy(
                            () ->
                                    journals.commit(
                                            tenant,
                                            session,
                                            "extension-writer-token-0123456789",
                                            invalid))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo(expected));
            assertThat(actions.find(tenant, session, action.id)).isEmpty();
        }
    }

    @Test
    void rejectsDecisionThatDoesNotMatchOriginalAction() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal = action(tenant, session, 100, 1000);
        for (ObjectNode response :
                java.util.List.of(
                        json.createObjectNode()
                                .put("optionId", "other")
                                .put("inputRevision", 1)
                                .put("policyRevision", "hosted-tool-approval/1"),
                        json.createObjectNode()
                                .put("optionId", "allow")
                                .put("inputRevision", 2)
                                .put("policyRevision", "hosted-tool-approval/1"),
                        json.createObjectNode()
                                .put("optionId", "allow")
                                .put("inputRevision", 1)
                                .put("policyRevision", "hosted-tool-approval/2"))) {
            assertThatThrownBy(() -> journal.change("decided", response))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error ->
                                    assertThat(error.getCode())
                                            .isEqualTo("managed_session_action_rejected"));
            assertThat(actions.find(tenant, session, journal.id).orElseThrow().state())
                    .isEqualTo("requested");
        }
    }

    @Test
    void projectsBothSurfacesPagesRequestedAndKeepsTerminalDetail() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal first = action(tenant, session, 100, 1000);
        first.change("expired", null);
        ActionJournal second = new ActionJournal(first, 200, 9007199254740991L);
        second.id = "command_approval_" + "b".repeat(48);
        second.options.put("requestId", second.id);
        second.change("requested", null);
        JsonNode publicView = read(auth(get(path(session, second.id)), tenant, "owner"));
        assertThat(OpenApiContract.load().validate("/components/schemas/PublicAction", publicView))
                .isEmpty();
        assertThat(publicView.path("function_call_id").asText()).isEqualTo("call-actions");
        assertThat(publicView.path("tool_name").asText()).isEqualTo("write_file");
        assertThat(publicView.has("input_preview")).isFalse();
        JsonNode web =
                read(
                        auth(post("/api/agent/web-shell/v1/actions/get"), tenant, "owner")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        json.writeValueAsString(
                                                Map.of(
                                                        "sessionId",
                                                        session,
                                                        "actionId",
                                                        second.id))));
        assertThat(OpenApiContract.load().validate("/components/schemas/WebShellAction", web))
                .isEmpty();
        assertThat(web.path("inputRevision").asLong()).isEqualTo(1);
        assertThat(web.has("inputPreview")).isFalse();
        mvc.perform(auth(get("/v1/agents/sessions/{session}/actions", session), tenant, "owner"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1));
        ActionJournal third = new ActionJournal(second, 200, 9007199254740991L);
        third.id = "command_approval_" + "c".repeat(48);
        third.options.put("requestId", third.id);
        third.change("requested", null);
        String greatest = second.id.compareTo(third.id) > 0 ? second.id : third.id;
        String smallest = greatest.equals(second.id) ? third.id : second.id;
        JsonNode firstPage =
                read(
                        auth(get("/v1/agents/sessions/{session}/actions", session), tenant, "owner")
                                .param("limit", "1"));
        assertThat(firstPage.path("data").get(0).path("id").asText()).isEqualTo(greatest);
        assertThat(firstPage.path("has_more").asBoolean()).isTrue();
        JsonNode nextPage =
                read(
                        auth(post("/api/agent/web-shell/v1/actions/query"), tenant, "owner")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        json.writeValueAsString(
                                                Map.of(
                                                        "sessionId",
                                                        session,
                                                        "cursor",
                                                        firstPage.path("next_cursor").asText(),
                                                        "limit",
                                                        1))));
        assertThat(nextPage.path("data").get(0).path("actionId").asText()).isEqualTo(smallest);
        assertThat(nextPage.path("hasMore").asBoolean()).isFalse();
        mvc.perform(auth(get(path(session, first.id)), tenant, "owner"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("expired"));
        mvc.perform(auth(get(path(session, first.id)), tenant(), "owner"))
                .andExpect(status().isNotFound());
        mvc.perform(
                        auth(get("/v1/agents/sessions/{session}/actions", session), tenant, "owner")
                                .param("cursor", "garbage"))
                .andExpect(status().isBadRequest());
        mvc.perform(
                        auth(get("/v1/agents/sessions/{session}/actions", session), tenant, "owner")
                                .param("limit", "101"))
                .andExpect(status().isBadRequest());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void ownerResponseReplaysAcrossSurfacesAndUsesCommittedDecisionAfterLostAnswer(boolean shell)
            throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        if (shell) {
            assertThat(store.workspaceFilesEnabled()).isTrue();
            assertThat(store.workspaceShellEnabled()).isFalse();
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace-actions', 1, 'storage', 'workspace', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            for (String actor : List.of("owner", "other")) {
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace-actions', ?, 'OPERATOR')", tenant, actor.getBytes(StandardCharsets.UTF_8));
            }
            jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage', workspace_id = 'workspace-actions',"
                    + " workspace_generation = 1, cwd_relative = '.', context_config_ref = ?, context_revision = 1,"
                    + " workspace_config_ref = ?, workspace_policy_ref = ?, tool_profile = 'hosted-workspace-shell/1', approval_mode = 'default'"
                    + " WHERE tenant_id = ? AND session_id = ?", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF, tenant, session);
            assertThat(store.requireSession(tenant, session).toolProfile()).isEqualTo("hosted-workspace-shell/1");
            assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
        }
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        if (shell) {
            String query = "/api/agent/web-shell/v1/sessions/query";
            JsonNode owner = read(auth(post(query), tenant, "owner").contentType(MediaType.APPLICATION_JSON).content("{}"));
            assertThat(owner.at("/data/0/sessionId").asText()).isEqualTo(session);
            assertThat(owner.at("/data/0/pendingApproval").booleanValue()).isTrue();
            assertThat(owner.at("/data/0/pendingQuestion").asText()).isEqualTo("false");
            assertThat(owner.toString()).doesNotContain(journal.id, "options_json", "call-actions");
            JsonNode other = read(auth(post(query), tenant, "other").contentType(MediaType.APPLICATION_JSON).content("{}"));
            assertThat(other.at("/data/0/sessionId").asText()).isEqualTo(session);
            assertThat(other.toString()).doesNotContain("pendingApproval", "pendingQuestion", journal.id);
        }
        AtomicInteger delivered = new AtomicInteger();
        responses.put(
                journal.id,
                call -> {
                    delivered.incrementAndGet();
                    journal.change("decided", call.getArgument(3));
                    throw WorkspaceExecutionStore.unavailable();
                });
        mvc.perform(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "other")
                                .header("Idempotency-Key", "answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("action_forbidden"));
        JsonNode admitted =
                readAccepted(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")));
        assertThat(
                        OpenApiContract.load()
                                .validate("/components/schemas/PublicCommandOperation", admitted))
                .isEmpty();
        String op = admitted.path("id").asText();
        await().atMost(Duration.ofSeconds(5))
                .untilAsserted(
                        () ->
                                assertThat(
                                                sessions.findOperation(tenant, session, op)
                                                        .orElseThrow()
                                                        .state())
                                        .isEqualTo("COMPLETED"));
        JsonNode result =
                read(
                        auth(
                                get("/v1/agents/sessions/{session}/operations/{op}", session, op),
                                tenant,
                                "owner"));
        assertThat(
                        OpenApiContract.load()
                                .validate("/components/schemas/PublicCommandOperation", result))
                .isEmpty();
        assertThat(result.at("/action_resolution/outcome").asText()).isEqualTo("decided");
        var decision = actions.find(tenant, session, journal.id).orElseThrow();
        assertThat(decision.state()).isEqualTo("decided");
        assertThat(decision.decisionReceiptId()).isEqualTo(result.at("/action_resolution/decision_receipt_id").asText());
        assertThat(result.at("/action_resolution/decision_receipt_id").asText())
                .startsWith("decision_");
        JsonNode replay =
                readAccepted(
                        auth(post("/api/agent/web-shell/v1/actions/respond"), tenant, "owner")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(webResponse(session, journal.id, "answer", "allow")));
        assertThat(
                        OpenApiContract.load()
                                .validate("/components/schemas/WebShellCommandOperation", replay))
                .isEmpty();
        assertThat(replay.path("operationId").asText()).isEqualTo(op);
        assertThat(replay.path("replayed").asBoolean()).isTrue();
        assertThat(delivered.get()).isEqualTo(1);
        mvc.perform(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("deny")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
        mvc.perform(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "new-answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("deny")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("action_already_resolved"));
        assertThat(sessions.requireSession(tenant, session).status()).isEqualTo("ACTIVE");
    }

    @Test
    void webShellRequestIdValidationAndRetryWaitForAuthority() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        AtomicInteger attempts = new AtomicInteger();
        responses.put(
                journal.id,
                call -> {
                    if (attempts.incrementAndGet() == 1) {
                        throw new IllegalStateException("temporarily unavailable");
                    }
                    journal.change("decided", call.getArgument(3));
                    return null;
                });
        var result =
                mvc.perform(
                                auth(
                                                post("/api/agent/web-shell/v1/actions/respond"),
                                                tenant,
                                                "owner")
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content(
                                                webResponse(
                                                        session, journal.id, "web-answer", "deny")))
                        .andExpect(status().isAccepted())
                        .andExpect(
                                org.springframework.test.web.servlet.result.MockMvcResultMatchers
                                        .header()
                                        .string("X-Request-Id", "trace-action"))
                        .andReturn();
        String op =
                json.readTree(result.getResponse().getContentAsString())
                        .path("operationId")
                        .asText();
        await().atMost(Duration.ofSeconds(5))
                .untilAsserted(
                        () ->
                                assertThat(
                                                sessions.findOperation(tenant, session, op)
                                                        .orElseThrow()
                                                        .state())
                                        .isEqualTo("COMPLETED"));
        assertThat(attempts.get()).isEqualTo(2);
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state())
                .isEqualTo("decided");
        String another = session(tenant);
        ActionJournal expired = action(tenant, another, 1, 2);
        mvc.perform(
                        auth(post(path(another, expired.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "late")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("action_expired"));
        mvc.perform(
                        auth(post(path(another, expired.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "wrong")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("other")))
                .andExpect(status().isBadRequest());
    }

    @ParameterizedTest
    @ValueSource(strings = {"permanent", "retryable", "other-code"})
    void workspaceAdmissionFailureFollowsRetryability(String failure) throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        AtomicInteger attempts = new AtomicInteger();
        boolean terminal = "permanent".equals(failure);
        responses.put(journal.id, call -> {
            if (attempts.incrementAndGet() == 1) {
                throw switch (failure) {
                    case "permanent" -> WorkspaceExecutionStore.unavailable();
                    case "retryable" -> WorkspaceExecutionStore.unavailableTransient(
                            new IllegalStateException("temporary authority failure"));
                    default -> new RuntimeBrokerException(409, "runtime_unavailable",
                            "Runtime authority is unavailable.", false);
                };
            }
            journal.change("decided", call.getArgument(3));
            return null;
        });
        try {
            JsonNode admitted = readAccepted(
                    auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                            .header("Idempotency-Key", "workspace-refusal")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(response("allow")));
            String op = admitted.path("id").asText();
            await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                    assertThat(sessions.findOperation(tenant, session, op).orElseThrow().state())
                            .isEqualTo(terminal ? "FAILED" : "COMPLETED"));
            assertThat(attempts.get()).isEqualTo(terminal ? 1 : 2);
            assertThat(actions.find(tenant, session, journal.id).orElseThrow().state())
                    .isEqualTo(terminal ? "requested" : "decided");
            assertThat(actions.response(tenant, session, op).errorCode())
                    .isEqualTo(terminal ? "workspace_unavailable" : null);
            JsonNode result = read(auth(
                    get("/v1/agents/sessions/{session}/operations/{op}", session, op), tenant, "owner"));
            assertThat(result.path("status").asText()).isEqualTo(terminal ? "failed" : "completed");
            if (terminal) {
                assertThat(result.path("failure_code").asText()).isEqualTo("workspace_unavailable");
                assertThat(result.has("action_resolution")).isFalse();
            }
            assertThat(OpenApiContract.load()
                    .validate("/components/schemas/PublicCommandOperation", result)).isEmpty();
            JsonNode web = read(auth(post("/api/agent/web-shell/v1/operations/query"), tenant, "owner")
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(json.writeValueAsString(Map.of("sessionId", session, "operationId", op))));
            assertThat(web.path("status").asText()).isEqualTo(terminal ? "failed" : "completed");
            if (terminal) {
                assertThat(web.path("failureCode").asText()).isEqualTo("workspace_unavailable");
                assertThat(web.has("actionResolution")).isFalse();
            }
            assertThat(OpenApiContract.load()
                    .validate("/components/schemas/WebShellCommandOperation", web)).isEmpty();
        } finally {
            responses.remove(journal.id);
        }
    }

    @Test
    void recoveryBlockedResponsesStayRunningUntilJournalProvesTheOutcome() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        long expiry = System.currentTimeMillis() + 1500;
        ActionJournal journal = action(tenant, session, System.currentTimeMillis(), expiry);
        AtomicInteger attempts = new AtomicInteger();
        responses.put(
                journal.id,
                call -> {
                    attempts.incrementAndGet();
                    throw new IllegalStateException("recovery blocked");
                });
        JsonNode admitted =
                readAccepted(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "blocked")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")));
        String op = admitted.path("id").asText();
        await().atMost(Duration.ofSeconds(5))
                .until(() -> System.currentTimeMillis() >= expiry && attempts.get() > 1);
        assertThat(sessions.findOperation(tenant, session, op).orElseThrow().state())
                .isEqualTo("RUNNING");
        assertThat(actions.find(tenant, session, journal.id).orElseThrow().state())
                .isEqualTo("requested");
        journal.change("expired", null);
        await().atMost(Duration.ofSeconds(5))
                .untilAsserted(
                        () ->
                                assertThat(
                                                sessions.findOperation(tenant, session, op)
                                                        .orElseThrow()
                                                        .state())
                                        .isEqualTo("FAILED"));
        JsonNode result =
                read(
                        auth(
                                get("/v1/agents/sessions/{session}/operations/{op}", session, op),
                                tenant,
                                "owner"));
        assertThat(result.path("failure_code").asText()).isEqualTo("action_expired");
        assertThat(result.has("action_resolution")).isFalse();
        assertThat(
                        OpenApiContract.load()
                                .validate("/components/schemas/PublicCommandOperation", result))
                .isEmpty();
    }

    @Test
    void disabledReplicaSettlesOnlyJournalProvenEndedResponses() throws Exception {
        doReturn(false).when(harness).isAvailable();
        try {
            String tenant = tenant();
            String session = session(tenant);
            ActionJournal pending = action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
            ActionJournal ended = new ActionJournal(pending, System.currentTimeMillis(), 9007199254740991L);
            ended.change("requested", null);
            String pendingOp = readAccepted(
                    auth(post(path(session, pending.id) + "/responses"), tenant, "owner")
                            .header("Idempotency-Key", "disabled-pending")
                            .contentType(MediaType.APPLICATION_JSON).content(response("allow")))
                    .path("id").asText();
            String endedOp = readAccepted(
                    auth(post(path(session, ended.id) + "/responses"), tenant, "owner")
                            .header("Idempotency-Key", "disabled-ended")
                            .contentType(MediaType.APPLICATION_JSON).content(response("allow")))
                    .path("id").asText();
            var before = jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_id = ?", (row, n) -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.read(row), pendingOp).getFirst();
            var claim = sessions.claimOperation(tenant, session, endedOp, "stopped-worker", Duration.ofMinutes(10))
                    .orElseThrow();
            ended.change("expired", null);
            var coordinator = new ActionResponseCoordinator(sessions, actions,
                    new UnavailableHarnessConnector(), mock(java.util.concurrent.ExecutorService.class),
                    Clock.systemUTC(), new ManagedAgentProperties());
            coordinator.recover();
            var result = sessions.findOperation(tenant, session, endedOp).orElseThrow();
            assertThat(result.state()).isEqualTo("FAILED");
            assertThat(result.claimGeneration()).isEqualTo(claim.claimGeneration());
            assertThat(actions.response(tenant, session, endedOp).errorCode()).isEqualTo("action_expired");
            assertThat(jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_id = ?", (row, n) -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.read(row), pendingOp).getFirst())
                    .isEqualTo(before);
        } finally {
            doReturn(true).when(harness).isAvailable();
        }
    }

    @Test
    void approvalLeaseRenewsWhileDeliveryIsHeldPastItsInitialDeadline() throws Exception {
        doReturn(false).when(harness).isAvailable();
        var executor = Executors.newSingleThreadExecutor();
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        Duration lease = Duration.ofSeconds(3);
        properties.getDispatch().setLeaseDuration(lease);
        // 4s > leaseDuration/3, so the coordinator's clamp (min → 1s) is
        // what picks the period. renewInterval > leaseDuration is deliberate
        // (asserted below): only then does inverting the clamp (max → 4s)
        // starve the lease — the first renewal comes after the lease has
        // lapsed and can no longer be extended, so the competing replica must
        // win it. HarnessCoordinator rejects this range (renew must be
        // <= lease/2); ActionResponseCoordinator clamps instead, and this
        // test pins the clamp. Two seconds of renewal slack per period —
        // matching current `main` — keep scheduler jitter on a loaded CI
        // runner from lapsing the lease mid-hold (#14476).
        properties.getDispatch().setLeaseRenewInterval(Duration.ofSeconds(4));
        // Deriving the hold as lease + 6 clamped renewal periods keeps "hold
        // outlasts the lease" structural under rescale and leaves six renewal
        // ticks past the lease deadline, so a renewal loop that stops after
        // <= 5 successful renewals still loses the claim; at 3 periods only
        // <= 3 was caught, against 7 for the literal hold this replaced.
        // The release latch and the hold await scale with the hold, so
        // widening the lease cannot strand them on a stale literal ceiling.
        long period = Math.max(1, Math.min(
                properties.getDispatch().getLeaseRenewInterval().toMillis(),
                lease.toMillis() / 3));
        long holdMillis = lease.toMillis() + 6 * period;
        long holdBudgetMillis = holdMillis + 5_000;
        AtomicInteger calls = new AtomicInteger();
        ActionResponseCoordinator first = null;
        ActionResponseCoordinator sibling = null;
        try {
            assertThat(properties.getDispatch().getLeaseRenewInterval()).isGreaterThan(lease);
            String tenant = tenant();
            String session = session(tenant);
            ActionJournal journal = action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
            String operation = readAccepted(
                    auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                            .header("Idempotency-Key", "held-delivery")
                            .contentType(MediaType.APPLICATION_JSON).content(response("allow")))
                    .path("id").asText();
            HarnessConnector available = mock(HarnessConnector.class, call -> {
                if ("isAvailable".equals(call.getMethod().getName())) {
                    return true;
                }
                if ("resolveAction".equals(call.getMethod().getName())) {
                    // recover() scans every deliverable operation, so responses
                    // left behind by sibling tests reach this mock as well.
                    if (!journal.id.equals(call.getArgument(2))) {
                        return null;
                    }
                    calls.incrementAndGet();
                    entered.countDown();
                    if (!release.await(holdBudgetMillis, TimeUnit.MILLISECONDS)) {
                        throw new IllegalStateException("held approval was not released");
                    }
                    journal.change("decided", call.getArgument(3));
                    return null;
                }
                return RETURNS_DEFAULTS.answer(call);
            });
            first = new ActionResponseCoordinator(sessions, actions, available, executor, Clock.systemUTC(), properties);
            sibling = new ActionResponseCoordinator(sessions, actions, available, executor, Clock.systemUTC(), properties);
            first.dispatch(tenant, session, operation);
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            // The claim precedes resolveAction's entry, so anchoring the hold
            // to `entered` guarantees the delivery is held past the lease
            // deadline however long dispatch and claiming took.
            long heldSince = System.currentTimeMillis();
            await().atMost(Duration.ofMillis(holdBudgetMillis))
                    .until(() -> System.currentTimeMillis() - heldSince >= holdMillis);
            var claimed = sessions.findOperation(tenant, session, operation).orElseThrow();
            assertThat(claimed.claimGeneration()).isEqualTo(1);
            assertThat(sessions.claimOperation(tenant, session, operation, "competing-replica", Duration.ofSeconds(1)))
                    .isEmpty();
            sibling.recover();
            release.countDown();
            await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                    assertThat(sessions.findOperation(tenant, session, operation).orElseThrow().state())
                            .isEqualTo("COMPLETED"));
            assertThat(calls.get()).isEqualTo(1);
        } finally {
            release.countDown();
            executor.shutdownNow();
            if (first != null) {
                org.springframework.test.util.ReflectionTestUtils.invokeMethod(first, "stopRenewals");
            }
            if (sibling != null) {
                org.springframework.test.util.ReflectionTestUtils.invokeMethod(sibling, "stopRenewals");
            }
            doReturn(true).when(harness).isAvailable();
        }
    }

    @Test
    void cancelledActionsFailTheResponseWithActionCancelled() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        responses.put(
                journal.id,
                call -> {
                    throw new IllegalStateException("turn aborted");
                });
        JsonNode admitted =
                readAccepted(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "cancelled-answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")));
        String op = admitted.path("id").asText();
        journal.change("cancelled", null);
        await().atMost(Duration.ofSeconds(5))
                .untilAsserted(
                        () ->
                                assertThat(
                                                sessions.findOperation(tenant, session, op)
                                                        .orElseThrow()
                                                        .state())
                                        .isEqualTo("FAILED"));
        JsonNode result =
                read(
                        auth(
                                get("/v1/agents/sessions/{session}/operations/{op}", session, op),
                                tenant,
                                "owner"));
        assertThat(result.path("failure_code").asText()).isEqualTo("action_cancelled");
        assertThat(result.has("action_resolution")).isFalse();
    }

    @Test
    void competingResponsesReconcileWithTheSingleRecordedDecision() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        responses.put(
                journal.id,
                call -> {
                    throw new IllegalStateException("temporarily unavailable");
                });
        JsonNode allow =
                readAccepted(
                        auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                .header("Idempotency-Key", "allow-answer")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(response("allow")));
        mvc.perform(auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                        .header("Idempotency-Key", "deny-answer").contentType(MediaType.APPLICATION_JSON).content(response("deny")))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("action_already_resolved"));
        journal.change("decided", json.createObjectNode().put("optionId", "allow").put("inputRevision", 1)
                .put("policyRevision", "hosted-tool-approval/1"));
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(
                sessions.findOperation(tenant, session, allow.path("id").asText()).orElseThrow().state()).isEqualTo("COMPLETED"));
        assertThat(actions.response(tenant, session, allow.path("id").asText()).errorCode()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id=? AND session_id=? AND operation_kind='ACTION_RESPONSE'",
                Long.class, tenant, session)).isEqualTo(1);
    }

    @Test
    void closedRequestsAndOriginalRevisionAreValidated() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        ActionJournal journal =
                action(tenant, session, System.currentTimeMillis(), 9007199254740991L);
        for (String invalid :
                java.util.List.of(
                        response("allow").replace("\"input_revision\":1", "\"input_revision\":1.1"),
                        response("allow").replace("\"input_revision\":1", "\"input_revision\":2"),
                        response("allow")
                                .replace("hosted-tool-approval/1", "hosted-tool-approval/2"),
                        response("allow").replace("}", ",\"extra\":true}"))) {
            mvc.perform(
                            auth(post(path(session, journal.id) + "/responses"), tenant, "owner")
                                    .header("Idempotency-Key", "invalid")
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content(invalid))
                    .andExpect(status().isBadRequest());
        }
        mvc.perform(auth(get(path(session, journal.id + " ")), tenant, "owner"))
                .andExpect(status().isNotFound());
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ?"
                                        + " AND session_id = ?",
                                Integer.class,
                                tenant,
                                session))
                .isZero();
    }

    private byte[] inputBytes(String session, String payload) throws Exception {
        return json.writeValueAsBytes(Map.of("harnessSessionId", session,
                "runtimeSessionId", "runtime-actions", "payloadJson", payload));
    }

    private ActionJournal inputJournal(String tenant, String session, String payload) throws Exception {
        return new ActionJournal(journals, tenant, session, 100, 9007199254740991L)
                .withInput(inputBytes(session, payload));
    }

    private ActionJournal inputAction(String tenant, String session, String payload) throws Exception {
        ActionJournal journal = inputJournal(tenant, session, payload);
        journal.change("requested", null);
        return journal;
    }

    private void corruptOptions(String tenant, String session, ActionJournal journal) throws Exception {
        assertThat(jdbc.update("UPDATE ma_session_record SET options_json = ?"
                        + " WHERE tenant_id = ? AND session_id = ? AND action_id = ?",
                json.writeValueAsString(journal.options), tenant, session, journal.id)).isEqualTo(1);
    }

    private List<JsonNode> inputViews(String tenant, String session, String id) throws Exception {
        List<JsonNode> views = List.of(
                read(auth(get(path(session, id)), tenant, "owner")),
                read(auth(post("/api/agent/web-shell/v1/actions/get"), tenant, "owner")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("sessionId", session, "actionId", id)))),
                read(auth(get("/v1/agents/sessions/{session}/actions", session), tenant, "owner")).path("data").get(0),
                read(auth(post("/api/agent/web-shell/v1/actions/query"), tenant, "owner")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("sessionId", session)))).path("data").get(0));
        for (JsonNode view : views) {
            assertThat(OpenApiContract.load().validate(view.has("actionId")
                    ? "/components/schemas/WebShellAction" : "/components/schemas/PublicAction", view)).isEmpty();
        }
        return views;
    }

    private void assertNoInputPreview(String tenant, String session, String id) throws Exception {
        for (JsonNode view : inputViews(tenant, session, id)) {
            assertThat(view.has("input_preview") || view.has("inputPreview")).isFalse();
            assertThat(view.path("state").asText()).isEqualTo("requested");
        }
    }

    @Test
    void hostedSessionsAnswerThroughTheirRecordedCreator() throws Exception {
        String tenant = tenant();
        String anonymous = hostedSession(tenant, "creator");
        jdbc.update("UPDATE ma_session SET owner_only = 0, creator_actor_key = NULL,"
                + " owner_actor_key = NULL WHERE tenant_id = ?"
                + " AND session_id = ?", tenant, anonymous);
        ActionJournal open = action(tenant, anonymous,
                System.currentTimeMillis(), 9007199254740991L);
        // No recorded creator: the tenant-scoped caller answers, matching
        // the read semantics of a non-Workspace Session.
        readAccepted(auth(post(path(anonymous, open.id) + "/responses"),
                tenant, "anyone")
                        .header("Idempotency-Key", "open-answer")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(response("allow")));

        String owned = hostedSession(tenant, "owner");
        ActionJournal journal = action(tenant, owned,
                System.currentTimeMillis(), 9007199254740991L);
        // Action responses inherit the private Session's read boundary.
        mvc.perform(auth(post(path(owned, journal.id) + "/responses"),
                tenant, "other")
                        .header("Idempotency-Key", "foreign-answer")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(response("allow")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        mvc.perform(post(path(owned, journal.id) + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "anonymous-answer")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(response("allow")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        readAccepted(auth(post(path(owned, journal.id) + "/responses"),
                tenant, "owner")
                        .header("Idempotency-Key", "owner-answer")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(response("allow")));
    }

    @Test
    void webShellHostedCreateRecordsTheCreator() throws Exception {
        String tenant = tenant();
        String session = json.readTree(mvc.perform(
                        auth(post("/api/agent/web-shell/v1/sessions/create"),
                                tenant, "owner")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(json.writeValueAsString(Map.of(
                                        "idempotencyKey",
                                        UUID.randomUUID().toString(),
                                        "agentId", "qwen-code", "input",
                                        java.util.List.of()))))
                .andExpect(status().isAccepted()).andReturn().getResponse()
                .getContentAsString()).path("sessionId").asText();
        assertThat(jdbc.queryForObject(
                "SELECT creator_actor_key FROM ma_session WHERE"
                        + " tenant_id = ? AND session_id = ?",
                String.class, tenant, session))
                .as("creator recorded for a WebShell hosted create")
                .isEqualTo("owner");
    }

    @Test
    void requestedActionProjectsTerminalResponseFailureCodeOnBothSurfaces() throws Exception {
        String tenant = tenant();
        String session = session(tenant);
        long now = System.currentTimeMillis();
        ActionJournal journal = action(tenant, session, now, now + 600_000);
        String key = "delivery-failure-projection";

        JsonNode admitted = readAccepted(
                auth(post("/api/agent/web-shell/v1/actions/respond"), tenant, "owner")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(webResponse(session, journal.id, key, "allow")));
        String operationId = admitted.path("operationId").asText();

        String publicListPath = "/v1/agents/sessions/" + session + "/actions";
        String webQueryBody = "{\"sessionId\":\"" + session + "\"}";
        String webGetBody = "{\"sessionId\":\"" + session + "\",\"actionId\":\"" + journal.id + "\"}";

        // Settling (PENDING) responses omit the terminal failure field on both surfaces.
        assertThat(read(get(publicListPath).header(TenantContextFilter.HEADER, tenant))
                .at("/data/0").has("response_failure_code")).isFalse();
        assertThat(read(get(path(session, journal.id)).header(TenantContextFilter.HEADER, tenant))
                .has("response_failure_code")).isFalse();
        assertThat(read(post("/api/agent/web-shell/v1/actions/query")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webQueryBody))
                .at("/data/0").has("responseFailureCode")).isFalse();
        assertThat(read(post("/api/agent/web-shell/v1/actions/get")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webGetBody))
                .has("responseFailureCode")).isFalse();

        // Terminal delivery failure surfaces on both public and WebShell read routes.
        jdbc.update("UPDATE ma_operation SET state = 'FAILED', phase = 'SETTLED',"
                        + " delivery_state = 'CONFIRMED', admission_stage = 'JAVA_DURABLE',"
                        + " receipt_id = 'rcpt-failed', failure_code = 'action_response_delivery_failed',"
                        + " completed_at = ? WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                now, tenant, session, operationId);

        assertThat(read(get(publicListPath).header(TenantContextFilter.HEADER, tenant))
                .at("/data/0/response_failure_code").asText())
                .isEqualTo("action_response_delivery_failed");
        assertThat(read(get(path(session, journal.id)).header(TenantContextFilter.HEADER, tenant))
                .path("response_failure_code").asText())
                .isEqualTo("action_response_delivery_failed");
        assertThat(read(post("/api/agent/web-shell/v1/actions/query")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webQueryBody))
                .at("/data/0/responseFailureCode").asText())
                .isEqualTo("action_response_delivery_failed");
        assertThat(read(post("/api/agent/web-shell/v1/actions/get")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webGetBody))
                .path("responseFailureCode").asText())
                .isEqualTo("action_response_delivery_failed");

        // Re-admitting the same response clears the failure code while settling.
        readAccepted(
                auth(post("/api/agent/web-shell/v1/actions/respond"), tenant, "owner")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(webResponse(session, journal.id, key, "allow")));
        assertThat(read(get(publicListPath).header(TenantContextFilter.HEADER, tenant))
                .at("/data/0").has("response_failure_code")).isFalse();
        assertThat(read(post("/api/agent/web-shell/v1/actions/query")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webQueryBody))
                .at("/data/0").has("responseFailureCode")).isFalse();

        // Decision expiry surfaces while requested and disappears once the Action ends.
        jdbc.update("UPDATE ma_operation SET state = 'FAILED', phase = 'SETTLED',"
                        + " delivery_state = 'CONFIRMED', admission_stage = 'JAVA_DURABLE',"
                        + " receipt_id = 'rcpt-expired', failure_code = 'action_response_decision_expired',"
                        + " completed_at = ? WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                now, tenant, session, operationId);
        assertThat(read(post("/api/agent/web-shell/v1/actions/query")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webQueryBody))
                .at("/data/0/responseFailureCode").asText())
                .isEqualTo("action_response_decision_expired");

        journal.change("expired", null);
        assertThat(read(get(path(session, journal.id)).header(TenantContextFilter.HEADER, tenant))
                .has("response_failure_code")).isFalse();
        assertThat(read(post("/api/agent/web-shell/v1/actions/get")
                .header(TenantContextFilter.HEADER, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(webGetBody))
                .has("responseFailureCode")).isFalse();
    }

    private String hostedSession(String tenant, String actor)
            throws Exception {
        MockHttpServletRequestBuilder create = post("/v1/agents/sessions")
                .header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", UUID.randomUUID().toString())
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"agent_id\":\"qwen-code\",\"input\":[]}");
        if (actor != null) {
            create = auth(create, tenant, actor);
        }
        return readAccepted(create).path("id").asText();
    }

    private ActionJournal action(String tenant, String session, long created, long expiry)
            throws Exception {
        ActionJournal journal = new ActionJournal(journals, tenant, session, created, expiry);
        journal.change("requested", null);
        return journal;
    }

    private String childSession(String tenant, String root) throws Exception {
        String child = session(tenant);
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, root);
        jdbc.update("UPDATE ma_session SET public_child_agents_version = 1, parent_session_id = ?,"
                        + " root_session_id = ?, parent_child_run_id = ?, child_depth = 1"
                        + " WHERE tenant_id = ? AND session_id = ?",
                root, root, "run-" + child, tenant, child);
        return child;
    }

    private String session(String tenant) throws Exception {
        String session =
                readAccepted(
                                post("/v1/agents/sessions").principal(new AuthenticatedTenantActor() {
                                    public String tenantId() {
                                        return tenant;
                                    }

                                    public String actorId() {
                                        return "actor-a";
                                    }

                                    public String getName() {
                                        return "actor-a";
                                    }
                                })
                                        .header(TenantContextFilter.HEADER, tenant)
                                        .header("Idempotency-Key", UUID.randomUUID().toString())
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content("{\"agent_id\":\"qwen-code\",\"input\":[]}"))
                        .path("id")
                        .asText();
        String key = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_request_receipt (receipt_key,namespace,tenant_id,scope_kind,scope_ref,scope_id,"
                        + "idempotency_key,idempotency_digest,request_digest,actor_id,session_id,state,gmt_create,gmt_modified)"
                        + " VALUES (?,'SESSION_CREATE_ACTOR',?,'ACTOR',?,?,?,?,?, ?,?,'COMPLETED',?,?)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("fixture", tenant, key),
                tenant,
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.receiptScopeRef(tenant, "owner"), "owner", key,
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(key), "sha256:test",
                "owner", session, System.currentTimeMillis(), System.currentTimeMillis());
        jdbc.update("UPDATE ma_session SET owner_only=0, creator_actor_key=?, owner_actor_key=NULL"
                + " WHERE tenant_id=? AND session_id=?",
                "owner", tenant, session);
        return session;
    }

    private JsonNode read(MockHttpServletRequestBuilder request) throws Exception {
        return json.readTree(
                mvc.perform(request)
                        .andExpect(status().isOk())
                        .andReturn()
                        .getResponse()
                        .getContentAsString());
    }

    private JsonNode readAccepted(MockHttpServletRequestBuilder request) throws Exception {
        return json.readTree(
                mvc.perform(request)
                        .andExpect(status().isAccepted())
                        .andReturn()
                        .getResponse()
                        .getContentAsString());
    }

    private MockHttpServletRequestBuilder auth(
            MockHttpServletRequestBuilder request, String tenant, String actor) {
        return request.header(TenantContextFilter.HEADER, tenant)
                .principal(
                        new AuthenticatedTenantActor() {
                            public String tenantId() {
                                return tenant;
                            }

                            public String actorId() {
                                return actor;
                            }

                            public String getName() {
                                return actor;
                            }
                        });
    }

    private static String path(String session, String action) {
        return "/v1/agents/sessions/" + session + "/actions/" + action;
    }

    private static String tenant() {
        return UUID.randomUUID().toString();
    }

    private static String response(String option) {
        return "{\"kind\":\"permission\",\"input_revision\":1,\"policy_revision\":\"hosted-tool-approval/1\",\"option_id\":\""
                + option
                + "\"}";
    }

    private String webResponse(String session, String id, String key, String option)
            throws Exception {
        return json.writeValueAsString(
                Map.of(
                        "sessionId",
                        session,
                        "actionId",
                        id,
                        "idempotencyKey",
                        key,
                        "requestId",
                        "trace-action",
                        "response",
                        Map.of(
                                "kind",
                                "permission",
                                "inputRevision",
                                1,
                                "policyRevision",
                                "hosted-tool-approval/1",
                                "optionId",
                                option)));
    }
}
