package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

/** Runs the boot-bounded liveness cases against the real canonical MySQL schema. */
@Execution(ExecutionMode.SAME_THREAD)
public class HeadLivenessMySqlIT extends HeadLivenessTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource source() {
        return database.initializedSource();
    }
}
