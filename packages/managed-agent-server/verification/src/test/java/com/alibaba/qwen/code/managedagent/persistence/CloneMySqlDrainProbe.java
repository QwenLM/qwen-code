package com.alibaba.qwen.code.managedagent.persistence;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.UUID;

public final class CloneMySqlDrainProbe {
    private CloneMySqlDrainProbe() {}

    record Identity(long connection, long generation, long modified) {}

    record Signals(boolean sessions, boolean transactions, boolean locks, boolean xa) {}

    record Sample(Identity identity, String account, Signals signals) {}

    public static void main(String[] args) {
        String report;
        try {
            String database = required("D64_DATABASE");
            String observer = required("D64_OBSERVER");
            String password = required("D64_PASSWORD");
            int port = Integer.parseInt(required("D64_PORT"));
            if (!database.matches("[a-zA-Z0-9_]{1,64}") || port < 1 || port > 65535) {
                throw new IllegalArgumentException();
            }
            String url = "jdbc:mysql://localhost:" + port + "/" + database
                    + "?sslMode=VERIFY_IDENTITY&connectTimeout=3000&socketTimeout=5000&enableQueryTimeouts=false";
            try (Connection connection = DriverManager.getConnection(url, observer, password);
                    Connection sentinel = DriverManager.getConnection(url, observer, password)) {
                report = observe(connection, sentinel, required("D64_SERVER_UUID"), database, required("D64_OLD_USER"));
            }
        } catch (SQLException | RuntimeException failure) {
            report = "HOLD UNKNOWN";
        }
        System.out.println(report);
        System.exit(2);
    }

