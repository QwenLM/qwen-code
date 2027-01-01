package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionDelegationStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionManager;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Two Workspaces, {@code ws-a} and {@code ws-b}, and Sessions of the first
 * that delegate to the second. The Harness is a fake that commits each
 * operation to the delegating Session's journal, so every step the control
 * plane asks for is checked against the record contract.
 */
abstract class SessionDelegationFixture {
    static final String RUN = "run-1";
    static final String OWNER = "owner";
    static final String ASKER = "asker";

    @Autowired @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired @Qualifier("managedAgentObjectMapper") ObjectMapper json;
    @Autowired @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactions;
    @Autowired JdbcManagedWorkspaceRegistry registry;
    @Autowired JdbcManagedAgentDefinitionStore definitions;
    @Autowired JdbcManagedSessionStore writers;
    @Autowired JdbcChildResultRelayStore records;
    @Autowired JdbcSessionDelegationStore delegations;

    final Map<String, ExtensionRecordJournal> journals = new HashMap<>();
    String tenant;
    ManagedAgentProperties properties;
    HarnessConnector harness;
    ManagedAgentStore store;
    ManagedAgentService sessions;
    SessionDelegationService dispatches;
    private int commands;

    @BeforeEach
    void setUp() {
        tenant = UUID.randomUUID().toString();
        workspace("ws-a");
        workspace("ws-b");
        for (String person : List.of(OWNER, ASKER)) {
            grant("ws-a", person, "OPERATOR");
            grant("ws-b", person, "OPERATOR");
        }
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getHarness().setCrossWorkspaceDelegationEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));
        harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsCrossWorkspaceDelegation()).thenReturn(true);
        doAnswer(call -> {
            apply(call.getArgument(1), call.getArgument(2));
            return null;
        }).when(harness).runChildOperation(anyString(), anyString(), any());
        rebuild();
    }

    /** Scans page over every tenant, so no test may leave work for the next one. */
    @AfterEach
    void forgetDelegations() {
        jdbc.update("DELETE FROM ma_session_record WHERE tenant_id = ?", tenant);
        jdbc.update("DELETE FROM ma_operation WHERE tenant_id = ? AND operation_kind = 'CHILD_SESSION_START'", tenant);
    }

    /** Applies changed {@link #properties} to the services. */
    void rebuild() {
        store = transactional(VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, properties, new SdkHarnessRules(), definitions, null));
        sessions = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        dispatches = new SessionDelegationService(writers, delegations, records, sessions, store, registry, harness,
                properties, json);
    }

    /** The transactions that the application's own store has around its entries. */
    ManagedAgentStore transactional(ManagedAgentStore target) {
        var proxy = new ProxyFactory(target);
        proxy.setProxyTargetClass(true);
        proxy.addAdvice(new TransactionInterceptor((TransactionManager) transactions,
                new AnnotationTransactionAttributeSource()));
        return (ManagedAgentStore) proxy.getProxy();
    }

    void workspace(String id) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage', 'Workspace', ?, ?,"
                + " 'ACTIVE')", tenant, id, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
    }

    void grant(String workspace, String person, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                tenant, workspace, person);
        if (role != null) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?,"
                    + " ?)", tenant, workspace, person, role);
        }
    }

    /** A Session of {@code workspace} that {@link #OWNER} created with a first Turn. */
    String session(String workspace, String approvalMode) {
        String id = sessions.createWorkspaceSession(tenant, OWNER, UUID.randomUUID().toString(), "qwen-code", null,
                null, null, List.of(new InputBlock("input_text", "Start")), new WorkspaceSelection(workspace, "."),
                approvalMode).sessionId();
        journals.put(id, new ExtensionRecordJournal(writers, tenant, workspace, id).open());
        return id;
    }

    String promptOf(String session) {
        return jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " ORDER BY id DESC LIMIT 1", String.class, tenant, session);
    }

    /** Ends the Turns of {@code session}, so that it takes another one. */
    void idle(String session) {
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED', completed_at = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
    }

    /** Another Turn of {@code session}, submitted by {@code person}. */
    String turnBy(String session, String person) {
        idle(session);
        List<Map<String, Object>> input = List.of(Map.of("type", "text", "text", "Go on"));
        return store.insertTurnCommand(tenant, "SUBMIT_TURN", UUID.randomUUID().toString(), "digest", session, input,
                "digest", person).turnId();
    }

    /** A Session of {@code ws-a} with one committed delegation to {@code ws-b}. */
    String delegating() {
        String session = session("ws-a", "default");
        delegate(session, RUN, "ws-b", "sent", promptOf(session));
        return session;
    }

    void delegate(String session, String run, String target, String completion, String prompt) {
        delegate(session, run, target, completion, launch(target, prompt).put("name", "Check the API")
                .put("prompt", "Look at the API of this Workspace."));
    }

    /** A committed delegation of the last Turn that continues {@code targetSession} of {@code target}. */
    void followUp(String session, String run, String target, String targetSession) {
        followUp(session, run, target, targetSession, "sent");
    }

    void followUp(String session, String run, String target, String targetSession, String completion) {
        ObjectNode launch = launch(target, promptOf(session));
        launch.putObject("followUp").put("targetSessionId", targetSession).put("prompt", "And the second route?");
        delegate(session, run, target, completion, launch);
    }

    private ObjectNode launch(String target, String prompt) {
        return json.createObjectNode().put("schemaVersion", 1).put("sourcePromptId", prompt)
                .put("targetWorkspaceId", target);
    }

    void delegate(String session, String run, String target, String completion, ObjectNode launch) {
        CommitResource envelope = resource("managed-input", launch.toString());
        ObjectNode body = json.createObjectNode().put("kind", "session_delegation").put("childRunId", run)
                .put("ownerScopeId", session).put("completion", completion).put("targetWorkspaceId", target);
        body.set("inputRef", ref(envelope));
        body.putNull("targetSessionId").putNull("targetTurnId").put("resultVersion", 1).putNull("resultRef")
                .putNull("terminalReceiptRef").putNull("stopReason").put("stopRequested", false);
        ObjectNode state = run("admitted", "intent", "planned").put("executionCallId", "call-" + run);
        body.set("run", state);
        commit(session, "child_run", body, envelope);
    }

    JsonNode record(String session) {
        return records.childRunBody(tenant, session, RUN);
    }

    String state(String session) {
        return record(session).required("run").required("state").textValue();
    }

    /** What the Harness does with one child operation of a delegation. */
    void apply(String session, Map<String, Object> operation) {
        String run = (String) operation.get("childRunId");
        ObjectNode body = records.childRunBody(tenant, session, run).deepCopy();
        ObjectNode state = body.withObject("/run");
        CommitResource[] resources = {};
        switch ((String) operation.get("kind")) {
            case "cancel" -> body.put("stopRequested", true);
            case "dispatch_started" -> state.put("execution", "dispatch_started");
            case "attach" -> {
                state.put("state", "running").put("execution", "running_attached");
                body.put("targetSessionId", (String) operation.get("targetSessionId"))
                        .put("targetTurnId", (String) operation.get("targetTurnId"));
            }
            case "commit_result" -> {
                resources = new CommitResource[] {resource("managed-child-result", (String) operation.get("result")),
                    resource("managed-runtime-receipt", (String) operation.get("receipt"))};
                state.put("state", "settled").put("execution", "settled").withObject("/delivery")
                        .put("state", "accepting");
                body.put("stopReason", "completed").set("resultRef", ref(resources[0]));
                body.set("terminalReceiptRef", ref(resources[1]));
            }
            case "accept" -> {
                accept(session, body);
                return;
            }
            case "mark_accepted" -> state.withObject("/delivery").put("state", "accepted");
            case "fail" -> end(body, "failed", operation).put("stopReason", (String) operation.get("stopReason"));
            case "close_scope" -> end(body, "cancelled", operation).put("stopReason", "stop_requested")
                    .put("stopRequested", true);
            default -> throw new AssertionError("Unexpected operation " + operation);
        }
        commit(session, "child_run", body, resources);
    }

    private static ObjectNode end(ObjectNode body, String state, Map<String, Object> operation) {
        ObjectNode run = body.withObject("/run").put("state", state).put("reason", (String) operation.get("reason"))
                .put("execution", (Boolean) operation.get("started") ? "settled" : "not_started_proven");
        run.withObject("/delivery").put("state", "cancelled");
        return body;
    }

    private void accept(String session, ObjectNode body) {
        String run = body.required("childRunId").textValue();
        ObjectNode acceptance = json.createObjectNode().put("childRunId", run)
                .put("contentDigest", body.at("/resultRef/digest").textValue()).put("parentScopeId", session)
                .put("resultVersion", 1);
        acceptance.set("contentRef", body.get("resultRef"));
        acceptance.set("terminalReceiptRef", body.get("terminalReceiptRef"));
        acceptance.put("parentExecutionCallId", "tool".equals(body.get("completion").textValue())
                ? body.at("/run/executionCallId").textValue() : null);
        acceptance.set("run", run("settled", null, "accepted"));
        commit(session, "child_acceptance", acceptance, held(session, body.get("resultRef")),
                held(session, body.get("terminalReceiptRef")));
    }

    private CommitResource held(String session, JsonNode ref) {
        return resource(ref.get("kind").textValue(), records.readResource(tenant, session,
                ref.get("resourceId").textValue()));
    }

    private ObjectNode run(String state, String execution, String delivery) {
        ObjectNode run = json.createObjectNode().put("state", state).putNull("reason").putNull("definition")
                .putNull("executionCallId").putNull("effectId").putNull("dispatchId").putNull("deliveryId")
                .put("execution", execution).putNull("runtime");
        run.putObject("delivery").put("target", "session").put("state", delivery);
        return run;
    }

    void consumeDelivery(String session, String run) {
        ObjectNode body = (ObjectNode) records.childRunBody(tenant, session, run);
        assertThat(body.at("/run/delivery/state").asText()).isEqualTo("accepted");
        body.withObject("/run/delivery").put("state", "consumed");
        commit(session, "child_run", body);
    }

    private void commit(String session, String domain, JsonNode body, CommitResource... resources) {
        ExtensionRecordJournal journal = journals.get(session);
        var request = journal.requestDomain("delegation-" + commands++, domain, body, List.of(resources), 1_000);
        journal.commit(request);
        journal.committed(request);
    }

    private static CommitResource resource(String kind, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        return new CommitResource(ExtensionRecordJournal.resourceId((kind + text).getBytes(StandardCharsets.UTF_8)),
                kind, 1, bytes.length, ExtensionRecordJournal.sha256(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    private ObjectNode ref(CommitResource resource) {
        return json.createObjectNode().put("resourceId", resource.resourceId()).put("kind", resource.kind())
                .put("schemaVersion", 1).put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }

    /** Lets {@code millis} of database time pass for the ledger. */
    void elapse(long millis) {
        jdbc.update("UPDATE ma_operation SET available_at = GREATEST(available_at, ?) - ?,"
                + " claim_until = claim_until - ? WHERE tenant_id = ?", millis, millis, millis, tenant);
    }

    long databaseNow() {
        return jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
    }

    List<String> turnsOf(String session) {
        return jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY id",
                String.class, tenant, session);
    }

    List<String> sessionsOf(String workspace) {
        return jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ?",
                String.class, tenant, workspace);
    }
}
