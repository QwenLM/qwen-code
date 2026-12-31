package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Answer;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Dispatch;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.test.context.SpringBootTest;

import java.util.List;
import java.util.Set;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.when;

/** What a dispatch answers, whom it checks and what it leaves behind (#22906). */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-delegation;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class SessionDelegationDispatchTest extends SessionDelegationFixture {
    @Test
    void createsAnOrdinaryTargetSessionOnceAndKeepsAnsweringWithIt() {
        String session = delegating();

        Answer answer = dispatch(session);

        assertThat(answer.state()).isEqualTo("dispatched");
        assertThat(sessionsOf("ws-b")).containsExactly(answer.targetSessionId());
        var target = store.requireSession(tenant, answer.targetSessionId());
        assertThat(target.status()).isEqualTo("ACTIVE");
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
        delegate(session, "third", "ws-b", "sent", "none:accept:notify");
        assertThat(dispatches.settle(tenant, session, "third").failureCode()).isEqualTo("delegation_actor_unknown");
    }

    @Test
    void refusesASourceThatMayNotDelegate() {
        String same = session("ws-a", "default");
        delegate(same, RUN, "ws-a", "sent", promptOf(same));
        assertRefused(same, "delegation_same_workspace");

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
        assertCode(() -> sessions.createDelegatedSession(tenant, OWNER, new DelegationOrigin(stoppedFirst, RUN,
                Set.of()), "ws-b", "Title", "Prompt", "default"), 409, SessionDelegationStore.ALREADY_RECORDED);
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
