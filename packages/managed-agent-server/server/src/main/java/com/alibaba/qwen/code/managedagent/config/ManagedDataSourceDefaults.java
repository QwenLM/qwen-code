package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.List;

/**
 * The MySQL defaults every managed pool and standalone preflight connection
 * applies once its URL and credentials are bound: strict session mode,
 * {@code READ COMMITTED} session isolation, and the Connector/J statement
 * cache. Schema admission requires both strict mode and {@code READ COMMITTED},
 * so applying them here keeps the standalone, embedded, maintenance and
 * preflight connections uniform instead of leaving each caller to configure them.
 */
public final class ManagedDataSourceDefaults {
    private static final String INIT_STRICT_SQL_MODE = "SET SESSION sql_mode ="
            + " CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES')";
    private static final String INIT_READ_COMMITTED =
            "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED";

    private ManagedDataSourceDefaults() {
    }

    /** Call after the pool's URL and connection properties are bound. */
    public static void applyMySqlDefaults(DruidDataSource source) {
        if (isMySqlFamily(source.getUrl())) {
            source.setConnectionInitSqls(List.of(INIT_STRICT_SQL_MODE, INIT_READ_COMMITTED));
            if (source.getConnectTimeout() <= 0) {
                source.setConnectTimeout(5_000);
            }
            if (source.getSocketTimeout() <= 0) {
                source.setSocketTimeout(30_000);
            }
            if (source.getValidationQueryTimeout() <= 0) {
                source.setValidationQueryTimeout(3);
            }
        }
        MySqlStatementCache.fillDefaults(source);
    }

    /** Applies the same session defaults to a direct JDBC connection. */
    public static void applyMySqlSessionDefaults(Connection connection, String url)
            throws SQLException {
        if (!isMySqlFamily(url)) {
            return;
        }
        try (Statement statement = connection.createStatement()) {
            statement.execute(INIT_STRICT_SQL_MODE);
            statement.execute(INIT_READ_COMMITTED);
        }
    }

    private static boolean isMySqlFamily(String url) {
        return url != null
                && (url.startsWith("jdbc:mysql:")
                        || url.startsWith("jdbc:mysql+srv:")
                        || url.startsWith("jdbc:mariadb:"));
    }
}
