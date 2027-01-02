package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import org.junit.jupiter.api.extension.AfterAllCallback;
import org.junit.jupiter.api.extension.AfterEachCallback;
import org.junit.jupiter.api.extension.BeforeEachCallback;
import org.junit.jupiter.api.extension.ExtensionContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;

/** Class-local schema for serial inherited tests. MySQL-specific methods own a fresh database. */
public final class ManagedSchemaMySqlDatabase implements BeforeEachCallback, AfterEachCallback, AfterAllCallback {
    private final String url = System.getProperty("mysql.url");
    private final String password = System.getProperty("mysql.password", "");
    private final String user;
    private final JdbcTemplate admin;
    private final String defaults;
    private String shared;
    private String perTest;
    private DriverManagerDataSource current;

    public ManagedSchemaMySqlDatabase() {
        this(" CHARACTER SET utf8mb4 COLLATE utf8mb4_bin", System.getProperty("mysql.user"));
    }

    public static ManagedSchemaMySqlDatabase serverDefaults() {
        return new ManagedSchemaMySqlDatabase("", System.getProperty("mysql.user", "root"));
    }

    private ManagedSchemaMySqlDatabase(String defaults, String user) {
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?") || user == null) {
            throw new IllegalArgumentException("A MySQL test database URL and user are required");
        }
        this.user = user;
        this.defaults = defaults;
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
    }

    @Override
    public void beforeEach(ExtensionContext context) {
        if (context.getRequiredTestMethod().getDeclaringClass() == context.getRequiredTestClass()) {
            perTest = createDatabase();
        }
    }

    /** For fixtures that perform their own schema initialization or wrap the source first. */
    public DriverManagerDataSource source() {
        return open(false);
    }

    public DriverManagerDataSource initializedSource() {
        return open(true);
    }

    // The drain fixture requests its source in the test constructor, before beforeEach.
    private DriverManagerDataSource open(boolean initialize) {
        if (current != null) {
            return current;
        }
        if (perTest == null && shared != null) {
            var source = dataSource(shared);
            var jdbc = new JdbcTemplate(source);
            var cleanup = new TransactionTemplate(new DataSourceTransactionManager(source));
            cleanup.executeWithoutResult(ignored -> {
                jdbc.batchUpdate(ManagedSchemaContract.TABLES.stream()
                        .filter(table -> !"ma_clone_gate".equals(table))
                        .map(table -> "DELETE FROM `" + shared + "`.`" + table + "`").toArray(String[]::new));
                jdbc.update("UPDATE `" + shared + "`.`ma_clone_gate`"
                        + " SET generation=0, approved_digest=NULL WHERE domain_id=1");
            });
            current = source;
        } else {
            boolean reuse = perTest == null;
            String name = reuse ? createDatabase() : perTest;
            var source = dataSource(name);
            try {
                if (initialize) {
                    ManagedSchema.initialize(source);
                }
            } catch (RuntimeException failure) {
                if (reuse) {
                    admin.execute("DROP DATABASE " + name);
                }
                throw failure;
            }
            if (reuse) {
                shared = name;
            }
            current = source;
        }
        return current;
    }

    private String createDatabase() {
        String name = "ma_test_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + name + defaults);
        return name;
    }

    private DriverManagerDataSource dataSource(String name) {
        return new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + name), user, password);
    }

    @Override
    public void afterEach(ExtensionContext context) {
        current = null;
        if (perTest != null) {
            String name = perTest;
            perTest = null;
            admin.execute("DROP DATABASE " + name);
        }
    }

    @Override
    public void afterAll(ExtensionContext context) {
        if (shared != null) {
            admin.execute("DROP DATABASE " + shared);
            shared = null;
        }
    }
}
