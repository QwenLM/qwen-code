package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegatedApprovalMode;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Answer;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Dispatch;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.persistence.JdbcLocalDelivery;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

/** What a dispatch answers, whom it checks and what it leaves behind (#22906). */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-delegation-dispatch;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class SessionDelegationDispatchTest extends SessionDelegationFixture {
    // The fixture drives real worktrees explicitly, including the pre-READY rejection window.
    @MockitoBean(name = "sessionWorktreeScheduler")
    private ThreadPoolTaskScheduler worktreeScheduler;
    @Autowired private JdbcManagedExtensionRecordStore extensionRecords;
    @Autowired private JdbcManagedTaskEventStore taskEvents;

    ManagedTaskService taskService() {
        return new ManagedTaskService(sessions, extensionRecords, taskEvents, delegations);
    }

    String taskSha(ManagedTaskService tasks, String parent, String run) {
        String key = ManagedExtensionProjection.recordKey(parent, "child_run", run);
        return tasks.getWebShellTask(tenant, OWNER, parent, ManagedExtensionProjection.taskId(key)).deliverySha();
    }

    @Test
    void createsAnOrdinaryTargetSessionOnceAndKeepsAnsweringWithIt() {
        String session = delegating();

        Answer answer = dispatch(session);

        assertThat(answer.state()).isEqualTo("dispatched");
        assertThat(sessionsOf("ws-b")).containsExactly(answer.targetSessionId());
        var target = store.requireSession(tenant, answer.targetSessionId());
        assertThat(target.status()).isEqualTo("ACTIVE");
        assertThat(target.workspace().getCwdRelative()).isEqualTo(".");
        assertThat(target.title()).isEqualTo("Check the API");
        assertThat(target.approvalMode()).isEqualTo("default");
        assertThat(store.findChildLineage(tenant, answer.targetSessionId())).isNull();
        assertThat(jdbc.queryForObject("SELECT creator_actor_key FROM ma_session WHERE tenant_id = ? AND session_id"
                + " = ?", String.class, tenant, answer.targetSessionId())).isEqualTo(OWNER);
        assertThat(jdbc.queryForObject("SELECT input_json FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND"
                + " turn_id = ?", String.class, tenant, answer.targetSessionId(), answer.targetTurnId()))
                .contains("Look at the API of this Workspace.");
        Row row = delegations.find(tenant, session, RUN);
        assertThat(row.state()).isEqualTo("watching");
        assertThat(row.actorId()).isEqualTo(OWNER);
        assertThat(row.targetTurnId()).isEqualTo(answer.targetTurnId());
        assertThat(delegations.source(tenant, answer.targetSessionId()).delegated()).isTrue();

        assertThat(dispatch(session)).isEqualTo(answer);
        // Even what would refuse a new delegation does not change an answer.
        grant("ws-b", OWNER, null);
        assertThat(dispatch(session)).isEqualTo(answer);
        assertThat(sessionsOf("ws-b")).hasSize(1);
    }

    @Test
    void crossWorkspaceFollowUpRejectsInvalidEnvelopesBeforeStartingATurn() {
        String parent = delegating();
        Row original = dispatches.settle(tenant, parent, RUN);
        String target = original.targetSessionId();
        idle(target);
        for (String field : List.of("baseSessionId", "dependsOnSessionIds", "name", "schemaVersion")) {
            ObjectNode launch = json.createObjectNode().put("schemaVersion", 1)
                    .put("sourcePromptId", promptOf(parent)).put("targetWorkspaceId", "ws-b");
            var follow = launch.putObject("followUp").put("targetSessionId", target).put("prompt", "Continue");
            switch (field) {
                case "baseSessionId" -> follow.put(field, "another");
                case "dependsOnSessionIds" -> follow.putArray(field).add("another");
                case "name" -> launch.put(field, "Only for creation");
                case "schemaVersion" -> launch.put(field, 2);
            }
            delegate(parent, field, "ws-b", "sent", launch);
            Row refused = dispatches.settle(tenant, parent, field);
            assertThat(refused.failureCode()).as(field).isEqualTo("delegation_unavailable");
            assertThat(refused.hasTarget()).isFalse();
            assertThat(turnsOf(target)).containsExactly(original.targetTurnId());
        }
        followUp(parent, "plain", "ws-b", target);
        Row plain = dispatches.settle(tenant, parent, "plain");
        assertThat(turnsOf(target)).containsExactly(original.targetTurnId(), plain.targetTurnId());
    }

    @Test
    void startsInTheImportedProjectOnlyAfterEveryoneHasAccess(@TempDir Path temp) throws IOException {
        String workspace = importProject(temp);
        String session = session("ws-a", "default");
        turnBy(session, ASKER);
        String prompt = promptOf(session);
        assertUnavailable(session, "hidden", workspace, prompt);
        assertThat(sessionsOf(workspace)).isEmpty();

        grant(workspace, ASKER, "OPERATOR");
        delegate(session, RUN, workspace, "sent", prompt);
        Answer answer = dispatch(session);

        assertThat(answer.state()).isEqualTo("dispatched");
        assertThat(store.requireSession(tenant, answer.targetSessionId()).workspace().getCwdRelative()).isEqualTo("L");
        assertThat(store.requireSession(tenant, session).workspace().getCwdRelative()).isEqualTo(".");
        assertThat(dispatch(session)).isEqualTo(answer);
        assertThat(sessionsOf(workspace)).containsExactly(answer.targetSessionId());
        assertThat(turnsOf(answer.targetSessionId())).containsExactly(answer.targetTurnId());
    }

    @Test
    void replayAndFollowUpKeepAnOlderDelegationAtTheStorageRoot(@TempDir Path temp) throws IOException {
        String workspace = importProject(temp);
        String session = session("ws-a", "default");
        delegate(session, RUN, workspace, "sent", promptOf(session));
        var original = sessions.createDelegatedSession(tenant, OWNER, defaultOrigin(session, workspace),
                new WorkspaceSelection(workspace, "."), "Check the API", "Look at the API of this Workspace.", "default");

        Answer replay = dispatch(session);
        assertThat(replay.targetSessionId()).isEqualTo(original.sessionId());
        assertThat(replay.targetTurnId()).isEqualTo(original.turnId());
        assertThat(turnsOf(original.sessionId())).containsExactly(original.turnId());

        idle(original.sessionId());
        followUp(session, "second", workspace, original.sessionId());
        Row next = dispatches.settle(tenant, session, "second");
        assertThat(next.targetSessionId()).isEqualTo(original.sessionId());
        assertThat(turnsOf(original.sessionId())).containsExactly(original.turnId(), next.targetTurnId());
        assertThat(sessionsOf(workspace)).containsExactly(original.sessionId());
        assertThat(store.requireSession(tenant, original.sessionId()).workspace().getCwdRelative()).isEqualTo(".");
    }

    @ParameterizedTest
    @ValueSource(strings = {"00000000-0000-1000", "ffffffff-ffff-5fff"})
    void isolatedLocalDispatchPinsHeadAndReplaysWithoutAnotherCheckout(String prefix, @TempDir Path temp) throws Exception {
        var broker = properties.getRuntimeBroker();
        broker.setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setEnabled(true);
        broker.setSessionWorktreesEnabled(true);
        broker.setDurableLocalProcess(true);
        broker.setProvisioner("local-process");
        broker.setBoundSessionIsolationClass("session");
        properties.getHarness().setCrossWorkspaceDelegationEnabled(false);
        properties.getHarness().setSameWorkspaceWorktreeDelegationEnabled(true);
        broker.setWorkspaceMounts(List.of());
        when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(true);
        var guard = new WorkspaceStorageGuard(jdbc, transactions, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), tenant, "1", "2", "birth"));
        String workspace = new WorkspaceCreationStore(jdbc, transactions, guard, registry, properties, json, Clock.systemUTC())
                .create(tenant, OWNER, "Local", "create").workspaceId();
        var trees = VerificationFixtures.configure(new JdbcSessionWorktreeStore(jdbc, transactions, registry, guard));
        var digests = new RequestDigests();
        store = transactional(new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                new SdkHarnessRules(), new LocalWorktreeFiles(), new JdbcManagedSessionSkills(jdbc, json, digests, null),
                null, null, definitions, trees, null));
        sessions = new ManagedAgentService(store, digests, org.mockito.Mockito.mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        dispatches = new SessionDelegationService(writers, delegations, records, sessions, store, registry, harness,
                properties, json);
        Path root = trees.source(tenant, OWNER, new WorkspaceSelection(workspace, ".")).root();
        Path project = Files.createDirectory(root.resolve("project"));
        git(project, "init", "-b", "main");
        Files.writeString(project.resolve("file"), "committed");
        git(project, "add", "file");
        git(project, "commit", "-m", "base");
        String base = git(project, "rev-parse", "HEAD");
        Files.writeString(project.resolve("file"), "dirty");
        String parent = sessions.createWorkspaceSession(tenant, OWNER, "parent", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "Start")), new WorkspaceSelection(workspace, "project"), "default",
                null, null, null, null, null, null, null, null, prefix + UUID.randomUUID().toString().substring(18))
                .sessionId();
        journals.put(parent, new ExtensionRecordJournal(writers, tenant, workspace, parent).open());
        var launch = json.createObjectNode().put("schemaVersion", 1).put("sourcePromptId", promptOf(parent))
                .put("targetWorkspaceId", workspace);
        launch.putObject("worktree").put("isolation", "worktree").put("prompt", "Look.");
        delegate(parent, "mixed", workspace, "sent", launch.deepCopy().put("prompt", "shared"));
        assertThat(dispatches.settle(tenant, parent, "mixed").hasTarget()).isFalse();
        when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(false);
        delegate(parent, "old", workspace, "sent", launch);
        assertThat(dispatches.settle(tenant, parent, "old").failureCode()).isEqualTo("delegation_unavailable");
        when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(true);
        delegate(parent, RUN, workspace, "sent", launch);
        var execution = VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, transactions));
        var service = VerificationFixtures.configure(new SessionWorktreeService(trees, execution, properties, store));
        sessions.setSessionWorktrees(service);
        try {
            Row answer = dispatches.settle(tenant, parent, RUN);
            assertThat(answer.hasTarget()).as("dispatch failure: %s", answer.failureCode()).isTrue();
            git(project, "commit", "--allow-empty", "-m", "advance");
            assertThat(git(project, "rev-parse", "HEAD")).isNotEqualTo(base);
            assertThat(dispatches.settle(tenant, parent, RUN)).isEqualTo(answer);
            assertThat(sessionsOf(workspace)).containsExactlyInAnyOrder(parent, answer.targetSessionId());
            assertThat(turnsOf(answer.targetSessionId())).containsExactly(answer.targetTurnId());
            assertThat(delegations.source(tenant, answer.targetSessionId()).mayDelegate()).isFalse();
            var pending = JdbcSessionWorktreeStore.find(jdbc, tenant, answer.targetSessionId());
            assertThat(pending.plan().sourceCwdRelative()).isEqualTo("project");
            assertThat(pending.plan().baseCommit()).isEqualTo(base);
            followUp(parent, "early", workspace, answer.targetSessionId());
            assertThat(dispatches.settle(tenant, parent, "early").failureCode()).isEqualTo("delegation_session_unavailable");
            service.drive(pending);
            var ready = trees.describe(tenant, answer.targetSessionId());
            assertThat(ready.state()).as("worktree failure: %s",
                    JdbcSessionWorktreeStore.find(jdbc, tenant, answer.targetSessionId()).errorCode()).isEqualTo("ready");
            assertThat(ready.baseCommit()).isEqualTo(base);
            assertThat(store.requireSession(tenant, answer.targetSessionId()).workspace().getCwdRelative())
                    .isEqualTo(ready.cwdRelative());
            assertThat(Files.readString(root.resolve(ready.cwdRelative()).resolve("file"))).isEqualTo("committed");
            verifyDelivery(trees, parent, workspace, answer, root.resolve(ready.cwdRelative()));
            assertThat(Files.readString(project.resolve("file"))).isEqualTo("dirty");
            idle(answer.targetSessionId());
            followUp(parent, "self", workspace, parent);
            assertThat(dispatches.settle(tenant, parent, "self").failureCode()).isEqualTo("delegation_session_unavailable");
            String unrelated = sessions.createWorkspaceSession(tenant, OWNER, "other", "qwen-code", null, null, null,
                    List.of(new InputBlock("input_text", "Start")), new WorkspaceSelection(workspace, "project"), "default")
                    .sessionId();
            journals.put(unrelated, new ExtensionRecordJournal(writers, tenant, workspace, unrelated).open());
            followUp(unrelated, "foreign", workspace, answer.targetSessionId());
            assertThat(dispatches.settle(tenant, unrelated, "foreign").failureCode()).isEqualTo("delegation_session_unavailable");
            followUp(parent, "shared", workspace, unrelated);
            assertThat(dispatches.settle(tenant, parent, "shared").failureCode()).isEqualTo("delegation_session_unavailable");
            followUp(parent, "again", workspace, answer.targetSessionId());
            Row next = dispatches.settle(tenant, parent, "again");
            assertThat(next.targetSessionId()).as("follow-up: %s", next.failureCode()).isEqualTo(answer.targetSessionId());
            assertThat(dispatches.settle(tenant, parent, "again")).isEqualTo(next);
            assertThat(turnsOf(answer.targetSessionId())).containsExactly(answer.targetTurnId(), next.targetTurnId());
            assertThat(trees.describe(tenant, next.targetSessionId()).id()).isEqualTo(ready.id());
            idle(answer.targetSessionId());
            sessions.setSessionWorktrees(null);
            followUp(parent, "disabled", workspace, answer.targetSessionId());
            assertThat(dispatches.settle(tenant, parent, "disabled").failureCode())
                    .isEqualTo("worktree_unavailable");
            sessions.setSessionWorktrees(service);
            idle(answer.targetSessionId());
            followUp(parent, "foreground", workspace, answer.targetSessionId(), "tool");
            Row foreground = dispatches.settle(tenant, parent, "foreground");
            assertThat(foreground.hasTarget()).as("foreground: %s", foreground.failureCode()).isTrue();
            assertThat(foreground.targetSessionId()).isEqualTo(answer.targetSessionId());
            assertThat(records.childRunBody(tenant, parent, "foreground").path("completion").asText())
                    .isEqualTo("tool");
            assertThat(turnsOf(answer.targetSessionId())).contains(foreground.targetTurnId());
            assertThat(store.claimTurn(tenant, foreground.targetSessionId(), foreground.targetTurnId(),
                    "writer", Duration.ofMinutes(1))).isPresent();
            store.markSubmissionAttempted(tenant, foreground.targetSessionId(), foreground.targetTurnId(), "writer");
            store.recordAdmission(tenant, foreground.targetSessionId(), foreground.targetTurnId(),
                    "writer", "epoch-foreground", 0);
            var tx = new TransactionTemplate(transactions);
            tx.executeWithoutResult(status -> {
                store.recordHarnessEvents(tenant, foreground.targetSessionId(), foreground.targetTurnId(),
                        "writer", "epoch-foreground", List.of(new HarnessEvent(1, "epoch-foreground:1", new ProjectedEvent(
                                "turn.completed", Map.of("head", "f".repeat(40)), true, "COMPLETED", null, null))));
                assertThat(store.findTurn(tenant, foreground.targetSessionId(), foreground.targetTurnId())
                        .orElseThrow().status()).isEqualTo("COMPLETED");
                assertThat(operationResult(parent, "foreground")).contains("\"delivery\"");
            });
            elapse(600_000);
            try (var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(1)) {
                var relay = new SessionDelegationRelay(delegations, dispatches, records, sessions, registry, harness,
                        properties, json, pool);
                try {
                    delegations.findRunning("reader", 1000).stream().filter(item -> tenant.equals(item.tenantId())
                            && parent.equals(item.sessionId()) && "foreground".equals(item.childRunId()))
                            .forEach(relay::relay);
                } finally {
                    relay.stopRenewals();
                }
            }
            assertThat(current(trees, parent, workspace, answer.targetSessionId())).isNull();
            idle(answer.targetSessionId());
            injectedBy(parent, "reader");
            grant(workspace, "reader", "READER");
            followUp(parent, "revoked", workspace, answer.targetSessionId());
            assertThat(dispatches.settle(tenant, parent, "revoked").failureCode()).isEqualTo("delegation_target_unavailable");
            delegate(parent, "denied", workspace, "sent", launch);
            assertThat(dispatches.settle(tenant, parent, "denied").failureCode()).isEqualTo("delegation_target_unavailable");
            assertThat(trees.list(tenant, OWNER, workspace)).hasSize(1);
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(service, "stop");
        }
    }

    private void verifyDelivery(JdbcSessionWorktreeStore trees, String parent, String workspace, Row answer,
            Path checkout) throws Exception {
        String target = answer.targetSessionId();
        String turn = answer.targetTurnId();
        assertThat(store.claimTurn(tenant, target, turn, "writer", Duration.ofMinutes(1))).isPresent();
        store.markSubmissionAttempted(tenant, target, turn, "writer");
        store.recordAdmission(tenant, target, turn, "writer", "epoch", 0);
        git(checkout, "commit", "--allow-empty", "-m", "delivered");
        String delivered = git(checkout, "rev-parse", "HEAD");
        var events = List.of(new HarnessEvent(1, "epoch:1", new ProjectedEvent("turn.completed",
                Map.of("head", "f".repeat(40)), true, "COMPLETED", null, null)));
        var tx = new TransactionTemplate(transactions);
        tx.executeWithoutResult(status -> {
            store.recordHarnessEvents(tenant, target, turn, "writer", "epoch", events);
            assertThat(store.findTurn(tenant, target, turn).orElseThrow().status()).isEqualTo("COMPLETED");
            status.setRollbackOnly();
        });
        assertThat(frozen(parent)).isNull();
        assertThatThrownBy(() -> store.recordHarnessEvents(tenant, target, turn, "stale", "epoch", events))
                .isInstanceOf(IllegalStateException.class);
        assertThat(frozen(parent)).isNull();
        git(checkout, "switch", "--detach");
        tx.executeWithoutResult(status -> {
            store.recordHarnessEvents(tenant, target, turn, "writer", "epoch", events);
            assertThat(store.findTurn(tenant, target, turn).orElseThrow().status()).isEqualTo("COMPLETED");
            assertThat(jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?", String.class, tenant, parent, RUN))
                    .doesNotContain("\"delivery\"");
            status.setRollbackOnly();
        });
        git(checkout, "switch", "-");
        completeDelivery(parent, target, () -> tx.executeWithoutResult(status ->
                store.recordHarnessEvents(tenant, target, turn, "writer", "epoch", events)));
        assertThat(frozen(parent)).isEqualTo(delivered);
        git(checkout, "commit", "--allow-empty", "-m", "later");
        assertThat(git(checkout, "rev-parse", "HEAD")).isNotEqualTo(delivered);
        assertThat(current(trees, parent, workspace, target)).isNull();
        elapse(600_000);
        try (var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(1)) {
            var relay = new SessionDelegationRelay(delegations, dispatches, records, sessions, registry, harness,
                    properties, json, pool);
            try {
                delegations.findRunning("reader", 1000).stream().filter(item -> tenant.equals(item.tenantId())
                        && parent.equals(item.sessionId()) && RUN.equals(item.childRunId())).forEach(relay::relay);
            } finally {
                relay.stopRenewals();
            }
        }
        var receipt = current(trees, parent, workspace, target);
        assertThat(receipt).isNotNull();
        assertThat(receipt.head()).isEqualTo(delivered);
        assertThat(receipt.childRunId()).isEqualTo(RUN);
        assertThat(receipt.targetTurnId()).isEqualTo(turn);
        consumeDelivery(parent, RUN);
        assertThat(current(trees, parent, workspace, target)).isEqualTo(receipt);
        assertThat(current(trees, parent, "ws-b", target)).isNull();
        tx.executeWithoutResult(status -> {
            jdbc.update("UPDATE ma_session_worktree SET revision = revision + 1 WHERE tenant_id = ? AND session_id = ?",
                    tenant, target);
            assertThat(current(trees, parent, workspace, target)).isNull();
            status.setRollbackOnly();
        });
        grant(workspace, OWNER, "READER");
        assertThat(current(trees, parent, workspace, target)).isNull();
        grant(workspace, OWNER, "OWNER");
        assertThat(current(trees, parent, workspace, target)).isEqualTo(receipt);
        tx.executeWithoutResult(status -> {
            store.insertTurnCommand(tenant, "SUBMIT_TURN", "later", "digest", target,
                    List.of(Map.of("type", "text", "text", "Continue")), "digest", OWNER);
            assertThat(current(trees, parent, workspace, target)).isNull();
            assertThat(org.junit.jupiter.api.Assertions.assertDoesNotThrow(() -> frozen(parent))).isEqualTo(delivered);
            status.setRollbackOnly();
        });
        assertThat(current(trees, parent, workspace, target)).isEqualTo(receipt);
        tx.executeWithoutResult(status -> {
            injectedBy(parent, "editor");
            assertThat(current(trees, parent, workspace, target)).isNull();
            status.setRollbackOnly();
        });
        assertThat(current(trees, parent, workspace, target)).isEqualTo(receipt);
        String storage = jdbc.queryForObject("SELECT workspace_storage_id FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, target);
        for (String sql : List.of(
                "UPDATE ma_storage SET storage_kind = 'EXTERNAL' WHERE tenant_id = ? AND storage_id = ?",
                "UPDATE ma_storage SET fence_operation_id = 'migration' WHERE tenant_id = ? AND storage_id = ?")) {
            tx.executeWithoutResult(status -> {
                jdbc.update(sql, tenant, storage);
                assertThat(current(trees, parent, workspace, target)).isNull();
                status.setRollbackOnly();
            });
        }
        tx.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_storage_owner WHERE physical_id IN"
                    + " (SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)",
                    tenant, storage);
            assertThat(current(trees, parent, workspace, target)).isNull();
            status.setRollbackOnly();
        });
        assertThat(current(trees, parent, workspace, target)).isEqualTo(receipt);
        var row = JdbcSessionWorktreeStore.find(jdbc, tenant, target);
        assertThat(row).isNotNull();
        var files = new LocalWorktreeFiles();
        String head = git(checkout, "rev-parse", "HEAD");
        String blob = git(checkout, "rev-parse", "HEAD:file");
        String branch = git(checkout, "symbolic-ref", "--short", "HEAD");
        assertThat(files.deliveryHead(row.plan(), row.identityJson(), "git", Duration.ofSeconds(5)))
                .isEqualTo(head);
        Path ref = Path.of(row.plan().commonDirectory()).resolve("refs/heads").resolve(branch);
        String originalRef = Files.readString(ref);
        Files.writeString(ref, blob + "\n");
        try {
            assertThat(files.deliveryHead(row.plan(), row.identityJson(), "git", Duration.ofSeconds(5)))
                    .isNull();
        } finally {
            Files.writeString(ref, originalRef);
        }
        assertThat(files.deliveryHead(row.plan(), row.identityJson(), "git", Duration.ofSeconds(5)))
                .isEqualTo(head);
    }

    private String operationResult(String parent, String run) {
        return jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                String.class, tenant, parent, run);
    }

    private JdbcLocalDelivery.Delivery current(JdbcSessionWorktreeStore trees, String parent, String workspace, String target) {
        var reader = new JdbcLocalDelivery(jdbc, trees, new LocalWorktreeFiles(), properties, null);
        return new TransactionTemplate(transactions).execute(status -> reader.current(tenant, parent, workspace, target, records));
    }

    void completeDelivery(String parent, String target, Runnable completion) throws Exception {
        completion.run();
    }

    private String frozen(String parent) throws IOException {
        return json.readTree(jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                String.class, tenant, parent, RUN)).at("/delivery/head").textValue();
    }

    private static String git(Path project, String... args) throws Exception {
        var command = new java.util.ArrayList<>(List.of("git", "-C", project.toString(), "-c", "user.name=Test",
                "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null"));
        command.addAll(List.of(args));
        var process = new ProcessBuilder(command).redirectErrorStream(true).start();
        assertThat(process.waitFor(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
        String output = new String(process.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        assertThat(process.exitValue()).as(output).isZero();
        return output.strip();
    }

    private String importProject(Path temp) throws IOException {
        Path project = Files.createDirectories(temp.resolve("projects/L")).toRealPath();
        Files.createDirectory(project.resolve(".git"));
        var broker = properties.getRuntimeBroker();
        broker.setStateDirectory(Files.createDirectory(temp.resolve("runtime")).toRealPath().toString());
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setLocalDirectoryImportEnabled(true);
        rebuild();
        var guard = new WorkspaceStorageGuard(jdbc, transactions, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), tenant, "1", "2", "birth"));
        var imported = new WorkspaceCreationStore(jdbc, transactions, guard, registry, properties, json, Clock.systemUTC())
                .create(tenant, OWNER, "Imported", "import", null, null, project.toString());
        assertThat(imported.defaultCwdRelative()).isEqualTo("L");
        return imported.workspaceId();
    }

    @ParameterizedTest
    @CsvSource(nullValues = "-", value = {"-", "READER"})
    void refusesAlikeWhateverHidesTheDestination(String role) {
        String session = session("ws-a", "default");
        turnBy(session, ASKER);
        String prompt = promptOf(session);
        injectedBy(session, "author");
        grant("ws-b", "author", "OPERATOR");
        delegate(session, "allowed", "ws-b", "sent", prompt);
        assertThat(dispatches.settle(tenant, session, "allowed").actorId()).isEqualTo(ASKER);
        String created = sessionsOf("ws-b").getFirst();

        for (String person : List.of(OWNER, ASKER, "author")) {
            grant("ws-b", person, role);
            assertUnavailable(session, "without-" + person, "ws-b", prompt);
            grant("ws-b", person, "OPERATOR");
        }
        assertUnavailable(session, "unknown", "ws-unknown", prompt);
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ? AND workspace_id = 'ws-b'",
                tenant);
        assertUnavailable(session, "draining", "ws-b", prompt);
        assertThat(sessionsOf("ws-b")).containsExactly(created);
    }

    @Test
    void refusesWhenNobodyCanBeNamed() {
        String session = session("ws-a", "default");
        delegate(session, RUN, "ws-b", "sent", "monitor:run:notify");
        assertRefused(session, "delegation_actor_unknown");
    }

    @Test
    void aTurnWokenByADelegationActsForThePersonWhoAskedForIt() {
        String session = session("ws-a", "default");
        turnBy(session, ASKER);
        delegate(session, "first", "ws-b", "sent", promptOf(session));
        dispatches.settle(tenant, session, "first");

        delegate(session, "second", "ws-b", "sent", "first:accept:notify");
        assertThat(dispatches.settle(tenant, session, "second").actorId()).isEqualTo(ASKER);
        delegate(session, "blocked", "ws-b", "sent", "first:blocked:notify");
        Row blocked = dispatches.settle(tenant, session, "blocked");
        assertThat(blocked.hasTarget()).isTrue();
        assertThat(blocked.actorId()).isEqualTo(ASKER);
        delegate(session, "third", "ws-b", "sent", "none:accept:notify");
        assertThat(dispatches.settle(tenant, session, "third").failureCode()).isEqualTo("delegation_actor_unknown");
    }

    @Test
    void refusesASourceThatMayNotDelegate() {
        String same = session("ws-a", "default");
        delegate(same, RUN, "ws-a", "sent", promptOf(same));
        assertRefused(same, "delegation_same_workspace");
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, defaultOrigin(same, "ws-a"),
                new WorkspaceSelection("ws-a", "."), "Title", "Prompt", "default"),
                409, "delegation_same_workspace");
        assertThat(sessionsOf("ws-a")).containsExactly(same);

        String ownerOnly = delegating();
        jdbc.update("UPDATE ma_session SET owner_only = 1 WHERE tenant_id = ? AND session_id = ?", tenant, ownerOnly);
        assertRefused(ownerOnly, "delegation_unavailable");

        String child = delegating();
        jdbc.update("UPDATE ma_session SET parent_session_id = ? WHERE tenant_id = ? AND session_id = ?", same,
                tenant, child);
        assertRefused(child, "delegation_unavailable");

        String delegated = dispatch(delegating()).targetSessionId();
        journals.put(delegated, new ExtensionRecordJournal(writers, tenant, "ws-b", delegated).open());
        delegate(delegated, RUN, "ws-a", "sent", promptOf(delegated));
        assertThat(dispatches.settle(tenant, delegated, RUN).failureCode()).isEqualTo("delegation_unavailable");

        properties.getHarness().setCrossWorkspaceDelegationEnabled(false);
        assertRefused(delegating(), "delegation_unavailable");
    }

    @Test
    void refusesAPlanningSource() {
        String session = delegating();
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?", tenant, session);
        sessions.changeWebShellSessionApproval(tenant, OWNER, session, "plan", "default", 0, true);
        assertRefused(session, "delegation_plan_mode");
    }

    @ParameterizedTest
    @CsvSource(nullValues = "-", value = {
        "default,default,default", "default,auto-edit,default", "default,auto,-", "default,yolo,default",
        "auto-edit,default,default", "auto-edit,auto-edit,auto-edit", "auto-edit,auto,-", "auto-edit,yolo,auto-edit",
        "auto,default,default", "auto,auto-edit,-", "auto,auto,auto", "auto,yolo,auto",
        "yolo,default,default", "yolo,auto-edit,auto-edit", "yolo,auto,auto", "yolo,yolo,yolo",
        "plan,default,-", "default,plan,default", "yolo,plan,-"
    })
    void neverWidensTheApprovalMode(String caller, String target, String expected) {
        assertThat(DelegatedApprovalMode.of(caller, target)).isEqualTo(expected);
    }

    @Test
    void startsTheTargetInTheNarrowerMode() {
        String caller = session("ws-a", "auto-edit");
        properties.getHarness().setApprovalMode("yolo");
        rebuild();
        delegate(caller, RUN, "ws-b", "sent", promptOf(caller));
        assertThat(store.requireSession(tenant, dispatch(caller).targetSessionId()).approvalMode())
                .isEqualTo("auto-edit");

        properties.getHarness().setApprovalMode("auto");
        rebuild();
        String asking = session("ws-a", "default");
        delegate(asking, RUN, "ws-b", "sent", promptOf(asking));
        assertRefused(asking, "delegation_approval_mode");
        // Without access, not even the destination's mode shows.
        grant("ws-b", OWNER, null);
        assertUnavailable(asking, "hidden", "ws-b", promptOf(asking));
    }

    @Test
    void leavesNoAnswerBehindWhenARetryMayStillSucceed() {
        String session = delegating();
        when(harness.supportsCrossWorkspaceDelegation()).thenReturn(false);
        assertCode(() -> dispatch(session), 503, "delegation_harness_unavailable");
        assertThat(delegations.find(tenant, session, RUN)).isNull();

        when(harness.supportsCrossWorkspaceDelegation()).thenReturn(true);
        assertThat(dispatch(session).state()).isEqualTo("dispatched");
    }

    @Test
    void anEarlyStopAndADispatchExcludeEachOther() {
        String stoppedFirst = delegating();
        assertThat(delegations.recordWithoutTarget(tenant, stoppedFirst, RUN, SessionDelegationStore.STOP_REQUESTED,
                null)).isTrue();
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, defaultOrigin(stoppedFirst, "ws-b"),
                new WorkspaceSelection("ws-b", "."), "Title", "Prompt", "default"),
                409, SessionDelegationStore.ALREADY_RECORDED);
        assertThat(sessionsOf("ws-b")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ? AND session_id"
                + " <> ? AND namespace = 'SESSION_CREATE_ACTOR'", Integer.class, tenant, stoppedFirst)).isZero();
        assertThat(dispatch(stoppedFirst).state()).isEqualTo("cancelled");

        String dispatchedFirst = delegating();
        Answer answer = dispatch(dispatchedFirst);
        assertThat(delegations.recordWithoutTarget(tenant, dispatchedFirst, RUN,
                SessionDelegationStore.STOP_REQUESTED, null)).isFalse();
        assertThat(dispatch(dispatchedFirst)).isEqualTo(answer);

        String stopCommitted = delegating();
        apply(stopCommitted, DelegationOperations.of("cancel", RUN));
        assertThat(dispatch(stopCommitted).state()).isEqualTo("cancelled");
        assertThat(sessionsOf("ws-b")).containsExactly(answer.targetSessionId());
    }

    @Test
    void answersOnlyTheWriterOfTheDelegatingSession() {
        String session = delegating();
        assertThatThrownBy(() -> dispatches.dispatch(tenant, session, "another-writer-token-0123456789",
                new Dispatch("ws-a", "writer-extension", 1, RUN))).isInstanceOf(ManagedAgentException.class);
        assertCode(() -> dispatches.dispatch(tenant, session, "extension-writer-token-0123456789",
                new Dispatch("ws-a", "writer-extension", 1, "unknown")), 404, "delegation_not_found");
        assertThat(sessionsOf("ws-b")).isEmpty();
    }

    /** A creation under the delegation's key that recorded no answer does not pass for one. */
    @Test
    void aCreationWithoutALedgerRowIsNoAnswer() {
        String session = delegating();
        String key = ManagedExtensionProjection.recordKey(session, "session_delegation", RUN);
        sessions.createWorkspaceSession(tenant, OWNER, key, "qwen-code", null, "Other", null,
                List.of(new InputBlock("input_text", "Other")), new WorkspaceSelection("ws-b", "."), "default");
        assertCode(() -> dispatch(session), 503, "delegation_unsettled");
    }

    @Test
    void aDelayedDispatchCannotBorrowALaterModeEvenAfterARoundTrip() {
        String session = delegating();
        String prompt = promptOf(session);
        delegate(session, "later", "ws-b", "sent", prompt);
        idle(session);
        properties.getHarness().setApprovalMode("yolo");
        rebuild();
        sessions.changeWebShellSessionApproval(tenant, OWNER, session, "widen", "yolo", 0);
        assertRefused(session, "delegation_approval_mode");
        Answer refusal = dispatch(session);
        sessions.changeWebShellSessionApproval(tenant, OWNER, session, "restore", "default", 1);
        assertThat(dispatches.settle(tenant, session, "later").failureCode()).isEqualTo("delegation_approval_mode");
        turnBy(session, OWNER);
        delegate(session, "fresh", "ws-b", "sent", promptOf(session));
        Row success = dispatches.settle(tenant, session, "fresh");
        assertThat(success.hasTarget()).isTrue();
        assertThat(dispatch(session)).isEqualTo(refusal);
        assertThat(sessionsOf("ws-b")).containsExactly(success.targetSessionId());
    }

    @Test
    void refusesBothChangedRulesAndMatchingRulesThatCreationWouldDrop() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        String session = delegating();
        idle(session);
        sessions.changeWebShellSessionApproval(tenant, OWNER, session, "rules", "default", 0, null,
                Map.of("allow", List.of(), "ask", List.of(), "deny", List.of("Bash")));
        assertRefused(session, "delegation_approval_mode");
        turnBy(session, OWNER);
        delegate(session, "matching", "ws-b", "sent", promptOf(session));
        assertThat(dispatches.settle(tenant, session, "matching").failureCode()).isEqualTo("delegation_approval_mode");
        assertThat(sessionsOf("ws-b")).isEmpty();
    }

    @Test
    void admissionRechecksTheSourceAndActualFirstTurn() {
        String session = delegating();
        var origin = defaultOrigin(session, "ws-b");
        var selection = new WorkspaceSelection("ws-b", ".");
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, origin, selection, "Title", "Prompt", "yolo"),
                409, "delegation_approval_mode");
        idle(session);
        sessions.changeWebShellSessionApproval(tenant, OWNER, session, "widen", "yolo", 0);
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, origin, selection, "Title", "Prompt", "default"),
                409, "delegation_approval_mode");
        assertThat(sessionsOf("ws-b")).isEmpty();
        assertThat(delegations.find(tenant, session, RUN)).isNull();
    }

    @Test
    void admissionRechecksInjectedAuthorsAndTheirGrants() {
        String session = delegating();
        var stale = defaultOrigin(session, "ws-b");
        injectedBy(session, ASKER);
        var selection = new WorkspaceSelection("ws-b", ".");
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, stale, selection, "Title", "Prompt", "default"),
                409, "delegation_actor_unknown");
        var bound = new DelegationOrigin(session, RUN, Set.of(ASKER), stale.binding());
        grant("ws-b", ASKER, "READER");
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, bound, selection, "Title", "Prompt", "default"),
                403, "workspace_forbidden");
        assertThat(sessionsOf("ws-b")).isEmpty();
        assertRefused(session, SessionDelegationService.TARGET_UNAVAILABLE);
        grant("ws-b", ASKER, "OPERATOR");
        assertRefused(session, SessionDelegationService.TARGET_UNAVAILABLE);
        delegate(session, "after-grant", "ws-b", "sent", promptOf(session));
        assertThat(dispatches.settle(tenant, session, "after-grant").hasTarget()).isTrue();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void consumptionBetweenResolutionAndAdmissionRequiresIntactEvidence(boolean corrupt, @TempDir Path temp)
            throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String parent = env.parent();
            String workspace = env.workspace();
            delegate(parent, "a", workspace, "sent", worktreeLaunch(parent, workspace, "A", null, null));
            Row a = dispatches.settle(tenant, parent, "a");
            String child = a.targetSessionId();
            String head = commitAndDeliver(parent, "a", child, a.targetTurnId(), driveWorktree(env, child), "from-a");
            var creating = spy(sessions);
            doAnswer(call -> {
                consumeDelivery(parent, "a");
                assertThat(records.childRunBody(tenant, parent, "a").at("/run/delivery/state").asText())
                        .isEqualTo("consumed");
                if (corrupt) {
                    assertThat(jdbc.update("UPDATE ma_resource SET sha256 = ? WHERE tenant_id = ? AND session_id = ?"
                            + " AND resource_id = (SELECT record_resource_id FROM ma_session_record"
                            + " WHERE tenant_id = ? AND session_id = ? AND domain = 'child_run' AND record_id = 'a')",
                            "0".repeat(64), tenant, parent, tenant, parent)).isEqualTo(1);
                }
                return call.callRealMethod();
            }).when(creating).createDelegatedSession(any(), any(), any(), any(), any(), any(), any());
            var racing = new SessionDelegationService(writers, delegations, records, creating, store, registry, harness,
                    properties, json);
            delegate(parent, "b", workspace, "sent", worktreeLaunch(parent, workspace, "B", child, null));
            Row b = racing.settle(tenant, parent, "b");
            assertThat(dispatches.settle(tenant, parent, "b")).isEqualTo(b);
            if (corrupt) {
                assertThat(b.failureCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
                assertThat(b.hasTarget()).isFalse();
            } else {
                assertThat(b.hasTarget()).as("B: %s", b.failureCode()).isTrue();
                assertThat(git(driveWorktree(env, b.targetSessionId()), "rev-parse", "HEAD")).isEqualTo(head);
            }
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeFreezesConfirmedDeliveryAndReplaysWithoutReselecting(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            Path project = env.project();
            String workspace = env.workspace();
            String parent = env.parent();
            String base = env.base();
            // 1. Seed child A from base HEAD, deliver A1 via sent.
            delegate(parent, "run-a1", workspace, "sent", worktreeLaunch(parent, workspace, "Work A1", null, null));
            Row rowA1 = dispatches.settle(tenant, parent, "run-a1");
            assertThat(rowA1.hasTarget()).as("run-a1: %s", rowA1.failureCode()).isTrue();
            String childA = rowA1.targetSessionId();
            Path dirA = driveWorktree(env, childA);
            String commitA1 = commitAndDeliver(parent, "run-a1", childA, rowA1.targetTurnId(), dirA, "from-a1");

            // 2. A first-turn (completion "tool") continuation masks A1 and must NOT qualify as delivered.
            ObjectNode firstTurnFollowUp = json.createObjectNode().put("schemaVersion", 1)
                    .put("sourcePromptId", promptOf(parent)).put("targetWorkspaceId", workspace);
            firstTurnFollowUp.putObject("followUp").put("targetSessionId", childA).put("prompt", "First turn");
            delegate(parent, "run-a-tool", workspace, "tool", firstTurnFollowUp);
            Row rowATool = dispatches.settle(tenant, parent, "run-a-tool");
            assertThat(rowATool.targetSessionId()).isEqualTo(childA);
            commitAndDeliver(parent, "run-a-tool", childA, rowATool.targetTurnId(), dirA, "from-a-tool");
            delegate(parent, "stack-tool-refused", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Should refuse first-turn", childA, null));
            Row refusedTool = dispatches.settle(tenant, parent, "stack-tool-refused");
            assertThat(refusedTool.hasTarget()).isFalse();
            assertThat(refusedTool.failureCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            assertThat(delegations.findLocalStack(tenant, parent, "stack-tool-refused")).isNull();
            assertThat(env.trees().list(tenant, OWNER, workspace)).hasSize(1);

            // 3. A subsequent sent continuation restores a unique confirmed delivery A2.
            followUp(parent, "run-a2", workspace, childA);
            Row rowA2 = dispatches.settle(tenant, parent, "run-a2");
            assertThat(rowA2.targetSessionId()).isEqualTo(childA);
            String commitA2 = commitAndDeliver(parent, "run-a2", childA, rowA2.targetTurnId(), dirA, "from-a2");
            consumeDelivery(parent, "run-a2");
            assertThat(commitA2).isNotEqualTo(commitA1);

            // Advance parent HEAD and leave parent dirty to prove baseSessionId never falls back to live HEAD.
            Files.writeString(project.resolve("file"), "parent-ahead");
            git(project, "add", "file");
            git(project, "commit", "-m", "parent-ahead");
            String parentAhead = git(project, "rev-parse", "HEAD");
            assertThat(parentAhead).isNotEqualTo(base);
            Files.writeString(project.resolve("file"), "dirty-parent");

            // 4. Create stacked child B from A2 with duplicate dependsOnSessionIds.
            delegate(parent, "stack-b", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack on A2", childA, List.of(childA, childA)));
            Row rowB = dispatches.settle(tenant, parent, "stack-b");
            assertThat(rowB.hasTarget()).as("stack-b: %s", rowB.failureCode()).isTrue();
            String childB = rowB.targetSessionId();
            var frozenB = delegations.findLocalStack(tenant, parent, "stack-b");
            assertThat(frozenB).isNotNull();
            assertThat(frozenB.stack().baseSessionId()).isEqualTo(childA);
            assertThat(frozenB.stack().baseCommit()).isEqualTo(commitA2);
            assertThat(frozenB.stack().requestedDependsOn()).containsExactly(childA, childA);
            assertThat(frozenB.stack().dependsOnSessionIds()).containsExactly(childA);
            assertThat(frozenB.stack().receipts()).singleElement().satisfies(receipt -> {
                assertThat(receipt.targetSessionId()).isEqualTo(childA);
                assertThat(receipt.childRunId()).isEqualTo("run-a2");
                assertThat(receipt.targetTurnId()).isEqualTo(rowA2.targetTurnId());
                assertThat(receipt.head()).isEqualTo(commitA2);
            });
            when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(false);
            assertThat(dispatches.settle(tenant, parent, "stack-b")).isEqualTo(rowB);
            properties.getHarness().setSameWorkspaceWorktreeDelegationEnabled(false);
            assertCode(() -> dispatches.settle(tenant, parent, "stack-b"), 409,
                    SessionDelegationService.BASE_UNAVAILABLE);
            properties.getHarness().setSameWorkspaceWorktreeDelegationEnabled(true);
            when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(true);

            // 5. Advance A to A3 and leave A dirty; replay must keep B frozen on A2 without reselecting A3.
            followUp(parent, "run-a3", workspace, childA);
            Row rowA3 = dispatches.settle(tenant, parent, "run-a3");
            String commitA3 = commitAndDeliver(parent, "run-a3", childA, rowA3.targetTurnId(), dirA, "from-a3");
            Files.writeString(dirA.resolve("file"), "dirty-a");
            var tasks = taskService();
            assertThat(taskSha(tasks, parent, "run-a1")).isEqualTo(commitA1);
            assertThat(taskSha(tasks, parent, "run-a-tool")).isNull();
            assertThat(taskSha(tasks, parent, "run-a2")).isEqualTo(commitA2);
            assertThat(taskSha(tasks, parent, "run-a3")).isEqualTo(commitA3);
            assertThat(tasks.queryWebShellTasks(tenant, OWNER, parent, null, 50).data())
                    .isNotEmpty().allMatch(task -> task.deliverySha() == null);
            grant(workspace, "reader", "READER");
            String key = ManagedExtensionProjection.recordKey(parent, "child_run", "run-a2");
            assertThat(tasks.getWebShellTask(tenant, "reader", parent, ManagedExtensionProjection.taskId(key))
                    .deliverySha()).isNull();
            new TransactionTemplate(transactions).executeWithoutResult(status -> {
                jdbc.update("UPDATE ma_turn SET harness_last_event_id = harness_last_event_id + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", tenant, childA, rowA2.targetTurnId());
                assertThat(taskSha(tasks, parent, "run-a2")).isNull();
                assertThat(taskSha(tasks, parent, "run-a1")).isEqualTo(commitA1);
                status.setRollbackOnly();
            });
            assertThat(dispatches.settle(tenant, parent, "stack-b")).isEqualTo(rowB);
            Path dirB = driveWorktree(env, childB);
            assertThat(git(dirB, "rev-parse", "HEAD")).isEqualTo(commitA2);
            assertThat(Files.readString(dirB.resolve("file"))).isEqualTo("from-a2");
            assertThat(Files.readString(project.resolve("file"))).isEqualTo("dirty-parent");
            assertThat(Files.readString(dirA.resolve("file"))).isEqualTo("dirty-a");
            assertThat(env.trees().describe(tenant, childB).baseCommit()).isEqualTo(commitA2);

            // 6. Dependencies without baseSessionId keep parent committed HEAD and record metadata only (no dispatch).
            int turnsOfABefore = turnsOf(childA).size();
            delegate(parent, "deps-only", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Deps only", null, List.of(childA, childA)));
            Row rowDeps = dispatches.settle(tenant, parent, "deps-only");
            assertThat(rowDeps.hasTarget()).as("deps-only: %s", rowDeps.failureCode()).isTrue();
            assertThat(turnsOf(childA)).hasSize(turnsOfABefore);
            Path dirDeps = driveWorktree(env, rowDeps.targetSessionId());
            assertThat(git(dirDeps, "rev-parse", "HEAD")).isEqualTo(parentAhead);
            assertThat(Files.readString(dirDeps.resolve("file"))).isEqualTo("parent-ahead");
            var frozenDeps = delegations.findLocalStack(tenant, parent, "deps-only");
            assertThat(frozenDeps.stack().baseSessionId()).isNull();
            assertThat(frozenDeps.stack().baseCommit()).isEqualTo(parentAhead);
            assertThat(frozenDeps.stack().dependsOnSessionIds()).containsExactly(childA);
            assertThat(frozenDeps.stack().receipts().getFirst().head()).isEqualTo(commitA3);
            assertThat(dispatches.settle(tenant, parent, "deps-only")).isEqualTo(rowDeps);
            String depsResult = jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                    + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    String.class, tenant, parent, "deps-only");
            assertThat(depsResult).contains("\"baseCommit\":\"" + parentAhead + "\"");
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    depsResult.replace("\"baseCommit\":\"" + parentAhead + "\"", "\"baseCommit\":null"),
                    tenant, parent, "deps-only");
            assertCode(() -> dispatches.settle(tenant, parent, "deps-only"), 409,
                    SessionDelegationService.BASE_UNAVAILABLE);
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    depsResult, tenant, parent, "deps-only");

            // 7. Chain stacking A -> B -> C preserves Plan.source() and merges baseSessionId into dependsOnSessionIds.
            String commitB1 = commitAndDeliver(parent, "stack-b", childB, rowB.targetTurnId(), dirB, "from-b1");
            delegate(parent, "stack-c", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack on B1", childB, List.of(childA)));
            Row rowC = dispatches.settle(tenant, parent, "stack-c");
            assertThat(rowC.hasTarget()).as("stack-c: %s", rowC.failureCode()).isTrue();
            var frozenC = delegations.findLocalStack(tenant, parent, "stack-c");
            assertThat(frozenC.stack().dependsOnSessionIds()).containsExactly(childA, childB);
            assertThat(frozenC.stack().baseCommit()).isEqualTo(commitB1);
            Path dirC = driveWorktree(env, rowC.targetSessionId());
            assertThat(git(dirC, "rev-parse", "HEAD")).isEqualTo(commitB1);
            assertThat(Files.readString(dirC.resolve("file"))).isEqualTo("from-b1");

            // 8. Replay re-authorizes and refuses revoked grants and missing/non-commit objects without HEAD fallback.
            Row settledB = delegations.find(tenant, parent, "stack-b");
            assertThat(settledB.targetSessionId()).isEqualTo(childB);
            assertThat(settledB.targetTurnId()).isEqualTo(rowB.targetTurnId());
            grant(workspace, OWNER, "READER");
            assertThat(taskSha(tasks, parent, "run-a2")).isNull();
            assertCode(() -> dispatches.settle(tenant, parent, "stack-b"), 409,
                    SessionDelegationService.BASE_UNAVAILABLE);
            grant(workspace, OWNER, "OWNER");
            assertThat(dispatches.settle(tenant, parent, "stack-b")).isEqualTo(settledB);

            String missingOid = "0".repeat(40);
            String originalResult = jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                    + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    String.class, tenant, parent, "stack-b");
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    originalResult.replace(commitA2, missingOid), tenant, parent, "stack-b");
            assertCode(() -> dispatches.settle(tenant, parent, "stack-b"), 409,
                    SessionDelegationService.BASE_UNAVAILABLE);
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    originalResult.replace("\"baseSessionId\":\"" + childA + "\"",
                            "\"baseSessionId\":\"other-session\""),
                    tenant, parent, "stack-b");
            assertCode(() -> dispatches.settle(tenant, parent, "stack-b"), 409,
                    SessionDelegationService.BASE_UNAVAILABLE);
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    originalResult, tenant, parent, "stack-b");
            assertThat(dispatches.settle(tenant, parent, "stack-b")).isEqualTo(settledB);
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeRefusesSelfCrossRepoMissingObjectAndRevokedGrants(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, true);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            // Seed child A in project and child B in a separate Git repo project-b within the same Workspace.
            delegate(parent, "run-a", workspace, "sent", worktreeLaunch(parent, workspace, "Work A", null, null));
            Row rowA = dispatches.settle(tenant, parent, "run-a");
            String childA = rowA.targetSessionId();
            Path dirA = driveWorktree(env, childA);
            String commitA = commitAndDeliver(parent, "run-a", childA, rowA.targetTurnId(), dirA, "a");

            Path repoB = Files.createDirectory(env.root().resolve("project-b"));
            git(repoB, "init", "-b", "main");
            Files.writeString(repoB.resolve("file"), "repo-b");
            git(repoB, "add", "file");
            git(repoB, "commit", "-m", "init-b");
            String parentB = sessions.createWorkspaceSession(tenant, OWNER, "parent-b", "qwen-code", null, null, null,
                    List.of(new InputBlock("input_text", "Start B")), new WorkspaceSelection(workspace, "project-b"),
                    "default").sessionId();
            journals.put(parentB, new ExtensionRecordJournal(writers, tenant, workspace, parentB).open());
            delegate(parentB, "run-b", workspace, "sent", worktreeLaunch(parentB, workspace, "Work B", null, null));
            Row rowB = dispatches.settle(tenant, parentB, "run-b");
            String childB = rowB.targetSessionId();
            Path dirB = driveWorktree(env, childB);
            String commitB = commitAndDeliver(parentB, "run-b", childB, rowB.targetTurnId(), dirB, "b");

            // Refuse self, cross-parent, unknown session, invalid IDs, >16 limit, and extra fields.
            List<String> sixteen = java.util.stream.IntStream.range(0, 16).mapToObj(i -> "dep-" + i).toList();
            ObjectNode extraField = worktreeLaunch(parent, workspace, "x", childA, null);
            extraField.withObject("/worktree").put("baseRef", "HEAD");
            Map<String, String> messages = Map.ofEntries(
                    Map.entry("self-base", "Invalid local stacked session reference."),
                    Map.entry("self-dep", "Invalid local stacked session reference."),
                    Map.entry("cross-parent-session", "The referenced local delivery is unavailable."),
                    Map.entry("unknown-id", "The referenced local delivery is unavailable."),
                    Map.entry("blank-id", "Invalid local stacked session reference."),
                    Map.entry("padded-id", "Invalid local stacked session reference."),
                    Map.entry("ctrl-id", "Invalid local stacked session reference."),
                    Map.entry("long-id", "Invalid local stacked session reference."),
                    Map.entry("empty-deps", "Invalid dependsOnSessionIds."),
                    Map.entry("over-16", "Too many stacked dependencies."),
                    Map.entry("extra-field", "Unsupported worktree delegation field."));
            for (var bad : List.of(
                    Map.entry("self-base", worktreeLaunch(parent, workspace, "x", parent, null)),
                    Map.entry("self-dep", worktreeLaunch(parent, workspace, "x", null, List.of(parent))),
                    Map.entry("cross-parent-session", worktreeLaunch(parent, workspace, "x", childB, null)),
                    Map.entry("unknown-id", worktreeLaunch(parent, workspace, "x", "missing-session", null)),
                    Map.entry("blank-id", worktreeLaunch(parent, workspace, "x", " ", null)),
                    Map.entry("padded-id", worktreeLaunch(parent, workspace, "x", " " + childA, null)),
                    Map.entry("ctrl-id", worktreeLaunch(parent, workspace, "x", "bad\nid", null)),
                    Map.entry("long-id", worktreeLaunch(parent, workspace, "x", "a".repeat(257), null)),
                    Map.entry("empty-deps", worktreeLaunch(parent, workspace, "x", null, List.of())),
                    Map.entry("over-16", worktreeLaunch(parent, workspace, "x", childA, sixteen)),
                    Map.entry("extra-field", extraField))) {
                delegate(parent, bad.getKey(), workspace, "sent", bad.getValue());
                Row refused = dispatches.settle(tenant, parent, bad.getKey());
                assertThat(refused.hasTarget()).as(bad.getKey()).isFalse();
                assertThat(refused.failureCode()).as(bad.getKey())
                        .isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
                assertThat(refused.message()).as(bad.getKey()).isEqualTo(messages.get(bad.getKey()));
                assertThat(delegations.findLocalStack(tenant, parent, bad.getKey())).isNull();
            }

            // Refuse missing commit object, non-commit tree OID, and cross-repo commit OID without HEAD fallback.
            String opResultA = jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                    + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    String.class, tenant, parent, "run-a");
            String treeOid = git(dirA, "rev-parse", commitA + "^{tree}");
            for (var oidCase : List.of(Map.entry("missing-obj", "0".repeat(40)),
                    Map.entry("tree-oid", treeOid), Map.entry("foreign-commit", commitB))) {
                jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                        opResultA.replace(commitA, oidCase.getValue()), tenant, parent, "run-a");
                delegate(parent, oidCase.getKey(), workspace, "sent",
                        worktreeLaunch(parent, workspace, "Should refuse " + oidCase.getKey(), childA, null));
                Row refused = dispatches.settle(tenant, parent, oidCase.getKey());
                assertThat(refused.hasTarget()).as(oidCase.getKey()).isFalse();
                assertThat(refused.failureCode()).as(oidCase.getKey())
                        .isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            }
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                    opResultA, tenant, parent, "run-a");

            // A newer unconfirmed turn on A masks A's historical delivery (lost proof).
            followUp(parent, "run-a-pending", workspace, childA);
            assertThat(dispatches.settle(tenant, parent, "run-a-pending").targetSessionId()).isEqualTo(childA);
            delegate(parent, "masked-by-pending", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Masked", childA, null));
            Row masked = dispatches.settle(tenant, parent, "masked-by-pending");
            assertThat(masked.hasTarget()).isFalse();
            assertThat(masked.failureCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);

            // Refuse revoked participant grant before intake and leave no target or frozen record.
            injectedBy(parent, ASKER);
            grant(workspace, ASKER, "READER");
            delegate(parent, "revoked-intake", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Revoked", childA, null));
            Row revoked = dispatches.settle(tenant, parent, "revoked-intake");
            assertThat(revoked.hasTarget()).isFalse();
            assertThat(revoked.failureCode()).isEqualTo(SessionDelegationService.TARGET_UNAVAILABLE);
            assertThat(delegations.findLocalStack(tenant, parent, "revoked-intake")).isNull();

            // Cross-workspace creation stays preserved and rejects stacked fields.
            grant(workspace, ASKER, "OPERATOR");
            String otherWorkspace = env.creator().create(tenant, OWNER, "Other", "create-other").workspaceId();
            grant(otherWorkspace, ASKER, "OPERATOR");
            ObjectNode crossBad = json.createObjectNode().put("schemaVersion", 1)
                    .put("sourcePromptId", promptOf(parent)).put("targetWorkspaceId", otherWorkspace)
                    .put("name", "Bad").put("prompt", "Cross").put("baseSessionId", childA);
            delegate(parent, "cross-bad", otherWorkspace, "sent", crossBad);
            assertThat(dispatches.settle(tenant, parent, "cross-bad").hasTarget()).isFalse();
            ObjectNode crossUnknown = json.createObjectNode().put("schemaVersion", 1)
                    .put("sourcePromptId", promptOf(parent)).put("targetWorkspaceId", otherWorkspace)
                    .put("name", "Bad").put("prompt", "Cross").put("extra", 1);
            delegate(parent, "cross-unknown", otherWorkspace, "sent", crossUnknown);
            Row unknown = dispatches.settle(tenant, parent, "cross-unknown");
            assertThat(unknown.hasTarget()).isFalse();
            assertThat(unknown.failureCode()).isEqualTo("delegation_unavailable");
            assertThat(sessionsOf(otherWorkspace)).isEmpty();
            delegate(parent, "cross-ok", otherWorkspace, "sent", promptOf(parent));
            assertThat(dispatches.settle(tenant, parent, "cross-ok").hasTarget()).isTrue();
            assertThat(sessionsOf(otherWorkspace)).hasSize(1);
            assertThat(env.trees().list(tenant, OWNER, workspace)).hasSize(2);
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeReplayRefusesReceiptFromAnotherGeneration(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            String childA = deliverWorktree(env, parent, "run-a", "Work A");
            String childB = deliverWorktree(env, parent, "run-b", "Work B");
            delegate(parent, "stack-c", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack C", childA, List.of(childB)));
            Row rowC = dispatches.settle(tenant, parent, "stack-c");
            assertThat(rowC.hasTarget()).as("stack-c: %s %s", rowC.failureCode(), rowC.message()).isTrue();
            assertThat(dispatches.settle(tenant, parent, "stack-c")).isEqualTo(rowC);
            var frozen = delegations.findLocalStack(tenant, parent, "stack-c").stack();
            assertThat(frozen.receipts()).hasSize(2);
            String original = stackResult(parent, "stack-c");

            long generation = jdbc.queryForObject("SELECT workspace_generation FROM ma_workspace"
                    + " WHERE tenant_id = ? AND workspace_id = ?", Long.class, tenant, workspace);
            try {
                jdbc.update("UPDATE ma_workspace SET workspace_generation = ?"
                        + " WHERE tenant_id = ? AND workspace_id = ?", generation + 1, tenant, workspace);
                jdbc.update("UPDATE ma_session SET workspace_generation = ?"
                        + " WHERE tenant_id = ? AND session_id = ?", generation + 1, tenant, parent);
                assertBaseUnavailable(() -> dispatches.settle(tenant, parent, "stack-c"),
                        "The referenced local delivery belongs to another repository.");
            } finally {
                jdbc.update("UPDATE ma_workspace SET workspace_generation = ?"
                        + " WHERE tenant_id = ? AND workspace_id = ?", generation, tenant, workspace);
                jdbc.update("UPDATE ma_session SET workspace_generation = ?"
                        + " WHERE tenant_id = ? AND session_id = ?", generation, tenant, parent);
            }
            ObjectNode result = (ObjectNode) json.readTree(original);
            ((ObjectNode) result.at("/local/stack/receipts/0"))
                    .put("workspaceGeneration", generation + 1);
            updateStackResult(parent, "stack-c", json.writeValueAsString(result));
            assertBaseUnavailable(() -> dispatches.settle(tenant, parent, "stack-c"),
                    "The referenced local delivery belongs to another repository.");
            updateStackResult(parent, "stack-c", original);
            assertThat(dispatches.settle(tenant, parent, "stack-c")).isEqualTo(rowC);
            assertThat(childA).isNotEqualTo(childB);
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeReplayRefusesFrozenReceiptFromSecondRepository(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            String childA = deliverWorktree(env, parent, "run-a", "Work A");
            String childB = deliverWorktree(env, parent, "run-b", "Work B");
            delegate(parent, "stack-c", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack C", childA, List.of(childB)));
            Row rowC = dispatches.settle(tenant, parent, "stack-c");
            assertThat(rowC.hasTarget()).as("stack-c: %s %s", rowC.failureCode(), rowC.message()).isTrue();
            String original = stackResult(parent, "stack-c");
            Path repoB = Files.createDirectory(env.root().resolve("project-b"));
            git(repoB, "init", "-b", "main");
            Files.writeString(repoB.resolve("file"), "repo-b");
            git(repoB, "add", "file");
            git(repoB, "commit", "-m", "init-b");
            String otherDirectory = repoB.resolve(".git").toString();
            String otherIdentity = SessionWorktreeGit.identity(repoB.resolve(".git"));

            for (var mutation : List.<String[]>of(
                    new String[]{otherDirectory, null, "commonDirectory"},
                    new String[]{null, otherIdentity, "commonIdentity"},
                    new String[]{otherDirectory, otherIdentity, "both"})) {
                ObjectNode result = (ObjectNode) json.readTree(original);
                ObjectNode receipt = (ObjectNode) result.at("/local/stack/receipts/0");
                assertThat(receipt.isObject()).as(mutation[2]).isTrue();
                if (mutation[0] != null) {
                    receipt.put("commonDirectory", mutation[0]);
                }
                if (mutation[1] != null) {
                    receipt.put("commonIdentity", mutation[1]);
                }
                updateStackResult(parent, "stack-c", json.writeValueAsString(result));
                assertBaseUnavailable(() -> dispatches.settle(tenant, parent, "stack-c"),
                        "The referenced local delivery belongs to another repository.");
            }
            updateStackResult(parent, "stack-c", original);
            assertThat(dispatches.settle(tenant, parent, "stack-c")).isEqualTo(rowC);
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void localDeliveryVerifyFrozenChecksReceiptRepositoryAndGeneration(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            String childA = deliverWorktree(env, parent, "run-a", "Work A");
            delegate(parent, "stack-b", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack B", childA, null));
            Row rowB = dispatches.settle(tenant, parent, "stack-b");
            assertThat(rowB.hasTarget()).as("stack-b: %s %s", rowB.failureCode(), rowB.message()).isTrue();
            var stack = delegations.findLocalStack(tenant, parent, "stack-b").stack();
            Plan plan = JdbcSessionWorktreeStore.find(jdbc, tenant, rowB.targetSessionId()).plan();
            var delivery = new JdbcLocalDelivery(jdbc, env.trees(), new LocalWorktreeFiles(), properties, null);
            var original = stack.receipts().getFirst();
            for (var mutation : List.of(
                    Map.entry("workspaceGeneration", receiptWith(original, original.workspaceGeneration() + 1,
                            original.commonDirectory(), original.commonIdentity())),
                    Map.entry("commonDirectory", receiptWith(original, original.workspaceGeneration(),
                            original.commonDirectory() + "-other", original.commonIdentity())),
                    Map.entry("commonIdentity", receiptWith(original, original.workspaceGeneration(),
                            original.commonDirectory(), original.commonIdentity() + "-other")))) {
                var mutated = new DelegationOrigin.LocalStack(stack.baseSessionId(), stack.requestedDependsOn(),
                        stack.dependsOnSessionIds(), List.of(mutation.getValue()), stack.baseCommit());
                assertVerifyFrozenRefused(delivery, parent, workspace, mutated, plan);
            }
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeRefusesLiveDeliveryFromSecondRepository(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            String childA = deliverWorktree(env, parent, "run-a", "Work A");
            Path repoB = Files.createDirectory(env.root().resolve("project-b"));
            git(repoB, "init", "-b", "main");
            Files.writeString(repoB.resolve("file"), "repo-b");
            git(repoB, "add", "file");
            git(repoB, "commit", "-m", "init-b");

            var originalService = env.service();
            var redirect = new java.util.concurrent.atomic.AtomicBoolean(false);
            var spyService = spy(originalService);
            doAnswer(invocation -> {
                Object[] arguments = invocation.getArguments();
                if (redirect.get() && arguments[5] == null) {
                    var project = (com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding) arguments[4];
                    var other = originalService.preflight(tenant, OWNER,
                            new WorkspaceSelection(workspace, "project-b"), new SessionWorktreeService.Request(null));
                    return new Plan(project.getTenantId(), project.getWorkspaceId(), project.getWorkspaceGeneration(),
                            project.getStorageId(), project.getCwdRelative(), project.getContextConfigRef(),
                            project.getContextRevision(), other.root(), other.rootIdentity(), other.repositoryRelative(),
                            other.sourceOffset(), other.commonDirectory(), other.commonIdentity(), other.baseRef(),
                            other.baseCommit(), other.worktreeId(), other.worktreeRoot(), other.cwdRelative(),
                            other.branch(), other.storageIdentity());
                }
                return invocation.callRealMethod();
            }).when(spyService).preflight(any(), any(), any(), any(), any(), any());
            sessions.setSessionWorktrees(spyService);
            String childB;
            Row rowB;
            try {
                redirect.set(true);
                delegate(parent, "run-b", workspace, "sent",
                        worktreeLaunch(parent, workspace, "Work B", null, null));
                rowB = dispatches.settle(tenant, parent, "run-b");
                redirect.set(false);
            } finally {
                redirect.set(false);
                sessions.setSessionWorktrees(originalService);
            }
            assertThat(rowB.hasTarget()).as("run-b: %s %s", rowB.failureCode(), rowB.message()).isTrue();
            childB = rowB.targetSessionId();
            commitAndDeliver(parent, "run-b", childB, rowB.targetTurnId(), driveWorktree(env, childB), "b");
            assertThat(JdbcSessionWorktreeStore.find(jdbc, tenant, childB).plan().commonDirectory())
                    .isEqualTo(repoB.resolve(".git").toString());

            delegate(parent, "stack-cross", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack cross", childA, List.of(childB)));
            Row refused = dispatches.settle(tenant, parent, "stack-cross");
            assertThat(refused.hasTarget()).isFalse();
            assertThat(refused.failureCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            assertThat(refused.message())
                    .isEqualTo("The referenced local delivery belongs to another repository.");
            assertThat(delegations.findLocalStack(tenant, parent, "stack-cross")).isNull();
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Test
    void stackedLocalWorktreeRefusesReceiptFromAnotherWorkspaceGeneration(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            String workspace = env.workspace();
            String parent = env.parent();
            String childA = deliverWorktree(env, parent, "run-a", "Work A");
            var policies = mock(AgentStateStore.class, invocation -> {
                if ("resolveLocalDeliveries".equals(invocation.getMethod().getName())) {
                    @SuppressWarnings("unchecked")
                    var receipts = (List<DelegationOrigin.LocalReceipt>) delegateTo(store, invocation);
                    return receipts.stream().map(receipt -> receiptWith(receipt,
                            receipt.workspaceGeneration() + 1, receipt.commonDirectory(),
                            receipt.commonIdentity())).toList();
                }
                return delegateTo(store, invocation);
            });
            var delegated = new SessionDelegationService(writers, delegations, records, sessions, policies, registry,
                    harness, properties, json);
            delegate(parent, "stack-gen", workspace, "sent",
                    worktreeLaunch(parent, workspace, "Stack gen", childA, null));
            Row refused = delegated.settle(tenant, parent, "stack-gen");
            assertThat(refused.hasTarget()).isFalse();
            assertThat(refused.failureCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            assertThat(refused.message())
                    .isEqualTo("The referenced local delivery belongs to another Workspace generation.");
            assertThat(delegations.findLocalStack(tenant, parent, "stack-gen")).isNull();
        } finally {
            org.springframework.test.util.ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    String deliverWorktree(LocalWorktreeEnv env, String parent, String run, String prompt) throws Exception {
        delegate(parent, run, env.workspace(), "sent", worktreeLaunch(parent, env.workspace(), prompt, null, null));
        Row row = dispatches.settle(tenant, parent, run);
        assertThat(row.hasTarget()).as("%s: %s %s", run, row.failureCode(), row.message()).isTrue();
        Path dir = driveWorktree(env, row.targetSessionId());
        commitAndDeliver(parent, run, row.targetSessionId(), row.targetTurnId(), dir, run);
        return row.targetSessionId();
    }

    private String stackResult(String parent, String run) {
        return jdbc.queryForObject("SELECT result_json FROM ma_operation WHERE tenant_id = ?"
                + " AND session_id = ? AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                String.class, tenant, parent, run);
    }

    private void updateStackResult(String parent, String run, String result) {
        jdbc.update("UPDATE ma_operation SET result_json = ? WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind = 'CHILD_SESSION_START' AND operation_id = ?",
                result, tenant, parent, run);
    }

    private static Object delegateTo(Object target, org.mockito.invocation.InvocationOnMock invocation)
            throws Throwable {
        try {
            return invocation.getMethod().invoke(target, invocation.getArguments());
        } catch (java.lang.reflect.InvocationTargetException error) {
            throw error.getCause();
        }
    }

    private static DelegationOrigin.LocalReceipt receiptWith(DelegationOrigin.LocalReceipt receipt,
            long generation, String commonDirectory, String commonIdentity) {
        return new DelegationOrigin.LocalReceipt(receipt.targetSessionId(), receipt.childRunId(),
                receipt.targetTurnId(), receipt.head(), receipt.worktreeId(), generation, commonDirectory,
                commonIdentity, receipt.recordResourceId());
    }

    private static void assertBaseUnavailable(Runnable action, String message) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            assertThat(error.getMessage()).isEqualTo(message);
        });
    }

    private void assertVerifyFrozenRefused(JdbcLocalDelivery delivery, String parent, String workspace,
            DelegationOrigin.LocalStack stack, Plan plan) throws Exception {
        var method = JdbcLocalDelivery.class.getDeclaredMethod("verifyFrozen", String.class, String.class,
                String.class, DelegationOrigin.LocalStack.class, Plan.class);
        method.setAccessible(true);
        new TransactionTemplate(transactions).executeWithoutResult(status -> assertThatThrownBy(() -> {
            try {
                method.invoke(delivery, tenant, parent, workspace, stack, plan);
            } catch (java.lang.reflect.InvocationTargetException error) {
                throw (RuntimeException) error.getCause();
            }
        }).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo(SessionDelegationService.BASE_UNAVAILABLE);
            assertThat(error.getMessage()).isEqualTo("The referenced local delivery belongs to another repository.");
        }));
    }

    record LocalWorktreeEnv(String workspace, Path root, Path project, String base, String parent,
            WorkspaceCreationStore creator, JdbcSessionWorktreeStore trees, SessionWorktreeService service) { }

    LocalWorktreeEnv localWorktreeEnv(Path temp, boolean crossEnabled) throws Exception {
        var broker = properties.getRuntimeBroker();
        broker.setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setEnabled(true);
        broker.setSessionWorktreesEnabled(true);
        broker.setDurableLocalProcess(true);
        broker.setProvisioner("local-process");
        broker.setBoundSessionIsolationClass("session");
        properties.getHarness().setCrossWorkspaceDelegationEnabled(crossEnabled);
        properties.getHarness().setSameWorkspaceWorktreeDelegationEnabled(true);
        broker.setWorkspaceMounts(List.of());
        when(harness.supportsSameWorkspaceWorktreeDelegation()).thenReturn(true);
        var guard = new WorkspaceStorageGuard(jdbc, transactions, properties,
                path -> {
                    var attributes = Files.readAttributes(path, "unix:dev,ino");
                    return new StorageIdentityReader.Identity(path.toString(), tenant,
                            attributes.get("dev").toString(), attributes.get("ino").toString(), "birth");
                });
        var creator = new WorkspaceCreationStore(jdbc, transactions, guard, registry, properties, json,
                Clock.systemUTC());
        String workspace = creator.create(tenant, OWNER, "Local", "create").workspaceId();
        var trees = VerificationFixtures.configure(new JdbcSessionWorktreeStore(jdbc, transactions, registry, guard));
        var digests = new RequestDigests();
        store = transactional(new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                new SdkHarnessRules(), new LocalWorktreeFiles(), new JdbcManagedSessionSkills(jdbc, json, digests, null),
                null, null, definitions, trees, null));
        sessions = new ManagedAgentService(store, digests, org.mockito.Mockito.mock(HarnessCoordinator.class), harness,
                registry, new SdkHarnessRules());
        dispatches = new SessionDelegationService(writers, delegations, records, sessions, store, registry, harness,
                properties, json);
        var execution = VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, transactions));
        var service = VerificationFixtures.configure(new SessionWorktreeService(trees, execution, properties, store));
        sessions.setSessionWorktrees(service);
        Path root = trees.source(tenant, OWNER, new WorkspaceSelection(workspace, ".")).root();
        Path project = Files.createDirectory(root.resolve("project"));
        git(project, "init", "-b", "main");
        Files.writeString(project.resolve("file"), "committed");
        git(project, "add", "file");
        git(project, "commit", "-m", "base");
        String base = git(project, "rev-parse", "HEAD");
        String parent = sessions.createWorkspaceSession(tenant, OWNER, "parent", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "Start")), new WorkspaceSelection(workspace, "project"), "default")
                .sessionId();
        journals.put(parent, new ExtensionRecordJournal(writers, tenant, workspace, parent).open());
        return new LocalWorktreeEnv(workspace, root, project, base, parent, creator, trees, service);
    }

    private ObjectNode worktreeLaunch(String parent, String workspace, String prompt, String baseSessionId,
            List<String> dependsOn) {
        ObjectNode launch = json.createObjectNode().put("schemaVersion", 1)
                .put("sourcePromptId", promptOf(parent)).put("targetWorkspaceId", workspace);
        ObjectNode tree = launch.putObject("worktree").put("isolation", "worktree").put("prompt", prompt);
        if (baseSessionId != null) {
            tree.put("baseSessionId", baseSessionId);
        }
        if (dependsOn != null) {
            var deps = tree.putArray("dependsOnSessionIds");
            dependsOn.forEach(deps::add);
        }
        return launch;
    }

    private Path driveWorktree(LocalWorktreeEnv env, String sessionId) {
        var pending = JdbcSessionWorktreeStore.find(jdbc, tenant, sessionId);
        assertThat(pending).isNotNull();
        env.service().drive(pending);
        var ready = env.trees().describe(tenant, sessionId);
        assertThat(ready.state()).isEqualTo("ready");
        return env.root().resolve(ready.cwdRelative());
    }

    private String commitAndDeliver(String parent, String run, String target, String turn, Path checkout,
            String content) throws Exception {
        String epoch = "epoch-" + turn;
        assertThat(store.claimTurn(tenant, target, turn, "writer", Duration.ofMinutes(1))).isPresent();
        store.markSubmissionAttempted(tenant, target, turn, "writer");
        store.recordAdmission(tenant, target, turn, "writer", epoch, 0);
        Files.writeString(checkout.resolve("file"), content);
        git(checkout, "add", "file");
        git(checkout, "commit", "-m", content);
        String head = git(checkout, "rev-parse", "HEAD");
        var events = List.of(new HarnessEvent(1, epoch + ":1", new ProjectedEvent("turn.completed",
                Map.of(), true, "COMPLETED", null, null)));
        new TransactionTemplate(transactions)
                .executeWithoutResult(status -> store.recordHarnessEvents(tenant, target, turn, "writer", epoch, events));
        elapse(600_000);
        try (var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(1)) {
            var relay = new SessionDelegationRelay(delegations, dispatches, records, sessions, registry, harness,
                    properties, json, pool);
            try {
                delegations.findRunning("reader", 1000).stream().filter(item -> tenant.equals(item.tenantId())
                        && parent.equals(item.sessionId()) && run.equals(item.childRunId())).forEach(relay::relay);
            } finally {
                relay.stopRenewals();
            }
        }
        assertThat(records.childRunBody(tenant, parent, run).at("/run/delivery/state").asText()).isEqualTo("accepted");
        return head;
    }

    DelegationOrigin defaultOrigin(String session, String workspace) {
        return new DelegationOrigin(session, RUN, Set.of(), new DelegationOrigin.Binding(
                promptOf(session), "default", 0, workspace, null, "default", 0, false));
    }

    private Answer dispatch(String session) {
        return dispatches.dispatch(tenant, session, "extension-writer-token-0123456789",
                new Dispatch("ws-a", "writer-extension", 1, RUN));
    }

    private void assertUnavailable(String session, String run, String target, String prompt) {
        delegate(session, run, target, "sent", prompt);
        Row row = dispatches.settle(tenant, session, run);
        assertThat(row.hasTarget()).as(run).isFalse();
        assertThat(row.failureCode()).as(run).isEqualTo(SessionDelegationService.TARGET_UNAVAILABLE);
        assertThat(row.message()).as(run)
                .isEqualTo("The destination Workspace is not available for this delegation.");
    }

    private void assertRefused(String session, String code) {
        Answer answer = dispatch(session);
        assertThat(answer.state()).isEqualTo("refused");
        assertThat(answer.code()).isEqualTo(code);
        assertThat(answer.message()).isNotBlank();
        assertThat(answer.targetSessionId()).isNull();
    }

    private void injectedBy(String session, String person) {
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state, turn_id) SELECT tenant_id, session_id, ?, 1, 1, ?, '[]', 'consumed',"
                + " turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY id DESC LIMIT 1",
                UUID.randomUUID().toString(), person, tenant, session);
    }

    private static void assertCode(Runnable action, int status, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getCode()).isEqualTo(code);
            assertThat(error.getStatus()).isEqualTo(status);
        });
    }
}
