package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.UnaryOperator;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-extension-records;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedExtensionRecordStoreTest {
    private static final String TENANT = "tenant-extension";
    private static final String WORKSPACE = "workspace-extension";

    @Autowired
    private JdbcManagedSessionStore sessionStore;

    @Autowired
    private JdbcManagedExtensionRecordStore records;

    @Autowired
    private ManagedAgentService agents;

    @Autowired
    private ManagedTaskService tasks;

    @Autowired
    private AgentStateStore state;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Test
    void limitsUsageTasksByRecordIdWithinTimestampTiesAndSessionScope() {
        String session = UUID.randomUUID().toString();
        String insert = "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id,"
                + " revision, task_kind, task_state, gmt_create, workspace_id, record_resource_id)"
                + " VALUES (?, ?, ?, ?, 1, ?, 'completed', 1000, 'workspace', 'resource')";
        jdbc.update(insert, TENANT, session, "child_run", "c", "workflow");
        jdbc.update(insert, TENANT, session, "child_run", "b", "child_agent");
        jdbc.update(insert, TENANT, session, "child_run", "a", "workflow");
        jdbc.update(insert, TENANT, session, "child_run", "0", "background_shell");
        jdbc.update(insert, TENANT, session, "monitor_run", "1", "child_agent");
        jdbc.update(insert, TENANT, session + "-other", "child_run", "2", "workflow");
        jdbc.update(insert, "other-tenant", session, "child_run", "3", "child_agent");
        assertThat(records.listUsageTasks(TENANT, session, 2))
                .extracting(JdbcManagedExtensionRecordStore.TaskRow::recordId).containsExactly("a", "b");
        assertThat(records.listUsageTasks(TENANT, session, 3))
                .extracting(JdbcManagedExtensionRecordStore.TaskRow::recordId).containsExactly("a", "b", "c");
    }

    @Test
    void commitsAndProjectsTheSharedMonitorChains() throws Exception {
        for (JsonNode chain : fixtures().required("monitorChainCases")) {
            String sessionId = UUID.randomUUID().toString();
            ExtensionRecordJournal journal = journal(sessionId);
            int index = 0;
            String taskId = null;
            for (JsonNode revision : chain.required("revisions")) {
                JsonNode monitor = revision.required("monitorRun");
                journal.commitMonitor("chain-" + index++, monitor,
                        revision.required("occurredAt").longValue());
                taskId = ManagedExtensionProjection.taskId(
                        ManagedExtensionProjection.recordKey(sessionId,
                                "monitor_run", monitor.required("monitorId")
                                        .textValue()));
                assertThat(records.findTask(TENANT, sessionId, taskId)
                        .orElseThrow().projection())
                        .as("%s revision %d", chain.required("id")
                                .textValue(), index)
                        .isEqualTo(ManagedExtensionProjectionContractTest
                                .view(revision.required("view")));
            }
            // The list lives in SQL: another store instance reads it alike.
            assertThat(new JdbcManagedExtensionRecordStore(jdbc, state)
                    .listTasks(TENANT, sessionId, null, null, 10).tasks())
                    .extracting(JdbcManagedExtensionRecordStore.TaskRow::taskId)
                    .containsExactly(taskId);
        }
    }

    @Test
    void commitsAndProjectsAChildRunChain() throws Exception {
        byte[] args = "{\"command\":\"yes\"}"
                .getBytes(StandardCharsets.UTF_8);
        CommitResource argsResource = new CommitResource(
                ExtensionRecordJournal.resourceId(args), "managed-tool-args",
                1, args.length, ExtensionRecordJournal.sha256(args),
                Base64.getEncoder().encodeToString(args));
        byte[] receipt = "{}".getBytes(StandardCharsets.UTF_8);
        CommitResource receiptResource = new CommitResource(
                ExtensionRecordJournal.resourceId(receipt),
                "managed-runtime-receipt", 1, receipt.length,
                ExtensionRecordJournal.sha256(receipt),
                Base64.getEncoder().encodeToString(receipt));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        ObjectNode rev1 = childRun("admitted", "intent", null, argsResource);
        var tx1 = journal.requestDomain("child-1", "child_run", rev1,
                List.of(argsResource), 1_000);
        journal.commit(tx1);
        journal.committed(tx1);
        ObjectNode rev2 = childRun("running", "dispatch_started", "binding-1", argsResource);
        var tx2 = journal.requestDomain("child-2", "child_run", rev2,
                List.of(), 2_000);
        journal.commit(tx2);
        journal.committed(tx2);
        ObjectNode rev3 = childRun("waiting", "running_attached", "binding-1", argsResource);
        rev3.set("startReceiptRef", hookRef(receiptResource));
        var tx3 = journal.requestDomain("child-3", "child_run", rev3,
                List.of(receiptResource), 3_000);
        journal.commit(tx3);
        journal.committed(tx3);
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "child_run",
                        "shell-x"));
        JdbcManagedExtensionRecordStore.TaskRow row = records
                .findTask(TENANT, sessionId, taskId).orElseThrow();
        assertThat(row.kind()).isEqualTo("background_shell");
        // #13746 F2: only a child Session kind names a child Session.
        assertThat(records.childSessionId(TENANT, sessionId, row)).isNull();
        assertThat(row.projection().state()).isEqualTo("waiting");
        assertThat(row.projection().runtimeState()).isEqualTo("ready");
        assertThat(row.projection().startedAt()).isEqualTo(2_000L);
        assertThat(row.projection().settledAt()).isNull();
        // H4f-c: a live background Shell takes a public cancel.
        assertThat(ManagedExtensionProjection.taskActions(row.kind(),
                row.projection().state())).containsExactly("cancel");
        // A revision naming a resource outside the transaction's closure is
        // refused, and nothing of it persists.
        String other = UUID.randomUUID().toString();
        ExtensionRecordJournal broken = journal(other);
        var bx1 = broken.requestDomain("broken-1", "child_run",
                childRun("admitted", "intent", null, argsResource),
                List.of(argsResource), 1_000);
        broken.commit(bx1);
        broken.committed(bx1);
        var bx2 = broken.requestDomain("broken-2", "child_run",
                childRun("running", "dispatch_started", "binding-1", argsResource),
                List.of(), 2_000);
        broken.commit(bx2);
        broken.committed(bx2);
        ObjectNode badAttach = childRun("waiting", "running_attached",
                "binding-1", argsResource);
        badAttach.set("startReceiptRef", hookRef(receiptResource));
        assertRefused("child_run names a resource the closure lacks", other,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> broken.commit(broken.requestDomain("broken-3",
                        "child_run", badAttach, List.of(), 3_000)));
        assertThat(records.listTasks(TENANT, other, null, null, 10).tasks())
                .extracting(JdbcManagedExtensionRecordStore.TaskRow::taskId)
                .containsExactly(ManagedExtensionProjection.taskId(
                        ManagedExtensionProjection.recordKey(other,
                                "child_run", "shell-x")));
    }

    @Test
    void commitsAndProjectsAChildAgentChainWithItsAcceptance() throws Exception {
        CommitResource inputResource = hookResource("input-x", "managed-input",
                "{\"prompt\":\"audit\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-x",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-x",
                "managed-runtime-receipt",
                "{\"outcome\":\"settled\"}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "child_run",
                        "run-x"));
        assertThat(records.findTask(TENANT, sessionId, taskId).orElseThrow()
                .kind()).isEqualTo("child_agent");
        assertThat(records.findTask(TENANT, sessionId, taskId).orElseThrow()
                .projection().state()).isEqualTo("completed");
        // The acceptance is a receipt, not a task: the child task alone shows.
        commitDomain(journal, "accept-1", "child_acceptance",
                acceptance(resultResource, receiptResource, "accepted"),
                List.of(resultResource, receiptResource));
        assertThat(records.listTasks(TENANT, sessionId, null, null, 10).tasks())
                .extracting(JdbcManagedExtensionRecordStore.TaskRow::taskId)
                .containsExactly(taskId);
        assertThat(records.listRecords(TENANT, sessionId, "child_acceptance"))
                .hasSize(1);
        commitDomain(journal, "accept-2", "child_acceptance",
                acceptance(resultResource, receiptResource, "consumed"),
                List.of(resultResource, receiptResource));
        assertThat(records.listRecords(TENANT, sessionId, "child_acceptance")
                .get(0).required("run").required("delivery")
                .required("state").textValue()).isEqualTo("consumed");
    }

    @Test
    void closesAScheduleOverItsPromptResource() throws Exception {
        ObjectNode schedule = ((ObjectNode) ManagedAutomationRecordContractTest
                .fixtures().get("templates").get("schedule")).deepCopy();
        // The template's promptRef names a resource this Session never held.
        String unheld = UUID.randomUUID().toString();
        ExtensionRecordJournal unheldJournal = journal(unheld);
        schedule.put("scheduleId", "prompt-schedule-" + unheld);
        schedule.put("targetSessionId", unheld);
        assertRefused("a Schedule citing a prompt the Session does not hold",
                unheld, ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> unheldJournal.commit(unheldJournal.requestDomain(
                        "schedule-1", "schedule", schedule, List.of(), 1_000)));
        CommitResource prompt = hookResource("prompt-x", "managed-prompt",
                "{\"prompt\":\"nightly build\"}".getBytes(StandardCharsets.UTF_8));
        schedule.set("promptRef", hookRef(prompt));
        String sessionId = UUID.randomUUID().toString();
        // H6b: a persistent definition lives in its target Session.
        ExtensionRecordJournal foreign = journal(sessionId);
        assertRefused("a persistent Schedule targeting another Session",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must be this Session",
                () -> foreign.commit(foreign.requestDomain("schedule-1",
                        "schedule", schedule, List.of(prompt), 1_000)));
        schedule.put("targetSessionId", sessionId);
        commitDomain(journal(sessionId), "schedule-1", "schedule", schedule,
                List.of(prompt));
    }

    @Test
    void bindsAutomationRunsToTheirLiveDefinition() throws Exception {
        JsonNode templates = ManagedAutomationRecordContractTest.fixtures()
                .get("templates");
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        CommitResource prompt = hookResource("prompt-a",
                "managed-automation-prompt",
                "Run it.".getBytes(StandardCharsets.UTF_8));
        ObjectNode schedule = ((ObjectNode) templates.get("schedule")).deepCopy();
        schedule.set("promptRef", hookRef(prompt));
        schedule.put("targetSessionId", sessionId);
        schedule.put("scheduleId", "schedule-" + sessionId);
        ObjectNode run = ((ObjectNode) templates.get("automation_run")).deepCopy();
        run.put("scheduleId", "schedule-" + sessionId);
        run.put("definitionRevision", 1);
        run.put("targetSessionId", sessionId);
        String occurrenceKey = run.get("occurrenceKey").asText();
        run.put("automationRunId", AutomationLedgerStore.automationRunId(
                "schedule-" + sessionId, occurrenceKey));
        // H6b: no definition, a stale revision and an underived id refuse
        // before anything is written; the bound run commits.
        assertRefused("a run without its definition", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must bind to its live definition",
                () -> journal.commit(journal.requestDomain("run-1",
                        "automation_run", run, List.of(), 1_000)));
        commitDomain(journal, "schedule-1", "schedule", schedule,
                List.of(prompt));
        ObjectNode stale = run.deepCopy();
        stale.put("definitionRevision", 2);
        assertRefused("a run at a stale definition revision", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must bind to its live definition",
                () -> journal.commit(journal.requestDomain("run-stale",
                        "automation_run", stale, List.of(), 1_000)));
        ObjectNode renamed = run.deepCopy();
        renamed.put("automationRunId", "run-1");
        assertRefused("a run whose id is not derived", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must be derived from its definition and occurrence",
                () -> journal.commit(journal.requestDomain("run-renamed",
                        "automation_run", renamed, List.of(), 1_000)));
        // A run citing gate output the Session does not hold refuses; the
        // same run with the resource commits, closed over it like a prompt.
        CommitResource gateOutput = hookResource("gate-1",
                "managed-automation-gate-output",
                "{\"gate\":\"./probe.sh\"}".getBytes(StandardCharsets.UTF_8));
        run.set("gateOutputRef", hookRef(gateOutput));
        assertRefused("a run citing gate output the Session does not hold",
                sessionId, ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                null, () -> journal.commit(journal.requestDomain("run-1",
                        "automation_run", run, List.of(), 1_000)));
        commitDomain(journal, "run-1", "automation_run", run,
                List.of(gateOutput));
        assertThat(records.findTask(TENANT, sessionId,
                ManagedExtensionProjection.taskId(ManagedExtensionProjection
                        .recordKey(sessionId, "automation_run",
                                run.get("automationRunId").asText())))
                .orElseThrow().kind()).isEqualTo("automation_run");
    }

    @ParameterizedTest
    @CsvSource({"true,true,settled", "false,true,failed", "true,true,cancelled",
            "true,false,settled", "false,false,cancelled"})
    void automationTerminalFlagCommitsWithTheValidatedProjection(
            boolean occurrenceFirst, boolean taskKind, String terminalState) throws Exception {
        JsonNode templates = ManagedAutomationRecordContractTest.fixtures().get("templates");
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        var ledger = new JdbcAutomationLedgerStore(jdbc);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        CommitResource prompt = hookResource("prompt-flag", "managed-automation-prompt",
                "Run it.".getBytes(StandardCharsets.UTF_8));
        ObjectNode schedule = templates.get("schedule").deepCopy();
        String scheduleId = "schedule-" + sessionId;
        schedule.put("scheduleId", scheduleId).put("targetSessionId", sessionId);
        schedule.set("promptRef", hookRef(prompt));
        commitDomain(journal, "schedule-1", "schedule", schedule, List.of(prompt));
        ObjectNode run = templates.get("automation_run").deepCopy();
        run.put("scheduleId", scheduleId).put("definitionRevision", 1).put("targetSessionId", sessionId);
        String key = run.get("occurrenceKey").asText();
        run.put("automationRunId", AutomationLedgerStore.automationRunId(scheduleId, key));
        long fence = ledger.claim(TENANT, scheduleId, "owner", Long.MAX_VALUE, 1);
        var decision = AutomationLedgerStore.OccurrenceRow.decision(
                ledger.findSchedule(TENANT, scheduleId).orElseThrow(), key, null,
                "manual", "fired", "original", fence, 100);
        if (occurrenceFirst) {
            ledger.recordOccurrence(decision, "owner");
            assertThat(ledger.countActive(TENANT, scheduleId)).isEqualTo(1);
        }
        commitDomain(journal, "run-1", "automation_run", run, List.of());
        if (!taskKind) {
            jdbc.update("UPDATE ma_session_record SET task_kind = NULL, task_state = NULL"
                            + " WHERE tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?",
                    TENANT, sessionId, decision.runId());
        }
        run.withObject("/run").put("state", "running");
        commitDomain(journal, "run-2", "automation_run", run, List.of());
        run.withObject("/run").put("state", terminalState);
        var terminal = journal.requestDomain("run-3", "automation_run", run, List.of(), 2_000);
        tx.executeWithoutResult(status -> {
            journal.commit(terminal);
            if (occurrenceFirst) {
                assertThat(ledger.countActive(TENANT, scheduleId)).isEqualTo(taskKind ? 0 : 1);
            }
            status.setRollbackOnly();
        });
        assertThat(jdbc.queryForObject("SELECT task_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?", String.class,
                TENANT, sessionId, decision.runId()))
                .isEqualTo(taskKind ? "running" : null);
        if (occurrenceFirst) {
            assertThat(ledger.countActive(TENANT, scheduleId)).isEqualTo(1);
        }
        journal.commit(terminal);
        journal.committed(terminal);
        if (!occurrenceFirst) {
            tx.executeWithoutResult(status -> {
                ledger.recordOccurrence(decision, "owner");
                assertThat(ledger.countActive(TENANT, scheduleId)).isEqualTo(taskKind ? 0 : 1);
                status.setRollbackOnly();
            });
            assertThat(ledger.findOccurrence(TENANT, scheduleId, key)).isEmpty();
            ledger.recordOccurrence(decision, "owner");
        }
        assertThat(ledger.countActive(TENANT, scheduleId)).isEqualTo(taskKind ? 0 : 1);
        assertThat(ledger.findOccurrence(TENANT, scheduleId, key).orElseThrow()).isEqualTo(decision);
        assertThat(jdbc.queryForObject("SELECT is_run_terminal FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                Integer.class, TENANT, scheduleId, key)).isEqualTo(taskKind ? 1 : 0);
    }

    @Test
    void refusesAChildAcceptanceWithoutItsTarget() throws Exception {
        CommitResource inputResource = hookResource("input-y", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-y",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource otherContent = hookResource("result-z",
                "managed-child-result",
                "{\"summary\":\"changed\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-y",
                "managed-runtime-receipt", "{}".getBytes(StandardCharsets.UTF_8));
        String missingChild = UUID.randomUUID().toString();
        ExtensionRecordJournal missingJournal = journal(missingChild);
        assertRefused("an acceptance without its child run", missingChild,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must name a child Session run of this Session",
                () -> missingJournal.commit(missingJournal.requestDomain(
                        "accept-1", "child_acceptance",
                        acceptance(resultResource, receiptResource, "accepted"),
                        List.of(resultResource, receiptResource), 1_000)));
        String running = UUID.randomUUID().toString();
        ExtensionRecordJournal runningJournal = journal(running);
        commitDomain(runningJournal, "agent-1", "child_run",
                childAgent(running, "sent", "admitted", "intent", null,
                        inputResource),
                List.of(inputResource));
        assertRefused("an acceptance before the result", running,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must name a run that ended with its result committed",
                () -> runningJournal.commit(runningJournal.requestDomain(
                        "accept-1", "child_acceptance",
                        acceptance(resultResource, receiptResource, "accepted"),
                        List.of(resultResource, receiptResource), 1_000)));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        ObjectNode foreign = acceptance(resultResource, receiptResource,
                "accepted");
        foreign.put("parentScopeId", "scope-other");
        assertRefused("an acceptance with a foreign scope", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must match its child run scope and result version",
                () -> journal.commit(journal.requestDomain("accept-1",
                        "child_acceptance", foreign,
                        List.of(resultResource, receiptResource), 1_000)));
        ObjectNode missing = acceptance(resultResource, receiptResource,
                "accepted");
        missing.withObject("/contentRef").put("resourceId", "never-committed");
        assertRefused("an acceptance citing a resource the Session does not"
                        + " hold", sessionId,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> journal.commit(journal.requestDomain("accept-missing",
                        "child_acceptance", missing, List.of(), 1_000)));
        commitDomain(journal, "accept-1", "child_acceptance",
                acceptance(resultResource, receiptResource, "accepted"),
                List.of(resultResource, receiptResource));
        assertRefused("a redelivery with conflicting content", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must bind the result and receipt",
                () -> journal.commit(journal.requestDomain("accept-2",
                        "child_acceptance",
                        acceptance(otherContent, receiptResource, "accepted"),
                        List.of(otherContent, receiptResource), 1_000)));
    }

    @Test
    void bindsAChildAcceptanceToItsRunKindCallReceiptAndClosure()
            throws Exception {
        CommitResource argsResource = hookResource("args-w",
                "managed-tool-args",
                "{\"command\":\"yes\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource inputResource = hookResource("input-w", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-w",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-w",
                "managed-runtime-receipt", "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource otherReceipt = hookResource("receipt-v",
                "managed-runtime-receipt",
                "{\"other\":1}".getBytes(StandardCharsets.UTF_8));
        // An acceptance naming a background Shell's record is not a child
        // agent's acceptance, whatever it carries.
        String shellSession = UUID.randomUUID().toString();
        ExtensionRecordJournal shellJournal = journal(shellSession);
        commitDomain(shellJournal, "shell-1", "child_run",
                childRun("admitted", "intent", null, argsResource),
                List.of(argsResource));
        ObjectNode namingShell = acceptance(resultResource, receiptResource,
                "accepted");
        namingShell.put("childRunId", "shell-x");
        assertRefused("an acceptance naming a background Shell", shellSession,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must name a child Session run of this Session",
                () -> shellJournal.commit(shellJournal.requestDomain(
                        "accept-1", "child_acceptance", namingShell,
                        List.of(resultResource, receiptResource), 1_000)));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        // A "sent" child returns through a notification input, never a call.
        ObjectNode withCall = acceptance(resultResource, receiptResource,
                "accepted");
        withCall.put("parentExecutionCallId", "call-x");
        assertRefused("an acceptance attaching a call to a sent child",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must attach the completion call its child run names",
                () -> journal.commit(journal.requestDomain("accept-1",
                        "child_acceptance", withCall,
                        List.of(resultResource, receiptResource), 1_000)));
        // Same content, another receipt: the receipt binds on its own.
        assertRefused("an acceptance citing another terminal receipt",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must bind the result and receipt",
                () -> journal.commit(journal.requestDomain("accept-1",
                        "child_acceptance",
                        acceptance(resultResource, otherReceipt, "accepted"),
                        List.of(resultResource, otherReceipt), 1_000)));
        // A child agent's launch input closes over the Session's resources.
        String unheld = UUID.randomUUID().toString();
        ExtensionRecordJournal unheldJournal = journal(unheld);
        assertRefused("a child agent launch citing an input the Session"
                        + " does not hold", unheld,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> unheldJournal.commit(unheldJournal.requestDomain(
                        "agent-1", "child_run",
                        childAgent(unheld, "sent", "admitted", "intent", null,
                                inputResource),
                        List.of(), 1_000)));
        // So do the result and receipt its settling revision names.
        String unheldResult = UUID.randomUUID().toString();
        ExtensionRecordJournal resultJournal = journal(unheldResult);
        commitDomain(resultJournal, "agent-1", "child_run",
                childAgent(unheldResult, "sent", "admitted", "intent", null,
                        inputResource),
                List.of(inputResource));
        ObjectNode dispatching = childAgent(unheldResult, "sent", "running",
                "dispatch_started", "binding-1", inputResource);
        dispatching.withObject("/run").put("dispatchId", "dispatch-1");
        commitDomain(resultJournal, "agent-2", "child_run", dispatching,
                List.of());
        ObjectNode attached = childAgent(unheldResult, "sent", "running",
                "running_attached", "binding-1", inputResource);
        attached.withObject("/run").put("dispatchId", "dispatch-1");
        attached.put("childSessionId", "session-child");
        commitDomain(resultJournal, "agent-3", "child_run", attached,
                List.of());
        ObjectNode settled = childAgent(unheldResult, "sent", "settled",
                "settled", "binding-1", inputResource);
        settled.withObject("/run").put("dispatchId", "dispatch-1");
        settled.put("childSessionId", "session-child");
        settled.put("stopReason", "completed");
        settled.set("resultRef", hookRef(resultResource));
        settled.set("terminalReceiptRef", hookRef(receiptResource));
        assertRefused("a settled child agent citing a result the Session"
                        + " does not hold", unheldResult,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> resultJournal.commit(resultJournal.requestDomain(
                        "agent-4", "child_run", settled,
                        List.of(receiptResource), 4_000)));
    }

    @Test
    void bindsAnAcceptanceToTheChildRunItNamesNotItsSibling()
            throws Exception {
        CommitResource inputResource = hookResource("input-s", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-s",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-s",
                "managed-runtime-receipt",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        ObjectNode sibling = childAgent(sessionId, "sent", "admitted",
                "intent", null, inputResource);
        sibling.put("childRunId", "run-y");
        commitDomain(journal, "agent-b", "child_run", sibling,
                List.of(inputResource));
        ObjectNode claimingSibling = acceptance(resultResource,
                receiptResource, "accepted");
        claimingSibling.put("childRunId", "run-y");
        assertRefused("an acceptance naming its sibling child run's unended"
                        + " chain", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must name a run that ended with its result committed",
                () -> journal.commit(journal.requestDomain("accept-1",
                        "child_acceptance", claimingSibling,
                        List.of(resultResource, receiptResource), 1_000)));
    }

    /** A child agent body reshaped into the workflow kind (H4c): the pin
     * names the workflow revision the launch runs. */
    private static ObjectNode workflow(ObjectNode body) {
        body.put("kind", "workflow");
        ObjectNode definition = body.withObject("/run")
                .withObject("/definition");
        definition.put("definitionId", "workflow-review");
        definition.put("definitionRevision", 3);
        definition.put("definitionDigest", "9".repeat(64));
        return body;
    }

    @Test
    void commitsAWorkflowChainUnderTheChildSessionRules() throws Exception {
        CommitResource inputResource = hookResource("input-w", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-w",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-w",
                "managed-runtime-receipt",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        ObjectNode foreign = workflow(childAgent(sessionId, "sent",
                "admitted", "intent", null, inputResource));
        foreign.put("rootSessionId", "session-other");
        assertRefused("a first-level workflow rooted at another Session",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "rootSessionId must be this Session for a first-level child",
                () -> journal.commit(journal.requestDomain("agent-0",
                        "child_run", foreign, List.of(inputResource), 500)));
        settleChildSessionChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource,
                ManagedExtensionRecordStoreTest::workflow);
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "child_run",
                        "run-x"));
        var task = records.findTask(TENANT, sessionId, taskId).orElseThrow();
        assertThat(task.kind()).isEqualTo("workflow");
        assertThat(task.projection().state()).isEqualTo("completed");
        assertThat(task.projection().definitionRevision()).isEqualTo(3L);
        // The acceptance gate and its reverse bind a workflow run exactly
        // as they bind a child agent.
        ObjectNode accepted = workflow(childAgent(sessionId, "sent",
                "settled", "settled", "binding-1", inputResource));
        accepted.withObject("/run").put("dispatchId", "dispatch-1");
        accepted.put("childSessionId", "session-child");
        accepted.put("stopReason", "completed");
        accepted.set("resultRef", hookRef(resultResource));
        accepted.set("terminalReceiptRef", hookRef(receiptResource));
        accepted.withObject("/run").withObject("/delivery")
                .put("state", "accepted");
        assertRefused("a workflow delivery reaching accepted ahead of its"
                        + " acceptance", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "reaches accepted or consumed only with its acceptance record",
                () -> journal.commit(journal.requestDomain("agent-5",
                        "child_run", accepted, List.of(), 5_000)));
        commitDomain(journal, "accept-1", "child_acceptance",
                acceptance(resultResource, receiptResource, "accepted"),
                List.of(resultResource, receiptResource));
        commitDomain(journal, "agent-6", "child_run", accepted, List.of());
        assertThat(records.listRecords(TENANT, sessionId, "child_run")
                .get(0).required("run").required("delivery")
                .required("state").textValue()).isEqualTo("accepted");
    }

    @Test
    void refusesAFirstLevelChildAgentRootedAtAnotherSession()
            throws Exception {
        CommitResource inputResource = hookResource("input-r", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        ObjectNode foreign = childAgent(sessionId, "sent", "admitted",
                "intent", null, inputResource);
        foreign.put("rootSessionId", "session-other");
        assertRefused("a first-level child agent rooted at another Session",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "rootSessionId must be this Session for a first-level child",
                () -> journal.commit(journal.requestDomain("agent-1",
                        "child_run", foreign, List.of(inputResource), 1_000)));
    }

    @Test
    void bindsAToolCompletionAcceptanceToItsCompletionCall()
            throws Exception {
        CommitResource inputResource = hookResource("input-t", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-t",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-t",
                "managed-runtime-receipt",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "tool", journal, inputResource,
                resultResource, receiptResource);
        // A "tool" child's result attaches to the parent's start call.
        ObjectNode noCall = acceptance(resultResource, receiptResource,
                "accepted");
        assertRefused("a tool-completion acceptance without its completion"
                        + " call", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "must attach the completion call its child run names",
                () -> journal.commit(journal.requestDomain("accept-1",
                        "child_acceptance", noCall,
                        List.of(resultResource, receiptResource), 1_000)));
        ObjectNode withCall = acceptance(resultResource, receiptResource,
                "accepted");
        withCall.put("parentExecutionCallId", "call-x");
        commitDomain(journal, "accept-2", "child_acceptance", withCall,
                List.of(resultResource, receiptResource));
        assertThat(records.listRecords(TENANT, sessionId,
                "child_acceptance")).hasSize(1);
    }

    @Test
    void gatesAChildRunDeliveryOnItsAcceptanceRecord() throws Exception {
        CommitResource inputResource = hookResource("input-g", "managed-input",
                "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-g",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-g",
                "managed-runtime-receipt",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        // The acceptance is authoritative: accepted/consumed before it is
        // refused, unknown/rejected after it is refused, and the relay's
        // accepting -> unknown retry stays legal while it is absent.
        ObjectNode unknown = childAgent(sessionId, "sent", "settled",
                "settled", "binding-1", inputResource);
        unknown.withObject("/run").put("dispatchId", "dispatch-1");
        unknown.put("childSessionId", "session-child");
        unknown.put("stopReason", "completed");
        unknown.set("resultRef", hookRef(resultResource));
        unknown.set("terminalReceiptRef", hookRef(receiptResource));
        unknown.withObject("/run").withObject("/delivery")
                .put("state", "unknown");
        ObjectNode accepted = unknown.deepCopy();
        accepted.withObject("/run").withObject("/delivery").put("state",
                "accepted");
        assertRefused("a delivery reaching accepted ahead of its acceptance",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "reaches accepted or consumed only with its acceptance record",
                () -> journal.commit(journal.requestDomain("agent-5",
                        "child_run", accepted, List.of(), 5_000)));
        commitDomain(journal, "agent-6", "child_run", unknown, List.of());
        assertRefused("a delivery still reaching accepted without it",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "reaches accepted or consumed only with its acceptance record",
                () -> journal.commit(journal.requestDomain("agent-7",
                        "child_run", accepted, List.of(), 7_000)));
        // The same requirement's second pre-acceptance disjunct:
        // `consumed` past the first commit must also refuse.
        ObjectNode consumedPre = unknown.deepCopy();
        consumedPre.withObject("/run").withObject("/delivery").put("state",
                "consumed");
        assertRefused("a delivery reaching consumed without its acceptance",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "reaches accepted or consumed only with its acceptance record",
                () -> journal.commit(journal.requestDomain("agent-7b",
                        "child_run", consumedPre, List.of(), 7_500)));
        commitDomain(journal, "accept-1", "child_acceptance",
                acceptance(resultResource, receiptResource, "accepted"),
                List.of(resultResource, receiptResource));
        ObjectNode rejected = unknown.deepCopy();
        rejected.withObject("/run").withObject("/delivery").put("state",
                "rejected");
        assertRefused("a delivery retracting after its acceptance",
                sessionId, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "cannot go unknown or rejected after its acceptance record",
                () -> journal.commit(journal.requestDomain("agent-8",
                        "child_run", rejected, List.of(), 8_000)));
        commitDomain(journal, "agent-9", "child_run", accepted, List.of());
        // And the consumed-with-acceptance commit lands (settlement
        // vocabulary, not a refusal).
        ObjectNode consumed = unknown.deepCopy();
        consumed.withObject("/run").withObject("/delivery").put("state",
                "consumed");
        commitDomain(journal, "agent-9b", "child_run", consumed, List.of());
        assertThat(records.listRecords(TENANT, sessionId, "child_run")
                .get(0).required("run").required("delivery")
                .required("state").textValue()).isEqualTo("consumed");
    }

    // FG10b: the relay can classify its ledger row after acceptance but
    // before the parent's wake Turn reads the result, leaving the mirror
    // `pending`. The consuming revision must correct that row in the same
    // transaction, and never touch another run's row.
    @Test
    void correctsAClassifiedChildResultMirrorWhenConsumptionCommits()
            throws Exception {
        CommitResource inputResource = hookResource("input-m",
                "managed-input", "{}".getBytes(StandardCharsets.UTF_8));
        CommitResource resultResource = hookResource("result-m",
                "managed-child-result",
                "{\"summary\":\"clean\"}".getBytes(StandardCharsets.UTF_8));
        CommitResource receiptResource = hookResource("receipt-m",
                "managed-runtime-receipt",
                "{}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        settleChildAgentChain(sessionId, "sent", journal, inputResource,
                resultResource, receiptResource);
        commitDomain(journal, "accept-1", "child_acceptance",
                acceptance(resultResource, receiptResource, "accepted"),
                List.of(resultResource, receiptResource));
        ObjectNode accepted = childAgent(sessionId, "sent", "settled",
                "settled", "binding-1", inputResource);
        accepted.withObject("/run").put("dispatchId", "dispatch-1");
        accepted.put("childSessionId", "session-child");
        accepted.put("stopReason", "completed");
        accepted.set("resultRef", hookRef(resultResource));
        accepted.set("terminalReceiptRef", hookRef(receiptResource));
        accepted.withObject("/run").withObject("/delivery").put("state",
                "accepted");
        commitDomain(journal, "agent-5", "child_run", accepted, List.of());
        for (String run : List.of("run-x", "run-other")) {
            jdbc.update("INSERT INTO ma_delivery ("
                            + " delivery_kind, tenant_id, source_scope_id,"
                            + " source_session_id, target_session_id,"
                            + " delivery_id, creation_key, payload_json,"
                            + " transport_state, reception_state,"
                            + " consumption_state, gmt_create, gmt_modified)"
                            + " VALUES ('CHILD_RESULT', ?, ?, 'session-child',"
                            + " ?, ?, 'creation', '{}', 'delivered', 'accepted',"
                            + " 'pending', 1, 1)",
                    TENANT, sessionId, sessionId, run);
        }
        ObjectNode consumed = accepted.deepCopy();
        consumed.withObject("/run").withObject("/delivery").put("state",
                "consumed");
        commitDomain(journal, "agent-6", "child_run", consumed, List.of());
        assertThat(mirror(sessionId, "run-x"))
                .isEqualTo("delivered/accepted/consumed");
        assertThat(mirror(sessionId, "run-other"))
                .isEqualTo("delivered/accepted/pending");
    }

    private String mirror(String sessionId, String run) {
        return jdbc.queryForObject("SELECT CONCAT(transport_state, '/',"
                        + " reception_state, '/', consumption_state) FROM"
                        + " ma_delivery WHERE tenant_id = ? AND delivery_kind ="
                        + " 'CHILD_RESULT' AND source_scope_id = ? AND"
                        + " delivery_id = ?", String.class, TENANT,
                sessionId, run);
    }

    /** Commits a child agent through its settled result. */
    // H4f: a child task's cancel is advertised from its projection, its
    // committed stop request is what the cancel delivery reads back, and
    // every view change — the stop request's draining included — rides the
    // same bounded per-task journal H3 built (#13746 F2).
    @Test
    void aChildAgentTaskCarriesItsCancelAndItsEventsThroughTheStop()
            throws Exception {
        CommitResource inputResource = hookResource("input-stop",
                "managed-input",
                "{\"prompt\":\"audit\"}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                + " session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", TENANT,
                sessionId);
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                + " version, user_id, actor_present, actor_subject_id,"
                + " gmt_create) VALUES (?, ?, 1, ?, FALSE, NULL, 1)",
                TENANT, sessionId, TENANT);
        ExtensionRecordJournal journal = journal(sessionId);
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "child_run",
                        "run-x"));
        commitDomain(journal, "stop-1", "child_run", childAgent(sessionId,
                "sent", "admitted", "intent", null, inputResource),
                List.of(inputResource));
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .actionCapabilities()).containsExactly("cancel");
        ObjectNode attached = childAgent(sessionId, "sent", "running",
                "running_attached", "binding-1", inputResource);
        attached.withObject("/run").put("dispatchId", "dispatch-1");
        attached.put("childSessionId", "session-child");
        ObjectNode dispatching = attached.deepCopy();
        dispatching.withObject("/run").put("execution", "dispatch_started");
        dispatching.putNull("childSessionId");
        commitDomain(journal, "stop-2", "child_run", dispatching, List.of());
        // #13746 F2: no child Session is named before the attach records it.
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .childSessionId()).isNull();
        assertThat(tasks.getWebShellTask(TENANT, TENANT, sessionId, taskId)
                .childSessionId()).isNull();
        commitDomain(journal, "stop-3", "child_run", attached, List.of());
        // From the attach on, both surfaces name it, on detail and list.
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .childSessionId()).isEqualTo("session-child");
        assertThat(tasks.listPublicTasks(TENANT, TENANT, sessionId, null, 10)
                .data().getFirst().childSessionId())
                .isEqualTo("session-child");
        assertThat(tasks.getWebShellTask(TENANT, TENANT, sessionId, taskId)
                .childSessionId()).isEqualTo("session-child");
        assertThat(tasks.queryWebShellTasks(TENANT, TENANT, sessionId, null,
                10).data().getFirst().childSessionId())
                .isEqualTo("session-child");
        ObjectNode stopping = attached.deepCopy();
        stopping.put("stopRequested", true);
        commitDomain(journal, "stop-4", "child_run", stopping, List.of());
        var stopped = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(stopped.state()).isEqualTo("running");
        assertThat(stopped.runtimeState()).isEqualTo("draining");
        // Requests coalesce: a stop already recorded still takes a cancel.
        assertThat(stopped.actionCapabilities()).containsExactly("cancel");
        // A Session that is not active admits no new cancel, so its live
        // tasks advertise none, on both surfaces.
        jdbc.update("UPDATE ma_session SET status = 'CLOSING'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT,
                sessionId);
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .actionCapabilities()).isEmpty();
        assertThat(tasks.queryWebShellTasks(TENANT, TENANT, sessionId, null,
                10).data().getFirst().actionCapabilities()).isEmpty();
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT,
                sessionId);
        assertThat(tasks.queryWebShellTasks(TENANT, TENANT, sessionId, null,
                10).data().getFirst().actionCapabilities())
                .containsExactly("cancel");
        var target = records.findTaskTarget(TENANT, sessionId, taskId)
                .orElseThrow();
        assertThat(target.domain()).isEqualTo("child_run");
        assertThat(target.recordId()).isEqualTo("run-x");
        assertThat(target.kind()).isEqualTo("child_agent");
        assertThat(target.body().path("stopRequested").booleanValue())
                .isTrue();
        assertThat(records.findTaskTarget(TENANT, sessionId,
                "task_missing")).isEmpty();
        ObjectNode cancelled = stopping.deepCopy();
        cancelled.put("stopReason", "stop_requested");
        cancelled.withObject("/run").put("state", "cancelled")
                .put("execution", "settled");
        cancelled.withObject("/run/delivery").put("state", "cancelled");
        commitDomain(journal, "stop-5", "child_run", cancelled, List.of());
        var settled = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(settled.state()).isEqualTo("cancelled");
        assertThat(settled.actionCapabilities()).isEmpty();
        // The settled run keeps naming the child that carries its output.
        assertThat(settled.childSessionId()).isEqualTo("session-child");
        var events = tasks.listPublicTaskEvents(TENANT, TENANT, sessionId,
                taskId, null, 20);
        assertThat(events.data())
                .extracting(event -> event.state() + "/"
                        + event.runtimeState())
                .containsExactly("pending/unbound", "running/provisioning",
                        "running/ready", "running/draining",
                        "cancelled/null");
        assertThat(settled.outputCursor()).isEqualTo(
                events.data().get(events.data().size() - 1).cursor());
    }

    // H4f-b: the same cancel pin for the workflow kind — the advertised
    // action at each step, the draining runtime, the journaled events and
    // the output cursor are the child_agent one's, read off a workflow
    // chain.
    @Test
    void aWorkflowTaskCarriesItsCancelAndItsEventsThroughTheStop()
            throws Exception {
        CommitResource inputResource = hookResource("input-stop-wf",
                "managed-input",
                "{\"script\":\"return 1\"}".getBytes(StandardCharsets.UTF_8));
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", TENANT,
                sessionId);
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                + " version, user_id, actor_present, actor_subject_id,"
                + " gmt_create) VALUES (?, ?, 1, ?, FALSE, NULL, 1)",
                TENANT, sessionId, TENANT);
        ExtensionRecordJournal journal = journal(sessionId);
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "child_run",
                        "run-x"));
        commitDomain(journal, "stop-1", "child_run", workflow(childAgent(
                sessionId, "sent", "admitted", "intent", null,
                inputResource)), List.of(inputResource));
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .actionCapabilities()).containsExactly("cancel");
        ObjectNode attached = workflow(childAgent(sessionId, "sent",
                "running", "running_attached", "binding-1", inputResource));
        attached.withObject("/run").put("dispatchId", "dispatch-1");
        attached.put("childSessionId", "session-child");
        ObjectNode dispatching = attached.deepCopy();
        dispatching.withObject("/run").put("execution", "dispatch_started");
        dispatching.putNull("childSessionId");
        commitDomain(journal, "stop-2", "child_run", dispatching,
                List.of());
        commitDomain(journal, "stop-3", "child_run", attached, List.of());
        // #13746 F2: a workflow child names its Session like a child agent.
        assertThat(tasks.getPublicTask(TENANT, TENANT, sessionId, taskId)
                .childSessionId()).isEqualTo("session-child");
        ObjectNode stopping = attached.deepCopy();
        stopping.put("stopRequested", true);
        commitDomain(journal, "stop-4", "child_run", stopping, List.of());
        var stopped = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(stopped.state()).isEqualTo("running");
        assertThat(stopped.runtimeState()).isEqualTo("draining");
        // Requests coalesce: a stop already recorded still takes a cancel.
        assertThat(stopped.actionCapabilities()).containsExactly("cancel");
        var target = records.findTaskTarget(TENANT, sessionId, taskId)
                .orElseThrow();
        assertThat(target.domain()).isEqualTo("child_run");
        assertThat(target.recordId()).isEqualTo("run-x");
        assertThat(target.kind()).isEqualTo("workflow");
        assertThat(target.body().path("stopRequested").booleanValue())
                .isTrue();
        ObjectNode cancelled = stopping.deepCopy();
        cancelled.put("stopReason", "stop_requested");
        cancelled.withObject("/run").put("state", "cancelled")
                .put("execution", "settled");
        cancelled.withObject("/run/delivery").put("state", "cancelled");
        commitDomain(journal, "stop-5", "child_run", cancelled, List.of());
        var settled = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(settled.state()).isEqualTo("cancelled");
        assertThat(settled.actionCapabilities()).isEmpty();
        var events = tasks.listPublicTaskEvents(TENANT, TENANT, sessionId,
                taskId, null, 20);
        assertThat(events.data())
                .extracting(event -> event.state() + "/"
                        + event.runtimeState())
                .containsExactly("pending/unbound", "running/provisioning",
                        "running/ready", "running/draining",
                        "cancelled/null");
        assertThat(settled.outputCursor()).isEqualTo(
                events.data().get(events.data().size() - 1).cursor());
    }

    static void settleChildAgentChain(String sessionId,
            String completion, ExtensionRecordJournal journal,
            CommitResource inputResource, CommitResource resultResource,
            CommitResource receiptResource) {
        settleChildSessionChain(sessionId, completion, journal,
                inputResource, resultResource, receiptResource,
                body -> body);
    }

    /** Commits a child Session run through its settled result, each body
     * shaped into its kind by {@code shape}. */
    static void settleChildSessionChain(String sessionId,
            String completion, ExtensionRecordJournal journal,
            CommitResource inputResource, CommitResource resultResource,
            CommitResource receiptResource,
            UnaryOperator<ObjectNode> shape) {
        commitDomain(journal, "agent-1", "child_run",
                shape.apply(childAgent(sessionId, completion, "admitted",
                        "intent", null, inputResource)),
                List.of(inputResource));
        ObjectNode dispatching = shape.apply(childAgent(sessionId, completion,
                "running", "dispatch_started", "binding-1", inputResource));
        dispatching.withObject("/run").put("dispatchId", "dispatch-1");
        commitDomain(journal, "agent-2", "child_run", dispatching, List.of());
        ObjectNode attached = shape.apply(childAgent(sessionId, completion,
                "running", "running_attached", "binding-1", inputResource));
        attached.withObject("/run").put("dispatchId", "dispatch-1");
        attached.put("childSessionId", "session-child");
        commitDomain(journal, "agent-3", "child_run", attached, List.of());
        ObjectNode settled = shape.apply(childAgent(sessionId, completion,
                "settled", "settled", "binding-1", inputResource));
        settled.withObject("/run").put("dispatchId", "dispatch-1");
        settled.put("childSessionId", "session-child");
        settled.put("stopReason", "completed");
        settled.set("resultRef", hookRef(resultResource));
        settled.set("terminalReceiptRef", hookRef(receiptResource));
        commitDomain(journal, "agent-4", "child_run", settled,
                List.of(resultResource, receiptResource));
    }

    private static ObjectNode acceptance(CommitResource content,
            CommitResource receipt, String deliveryState) {
        ObjectNode body = JsonNodeFactory.instance.objectNode();
        body.put("childRunId", "run-x");
        body.put("parentScopeId", "scope-x");
        body.putNull("parentExecutionCallId");
        body.put("resultVersion", 1);
        body.set("contentRef", hookRef(content));
        body.put("contentDigest", content.digest());
        body.set("terminalReceiptRef", hookRef(receipt));
        ObjectNode run = JsonNodeFactory.instance.objectNode();
        run.put("state", "settled");
        run.putNull("reason");
        run.putNull("definition");
        run.putNull("executionCallId");
        run.putNull("effectId");
        run.putNull("dispatchId");
        run.putNull("deliveryId");
        run.putNull("execution");
        run.putNull("runtime");
        ObjectNode delivery = JsonNodeFactory.instance.objectNode();
        delivery.put("target", "session");
        delivery.put("state", deliveryState);
        run.set("delivery", delivery);
        body.set("run", run);
        return body;
    }

    static ObjectNode childAgent(String sessionId, String completion,
            String state, String execution, String runtimeBinding,
            CommitResource inputResource) {
        ObjectNode body = JsonNodeFactory.instance.objectNode();
        body.put("kind", "child_agent");
        body.put("childRunId", "run-x");
        body.put("ownerScopeId", "scope-x");
        // A first-level child's root is the Session that owns this journal.
        body.put("rootSessionId", sessionId);
        body.put("depth", 1);
        body.put("completion", completion);
        body.set("inputRef", hookRef(inputResource));
        body.put("workspaceMode", "shared");
        body.put("workingDirectory", ".");
        body.putNull("childSessionId");
        body.putNull("predecessorChildRunId");
        body.put("resultVersion", 1);
        body.putNull("resultRef");
        body.putNull("terminalReceiptRef");
        body.putNull("stopReason");
        body.put("stopRequested", false);
        ObjectNode run = JsonNodeFactory.instance.objectNode();
        run.put("state", state);
        run.putNull("reason");
        ObjectNode definition = JsonNodeFactory.instance.objectNode();
        definition.put("definitionId", "agent-def-1");
        definition.put("definitionRevision", 1);
        definition.put("definitionDigest", "f".repeat(64));
        run.set("definition", definition);
        run.put("executionCallId", "call-x");
        run.putNull("effectId");
        run.putNull("dispatchId");
        run.putNull("deliveryId");
        run.put("execution", execution);
        if (runtimeBinding != null) {
            ObjectNode runtime = JsonNodeFactory.instance.objectNode();
            runtime.put("runtimeBindingId", runtimeBinding);
            runtime.put("generation", "1");
            run.set("runtime", runtime);
        } else {
            run.putNull("runtime");
        }
        String delivery = "settled".equals(state) ? "accepting"
                : "failed".equals(state) || "cancelled".equals(state)
                        ? "cancelled" : "planned";
        ObjectNode line = JsonNodeFactory.instance.objectNode();
        line.put("target", "session");
        line.put("state", delivery);
        run.set("delivery", line);
        body.set("run", run);
        return body;
    }

    @Test
    void pausedStaleChannelReclaimerCannotCommitUnknownAfterANewerClaim() throws Exception {
        JsonNode templates = ManagedChannelRecordContractTest.fixtures().required("templates");
        CommitResource policy = channelResource("policy-race", "channel-policy", "{}");
        CommitResource result = channelResource("reply-race", "managed-tool-result", "reply");
        CommitResource segment1 = channelResource("part1-race", "channel-delivery-segment", "one");
        CommitResource segment2 = channelResource("part2-race", "channel-delivery-segment", "two");
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        var route = journal.requestDomain("route-race", "channel_route", channelRoute(templates, policy), List.of(policy), 1000);
        journal.commit(route);
        journal.committed(route);
        ObjectNode delivery = channelDelivery(templates, result, segment1, segment2);
        var planned = journal.requestDomain("planned-race", "channel_delivery", delivery, List.of(result, segment1, segment2), 2000);
        journal.commit(planned);
        journal.committed(planned);
        ((ObjectNode) delivery.path("run")).put("state", "running");
        ((ObjectNode) delivery.path("run").path("delivery")).put("state", "sending");
        var sending = journal.requestDomain("sending-race", "channel_delivery", delivery, List.of(), 3000);
        journal.commit(sending);
        journal.committed(sending);
        var instances = new JdbcChannelInstanceStore(jdbc);
        var ledger = new com.alibaba.qwen.code.managedagent.persistence.JdbcChannelDeliveryRepository(jdbc);
        String deliveryId = delivery.path("deliveryId").asText();
        ledger.findOrCreate(new com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository.ChannelDelivery(
                TENANT, "race-channel", deliveryId, "seg-1", 0, "planned", null, 0, 0, 1));
        var oldClaim = instances.claim(TENANT, "race-channel", deliveryId, sessionId);
        ledger.transition(TENANT, "race-channel", deliveryId, "planned", "sending", null, oldClaim.claimGeneration());
        assertThat(instances.reserveReconciliation(oldClaim)).isTrue();
        ObjectNode unknown = delivery.deepCopy();
        ((ObjectNode) unknown.path("run")).put("state", "waiting");
        ((ObjectNode) unknown.path("run").path("delivery")).put("state", "unknown");
        var stale = journal.requestDomain(ChannelInstanceStore.reconciliationOperationId(oldClaim),
                "channel_delivery", unknown, List.of(), 4000);
        long before = jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id=? AND session_id=?", Long.class, TENANT, sessionId);
        var newClaim = instances.touchClaim(TENANT, "race-channel", deliveryId);
        assertThatThrownBy(() -> journal.commit(stale)).isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode()).isEqualTo("channel_claim_stale"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id=? AND session_id=?", Long.class, TENANT, sessionId)).isEqualTo(before);
        assertThat(records.listRecords(TENANT, sessionId, "channel_delivery").getFirst().path("run").path("delivery").path("state").asText()).isEqualTo("sending");
        assertThat(ledger.transition(TENANT, "race-channel", deliveryId, "sending", "unknown", null, oldClaim.claimGeneration())).isNull();
        assertThat(instances.reserveReconciliation(newClaim)).isTrue();
        var current = journal.requestDomain(ChannelInstanceStore.reconciliationOperationId(newClaim),
                "channel_delivery", unknown, List.of(), 4000);
        journal.commit(current);
        journal.committed(current);
        assertThat(records.listRecords(TENANT, sessionId, "channel_delivery").getFirst().path("run").path("delivery").path("state").asText()).isEqualTo("unknown");
    }

    // #13746 F3: a channel delivery projects as a task of its route
    // Session, advertising cancel only while no adapter has claimed it.
    @Test
    void aChannelDeliveryProjectsAsATaskCancellableOnlyWhilePlanned()
            throws Exception {
        JsonNode templates = ManagedChannelRecordContractTest.fixtures()
                .required("templates");
        CommitResource policy = channelResource("policy-task", "channel-policy", "{}");
        CommitResource result = channelResource("reply-task", "managed-tool-result", "reply");
        CommitResource segment1 = channelResource("part1-task", "channel-delivery-segment", "one");
        CommitResource segment2 = channelResource("part2-task", "channel-delivery-segment", "two");
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                + " session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", TENANT,
                sessionId);
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                + " version, user_id, actor_present, actor_subject_id,"
                + " gmt_create) VALUES (?, ?, 1, ?, FALSE, NULL, 1)",
                TENANT, sessionId, TENANT);
        ExtensionRecordJournal journal = journal(sessionId);
        commitDomain(journal, "route-task", "channel_route",
                channelRoute(templates, policy), List.of(policy));
        ObjectNode delivery = channelDelivery(templates, result, segment1,
                segment2);
        commitDomain(journal, "planned-task", "channel_delivery", delivery,
                List.of(result, segment1, segment2));
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId,
                        "channel_delivery",
                        delivery.path("deliveryId").asText()));
        var planned = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(planned.kind()).isEqualTo("channel_delivery");
        assertThat(planned.state()).isEqualTo("pending");
        assertThat(planned.runtimeState()).isNull();
        assertThat(planned.actionCapabilities()).containsExactly("cancel");
        assertThat(records.findTaskTarget(TENANT, sessionId, taskId)
                .orElseThrow().recordId())
                .isEqualTo(delivery.path("deliveryId").asText());
        // A claimed delivery is on its way to the provider: no cancel.
        ObjectNode sending = delivery.deepCopy();
        ((ObjectNode) sending.path("run")).put("state", "running");
        ((ObjectNode) sending.path("run").path("delivery"))
                .put("state", "sending");
        commitDomain(journal, "sending-task", "channel_delivery", sending,
                List.of());
        var claimed = tasks.getPublicTask(TENANT, TENANT, sessionId, taskId);
        assertThat(claimed.state()).isEqualTo("running");
        assertThat(claimed.actionCapabilities()).isEmpty();
        // A planned one the cancel settled reads cancelled, with its
        // request on the record the delivery verdict reads.
        String otherId = delivery.path("deliveryId").asText() + "-other";
        ObjectNode other = delivery.deepCopy();
        other.put("deliveryId", otherId);
        ((ObjectNode) other.path("run")).put("effectId", otherId)
                .put("deliveryId", otherId);
        commitDomain(journal, "other-planned", "channel_delivery", other,
                List.of());
        ObjectNode cancelled = other.deepCopy();
        cancelled.put("cancelRequested", true);
        ((ObjectNode) cancelled.path("run")).put("state", "cancelled");
        ((ObjectNode) cancelled.path("run").path("delivery"))
                .put("state", "cancelled");
        commitDomain(journal, "other-cancelled", "channel_delivery",
                cancelled, List.of());
        String otherTask = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId,
                        "channel_delivery", otherId));
        var settled = tasks.getPublicTask(TENANT, TENANT, sessionId,
                otherTask);
        assertThat(settled.state()).isEqualTo("cancelled");
        assertThat(settled.actionCapabilities()).isEmpty();
        assertThat(records.findTaskTarget(TENANT, sessionId, otherTask)
                .orElseThrow().body().path("cancelRequested").asBoolean())
                .isTrue();
    }

    // #13746 F3 decision 2: a delivery row written before deliveries
    // projected tasks keeps no task kind, so a later revision writes no
    // task state and journals no task event for it.
    @Test
    void aDeliveryRowWrittenBeforeTheTaskProjectionStaysANonTask()
            throws Exception {
        JsonNode templates = ManagedChannelRecordContractTest.fixtures()
                .required("templates");
        CommitResource policy = channelResource("policy-legacy", "channel-policy", "{}");
        CommitResource result = channelResource("reply-legacy", "managed-tool-result", "reply");
        CommitResource segment1 = channelResource("part1-legacy", "channel-delivery-segment", "one");
        CommitResource segment2 = channelResource("part2-legacy", "channel-delivery-segment", "two");
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        commitDomain(journal, "route-legacy", "channel_route",
                channelRoute(templates, policy), List.of(policy));
        ObjectNode delivery = channelDelivery(templates, result, segment1,
                segment2);
        commitDomain(journal, "planned-legacy", "channel_delivery", delivery,
                List.of(result, segment1, segment2));
        String recordKey = ManagedExtensionProjection.recordKey(sessionId,
                "channel_delivery", delivery.path("deliveryId").asText());
        // The row as a server before the projection wrote it.
        jdbc.update("UPDATE ma_session_record SET task_kind = NULL,"
                + " task_state = NULL WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = 'channel_delivery' AND record_id = ?",
                TENANT, sessionId, delivery.path("deliveryId").asText());
        jdbc.update("DELETE FROM ma_public_event WHERE tenant_id = ? AND"
                + " session_id = ? AND stream_kind = 'TASK'", TENANT,
                sessionId);
        ObjectNode sending = delivery.deepCopy();
        ((ObjectNode) sending.path("run")).put("state", "running");
        ((ObjectNode) sending.path("run").path("delivery"))
                .put("state", "sending");
        commitDomain(journal, "sending-legacy", "channel_delivery", sending,
                List.of());
        Map<String, Object> row = jdbc.queryForMap("SELECT task_kind,"
                + " task_state, delivery_state FROM ma_session_record WHERE"
                + " tenant_id = ? AND session_id = ? AND domain = 'channel_delivery' AND record_id = ?",
                TENANT, sessionId, delivery.path("deliveryId").asText());
        assertThat(row.get("delivery_state")).isEqualTo("sending");
        assertThat(row.get("task_kind")).isNull();
        assertThat(row.get("task_state")).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                + " WHERE tenant_id = ? AND session_id = ? AND stream_kind ="
                + " 'TASK'", Integer.class, TENANT, sessionId)).isZero();
        assertThat(records.findTaskTarget(TENANT, sessionId,
                ManagedExtensionProjection.taskId(recordKey))).isEmpty();
    }

    @Test
    void verifiesTheChannelResourceClosure() throws Exception {
        JsonNode templates = ManagedChannelRecordContractTest.fixtures()
                .required("templates");
        CommitResource policy = channelResource("policy-1", "channel-policy",
                "{\"allowed\":[\"sender-1\"]}");
        CommitResource result = channelResource("result-1", "managed-tool-result",
                "{\"text\":\"ok\"}");
        CommitResource seg1 = channelResource("seg-1-data",
                "channel-delivery-segment", "part one");
        CommitResource seg2 = channelResource("seg-2-data",
                "channel-delivery-segment", "part two");
        CommitResource proof = channelResource("proof-1",
                "channel-delivery-receipt", "{\"250\":\"ok\"}");
        // Positive: both shared templates commit with their closures, and a
        // revision closing a proofed receipt commits with the proof. The
        // corpus templates carry placeholder reference digests, so pin them
        // onto the resources this transaction actually provides.
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        var route = journal.requestDomain("route-1", "channel_route",
                channelRoute(templates, policy), List.of(policy), 1_000);
        journal.commit(route);
        journal.committed(route);
        var delivery = journal.requestDomain("delivery-1", "channel_delivery",
                channelDelivery(templates, result, seg1, seg2),
                List.of(result, seg1, seg2), 2_000);
        journal.commit(delivery);
        journal.committed(delivery);
        ObjectNode sending = channelDelivery(templates, result, seg1, seg2);
        ObjectNode run = (ObjectNode) sending.required("run");
        run.put("state", "running");
        ObjectNode line = (ObjectNode) run.required("delivery");
        line.put("state", "sending");
        ObjectNode firstSegment = (ObjectNode) sending.required("segments")
                .get(0);
        ObjectNode receipt = JsonNodeFactory.instance.objectNode();
        receipt.put("providerMessageId", "provider-msg-1");
        receipt.put("acceptedAt", 1_750_000_000_000L);
        receipt.set("proofRef", hookRef(proof));
        firstSegment.set("receipt", receipt);
        var proofed = journal.requestDomain("delivery-2", "channel_delivery",
                sending, List.of(proof), 3_000);
        journal.commit(proofed);
        journal.committed(proofed);
        // Negative: every missing resource kind refuses on its own.
        String routeWs = UUID.randomUUID().toString();
        ExtensionRecordJournal routeless = journal(routeWs);
        assertRefused("channel_route names no policy resource", routeWs,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> routeless.commit(routeless.requestDomain("route-1",
                        "channel_route", channelRoute(templates, policy),
                        List.of(), 1_000)));
        String deliveryWs = UUID.randomUUID().toString();
        ExtensionRecordJournal noResult = journal(deliveryWs);
        assertRefused("channel_delivery names no result resource", deliveryWs,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> noResult.commit(noResult.requestDomain("delivery-1",
                        "channel_delivery",
                        channelDelivery(templates, result, seg1, seg2),
                        List.of(seg1, seg2), 1_000)));
        assertRefused("channel_delivery names no segment resource",
                deliveryWs,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> noResult.commit(noResult.requestDomain("delivery-1",
                        "channel_delivery",
                        channelDelivery(templates, result, seg1, seg2),
                        List.of(result, seg1), 1_000)));
        String proofWs = UUID.randomUUID().toString();
        ExtensionRecordJournal noProof = journal(proofWs);
        // H5c: a delivery binds to its committed route, so the proof
        // Session opens the route first.
        var proofRoute = noProof.requestDomain("route-1", "channel_route",
                channelRoute(templates, policy), List.of(policy), 500);
        noProof.commit(proofRoute);
        noProof.committed(proofRoute);
        var base = noProof.requestDomain("delivery-1", "channel_delivery",
                channelDelivery(templates, result, seg1, seg2),
                List.of(result, seg1, seg2), 1_000);
        noProof.commit(base);
        noProof.committed(base);
        assertRefused("channel_delivery names no proof resource", proofWs,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING, null,
                () -> noProof.commit(noProof.requestDomain("delivery-2",
                        "channel_delivery", sending.deepCopy(), List.of(),
                        2_000)));
    }

    private static CommitResource channelResource(String resourceId,
            String kind, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        return new CommitResource(resourceId, kind, 1, bytes.length,
                ExtensionRecordJournal.sha256(bytes),
                Base64.getEncoder().encodeToString(bytes));
    }

    private static ObjectNode channelRoute(JsonNode templates,
            CommitResource policy) {
        ObjectNode route = (ObjectNode) templates.required("channel_route")
                .deepCopy();
        route.set("policyRef", hookRef(policy));
        return route;
    }

    private static ObjectNode channelDelivery(JsonNode templates,
            CommitResource result, CommitResource seg1, CommitResource seg2) {
        ObjectNode delivery = (ObjectNode) templates
                .required("channel_delivery").deepCopy();
        delivery.set("contentRef", hookRef(result));
        // segments are an ArrayNode; each element is mutable in place.
        ((ObjectNode) delivery.required("segments").get(0)).set("contentRef",
                hookRef(seg1));
        ((ObjectNode) delivery.required("segments").get(1)).set("contentRef",
                hookRef(seg2));
        return delivery;
    }
    static ObjectNode childRun(String state, String execution,
            String runtimeBinding, CommitResource argsResource) {
        ObjectNode body = JsonNodeFactory.instance.objectNode();
        body.put("kind", "shell");
        body.put("shellId", "shell-x");
        body.put("ownerScopeId", "scope-x");
        body.set("commandRef", hookRef(argsResource));
        body.putNull("startReceiptRef");
        body.putNull("outputRef");
        body.putNull("stopReason");
        body.put("stopRequested", false);
        body.putNull("exitCode");
        body.putNull("exitSignal");
        ObjectNode run = JsonNodeFactory.instance.objectNode();
        run.put("state", state);
        run.putNull("reason");
        run.putNull("definition");
        run.put("executionCallId", "call-x");
        run.putNull("effectId");
        run.putNull("dispatchId");
        run.putNull("deliveryId");
        run.put("execution", execution);
        if (runtimeBinding != null) {
            ObjectNode runtime = JsonNodeFactory.instance.objectNode();
            runtime.put("runtimeBindingId", runtimeBinding);
            runtime.put("generation", "1");
            run.set("runtime", runtime);
        } else {
            run.putNull("runtime");
        }
        run.putNull("delivery");
        body.set("run", run);
        return body;
    }

    @Test
    void refusesTheSharedRejectedChains() throws Exception {
        for (JsonNode reject : fixtures().required("monitorChainRejectCases")) {
            String sessionId = UUID.randomUUID().toString();
            ExtensionRecordJournal journal = journal(sessionId);
            int index = 0;
            for (JsonNode monitor : reject.required("accepted")) {
                journal.commitMonitor("accepted-" + index, monitor,
                        1_000L * ++index);
            }
            long occurredAt = 1_000L * (index + 1);
            // A command that opened a record opens no other, whatever the
            // operation that carries it.
            JsonNode reuse = reject.get("reuseCommandOf");
            String operation = reuse == null
                    ? ExtensionRecordJournal.OPERATION : "reopenMonitorRun";
            String commandId = reuse == null ? "rejected"
                    : "accepted-" + reuse.intValue();
            assertRefused(reject.required("id").textValue(), sessionId,
                    JdbcManagedExtensionRecordStore.ERROR_REJECTED, null,
                    () -> journal.commit(journal.request(operation,
                            commandId, ExtensionRecordJournal.bytes(
                                    reject.required("next")), occurredAt,
                            event -> {}, records -> records)));
        }
    }

    @Test
    void appliesAReplayedCommitOnce() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode start = chain().get(0).required("monitorRun");
        CommitTransactionRequest request = journal.request("start", start,
                1_000);
        assertThat(journal.commit(request).replayed()).isFalse();
        journal.committed(request);
        assertThat(journal.commit(request).replayed()).isTrue();
        assertThat(revisions(sessionId)).isEqualTo(1);
    }

    @Test
    void refusesAMonitorRunCitingAResourceOutsideItsCommit() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        byte[] decoyBytes = {0};
        CommitResource decoy = new CommitResource(UUID.randomUUID()
                .toString(), "managed-note", 1, decoyBytes.length,
                ExtensionRecordJournal.sha256(decoyBytes),
                Base64.getEncoder().encodeToString(decoyBytes));
        assertRefused("a monitor run that cites a resource outside its"
                        + " commit", sessionId,
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                "A referenced Managed Session resource is missing.",
                () -> journal.commit(journal.requestDomain("open",
                        "monitor_run", chain().get(0).required("monitorRun"),
                        List.of(decoy), 1_000)));
    }

    @Test
    void refusesWhatTheAuthorityCouldNotReadBack() throws Exception {
        byte[] start = ExtensionRecordJournal.bytes(
                chain().get(0).required("monitorRun"));
        byte[] trailing = (new String(start, StandardCharsets.UTF_8)
                + " {}").getBytes(StandardCharsets.UTF_8);
        Map<String, Refusal> events = Map.ofEntries(
                Map.entry("another workspace", new Refusal(
                        "names another Session", event -> ((ObjectNode) event
                                .get("sessionKey")).put("workspaceId",
                                        "other"))),
                Map.entry("an extra Session key field", new Refusal(
                        "event.sessionKey must be an object with exactly",
                        event -> ((ObjectNode) event.get("sessionKey"))
                                .put("extra", true))),
                Map.entry("a schema version as text", new Refusal(
                        "recordRef.schemaVersion must be an integer from 0 to 9007199254740990",
                        event -> ((ObjectNode) event.at(
                                "/payload/recordRef")).put("schemaVersion",
                                        "1"))),
                Map.entry("a record version 2", new Refusal(
                        "event.payload.version must be an integer from 1 to 1",
                        event -> ((ObjectNode) event.get("payload"))
                                .put("version", 2))),
                Map.entry("an event version 2", new Refusal(
                        "event.v must be an integer from 1 to 1", event -> event.put("v",
                                2))),
                Map.entry("an extra payload field", new Refusal(
                        "event.payload must be an object with exactly",
                        event -> ((ObjectNode) event.get("payload"))
                                .put("extra", true))),
                Map.entry("an event subject", new Refusal(
                        "event must be an object with exactly",
                        event -> event.putObject("subject")
                                .put("type", "turn").put("id", "turn-1"))),
                Map.entry("a sequence past its place", new Refusal(
                        "event.sequence must be an integer from",
                        event -> event.put("sequence", event.get("sequence")
                                .longValue() + 1))),
                Map.entry("a digest of another body", new Refusal(
                        "does not match its resource",
                        event -> ((ObjectNode) event.at(
                                "/payload/recordRef")).put("digest",
                                        ExtensionRecordJournal.sha256(
                                                "another body")))),
                Map.entry("a length of another body", new Refusal(
                        "does not match its resource",
                        event -> ((ObjectNode) event.at(
                                "/payload/recordRef")).put("byteLength",
                                        start.length + 1))),
                Map.entry("a time between two milliseconds", new Refusal(
                        "event.occurredAt must be an integer from 0 to 8640000000000000",
                        event -> event.put("occurredAt", 1_000.5))),
                Map.entry("a time past the contract's range", new Refusal(
                        "event.occurredAt must be an integer from 0 to 8640000000000000",
                        event -> event.put("occurredAt",
                                8_640_000_000_000_001L))),
                Map.entry("a reference of another domain", new Refusal(
                        "must reference managed-monitor_run version 1",
                        event -> ((ObjectNode) event.at(
                                "/payload/recordRef")).put("kind",
                                        "managed-hook_execution"))));
        for (Map.Entry<String, Refusal> edit : events.entrySet()) {
            refuse(edit.getKey(), edit.getValue().message(), start,
                    edit.getValue().editEvent(), records -> records);
        }
        refuse("a body with trailing content", "The Stage H record is not a"
                + " JSON object the Session authority can read", trailing,
                event -> {}, records -> records);
        refuse("no commit marker", "has the unknown subtype"
                + " managed_session_note after the Managed header", start,
                event -> {}, records -> records.substring(0, records.indexOf('\n')
                        + 1) + "{\"subtype\":\"managed_session_note\"}\n");
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        assertRefused("a line among the events that is not one", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "has the unknown subtype managed_session_note after the"
                        + " Managed header",
                () -> journal.commit(journal.request(
                        ExtensionRecordJournal.OPERATION, "refused", start,
                        1_000, event -> {}, records -> records.replaceFirst("\n",
                                "\n{\"subtype\":\"managed_session_note\"}\n"),
                        1)));
    }

    @Test
    void refusesRecordLinesTheAuthorityCouldNotParse() throws Exception {
        byte[] start = ExtensionRecordJournal.bytes(
                chain().get(0).required("monitorRun"));
        Map<String, UnaryOperator<String>> lines = Map.of(
                "trailing content", records -> records.replaceFirst("\n",
                        " xyz\n"),
                "a duplicate key", records -> records.replaceFirst("\\{",
                        "{\"type\":\"system\","),
                "nesting deeper than the authority reads", records -> records
                        .replaceFirst("\\{", "{\"deep\":" + nested(64) + ","),
                "a number past the double range", records -> records
                        .replaceFirst("\\{", "{\"huge\":1e400,"));
        for (Map.Entry<String, UnaryOperator<String>> edit
                : lines.entrySet()) {
            String sessionId = UUID.randomUUID().toString();
            ExtensionRecordJournal journal = journal(sessionId);
            assertRefused(edit.getKey(), sessionId,
                    ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                    "Record line 1 is not a JSON object the Session authority"
                            + " can read",
                    () -> journal.commit(journal.request(
                            ExtensionRecordJournal.OPERATION, "refused",
                            start, 1_000, event -> {}, edit.getValue())));
        }
        // The deepest line the authority reads is still accepted, on a line
        // the Stage H rules do not otherwise look at.
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        journal.commit(journal.request(ExtensionRecordJournal.OPERATION,
                "deepest", start, 1_000, event -> {}, records -> records.replaceFirst(
                        "\\{\"uuid\"(?=[^\n]*managed_session_commit_v1)",
                        "{\"deep\":" + nested(63) + ",\"uuid\"")));
        assertThat(revisions(sessionId)).isEqualTo(1);
    }

    /** A value holding {@code depth} nested arrays. */
    private static String nested(int depth) {
        return "[".repeat(depth) + "]".repeat(depth);
    }

    /** A well-formed record line carrying an ordinary event. */
    private static String ordinaryEventLine(String sessionId, long sequence,
            String eventId, String kind) {
        ObjectNode event = JsonNodeFactory.instance.objectNode()
                .put("v", 1).put("sequence", sequence)
                .put("eventId", eventId);
        event.putObject("sessionKey").put("tenantId", TENANT)
                .put("workspaceId", WORKSPACE).put("sessionId", sessionId);
        event.put("kind", kind).put("occurredAt", 1_000);
        event.putObject("payload");
        ObjectNode record = JsonNodeFactory.instance.objectNode()
                .put("uuid", UUID.randomUUID().toString())
                .putNull("parentUuid").put("sessionId", sessionId)
                .put("timestamp", "2026-09-27T00:00:00.000Z")
                .put("type", "system")
                .put("subtype", "managed_session_event_v1")
                .put("cwd", "/workspace").put("version", "test");
        record.set("managedSession", event);
        return record + "\n";
    }

    /**
     * Every line below answers 200 to an ordinary commit today and bricks
     * the authority's reader at the next open; the store must refuse it
     * with a 409 instead, as the class's invariant promises.
     */
    @Test
    void refusesEventLinesTheAuthorityWouldRefuseAtReopen() throws Exception {
        ObjectNode goal = JsonNodeFactory.instance.objectNode()
                .put("goal", "live");
        // The control: a faithful body-less domain.committed commits. The
        // pass-through branch keeps every live managed Session working.
        String accepted = UUID.randomUUID().toString();
        ExtensionRecordJournal live = journal(accepted);
        live.commit(live.requestOrdinary("ordinary", "goal_state", goal,
                event -> {}, records -> records, 0));

        refuseOrdinary("an event line without its body", goal,
                "event must be an object with exactly", event -> {}, records -> records.replaceFirst(
                        "\\{\"uuid\"[^\\n]*\n",
                        "{\"subtype\":\"managed_session_event_v1\"}\n"), 0);
        refuseOrdinary("a second event line out of sequence", goal,
                "event.sequence must be an integer from 2 to 2.", event -> {}, records -> records, 5);
        refuseOrdinary("a second event line with a reserved event id", goal,
                "event id monitor_run:1 is reserved for Stage H records",
                event -> {}, records -> records, -1);
        refuseOrdinary("a second event line of an unknown kind", goal,
                "event.kind must be one of", event -> {}, records -> records, -2);
        refuseOrdinary("a second event line for another Session", goal,
                "The event names another Session", event -> {}, records -> records, -3);
        refuseOrdinary("a line of an unknown subtype after a Managed line",
                goal, "has the unknown subtype not_a_subtype after the"
                        + " Managed header", event -> {}, records -> records.replaceFirst("\n",
                        "\n{\"subtype\":\"not_a_subtype\"}\n"), 1);
        refuseOrdinary("an event line with an extra envelope field", goal,
                "event must be an object with exactly",
                event -> event.put("extra", 1), records -> records, 0);
        refuseOrdinary("an event line with a numeric payload", goal,
                "event.payload must be a JSON object",
                event -> event.set("payload", JsonNodeFactory.instance
                        .numberNode(42)), records -> records, 0);
        refuseOrdinary("an event line with a null payload", goal,
                "event.payload must be a JSON object",
                event -> event.putNull("payload"), records -> records, 0);
        refuseOrdinary("an event line with a numeric subject", goal,
                "event.subject must be a JSON object",
                event -> event.set("subject", JsonNodeFactory.instance
                        .numberNode(42)), records -> records, 0);
        refuseOrdinary("a line of an unknown subtype ahead of the events",
                goal, "is not an event line", event -> event.put("sequence",
                        event.get("sequence").asLong() + 1),
                records -> "{\"subtype\":\"not_a_subtype\"}\n" + records, 1);
        refuseOrdinary("a stray commit marker among the events", goal,
                "is not an event line", event -> {}, records -> records.replaceFirst("\n",
                        "\n{\"subtype\":\"managed_session_commit_v1\"}\n"), 1);
        refuseOrdinary("a repeated Managed header among the events", goal,
                "is not an event line", event -> {}, records -> records.replaceFirst("\n",
                        "\n{\"subtype\":\"managed_session_header_v1\"}\n"), 1);
        refuseOrdinary("a body-less domain.committed with a fifth payload"
                        + " field", goal,
                "event.payload must be an object with exactly",
                event -> ((ObjectNode) event.get("payload"))
                        .put("extra", true), records -> records, 0);
        refuseOrdinary("a body-less domain.committed of record version 2",
                goal, "event.payload.version must be an integer from 1 to 1.",
                event -> ((ObjectNode) event.get("payload"))
                        .put("version", 2), records -> records, 0);
        refuseOrdinary("a domain.committed naming a domain without an index"
                        + " entry", goal, "event.payload.domain must be one"
                        + " of", event -> {}, records -> records, 0, "not_a_domain", 0);
        refuseOrdinary("a domain.committed without a textual domain", goal,
                "event.payload must be an object with exactly",
                event -> ((ObjectNode) event.get("payload"))
                        .remove("domain"), records -> records, 0);
        refuseOrdinary("a domain.committed with a numeric domain", goal,
                "event.payload.domain must be one of",
                event -> ((ObjectNode) event.get("payload"))
                        .put("domain", 123), records -> records, 0);
        String marker = "{\"subtype\":\"managed_session_commit_v1\","
                + "\"managedSession\":{\"commandId\":\"big\","
                + "\"padding\":\"" + "x".repeat(100_000) + "\"}}\n";
        refuseOrdinary("a commit marker past its byte cap", goal,
                "exceeds 65536 UTF-8 bytes", event -> {}, records -> records.substring(0, records.indexOf('\n')
                        + 1) + marker, 0);

        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        byte[] start = ExtensionRecordJournal.bytes(
                chain().get(0).required("monitorRun"));
        long sequence = journal.committedSequence() + 1;
        assertRefused("two Stage H events in one transaction", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "A transaction carries at most one Stage H record",
                () -> journal.commit(journal.request(
                        ExtensionRecordJournal.OPERATION, "refused", start,
                        1_000, event -> {}, records -> {
                            String first = records.substring(0,
                                    records.indexOf('\n'));
                            String second = first.replaceFirst(
                                    "\\\"sequence\\\":" + sequence,
                                    "\\\"sequence\\\":" + (sequence + 1));
                            return first + "\n" + second + records.substring(
                                    records.indexOf('\n'));
                        }, 1)));
        // A cross-domain reserved id on a body-bearing line would collide
        // with the other domain's next Stage H record.
        String reserved = UUID.randomUUID().toString();
        ExtensionRecordJournal reservedJournal = journal(reserved);
        assertRefused("a Stage H line with another domain's reserved id",
                reserved, JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "is not its domain's reserved monitor_run:<n> id",
                () -> reservedJournal.commit(reservedJournal.request(
                        ExtensionRecordJournal.OPERATION, "refused", start,
                        1_000, event -> event.put("eventId",
                                "hook_execution:1"), records -> records)));
    }

    /** A refused ordinary body-less domain commit. The {@code inject} of 5
     * inserts a second event line five sequences past its place, of -1 one
     * carrying the reserved id {@code monitor_run:1}, of -2 one of a kind
     * the journal does not know, of -3 one naming another Session; any
     * other value declares it as the {@code extraEvents} of the request. */
    private void refuseOrdinary(String label, JsonNode goal, String message,
            Consumer<ObjectNode> editEvent, UnaryOperator<String> editRecords,
            int inject) {
        refuseOrdinary(label, goal, message, editEvent, editRecords, inject,
                "goal_state", 1);
    }

    private void refuseOrdinary(String label, JsonNode goal, String message,
            Consumer<ObjectNode> editEvent, UnaryOperator<String> editRecords,
            int inject, String domain, int defaultExtra) {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        long firstSequence = journal.committedSequence() + 1;
        UnaryOperator<String> records = editRecords;
        int extra = defaultExtra;
        if (inject == 5) {
            records = original -> original.replaceFirst("\n",
                    "\n" + ordinaryEventLine(sessionId, firstSequence + 5,
                            "input-1:accepted", "input.accepted"));
        } else if (inject == -1) {
            records = original -> original.replaceFirst("\n",
                    "\n" + ordinaryEventLine(sessionId, firstSequence + 1,
                            "monitor_run:1", "input.accepted"));
        } else if (inject == -2) {
            records = original -> original.replaceFirst("\n",
                    "\n" + ordinaryEventLine(sessionId, firstSequence + 1,
                            "event-1", "not_a_kind"));
        } else if (inject == -3) {
            records = original -> original.replaceFirst("\n",
                    "\n" + ordinaryEventLine(sessionId, firstSequence + 1,
                            "event-1", "input.accepted")
                            .replace("\"workspaceId\":\"" + WORKSPACE + "\"",
                                    "\"workspaceId\":\"other\""));
        } else {
            extra = inject;
        }
        UnaryOperator<String> edit = records;
        int extraEvents = extra;
        assertRefused(label, sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED, message,
                () -> journal.commit(journal.requestOrdinary("refused",
                        domain, goal, editEvent, edit, extraEvents)));
    }

    @Test
    void refusesAStageHRecordInTheGenesis() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = new ExtensionRecordJournal(
                sessionStore, TENANT, WORKSPACE, sessionId).acquire();
        CommitTransactionRequest revision = journal.request("genesis",
                chain().get(0).required("monitorRun"), 1_000);
        String event = new String(Base64.getDecoder().decode(
                revision.recordBytesBase64()), StandardCharsets.UTF_8)
                .split("\n")[0];
        assertRefused("a genesis with a Stage H record", sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                "is not one of the transaction's events",
                () -> journal.commit(journal.genesis(event
                        + "\n{\"subtype\":\"managed_session_header_v1\"}\n",
                        revision.resources())));
    }

    private record Refusal(String message, Consumer<ObjectNode> editEvent) {
    }

    private void refuse(String label, String message, byte[] body,
            Consumer<ObjectNode> editEvent,
            UnaryOperator<String> editRecords) {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        assertRefused(label, sessionId,
                JdbcManagedExtensionRecordStore.ERROR_REJECTED, message,
                () -> journal.commit(journal.request(
                        ExtensionRecordJournal.OPERATION, "refused", body,
                        1_000, editEvent, editRecords)));
    }

    /**
     * A refused commit leaves no journal row, no resource reference and no
     * revision behind, which it would if the store did not roll back. A
     * {@code message} names the rule that refused it.
     */
    private void assertRefused(String label, String sessionId, String code,
            String message, ThrowingCallable commit) {
        long transactions = rows("ma_session_journal_tx", sessionId);
        long references = rows("ma_resource_ref",
                sessionId);
        long revisions = revisions(sessionId);
        assertThatThrownBy(commit).as(label)
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).as(label).isEqualTo(code);
                    // A line the authority cannot read is a bad request; a
                    // Stage H rule that refuses a revision is a conflict.
                    assertThat(error.getStatus()).as(label).isEqualTo(
                            ManagedSessionStoreModels.ERROR_INVALID_REQUEST
                                    .equals(code) ? HttpStatus.BAD_REQUEST.value()
                                    : HttpStatus.CONFLICT.value());
                    if (message != null) {
                        assertThat(error.getMessage()).as(label)
                                .contains(message);
                    }
                });
        assertThat(rows("ma_session_journal_tx", sessionId))
                .as(label).isEqualTo(transactions);
        assertThat(rows("ma_resource_ref", sessionId))
                .as(label).isEqualTo(references);
        assertThat(revisions(sessionId)).as(label).isEqualTo(revisions);
    }

    @Test
    void keepsOneTextPartAcrossATaskAnnouncement() throws Exception {
        String sessionId = agents.createSession(TENANT, TENANT, "split-"
                + UUID.randomUUID(), "qwen-code", null, "tasks", Map.of(),
                List.of()).sessionId();
        String turnId = "turn-" + UUID.randomUUID();
        state.appendPublicEventIfAbsent(TENANT, sessionId, turnId,
                "item.output_text.delta", Map.of("text", "one"), false,
                "delta-1");
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode revision = chain().get(0);
        journal.commitMonitor("split-0", revision.required("monitorRun"),
                revision.required("occurredAt").longValue());
        state.appendPublicEventIfAbsent(TENANT, sessionId, turnId,
                "item.output_text.delta", Map.of("text", "two"), false,
                "delta-2");
        state.materializeNextBatch(TENANT, sessionId, 100);
        // The announcement leaves the message projection's sequence, so the
        // two deltas keep one Part instead of splitting into two.
        List<String> partIds = jdbc.queryForList("SELECT content_part_id"
                        + " FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND event_type ="
                        + " 'item.output_text.delta' ORDER BY sequence_id",
                String.class, TENANT, sessionId);
        assertThat(partIds).hasSize(2);
        assertThat(partIds.get(0)).isEqualTo(partIds.get(1));
        List<String> parts = new ArrayList<>();
        for (String encoded : jdbc.queryForList("SELECT parts_json FROM ma_message WHERE tenant_id=? AND session_id=?", String.class, TENANT, sessionId)) {
            for (JsonNode part : new com.fasterxml.jackson.databind.ObjectMapper().readTree(encoded)) {
                if ("output_text".equals(part.path("type").asText())) {
                    parts.add(part.path("text").asText());
                }
            }
        }
        assertThat(parts).containsExactly("onetwo");
    }

    @Test
    void filtersChildInvocationsBeforeApplyingTheKeysetPage() throws Exception {
        String sessionId = agents.createSession(TENANT, TENANT, "child-pages-" + UUID.randomUUID(),
                "qwen-code", null, "children", Map.of(), List.of()).sessionId();
        ExtensionRecordJournal journal = journal(sessionId);
        CommitResource input = hookResource("child-page-input", "managed-input", "{}".getBytes(StandardCharsets.UTF_8));
        for (int index = 0; index < 2; index++) {
            ObjectNode child = childAgent(sessionId, "sent", "admitted", "intent", null, input);
            child.put("childRunId", "child-page-" + index);
            child.withObject("/run").put("executionCallId", "child-page-call-" + index);
            commitDomain(journal, "child-page-" + index, "child_run", child, index == 0 ? List.of(input) : List.of());
        }
        ObjectNode monitor = chain().get(0).required("monitorRun").deepCopy();
        journal.commitMonitor("newer-monitor", monitor.put("monitorId", "newer-monitor"), 2000);
        var first = records.listChildTasks(TENANT, sessionId, null, null, 1);
        assertThat(first.tasks()).hasSize(1);
        assertThat(first.hasMore()).isTrue();
        assertThat(first.tasks().getFirst().kind()).isEqualTo("child_agent");
        var cursor = first.tasks().getFirst();
        var last = records.listChildTasks(TENANT, sessionId, cursor.projection().createdAt(), cursor.taskId(), 1);
        assertThat(last.tasks()).hasSize(1);
        assertThat(last.tasks().getFirst().kind()).isEqualTo("child_agent");
        assertThat(last.tasks().getFirst().taskId()).isNotEqualTo(cursor.taskId());
        assertThat(last.hasMore()).isFalse();
        assertThat(records.listChildTasks("other-tenant", sessionId, null, null, 1).tasks()).isEmpty();
    }

    @Test
    void pagesTasksNewestFirstThenByTaskId() throws Exception {
        String sessionId = agents.createSession(TENANT, TENANT, "pages-"
                + UUID.randomUUID(), "qwen-code", null, "tasks", Map.of(),
                List.of()).sessionId();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode start = chain().get(0).required("monitorRun");
        long[] createdAt = {1_000, 2_000, 2_000};
        for (int index = 0; index < createdAt.length; index++) {
            journal.commitMonitor("monitor-" + index, ((ObjectNode) start
                    .deepCopy()).put("monitorId", "monitor-" + index),
                    createdAt[index]);
        }
        // A page of two ends inside the tie, so its cursor must name the
        // last row it returned.
        List<String> first = null;
        for (int limit : new int[] {1, 2, 3}) {
            List<String> seen = new ArrayList<>();
            String cursor = null;
            do {
                PublicList<PublicTask> page = tasks.listPublicTasks(TENANT,
                        TENANT, sessionId, cursor, limit);
                page.data().forEach(task -> seen.add(task.createdAt() + " "
                        + task.id()));
                assertThat(page.hasMore()).as("limit %d", limit)
                        .isEqualTo(seen.size() < 3);
                cursor = page.nextCursor();
            }
            while (cursor != null);
            assertThat(seen).as("limit %d", limit).hasSize(3)
                    .doesNotHaveDuplicates()
                    .isSortedAccordingTo((left, right) -> right.compareTo(
                            left));
            if (first == null) {
                first = seen;
            } else {
                assertThat(seen).as("limit %d", limit).isEqualTo(first);
            }
        }
        PublicTask monitor = tasks.getPublicTask(TENANT, TENANT, sessionId,
                first.get(0).substring(5));
        assertThat(monitor.kind()).isEqualTo("monitor");
        assertThat(monitor.childSessionId()).isNull();
        assertThatThrownBy(() -> tasks.listPublicTasks(TENANT, TENANT,
                sessionId, "not-a-cursor", 1))
                .hasFieldOrPropertyWithValue("code", "invalid_cursor");
        for (int limit : new int[] {0, 101}) {
            assertThatThrownBy(() -> tasks.listPublicTasks(TENANT, TENANT,
                    sessionId, null, limit))
                    .hasFieldOrPropertyWithValue("code", "invalid_limit");
        }
        assertThatThrownBy(() -> tasks.getPublicTask(TENANT, TENANT, sessionId,
                "task_" + "0".repeat(64)))
                .hasFieldOrPropertyWithValue("code", "task_not_found");
    }

    @Test
    void materializesMcpWithoutTasksAndRequiresItsResourceClosure() throws Exception {
        String sessionId = agents.createSession(TENANT, TENANT, "mcp-" + UUID.randomUUID(),
                "qwen-code", null, "mcp", Map.of(), List.of()).sessionId();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode fixtures = ManagedMcpRecordContractTest.fixtures();
        JsonNode configuration = fixtures.get("templates").get("mcp_configuration");
        commitDomain(journal, "configure-1", "mcp_configuration", configuration, List.of());
        JsonNode dispatched = ManagedMcpRecordContractTest.merge(configuration,
                fixtures.get("successors").get(0).get("after"));
        commitDomain(journal, "configure-dispatch", "mcp_configuration", dispatched, List.of());
        ObjectNode configured = (ObjectNode) ManagedMcpRecordContractTest.merge(configuration,
                fixtures.get("cases").get(3).get("patch"));
        CommitResource data = new CommitResource("mcp-data", "mcp-data", 1,
                2, ExtensionRecordJournal.sha256("{}"), "e30=");
        ObjectNode ref = configured.withObject("/catalogRef");
        ref.put("resourceId", data.resourceId()).put("kind", data.kind())
                .put("digest", data.digest());
        CommitTransactionRequest missing = journal.requestDomain("configure-result",
                "mcp_configuration", configured, List.of(), 1000);
        assertThatThrownBy(() -> journal.commit(missing)).isInstanceOf(ManagedAgentException.class);
        assertThat(revisions(sessionId)).isEqualTo(2);
        commitDomain(journal, "configure-result", "mcp_configuration", configured, List.of(data));
        assertThat(records.listRecords(TENANT, sessionId, "mcp_configuration"))
                .containsExactly(configured);
        var diagnosticRefs = records.diagnosticMcpRecordRefs(TENANT, sessionId, 1);
        assertThat(diagnosticRefs).hasSize(1);
        assertThat(records.readRecordResource(TENANT, sessionId, diagnosticRefs.getFirst())).isEqualTo(configured);
        assertThat(records.diagnosticReadRevision(TENANT, sessionId)).isNotNull();
        assertThat(records.diagnosticMcpRecordRefs("other-tenant", sessionId, 1)).isEmpty();
        assertThat(records.diagnosticReadRevision("other-tenant", sessionId)).isNull();
        assertThat(records.readRecordResource(TENANT, sessionId, ref).isEmpty()).isTrue();
        assertThat(records.listRecords("other-tenant", sessionId, "mcp_configuration")).isEmpty();
        assertThatThrownBy(() -> records.readRecordResource("other-tenant", sessionId, ref))
                .isInstanceOf(ManagedAgentException.class);
        ObjectNode conflictingPin = configuration.deepCopy();
        conflictingPin.put("configurationId", "configure-2");
        conflictingPin.withObject("/run").put("effectId", "configure-2");
        conflictingPin.withObject("/run/definition").put("definitionDigest", "c".repeat(64));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("configure-2",
                "mcp_configuration", conflictingPin, List.of(), 1000)))
                .hasMessageContaining("two definition digests");
        ObjectNode operation = fixtures.get("templates").get("mcp_operation").deepCopy();
        operation.set("argsRef", ref);
        ObjectNode wrong = operation.deepCopy();
        wrong.put("catalogRevision", 2);
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("wrong-binding",
                "mcp_operation", wrong, List.of(), 1000))).hasMessageContaining("active committed configuration");
        commitDomain(journal, "operation-1", "mcp_operation", operation, List.of());
        assertThat(records.listTasks(TENANT, sessionId, null, null, 10).tasks()).isEmpty();
        String fakeTask = ManagedExtensionProjection.taskId(ManagedExtensionProjection.recordKey(
                sessionId, "mcp_operation", "operation-1"));
        assertThat(records.findTask(TENANT, sessionId, fakeTask)).isEmpty();
        assertThat(state.findEvents(TENANT, sessionId, 0, 100)).extracting(EventRecord::type)
                .doesNotContain("task.updated");
        assertThat(new JdbcManagedExtensionRecordStore(jdbc, state)
                .listRecords(TENANT, sessionId, "mcp_operation")).containsExactly(operation);
    }

    @Test
    void materializesHookChainsAndAtomicallyConsumesOnceIntentsWithoutTasks() throws Exception {
        String sessionId = agents.createSession(TENANT, TENANT, "hook-" + UUID.randomUUID(),
                "qwen-code", null, "hook", Map.of(), List.of()).sessionId();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode fixtures = ManagedHookRecordContractTest.fixtures();
        ObjectNode registration = fixtures.get("templates").get("hook_registration").deepCopy();
        CommitResource data = new CommitResource("hook-data", "hook-data", 1,
                2, ExtensionRecordJournal.sha256("{}"), "e30=");
        ObjectNode ref = registration.withObject("/catalogRef");
        ref.put("digest", data.digest());
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("missing-catalog",
                "hook_registration", registration, List.of(), 1000))).isInstanceOf(ManagedAgentException.class);
        commitDomain(journal, "register-admitted", "hook_registration", registration, List.of(data));
        ObjectNode execution = fixtures.get("templates").get("hook_execution").deepCopy();
        execution.set("planRef", ref.deepCopy());
        execution.set("inputRef", ref.deepCopy());
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("unsettled-registration",
                "hook_execution", execution, List.of(), 1000))).hasMessageContaining("settled committed registration");
        for (String status : List.of("running", "settled")) {
            registration.withObject("/run").put("state", status);
            commitDomain(journal, "register-" + status, "hook_registration", registration, List.of());
        }
        ObjectNode otherRegistration = registration.deepCopy();
        otherRegistration.put("registrationId", "registration-other");
        otherRegistration.withObject("/run").put("effectId", "registration-other").put("state", "admitted");
        otherRegistration.withObject("/run/definition").put("definitionDigest", "c".repeat(64));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("conflicting-pin",
                "hook_registration", otherRegistration, List.of(), 1000))).hasMessageContaining("two definition digests");
        for (String field : List.of("planRef", "inputRef")) {
            ObjectNode missing = execution.deepCopy();
            missing.withObject("/" + field).put("resourceId", "missing");
            assertThatThrownBy(() -> journal.commit(journal.requestDomain("missing-" + field,
                    "hook_execution", missing, List.of(), 1000))).isInstanceOf(ManagedAgentException.class);
        }
        commitDomain(journal, "execute-intent", "hook_execution", execution, List.of());
        ObjectNode another = execution.deepCopy();
        another.put("hookExecutionId", "execution-2").put("occurrenceId", "occurrence-2");
        another.withObject("/run").put("effectId", "execution-2");
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("consumed-once",
                "hook_execution", another, List.of(), 1000))).hasMessageContaining("onceKey");
        assertThat(revisions(sessionId)).isEqualTo(4);
        another.putNull("onceKey").put("occurrenceId", "occurrence-1");
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("duplicate-ordinal",
                "hook_execution", another, List.of(), 1000))).hasMessageContaining("unique ordinals");
        another.put("ordinal", 1).put("eventName", "AfterTool");
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("changed-event",
                "hook_execution", another, List.of(), 1000))).hasMessageContaining("unique ordinals");
        execution.withObject("/run").put("state", "running").put("execution", "dispatch_started");
        commitDomain(journal, "execute-dispatch", "hook_execution", execution, List.of());
        execution.withObject("/run").put("state", "recovery_blocked").put("execution", "outcome_unknown")
                .put("reason", "outcome_unknown");
        commitDomain(journal, "execute-unknown", "hook_execution", execution, List.of());
        assertThat(new JdbcManagedExtensionRecordStore(jdbc, state).listRecords(TENANT, sessionId, "hook_execution"))
                .containsExactly(execution);
        execution.withObject("/run").put("state", "settled").put("execution", "settled").putNull("reason");
        execution.set("resultRef", ref.deepCopy());
        commitDomain(journal, "execute-late-result", "hook_execution", execution, List.of());
        execution.put("cancelRequested", true);
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("rewrite-terminal",
                "hook_execution", execution, List.of(), 1000))).hasMessageContaining("cannot follow");
        assertThat(records.latestHookRegistration(TENANT, sessionId)).contains(registration);
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("repeat-terminal-registration",
                "hook_registration", registration, List.of(), 1000))).hasMessageContaining("cannot follow");
        ObjectNode replacement = registration.deepCopy();
        replacement.put("registrationId", "replacement").put("catalogId", "catalog-2");
        replacement.withObject("/run").put("effectId", "replacement");
        replacement.withObject("/run/definition").put("definitionId", "catalog-2");
        for (String status : List.of("admitted", "running", "settled")) {
            replacement.withObject("/run").put("state", status);
            CommitTransactionRequest request = journal.requestDomain("replacement-" + status,
                    "hook_registration", replacement, List.of(), 500);
            journal.commit(request);
            journal.committed(request);
            assertThat(records.latestHookRegistration(TENANT, sessionId))
                    .contains("settled".equals(status) ? replacement : registration);
        }
        assertThat(records.listTasks(TENANT, sessionId, null, null, 10).tasks()).isEmpty();
        assertThat(state.findEvents(TENANT, sessionId, 0, 100)).extracting(EventRecord::type)
                .doesNotContain("task.updated");
    }

    @Test
    void keepsLatestCatalogWhenAnOlderRegistrationSettlesLater() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        CommitResource data = hookResource("hook-data", "hook-data", "{}".getBytes(StandardCharsets.UTF_8));
        ObjectNode older = ManagedHookRecordContractTest.fixtures()
                .get("templates").get("hook_registration").deepCopy();
        older.withObject("/catalogRef").put("digest", data.digest());
        commitDomain(journal, "older-admitted", "hook_registration", older, List.of(data));
        assertThat(records.latestHookRegistration(TENANT, sessionId)).isEmpty();

        ObjectNode newer = older.deepCopy();
        newer.put("registrationId", "registration-2").put("catalogRevision", 2);
        newer.withObject("/run").put("effectId", "registration-2");
        newer.withObject("/run/definition").put("definitionRevision", 2)
                .put("definitionDigest", "c".repeat(64));
        for (String status : List.of("admitted", "running", "settled")) {
            newer.withObject("/run").put("state", status);
            commitDomain(journal, "newer-" + status, "hook_registration", newer, List.of());
            if ("settled".equals(status)) {
                assertThat(records.latestHookRegistration(TENANT, sessionId)).contains(newer);
            } else {
                assertThat(records.latestHookRegistration(TENANT, sessionId)).isEmpty();
            }
        }
        for (String status : List.of("running", "settled")) {
            older.withObject("/run").put("state", status);
            commitDomain(journal, "older-" + status, "hook_registration", older, List.of());
            assertThat(new JdbcManagedExtensionRecordStore(jdbc, state)
                    .latestHookRegistration(TENANT, sessionId)).contains(newer);
        }
    }

    @Test
    void commitsAChannelDeliveryOnlyAgainstItsCommittedRoute() throws Exception {
        JsonNode fixtures = ManagedChannelRecordContractTest.fixtures();
        CommitResource policy = inline("{\"adapter\":\"email\"}",
                "managed-channel-policy");
        CommitResource result = inline("{\"text\":\"ok\"}",
                "managed-channel-reply");
        CommitResource seg1 = inline("part one", "managed-channel-segment");
        CommitResource seg2 = inline("part two", "managed-channel-segment");
        ObjectNode route = fixtures.get("templates").get("channel_route")
                .deepCopy();
        route.set("policyRef", hookRef(policy));
        ObjectNode delivery = fixtures.get("templates").get("channel_delivery")
                .deepCopy();
        delivery.set("contentRef", hookRef(result));
        ((ObjectNode) delivery.get("segments").get(0)).set("contentRef",
                hookRef(seg1));
        ((ObjectNode) delivery.get("segments").get(1)).set("contentRef",
                hookRef(seg2));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        // H5c: no route yet, no delivery.
        assertThatThrownBy(() -> journal.commit(journal.requestDomain(
                "delivery-0", "channel_delivery", delivery,
                List.of(result, seg1, seg2), 1000)))
                .hasMessageContaining("pinned revision");
        commitDomain(journal, "route-1", "channel_route", route,
                List.of(policy));
        // The route is at revision 3; a plan against another revision is
        // refused.
        ObjectNode stale = delivery.deepCopy();
        stale.put("routeRevision", 2);
        assertThatThrownBy(() -> journal.commit(journal.requestDomain(
                "delivery-stale", "channel_delivery", stale,
                List.of(result, seg1, seg2), 1000)))
                .hasMessageContaining("pinned revision");
        commitDomain(journal, "delivery-1", "channel_delivery", delivery,
                List.of(result, seg1, seg2));
        assertThat(records.listRecords(TENANT, sessionId, "channel_delivery"))
                .extracting(record -> record.get("deliveryId").asText())
                .containsExactly("delivery-1");
        // A retired route admits no new delivery.
        ObjectNode retired = route.deepCopy();
        retired.withObject("/run").put("state", "cancelled");
        commitDomain(journal, "route-2", "channel_route", retired, List.of());
        ObjectNode second = delivery.deepCopy();
        second.put("deliveryId", "delivery-2");
        second.withObject("/run").put("effectId", "delivery-2")
                .put("deliveryId", "delivery-2");
        assertThatThrownBy(() -> journal.commit(journal.requestDomain(
                "delivery-2", "channel_delivery", second,
                List.of(result, seg1, seg2), 2000)))
                .hasMessageContaining("pinned revision");
    }

    private static CommitResource inline(String text, String kind) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        return new CommitResource(ExtensionRecordJournal.resourceId(bytes),
                kind, 1, bytes.length, ExtensionRecordJournal.sha256(bytes),
                Base64.getEncoder().encodeToString(bytes));
    }

    static void commitDomain(ExtensionRecordJournal journal, String commandId,
            String domain, JsonNode record, List<CommitResource> resources) {
        CommitTransactionRequest request = journal.requestDomain(commandId, domain, record, resources, 1000);
        journal.commit(request);
        journal.committed(request);
    }

    @Test
    void commitsHookMessageSnapshotsAndRejectsIncompleteOrMismatchedClosures() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode templates = ManagedHookRecordContractTest.fixtures().get("templates");
        CommitResource data = hookResource("hook-data", "hook-data", "{}".getBytes(StandardCharsets.UTF_8));
        ObjectNode registration = templates.get("hook_registration").deepCopy();
        registration.set("catalogRef", hookRef(data));
        for (String status : List.of("admitted", "running", "settled")) {
            registration.withObject("/run").put("state", status);
            commitDomain(journal, "register-" + status, "hook_registration", registration, List.of(data));
        }
        long resourcesBefore = rows("ma_resource", sessionId);
        byte[] messages = ("[{\"role\":\"user\",\"content\":\"" + "😀".repeat(20_000) + "\"}]")
                .getBytes(StandardCharsets.UTF_8);
        CommitResource first = hookResource("messages-part-1", "managed-hook-message-part",
                Arrays.copyOfRange(messages, 0, 60 * 1024));
        CommitResource second = hookResource("messages-part-2", "managed-hook-message-part",
                Arrays.copyOfRange(messages, 60 * 1024, messages.length));
        ObjectNode manifestBody = JsonNodeFactory.instance.objectNode();
        manifestBody.putArray("parts").add(hookRef(first)).add(hookRef(second));
        CommitResource manifest = hookResource("messages", "managed-hook-message-chunks",
                ExtensionRecordJournal.bytes(manifestBody));
        ObjectNode planBody = JsonNodeFactory.instance.objectNode();
        planBody.set("messagesRef", hookRef(manifest));
        planBody.putObject("input").set("userObject", hookRef(hookResource("not-a-dependency", "user-data", messages)));
        CommitResource plan = hookResource("plan", "managed-hook-plan", ExtensionRecordJournal.bytes(planBody));
        ObjectNode execution = templates.get("hook_execution").deepCopy();
        execution.set("planRef", hookRef(plan));
        execution.set("inputRef", hookRef(data));
        execution.putNull("onceKey");
        for (List<CommitResource> incomplete : List.of(List.of(plan, first, second), List.of(plan, manifest, first))) {
            assertThatThrownBy(() -> journal.commit(journal.requestDomain("missing-messages", "hook_execution",
                    execution, incomplete, 1000))).isInstanceOf(ManagedAgentException.class);
            assertThat(revisions(sessionId)).isEqualTo(3);
            assertThat(rows("ma_resource", sessionId)).isEqualTo(resourcesBefore);
        }
        for (boolean mismatchPart : List.of(false, true)) {
            ObjectNode badPlanBody = planBody.deepCopy();
            ObjectNode badManifestBody = manifestBody.deepCopy();
            if (mismatchPart) {
                ((ObjectNode) badManifestBody.get("parts").get(1)).put("digest", "c".repeat(64));
            }
            CommitResource badManifest = hookResource("messages", "managed-hook-message-chunks",
                    ExtensionRecordJournal.bytes(badManifestBody));
            badPlanBody.set("messagesRef", hookRef(badManifest));
            if (!mismatchPart) {
                badPlanBody.withObject("/messagesRef").put("digest", "c".repeat(64));
            }
            CommitResource badPlan = hookResource("plan", "managed-hook-plan", ExtensionRecordJournal.bytes(badPlanBody));
            ObjectNode invalid = execution.deepCopy();
            invalid.set("planRef", hookRef(badPlan));
            assertThatThrownBy(() -> journal.commit(journal.requestDomain("mismatched-messages", "hook_execution",
                    invalid, List.of(badPlan, badManifest, first, second), 1000)))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("does not match");
            assertThat(revisions(sessionId)).isEqualTo(3);
            assertThat(rows("ma_resource", sessionId)).isEqualTo(resourcesBefore);
        }
        commitDomain(journal, "messages-valid", "hook_execution", execution, List.of(plan, manifest, first, second));
        assertThat(new JdbcManagedExtensionRecordStore(jdbc, state).listRecords(TENANT, sessionId, "hook_execution"))
                .extracting(JsonNode::toString).containsExactly(execution.toString());
        assertThat(sessionStore.readResource(TENANT, WORKSPACE, sessionId, manifest.resourceId(),
                "extension-writer-token-0123456789").bytes()).isEqualTo(ExtensionRecordJournal.bytes(manifestBody));
        ByteArrayOutputStream restored = new ByteArrayOutputStream();
        for (CommitResource part : List.of(first, second)) {
            restored.write(sessionStore.readResource(TENANT, WORKSPACE, sessionId, part.resourceId(),
                    "extension-writer-token-0123456789").bytes());
        }
        assertThat(restored.toByteArray()).isEqualTo(messages);

        CommitResource small = hookResource("small-messages", "managed-hook-messages", "[]".getBytes(StandardCharsets.UTF_8));
        planBody.set("messagesRef", hookRef(small));
        CommitResource smallPlan = hookResource("small-plan", "managed-hook-plan", ExtensionRecordJournal.bytes(planBody));
        ObjectNode smallExecution = execution.deepCopy();
        smallExecution.put("hookExecutionId", "small").put("occurrenceId", "small");
        smallExecution.withObject("/run").put("effectId", "small");
        smallExecution.set("planRef", hookRef(smallPlan));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("small-missing", "hook_execution",
                smallExecution, List.of(smallPlan), 1000))).isInstanceOf(ManagedAgentException.class);
        commitDomain(journal, "small-valid", "hook_execution", smallExecution, List.of(smallPlan, small));
        assertThat(sessionStore.readResource(TENANT, WORKSPACE, sessionId, small.resourceId(),
                "extension-writer-token-0123456789").bytes()).isEqualTo("[]".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void commitsChunkedHookInputsAndRejectsIncompleteOrInvalidInputClosures() throws Exception {
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode templates = ManagedHookRecordContractTest.fixtures().get("templates");
        CommitResource data = hookResource("hook-data", "hook-data", "{}".getBytes(StandardCharsets.UTF_8));
        ObjectNode registration = templates.get("hook_registration").deepCopy();
        registration.set("catalogRef", hookRef(data));
        for (String status : List.of("admitted", "running", "settled")) {
            registration.withObject("/run").put("state", status);
            commitDomain(journal, "register-" + status, "hook_registration", registration, List.of(data));
        }
        long resourcesBefore = rows("ma_resource", sessionId);
        byte[] inputBytes = ("{\"tool_name\":\"skill\",\"tool_response\":{\"output\":\""
                + "中文Skill正文".repeat(6_000) + "\"}}").getBytes(StandardCharsets.UTF_8);
        assertThat(inputBytes.length).isGreaterThan(60 * 1024);
        CommitResource first = hookResource("input-part-1", "managed-hook-input-part",
                Arrays.copyOfRange(inputBytes, 0, 60 * 1024));
        CommitResource second = hookResource("input-part-2", "managed-hook-input-part",
                Arrays.copyOfRange(inputBytes, 60 * 1024, inputBytes.length));
        ObjectNode manifestBody = JsonNodeFactory.instance.objectNode();
        manifestBody.putArray("parts").add(hookRef(first)).add(hookRef(second));
        CommitResource manifest = hookResource("hook-input-chunks", "managed-hook-input-chunks",
                ExtensionRecordJournal.bytes(manifestBody));
        ObjectNode planBody = JsonNodeFactory.instance.objectNode();
        planBody.set("inputRef", hookRef(manifest));
        CommitResource plan = hookResource("plan-chunked", "managed-hook-plan",
                ExtensionRecordJournal.bytes(planBody));
        ObjectNode execution = templates.get("hook_execution").deepCopy();
        execution.set("planRef", hookRef(plan));
        execution.set("inputRef", hookRef(manifest));
        execution.putNull("onceKey");
        for (List<CommitResource> incomplete : List.of(
                List.of(plan, first, second), List.of(plan, manifest, first))) {
            assertThatThrownBy(() -> journal.commit(journal.requestDomain("missing-input", "hook_execution",
                    execution, incomplete, 1000))).isInstanceOf(ManagedAgentException.class);
            assertThat(revisions(sessionId)).isEqualTo(3);
            assertThat(rows("ma_resource", sessionId)).isEqualTo(resourcesBefore);
        }
        for (boolean mismatchPart : List.of(false, true)) {
            ObjectNode badPlanBody = planBody.deepCopy();
            ObjectNode badManifestBody = manifestBody.deepCopy();
            if (mismatchPart) {
                ((ObjectNode) badManifestBody.get("parts").get(1)).put("digest", "c".repeat(64));
            }
            CommitResource badManifest = hookResource("hook-input-chunks", "managed-hook-input-chunks",
                    ExtensionRecordJournal.bytes(badManifestBody));
            badPlanBody.set("inputRef", hookRef(badManifest));
            if (!mismatchPart) {
                badPlanBody.withObject("/inputRef").put("digest", "c".repeat(64));
            }
            CommitResource badPlan = hookResource("plan-chunked", "managed-hook-plan",
                    ExtensionRecordJournal.bytes(badPlanBody));
            ObjectNode invalid = execution.deepCopy();
            invalid.set("planRef", hookRef(badPlan));
            invalid.set("inputRef", hookRef(badManifest));
            assertThatThrownBy(() -> journal.commit(journal.requestDomain("mismatched-input", "hook_execution",
                    invalid, List.of(badPlan, badManifest, first, second), 1000)))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("does not match");
            assertThat(revisions(sessionId)).isEqualTo(3);
            assertThat(rows("ma_resource", sessionId)).isEqualTo(resourcesBefore);
        }
        ObjectNode wrongPartKindBody = JsonNodeFactory.instance.objectNode();
        wrongPartKindBody.putArray("parts").add(hookRef(data));
        CommitResource wrongPartManifest = hookResource("wrong-part-manifest", "managed-hook-input-chunks",
                ExtensionRecordJournal.bytes(wrongPartKindBody));
        ObjectNode wrongPartPlanBody = JsonNodeFactory.instance.objectNode();
        wrongPartPlanBody.set("inputRef", hookRef(wrongPartManifest));
        CommitResource wrongPartPlan = hookResource("wrong-part-plan", "managed-hook-plan",
                ExtensionRecordJournal.bytes(wrongPartPlanBody));
        ObjectNode wrongPartExecution = execution.deepCopy();
        wrongPartExecution.set("planRef", hookRef(wrongPartPlan));
        wrongPartExecution.set("inputRef", hookRef(wrongPartManifest));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("wrong-part-kind", "hook_execution",
                wrongPartExecution, List.of(wrongPartPlan, wrongPartManifest, data), 1000)))
                .isInstanceOf(ManagedAgentException.class);
        ObjectNode emptyPartsBody = JsonNodeFactory.instance.objectNode();
        emptyPartsBody.putArray("parts");
        CommitResource emptyPartsManifest = hookResource("empty-parts-manifest", "managed-hook-input-chunks",
                ExtensionRecordJournal.bytes(emptyPartsBody));
        ObjectNode emptyPartsPlanBody = JsonNodeFactory.instance.objectNode();
        emptyPartsPlanBody.set("inputRef", hookRef(emptyPartsManifest));
        CommitResource emptyPartsPlan = hookResource("empty-parts-plan", "managed-hook-plan",
                ExtensionRecordJournal.bytes(emptyPartsPlanBody));
        ObjectNode emptyPartsExecution = execution.deepCopy();
        emptyPartsExecution.set("planRef", hookRef(emptyPartsPlan));
        emptyPartsExecution.set("inputRef", hookRef(emptyPartsManifest));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("empty-parts", "hook_execution",
                emptyPartsExecution, List.of(emptyPartsPlan, emptyPartsManifest), 1000)))
                .isInstanceOf(ManagedAgentException.class);
        ObjectNode dualPlanBody = planBody.deepCopy();
        dualPlanBody.putObject("input").put("tool_name", "skill");
        CommitResource dualPlan = hookResource("dual-plan", "managed-hook-plan",
                ExtensionRecordJournal.bytes(dualPlanBody));
        ObjectNode dualExecution = execution.deepCopy();
        dualExecution.set("planRef", hookRef(dualPlan));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("dual-input", "hook_execution",
                dualExecution, List.of(dualPlan, manifest, first, second), 1000)))
                .isInstanceOf(ManagedAgentException.class);

        commitDomain(journal, "input-chunks-valid", "hook_execution", execution,
                List.of(plan, manifest, first, second));
        ByteArrayOutputStream restored = new ByteArrayOutputStream();
        for (CommitResource part : List.of(first, second)) {
            restored.write(sessionStore.readResource(TENANT, WORKSPACE, sessionId, part.resourceId(),
                    "extension-writer-token-0123456789").bytes());
        }
        assertThat(restored.toByteArray()).isEqualTo(inputBytes);

        CommitResource singleInput = hookResource("single-input", "managed-hook-input",
                "{\"tool_name\":\"skill\"}".getBytes(StandardCharsets.UTF_8));
        ObjectNode singlePlanBody = JsonNodeFactory.instance.objectNode();
        singlePlanBody.set("inputRef", hookRef(singleInput));
        CommitResource singlePlan = hookResource("single-input-plan", "managed-hook-plan",
                ExtensionRecordJournal.bytes(singlePlanBody));
        ObjectNode singleExecution = execution.deepCopy();
        singleExecution.put("hookExecutionId", "single-input-exec").put("occurrenceId", "single-input-exec");
        singleExecution.withObject("/run").put("effectId", "single-input-exec");
        singleExecution.set("planRef", hookRef(singlePlan));
        singleExecution.set("inputRef", hookRef(singleInput));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("single-input-missing", "hook_execution",
                singleExecution, List.of(singlePlan), 1000))).isInstanceOf(ManagedAgentException.class);
        commitDomain(journal, "single-input-valid", "hook_execution", singleExecution,
                List.of(singlePlan, singleInput));

        ObjectNode childExecution = execution.deepCopy();
        childExecution.put("hookExecutionId", "child-chunked").put("ordinal", 1).put("hookId", "h1");
        childExecution.withObject("/run").put("effectId", "child-chunked");
        byte[] modifiedInput = ("{\"tool_name\":\"skill\",\"tool_input\":{\"updated\":\""
                + "改写内容".repeat(6_000) + "\"}}").getBytes(StandardCharsets.UTF_8);
        CommitResource modFirst = hookResource("mod-part-1", "managed-hook-input-part",
                Arrays.copyOfRange(modifiedInput, 0, 60 * 1024));
        CommitResource modSecond = hookResource("mod-part-2", "managed-hook-input-part",
                Arrays.copyOfRange(modifiedInput, 60 * 1024, modifiedInput.length));
        ObjectNode modManifestBody = JsonNodeFactory.instance.objectNode();
        modManifestBody.putArray("parts").add(hookRef(modFirst)).add(hookRef(modSecond));
        CommitResource modManifest = hookResource("mod-input-chunks", "managed-hook-input-chunks",
                ExtensionRecordJournal.bytes(modManifestBody));
        childExecution.set("inputRef", hookRef(modManifest));
        assertThatThrownBy(() -> journal.commit(journal.requestDomain("child-missing-part", "hook_execution",
                childExecution, List.of(plan, manifest, first, second, modManifest, modFirst), 1000)))
                .isInstanceOf(ManagedAgentException.class);
        commitDomain(journal, "child-chunked-valid", "hook_execution", childExecution,
                List.of(plan, manifest, first, second, modManifest, modFirst, modSecond));
    }

    static CommitResource hookResource(String id, String kind, byte[] bytes) {
        return new CommitResource(id, kind, 1, bytes.length, ExtensionRecordJournal.sha256(bytes),
                Base64.getEncoder().encodeToString(bytes));
    }

    static ObjectNode hookRef(CommitResource resource) {
        return JsonNodeFactory.instance.objectNode().put("resourceId", resource.resourceId()).put("kind", resource.kind())
                .put("schemaVersion", resource.schemaVersion()).put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }

    private ExtensionRecordJournal journal(String sessionId) {
        return new ExtensionRecordJournal(sessionStore, TENANT, WORKSPACE,
                sessionId).open();
    }

    private long revisions(String sessionId) {
        Long total = jdbc.queryForObject("SELECT COALESCE(SUM(revision), 0)"
                        + " FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, sessionId);
        return total == null ? 0 : total;
    }

    private long rows(String table, String sessionId) {
        Long count = jdbc.queryForObject("SELECT COUNT(*) FROM " + table
                        + " WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, sessionId);
        return count == null ? 0 : count;
    }

    private static List<JsonNode> chain() throws Exception {
        List<JsonNode> revisions = new ArrayList<>();
        fixtures().required("monitorChainCases").get(0).required("revisions")
                .forEach(revisions::add);
        return revisions;
    }

    private static JsonNode fixtures() throws Exception {
        return ManagedExtensionProjectionContractTest.fixtures();
    }

    // Restored verbatim from main (b2c95e04dc): H3 task-journal and resource
    // witnesses this PR deleted although they do not assert the stream channel.
    @Test
    void keepsCommittingRecordsWhenTheTaskJournalRefusesPastItsBound()
            throws Exception {
        JsonNode chain = fixtures().required("monitorChainCases").get(0);
        JsonNode first = chain.required("revisions").get(0);
        JsonNode second = chain.required("revisions").get(1);
        // The witness only bites if the second revision actually changes the
        // task view, because only a view change appends a journal event.
        assertThat(ManagedExtensionProjectionContractTest
                .view(second.required("view")))
                .isNotEqualTo(ManagedExtensionProjectionContractTest
                        .view(first.required("view")));
        String sessionId = UUID.randomUUID().toString();
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode monitor = first.required("monitorRun");
        journal.commitMonitor("wedge-0", monitor,
                first.required("occurredAt").longValue());
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "monitor_run",
                        monitor.required("monitorId").textValue()));

        // One unarchived output pins the retention floor, so the automatic
        // pass cannot expire anything and the bound starts refusing. The
        // output admission gate reads the durable Session row, so bind this
        // Session to its workspace first.
        if (jdbc.update("UPDATE ma_session SET workspace_id = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                WORKSPACE, TENANT, sessionId) == 0) {
            jdbc.update("INSERT INTO ma_session (tenant_id,"
                            + " session_id, agent_id, status, gmt_create,"
                            + " gmt_modified, workspace_id,"
                            + " workspace_generation, workspace_storage_id,"
                            + " cwd_relative, context_config_ref,"
                            + " context_revision, workspace_config_ref,"
                            + " workspace_policy_ref) VALUES"
                            + " (?, ?, 'qwen-code', 'ACTIVE', 1, 1,"
                            + " ?, 1, 'storage-1', '.', ?, 1,"
                            + " 'config', 'policy')",
                    TENANT, sessionId, WORKSPACE,
                    "sha256:" + ExtensionRecordJournal.sha256(
                            "config\u0000policy"));
        }
        JdbcManagedTaskEventStore events = new JdbcManagedTaskEventStore(jdbc);
        events.appendOutput(TENANT, sessionId, taskId, "x", false, null,
                null, null, null, 0);
        for (int round = 0; round < JdbcManagedTaskEventStore.BACKLOG_BOUND - 1;
                round++) {
            events.appendStateChange(TENANT, sessionId, taskId, "running",
                    "ready", round);
        }
        assertThatThrownBy(() -> events.appendStateChange(TENANT, sessionId,
                taskId, "running", "ready", 0))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo(
                                JdbcManagedTaskEventStore.CODE_BACKLOG_FULL));

        // The record row is the authoritative state; a full derived feed
        // degrades the feed and never wedges the commit that feeds it.
        journal.commitMonitor("wedge-1", second.required("monitorRun"),
                second.required("occurredAt").longValue());
        assertThat(records.findTask(TENANT, sessionId, taskId).orElseThrow()
                .projection())
                .isEqualTo(ManagedExtensionProjectionContractTest
                        .view(second.required("view")));
    }

    @Test
    void answersCursorExpiredRatherThanAGappedPageWhenTheFloorMoved()
            throws Exception {
        JsonNode chain = fixtures().required("monitorChainCases").get(0);
        JsonNode first = chain.required("revisions").get(0);
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                        + " session_id, agent_id, status, gmt_create,"
                        + " gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)",
                TENANT, sessionId);
        // The ownership read resolves the principal row; the raw fixture must
        // carry the same version-1 layout the service writes, matching the
        // ofUser(TENANT, TENANT) principal the query below presents.
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                        + " version, user_id, actor_present, actor_subject_id,"
                        + " gmt_create) VALUES (?, ?, 1, ?, FALSE, NULL, 1)",
                TENANT, sessionId, TENANT);
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode monitor = first.required("monitorRun");
        journal.commitMonitor("race-0", monitor,
                first.required("occurredAt").longValue());
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "monitor_run",
                        monitor.required("monitorId").textValue()));
        // The floor stands at 2 when the read begins and at 7 once the
        // events have loaded: an expiry that deleted everything through 7
        // happened mid-read, so the contract's 409 must stand where a
        // gapped page previously was — the marker flips at the read itself
        // because that is what concurrent expiry means here.
        final java.util.concurrent.atomic.AtomicBoolean readHappened =
                new java.util.concurrent.atomic.AtomicBoolean();
        JdbcManagedTaskEventStore racing = new JdbcManagedTaskEventStore(jdbc) {
            @Override
            public CursorPositions positions(String tenantId,
                    String session, String task) {
                return new CursorPositions(9, readHappened.get() ? 7 : 2,
                        List.of());
            }

            @Override
            public EventPage read(String tenantId, String session,
                    String task, long afterSequence, int limit) {
                readHappened.set(true);
                return new EventPage(List.of(), false);
            }
        };
        ManagedTaskService service = new ManagedTaskService(agents, records,
                racing);
        String cursor = ManagedTaskEventStore.encodeCursor(TENANT, sessionId, taskId, 2);
        assertThatThrownBy(() -> service.queryWebShellTaskEvents(TENANT,
                TENANT, sessionId, taskId, cursor, 10))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("cursor_expired");
                });
    }

    @Test
    void pagesFreshEventsAgainstTheRealJournal() throws Exception {
        JsonNode chain = fixtures().required("monitorChainCases").get(0);
        JsonNode first = chain.required("revisions").get(0);
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                        + " session_id, agent_id, status, gmt_create,"
                        + " gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)",
                TENANT, sessionId);
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                        + " version, user_id, actor_present, actor_subject_id,"
                        + " gmt_create) VALUES (?, ?, 1, ?, FALSE, NULL, 1)",
                TENANT, sessionId, TENANT);
        ExtensionRecordJournal journal = journal(sessionId);
        JsonNode monitor = first.required("monitorRun");
        journal.commitMonitor("fresh-0", monitor,
                first.required("occurredAt").longValue());
        String taskId = ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, "monitor_run",
                        monitor.required("monitorId").textValue()));
        var page = tasks.queryWebShellTaskEvents(TENANT, TENANT, sessionId,
                taskId, null, 10);
        assertThat(page.data()).hasSize(1);
        assertThat(page.nextCursor()).isEqualTo(
                ManagedTaskEventStore.encodeCursor(TENANT, sessionId, taskId, 1));
        // An as-of-now explicit cursor still admits: the floor did not move
        // past it while the read was happening.
        assertThat(tasks.queryWebShellTaskEvents(TENANT, TENANT, sessionId,
                taskId, page.nextCursor(), 10).data()).isEmpty();
    }

    @Test
    void answersTheThreeResourceRefusals() throws Exception {
        byte[] start = ExtensionRecordJournal.bytes(chain().get(0)
                .required("monitorRun"));
        // A body the reference names was never committed.
        String missing = UUID.randomUUID().toString();
        ExtensionRecordJournal missingJournal = journal(missing);
        assertThatThrownBy(() -> missingJournal.commit(
                missingJournal.request(ExtensionRecordJournal.OPERATION,
                        "missing", start, 1_000,
                        event -> ((ObjectNode) event.at(
                                "/payload/recordRef")).put("resourceId",
                                        "missing-body-1"),
                        records -> records))).isInstanceOfSatisfying(
                ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo(
                            ManagedSessionStoreModels.ERROR_RESOURCE_MISSING);
                    assertThat(error.getStatus()).isEqualTo(
                            HttpStatus.CONFLICT.value());
                });
        // A row that no longer reads back, two ways the store knows it.
        String corruptSession = UUID.randomUUID().toString();
        ExtensionRecordJournal corruptJournal = journal(corruptSession);
        JsonNode first = chain().get(0).required("monitorRun");
        corruptJournal.commitMonitor("corrupt-1", first, 1_000);
        String corruptId = jdbc.queryForObject(
                "SELECT record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? LIMIT 1",
                String.class, TENANT, corruptSession);
        // Its bytes no longer hold its recorded digest.
        byte[] shifted = ExtensionRecordJournal.bytes(((ObjectNode) first
                .deepCopy()).put("maxEvents", 1));
        jdbc.update("UPDATE ma_resource SET"
                        + " inline_bytes = ?, byte_length = ? WHERE"
                        + " tenant_id = ? AND resource_id = ?",
                shifted, shifted.length, TENANT, corruptId);
        assertThatThrownBy(() -> corruptJournal.commitMonitor("corrupt-2",
                chain().get(1).required("monitorRun"), 2_000))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo(
                            "managed_session_resource_corrupt");
                    assertThat(error.getStatus()).isEqualTo(
                            HttpStatus.INTERNAL_SERVER_ERROR.value());
                });
        // Its Session is not the request's, though the row says otherwise.
        String foreignSession = UUID.randomUUID().toString();
        ExtensionRecordJournal foreignJournal = journal(foreignSession);
        foreignJournal.commitMonitor("foreign-1", first, 1_000);
        String foreignId = jdbc.queryForObject(
                "SELECT record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? LIMIT 1",
                String.class, TENANT, foreignSession);
        jdbc.update("UPDATE ma_resource SET"
                        + " tenant_id = 'other-tenant' WHERE tenant_id = ?"
                        + " AND resource_id = ?",
                TENANT, foreignId);
        assertThatThrownBy(() -> foreignJournal.commitMonitor("foreign-2",
                chain().get(1).required("monitorRun"), 2_000))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo(
                            "managed_session_not_found");
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.NOT_FOUND.value());
                });
    }
}
