package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionMessageRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Two instances work one ledger, each on its own pool, under real InnoDB:
 * every command still runs once, however long it takes, and one sender's
 * commands stay in order.
 */
class SessionMessageRelayConcurrencyMySqlIT {
    private static final String TENANT = "tenant-relay-pool";
    private static final int TREES = 6;
    private static final int COMMANDS = 4;

    private final Map<String, List<String>> executed = new ConcurrentHashMap<>();
    private final List<ThreadPoolExecutor> pools = new ArrayList<>();
    private final List<SessionMessageRelay> relays = new ArrayList<>();
    /** Keeps every running command inside its step until released. */
    private volatile CountDownLatch hold = new CountDownLatch(0);
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        for (int tree = 0; tree < TREES; tree++) {
            session("parent-" + tree, null);
            session("child-" + tree, "parent-" + tree);
            resource("child-" + tree, "args", "{}");
            for (int command = 0; command < COMMANDS; command++) {
                command("child-" + tree, "cmd_" + command, command);
            }
        }
    }

    @AfterEach
    void cleanUp() {
        relays.forEach(SessionMessageRelay::stopRenewals);
        pools.forEach(ThreadPoolExecutor::shutdownNow);
        if (database != null) {
            database.close();
        }
    }

    @Test
    @Timeout(120)
    void twoInstancesRunEveryCommandOnceAndInOrder() {
        finish(relay(), relay());
    }

    @Test
    @Timeout(120)
    void anotherInstanceDoesNotRepeatAStepLongerThanItsClaim() {
        SessionMessageRelay first = relay();
        SessionMessageRelay second = relay();
        hold = new CountDownLatch(1);
        try {
            first.scan();
            await().until(() -> executed.size() == 4);
            // Nearly lapsed: only a renewal by the running steps moves it on.
            jdbc.update("UPDATE ma_delivery SET claim_until = " + ManagedSchemaTime.SQL_NOW + " + 1000");
            await().until(() -> jdbc.queryForObject("SELECT COUNT(*) FROM ma_delivery WHERE claim_until > "
                    + ManagedSchemaTime.SQL_NOW + " + 20000", Integer.class) == 4);
            second.scan();
            await().until(() -> executed.size() == TREES);
        } finally {
            hold.countDown();
        }
        finish(first, second);
    }

    /** Scans on both instances until every command is done, then checks each ran once and in order. */
    private void finish(SessionMessageRelay... relays) {
        await().atMost(Duration.ofSeconds(90)).pollInterval(Duration.ofMillis(20)).until(() -> {
            for (SessionMessageRelay relay : relays) {
                relay.scan();
            }
            // A command held behind an older one waits five seconds: age it.
            jdbc.update("UPDATE ma_delivery SET available_at = 0 WHERE transport_state = 'relaying'");
            return jdbc.queryForObject("SELECT COUNT(*) FROM ma_delivery WHERE transport_state = 'done'",
                    Integer.class) == TREES * COMMANDS;
        });
        assertThat(executed).hasSize(TREES);
        assertThat(executed.values()).allSatisfy(commands ->
                assertThat(commands).containsExactly("cmd_0", "cmd_1", "cmd_2", "cmd_3"));
    }

    private SessionMessageRelay relay() {
        var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(4);
        pools.add(pool);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.runMessageOperation(anyString(), anyString(), anyMap())).thenAnswer(call -> {
            Map<String, Object> operation = call.getArgument(2);
            if ("execute".equals(operation.get("kind"))) {
                executed.computeIfAbsent((String) operation.get("senderSessionId"),
                        sender -> new CopyOnWriteArrayList<>()).add((String) operation.get("commandId"));
                hold.await();
                // Long enough for both instances to scan again meanwhile.
                Thread.sleep(100);
                return Map.of("reply", Map.of("status", "answered"));
            }
            // The sender's journal moves with each step, as its Harness commits it.
            jdbc.update("UPDATE ma_session_record SET delivery_state = ? WHERE tenant_id = ? AND session_id = ?"
                            + " AND domain = 'session_command' AND record_id = ?",
                    "handover".equals(operation.get("kind")) ? "accepting" : "consumed", TENANT,
                    call.getArgument(1), operation.get("commandId"));
            return Map.of();
        });
        var relay = new SessionMessageRelay(new JdbcSessionMessageRelayStore(jdbc),
                new JdbcChildResultRelayStore(jdbc), harness, new ObjectMapper(), pool,
                System::currentTimeMillis, 100);
        relays.add(relay);
        return relay;
    }

    private void session(String session, String parent) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                        + " parent_session_id, root_session_id, parent_child_run_id, child_depth)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 0, 0, ?, ?, ?, ?)",
                TENANT, session, parent, parent, parent == null ? null : "run", parent == null ? null : 1);
    }

    private void command(String sender, String id, int sequence) {
        resource(sender, id, "{\"route\":\"to_parent\",\"childRunId\":\"run\",\"kind\":\"board_read\","
                + "\"argsRef\":{\"resourceId\":\"args\"},\"argsDigest\":\"digest\"}");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                        + " record_resource_id, delivery_state, gmt_create, first_sequence)"
                        + " VALUES (?, 'workspace', ?, 'session_command', ?, 1, ?, 'planned', ?, ?)",
                TENANT, sender, id, id, sequence, sequence);
    }

    private void resource(String session, String id, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                        + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create)"
                        + " VALUES (?, 'workspace', ?, ?, 'managed-message', 1, ?, ?, 'MYSQL_INLINE', ?, 'command',"
                        + " 'REFERENCED', 0)",
                TENANT, session, id, bytes.length, "a".repeat(64), bytes);
    }
}
