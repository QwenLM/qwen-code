package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CloneOwnershipTest {
    private static final String DIGEST = "a".repeat(64);

    @Test
    void coldOwnership() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:clone-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        verifyOwnership(source);
    }

    static void verifyOwnership(DataSource source) throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var first = new CloneOwnership(jdbc, manager);
        assertThat(first.consume(5, "A", DIGEST)).isFalse();
        approve(jdbc, 0, 5, "A");
        assertThat(first.consume(6, "A", DIGEST)).isFalse();
        assertThat(first.consume(5, "B", DIGEST)).isFalse();
        assertThat(first.consume(5, "A", "b".repeat(64))).isFalse();
        new TransactionTemplate(manager).executeWithoutResult(status ->
                assertThat(first.consume(5, "A", DIGEST)).isFalse());

        var start = new CyclicBarrier(2);
        Callable<Boolean> attempt = () -> {
            var owner = new CloneOwnership(new ManagedSchemaJdbcTemplate(source),
                    new DataSourceTransactionManager(source));
            start.await(5, TimeUnit.SECONDS);
            return owner.consume(5, "A", DIGEST);
        };
        try (var pool = Executors.newFixedThreadPool(2, Thread.ofPlatform().name("clone-claim-", 0).factory())) {
            var one = pool.submit(attempt);
            var two = pool.submit(attempt);
            assertThat(one.get(10, TimeUnit.SECONDS)).isNotEqualTo(two.get(10, TimeUnit.SECONDS));
        }
        var restart = new CloneOwnership(new ManagedSchemaJdbcTemplate(source), new DataSourceTransactionManager(source));
        assertThat(jdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate", String.class)).isNull();
        assertThat(restart.consume(5, "A", DIGEST)).isFalse();
        assertThat(restart.consume(6, "B", DIGEST)).isFalse();
        approve(jdbc, 5, 4, "B");
        assertThat(restart.consume(4, "B", DIGEST)).isFalse();
        approve(jdbc, 5, 5, "B");
        assertThat(restart.consume(5, "B", DIGEST)).isFalse();
        approve(jdbc, 0, 6, "B");
        assertThat(restart.consume(6, "B", DIGEST)).isFalse();
        approve(jdbc, 5, 6, "B");
        assertThat(restart.consume(6, "B", DIGEST)).isTrue();
        approve(jdbc, 6, 7, "A");
        assertThat(restart.consume(7, "A", DIGEST)).isFalse();
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(6L);
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim ORDER BY generation", Long.class))
                .containsExactly(5L, 6L);
        var previous = new CloneColdDrain.Claim(6, "B", DIGEST);
        var drain = new CloneColdDrain(jdbc, manager);
        assertThat(drain.acquire(new CloneColdDrain.Clearance(previous,
                new CloneColdDrain.Claim(8, "C", DIGEST), "t", "a", Map.of()))).isFalse();
        jdbc.update("UPDATE ma_clone_gate SET approved_digest=NULL");
        var race = new CyclicBarrier(2);
        boolean raceOne, raceTwo;
        try (var pool = Executors.newFixedThreadPool(2, Thread.ofPlatform().name("clone-drain-", 0).factory())) {
            var one = pool.submit(() -> compete(source, previous, race, 8));
            var two = pool.submit(() -> compete(source, previous, race, 9));
            raceOne = one.get(10, TimeUnit.SECONDS);
            raceTwo = two.get(10, TimeUnit.SECONDS);
        }
        assertThat(raceOne).isNotEqualTo(raceTwo);
        long winner = raceOne ? 8L : 9L;
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(winner);
        assertThat(jdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate", String.class)).isNull();
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim ORDER BY generation", Long.class))
                .containsExactly(5L, 6L, winner);
        jdbc.update("UPDATE ma_clone_gate SET generation=5");
        approve(jdbc, 5, 7, "C");
        assertThat(restart.consume(7, "C", DIGEST)).isFalse();
        jdbc.update("DELETE FROM ma_clone_gate");
        ManagedSchema.initialize(source);
        assertThatThrownBy(() -> restart.consume(7, "C", DIGEST)).isInstanceOf(EmptyResultDataAccessException.class);
    }

    private static boolean compete(DataSource source, CloneColdDrain.Claim previous, CyclicBarrier race, long generation)
            throws Exception {
        var drain = new CloneColdDrain(new ManagedSchemaJdbcTemplate(source), new DataSourceTransactionManager(source));
        var next = new CloneColdDrain.Claim(generation, "instance-" + generation, DIGEST);
        race.await(5, TimeUnit.SECONDS);
        return drain.acquire(new CloneColdDrain.Clearance(previous, next, "t", "a", Map.of()));
    }

    private static void approve(ManagedSchemaJdbcTemplate jdbc, long previous, long generation, String instance) {
        assertThat(jdbc.update("UPDATE ma_clone_gate SET approved_digest=? WHERE domain_id=1",
                CloneOwnership.approval(previous, generation, instance, DIGEST))).isEqualTo(1);
    }
}
