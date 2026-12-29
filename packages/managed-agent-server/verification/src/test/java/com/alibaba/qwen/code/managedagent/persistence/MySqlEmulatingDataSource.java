package com.alibaba.qwen.code.managedagent.persistence;

import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Reports MySQL metadata while delegating execution to H2; rewrites FOR SHARE for H2. */
final class MySqlEmulatingDataSource extends DelegatingDataSource {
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
