package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.lang.ref.WeakReference;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.Collections;
import java.util.Map;
import java.util.WeakHashMap;

/**
 * Shared SQL row-lock clauses with cached H2 detection.
 *
 * <p>H2 has no {@code FOR SHARE} syntax, so shared-lock reads fall back to {@code FOR UPDATE} on H2
 * while using {@code FOR SHARE} on MySQL.
 */
public final class JdbcLockClauses {
    public enum LockMode {
        NONE,
        SHARE,
        UPDATE
    }

    private record LastDataSource(WeakReference<DataSource> source, boolean h2) {
    }

    private static final Map<DataSource, Boolean> H2_BY_DATA_SOURCE =
            Collections.synchronizedMap(new WeakHashMap<>());
    private static volatile LastDataSource last;

    private JdbcLockClauses() {
    }

    public static boolean isH2(Connection connection) throws SQLException {
        return "H2".equals(connection.getMetaData().getDatabaseProductName());
    }

    public static boolean isH2(JdbcTemplate jdbc) {
        DataSource source = jdbc.getDataSource();
        if (source != null) {
            LastDataSource fast = last;
            if (fast != null && fast.source().get() == source) {
                return fast.h2();
            }
            Boolean cached = H2_BY_DATA_SOURCE.get(source);
            if (cached != null) {
                last = new LastDataSource(new WeakReference<>(source), cached);
                return cached;
            }
        }
        Boolean h2 = jdbc.execute((ConnectionCallback<Boolean>) connection -> {
            boolean detected = isH2(connection);
            if (source != null) {
                H2_BY_DATA_SOURCE.put(source, detected);
                last = new LastDataSource(new WeakReference<>(source), detected);
            }
            return detected;
        });
        return Boolean.TRUE.equals(h2);
    }

    public static String share(JdbcTemplate jdbc) {
        return isH2(jdbc) ? " FOR UPDATE" : " FOR SHARE";
    }

    public static String share(Connection connection) throws SQLException {
        return isH2(connection) ? " FOR UPDATE" : " FOR SHARE";
    }

    public static String clause(JdbcTemplate jdbc, LockMode mode) {
        return switch (mode) {
            case NONE -> "";
            case SHARE -> share(jdbc);
            case UPDATE -> " FOR UPDATE";
        };
    }

    public static String clause(Connection connection, LockMode mode) throws SQLException {
        return switch (mode) {
            case NONE -> "";
            case SHARE -> share(connection);
            case UPDATE -> " FOR UPDATE";
        };
    }
}
