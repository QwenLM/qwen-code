package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

class WorkspaceGitFenceMySqlIT extends WorkspaceGitFenceTest {
    private final IsolatedManagedSchemaMySqlTestDatabase database = new IsolatedManagedSchemaMySqlTestDatabase();

    @Override
    DataSource source() {
        ManagedSchema.initialize(database.source());
        return database.source();
    }

    @AfterEach
    void close() {
        database.close();
    }
}
