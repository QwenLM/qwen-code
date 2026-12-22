package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Message;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Receipt;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.TestContext;
import org.springframework.test.context.TestExecutionListeners;
import org.springframework.test.context.support.AbstractTestExecutionListener;
import org.springframework.test.context.support.DirtiesContextTestExecutionListener;
import org.springframework.test.context.transaction.TestTransaction;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@TestExecutionListeners(listeners = ManagedUserMessageMySqlIT.OwnedDatabaseCleanup.class,
        mergeMode = TestExecutionListeners.MergeMode.MERGE_WITH_DEFAULTS)
class ManagedUserMessageMySqlIT extends ManagedUserMessageStoreTest {
    private static IsolatedManagedSchemaMySqlTestDatabase database;

    @DynamicPropertySource
    static void nativeDatabase(DynamicPropertyRegistry registry) {
        // The paging assertions below need an otherwise empty queue table.
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        var source = (DriverManagerDataSource) database.source();
        registry.add("spring.datasource.url", source::getUrl);
        registry.add("spring.datasource.username", source::getUsername);
        registry.add("spring.datasource.password", source::getPassword);
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
    }

    static class OwnedDatabaseCleanup extends AbstractTestExecutionListener {
        @Override
        public int getOrder() {
            // After-class listeners run in reverse order: stop Spring before dropping its database.
            return DirtiesContextTestExecutionListener.ORDER - 1;
        }

        @Override
        public void afterTestClass(TestContext testContext) {
            if (database != null) {
                database.close();
            }
        }
    }

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate mysqlJdbc;

