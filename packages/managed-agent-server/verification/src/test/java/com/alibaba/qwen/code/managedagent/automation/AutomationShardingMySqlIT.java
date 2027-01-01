package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

class AutomationShardingMySqlIT extends AutomationShardingTest {
    private final IsolatedManagedSchemaMySqlTestDatabase database = new IsolatedManagedSchemaMySqlTestDatabase();

    @Override
    DataSource source() {
        return database.source();
    }

    @AfterEach
    void close() {
        database.close();
    }
}
