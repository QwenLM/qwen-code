package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class ManagedLocalWorkspaceSessionsMySqlIT extends ManagedLocalWorkspaceSessionsTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Test
    void onlyOneCommitCanConsumeTheSameVersion() throws Exception {
        String version = startChat();
        var barrier = new CyclicBarrier(2);
        try (var executor = Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("chat-commit-", 0).factory())) {
            var results = List.of(1, 2).stream().map(index -> executor.submit(() -> {
                barrier.await(5, TimeUnit.SECONDS);
                return tryCommit(version);
            })).toList();
            assertThat(List.of(results.getFirst().get(10, TimeUnit.SECONDS), results.getLast().get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(200, 409);
        }
    }

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }
}
