package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Pending;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.AdditionalAnswers.delegatesTo;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.atLeast;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** How a delegation ends, and what it leaves alone in the destination (#22906). */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:session-delegation;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class SessionDelegationRelayTest extends SessionDelegationFixture {
    @Autowired private JdbcManagedExtensionRecordStore extensionRecords;
    @Autowired private JdbcManagedTaskEventStore taskEvents;
    @Autowired private JdbcSessionWorktreeStore worktrees;

    private final ThreadPoolExecutor pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(2);
    private SessionDelegationRelay relay;

    @BeforeEach
    void createRelay() {
        relay = relay();
    }

    @AfterEach
    void stopRelay() {
        relay.stopRenewals();
        pool.shutdownNow();
    }

    private SessionDelegationRelay relay() {
        return new SessionDelegationRelay(delegations, dispatches, records, sessions, registry, harness, properties,
                json, pool);
    }

    @ParameterizedTest
    @ValueSource(strings = {"sent", "tool"})
    void copiesTheResultBackAndLeavesTheTargetOpen(String completion) {
        String session = session("ws-a", "default");
        delegate(session, RUN, "ws-b", completion, promptOf(session));
        Row row = dispatches.settle(tenant, session, RUN);

        step(session);
        assertThat(state(session)).isEqualTo("running");
        assertThat(record(session).path("targetSessionId").textValue()).isEqualTo(row.targetSessionId());
        assertThat(ledger(session).state()).isEqualTo("watching");

        reply(row, "The API has two routes.");
        ends(row, "COMPLETED");
        step(session);

        JsonNode record = record(session);
        assertThat(record.at("/run/delivery/state").textValue()).isEqualTo("accepted");
        assertThat(text(session, record.get("resultRef"))).isEqualTo("The API has two routes.");
        assertThat(text(session, record.get("terminalReceiptRef"))).contains(row.targetSessionId(),
                row.targetTurnId(), "\"targetWorkspaceId\":\"ws-b\"", "\"completedAt\":5");
        assertThat(ledger(session).state()).isEqualTo("done");
        assertThat(records.sessionStatus(tenant, row.targetSessionId())).isEqualTo("ACTIVE");
        assertThat(operation("accept").get("notification")).isEqualTo("sent".equals(completion)
                ? Map.of("description", "Delegated Session " + row.targetSessionId()) : null);
        assertThat(pending(session)).isEmpty();
    }

    @Test
    void finishesADeliveryThatStoppedHalfway() {
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        reply(row, "Done.");
        ends(row, "COMPLETED");
        failOnce("accept");
        step(session);
        assertThat(state(session)).isEqualTo("settled");
        assertThat(ledger(session).state()).isEqualTo("delivering");
        assertThat(ledger(session).attempts()).isEqualTo(1);

        // The result is A's now, so losing access changes nothing any more.
        grant("ws-b", OWNER, null);
        step(session);
        assertThat(record(session).at("/run/delivery/state").textValue()).isEqualTo("accepted");
        assertThat(ledger(session).state()).isEqualTo("done");
    }

    @Test
    void withholdsTheResultFromAnyoneWhoLostAccess() {
        for (String person : List.of(OWNER, ASKER)) {
            String session = session("ws-a", "default");
            turnBy(session, ASKER);
            delegate(session, RUN, "ws-b", "sent", promptOf(session));
            Row row = dispatches.settle(tenant, session, RUN);
            reply(row, "A secret of the destination");
            ends(row, "COMPLETED");
            grant("ws-b", person, null);
            step(session);
            verify(harness, never()).runChildOperation(anyString(), anyString(),
                    argThat(operation -> "commit_result".equals(operation.get("kind"))));
            assertFailed(session, "target_failed", true);
            assertThat(jdbc.queryForList("SELECT resource_id FROM ma_resource WHERE tenant_id = ? AND"
                    + " session_id = ? AND kind = ?", tenant, session,
                    "managed-child-result".getBytes(StandardCharsets.UTF_8))).isEmpty();
            grant("ws-b", person, "OPERATOR");
        }

        // A reader may open the result in the destination, so it may come back.
        String session = session("ws-a", "default");
        delegate(session, RUN, "ws-b", "sent", promptOf(session));
        Row row = dispatches.settle(tenant, session, RUN);
        reply(row, "Shared");
        ends(row, "COMPLETED");
        grant("ws-b", OWNER, "READER");
        step(session);
        assertThat(state(session)).isEqualTo("settled");
    }

    @Test
    void saysSoWhenTheTurnHadNoTextAndRefusesAnOversizedOne() {
        String silent = delegating();
        ends(dispatches.settle(tenant, silent, RUN), "COMPLETED");
        step(silent);
        assertThat(text(silent, record(silent).get("resultRef")))
                .isEqualTo("The delegated Session finished its Turn without a text reply.");

        String largest = delegating();
        Row row = dispatches.settle(tenant, largest, RUN);
        reply(row, "x".repeat(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES));
        ends(row, "COMPLETED");
        step(largest);
        assertThat(state(largest)).isEqualTo("settled");

        String oversized = delegating();
        row = dispatches.settle(tenant, oversized, RUN);
        reply(row, "x".repeat(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES + 1));
        ends(row, "COMPLETED");
        step(oversized);
        assertFailed(oversized, "quota_exceeded", true);
        assertThat(record(oversized).at("/run/reason").textValue()).isEqualTo("byte_limit");
    }

    @Test
    void failsWithTheTargetTurnButWaitsForOneThatMayRecover() {
        String failed = delegating();
        ends(dispatches.settle(tenant, failed, RUN), "FAILED");
        step(failed);
        assertFailed(failed, "target_failed", true);

        String cancelledThere = delegating();
        ends(dispatches.settle(tenant, cancelledThere, RUN), "CANCELLED");
        step(cancelledThere);
        assertFailed(cancelledThere, "target_failed", true);

        String deleted = delegating();
        Row row = dispatches.settle(tenant, deleted, RUN);
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?", tenant,
                row.targetSessionId());
        step(deleted);
        assertFailed(deleted, "target_failed", true);

        String blocked = delegating();
        ends(dispatches.settle(tenant, blocked, RUN), "RECOVERY_BLOCKED");
        step(blocked);
        assertThat(state(blocked)).isEqualTo("running");
        assertThat(ledger(blocked).attempts()).isZero();
        ends(ledger(blocked), "COMPLETED");
        step(blocked);
        assertThat(state(blocked)).isEqualTo("settled");
    }

    @Test
    void stopsOnlyTheTurnItStarted() {
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        jdbc.update("UPDATE ma_turn SET status = 'RUNNING' WHERE tenant_id = ? AND session_id = ?", tenant,
                row.targetSessionId());
        String neighbour = session("ws-b", "default");
        step(session);
        apply(session, DelegationOperations.of("cancel", RUN));

        step(session);
        assertThat(turnStatus(row.targetSessionId())).isEqualTo("CANCELLING");
        assertThat(state(session)).isEqualTo("running");
        step(session);
        assertThat(ledger(session).attempts()).isZero();

        ends(row, "CANCELLED");
        step(session);
        assertThat(state(session)).isEqualTo("cancelled");
        assertThat(record(session).at("/run/execution").textValue()).isEqualTo("settled");
        assertThat(ledger(session).state()).isEqualTo("done");
        assertThat(records.sessionStatus(tenant, row.targetSessionId())).isEqualTo("ACTIVE");
        assertThat(turnStatus(neighbour)).isEqualTo("ACCEPTED");
    }

    @Test
    void keepsTheRealOutcomeOfATurnThatEndedBeforeTheStop() {
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        apply(session, DelegationOperations.of("cancel", RUN));
        reply(row, "Finished anyway.");
        ends(row, "COMPLETED");
        step(session);
        assertThat(state(session)).isEqualTo("settled");

        String failed = delegating();
        row = dispatches.settle(tenant, failed, RUN);
        apply(failed, DelegationOperations.of("cancel", RUN));
        ends(row, "FAILED");
        step(failed);
        assertFailed(failed, "target_failed", true);
    }

    @Test
    void answersADispatchThatWasLost() {
        String session = delegating();
        age(session, SessionDelegationRelay.REDISPATCH_AFTER_MS / 2);
        assertThat(pending(session)).hasSize(1);
        step(session);
        assertThat(delegations.find(tenant, session, RUN)).isNull();

        age(session, SessionDelegationRelay.REDISPATCH_AFTER_MS);
        step(session);
        step(session);
        assertThat(state(session)).isEqualTo("running");
        assertThat(sessionsOf("ws-b")).hasSize(1);

        String late = delegating();
        age(late, SessionDelegationRelay.GIVE_UP_AFTER_MS);
        step(late);
        assertFailed(late, "target_refused", false);
        assertThat(delegations.find(tenant, late, RUN).failureCode()).isEqualTo("delegation_not_dispatched");

        String stopped = delegating();
        apply(stopped, DelegationOperations.of("cancel", RUN));
        step(stopped);
        assertThat(state(stopped)).isEqualTo("cancelled");
        assertThat(record(stopped).at("/run/execution").textValue()).isEqualTo("not_started_proven");
        assertThat(sessionsOf("ws-b")).hasSize(1);
    }

    @Test
    void startsAFollowUpOnceItsSessionIsFreeAndStopsOnlyThatTurn() {
        String target = session("ws-b", "default");
        String first = turnsOf(target).getFirst();
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        age(session, SessionDelegationRelay.REDISPATCH_AFTER_MS);
        step(session);
        assertThat(delegations.find(tenant, session, RUN)).isNull();
        assertThat(state(session)).isEqualTo("admitted");

        idle(target);
        step(session);
        step(session);
        Row row = ledger(session);
        assertThat(state(session)).isEqualTo("running");
        assertThat(record(session).path("targetSessionId").textValue()).isEqualTo(target);
        assertThat(record(session).path("targetTurnId").textValue()).isEqualTo(row.targetTurnId())
                .isNotEqualTo(first);

        apply(session, DelegationOperations.of("cancel", RUN));
        step(session);
        assertThat(turnStatus(target, first)).isEqualTo("COMPLETED");
        assertThat(turnStatus(target, row.targetTurnId())).isIn("CANCELLING", "CANCELLED");
        ends(row, "CANCELLED");
        step(session);
        assertThat(state(session)).isEqualTo("cancelled");
        assertThat(records.sessionStatus(tenant, target)).isEqualTo("ACTIVE");
    }

    @Test
    void deliversTheResultOfAFollowUp() {
        String target = session("ws-b", "default");
        idle(target);
        String session = session("ws-a", "default");
        followUp(session, RUN, "ws-b", target);
        Row row = dispatches.settle(tenant, session, RUN);
        reply(row, "The second route lists users.");
        ends(row, "COMPLETED");
        step(session);
        assertThat(text(session, record(session).get("resultRef"))).isEqualTo("The second route lists users.");
        assertThat(ledger(session).state()).isEqualTo("done");
    }

    @Test
    void aFollowUpThatIsStoppedOrRunsOutOfTimeStartsNothing() {
        String target = session("ws-b", "default");
        String stopped = session("ws-a", "default");
        followUp(stopped, RUN, "ws-b", target);
        apply(stopped, DelegationOperations.of("cancel", RUN));
        step(stopped);
        assertThat(state(stopped)).isEqualTo("cancelled");

        String late = session("ws-a", "default");
        followUp(late, RUN, "ws-b", target);
        age(late, SessionDelegationRelay.GIVE_UP_AFTER_MS);
        step(late);
        assertFailed(late, "target_refused", false);

        idle(target);
        step(stopped);
        step(late);
        assertThat(turnsOf(target)).hasSize(1);
    }

    @Test
    void delegationsThatCannotStartDoNotHideARunningOne() {
        String session = session("ws-a", "default");
        for (int each = 0; each < 3; each++) {
            delegate(session, "waiting-" + each, "ws-b", "sent", promptOf(session));
        }
        delegate(session, RUN, "ws-b", "sent", promptOf(session));
        dispatches.settle(tenant, session, RUN);
        elapse(10_000);
        assertThat(delegations.findRunning("anyone", 2)).extracting(Pending::childRunId).containsExactly(RUN);
        var first = delegations.findUnstarted("anyone", 2, null);
        assertThat(first).extracting(Pending::childRunId).containsExactly("waiting-0", "waiting-1");
        assertThat(delegations.findUnstarted("anyone", 2, first.getLast())).extracting(Pending::childRunId)
                .containsExactly("waiting-2");
    }

    @Test
    void runningDelegationsTakeTurns() {
        String session = session("ws-a", "default");
        for (int each = 0; each < 3; each++) {
            delegate(session, "run-" + each, "ws-b", "sent", promptOf(session));
            dispatches.settle(tenant, session, "run-" + each);
            elapse(1);
        }
        elapse(10_000);
        var first = delegations.findRunning("anyone", 2);
        assertThat(first).extracting(Pending::childRunId).containsExactly("run-0", "run-1");
        relay.relay(first.get(0));
        elapse(1);
        relay.relay(first.get(1));
        elapse(10_000);
        assertThat(delegations.findRunning("anyone", 2)).extracting(Pending::childRunId)
                .containsExactly("run-2", "run-0");
    }

    @Test
    void scansReachAFreeSessionBehindMoreBusyOnesThanAPageHolds() {
        String busy = session("ws-b", "default");
        String free = session("ws-b", "default");
        String waiting = session("ws-a", "default");
        for (int each = 0; each < SessionDelegationRelay.SCAN_LIMIT; each++) {
            followUp(waiting, "waiting-" + each, "ws-b", busy);
        }
        String late = session("ws-a", "default");
        followUp(late, RUN, "ws-b", free);
        jdbc.update("UPDATE ma_session_record SET gmt_create = ? WHERE tenant_id = ? AND domain = 'child_run'",
                databaseNow() - SessionDelegationRelay.REDISPATCH_AFTER_MS, tenant);
        idle(free);
        properties.getHarness().setEnabled(true);
        relay.stopRenewals();
        relay = new SessionDelegationRelay(delegations, dispatches, records, sessions, registry, harness, properties,
                json, new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, new LinkedBlockingQueue<>()) {
                    @Override
                    public void execute(Runnable work) {
                        work.run();
                    }
                });
        long now = System.nanoTime();
        relay.scan(now);
        assertThat(delegations.find(tenant, late, RUN)).isNull();
        relay.scan(now);
        assertThat(delegations.find(tenant, late, RUN).targetSessionId()).isEqualTo(free);
        assertThat(turnsOf(busy)).hasSize(1);

        idle(busy);
        relay.scan(now);
        assertThat(turnsOf(busy)).hasSize(1);
        relay.scan(now + TimeUnit.SECONDS.toNanos(5));
        assertThat(delegations.find(tenant, waiting, "waiting-0").targetSessionId()).isEqualTo(busy);
        assertThat(turnsOf(busy)).hasSize(2);
    }

    @Test
    void settlesARefusalOnceAndForgetsIt() {
        String session = session("ws-a", "default");
        delegate(session, RUN, "ws-unknown", "sent", promptOf(session));
        dispatches.settle(tenant, session, RUN);
        assertThat(pending(session)).singleElement().satisfies(each -> assertThat(each.recorded()).isTrue());
        failOnce("fail");
        step(session);
        assertThat(state(session)).isEqualTo("admitted");

        step(session);
        assertFailed(session, "target_refused", false);
        assertThat(pending(session)).isEmpty();
    }

    @Test
    void waitsForABusyHarnessAndGivesUpOnAFailingOne() {
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        doThrow(new HarnessHttpFailure("busy", null, 503, "", Map.of("code", "hosted_session_open_busy")))
                .when(harness).runChildOperation(anyString(), anyString(), any());
        step(session);
        assertThat(ledger(session).attempts()).isZero();

        doThrow(new IllegalStateException("down")).when(harness).runChildOperation(anyString(), anyString(), any());
        step(session);
        assertThat(ledger(session).attempts()).isEqualTo(1);
        jdbc.update("UPDATE ma_operation SET attempt_count = 63 WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_id = ?", tenant, session, RUN);
        step(session);
        assertThat(ledger(session).state()).isEqualTo("watching");

        String attached = delegating();
        dispatches.settle(tenant, attached, RUN);
        doAnswer(call -> {
            apply(call.getArgument(1), call.getArgument(2));
            return null;
        }).when(harness).runChildOperation(anyString(), anyString(), any());
        step(attached);
        ends(ledger(attached), "COMPLETED");
        failOn("commit_result");
        jdbc.update("UPDATE ma_operation SET attempt_count = 63 WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_id = ?", tenant, attached, RUN);
        step(attached);
        assertFailed(attached, "target_failed", true);
        assertThat(ledger(attached).state()).isEqualTo("unknown");
    }

    @Test
    void keepsCancellingATargetTurnThatOutlastsItsRetries() {
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        jdbc.update("UPDATE ma_turn SET status = 'RUNNING' WHERE tenant_id = ? AND session_id = ?", tenant,
                row.targetSessionId());
        step(session);
        apply(session, DelegationOperations.of("cancel", RUN));
        ManagedAgentService refusing = spy(sessions);
        doThrow(new IllegalStateException("down")).when(refusing).cancelChildTurn(anyString(), anyString(),
                anyString(), anyString(), anyString());
        relay.stopRenewals();
        relay = new SessionDelegationRelay(delegations, dispatches, records, refusing, registry, harness, properties,
                json, pool);
        jdbc.update("UPDATE ma_operation SET attempt_count = 63 WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_id = ?", tenant, session, RUN);
        step(session);
        assertThat(state(session)).isEqualTo("running");
        assertThat(ledger(session).state()).isEqualTo("watching");

        relay.stopRenewals();
        relay = relay();
        step(session);
        assertThat(turnStatus(row.targetSessionId())).isEqualTo("CANCELLING");
        ends(row, "CANCELLED");
        step(session);
        assertThat(state(session)).isEqualTo("cancelled");
        assertThat(ledger(session).state()).isEqualTo("done");
        assertThat(records.sessionStatus(tenant, row.targetSessionId())).isEqualTo("ACTIVE");
    }

    @Test
    void keepsADelegationWhoseTargetTurnItCannotReadAtTheLastAttempt() {
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        step(session);
        SessionDelegationStore unreadable = mock(SessionDelegationStore.class, delegatesTo(delegations));
        doThrow(new IllegalStateException("down")).when(unreadable).targetTurn(anyString(), anyString(), anyString());
        relay.stopRenewals();
        relay = new SessionDelegationRelay(unreadable, dispatches, records, sessions, registry, harness, properties,
                json, pool);
        jdbc.update("UPDATE ma_operation SET attempt_count = 63 WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_id = ?", tenant, session, RUN);
        step(session);
        assertThat(state(session)).isEqualTo("running");
        assertThat(ledger(session).state()).isEqualTo("watching");
        assertThat(ledger(session).attempts()).isEqualTo(64);
    }

    @Test
    void retriesARecordItCouldNotRead() {
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        step(session);
        ChildResultRelayStore unreadable = mock(ChildResultRelayStore.class, delegatesTo(records));
        doReturn(null).when(unreadable).childRunBody(tenant, session, RUN);
        relay.stopRenewals();
        relay = new SessionDelegationRelay(delegations, dispatches, unreadable, sessions, registry, harness,
                properties, json, pool);
        step(session);
        assertThat(ledger(session).state()).isEqualTo("watching");
        assertThat(ledger(session).attempts()).isEqualTo(1);
    }

    @Test
    void anotherReplicaTakesOverOnlyAnExpiredClaim() {
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        elapse(10_000);
        Row first = delegations.claim(tenant, session, RUN, "one", 30_000);
        assertThat(first).isNotNull();
        assertThat(delegations.findRunning("two", 100)).noneMatch(each -> each.sessionId().equals(session));
        assertThat(delegations.claim(tenant, session, RUN, "two", 30_000)).isNull();
        assertThat(delegations.renew(first, "one", 30_000)).isTrue();

        elapse(30_001);
        Row second = delegations.claim(tenant, session, RUN, "two", 30_000);
        assertThat(second.claimGeneration()).isGreaterThan(first.claimGeneration());
        assertThat(delegations.renew(first, "one", 30_000)).isFalse();
        delegations.finish(first, "one", "done");
        assertThat(ledger(session).state()).isEqualTo("watching");
    }

    @Test
    void aClosingSessionStopsItsDelegationsAndKeepsTheirTargetsOpen() {
        var cascade = new DelegationCloseCascade(delegations, records, sessions);
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        delegate(session, "not-dispatched", "ws-b", "sent", promptOf(session));
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", tenant,
                session);

        assertThatThrownBy(() -> cascade.stop(tenant, session, each -> apply(session, each)))
                .isInstanceOf(IllegalStateException.class).hasMessage("The Session still has open delegations");
        assertThat(records.childRunBody(tenant, session, "not-dispatched").at("/run/execution").textValue())
                .isEqualTo("not_started_proven");
        assertThat(delegations.find(tenant, session, "not-dispatched").hasTarget()).isFalse();
        assertThat(turnStatus(row.targetSessionId())).isIn("CANCELLING", "CANCELLED");
        step(session);
        assertThat(ledger(session).state()).isEqualTo("watching");

        ends(row, "CANCELLED");
        cascade.stop(tenant, session, each -> apply(session, each));
        assertThat(state(session)).isEqualTo("cancelled");
        assertThat(record(session).path("targetSessionId").textValue()).isEqualTo(row.targetSessionId());
        cascade.stop(tenant, session, each -> {
            throw new AssertionError("Nothing is left to stop");
        });
        step(session);
        assertThat(ledger(session).state()).isEqualTo("orphaned");
        assertThat(pending(session)).isEmpty();
        assertThat(records.sessionStatus(tenant, row.targetSessionId())).isEqualTo("ACTIVE");
        assertThat(turnStatus(row.targetSessionId())).isEqualTo("CANCELLED");
    }

    @Test
    void anOpenDelegationKeepsTheWorktreeOfAClosedSession() {
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        step(session);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", tenant, session);
        SessionWorktreeStore.Row worktree = mock(SessionWorktreeStore.Row.class);
        when(worktree.tenantId()).thenReturn(tenant);
        when(worktree.sessionId()).thenReturn(session);
        when(worktree.workspaceId()).thenReturn("ws-a");
        when(worktree.actor()).thenReturn(OWNER);
        assertThat(worktrees.cleanupBlocker(worktree)).isEqualTo("worktree_operations_busy");

        apply(session, DelegationOperations.cancelled(ledger(session)));
        step(session);
        assertThat(worktrees.cleanupBlocker(worktree)).isNull();
        delegations.recordWithoutTarget(tenant, session, "another", SessionDelegationStore.STOP_REQUESTED, null);
        assertThat(worktrees.cleanupBlocker(worktree)).isNull();
    }

    @Test
    void theTaskWaitsWhileTheTargetAsksForAnAnswer() {
        var tasks = new ManagedTaskService(sessions, extensionRecords, taskEvents, delegations);
        String session = delegating();
        Row row = dispatches.settle(tenant, session, RUN);
        step(session);
        assertThat(task(tasks, session).state()).isEqualTo("running");

        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                + " record_kind, state, action_id, action_version, options_json, prompt_id) SELECT tenant_id,"
                + " session_id, 'action', 'action', 1, 1, 'ACTION', 'requested', 'action', 1, '{}', prompt_id"
                + " FROM ma_turn WHERE tenant_id = ? AND session_id = ?", tenant, row.targetSessionId());
        PublicTask waiting = task(tasks, session);
        assertThat(waiting.state()).isEqualTo("waiting");
        assertThat(waiting.actionCapabilities()).containsExactly("cancel");
        assertThat(tasks.queryWebShellTasks(tenant, OWNER, session, null, 10).data().getFirst().state())
                .isEqualTo("waiting");

        jdbc.update("UPDATE ma_session_record SET state = 'resolved' WHERE tenant_id = ? AND session_id = ?"
                + " AND record_kind = 'ACTION'", tenant, row.targetSessionId());
        assertThat(task(tasks, session).state()).isEqualTo("running");

        // A Turn may end with its Action still unanswered.
        jdbc.update("UPDATE ma_session_record SET state = 'requested' WHERE tenant_id = ? AND session_id = ?"
                + " AND record_kind = 'ACTION'", tenant, row.targetSessionId());
        ends(row, "FAILED");
        step(session);
        assertThat(task(tasks, session).state()).isEqualTo("failed");
    }

    @Test
    void theScanWorksOnOpenDelegationsOfEverySession() throws Exception {
        properties.getHarness().setEnabled(true);
        // Turning delegation off does not strand the open ones.
        properties.getHarness().setCrossWorkspaceDelegationEnabled(false);
        String first = opened();
        String second = opened();
        elapse(10_000);

        relay.scan();
        pool.shutdown();
        assertThat(pool.awaitTermination(30, TimeUnit.SECONDS)).isTrue();
        assertThat(state(first)).isEqualTo("running");
        assertThat(state(second)).isEqualTo("running");
    }

    private String opened() {
        properties.getHarness().setCrossWorkspaceDelegationEnabled(true);
        String session = delegating();
        dispatches.settle(tenant, session, RUN);
        properties.getHarness().setCrossWorkspaceDelegationEnabled(false);
        return session;
    }

    private void step(String session) {
        elapse(600_000);
        pending(session).forEach(relay::relay);
    }

    private List<Pending> pending(String session) {
        return Stream.concat(delegations.findRunning("anyone", 1_000).stream(),
                        delegations.findUnstarted("anyone", 1_000, null).stream())
                .filter(each -> each.tenantId().equals(tenant) && each.sessionId().equals(session)).toList();
    }

    private Row ledger(String session) {
        return delegations.find(tenant, session, RUN);
    }

    private void age(String session, long millis) {
        jdbc.update("UPDATE ma_session_record SET gmt_create = ? WHERE tenant_id = ? AND session_id = ?"
                + " AND record_id = ?", databaseNow() - millis, tenant, session, RUN);
    }

    private void ends(Row row, String status) {
        jdbc.update("UPDATE ma_turn SET status = ?, completed_at = 5 WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", status, tenant, row.targetSessionId(), row.targetTurnId());
    }

    private String turnStatus(String session) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class,
                tenant, session);
    }

    private String turnStatus(String session, String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    private void reply(Row row, String text) {
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type, item_role,"
                + " item_status, attributes_json, first_sequence, last_sequence, gmt_create, gmt_modified, parts_json)"
                + " VALUES (?, ?, 'reply', ?, 'message', 'assistant', 'completed', '{}', 1, 2, 1, 1, ?)", tenant,
                row.targetSessionId(), row.targetTurnId(), json.createArrayNode().add(json.createObjectNode()
                        .put("partId", "p").put("type", "output_text").put("text", text).put("lastSequence", 2))
                        .toString());
    }

    private String text(String session, JsonNode ref) {
        return records.readResource(tenant, session, ref.get("resourceId").textValue());
    }

    private Map<String, Object> operation(String kind) {
        ArgumentCaptor<Map<String, Object>> sent = ArgumentCaptor.captor();
        verify(harness, atLeast(1)).runChildOperation(anyString(), anyString(), sent.capture());
        return sent.getAllValues().stream().filter(each -> kind.equals(each.get("kind"))).findFirst().orElseThrow();
    }

    private void failOnce(String kind) {
        boolean[] failed = {false};
        doAnswer(call -> {
            Map<String, Object> operation = call.getArgument(2);
            if (!failed[0] && kind.equals(operation.get("kind"))) {
                failed[0] = true;
                throw new IllegalStateException("lost");
            }
            apply(call.getArgument(1), operation);
            return null;
        }).when(harness).runChildOperation(anyString(), anyString(), any());
    }

    private void failOn(String kind) {
        doAnswer(call -> {
            Map<String, Object> operation = call.getArgument(2);
            if (kind.equals(operation.get("kind"))) {
                throw new IllegalStateException("lost");
            }
            apply(call.getArgument(1), operation);
            return null;
        }).when(harness).runChildOperation(anyString(), anyString(), any());
    }

    private void assertFailed(String session, String stopReason, boolean started) {
        JsonNode record = record(session);
        assertThat(record.at("/run/state").textValue()).isEqualTo("failed");
        assertThat(record.path("stopReason").textValue()).isEqualTo(stopReason);
        assertThat(record.at("/run/execution").textValue()).isEqualTo(started ? "settled" : "not_started_proven");
        assertThat(pending(session)).isEmpty();
        clearInvocations(harness);
    }

    private PublicTask task(ManagedTaskService tasks, String session) {
        return tasks.getPublicTask(tenant, OWNER, session, ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(session, "child_run", RUN)));
    }
}