    @Test
    void compensationRevisitsLockedRowsAfterFixedRoundDespiteInserts() throws Exception {
        // The inherited fixture holds an uncommitted session. A separate REPEATABLE READ
        // cleanup can wait on that row while scanning the tenant range.
        TestTransaction.flagForRollback();
        TestTransaction.end();
        String tenant = UUID.randomUUID().toString();
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var ids = transactions.execute(transaction -> {
            for (int index = 0; index < 64; index++) {
                String session = index == 0 ? "busy" : index == 1 ? "stale-snapshot" : "filler-" + index;
                mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'agent', ?, 0, 0)", tenant, session, "busy".equals(session) ? "CLOSED" : "ACTIVE");
                mysqlJdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, session);
                if (index < 2) {
                    mysqlJdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision, actor_id, input_json, state)"
                            + " VALUES (?, ?, ?, 1, 1, 'actor', '[]', 'queued')", tenant, session, "umsg_" + session);
                }
            }
            return mysqlJdbc.queryForList("SELECT id FROM ma_user_message_queue ORDER BY id", Long.class);
        });
        try {
            assertThat(ids).hasSize(64);
            transactions.executeWithoutResult(transaction -> assertThat(mysqlJdbc.queryForList(
                    "EXPLAIN SELECT MAX(id) FROM ma_user_message_queue")).singleElement()
                    .satisfies(row -> assertThat(row.get("extra")).isEqualTo("Select tables optimized away")));
            transactions.executeWithoutResult(transaction -> assertThat(mysqlJdbc.queryForList(
                    "EXPLAIN SELECT DISTINCT tenant_id, session_id FROM ma_user_message"
                            + " WHERE state = 'queued' AND ((tenant_id = ? AND session_id = ?)"
                            + " OR (tenant_id = ? AND session_id = ?))",
                    tenant, "busy", tenant, "empty-0")).singleElement()
                    .satisfies(row -> {
                        assertThat(row.get("key")).isEqualTo("idx_ma_user_message_pending");
                        assertThat(String.valueOf(row.get("extra"))).contains("Using index");
                    }));
            AtomicBoolean changedAfterSnapshot = new AtomicBoolean();
            var maxima = new ArrayList<Long>();
            var bounds = new ArrayList<List<Object>>();
            var pageSizes = new ArrayList<Integer>();
            var lockedSessions = new ArrayList<String>();
            var observed = new ManagedSchemaJdbcTemplate(mysqlJdbc.getDataSource()) {
                @Override
                public <T> T queryForObject(String sql, Class<T> type) {
                    assertThat(sql).isEqualTo("SELECT MAX(id) FROM ma_user_message_queue");
                    T value = super.queryForObject(sql, type);
                    maxima.add(((Number) value).longValue());
                    return value;
                }

                @Override
                public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                    if (sql.startsWith("SELECT status FROM ma_session")) {
                        lockedSessions.add((String) arguments[1]);
                        if (tenant.equals(arguments[0]) && "stale-snapshot".equals(arguments[1])
                                && changedAfterSnapshot.compareAndSet(false, true)) {
                            transactions.executeWithoutResult(transaction -> mysqlJdbc.update(
                                    "UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", tenant, "stale-snapshot"));
                        }
                    }
                    var rows = super.query(sql, mapper, arguments);
                    if (sql.startsWith("SELECT id, tenant_id, session_id FROM ma_user_message_queue")) {
                        assertThat(sql).contains("WHERE id > ? AND id <= ? ORDER BY id LIMIT 32");
                        bounds.add(List.of(arguments));
                        pageSizes.add(rows.size());
                    }
                    return rows;
                }
            };
            var sweep = new JdbcManagedUserMessageStore(observed, new ObjectMapper(), new RequestDigests(), mock(UserMessagePolicy.class));
            try (var holder = mysqlJdbc.getDataSource().getConnection()) {
                holder.setAutoCommit(false);
                try (var lock = holder.prepareStatement("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE")) {
                    lock.setBytes(1, ManagedSchemaKeys.identity(tenant));
                    lock.setBytes(2, ManagedSchemaKeys.identity("busy"));
                    try (var rows = lock.executeQuery()) {
                        assertThat(rows.next()).isTrue();
                    }
                    transactions.executeWithoutResult(transaction -> sweep.retireClosed());
                    assertThat(changedAfterSnapshot).isTrue();
                    transactions.executeWithoutResult(transaction -> {
                        assertThat(mysqlJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, "busy")).isEqualTo("queued");
                        assertThat(mysqlJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, "stale-snapshot")).isEqualTo("withdrawn");
                    });
                } finally {
                    holder.rollback();
                }
            }
            assertThat(bounds).containsExactly(List.of(0L, ids.getLast()));
            for (int scan = 1; scan <= 2; scan++) {
                int page = scan;
                transactions.executeWithoutResult(transaction -> {
                    for (int index = 0; index < 32; index++) {
                        String added = "new-" + page + "-" + index;
                        mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, 'agent', 'ACTIVE', 0, 0)", tenant, added);
                        mysqlJdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, added);
                    }
                });
                assertThat(maxima).containsExactly(ids.getLast());
                transactions.executeWithoutResult(transaction -> sweep.retireClosed());
                if (scan == 1) {
                    assertThat(maxima).containsExactly(ids.getLast());
                    assertThat(bounds.getLast()).containsExactly(ids.get(31), ids.getLast());
                    transactions.executeWithoutResult(transaction -> assertThat(mysqlJdbc.queryForObject(
                            "SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                            String.class, tenant, "busy")).isEqualTo("queued"));
                }
            }
            transactions.executeWithoutResult(transaction -> {
                long latest = mysqlJdbc.queryForObject("SELECT MAX(id) FROM ma_user_message_queue", Long.class);
                assertThat(maxima).containsExactly(ids.getLast(), latest);
                assertThat(bounds.getLast()).containsExactly(0L, latest);
                assertThat(pageSizes).containsExactly(32, 32, 32);
                assertThat(mysqlJdbc.queryForList("SELECT state FROM ma_user_message WHERE tenant_id = ?", String.class, tenant))
                        .containsOnly("withdrawn").hasSize(2);
                assertThat(mysqlJdbc.queryForList("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ?"
                        + " AND session_id IN (?, ?)", Long.class, tenant, "busy", "stale-snapshot"))
                        .containsOnly(1L).hasSize(2);
                assertThat(mysqlJdbc.queryForList("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ?"
                        + " AND session_id NOT IN (?, ?)", Long.class, tenant, "busy", "stale-snapshot"))
                        .containsOnly(0L).hasSize(126);
                assertThat(mysqlJdbc.queryForList("SELECT revision FROM ma_user_message WHERE tenant_id = ?", Long.class, tenant))
                        .containsOnly(1L).hasSize(2);
                // Empty active queues are pre-filtered via idx_ma_user_message_pending and never lock ma_session.
                assertThat(lockedSessions).containsExactly("busy", "stale-snapshot", "busy");
            });
        } finally {
            transactions.executeWithoutResult(transaction -> {
                mysqlJdbc.update("DELETE FROM ma_user_message WHERE tenant_id = ?", tenant);
                mysqlJdbc.update("DELETE FROM ma_user_message_queue WHERE tenant_id = ?", tenant);
                mysqlJdbc.update("DELETE FROM ma_session WHERE tenant_id = ?", tenant);
            });
        }
    }

    /**
     * Two Sessions of one tenant sit next to each other in every queue index. Their submits, and then their
     * claims, each pause just before the write that inserts index entries, after the scans that at
     * REPEATABLE READ gap-lock the boundary between them; released together, those writes deadlocked (#18793).
     */
    @Test
    void adjacentSessionsSubmitAndClaimAtOnceWithoutRangeLocksOrDeadlocks() throws Exception {
        String tenant = UUID.randomUUID().toString();
        List<String> sessions = List.of("adjacent-a", "adjacent-b");
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transactions.executeWithoutResult(transaction -> sessions.forEach(session -> {
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, 'agent', 'ACTIVE', 0, 0)", tenant, session);
            mysqlJdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, session);
        }));
        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(anyList())).thenReturn(List.of(Map.of("type", "text", "text", "queued")));
        var paused = new PausingJdbc(mysqlJdbc.getDataSource());
        var store = VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(paused, new ObjectMapper(), new RequestDigests(), policy));
        long deadlocks = MySqlLockProbe.innodbDeadlocks(mysqlJdbc);
        try {
            paused.atOnce("INSERT INTO ma_user_message (", sessions, session -> inTransactionOf(
                    JdbcManagedUserMessageStore.class, "command", () -> store.command(tenant, "actor", session, "submit",
                            new Command("submit", null, null, List.of(new InputBlock("input_text", "queued"))))));
            transactions.executeWithoutResult(transaction -> sessions.forEach(session -> mysqlJdbc.update(
                    "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                            + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', 1, 1)",
                    tenant, session, "turn-" + session, "prompt-" + session, "sha256:" + "0".repeat(64))));
            var claimed = paused.atOnce("UPDATE ma_user_message SET state = 'claimed', turn_id", sessions,
                    session -> inTransactionOf(JdbcManagedUserMessageStore.class, "claimAuthorized",
                            () -> store.claim(tenant, session, "prompt-" + session, false)));

            assertThat(paused.rangeLocks).as("gap or next-key locks on ma_user_message before each write").isEmpty();
            assertThat(claimed).allSatisfy(messages -> assertThat(messages).singleElement()
                    .extracting(Message::state).isEqualTo("claimed"));
            assertThat(MySqlLockProbe.innodbDeadlocks(mysqlJdbc) - deadlocks).as("InnoDB deadlocks").isZero();
        } finally {
            transactions.executeWithoutResult(transaction -> {
                for (String table : List.of("ma_user_message_command", "ma_user_message", "ma_user_message_queue",
                        "ma_turn", "ma_session")) {
                    mysqlJdbc.update("DELETE FROM " + table + " WHERE tenant_id = ?", tenant);
                }
            });
        }
    }

    @Test
    void submitDuringAnEmptyClaimWaitsForItAndIsClaimedNext() throws Exception {
        String tenant = UUID.randomUUID().toString();
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transactions.executeWithoutResult(transaction -> {
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, 'racing', 'agent', 'ACTIVE', 0, 0)", tenant);
            mysqlJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                    + " gmt_create, gmt_modified) VALUES (?, 'racing', 'turn', 'prompt', '[]', ?, 'RUNNING', 1, 1)",
                    tenant, "sha256:" + "0".repeat(64));
        });
        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(anyList())).thenReturn(List.of(Map.of("type", "text", "text", "queued")));
        var store = VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(mysqlJdbc, new ObjectMapper(), new RequestDigests(), policy));
        var claimed = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            Future<List<Message>> claim = executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class,
                    "claimAuthorized", () -> {
                        List<Message> result = store.claim(tenant, "racing", "prompt", false);
                        claimed.countDown();
                        try {
                            release.await(30, TimeUnit.SECONDS);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                        return result;
                    }));
            assertThat(claimed.await(30, TimeUnit.SECONDS)).isTrue();
            Future<?> submit = executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class, "command",
                    () -> store.command(tenant, "actor", "racing", "submit",
                            new Command("submit", null, null, List.of(new InputBlock("input_text", "queued"))))));
            assertThatThrownBy(() -> submit.get(500, TimeUnit.MILLISECONDS))
                    .as("the submit waits for the claim's Session row").isInstanceOf(TimeoutException.class);
            release.countDown();
            assertThat(claim.get(30, TimeUnit.SECONDS)).isEmpty();
            submit.get(30, TimeUnit.SECONDS);
            assertThat(executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class, "claimAuthorized",
                    () -> store.claim(tenant, "racing", "prompt", false))).get(30, TimeUnit.SECONDS)).singleElement()
                    .extracting(Message::state).isEqualTo("claimed");
        } finally {
            release.countDown();
            transactions.executeWithoutResult(transaction -> {
                for (String table : List.of("ma_user_message_command", "ma_user_message", "ma_user_message_queue",
                        "ma_turn", "ma_session")) {
                    mysqlJdbc.update("DELETE FROM " + table + " WHERE tenant_id = ?", tenant);
                }
            });
        }
    }

    @Test
    void authorizedEmptyClaimKeepsSessionRowLockedAgainstConcurrentSubmit() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String token = "a".repeat(32);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        var sessionStore = VerificationFixtures.managedSessionStore(mysqlJdbc);
        transactions.executeWithoutResult(transaction -> {
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, 'racing-auth', 'agent', 'ACTIVE', 0, 0)", tenant);
            mysqlJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                    + " gmt_create, gmt_modified) VALUES (?, 'racing-auth', 'turn', 'prompt-auth', '[]', ?, 'RUNNING', 1, 1)",
                    tenant, "sha256:" + "0".repeat(64));
            sessionStore.acquireWriter(tenant, "racing-auth", token,
                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L));
        });
        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(anyList())).thenReturn(List.of(Map.of("type", "text", "text", "queued")));
        var store = VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(mysqlJdbc, new ObjectMapper(), new RequestDigests(), policy));
        var auth = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", 1);
        var claimed = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            Future<List<Message>> claim = executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class,
                    "claimAuthorized", () -> {
                        List<Message> result = store.claimAuthorized(tenant, "racing-auth",
                                () -> sessionStore.authorizeOrdinaryStatus(tenant, "racing-auth", token, auth),
                                "prompt-auth", false);
                        claimed.countDown();
                        try {
                            release.await(30, TimeUnit.SECONDS);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                        return result;
                    }));
            assertThat(claimed.await(30, TimeUnit.SECONDS)).isTrue();
            Future<?> submit = executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class, "command",
                    () -> store.command(tenant, "actor", "racing-auth", "submit",
                            new Command("submit", null, null, List.of(new InputBlock("input_text", "queued"))))));
            assertThatThrownBy(() -> submit.get(500, TimeUnit.MILLISECONDS))
                    .as("the submit waits for the Session row locked by authorizeOrdinaryStatus")
                    .isInstanceOf(TimeoutException.class);
            release.countDown();
            assertThat(claim.get(30, TimeUnit.SECONDS)).isEmpty();
            submit.get(30, TimeUnit.SECONDS);
            assertThat(executor.submit(() -> inTransactionOf(JdbcManagedUserMessageStore.class, "claimAuthorized",
                    () -> store.claimAuthorized(tenant, "racing-auth",
                            () -> sessionStore.authorizeOrdinaryStatus(tenant, "racing-auth", token, auth),
                            "prompt-auth", false))).get(30, TimeUnit.SECONDS)).singleElement()
                    .extracting(Message::state).isEqualTo("claimed");
        } finally {
            release.countDown();
            transactions.executeWithoutResult(transaction -> {
                for (String table : List.of("ma_user_message_command", "ma_user_message", "ma_user_message_queue",
                        "ma_turn", "ma_session_head", "ma_session", "ma_tenant_guard")) {
                    mysqlJdbc.update("DELETE FROM " + table + " WHERE tenant_id = ?", tenant);
                }
            });
        }
    }

    @Test
    void receiptLookupUsesUniqueIndexesWithoutMutatingAndReflectsAllStates() {
        TestTransaction.flagForRollback();
        TestTransaction.end();
        String tenant = UUID.randomUUID().toString();
        String otherTenant = UUID.randomUUID().toString();
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transactions.executeWithoutResult(transaction -> {
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, 'receipt-s1', 'agent', 'ACTIVE', 0, 0)", tenant);
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, 'receipt-s2', 'agent', 'ACTIVE', 0, 0)", tenant);
            mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES (?, 'receipt-s1', 'agent', 'ACTIVE', 0, 0)", otherTenant);
            mysqlJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                    + " status, gmt_create, gmt_modified) VALUES (?, 'receipt-s1', 'turn-1', 'prompt-1', '[]', ?, 'RUNNING', 1, 1)",
                    tenant, "sha256:" + "0".repeat(64));
        });
        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        when(policy.userMessageInput(anyList())).thenReturn(List.of(Map.of("type", "text", "text", "queued")));
        var receiptStore = VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(mysqlJdbc, new ObjectMapper(), new RequestDigests(), policy));
        try {
            Message first = inTransactionOf(JdbcManagedUserMessageStore.class, "command",
                    () -> receiptStore.command(tenant, "actor", "receipt-s1", "sub-1",
                            new Command("submit", null, null, List.of(new InputBlock("input_text", "first")))))
                    .messages().getFirst();
            inTransactionOf(JdbcManagedUserMessageStore.class, "claim",
                    () -> receiptStore.claim(tenant, "receipt-s1", "prompt-1", false));

            // EXPLAIN verifies unique-key lookups on both ma_user_message and ma_turn in MySQL 8.4.
            var plan = mysqlJdbc.queryForList("EXPLAIN SELECT m.message_id, m.sequence_number, m.revision,"
                    + " CASE WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')"
                    + " THEN 'recovery_blocked' ELSE m.state END,"
                    + " m.turn_id, m.consumed_sequence"
                    + " FROM ma_user_message m"
                    + " LEFT JOIN ma_turn t ON t.tenant_id = m.tenant_id"
                    + " AND t.session_id = m.session_id AND t.turn_id = m.turn_id"
                    + " WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ?",
                    tenant, "receipt-s1", first.id());
            assertThat(plan).hasSize(2);
            assertThat(plan.get(0).get("key")).isEqualTo("uk_ma_user_message_business_key");
            assertThat(plan.get(1).get("key")).isEqualTo("uk_ma_turn_business_key");

            assertThat(receiptStore.findMessageReceipt(tenant, "actor", "receipt-s1", first.id()))
                    .isEqualTo(new Receipt(first.id(), 1L, 1L, "claimed", "turn-1", null));

            // Terminal Turn without reconcile yields recovery_blocked on read without mutating the row.
            transactions.executeWithoutResult(transaction -> mysqlJdbc.update(
                    "UPDATE ma_turn SET status = 'FAILED' WHERE tenant_id = ? AND session_id = 'receipt-s1'"
                            + " AND turn_id = 'turn-1'", tenant));
            assertThat(receiptStore.findMessageReceipt(tenant, "actor", "receipt-s1", first.id()))
                    .isEqualTo(new Receipt(first.id(), 1L, 1L, "recovery_blocked", "turn-1", null));
            assertThat(mysqlJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ?"
                    + " AND session_id = 'receipt-s1' AND message_id = ?", String.class, tenant, first.id()))
                    .isEqualTo("claimed");

            // Reconcile, withdraw/discard, then late commit for matching revision settles to consumed.
            receiptStore.queryMessages(tenant, "actor", "receipt-s1");
            inTransactionOf(JdbcManagedUserMessageStore.class, "command",
                    () -> receiptStore.command(tenant, "actor", "receipt-s1", "withdraw-1",
                            new Command("withdraw", first.id(), 1L, null)));
            assertThat(receiptStore.findMessageReceipt(tenant, "actor", "receipt-s1", first.id()))
                    .isEqualTo(new Receipt(first.id(), 1L, 1L, "withdrawn", "turn-1", null));

            var mapper = new ObjectMapper();
            transactions.executeWithoutResult(transaction -> JdbcManagedUserMessageStore.capture(
                    mysqlJdbc, tenant, "receipt-s1", List.of(mapper.valueToTree(Map.of("managedSession", Map.of(
                            "kind", "message.committed", "sequence", 42L,
                            "payload", Map.of("role", "user", "messageId", first.id() + ":1")))))));
            assertThat(receiptStore.findMessageReceipt(tenant, "actor", "receipt-s1", first.id()))
                    .isEqualTo(new Receipt(first.id(), 1L, 1L, "consumed", "turn-1", 42L));

            // Different Session or different tenant must not see the record.
            assertThatThrownBy(() -> receiptStore.findMessageReceipt(tenant, "actor", "receipt-s2", first.id()))
                    .hasMessageContaining("user message");
            assertThatThrownBy(() -> receiptStore.findMessageReceipt(otherTenant, "actor", "receipt-s1", first.id()))
                    .hasMessageContaining("user message");
        } finally {
            transactions.executeWithoutResult(transaction -> {
                for (String table : List.of("ma_user_message_command", "ma_user_message", "ma_user_message_queue",
                        "ma_turn", "ma_session")) {
                    mysqlJdbc.update("DELETE FROM " + table + " WHERE tenant_id IN (?, ?)", tenant, otherTenant);
                }
            });
        }
    }

    /** Runs {@code body} in the transaction that {@code method}'s own annotation starts in production. */
    private <T> T inTransactionOf(Class<?> type, String method, Supplier<T> body) {
        var attribute = new AnnotationTransactionAttributeSource().getTransactionAttribute(Arrays.stream(type.getMethods())
                .filter(candidate -> candidate.getName().equals(method)).findFirst().orElseThrow(), type);
        assertThat(attribute).as("%s.%s transaction", type.getSimpleName(), method).isNotNull();
        return new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()), attribute)
                .execute(status -> body.get());
    }

    /**
     * Holds each operation of a round at its first statement starting with the round's prefix until all have
     * reached theirs, recording the range locks its transaction then holds on ma_user_message.
     */
    private final class PausingJdbc extends ManagedSchemaJdbcTemplate {
        private final List<String> rangeLocks = new CopyOnWriteArrayList<>();
        private volatile String pauseOn;
        private volatile CyclicBarrier together;

        PausingJdbc(DataSource source) {
            super(source);
        }

        @Override
        public int update(String sql, Object... arguments) {
            if (pauseOn != null && sql.startsWith(pauseOn)) {
                rangeLocks.addAll(super.queryForList("SELECT CONCAT_WS(' ', INDEX_NAME, LOCK_MODE, LOCK_DATA)"
                        + " FROM performance_schema.data_locks WHERE THREAD_ID = PS_CURRENT_THREAD_ID()"
                        + " AND OBJECT_NAME = 'ma_user_message' AND LOCK_TYPE = 'RECORD'"
                        + " AND LOCK_MODE NOT LIKE '%REC_NOT_GAP%'", String.class));
                try {
                    together.await(10, TimeUnit.SECONDS);
                } catch (Exception interrupted) {
                    throw new IllegalStateException("The other operation never reached " + pauseOn, interrupted);
                }
            }
            return super.update(sql, arguments);
        }

        <T> List<T> atOnce(String statement, List<String> sessions, Function<String, T> operation) throws Exception {
            together = new CyclicBarrier(sessions.size());
            pauseOn = statement;
            try (var executor = Executors.newFixedThreadPool(sessions.size())) {
                List<Future<T>> running = sessions.stream()
                        .map(session -> executor.submit(() -> operation.apply(session))).toList();
                List<T> results = new ArrayList<>();
                for (Future<T> result : running) {
                    try {
                        results.add(result.get(30, TimeUnit.SECONDS));
                    } catch (TimeoutException stuck) {
                        throw new AssertionError(MySqlLockProbe.describeLockWaits(mysqlJdbc,
                                mysqlJdbc.queryForObject("SELECT DATABASE()", String.class)), stuck);
                    }
                }
                return results;
            } finally {
                pauseOn = null;
            }
        }
    }
}
