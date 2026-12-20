package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.IntFunction;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * ACP WebSocket tickets under real InnoDB, where multiple control-plane
 * replicas share one database: concurrent upgrades offering the same ticket
 * must admit exactly one connection, and concurrent issuers sweeping expired
 * rows through the expiry index must never deadlock.
 */
class AcpTicketStoreMySqlIT {
    private static final int THREADS = 12;

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
    }

    @AfterEach
    void cleanUp() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    @Timeout(60)
    void aTicketOfferedToManyInstancesAdmitsOneUpgrade() throws Exception {
        String ticket = new AcpTicketStore(jdbc).issue("tenant-1", "actor-1");
        List<Object> results = race(i -> new AcpTicketStore(jdbc).consume(ticket));
        assertThat(results).filteredOn(result -> result instanceof AcpTicketStore.Admission)
                .containsExactly(new AcpTicketStore.Admission("tenant-1", "actor-1"));
        assertThat(results).filteredOn(result -> result instanceof Throwable).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_ticket", Long.class))
                .isZero();
    }

    @Test
    @Timeout(60)
    void concurrentIssuersSweepWithoutDeadlock() throws Exception {
        AcpTicketStore seed = new AcpTicketStore(jdbc);
        for (int i = 0; i < THREADS; i++) {
            seed.issue("tenant-1", "seed-actor-" + i);
        }
        jdbc.update("UPDATE ma_acp_ticket SET expires_at = 1");
        List<Object> results = race(i -> new AcpTicketStore(jdbc).issue("tenant-1", "actor-" + i));
        assertThat(results).filteredOn(result -> result instanceof Throwable).isEmpty();
        assertThat(new HashSet<>(results)).hasSize(THREADS);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_ticket"
                + " WHERE expires_at > 1", Long.class)).isEqualTo((long) THREADS);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_ticket"
                + " WHERE expires_at = 1", Long.class)).isZero();
    }

    private static List<Object> race(IntFunction<Object> work) throws InterruptedException {
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(THREADS);
        List<Object> results = Collections.synchronizedList(new ArrayList<>());
        for (int i = 0; i < THREADS; i++) {
            int index = i;
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    Object result = work.apply(index);
                    results.add(result == null ? "refused" : result);
                } catch (Throwable error) {
                    results.add(error);
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(45, TimeUnit.SECONDS)).isTrue();
        return List.copyOf(results);
    }
}
