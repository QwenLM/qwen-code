package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.StoreLockTrace;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Message;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Receipt;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=" + ManagedUserMessageReceiptTest.URL,
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
@Import(ManagedUserMessageReceiptTest.QueueHarnessConfiguration.class)
class ManagedUserMessageReceiptTest {
    static final String URL = "jdbc:h2:mem:managed-user-message-receipt;"
            + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;RECOMPILE_ALWAYS=TRUE";
    private static final String TENANT_HEADER = TenantContextFilter.HEADER;
    private static final String IDEMPOTENCY_KEY = "Idempotency-Key";

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper json;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentService agents;

    @Autowired
    private ManagedAgentStore store;

    @Autowired
    private JdbcManagedUserMessageStore messages;

    @Autowired
    private RequestDigests digests;

    @Autowired
    private AtomicBoolean queueSupported;

    @AfterEach
    void restoreHarnessFlags() {
        queueSupported.set(true);
    }

    @Test
    void distinguishesConsumedFromWithdrawnThroughPublicApiAndPreservesQueueSnapshot() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String owner = "actor-owner";
        String session = createSession(tenant, owner);

        String consumedId = submitPublic(tenant, owner, session, "submit-consumed", "run deployment");
        String withdrawnId = submitPublic(tenant, owner, session, "submit-withdrawn", "cancel me");
        String queuedId = submitPublic(tenant, owner, session, "submit-queued", "stay queued");

        JsonNode initialQueue = queryQueuePublic(tenant, owner, session);
        assertThat(initialQueue.path("messages")).hasSize(3);

        // Withdraw second message while queued: leaves active queue, bumps revision.
        JsonNode afterWithdraw = commandPublic(tenant, owner, session, "withdraw-second",
                Map.of("action", "withdraw", "messageId", withdrawnId, "expectedRevision", 1));
        assertThat(afterWithdraw.path("messages")).hasSize(2);

        // Edit first message in place before claim.
        JsonNode afterEdit = commandPublic(tenant, owner, session, "edit-first",
                Map.of("action", "edit", "messageId", consumedId, "expectedRevision", 1,
                        "input", List.of(Map.of("type", "input_text", "text", "run deployment v2"))));
        assertThat(afterEdit.at("/messages/0/revision").asLong()).isEqualTo(2L);

        // Before claim: receipt shows queued with revision 2 and null turn/consumedSequence.
        JsonNode editedQueued = getReceiptPublic(tenant, owner, session, consumedId);
        assertReceipt(editedQueued, consumedId, 1L, 2L, "queued", null, null);

        // Claim first and third messages on a running Turn: claimed is NOT consumed.
        TurnRef running = insertTurn(tenant, session, "RUNNING");
        List<Message> claimed = messages.claim(tenant, session, running.promptId(), false);
        assertThat(claimed).extracting(Message::id).containsExactly(consumedId, queuedId);

        JsonNode claimedReceipt = getReceiptPublic(tenant, owner, session, consumedId);
        assertReceipt(claimedReceipt, consumedId, 1L, 2L, "claimed", running.turnId(), null);

        // Stale revision commit does not mark the edited message consumed.
        capture(tenant, session, consumedId + ":1", 10L);
        assertReceipt(getReceiptPublic(tenant, owner, session, consumedId),
                consumedId, 1L, 2L, "claimed", running.turnId(), null);

        // Matching revision commit marks consumed with exact Turn ID and committed sequence.
        capture(tenant, session, consumedId + ":2", 11L);
        // Duplicate commit keeps the first committed sequence.
        capture(tenant, session, consumedId + ":2", 12L);

        // Existing queue snapshot excludes both consumed and withdrawn messages and keeps only active queue items.
        JsonNode activeSnapshot = queryQueuePublic(tenant, owner, session);
        assertThat(activeSnapshot.path("messages")).hasSize(1);
        assertThat(activeSnapshot.at("/messages/0/id").asText()).isEqualTo(queuedId);
        assertThat(activeSnapshot.at("/messages/0/state").asText()).isEqualTo("claimed");
        assertThat(activeSnapshot.at("/messages/0/input")).isNotEmpty();

