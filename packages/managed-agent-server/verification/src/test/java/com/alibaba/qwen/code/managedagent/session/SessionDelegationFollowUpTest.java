package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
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
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.spy;

/** Delegations that continue an existing Session of the destination (#22906, design section 4.10). */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-delegation;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class SessionDelegationFollowUpTest extends SessionDelegationFixture {
    @Test
    void continuesASessionThatAPersonCreatedWithoutChangingIt() {
        String target = session("ws-b", "default");
        idle(target);
        String session = session("ws-a", "default");
        turnBy(session, ASKER);
        var before = store.requireSession(tenant, target);
        followUp(session, RUN, "ws-b", target);

        Row row = dispatches.settle(tenant, session, RUN);

        assertThat(row.targetSessionId()).isEqualTo(target);
        assertThat(turnsOf(target)).hasSize(2).last().isEqualTo(row.targetTurnId());
        assertThat(jdbc.queryForObject("SELECT input_json FROM ma_turn WHERE tenant_id = ? AND turn_id = ?",
                String.class, tenant, row.targetTurnId())).contains("And the second route?");
        assertThat(delegations.actors(tenant, target, promptOf(target))).containsExactly(ASKER);
        assertThat(row.actorId()).isEqualTo(ASKER);
        assertThat(row.state()).isEqualTo("watching");
        var after = store.requireSession(tenant, target);
        assertThat(after.title()).isEqualTo(before.title());
        assertThat(after.approvalMode()).isEqualTo(before.approvalMode());
        assertThat(delegations.source(tenant, target).ownerId()).isEqualTo(OWNER);
        assertThat(delegations.source(tenant, target).delegated()).isFalse();
        assertThat(sessionsOf("ws-b")).containsExactly(target);

        assertThat(dispatches.settle(tenant, session, RUN)).isEqualTo(row);
        assertThat(turnsOf(target)).hasSize(2);
    }

    @Test
    void continuesASessionThatADelegationCreated() {
        String session = delegating();
        String target = dispatches.settle(tenant, session, RUN).targetSessionId();
        idle(target);
        followUp(session, "second", "ws-b", target);

        Row row = dispatches.settle(tenant, session, "second");

        assertThat(row.targetSessionId()).isEqualTo(target);
        assertThat(turnsOf(target)).hasSize(2).last().isEqualTo(row.targetTurnId());
        assertThat(sessionsOf("ws-b")).containsExactly(target);
    }

    @Test
    void answersAlikeForEverySessionItMayNotContinue() {
        String session = session("ws-a", "default");
        String elsewhere = session("ws-a", "default");
        String child = existing("parent_session_id = '" + elsewhere + "'");
        String ownerOnly = existing("owner_only = 1");
        String closed = existing("status = 'CLOSED'");
        List<String> targets = List.of(UUID.randomUUID().toString(), "not an ID", elsewhere, child, ownerOnly, closed);
        for (String target : targets) {
            String run = "run-" + targets.indexOf(target);
            followUp(session, run, "ws-b", target);
            Row row = dispatches.settle(tenant, session, run);
            assertThat(row.hasTarget()).as(run).isFalse();
            assertThat(row.failureCode()).as(run).isEqualTo(SessionDelegationService.SESSION_UNAVAILABLE);
            assertThat(row.message()).as(run)
                    .isEqualTo("The Session to continue is not available for this delegation.");
        }
        assertThat(List.of(child, ownerOnly, closed)).allSatisfy(each -> assertThat(turnsOf(each)).hasSize(1));
        assertThat(sessionsOf("ws-b")).containsExactlyInAnyOrder(child, ownerOnly, closed);

        // Without access to the Workspace, nothing shows about its Sessions.
        grant("ws-b", OWNER, "READER");
        followUp(session, "hidden", "ws-b", ownerOnly);
        assertThat(dispatches.settle(tenant, session, "hidden").failureCode())
                .isEqualTo(SessionDelegationService.TARGET_UNAVAILABLE);
    }

    @ParameterizedTest
    @CsvSource({
        "default,default,true", "default,auto-edit,false", "default,auto,false", "default,yolo,false",
        "auto-edit,default,true", "auto-edit,auto-edit,true", "auto-edit,auto,false", "auto-edit,yolo,false",
        "auto,default,true", "auto,auto-edit,false", "auto,auto,true", "auto,yolo,false",
        "yolo,default,true", "yolo,auto-edit,true", "yolo,auto,true", "yolo,yolo,true"
    })
    void continuesOnlyASessionInAModeThatTheCallerAllows(String caller, String mode, boolean allowed) {
        String target = existing("approval_mode = '" + mode + "'");
        String session = session("ws-a", "default");
        jdbc.update("UPDATE ma_session SET approval_mode = ? WHERE tenant_id = ? AND session_id = ?", caller, tenant,
                session);
        jdbc.update("UPDATE ma_turn SET approval_mode = ? WHERE tenant_id = ? AND session_id = ?", caller, tenant,
                session);
        followUp(session, RUN, "ws-b", target);

        Row row = dispatches.settle(tenant, session, RUN);

        assertThat(row.hasTarget()).isEqualTo(allowed);
        assertThat(row.failureCode()).isEqualTo(allowed ? null : "delegation_approval_mode");
        assertThat(turnsOf(target)).hasSize(allowed ? 2 : 1);
        assertThat(store.requireSession(tenant, target).approvalMode()).isEqualTo(mode);
    }

    @Test
    void continuesASessionInPlanMode() {
        String target = session("ws-b", "default");
        idle(target);
        sessions.changeWebShellSessionApproval(tenant, OWNER, target, "plan", "default", 0, true);
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        assertThat(dispatches.settle(tenant, session, RUN).hasTarget()).isTrue();
    }

    @Test
    void admissionRechecksFollowerGrantsInsideTheTransaction() {
        String session = session("ws-a", "default");
        String target = session("ws-b", "default");
        idle(target);
        grant("ws-b", OWNER, "READER");
        var origin = followUpOrigin(session, target);
        assertThatThrownBy(() -> delegations.admitTurn(tenant, origin, OWNER, () -> {
            throw new AssertionError("admission must recheck grants before target work");
        })).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(403);
            assertThat(error.getCode()).isEqualTo("workspace_forbidden");
        });
        assertThat(turnsOf(target)).hasSize(1);
    }

    @Test
    void givesNoAnswerWhileTheSessionIsBusy() {
        String target = session("ws-b", "default");
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        assertUnsettled(dispatches, session);

        // A message that waits for its own Turn goes first.
        idle(target);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES (?, ?, 'waiting', 1, 1, ?, '[]', 'queued')", tenant, target,
                OWNER);
        assertUnsettled(dispatches, session);
        jdbc.update("DELETE FROM ma_user_message WHERE tenant_id = ? AND session_id = ?", tenant, target);

        ManagedAgentService compressing = spy(sessions);
        doThrow(new ManagedAgentException(409, "session_context_busy", "busy")).when(compressing)
                .submitDelegatedTurn(any(), any(), any(), any(), any(), any());
        assertUnsettled(new SessionDelegationService(writers, delegations, records, compressing, store, registry,
                harness, properties, json), session);
        assertThat(turnsOf(target)).hasSize(1);

        assertThat(dispatches.settle(tenant, session, RUN).targetSessionId()).isEqualTo(target);
        assertThat(turnsOf(target)).hasSize(2);
    }

    @Test
    void onlyATurnThatADelegationStartedCannotDelegate() {
        String target = session("ws-b", "default");
        idle(target);
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        assertThat(dispatches.settle(tenant, session, RUN).hasTarget()).isTrue();

        delegate(target, "from-the-follow-up", "ws-a", "sent", promptOf(target));
        assertThat(dispatches.settle(tenant, target, "from-the-follow-up").failureCode())
                .isEqualTo("delegation_unavailable");

        turnBy(target, OWNER);
        delegate(target, "from-a-person", "ws-a", "sent", promptOf(target));
        assertThat(dispatches.settle(tenant, target, "from-a-person").hasTarget()).isTrue();
    }

    @Test
    void aTurnThatComesAfterAStopIsTakenBack() {
        String target = session("ws-b", "default");
        idle(target);
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        assertThat(delegations.recordWithoutTarget(tenant, session, RUN, SessionDelegationStore.STOP_REQUESTED, null))
                .isTrue();

        var origin = followUpOrigin(session, target);
        assertThatThrownBy(() -> sessions.submitDelegatedTurn(tenant, OWNER, origin, target, "Too late",
                admission -> delegations.admitTurn(tenant, origin, OWNER, admission)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                        .isEqualTo(SessionDelegationStore.ALREADY_RECORDED));

        assertThat(turnsOf(target)).hasSize(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ? AND session_id"
                + " = ? AND operation = 'SUBMIT_TURN'", Integer.class, tenant, target)).isZero();
        assertThat(dispatches.settle(tenant, session, RUN).failureCode())
                .isEqualTo(SessionDelegationStore.STOP_REQUESTED);
    }

    @Test
    void rollsBackAFollowUpWhenTheDestinationChangedAfterSelection() {
        String session = session("ws-a", "default");
        String target = session("ws-b", "default");
        idle(target);
        followUp(session, RUN, "ws-b", target);
        var origin = followUpOrigin(session, target);
        sessions.changeWebShellSessionApproval(tenant, OWNER, target, "widen", "yolo", 0);

        assertThatThrownBy(() -> sessions.submitDelegatedTurn(tenant, OWNER, origin, target, "Too late",
                admission -> delegations.admitTurn(tenant, origin, OWNER, admission)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                        .isEqualTo("delegation_approval_mode"));
        assertThat(turnsOf(target)).hasSize(1);
        assertThat(delegations.find(tenant, session, RUN)).isNull();
        assertThat(dispatches.settle(tenant, session, RUN).failureCode()).isEqualTo("delegation_approval_mode");
    }

    private DelegationOrigin followUpOrigin(String session, String target) {
        return new DelegationOrigin(session, RUN, Set.of(), new DelegationOrigin.Binding(
                promptOf(session), "default", 0, "ws-b", target, "default", 0, false));
    }

    private String existing(String assignment) {
        String target = session("ws-b", "default");
        idle(target);
        jdbc.update("UPDATE ma_session SET " + assignment + " WHERE tenant_id = ? AND session_id = ?", tenant, target);
        return target;
    }

    private void assertUnsettled(SessionDelegationService service, String session) {
        assertThatThrownBy(() -> service.settle(tenant, session, RUN)).isInstanceOfSatisfying(
                ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo(SessionDelegationService.UNSETTLED);
                });
        assertThat(delegations.find(tenant, session, RUN)).isNull();
    }
}