    private static String required(String key) {
        String value = System.getenv(key);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException();
        }
        return value;
    }

    static String observe(Connection connection, Connection sentinel, String server, String database, String oldUser)
            throws SQLException {
        try (Statement query = connection.createStatement()) {
            long sentinelId = sentinelId(sentinel);
            require(visible(connection, sentinelId) && xaAdmin(query));
            Sample sample = sample(query, connection, server, database, oldUser, sentinelId);
            require(sentinelId != sample.identity().connection()
                    && sample.equals(sample(query, connection, server, database, oldUser, sentinelId))
                    && xaAdmin(query) && connection.getWarnings() == null);
            Signals signals = sample.signals();
            return "HOLD account=" + sample.account() + " observed: sessions=" + signals.sessions() + " transactions="
                    + signals.transactions() + " locks=" + signals.locks() + " xa=" + signals.xa();
        }
    }

    private static Sample sample(Statement query, Connection connection, String server, String database,
            String oldUser, long sentinel) throws SQLException {
        Identity identity = identity(query, server, database);
        return new Sample(identity, account(connection, oldUser), signals(query, identity.connection(), sentinel));
    }

    private static long sentinelId(Connection sentinel) throws SQLException {
        try (Statement query = sentinel.createStatement();
                ResultSet rows = query.executeQuery("SELECT CONNECTION_ID()")) {
            require(rows.next());
            long id = rows.getLong(1);
            require(id > 0 && !rows.wasNull() && !rows.next());
            checkWarnings(query, rows);
            return id;
        }
    }

    private static boolean visible(Connection connection, long sentinel) throws SQLException {
        try (Statement query = connection.createStatement();
                ResultSet rows = query.executeQuery("SELECT COUNT(*) FROM performance_schema.threads "
                        + "WHERE TYPE='FOREGROUND' AND PROCESSLIST_ID=" + sentinel)) {
            require(rows.next());
            boolean seen = rows.getLong(1) == 1 && !rows.wasNull() && !rows.next();
            checkWarnings(query, rows);
            return seen;
        }
    }

    private static boolean xaAdmin(Statement query) throws SQLException {
        require(query.execute("SHOW GRANTS"));
        try (ResultSet rows = query.getResultSet()) {
            boolean granted = false;
            while (rows.next()) {
                String grant = rows.getString(1);
                require(grant != null);
                granted |= global(grant, "XA_RECOVER_ADMIN");
            }
            checkWarnings(query, rows);
            return granted;
        }
    }

    private static boolean global(String grant, String privilege) {
        int object = grant.startsWith("GRANT ") ? grant.indexOf(" ON *.* ") : -1;
        int to = object < 0 ? -1 : grant.indexOf(" TO ", object);
        if (object < 0 || to < 0) {
            return false;
        }
        for (String listed : grant.substring("GRANT ".length(), object).split(",")) {
            if (listed.trim().equals(privilege)) {
                return true;
            }
        }
        return false;
    }

    private static String account(Connection connection, String oldUser) throws SQLException {
        try (PreparedStatement login = connection.prepareStatement("""
                SELECT COUNT(*), COUNT(CASE WHEN account_locked = 'Y' THEN 1 END)
                FROM mysql.user WHERE CAST(User AS BINARY) = CAST(? AS BINARY)
                """)) {
            login.setString(1, oldUser);
            try (ResultSet rows = login.executeQuery()) {
                require(rows.next());
                long total = rows.getLong(1);
                require(!rows.wasNull() && total >= 0);
                long locked = rows.getLong(2);
                require(!rows.wasNull() && locked >= 0 && locked <= total && !rows.next());
                checkWarnings(login, rows);
                return total == 0 ? "MISSING" : locked == total ? "ALL_LOCKED" : "NOT_ALL_LOCKED";
            }
        }
    }

    private static Signals signals(Statement query, long connection, long sentinel) throws SQLException {
        return new Signals(
                hasOtherSessions(query, connection, sentinel),
                present(query, "SELECT 1 FROM information_schema.innodb_trx LIMIT 1"),
                present(query, "SELECT 1 FROM performance_schema.data_locks LIMIT 1"),
                present(query, "XA RECOVER"));
    }

    static boolean hasOtherSessions(Statement query, long connection, long sentinel) throws SQLException {
        return present(query, """
                SELECT 1 FROM performance_schema.threads
                WHERE TYPE='FOREGROUND' AND PROCESSLIST_ID NOT IN (%s, %s)
                  AND NAME NOT IN ('thread/sql/event_scheduler', 'thread/sql/compress_gtid_table')
                LIMIT 1
                """.formatted(connection, sentinel));
    }

    private static Identity identity(Statement query, String server, String database) throws SQLException {
        try (ResultSet rows = query.executeQuery("""
                SELECT @@server_uuid, DATABASE(), CONNECTION_ID(), generation, gmt_modified
                FROM ma_clone_gate WHERE domain_id=1 AND approved_digest IS NULL
                  AND VERSION() LIKE '8.4.%' AND @@performance_schema=1
                  AND @@global.transaction_isolation='READ-COMMITTED'
                  AND @@session.transaction_isolation='READ-COMMITTED' AND @@autocommit=1
                  AND (SELECT COUNT(*) FROM performance_schema.threads
                       WHERE TYPE='FOREGROUND' AND PROCESSLIST_ID=CONNECTION_ID())=1
                  AND (SELECT VARIABLE_VALUE FROM performance_schema.global_status
                       WHERE VARIABLE_NAME='Performance_schema_thread_instances_lost')='0'
                """)) {
            require(rows.next() && UUID.fromString(server).toString().equals(server) && server.equals(rows.getString(1))
                    && database.equals(rows.getString(2)));
            long connection = rows.getLong(3);
            require(!rows.wasNull() && connection > 0);
            long generation = rows.getLong(4);
            require(!rows.wasNull() && generation >= 0);
            long modified = rows.getLong(5);
            require(!rows.wasNull() && modified > 0 && !rows.next());
            checkWarnings(query, rows);
            return new Identity(connection, generation, modified);
        }
    }

    private static boolean present(Statement query, String sql) throws SQLException {
        require(query.execute(sql));
        try (ResultSet rows = query.getResultSet()) {
            boolean result = rows.next();
            checkWarnings(query, rows);
            return result;
        }
    }

    private static void checkWarnings(Statement query, ResultSet rows) throws SQLException {
        require(rows.getWarnings() == null && query.getWarnings() == null);
    }

    private static void require(boolean observed) throws SQLException {
        if (!observed) {
            throw new SQLException("Incomplete MySQL observation");
        }
    }
}