        // Receipt lookup distinguishes consumed vs withdrawn after both left the active queue, without returning input.
        JsonNode consumedReceipt = getReceiptPublic(tenant, owner, session, consumedId);
        assertReceipt(consumedReceipt, consumedId, 1L, 2L, "consumed", running.turnId(), 11L);

        JsonNode withdrawnReceipt = getReceiptPublic(tenant, owner, session, withdrawnId);
        assertReceipt(withdrawnReceipt, withdrawnId, 2L, 2L, "withdrawn", null, null);

        // Bogus commit for never-claimed withdrawn message cannot mark it consumed.
        capture(tenant, session, withdrawnId + ":2", 13L);
        assertReceipt(getReceiptPublic(tenant, owner, session, withdrawnId),
                withdrawnId, 2L, 2L, "withdrawn", null, null);
    }

    @Test
    void coversRecoveryBlockingAndLateCommitAfterWithdrawalThroughPublicApi() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String owner = "actor-owner";
        String session = createSession(tenant, owner);

        String blockedId = submitPublic(tenant, owner, session, "submit-blocked", "follow up");
        TurnRef failedTurn = insertTurn(tenant, session, "RUNNING");
        assertThat(messages.claim(tenant, session, failedTurn.promptId(), false))
                .extracting(Message::id).containsExactly(blockedId);

        // Turn terminates without committing the claimed message; reconcile has NOT run yet.
        jdbc.update("UPDATE ma_turn SET status = 'FAILED' WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, session, failedTurn.turnId());

        // Receipt lookup reports recovery_blocked without mutating ma_user_message or ma_user_message_queue.
        JsonNode unreconciled = getReceiptPublic(tenant, owner, session, blockedId);
        assertReceipt(unreconciled, blockedId, 1L, 1L, "recovery_blocked", failedTurn.turnId(), null);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " AND message_id = ?", String.class, tenant, session, blockedId)).isEqualTo("claimed");
        assertThat(jdbc.queryForObject("SELECT is_paused FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                Boolean.class, tenant, session)).isFalse();

        // Queue snapshot reconciles and persists recovery_blocked; receipt agrees.
        JsonNode queueSnapshot = queryQueuePublic(tenant, owner, session);
        assertThat(queueSnapshot.path("paused").asBoolean()).isTrue();
        assertThat(queueSnapshot.at("/messages/0/state").asText()).isEqualTo("recovery_blocked");
        assertReceipt(getReceiptPublic(tenant, owner, session, blockedId),
                blockedId, 1L, 1L, "recovery_blocked", failedTurn.turnId(), null);

        // Explicitly discard the recovery_blocked message: disappears from queue, keeps revision and turnId.
        JsonNode discarded = commandPublic(tenant, owner, session, "discard-blocked",
                Map.of("action", "withdraw", "messageId", blockedId, "expectedRevision", 1));
        assertThat(discarded.path("messages")).isEmpty();
        assertThat(discarded.path("paused").asBoolean()).isTrue();
        assertReceipt(getReceiptPublic(tenant, owner, session, blockedId),
                blockedId, 1L, 1L, "withdrawn", failedTurn.turnId(), null);

        // Non-matching revision late commit is ignored.
        capture(tenant, session, blockedId + ":2", 20L);
        assertReceipt(getReceiptPublic(tenant, owner, session, blockedId),
                blockedId, 1L, 1L, "withdrawn", failedTurn.turnId(), null);

        // Matching revision late commit settles the withdrawn record to consumed with actual Turn ID and sequence.
        capture(tenant, session, blockedId + ":1", 21L);
        assertReceipt(getReceiptPublic(tenant, owner, session, blockedId),
                blockedId, 1L, 1L, "consumed", failedTurn.turnId(), 21L);

        // Context-mismatch recovery_blocked before claim reports null turnId and null consumedSequence.
        commandPublic(tenant, owner, session, "resume-queue", Map.of("action", "resume"));
        String mismatchId = submitPublic(tenant, owner, session, "submit-mismatch", "stale context");
        jdbc.update("UPDATE ma_user_message SET context_revision = 99 WHERE tenant_id = ? AND session_id = ?"
                + " AND message_id = ?", tenant, session, mismatchId);
        TurnRef nextTurn = insertTurn(tenant, session, "RUNNING");
        assertThat(messages.claim(tenant, session, nextTurn.promptId(), false)).isEmpty();
        assertReceipt(getReceiptPublic(tenant, owner, session, mismatchId),
                mismatchId, 2L, 1L, "recovery_blocked", null, null);
    }

    @Test
    void receiptLookupIsSideEffectFreeAndNeverOpensATransactionOrLocks() throws Exception {
        assertThat(new AnnotationTransactionAttributeSource().getTransactionAttribute(JdbcManagedUserMessageStore.class
                .getMethod("findMessageReceipt", String.class, String.class, String.class, String.class),
                JdbcManagedUserMessageStore.class)).isNull();

        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:receipt-side-effect-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(source);
        var trace = new StoreLockTrace(source);
        var tracedJdbc = new ManagedSchemaJdbcTemplate(trace);
        String tenant = "tenant-trace";
        String session = "session-trace";
        tracedJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 0, 0)", tenant, session);

        UserMessagePolicy policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(anyList())).thenAnswer(call -> agents.userMessageInput(call.getArgument(0)));
        var tracedStore = VerificationFixtures.configure(new JdbcManagedUserMessageStore(tracedJdbc, json, digests, policy));

        // Missing message on a Session with no queue row must not create a queue row or open a transaction.
        trace.clear();
        assertThatThrownBy(() -> tracedStore.findMessageReceipt(tenant, "actor", session, "umsg_missing"))
                .hasMessageContaining("user message");
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(tracedJdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message_queue WHERE tenant_id = ?"
                + " AND session_id = ?", Integer.class, tenant, session)).isZero();

        // Unreconciled claimed message on a COMPLETED Turn must report recovery_blocked with zero writes or locks.
        Message queued = tracedStore.command(tenant, "actor", session, "seed",
                new Command("submit", null, null, List.of(new InputBlock("input_text", "hello")))).messages().getFirst();
        tracedJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                + " status, gmt_create, gmt_modified) VALUES (?, ?, 'turn-done', 'prompt-done', '[]', ?,"
                + " 'RUNNING', 1, 1)", tenant, session, "sha256:" + "0".repeat(64));
        assertThat(tracedStore.claim(tenant, session, "prompt-done", false)).hasSize(1);
        tracedJdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = 'turn-done'", tenant, session);
        long revisionBefore = tracedJdbc.queryForObject("SELECT queue_revision FROM ma_user_message_queue"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);

        trace.clear();
        Receipt receipt = tracedStore.findMessageReceipt(tenant, "actor", session, queued.id());
        assertThat(receipt).isEqualTo(new Receipt(queued.id(), 1L, 1L, "recovery_blocked", "turn-done", null));
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(trace.successful(tenant, session)).noneMatch(event -> event.sql().contains("for update")
                || event.sql().startsWith("update ") || event.sql().startsWith("insert ")
                || event.sql().startsWith("delete "));
        assertThat(tracedJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " AND message_id = ?", String.class, tenant, session, queued.id())).isEqualTo("claimed");
        assertThat(tracedJdbc.queryForObject("SELECT queue_revision FROM ma_user_message_queue"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isEqualTo(revisionBefore);
    }

    @Test
    void enforcesTenantSessionWorkspaceOwnerAndLifecycleRulesAndRejectsUnknownOrForeignMessageIds() throws Exception {
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        String owner = "actor-owner";
        String reader = "actor-reader";
        String stranger = "actor-stranger";
        String tenantBActor = "actor-b";

        // Bound Workspace Session with owner (OPERATOR), reader (READER), and stranger (no grant).
        String workspace = "ws-receipt";
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-receipt',"
                        + " 'Receipt Workspace', ?, ?, 'ACTIVE')",
                tenantA, workspace, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", tenantA, workspace, owner.getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'READER')", tenantA, workspace, reader.getBytes(StandardCharsets.UTF_8));
        String boundSession = createBoundSession(tenantA, owner, workspace);
        String privateSession = createSession(tenantA, owner);
        String tenantBSession = createSession(tenantB, tenantBActor);

        String boundMsg = submitPublic(tenantA, owner, boundSession, "bound-msg", "bound work");
        String privateMsg = submitPublic(tenantA, owner, privateSession, "private-msg", "private work");
        String tenantBMsg = submitPublic(tenantB, tenantBActor, tenantBSession, "tenant-b-msg", "foreign work");

        // Anonymous caller gets 401 actor_required.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, boundMsg)
                .header(TENANT_HEADER, tenantA)), 401, "actor_required");

        // Missing tenant header gets 400.
        mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, boundMsg)
                        .principal(actor(tenantA, owner)))
                .andExpect(status().isBadRequest());

        // Cross-tenant principal gets 403 actor_scope_mismatch.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, boundMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantB, tenantBActor))), 403, "actor_scope_mismatch");

        // Different tenant header + valid principal for tenantB cannot see tenantA's Session.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, boundMsg)
                .header(TENANT_HEADER, tenantB)
                .principal(actor(tenantB, tenantBActor))), 404, "session_not_found");

        // Stranger without Workspace read grant gets 404 session_not_found.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, boundMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, stranger))), 404, "session_not_found");

        // Non-owner of private (ownerOnly) Session gets 404 session_not_found.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", privateSession, privateMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, reader))), 404, "session_not_found");

        // Workspace READER can read the receipt even though GET /user-messages forbids READER.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages", boundSession)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, reader))), 403, "session_operation_forbidden");
        assertReceipt(getReceiptPublic(tenantA, reader, boundSession, boundMsg),
                boundMsg, 1L, 1L, "queued", null, null);

        // Unknown, blank, and overlong message IDs return 404 user_message_not_found.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, "umsg_missing")
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "user_message_not_found");
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, "   ")
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "user_message_not_found");
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, "u".repeat(65))
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "user_message_not_found");

        // Message ID from a different Session of the SAME tenant (both readable by owner) returns 404 user_message_not_found.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, privateMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "user_message_not_found");

        // Message ID from a DIFFERENT tenant queried under owner's valid Session returns 404 user_message_not_found.
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", boundSession, tenantBMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "user_message_not_found");

        // Receipt lookup keeps working when Harness queue feature is offline and after Session closes/archives.
        queueSupported.set(false);
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages", privateSession)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 409, "unsupported_feature");
        assertReceipt(getReceiptPublic(tenantA, owner, privateSession, privateMsg),
                privateMsg, 1L, 1L, "queued", null, null);

        store.beginOperation(tenantA, privateSession, OperationKind.CLOSE, owner, "close-private", "digest-close");
        assertReceipt(getReceiptPublic(tenantA, owner, privateSession, privateMsg),
                privateMsg, 1L, 1L, "withdrawn", null, null);
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?",
                tenantA, privateSession);
        assertReceipt(getReceiptPublic(tenantA, owner, privateSession, privateMsg),
                privateMsg, 1L, 1L, "withdrawn", null, null);

        // Deleted Session tombstone is invisible.
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?",
                tenantA, privateSession);
        assertError(mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", privateSession, privateMsg)
                .header(TENANT_HEADER, tenantA)
                .principal(actor(tenantA, owner))), 404, "session_not_found");
    }

    private String createSession(String tenant, String actorId) {
        return agents.createSession(tenant, actorId, "create-" + UUID.randomUUID(),
                "qwen-code", null, "receipt-test", Map.of(), List.of()).sessionId();
    }

    private String createBoundSession(String tenant, String actorId, String workspaceId) {
        return agents.createWorkspaceSession(tenant, actorId, "create-bound-" + UUID.randomUUID(),
                "qwen-code", null, "receipt-bound", Map.of(), List.of(),
                new WorkspaceSelection(workspaceId, "."),
                null, null, List.of(), null, null, null, null, null, null).sessionId();
    }

    private String submitPublic(String tenant, String actorId, String session, String key, String text)
            throws Exception {
        JsonNode snapshot = commandPublic(tenant, actorId, session, key,
                Map.of("action", "submit", "input", List.of(Map.of("type", "input_text", "text", text))));
        JsonNode items = snapshot.path("messages");
        return items.get(items.size() - 1).path("id").asText();
    }

    private JsonNode commandPublic(String tenant, String actorId, String session, String key, Map<String, Object> body)
            throws Exception {
        String response = mvc.perform(post("/v1/agents/sessions/{s}/user-messages", session)
                        .header(TENANT_HEADER, tenant)
                        .header(IDEMPOTENCY_KEY, key)
                        .principal(actor(tenant, actorId))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(body)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        return json.readTree(response);
    }

    private JsonNode queryQueuePublic(String tenant, String actorId, String session) throws Exception {
        String response = mvc.perform(get("/v1/agents/sessions/{s}/user-messages", session)
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, actorId)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        return json.readTree(response);
    }

    private JsonNode getReceiptPublic(String tenant, String actorId, String session, String messageId)
            throws Exception {
        String response = mvc.perform(get("/v1/agents/sessions/{s}/user-messages/{m}", session, messageId)
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, actorId)))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andReturn().getResponse().getContentAsString();
        return json.readTree(response);
    }

    private void assertReceipt(JsonNode receipt, String id, long sequence, long revision, String state,
            String turnId, Long consumedSequence) {
        assertThat(receipt.path("id").asText()).isEqualTo(id);
        assertThat(receipt.path("sequence").asLong()).isEqualTo(sequence);
        assertThat(receipt.path("revision").asLong()).isEqualTo(revision);
        assertThat(receipt.path("state").asText()).isEqualTo(state);
        assertThat(receipt.has("input")).isFalse();
        assertThat(receipt.size()).isEqualTo(6);
        if (turnId == null) {
            assertThat(receipt.get("turnId").isNull()).isTrue();
        } else {
            assertThat(receipt.path("turnId").asText()).isEqualTo(turnId);
        }
        if (consumedSequence == null) {
            assertThat(receipt.get("consumedSequence").isNull()).isTrue();
        } else {
            assertThat(receipt.path("consumedSequence").asLong()).isEqualTo(consumedSequence);
        }
    }

    private void assertError(ResultActions actions, int status, String code)
            throws Exception {
        String body = actions
                .andExpect(status().is(status))
                .andReturn().getResponse().getContentAsString();
        assertThat(json.readTree(body).at("/error/code").asText()).isEqualTo(code);
    }

    private record TurnRef(String turnId, String promptId) { }

    private TurnRef insertTurn(String tenant, String session, String status) {
        String turnId = "turn-" + UUID.randomUUID();
        String promptId = "prompt-" + UUID.randomUUID();
        long created = jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session) + 1;
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)",
                tenant, session, turnId, promptId, "sha256:" + "0".repeat(64), status, created, created);
        return new TurnRef(turnId, promptId);
    }

    private void capture(String tenant, String session, String identity, long sequence) {
        JsonNode record = json.valueToTree(Map.of("managedSession", Map.of(
                "kind", "message.committed", "sequence", sequence,
                "payload", Map.of("role", "user", "messageId", identity))));
        JdbcManagedUserMessageStore.capture(jdbc, tenant, session, List.of(record));
    }

    private static AuthenticatedTenantActor actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }

    @TestConfiguration
    static class QueueHarnessConfiguration {
        @Bean
        AtomicBoolean queueSupported() {
            return new AtomicBoolean(true);
        }

        @Bean
        @Primary
        HarnessConnector receiptTestHarness(AtomicBoolean queueSupported) {
            HarnessConnector connector = mock(HarnessConnector.class);
            when(connector.isAvailable()).thenReturn(true);
            when(connector.isWorkspaceFilesAvailable()).thenReturn(true);
            when(connector.supportsUserMessageQueue()).thenAnswer(ignored -> queueSupported.get());
            return connector;
        }
    }
}
