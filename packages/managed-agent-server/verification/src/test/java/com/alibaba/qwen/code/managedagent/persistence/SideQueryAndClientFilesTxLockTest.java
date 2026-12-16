package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Claim;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Context;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class SideQueryAndClientFilesTxLockTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tx-lock-tenant";
    private static final String ACTOR = "actor";

    private MySqlEmulatingDataSource dataSource;
    private ManagedSchemaJdbcTemplate jdbc;
    private CountingTransactionManager txManager;
    private ManagedWorkspaceRegistry registry;
    private ManagedSideQueryStore rawSideQueries;
    private ManagedSideQueries sideQueries;
    private ClientFilesRelay clientFiles;

    @BeforeEach
    void setUp() {
        var h2 = new DriverManagerDataSource("jdbc:h2:mem:sq-cf-tx-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(h2);
        dataSource = new MySqlEmulatingDataSource(h2);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        txManager = new CountingTransactionManager(dataSource);
        registry = mock(ManagedWorkspaceRegistry.class);
        var models = mock(ManagedSessionModelConfigs.class);
        when(models.digest(org.mockito.ArgumentMatchers.eq(TENANT), org.mockito.ArgumentMatchers.anyString()))
                .thenReturn("sha256:" + "a".repeat(64));
        rawSideQueries = new ManagedSideQueryStore(jdbc, JSON, mock(HarnessRules.class), registry, models,
                txManager, ManagedTracer.NOOP);
        sideQueries = transactionalProxy(ManagedSideQueries.class, rawSideQueries);
        clientFiles = transactionalProxy(ClientFilesRelay.class, new ClientFilesRelayStore(jdbc));
    }

    @Test
    void sideQueryContextUsesLockFreeFastPathOnceProjectedAndShareLocksHeadOnSlowPath() throws Exception {
        String session = "s-context";
        insertSessionWithHead(session);

        resetCounters();
        Context first = sideQueries.context(TENANT, ACTOR, session);
        assertThat(first.generationAvailable()).isTrue();
        assertThat(first.completedUserTurnCount()).isZero();
        assertThat(txManager.begins()).isEqualTo(1);
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_session_head")).toList())
                .anyMatch(sql -> sql.contains("FOR SHARE"))
                .noneMatch(sql -> sql.contains("FOR UPDATE"));

        // Second read hits the lock-free, transaction-free fast path.
        resetCounters();
        Context second = sideQueries.context(TENANT, ACTOR, session);
        assertThat(second).isEqualTo(first);
        assertThat(txManager.begins()).isZero();
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FOR UPDATE") || sql.contains("FOR SHARE"));

        // Advance journal head -> next context projects delta under FOR SHARE head lock, then returns to fast path.
        String commit = "b".repeat(64);
        String body = JSON.writeValueAsString(Map.of("subtype", "managed_session_event_v1", "managedSession",
                Map.of("kind", "input.accepted", "sequence", 1, "payload", Map.of("turnId", "t1", "source", "web_shell")))) + "\n"
                + JSON.writeValueAsString(Map.of("subtype", "managed_session_event_v1", "managedSession",
                Map.of("kind", "turn.settled", "sequence", 2, "payload", Map.of("turnId", "t1", "outcome", "completed")))) + "\n";
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id,workspace_id,session_id,journal_revision,command_ref,"
                        + "transaction_id,operation,command_id,content_digest,first_sequence,last_sequence,event_count,commit_digest,"
                        + "writer_generation,writer_id,writer_token_hash,activation_epoch,record_encoding,record_bytes,byte_length,record_digest,gmt_create)"
                        + " VALUES (?,'ws',?,1,?,'tx','test','cmd-1',?,1,2,2,?,1,'writer',?,1,'identity',?,?,?,1)",
                TENANT, session, ManagedIdentityRefs.commandRef("test", "cmd-1"), "c".repeat(64), commit, "d".repeat(64),
                bytes, bytes.length, JournalStoreRows.sha256(bytes));
        jdbc.update("UPDATE ma_session_head SET journal_revision=1,committed_sequence=2,last_commit_digest=? WHERE tenant_id=? AND session_id=?",
                commit, TENANT, session);

        resetCounters();
        Context advanced = sideQueries.context(TENANT, ACTOR, session);
        assertThat(advanced.completedUserTurnCount()).isEqualTo(1);
        assertThat(txManager.begins()).isEqualTo(1);
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_session_head")).toList())
                .anyMatch(sql -> sql.contains("FOR SHARE"))
                .noneMatch(sql -> sql.contains("FOR UPDATE"));

        resetCounters();
        assertThat(sideQueries.context(TENANT, ACTOR, session)).isEqualTo(advanced);
        assertThat(txManager.begins()).isZero();
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FOR UPDATE") || sql.contains("FOR SHARE"));
    }

    @Test
    void sideQueryContextMissingHeadReturnsUnavailableWithoutTransactionOrLocks() {
        String session = "s-no-head";
        insertSessionOnly(session);

        resetCounters();
        Context missing = sideQueries.context(TENANT, ACTOR, session);
        assertThat(missing.generationAvailable()).isFalse();
        assertThat(missing.unavailableReason()).isEqualTo("side_query_history_unavailable");
        assertThat(txManager.begins()).isZero();
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FOR UPDATE") || sql.contains("FOR SHARE"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void sideQueryClaimOfAndIdleReconcileAvoidTransactionsAndSplitExpiredSessionsPerTx() {
        var settings = new ManagedAgentProperties();
        settings.getSessionStore().setBindingKey("binding-key-".repeat(4));
        rawSideQueries.setSessionResources(settings, mock(ObjectProvider.class));

        String sessionA = "s-reconcile-a";
        String sessionB = "s-reconcile-b";
        insertSessionWithHead(sessionA);
        insertSessionWithHead(sessionB);
        String qA = sideQueries.admit(TENANT, ACTOR, sessionA,
                new Create("btw", "manual", "qA", "kA", null, null), true).query().queryId();
        String qB = sideQueries.admit(TENANT, ACTOR, sessionB,
                new Create("btw", "manual", "qB", "kB", null, null), true).query().queryId();
        Claim claimA = sideQueries.claim(TENANT, sessionA, qA, "inst", "boot");

        resetCounters();
        assertThat(sideQueries.claimOf(TENANT, sessionA, qA)).isEqualTo(claimA);
        assertThat(txManager.begins()).isZero();
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FOR UPDATE") || sql.contains("FOR SHARE"));
        assertThat(new WriterCredentialPolicy(settings)
                .sideQueryClaim(TENANT, qA, "inst", "boot", claimA.generation())).isEqualTo(claimA.token());

        // Idle reconcile: 0 transactions and 0 locks.
        resetCounters();
        assertThat(sideQueries.reconcileExpired()).isZero();
        assertThat(txManager.begins()).isZero();
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FOR UPDATE") || sql.contains("FOR SHARE"));

        // Ready query past read_deadline_at (but before deadline_at) must NOT be interrupted.
        jdbc.update("UPDATE ma_side_query SET is_input_ready = 1, read_deadline_at = 1 WHERE query_id = ?", qA);
        resetCounters();
        assertThat(sideQueries.reconcileExpired()).isZero();
        assertThat(txManager.begins()).isZero();

        // Two expired queries across two distinct sessions (one deadline-expired, one on a CLOSED session)
        // -> 2 separate short transactions (one per session).
        jdbc.update("UPDATE ma_side_query SET deadline_at = 1 WHERE query_id = ?", qA);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, sessionB);
        resetCounters();
        assertThat(sideQueries.reconcileExpired()).isEqualTo(2);
        assertThat(txManager.begins()).isEqualTo(2);
        assertThat(jdbc.queryForList("SELECT state FROM ma_side_query WHERE query_id IN (?, ?)", String.class, qA, qB))
                .containsOnly("interrupted");
    }

    @Test
    void sideQueryAutomaticRecapAdmitDoesNotDoubleLockSessionHead() {
        String session = "s-auto-recap";
        insertSessionWithHead(session);
        Context initial = sideQueries.context(TENANT, ACTOR, session);
        var state = JSON.createObjectNode().put("mainInputBoundary", initial.mainInputBoundary())
                .put("completedUserTurnCount", 3).put("contentVersion", initial.contentVersion());
        jdbc.update("UPDATE ma_session_record SET options_json=? WHERE tenant_id=? AND session_id=? AND record_kind='CONVERSATION'",
                state.toString(), TENANT, session);

        resetCounters();
        var admitted = sideQueries.admit(TENANT, ACTOR, session,
                new Create("recap", "automatic", null, "auto-k1", initial.contentVersion(), initial.mainInputBoundary()),
                true);
        assertThat(admitted.dispatch()).isTrue();
        assertThat(txManager.begins()).isEqualTo(1);
        // One FOR UPDATE on ma_session_head in captureHead + one in ToolPublicationRetentionStore.lockSessionHead (no recursive context() re-lock).
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_session_head")).toList())
                .hasSize(2)
                .allMatch(sql -> sql.contains("FOR UPDATE") && !sql.contains("FOR SHARE"));
    }

    @Test
    void clientFilesRelayPollingReadsAndIdleSweepsAvoidTransactionsWhileWritesKeepThem() {
        String sessionA = "cf-a";
        String sessionB = "cf-b";
        insertSessionOnly(sessionA);
        insertSessionOnly(sessionB);

        // Multi-statement writes still run inside a Spring transaction.
        resetCounters();
        Binding bindingA = clientFiles.registerCapturingPrevious(TENANT, sessionA, ACTOR, "local-files",
                "a".repeat(64), 5_000L, 1_000L, "c1").binding();
        assertThat(bindingA.generation()).isEqualTo(1L);
        assertThat(txManager.begins()).isEqualTo(1);

        resetCounters();
        assertThat(clientFiles.enqueueBounded(TENANT, sessionA, 1L, "req-1", "{}", 9_000L, 1_000L, 10)).isTrue();
        assertThat(txManager.begins()).isEqualTo(1);

        resetCounters();
        assertThat(clientFiles.restore(TENANT, sessionA, 99L, bindingA, 1_500L)).isFalse();
        assertThat(txManager.begins()).isEqualTo(1);

        // All high-frequency polling reads run transaction-free.
        resetCounters();
        assertThat(clientFiles.find(TENANT, sessionA)).isEqualTo(bindingA);
        assertThat(clientFiles.findBySession(sessionA)).isEqualTo(bindingA);
        assertThat(clientFiles.queuedCount(TENANT, sessionA, 1L, 2_000L)).isEqualTo(1);
        assertThat(clientFiles.queued(TENANT, sessionA, 1L, 10, 2_000L)).hasSize(1);
        assertThat(clientFiles.request(TENANT, sessionA, 1L, "req-1")).isNotNull();
        assertThat(txManager.begins()).isZero();

        // Periodic sweeps run without opening explicit multi-statement transactions.
        resetCounters();
        assertThat(clientFiles.expireBefore(2_000L, 64)).isZero();
        assertThat(clientFiles.closeExpiredBindings(2_000L, 64)).isEmpty();
        assertThat(clientFiles.deleteSettledBefore(2_000L, 256)).isZero();
        assertThat(txManager.begins()).isZero();

        // Expiring multiple bindings closes each atomically without holding a single multi-session transaction.
        clientFiles.registerCapturingPrevious(TENANT, sessionB, ACTOR, "local-files", "b".repeat(64), 5_000L, 1_000L, "c2");
        resetCounters();
        List<Binding> closed = clientFiles.closeExpiredBindings(10_000L, 64);
        assertThat(closed).hasSize(2);
        assertThat(txManager.begins()).isZero();
        assertThat(clientFiles.find(TENANT, sessionA).active()).isFalse();
        assertThat(clientFiles.find(TENANT, sessionB).active()).isFalse();
    }

    private void insertSessionOnly(String session) {
        when(registry.isSessionOwner(TENANT, ACTOR, session)).thenReturn(true);
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                + " VALUES (?,?,'qwen-code',1,1)", TENANT, session);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id,session_id,stream_kind,stream_id,gmt_modified)"
                + " VALUES (?,?,'SESSION','',1)", TENANT, session);
    }

    private void insertSessionWithHead(String session) {
        insertSessionOnly(session);
        jdbc.update("INSERT INTO ma_session_head (tenant_id,workspace_id,session_id,state,writer_generation,"
                + "journal_revision,committed_sequence,activation_epoch,gmt_create,gmt_modified,harness_session_id,head_kind)"
                + " VALUES (?,'ws',?,'ACTIVE',0,0,0,0,1,1,?,'MANAGED_SESSION')", TENANT, session, session);
    }

    private void resetCounters() {
        dataSource.clear();
        txManager.reset();
    }

    @SuppressWarnings("unchecked")
    private <T> T transactionalProxy(Class<T> iface, T target) {
        var interceptor = new TransactionInterceptor(txManager, new AnnotationTransactionAttributeSource());
        var factory = new ProxyFactory(target);
        factory.setInterfaces(iface);
        factory.addAdvice(interceptor);
        return (T) factory.getProxy();
    }

    private static final class CountingTransactionManager extends DataSourceTransactionManager {
        private final AtomicInteger begins = new AtomicInteger();

        CountingTransactionManager(DataSource dataSource) {
            super(dataSource);
        }

        void reset() {
            begins.set(0);
        }

        int begins() {
            return begins.get();
        }

        @Override
        protected void doBegin(Object transaction, TransactionDefinition definition) {
            begins.incrementAndGet();
            super.doBegin(transaction, definition);
        }
    }

    private static final class MySqlEmulatingDataSource extends DelegatingDataSource {
        private final List<String> sqls = new ArrayList<>();

        MySqlEmulatingDataSource(DataSource delegate) {
            super(delegate);
        }

        synchronized void clear() {
            sqls.clear();
        }

        synchronized List<String> sqls() {
            return List.copyOf(sqls);
        }

        private synchronized void record(String sql) {
            sqls.add(sql);
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String username, String password) throws SQLException {
            return wrap(super.getConnection(username, password));
        }

        private Connection wrap(Connection delegate) {
            return (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("getMetaData".equals(method.getName())) {
                            return wrapMetaData(delegate.getMetaData());
                        }
                        if ("prepareStatement".equals(method.getName()) && args != null && args.length > 0
                                && args[0] instanceof String sql) {
                            record(sql);
                            Object[] rewritten = args.clone();
                            rewritten[0] = rewriteForH2(sql);
                            return invoke(delegate, method, rewritten);
                        }
                        return invoke(delegate, method, args);
                    });
        }

        private static DatabaseMetaData wrapMetaData(DatabaseMetaData delegate) {
            return (DatabaseMetaData) Proxy.newProxyInstance(
                    DatabaseMetaData.class.getClassLoader(),
                    new Class<?>[] {DatabaseMetaData.class},
                    (proxy, method, args) -> "getDatabaseProductName".equals(method.getName())
                            ? "MySQL" : invoke(delegate, method, args));
        }

        private static String rewriteForH2(String sql) {
            return sql.toUpperCase(Locale.ROOT).contains(" FOR SHARE")
                    ? sql.replace(" FOR SHARE", " FOR UPDATE") : sql;
        }

        private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
            try {
                return method.invoke(target, args);
            } catch (InvocationTargetException error) {
                throw error.getCause();
            }
        }
    }
}
