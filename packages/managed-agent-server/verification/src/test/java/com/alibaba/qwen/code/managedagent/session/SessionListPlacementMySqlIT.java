package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

class SessionListPlacementMySqlIT extends SessionListPlacementTest {
    private final IsolatedManagedSchemaMySqlTestDatabase database = new IsolatedManagedSchemaMySqlTestDatabase();

    @Override
    protected DataSource dataSource() {
        return database.source();
    }

    @AfterEach
    void closeDatabase() {
        database.close();
    }
}
