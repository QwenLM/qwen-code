package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedWorkspaceOrderStoreMySqlIT extends ManagedWorkspaceOrderStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        DataSource source = database.source();
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        ManagedSchema.validate(source);
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(31);
        return source;
    }

    @AfterEach
    void tearDownDatabase() {
        if (database != null) {
            database.close();
            database = null;
        }
    }
}
