package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.transaction.TransactionSystemException;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CloneOwnershipBoundaryTest {
    private static final String DIGEST = "a".repeat(64);

    @Test
    void inputBoundaries() throws Exception {
        checkInputBoundaries(h2Source());
    }

    @Test
    void gateUpdateRollback() throws Exception {
        checkGateUpdateRollback(h2Source());
    }

    @Test
    void lostCommitReply() throws Exception {
        checkLostCommitReply(h2Source());
    }

    @Test
    void flywayUpgrade() throws Exception {
        checkFlywayUpgrade(h2Source());
    }

    @Test
    void freshSeedWithManualCommit() throws SQLException {
        checkFreshSeedWithManualCommit(h2Source());
    }

    static void checkFreshSeedWithManualCommit(DataSource source) throws SQLException {
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            ManagedSchema.initialize(new SingleConnectionDataSource(connection, true));
        }

        var jdbc = new JdbcTemplate(source);
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_gate"
                + " WHERE domain_id=1 AND approved_digest IS NULL", Long.class)).containsExactly(0L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isZero();
    }

    static void checkInputBoundaries(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var owner = new CloneOwnership(jdbc, new DataSourceTransactionManager(source));
        assertThat(owner.consume(0, "zero", DIGEST)).isFalse();
        assertThat(owner.consume(-1, "negative", DIGEST)).isFalse();
        assertThat(owner.consume(1, " ", DIGEST)).isFalse();
        assertThat(owner.consume(1, null, DIGEST)).isFalse();
        assertThat(owner.consume(1, "汉".repeat(100), DIGEST)).isFalse();
        assertThat(owner.consume(1, "lower", DIGEST.toUpperCase())).isFalse();
        assertThatThrownBy(() -> owner.consume(1, "\uD800", DIGEST))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate WHERE domain_id=1", Long.class))
                .isEqualTo(0L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isZero();

        approve(jdbc, 0, 2, "é".repeat(128));
        String multi = "é".repeat(128);
        assertThat(multi.length()).isEqualTo(128);
        assertThat(multi.getBytes(StandardCharsets.UTF_8).length).isEqualTo(256);
        assertThat(owner.consume(2, multi, DIGEST)).isTrue();
        assertThat(jdbc.queryForObject("SELECT instance_id FROM ma_clone_claim WHERE generation=2", byte[].class))
                .isEqualTo(multi.getBytes(StandardCharsets.UTF_8));

        long max = Long.MAX_VALUE;
        approve(jdbc, 2, max, "max-generation");
        assertThat(owner.consume(max, "max-generation", DIGEST)).isTrue();
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate WHERE domain_id=1", Long.class))
                .isEqualTo(max);
        assertThatThrownBy(() -> jdbc.update("INSERT INTO ma_clone_gate (domain_id, generation, gmt_create,"
                + " gmt_modified) VALUES (2, 0, 1, 1)")).isInstanceOf(DataAccessException.class);
        assertThatThrownBy(() -> jdbc.update("UPDATE ma_clone_gate SET domain_id=2 WHERE domain_id=1"))
                .isInstanceOf(DataAccessException.class);
    }

    static void checkGateUpdateRollback(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        var cleanJdbc = new ManagedSchemaJdbcTemplate(source);
        String permit = CloneOwnership.approval(0, 4, "rollback-instance", DIGEST);
        cleanJdbc.update("UPDATE ma_clone_gate SET approved_digest=? WHERE domain_id=1", permit);

        var wrapped = wrap(source, true, false);
        var failing = new CloneOwnership(new ManagedSchemaJdbcTemplate(wrapped),
                new DataSourceTransactionManager(wrapped));
        assertThatThrownBy(() -> failing.consume(4, "rollback-instance", DIGEST))
                .isInstanceOf(DataAccessException.class);
        assertThat(cleanJdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isZero();
        assertThat(cleanJdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate WHERE domain_id=1",
                String.class)).isEqualTo(permit);
        assertThat(cleanJdbc.queryForObject("SELECT generation FROM ma_clone_gate WHERE domain_id=1",
                Long.class)).isEqualTo(0L);

        var clean = new CloneOwnership(cleanJdbc, new DataSourceTransactionManager(source));
        assertThat(clean.consume(4, "rollback-instance", DIGEST)).isTrue();
    }

    static void checkLostCommitReply(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        var cleanJdbc = new ManagedSchemaJdbcTemplate(source);
        approve(cleanJdbc, 0, 5, "lost-reply-instance");

        var wrapped = wrap(source, false, true);
        var losing = new CloneOwnership(new ManagedSchemaJdbcTemplate(wrapped),
                new DataSourceTransactionManager(wrapped));
        assertThatThrownBy(() -> losing.consume(5, "lost-reply-instance", DIGEST))
                .isInstanceOf(TransactionSystemException.class);

        assertThat(cleanJdbc.queryForObject("SELECT generation FROM ma_clone_gate WHERE domain_id=1",
                Long.class)).isEqualTo(5L);
        assertThat(cleanJdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate WHERE domain_id=1",
                String.class)).isNull();
        assertThat(cleanJdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim WHERE generation=5",
                Long.class)).isEqualTo(1L);
        var clean = new CloneOwnership(cleanJdbc, new DataSourceTransactionManager(source));
        assertThat(clean.consume(5, "lost-reply-instance", DIGEST)).isFalse();
    }

    static void checkFlywayUpgrade(DataSource source) throws Exception {
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).target("23").load()
                .migrate();
        var jdbc = new JdbcTemplate(source);
        insertImportRows(jdbc, "before");
        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(28);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind='SESSION_IMPORT'",
                Integer.class)).isEqualTo(1);
        insertImportRows(jdbc, "after");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind='SESSION_IMPORT'",
                Integer.class)).isEqualTo(2);

        var ownershipJdbc = new ManagedSchemaJdbcTemplate(source);
        approve(ownershipJdbc, 0, 7, "flyway-instance");
        var owner = new CloneOwnership(ownershipJdbc, new DataSourceTransactionManager(source));
        assertThat(owner.consume(7, "flyway-instance", DIGEST)).isTrue();
        assertThat(owner.consume(7, "flyway-instance", DIGEST)).isFalse();
    }

    private static void insertImportRows(JdbcTemplate jdbc, String suffix) {
        jdbc.update("INSERT INTO ma_operation (operation_ref,scope_kind,scope_id,operation_id,operation_kind,"
                        + "tenant_id,target_kind,target_id,request_digest,request_json,state,phase,"
                        + "gmt_create,gmt_modified) VALUES (?,'SESSION','scope',?,'SESSION_IMPORT','tenant',"
                        + "'TURN','target','digest','{}','PENDING','ADMITTED',1,1)",
                ManagedSchemaKeys.key("operation-ref-" + suffix), "operation-" + suffix);
        jdbc.update("INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref,"
                        + " scope_id, idempotency_key, idempotency_digest, request_digest, state, result_json,"
                        + " gmt_create, gmt_modified) VALUES (?,'SESSION_IMPORT','tenant','ACTOR',?,'actor',?,"
                        + "?, 'digest', 'PENDING', '{}', 1, 1)",
                ManagedSchemaKeys.key("receipt-key-" + suffix),
                ManagedIdentityRefs.receiptScopeRef("tenant", "actor"),
                "idempotency-" + suffix, ManagedSchemaKeys.key("receipt-digest-" + suffix));
    }

    private static DataSource h2Source() {
        return new DriverManagerDataSource("jdbc:h2:mem:clone-boundary-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
    }

    private static void approve(ManagedSchemaJdbcTemplate jdbc, long previous, long generation, String instance) {
        assertThat(jdbc.update("UPDATE ma_clone_gate SET approved_digest=? WHERE domain_id=1",
                CloneOwnership.approval(previous, generation, instance, DIGEST))).isEqualTo(1);
    }

    private static DataSource wrap(DataSource target, boolean failGateUpdate, boolean loseCommitReply) {
        return (DataSource) Proxy.newProxyInstance(CloneOwnershipBoundaryTest.class.getClassLoader(), new Class<?>[]{DataSource.class}, (p, method, args) -> {
            if (!method.getName().equals("getConnection")) {
                return invoke(target, method, args);
            }
            var real = (Connection) invoke(target, method, args);
            return Proxy.newProxyInstance(CloneOwnershipBoundaryTest.class.getClassLoader(), new Class<?>[]{Connection.class},
                    (cp, cm, ca) -> connectionCall(real, cm, ca, failGateUpdate, loseCommitReply));
        });
    }

    private static Object connectionCall(Connection real, Method method, Object[] args,
            boolean failGateUpdate, boolean loseCommitReply) throws Throwable {
        if (loseCommitReply && method.getName().equals("commit")) {
            invoke(real, method, args);
            throw new SQLException("simulated lost commit acknowledgement");
        }
        if (failGateUpdate && method.getName().equals("prepareStatement") && args != null
                && args[0] instanceof String sql && sql.startsWith("UPDATE ma_clone_gate SET generation=")) {
            var statement = (PreparedStatement) invoke(real, method, args);
            return Proxy.newProxyInstance(CloneOwnershipBoundaryTest.class.getClassLoader(), new Class<?>[]{PreparedStatement.class}, (sp, sm, sa) -> {
                if (sm.getName().equals("executeUpdate") && (sa == null || sa.length == 0)) {
                    throw new SQLException("injected gate update failure");
                }
                return invoke(statement, sm, sa);
            });
        }
        return invoke(real, method, args);
    }

    private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }
}
