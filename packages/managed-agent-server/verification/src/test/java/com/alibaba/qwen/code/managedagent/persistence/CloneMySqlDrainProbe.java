package com.alibaba.qwen.code.managedagent.persistence;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.UUID;

public final class CloneMySqlDrainProbe {
    private CloneMySqlDrainProbe() {}

    public static void main(String[] args) {
        String report;
        try {
            String database = required("D64_DATABASE");
            int port = Integer.parseInt(required("D64_PORT"));
            if (!database.matches("[a-zA-Z0-9_]{1,64}") || port < 1 || port > 65535) {
                throw new IllegalArgumentException();
            }
            String url = "jdbc:mysql://localhost:" + port + "/" + database
                    + "?sslMode=VERIFY_IDENTITY&connectTimeout=3000&socketTimeout=5000&enableQueryTimeouts=false";
            try (Connection connection = DriverManager.getConnection(url, required("D64_OBSERVER"), required("D64_PASSWORD"))) {
                report = observe(connection, required("D64_SERVER_UUID"), database, required("D64_OLD_USER"));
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

    static String observe(Connection connection, String server, String database, String oldUser) throws SQLException {
        try (Statement query = connection.createStatement()) {
            long id = identity(query, server, database);
            String account;
            try (var login = connection.prepareStatement("""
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
                    account = total == 0 ? "MISSING" : locked == total ? "ALL_LOCKED" : "NOT_ALL_LOCKED";
                    checkWarnings(login, rows);
                }
            }
            boolean sessions = present(query, "SELECT 1 FROM performance_schema.threads WHERE TYPE='FOREGROUND' "
                    + "AND NOT (PROCESSLIST_ID <=> CONNECTION_ID()) LIMIT 1");
            boolean transactions = present(query, "SELECT 1 FROM information_schema.innodb_trx LIMIT 1");
            boolean locks = present(query, "SELECT 1 FROM performance_schema.data_locks LIMIT 1");
            boolean xa = present(query, "XA RECOVER");
            require(identity(query, server, database) == id && connection.getWarnings() == null);
            return "HOLD account=" + account + " observed: sessions=" + sessions + " transactions=" + transactions
                    + " locks=" + locks + " xa=" + xa;
        }
    }

    private static long identity(Statement query, String server, String database) throws SQLException {
        try (ResultSet rows = query.executeQuery("""
                SELECT @@server_uuid, DATABASE(), CONNECTION_ID()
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
            long id = rows.getLong(3);
            require(id > 0 && !rows.next());
            checkWarnings(query, rows);
            return id;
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
