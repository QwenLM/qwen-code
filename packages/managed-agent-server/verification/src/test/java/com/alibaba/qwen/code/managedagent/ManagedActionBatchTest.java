package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedActionController;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchTarget;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CancellationException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:action-batch;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.auth.mode=signed",
        "qwen.managed-agent.auth.signing-key=" + ManagedActionBatchTest.KEY
})
class ManagedActionBatchTest {
    static final String KEY = "0123456789abcdef0123456789abcdef";
    private static final String QUERY = "/api/agent/web-shell/v1/actions/query";
    private static final String BATCH = QUERY + "-batch";
    private static final String TENANT = "batch-tenant";
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedSessionStore journals;
    @Autowired @Qualifier("managedJdbcTemplate") private JdbcTemplate jdbc;
    @MockitoSpyBean private ManagedActionService actionService;
    private final HttpClient http = HttpClient.newHttpClient();

    @Test
    void inboxEligibilityIsDisplayOnly() throws Exception {
        String root = create();
        String child = create();
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1, tool_profile='hosted-workspace-files/1'"
                + " WHERE tenant_id=? AND session_id IN (?,?)", TENANT, root, child);
        jdbc.update("UPDATE ma_session SET parent_session_id=?, root_session_id=?, parent_child_run_id='run-inbox',"
                + " child_depth=1 WHERE tenant_id=? AND session_id=?", root, root, TENANT, child);
        String get = "/api/agent/web-shell/v1/actions/get";
        for (String session : List.of(root, child)) {
            var journal = new ActionJournal(journals, TENANT, session, 100, 9007199254740991L);
            var input = Map.of("file_path", "notes.md", "content", "hello");
            journal.withInput(json.writeValueAsBytes(Map.of("harnessSessionId", session, "runtimeSessionId", "runtime",
                    "payloadJson", json.writeValueAsString(Map.of("toolName", "write_file", "input", input)))));
            journal.change("requested", null);
            var target = Map.of("sessionId", session);
            var detail = Map.of("sessionId", session, "actionId", journal.id);
            var view = post(get, detail, 200);
            assertThat(post(QUERY, target, 200).at("/data/0")).isEqualTo(view);
            assertThat(post(BATCH, Map.of("targets", List.of(target)), 200).at("/results/0/page/data/0")).isEqualTo(view);
            assertThat(view.path("inboxResponseEligible")).isEqualTo(json.valueToTree(session.equals(root)));
            if (session.equals(root)) {
                jdbc.update("UPDATE ma_session SET owner_only=FALSE, owner_actor_key='another' WHERE tenant_id=? AND session_id=?", TENANT, root);
                assertThat(post(get, detail, 200)).isEqualTo(view);
                var response = Map.of("kind", "permission", "inputRevision", 1,
                        "policyRevision", "hosted-tool-approval/1", "optionId", "allow");
                assertThat(post("/api/agent/web-shell/v1/actions/respond", Map.of("sessionId", root, "actionId", journal.id,
                        "idempotencyKey", "reader", "response", response), 403).at("/error/code").asText()).isEqualTo("action_forbidden");
            }
        }
        var page = post(QUERY, Map.of("sessionId", root, "includeChildren", true), 200);
        assertThat(page.path("data").size()).isEqualTo(2);
        for (var item : page.path("data")) {
            assertThat(item.path("inboxResponseEligible")).isEqualTo(json.valueToTree(root.equals(item.path("sessionId").asText())));
        }
    }

    @Test
    void inboxEligibilityRejectsInvalidEvidence() throws Exception {
        String expiredRoot = eligibleRoot();
        ActionJournal expired = completeWrite(expiredRoot, 100, 200);
        assertInboxEligibility(expiredRoot, expired.id, false);

        for (long revision : List.of(0L, 9_007_199_254_740_992L)) {
            String root = eligibleRoot();
            ActionJournal journal = completeWrite(root, 100, 9_007_199_254_740_991L);
            journal.options.put("inputRevision", revision);
            rewriteOptions(root, journal);
            assertInboxEligibility(root, journal.id, false);
        }

        String expiresRoot = eligibleRoot();
        ActionJournal future = completeWrite(expiresRoot, 100, 9_007_199_254_740_991L);
        future.options.put("expiresAt", Long.MAX_VALUE);
        rewriteOptions(expiresRoot, future);
        assertInboxEligibility(expiresRoot, future.id, false);

        String kindRoot = eligibleRoot();
        ActionJournal question = new ActionJournal(journals, TENANT, kindRoot, 100, 9_007_199_254_740_991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which?","header":"Choice",
                        "options":[{"label":"One","description":"First"},{"label":"Two","description":"Second"}]}]}
                        """));
        question.change("requested", null);
        question.options.putObject("inputRef").put("kind", "unknown");
        rewriteOptions(kindRoot, question);
        assertInboxEligibility(kindRoot, question.id, false);

        String refRoot = eligibleRoot();
        ActionJournal ref = completeQuestion(refRoot);
        ref.options.putObject("inputRef").put("kind", "managed-tool-input");
        rewriteOptions(refRoot, ref);
        assertInboxEligibility(refRoot, ref.id, false);

        String schemaRoot = eligibleRoot();
        ActionJournal schema = completeQuestion(schemaRoot);
        ((ObjectNode) schema.options.get("inputRef")).put("schemaVersion", 2);
        rewriteOptions(schemaRoot, schema);
        assertInboxEligibility(schemaRoot, schema.id, false);

        String continuationRoot = eligibleRoot();
        ActionJournal continuation = completeQuestion(continuationRoot);
        continuation.options.remove("continuationRef");
        rewriteOptions(continuationRoot, continuation);
        assertInboxEligibility(continuationRoot, continuation.id, false);

        String continuationKindRoot = eligibleRoot();
        ActionJournal continuationKind = completeQuestion(continuationKindRoot);
        ((ObjectNode) continuationKind.options.get("continuationRef")).put("kind", "managed-message");
        rewriteOptions(continuationKindRoot, continuationKind);
        assertInboxEligibility(continuationKindRoot, continuationKind.id, false);

        String humanRoot = eligibleRoot();
        ActionJournal human = new ActionJournal(journals, TENANT, humanRoot, 100, 9_007_199_254_740_991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which?","header":"Choice",
                        "options":[{"label":"One","description":"First"},{"label":"Two","description":"Second"}]}]}
                        """));
        human.change("requested", null);
        human.options.put("requiresHumanDecision", false);
        rewriteOptions(humanRoot, human);
        assertInboxEligibility(humanRoot, human.id, false);

        String versionRoot = eligibleRoot();
        ActionJournal version = new ActionJournal(journals, TENANT, versionRoot, 100, 9_007_199_254_740_991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which?","header":"Choice",
                        "options":[{"label":"One","description":"First"},{"label":"Two","description":"Second"}]}]}
                        """));
        version.change("requested", null);
        version.options.set("v", json.readTree("18446744073709551620"));
        rewriteOptions(versionRoot, version);
        assertInboxEligibility(versionRoot, version.id, false);

        String stateRoot = eligibleRoot();
        ActionJournal archived = completeWrite(stateRoot, 100, 9_007_199_254_740_991L);
        jdbc.update("UPDATE ma_session SET status='ARCHIVED' WHERE tenant_id=? AND session_id=?", TENANT, stateRoot);
        assertInboxEligibility(stateRoot, archived.id, false);

        String receiptRoot = eligibleRoot();
        ActionJournal receipt = completeWrite(receiptRoot, 100, 9_007_199_254_740_991L);
        jdbc.update("UPDATE ma_session_record SET decision_receipt_id='receipt-fixture'"
                + " WHERE tenant_id=? AND session_id=? AND action_id=?", TENANT, receiptRoot, receipt.id);
        assertInboxEligibility(receiptRoot, receipt.id, false);
    }

    @Test
    void inboxEligibilityRejectsInvalidWriteAndQuestionShapes() throws Exception {
        for (Map<String, Object> input : List.<Map<String, Object>>of(
                Map.<String, Object>of("file_path", "notes.md", "content", "hello", "extra", 1),
                Map.<String, Object>of("file_path", "   ", "content", "hello"),
                Map.<String, Object>of("file_path", "notes.md", "content", 42))) {
            String root = eligibleRoot();
            ActionJournal journal = writeWithInput(root, input);
            assertInboxEligibility(root, journal.id, false);
        }

        String policyRoot = eligibleRoot();
        ActionJournal policy = completeWrite(policyRoot, 100, 9_007_199_254_740_991L);
        policy.options.put("policyRevision", "hosted-tool-approval/2");
        rewriteOptions(policyRoot, policy);
        assertInboxEligibility(policyRoot, policy.id, false);

        String orderRoot = eligibleRoot();
        ActionJournal order = completeWrite(orderRoot, 100, 9_007_199_254_740_991L);
        ArrayNode choices = (ArrayNode) order.options.get("options");
        JsonNode first = choices.get(0);
        choices.set(0, choices.get(1));
        choices.set(1, first);
        rewriteOptions(orderRoot, order);
        assertInboxEligibility(orderRoot, order.id, false);

        String singleRoot = eligibleRoot();
        ActionJournal single = completeWrite(singleRoot, 100, 9_007_199_254_740_991L);
        ((ArrayNode) single.options.get("options")).remove(1);
        rewriteOptions(singleRoot, single);
        assertInboxEligibility(singleRoot, single.id, false);

        String questionsRoot = eligibleRoot();
        ActionJournal badQuestions = completeQuestion(questionsRoot);
        ((ObjectNode) ((ArrayNode) badQuestions.options.get("questions")).get(0)).putArray("options");
        rewriteOptions(questionsRoot, badQuestions);
        assertInboxEligibility(questionsRoot, badQuestions.id, false);
    }

    @Test
    void inboxEligibilityAcceptsEveryFilesProfile() throws Exception {
        for (String profile : List.of("hosted-workspace-files/1", "hosted-workspace-files/3",
                "hosted-workspace-files/4", "hosted-workspace-external-files/1")) {
            String root = eligibleRoot();
            jdbc.update("UPDATE ma_session SET tool_profile=? WHERE tenant_id=? AND session_id=?",
                    profile, TENANT, root);
            ActionJournal journal = completeWrite(root, 100, 9_007_199_254_740_991L);
            assertInboxEligibility(root, journal.id, true);
        }
    }

    @Test
    void inboxEligibilityRejectsTerminalResponseFailure() throws Exception {
        String root = eligibleRoot();
        ActionJournal journal = completeWrite(root, 100, 9_007_199_254_740_991L);
        var response = Map.of("kind", "permission", "inputRevision", 1,
                "policyRevision", "hosted-tool-approval/1", "optionId", "allow");
        var operation = post("/api/agent/web-shell/v1/actions/respond",
                Map.of("sessionId", root, "actionId", journal.id, "idempotencyKey", "failure-fixture",
                        "requestId", "trace-inbox", "response", response), 202);
        assertInboxEligibility(root, journal.id, false);
        jdbc.update("UPDATE ma_operation SET state='FAILED', phase='SETTLED', delivery_state='CONFIRMED',"
                        + " admission_stage='JAVA_DURABLE', receipt_id='receipt-fixture',"
                        + " failure_code='action_response_delivery_failed', completed_at=?"
                        + " WHERE tenant_id=? AND session_id=? AND operation_id=?",
                System.currentTimeMillis(), TENANT, root, operation.path("operationId").asText());
        var detail = Map.of("sessionId", root, "actionId", journal.id);
        var view = post("/api/agent/web-shell/v1/actions/get", detail, 200);
        assertThat(view.path("responseFailureCode").asText()).isEqualTo("action_response_delivery_failed");
        assertThat(view.path("inboxResponseEligible").asBoolean()).isFalse();
        assertThat(post(QUERY, Map.of("sessionId", root), 200).at("/data/0")).isEqualTo(view);
        assertThat(post(BATCH, Map.of("targets", List.of(Map.of("sessionId", root))), 200)
                .at("/results/0/page/data/0")).isEqualTo(view);
    }

    @Test
    void matchesSinglePagesAndRechecksChildAccessOnContinuation() throws Exception {
        String root = create();
        String child = create();
        String other = create();
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1 WHERE tenant_id=? AND session_id=?", TENANT, root);
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1, parent_session_id=?, root_session_id=?,"
                + " parent_child_run_id='run-batch', child_depth=1 WHERE tenant_id=? AND session_id=?", root, root, TENANT, child);
        var expired = new ActionJournal(journals, TENANT, child, 100, 200);
        expired.change("requested", null);
        var question = new ActionJournal(journals, TENANT, root, 300, 9007199254740991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which targets?","header":"Targets","multiSelect":true,
                        "options":[{"label":"First","description":"One"},{"label":"Second","description":"Two"}]}]}
                        """));
        question.change("requested", null);
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/3' WHERE tenant_id=? AND session_id=?", TENANT, root);
        var otherLog = new ActionJournal(journals, TENANT, other, 200, 9007199254740991L);
        new ActionJournal(otherLog, 200, 9007199254740991L).change("requested", null);
        new ActionJournal(otherLog, 150, 9007199254740991L).change("requested", null);
        var target = Map.of("sessionId", root, "includeChildren", true);
        var plain = Map.of("sessionId", other);
        var batch = Map.of("targets", List.of(target, plain), "limit", 1);
        var first = post(BATCH, batch, 200).path("results");
        assertThat(first.get(0).path("page")).isEqualTo(post(QUERY,
                Map.of("sessionId", root, "includeChildren", true, "limit", 1), 200));
        assertThat(first.at("/0/page/data/0/kind").asText()).isEqualTo("question");
        assertThat(first.at("/0/page/data/0/inboxResponseEligible").booleanValue()).isTrue();
        var detail = Map.of("sessionId", root, "actionId", question.id);
        String get = "/api/agent/web-shell/v1/actions/get";
        assertThat(post(get, detail, 200)).isEqualTo(first.at("/0/page/data/0"));
        for (String profile : List.of("hosted-workspace-shell/4", "hosted-workspace-external-shell/1", "unknown")) {
            jdbc.update("UPDATE ma_session SET tool_profile=? WHERE tenant_id=? AND session_id=?", profile, TENANT, root);
            assertThat(post(get, detail, 200).path("inboxResponseEligible")).isEqualTo(json.valueToTree(false));
        }
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/3', is_plan_enabled=TRUE,"
                + " selected_approval_mode='default', approval_revision=1 WHERE tenant_id=? AND session_id=?", TENANT, root);
        assertThat(post(get, detail, 200).path("inboxResponseEligible")).isEqualTo(json.valueToTree(false));
        assertThat(first.at("/1/page")).isEqualTo(post(QUERY, Map.of("sessionId", other, "limit", 1), 200));
        assertThat(first.at("/1/page/hasMore").asBoolean()).isTrue();
        assertThat(first.at("/1/page/nextCursor").isTextual()).isTrue();
        String cursor = first.at("/0/page/nextCursor").asText();
        var next = Map.of("sessionId", root, "includeChildren", true, "cursor", cursor);
        var continuation = Map.of("targets", List.of(next, Map.of("sessionId", other, "cursor", cursor)));
        var second = post(BATCH, continuation, 200).path("results");
        assertThat(second.at("/0/page")).isEqualTo(post(QUERY, next, 200));
        assertThat(second.at("/0/page/data/0/sessionId").asText()).isEqualTo(child);
        assertThat(second.at("/0/page/data/0/expiresAt").asLong()).isEqualTo(200);
        assertThat(second.at("/1/error").asText()).isEqualTo("invalid_cursor");
        jdbc.update("UPDATE ma_session SET owner_only=TRUE, owner_actor_key='another' WHERE tenant_id=? AND session_id=?",
                TENANT, child);
        post(QUERY, next, 404);
        var denied = post(BATCH, batch, 200).path("results");
        assertThat(denied.get(0)).isEqualTo(json.valueToTree(Map.of("sessionId", root, "error", "session_not_found")));
        assertThat(denied.get(1)).isEqualTo(first.get(1));
        assertThat(post(BATCH, continuation, 200).at("/results/0")).isEqualTo(denied.get(0));
        assertThat(post(BATCH, Map.of("targets", List.of(Map.of("sessionId", root))), 200)
                .at("/results/0/page")).isEqualTo(post(QUERY, Map.of("sessionId", root), 200));
    }

    @Test
    void enforcesRequestBoundsAndHidesForeignSessions() throws Exception {
        String id = create();
        var target = Map.of("sessionId", id);
        var body = Map.of("targets", List.of(target));
        send(BATCH, body, null, 401);
        var hidden = send(BATCH, body, "different-tenant", 200);
        assertThat(hidden.at("/results/0")).isEqualTo(json.valueToTree(Map.of("sessionId", id, "error", "session_not_found")));
        post(BATCH, Map.of("targets", List.of()), 400);
        assertThat(post(BATCH, Map.of("targets", List.of(target, target)), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        for (Object invalid : List.of(0, 21, 20.9, "20")) {
            post(BATCH, Map.of("targets", List.of(target), "limit", invalid), 400);
        }
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "includeChildren", 1))), 400);
        post(BATCH, Map.of("targets", List.of(target), "limit", 20), 200);
        assertThat(post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "includeChildren", true))), 200)
                .at("/results/0")).isEqualTo(json.valueToTree(
                        Map.of("sessionId", id, "error", "unsupported_feature")));
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "cursor", "a".repeat(513)))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "actorId", "owner"))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", "not-a-uuid"))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", ""))), 400);
        post(BATCH, Map.of("targets", Collections.singletonList(null)), 400);
        post(BATCH, Map.of("targets", List.of(target), "unknown", true), 400);
        var targets = new ArrayList<Map<String, String>>();
        for (int i = 0; i < 10; i++) {
            targets.add(Map.of("sessionId", UUID.randomUUID().toString()));
        }
        var missing = post(BATCH, Map.of("targets", targets), 200).path("results");
        assertThat(missing.size()).isEqualTo(10);
        assertThat(missing.at("/0/error")).isEqualTo(hidden.at("/results/0/error"));
        targets.add(target);
        post(BATCH, Map.of("targets", targets), 400);
    }

    @Test
    void rejectsMalformedStructureBeforeReading() throws Exception {
        String id = create();
        String missing = UUID.randomUUID().toString();
        clearInvocations(actionService);
        for (String cursor : List.of("false", "42", "true", "null")) {
            assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\",\"cursor\":%s},{\"sessionId\":\"%s\"}]}"
                    .formatted(id, cursor, missing), 400).at("/error/code").asText()).isEqualTo("invalid_request");
        }
        for (String target : List.of(
                "{\"sessionId\":\"" + id + "\",\"includeChildren\":null}",
                "{\"sessionId\":\"" + id + "\",\"includeChildren\":\"false\"}")) {
            assertThat(postRaw(BATCH, "{\"targets\":[" + target + "]}", 400)
                    .at("/error/code").asText()).isEqualTo("invalid_request");
        }
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\"}],\"limit\":null}".formatted(id), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\"}]}{}".formatted(id), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        for (String body : List.of(
                "{\"targets\":{}}",
                "{\"targets\":[{\"sessionId\":\"" + id + "\",\"cursor\":\"a\",\"cursor\":\"b\"}]}",
                "{\"targets\":[{\"sessionId\":\"" + id + "\"}],\"limit\":true}")) {
            assertThat(postRaw(BATCH, body, 400).at("/error/code").asText()).isEqualTo("invalid_request");
        }
        verify(actionService, never()).listWebShell(any(), any(), any(), any(), anyInt(), anyBoolean());
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\",\"cursor\":\"not-a-cursor\"}]}"
                .formatted(id), 200).at("/results/0/error").asText()).isEqualTo("invalid_cursor");
    }

    @Test
    void limitsUtf8BytesAndPropagatesCancellationAndRequestFailures() throws Exception {
        var actions = mock(ManagedActionService.class);
        var controller = new ManagedActionController(actions, json);
        var tenant = new TenantContext(TENANT, "owner");
        String largeId = UUID.randomUUID().toString();
        String smallId = UUID.randomUUID().toString();
        String cancelId = UUID.randomUUID().toString();
        String deniedId = UUID.randomUUID().toString();
        String interruptingId = UUID.randomUUID().toString();
        var large = new WebShellPage<JsonNode>(List.of(json.createObjectNode().put("text", "界".repeat(90000))), null, false);
        var small = new WebShellPage<JsonNode>(List.of(json.createObjectNode().put("text", "ok")), "next", true);
        when(actions.listWebShell(TENANT, "owner", largeId, null, 20, false)).thenReturn(large);
        when(actions.listWebShell(TENANT, "owner", smallId, null, 20, false)).thenReturn(small);
        when(actions.listWebShell(TENANT, "owner", cancelId, null, 20, false)).thenThrow(new CancellationException());
        when(actions.listWebShell(TENANT, "owner", deniedId, null, 20, false))
                .thenThrow(new ManagedAgentException(403, "actor_scope_mismatch", "denied"));
        when(actions.listWebShell(TENANT, "owner", interruptingId, null, 20, false)).thenAnswer(invocation -> {
            Thread.currentThread().interrupt();
            return small;
        });
        var results = controller.queryBatch(tenant, batch(largeId, smallId)).get("results");
        assertThat(results).hasSize(2);
        assertThat(results.get(0)).containsOnlyKeys("sessionId", "error")
                .containsEntry("sessionId", largeId).containsEntry("error", "page_too_large");
        assertThat(results.get(1)).containsOnlyKeys("sessionId", "page")
                .containsEntry("sessionId", smallId).containsEntry("page", small);
        assertThatThrownBy(() -> controller.queryBatch(tenant, batch(cancelId)))
                .isInstanceOf(CancellationException.class);
        assertThatThrownBy(() -> controller.queryBatch(tenant, batch(deniedId)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("actor_scope_mismatch");
                });
        try {
            assertThatThrownBy(() -> controller.queryBatch(tenant, batch(interruptingId)))
                    .isInstanceOf(CancellationException.class);
        } finally {
            Thread.interrupted();
        }
        var interruptedActions = mock(ManagedActionService.class);
        var interruptedController = new ManagedActionController(interruptedActions, json);
        Thread.currentThread().interrupt();
        try {
            assertThatThrownBy(() -> interruptedController.queryBatch(tenant,
                    batch(UUID.randomUUID().toString()))).isInstanceOf(CancellationException.class);
        } finally {
            Thread.interrupted();
        }
        verifyNoInteractions(interruptedActions);
    }

    private String eligibleRoot() throws Exception {
        String id = create();
        jdbc.update("UPDATE ma_session SET tool_profile='hosted-workspace-files/1'"
                + " WHERE tenant_id=? AND session_id=?", TENANT, id);
        return id;
    }

    private ActionJournal completeWrite(String session, long created, long expiry) throws Exception {
        var journal = new ActionJournal(journals, TENANT, session, created, expiry);
        var input = Map.of("file_path", "notes.md", "content", "hello");
        journal.withInput(json.writeValueAsBytes(Map.of("harnessSessionId", session, "runtimeSessionId", "runtime",
                "payloadJson", json.writeValueAsString(Map.of("toolName", "write_file", "input", input)))));
        journal.change("requested", null);
        return journal;
    }

    private ActionJournal writeWithInput(String session, Map<String, Object> input) throws Exception {
        var journal = new ActionJournal(journals, TENANT, session, 100, 9_007_199_254_740_991L);
        journal.withInput(json.writeValueAsBytes(Map.of("harnessSessionId", session, "runtimeSessionId", "runtime",
                "payloadJson", json.writeValueAsString(Map.of("toolName", "write_file", "input", input)))));
        journal.change("requested", null);
        return journal;
    }

    private ActionJournal completeQuestion(String session) throws Exception {
        var journal = new ActionJournal(journals, TENANT, session, 100, 9_007_199_254_740_991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which?","header":"Choice",
                        "options":[{"label":"One","description":"First"},{"label":"Two","description":"Second"}]}]}
                        """));
        journal.change("requested", null);
        return journal;
    }

    private void rewriteOptions(String session, ActionJournal journal) throws Exception {
        assertThat(jdbc.update("UPDATE ma_session_record SET options_json = ?"
                        + " WHERE tenant_id=? AND session_id=? AND action_id=?",
                json.writeValueAsString(journal.options), TENANT, session, journal.id)).isEqualTo(1);
    }

    private void assertInboxEligibility(String session, String actionId, boolean expected) throws Exception {
        var target = Map.of("sessionId", session);
        var detail = Map.of("sessionId", session, "actionId", actionId);
        var view = post("/api/agent/web-shell/v1/actions/get", detail, 200);
        assertThat(post(QUERY, target, 200).at("/data/0")).isEqualTo(view);
        assertThat(post(BATCH, Map.of("targets", List.of(target)), 200).at("/results/0/page/data/0")).isEqualTo(view);
        assertThat(view.has("inboxResponseEligible")).isTrue();
        assertThat(view.path("inboxResponseEligible").asBoolean()).isEqualTo(expected);
    }

    private static WebShellActionBatchRequest batch(String... sessionIds) {
        return new WebShellActionBatchRequest(Arrays.stream(sessionIds)
                .map(id -> new WebShellActionBatchTarget(id, null, false)).toList(), null);
    }

    private String create() throws Exception {
        return post("/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of()), 202).get("id").asText();
    }

    private JsonNode post(String path, Object body, int status) throws Exception {
        return send(path, body, TENANT, status);
    }

    private JsonNode postRaw(String path, String body, int status) throws Exception {
        return send(path, body.getBytes(StandardCharsets.UTF_8), TENANT, status);
    }

    private JsonNode send(String path, Object body, String tenant, int status) throws Exception {
        return send(path, json.writeValueAsBytes(body), tenant, status);
    }

    private JsonNode send(String path, byte[] bytes, String tenant, int status) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(15)).header("Content-Type", "application/json")
                .header("X-Qwen-Tenant-Id", tenant == null ? TENANT : tenant)
                .POST(HttpRequest.BodyPublishers.ofByteArray(bytes));
        if (tenant != null) {
            String timestamp = Long.toString(System.currentTimeMillis() / 1000);
            String key = UUID.randomUUID().toString();
            request.header("X-Qwen-Actor-Id", "owner").header("Idempotency-Key", key)
                    .header("X-Qwen-Signature-Timestamp", timestamp)
                    .header("X-Qwen-Signature", BrokerSignatures.sign(KEY, "POST", path, null, tenant, "owner", timestamp, bytes, key));
        }
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(status);
        return json.readTree(response.body());
    }
}
