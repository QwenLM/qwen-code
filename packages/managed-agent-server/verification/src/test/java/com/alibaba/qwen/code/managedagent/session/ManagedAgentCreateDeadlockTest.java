package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore.CreationDeadlockException;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.SQLException;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedAgentCreateDeadlockTest {
    private static final SessionPrincipal PRINCIPAL = SessionPrincipal.of("tenant", "actor", "subject");
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
    private final ManagedAgentService service = new ManagedAgentService(store, new RequestDigests(), null,
            new UnavailableHarnessConnector(), workspaces, new SdkHarnessRules());

    @Test
    void replaysCommittedCreationWithoutAnotherInsert() {
        commitDuringFirstAttempt();
        when(workspaces.isSessionOwner("tenant", "actor", "session")).thenReturn(true);
        when(store.replayCommand(eq("tenant"), eq("CREATE_SESSION"), eq("key"), anyString()))
                .thenReturn(new Admission("session", null, true, false));

        var replay = create();

        assertThat(replay.sessionId()).isEqualTo("session");
        assertThat(replay.replayed()).isTrue();
        verifyAttempts(1);
    }

    @Test
    void checksOwnershipWhenTheWinnerCommitsDuringTheDeadlock() {
        commitDuringFirstAttempt();

        assertThatThrownBy(this::create).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        verify(store, never()).replayCommand(eq("tenant"), eq("CREATE_SESSION"), eq("key"), anyString());
        verifyAttempts(1);
    }

    @Test
    void checksPrincipalWhenTheWinnerCommitsDuringTheDeadlock() {
        commitDuringFirstAttempt();
        when(workspaces.isSessionOwner("tenant", "actor", "session")).thenReturn(true);
        doThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."))
                .when(store).requireSessionAuthority("tenant", "session", PRINCIPAL);

        assertThatThrownBy(this::create).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        verify(store, never()).replayCommand(eq("tenant"), eq("CREATE_SESSION"), eq("key"), anyString());
        verifyAttempts(1);
    }

    @Test
    void replaysAfterBackoffWhenWinnerCommitsBeforeRetry() {
        var session = mock(SessionRecord.class);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        when(session.ownerOnly()).thenReturn(true);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(workspaces.isSessionOwner("tenant", "actor", "session")).thenReturn(true);
        var command = new CommandRecord("tenant", "CREATE_SESSION", "key", "digest", "session",
                null, "COMPLETED", null, null, 0, 0);
        when(store.findCommand("tenant", "CREATE_SESSION", "key"))
                .thenReturn(Optional.empty(), Optional.empty(), Optional.of(command));
        failCreate(new CreationDeadlockException(new SQLException("deadlock", "40001", 1213)));
        when(store.replayCommand(eq("tenant"), eq("CREATE_SESSION"), eq("key"), anyString()))
                .thenReturn(new Admission("session", null, true, false));

        var replay = create();

        assertThat(replay.sessionId()).isEqualTo("session");
        assertThat(replay.replayed()).isTrue();
        verifyAttempts(1);
    }

    @Test
    void stopsRetryingWhenInterruptedDuringBackoff() {
        var failure = new CreationDeadlockException(new SQLException("deadlock", "40001", 1213));
        failCreate(failure);
        Thread.currentThread().interrupt();
        try {
            assertThatThrownBy(this::create).isSameAs(failure);
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
        verifyAttempts(1);
    }

    @Test
    void retriesAndReturnsFreshAdmissionWhenNoReceiptCommitted() {
        when(store.insertSessionCommand(eq("tenant"), eq(PRINCIPAL), eq("CREATE_SESSION"), eq("key"), anyString(),
                eq("qwen-code"), isNull(), eq("title"), eq(List.of()), isNull(), isNull(), isNull()))
                .thenThrow(new CreationDeadlockException(new SQLException("deadlock", "40001", 1213)))
                .thenReturn(new Admission("retried", null, false, false));

        var created = create();

        assertThat(created.sessionId()).isEqualTo("retried");
        assertThat(created.replayed()).isFalse();
        verifyAttempts(2);
    }

    @Test
    void storeTranslatesOnlyMysqlDeadlockVictimsOnUnboundCreate() {
        var injected = new AtomicReference<RuntimeException>();
        var jdbc = new JdbcTemplate() {
            @Override
            public int update(String sql, Object... args) {
                throw injected.get();
            }
        };
        var realStore = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(),
                new SdkHarnessRules());

        var deadlock = new CannotAcquireLockException("deadlock", new SQLException("deadlock", "40001", 1213));
        injected.set(deadlock);
        assertThatThrownBy(() -> realStore.insertSessionCommand("tenant", "actor", "CREATE_SESSION", "key", "digest",
                "qwen-code", null, "title", List.of(), null))
                .isInstanceOf(CreationDeadlockException.class)
                .hasCause(deadlock);

        var lockWait = new CannotAcquireLockException("lock wait", new SQLException("lock wait", "HY000", 1205));
        injected.set(lockWait);
        assertThatThrownBy(() -> realStore.insertSessionCommand("tenant", "actor", "CREATE_SESSION", "key", "digest",
                "qwen-code", null, "title", List.of(), null))
                .isSameAs(lockWait);
    }

    @Test
    void boundsDeadlockRetries() {
        var failure = new CreationDeadlockException(new SQLException("deadlock", "40001", 1213));
        failCreate(failure);
        assertThatThrownBy(this::create).isSameAs(failure);
        verifyAttempts(3);
    }

    @Test
    void propagatesOrdinaryLockWaitsWithoutRetry() {
        var failure = new CannotAcquireLockException("lock wait", new SQLException("lock wait", "HY000", 1205));
        failCreate(failure);
        assertThatThrownBy(this::create).isSameAs(failure);
        verifyAttempts(1);
    }

    @Test
    void doesNotRetryInsideAnOuterTransaction() {
        var failure = new CreationDeadlockException(new SQLException("deadlock", "40001", 1213));
        failCreate(failure);
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertThatThrownBy(this::create).isSameAs(failure);
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false);
        }
        verifyAttempts(1);
    }

    private void failCreate(RuntimeException failure) {
        when(store.insertSessionCommand(eq("tenant"), eq(PRINCIPAL), eq("CREATE_SESSION"), eq("key"), anyString(),
                eq("qwen-code"), isNull(), eq("title"), eq(List.of()), isNull(), isNull(), isNull()))
                .thenThrow(failure);
    }

    private void commitDuringFirstAttempt() {
        var session = mock(SessionRecord.class);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("session");
        when(session.ownerOnly()).thenReturn(true);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        var command = new CommandRecord("tenant", "CREATE_SESSION", "key", "digest", "session",
                null, "COMPLETED", null, null, 0, 0);
        when(store.findCommand("tenant", "CREATE_SESSION", "key"))
                .thenReturn(Optional.empty(), Optional.of(command));
        failCreate(new CreationDeadlockException(new SQLException("deadlock", "40001", 1213)));
    }

    private CommandAdmission create() {
        return service.createSession(PRINCIPAL, "key", "qwen-code", null, "title", Map.of(), List.of());
    }

    private void verifyAttempts(int attempts) {
        verify(store, times(attempts)).insertSessionCommand(eq("tenant"), eq(PRINCIPAL), eq("CREATE_SESSION"),
                eq("key"), anyString(), eq("qwen-code"), isNull(), eq("title"), eq(List.of()), isNull(),
                isNull(), isNull());
    }
}
