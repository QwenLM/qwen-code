package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedDataSourceSqlModeMySqlIT {
    @Test
    void initializesEveryPhysicalConnectionWithoutChangingGlobalMode() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            String base = database.url() + (database.url().contains("?") ? "&" : "?");
            String url = base
                    + "jdbcCompliantTruncation=false"
                    + "&sessionVariables=sql_mode='NO_ENGINE_SUBSTITUTION',transaction_isolation='REPEATABLE-READ'";
            String repeatableOnlyUrl = base + "sessionVariables=transaction_isolation='REPEATABLE-READ'";
            String user = System.getProperty("mysql.user");
            String password = System.getProperty("mysql.password", "");
            String globalMode;
            String globalIsolation;
            try (var raw = DriverManager.getConnection(url, user, password)) {
                globalMode = variable(raw, "GLOBAL.sql_mode");
                globalIsolation = variable(raw, "GLOBAL.transaction_isolation");
                assertEquals("NO_ENGINE_SUBSTITUTION", variable(raw, "SESSION.sql_mode"));
                assertEquals("REPEATABLE-READ", variable(raw, "SESSION.transaction_isolation"));
                assertThrows(SQLException.class, () -> ManagedSchema.requireApplicationCatalog(raw));
            }
            try (var repeatableOnly = DriverManager.getConnection(repeatableOnlyUrl, user, password)) {
                assertEquals("REPEATABLE-READ", variable(repeatableOnly, "SESSION.transaction_isolation"));
                var error = assertThrows(SQLException.class,
                        () -> ManagedSchema.requireApplicationCatalog(repeatableOnly));
                assertTrue(error.getMessage().contains("READ COMMITTED"));
            }
            var environment = new MockEnvironment()
                    .withProperty("qwen.managed-agent.datasource.url", url)
                    .withProperty("qwen.managed-agent.datasource.username", user)
                    .withProperty("qwen.managed-agent.datasource.password", password)
                    .withProperty("qwen.managed-agent.datasource.max-active", "2");
            try (DruidDataSource source = new ManagedAgentPersistenceConfiguration().managedAgentDataSource(environment)) {
                source.setTestOnBorrow(true);
                source.setMaxWait(5_000);
                ManagedSchema.initialize(source);
                ManagedSchema.validate(source);
                Set<Long> retired = initializedConnectionIds(source, globalMode, globalIsolation);
                try (var admin = database.source().getConnection(); var statement = admin.createStatement()) {
                    for (long id : retired) {
                        statement.execute("KILL CONNECTION " + id);
                    }
                }
                Set<Long> replacements = initializedConnectionIds(source, globalMode, globalIsolation);
                assertTrue(retired.stream().noneMatch(replacements::contains));
                try (var connection = source.getConnection(); var statement = connection.createStatement()) {
                    statement.execute("INSERT INTO ma_read_lease"
                            + " (lease_id, tenant_id, session_id, retirement_generation, expires_at)"
                            + " VALUES ('session-mode-probe', REPEAT('a',36), REPEAT('b',64), 7, 1)");
                    var error = assertThrows(SQLException.class, () -> statement.execute(
                            "UPDATE ma_read_lease SET retirement_generation=-1 WHERE lease_id='session-mode-probe'"));
                    assertEquals(1264, error.getErrorCode());
                    try (var rows = statement.executeQuery("SELECT retirement_generation FROM ma_read_lease")) {
                        assertTrue(rows.next());
                        assertEquals(7, rows.getLong(1));
                    }
                    assertEquals(globalMode, variable(connection, "GLOBAL.sql_mode"));
                    assertEquals(globalIsolation, variable(connection, "GLOBAL.transaction_isolation"));
                    statement.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
                    assertThrows(SQLException.class, () -> ManagedSchema.requireApplicationCatalog(connection));
                    statement.execute("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
                    ManagedSchema.requireApplicationCatalog(connection);
                    statement.execute("SET SESSION sql_mode=''");
                    assertThrows(SQLException.class, () -> ManagedSchema.requireApplicationCatalog(connection));
                }
            }
        }
    }

    private static Set<Long> initializedConnectionIds(
            DruidDataSource source, String globalMode, String globalIsolation) throws SQLException {
        var ids = new HashSet<Long>();
        try (var first = source.getConnection(); var second = source.getConnection()) {
            for (var connection : new Connection[] {first, second}) {
                ManagedSchema.requireApplicationCatalog(connection);
                String sessionMode = variable(connection, "SESSION.sql_mode");
                assertTrue(Set.of(sessionMode.split(",")).contains("STRICT_TRANS_TABLES"));
                assertTrue(Set.of(sessionMode.split(",")).contains("NO_ENGINE_SUBSTITUTION"));
                assertEquals("READ-COMMITTED", variable(connection, "SESSION.transaction_isolation"));
                assertEquals(Connection.TRANSACTION_READ_COMMITTED, connection.getTransactionIsolation());
                assertEquals(globalMode, variable(connection, "GLOBAL.sql_mode"));
                assertEquals(globalIsolation, variable(connection, "GLOBAL.transaction_isolation"));
                try (var statement = connection.createStatement(); var rows = statement.executeQuery("SELECT CONNECTION_ID()")) {
                    assertTrue(rows.next());
                    assertTrue(ids.add(rows.getLong(1)));
                }
            }
        }
        assertEquals(2, ids.size());
        assertFalse(ids.contains(0L));
        return ids;
    }

    private static String variable(Connection connection, String name) throws SQLException {
        try (var statement = connection.createStatement(); var rows = statement.executeQuery("SELECT @@" + name)) {
            assertTrue(rows.next());
            return rows.getString(1);
        }
    }
}
