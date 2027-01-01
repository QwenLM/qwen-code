package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

import static com.alibaba.qwen.code.managedagent.ManagedExtensionRecordStoreTest.commitDomain;
import static com.alibaba.qwen.code.managedagent.ManagedExtensionRecordStoreTest.hookRef;
import static com.alibaba.qwen.code.managedagent.ManagedExtensionRecordStoreTest.hookResource;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * The store-side rules of a delegation record (#22906): its Task names the
 * target only once the record does, and its result comes back through the
 * child acceptance.
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-extension-records;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedDelegationRecordStoreTest {
    private static final String TENANT = "tenant-extension";
    private static final String TARGET = "0d7f3c2e-5b6a-4e1f-8a9b-abcdef012345";

    @Autowired
    private JdbcManagedSessionStore sessionStore;

    @Autowired
    private ManagedTaskService tasks;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    private final CommitResource input = resource("managed-input", "input");
    private final CommitResource result = resource("managed-child-result",
            "result");
    private final CommitResource receipt = resource("managed-runtime-receipt",
            "receipt");
    private final String sessionId = UUID.randomUUID().toString();
    private ExtensionRecordJournal journal;
    private int commands;

    @BeforeEach
    void openSession() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id,"
                + " status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", TENANT,
                sessionId);
        journal = new ExtensionRecordJournal(sessionStore, TENANT,
                "workspace-extension", sessionId).open();
    }

    @Test
    void namesItsTargetOnTheTaskAndSettlesThroughAnAcceptance()
            throws IOException {
        ObjectNode body = started();
        commit("child_run", body, input);
        PublicTask planned = task();
        assertThat(planned.kind()).isEqualTo("session_delegation");
        assertThat(planned.state()).isEqualTo("pending");
        assertThat(planned.actionCapabilities()).containsExactly("cancel");
        assertThat(planned.childSessionId()).isNull();
        assertThat(planned.targetWorkspaceId()).isEqualTo("workspace-2");
        assertThat(planned.targetSessionId()).isNull();
        assertThat(planned.targetTurnId()).isNull();

        attach(body);
        PublicTask running = task();
        assertThat(running.state()).isEqualTo("running");
        assertThat(running.childSessionId()).isNull();
        assertThat(running.targetSessionId()).isEqualTo(TARGET);
        assertThat(running.targetTurnId()).isEqualTo("turn-2");
        var webShell = tasks.queryWebShellTasks(TENANT, TENANT, sessionId,
                null, 10).data().getFirst();
        assertThat(webShell.targetWorkspaceId()).isEqualTo("workspace-2");
        assertThat(webShell.targetSessionId()).isEqualTo(TARGET);
        assertThat(webShell.targetTurnId()).isEqualTo("turn-2");

        assertThat(running.stopRequested()).isFalse();
        body.put("stopRequested", true);
        commit("child_run", body);
        assertThat(task().stopRequested()).isTrue();

        step(body, "settled", "settled").put("stopReason", "completed");
        body.set("resultRef", hookRef(result));
        body.set("terminalReceiptRef", hookRef(receipt));
        body.withObject("/run/delivery").put("state", "accepting");
        ObjectNode acceptance = acceptance();
        assertRefused("must name a run that ended with its result committed",
                "child_acceptance", acceptance, result, receipt);
        commit("child_run", body, result, receipt);
        assertThat(task().state()).isEqualTo("completed");

        ObjectNode accepted = body.deepCopy();
        accepted.withObject("/run/delivery").put("state", "accepted");
        assertRefused("only with its acceptance record", "child_run",
                accepted);
        ObjectNode foreign = acceptance.deepCopy();
        foreign.put("parentExecutionCallId", "call-1");
        assertRefused("must attach the completion call its child run names",
                "child_acceptance", foreign, result, receipt);
        commit("child_acceptance", acceptance, result, receipt);
        commit("child_run", accepted);
        assertThat(task().actionCapabilities()).isEmpty();
    }

    @Test
    void refusesAnAcceptanceOfADelegationWithoutAResult() throws IOException {
        ObjectNode refused = started();
        commit("child_run", refused, input);
        step(refused, "failed", "not_started_proven").put("stopReason",
                "target_refused");
        refused.withObject("/run/delivery").put("state", "cancelled");
        commit("child_run", refused);
        PublicTask task = task();
        assertThat(task.state()).isEqualTo("failed");
        assertThat(task.targetWorkspaceId()).isEqualTo("workspace-2");
        assertThat(task.targetSessionId()).isNull();
        assertRefused("must name a run that ended with its result committed",
                "child_acceptance", acceptance(), result, receipt);
    }

    private void attach(ObjectNode body) {
        step(body, "admitted", "dispatch_started");
        commit("child_run", body);
        step(body, "running", "running_attached")
                .put("targetSessionId", TARGET).put("targetTurnId", "turn-2");
        commit("child_run", body);
    }

    private static ObjectNode step(ObjectNode body, String state,
            String execution) {
        body.withObject("/run").put("state", state).put("execution",
                execution);
        return body;
    }

    private ObjectNode started() throws IOException {
        ObjectNode body = ManagedChildRunRecordContractTest.fixtures()
                .required("templates").required("session_delegation")
                .deepCopy();
        body.put("ownerScopeId", sessionId);
        body.set("inputRef", hookRef(input));
        return body;
    }

    private ObjectNode acceptance() throws IOException {
        ObjectNode body = ManagedChildAcceptanceRecordContractTest.fixtures()
                .required("templates").required("child_acceptance").deepCopy();
        body.put("childRunId", "run-1").put("parentScopeId", sessionId)
                .put("contentDigest", result.digest())
                .putNull("parentExecutionCallId");
        body.set("contentRef", hookRef(result));
        body.set("terminalReceiptRef", hookRef(receipt));
        return body;
    }

    private PublicTask task() {
        return tasks.getPublicTask(TENANT, TENANT, sessionId,
                ManagedExtensionProjection.taskId(ManagedExtensionProjection
                        .recordKey(sessionId, "child_run", "run-1")));
    }

    private void commit(String domain, JsonNode record,
            CommitResource... resources) {
        commitDomain(journal, "delegation-" + commands++, domain, record,
                List.of(resources));
    }

    private void assertRefused(String message, String domain,
            JsonNode record, CommitResource... resources) {
        assertThatThrownBy(() -> journal.commit(journal.requestDomain(
                "delegation-" + commands++, domain, record,
                List.of(resources), 1_000)))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining(message);
    }

    private static CommitResource resource(String kind, String text) {
        return hookResource("delegation-" + text, kind,
                ("{\"text\":\"" + text + "\"}")
                        .getBytes(StandardCharsets.UTF_8));
    }
}
