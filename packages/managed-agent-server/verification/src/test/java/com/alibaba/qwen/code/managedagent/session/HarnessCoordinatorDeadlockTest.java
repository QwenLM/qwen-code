package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.AbstractExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessCoordinatorDeadlockTest {
    private static final String TOKEN = "writer-token-0123456789abcdefghij";

    @Test
    void dispatchRetriesClaimDeadlockVictims() {
        var store = mock(AgentStateStore.class);
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any()))
                .thenThrow(deadlock)
                .thenThrow(deadlock)
                .thenReturn(Optional.empty());
        var coordinator = coordinator(store, mock(HarnessConnector.class));
        try {
            coordinator.dispatch("tenant", "session", "turn");
            verify(store, times(3)).claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any());
        } finally {
            coordinator.close();
        }
    }

    @Test
    void dispatchDropsExhaustedClaimDeadlockWithoutThrowingOutOfTask() {
        var store = mock(AgentStateStore.class);
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any())).thenThrow(deadlock);
        var coordinator = coordinator(store, mock(HarnessConnector.class));
        try {
            coordinator.dispatch("tenant", "session", "turn");
            verify(store, times(3)).claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any());
        } finally {
            coordinator.close();
        }
    }

    @Test
    void dispatchPropagatesOrdinaryLockWaitsWithoutRetry() {
        var store = mock(AgentStateStore.class);
        var lockWait = new CannotAcquireLockException("lock wait", new SQLException("lock wait", "HY000", 1205));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any())).thenThrow(lockWait);
        var coordinator = coordinator(store, mock(HarnessConnector.class));
        try {
            assertThatThrownBy(() -> coordinator.dispatch("tenant", "session", "turn")).isSameAs(lockWait);
            verify(store, times(1)).claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any());
        } finally {
            coordinator.close();
        }
    }

    @Test
    void dispatchDoesNotRetryClaimDeadlocksInsideAnActiveTransaction() {
        var store = mock(AgentStateStore.class);
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any())).thenThrow(deadlock);
        var coordinator = coordinator(store, mock(HarnessConnector.class));
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertThatThrownBy(() -> coordinator.dispatch("tenant", "session", "turn")).isSameAs(deadlock);
            verify(store, times(1)).claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any());
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false);
            coordinator.close();
        }
    }

    @Test
    void recoverParkedRuntimeRetriesClaimDeadlockVictims() {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findDispatchable(50)).thenReturn(List.of());
        when(store.findRuntimeRecoveryParked(50)).thenReturn(List.of(new DispatchTarget("tenant", "session", "turn")));
        when(store.findPullHeldCancels(50)).thenReturn(List.of());
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any()))
                .thenThrow(deadlock)
                .thenReturn(Optional.empty());
        var coordinator = coordinator(store, harness);
        try {
            coordinator.recoverExpiredTurns();
            verify(store, times(2)).claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any());
        } finally {
            coordinator.close();
        }
    }

    @Test
    void storesNormalizeOnlyMysqlDeadlockVictimsToDeadlockLoserException() throws Exception {
        var injected = new AtomicReference<RuntimeException>();
        var dataSource = mock(DataSource.class);
        when(dataSource.getConnection()).thenAnswer(ignored -> mock(Connection.class));
        var jdbc = new JdbcTemplate(dataSource) {
            @Override
            public <T> T execute(ConnectionCallback<T> action) {
                return null;
            }

            @Override
            public int update(String sql, Object... args) {
                throw injected.get();
            }

            @Override
            public <T> List<T> query(String sql, RowMapper<T> rowMapper, Object... args) {
                throw injected.get();
            }
        };
        var agentStore = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(),
                new SdkHarnessRules());
        var sessionStore = VerificationFixtures.managedSessionStore(jdbc);

        String genesis = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        String genesisDigest = sha256(genesis.getBytes(StandardCharsets.UTF_8));
        var commitRequest = new CommitTransactionRequest("w1", "writer-1", 1, 0, 0, "tx-1",
                "session.create", "cmd-1", genesisDigest, 0, 0, 0, null, null, null, 0, null, 2,
                Base64.getEncoder().encodeToString(genesis.getBytes(StandardCharsets.UTF_8)), genesisDigest, List.of());
        byte[] payload = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
        var publishRequest = new PublishToolResultRequest("w1", "writer-1", 1, "res-1",
                "managed-tool-result-content", 1, payload.length, sha256(payload),
                Base64.getEncoder().encodeToString(payload));

        var deadlock = new CannotAcquireLockException("deadlock", new SQLException("deadlock", "40001", 1213));
        injected.set(deadlock);
        assertThatThrownBy(() -> agentStore.claimTurn("tenant", "session", "turn", "owner", Duration.ofSeconds(10)))
                .isInstanceOf(DeadlockLoserDataAccessException.class)
                .hasCause(deadlock);
        assertThatThrownBy(() -> sessionStore.commit("tenant", "session", TOKEN, commitRequest))
                .isInstanceOf(DeadlockLoserDataAccessException.class)
                .hasCause(deadlock);
        assertThatThrownBy(() -> sessionStore.publishToolResult("tenant", "session", TOKEN, publishRequest))
                .isInstanceOf(DeadlockLoserDataAccessException.class)
                .hasCause(deadlock);

        var lockWait = new CannotAcquireLockException("lock wait", new SQLException("lock wait", "HY000", 1205));
        injected.set(lockWait);
        assertThatThrownBy(() -> agentStore.claimTurn("tenant", "session", "turn", "owner", Duration.ofSeconds(10)))
                .isSameAs(lockWait);
        assertThatThrownBy(() -> sessionStore.commit("tenant", "session", TOKEN, commitRequest))
                .isSameAs(lockWait);
        assertThatThrownBy(() -> sessionStore.publishToolResult("tenant", "session", TOKEN, publishRequest))
                .isSameAs(lockWait);
    }

    private static HarnessCoordinator coordinator(AgentStateStore store, HarnessConnector harness) {
        return new HarnessCoordinator(store, harness, new HarnessEventProjector(), mock(RuntimeWarmer.class),
                new DirectExecutorService(), Clock.systemUTC(), new ManagedAgentProperties());
    }

    private static String sha256(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static final class DirectExecutorService extends AbstractExecutorService {
        private volatile boolean shutdown;

        @Override
        public void shutdown() {
            shutdown = true;
        }

        @Override
        public List<Runnable> shutdownNow() {
            shutdown = true;
            return List.of();
        }

        @Override
        public boolean isShutdown() {
            return shutdown;
        }

        @Override
        public boolean isTerminated() {
            return shutdown;
        }

        @Override
        public boolean awaitTermination(long timeout, TimeUnit unit) {
            return true;
        }

        @Override
        public void execute(Runnable command) {
            command.run();
        }
    }
}
