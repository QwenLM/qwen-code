package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneRestartFence.Watch;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Claim;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Clearance;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.DefaultTransactionStatus;

import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CloneRestartFenceTest {
    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void requiresFreshWatchAndExactInventoryEvenOnEmptyCatalog() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:fence-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var drain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(source));
        var boot = UUID.randomUUID();
        var binding = new Binding("tenant", "actor", "version", "a".repeat(64), Path.of("/relay"), "1:2",
                "host", boot.toString(), "instance", "b".repeat(64), 7);
        var disk = new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1", 13, UUID.randomUUID(), UUID.randomUUID(), 2);
        var inventory = new Inventory(binding, disk);
        var first = new Claim(0, null, null);
        var exact = new Clearance(first, new Claim(7, "instance", CloneInventoryDigest.of(inventory)),
                "tenant", "actor", Map.of());
        var wrong = new Clearance(first, new Claim(7, "instance", "c".repeat(64)), "tenant", "actor", Map.of());
        var closed = new AtomicInteger();
        var revoked = new AtomicInteger();
        var loss = new AtomicReference<Runnable>();
        var absent = new CloneRestartFence((i, nonce, lost) -> null, drain);
        var stale = new CloneRestartFence((i, nonce, lost) -> new Watch(UUID.randomUUID(), exact, closed::incrementAndGet), drain);
        var mismatch = new CloneRestartFence((i, nonce, lost) -> new Watch(nonce, wrong, closed::incrementAndGet), drain);
        var interrupted = new CloneRestartFence((i, nonce, lost) -> {
            lost.run();
            return new Watch(nonce, exact, closed::incrementAndGet);
        }, drain);
        assertThat(absent.acquireAfterReconciliation(inventory, revoked::incrementAndGet)).isNull();
        assertThat(stale.acquireAfterReconciliation(inventory, revoked::incrementAndGet)).isNull();
        assertThat(mismatch.acquireAfterReconciliation(inventory, revoked::incrementAndGet)).isNull();
        assertThat(interrupted.acquireAfterReconciliation(inventory, revoked::incrementAndGet)).isNull();
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim")).isEmpty();
        assertThat(closed.get()).isEqualTo(3);
        assertThat(revoked.get()).isEqualTo(4);
        var fence = new CloneRestartFence((i, nonce, lost) -> {
            loss.set(lost);
            return new Watch(nonce, exact, closed::incrementAndGet);
        }, drain);
        var handle = fence.acquireAfterReconciliation(inventory, revoked::incrementAndGet);
        assertThat(handle).isNotNull();
        loss.get().run();
        assertThat(revoked.get()).isEqualTo(5);
        handle.close();
        assertThat(closed.get()).isEqualTo(4);
        assertThat(fence.acquireAfterReconciliation(inventory, revoked::incrementAndGet)).isNull();
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim", Long.class)).containsExactly(7L);
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void closesWatchEvenWhenRevokeThrowsAndPreservesCauses() {
        var source = source();
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var drain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(source));
        var inventory = inventory(3, "next-instance");
        var first = new Claim(0, null, null);
        var exact = new Clearance(first, new Claim(3, "next-instance", CloneInventoryDigest.of(inventory)),
                "tenant", "actor", Map.of());
        var closed = new AtomicInteger();
        var fence = new CloneRestartFence((i, nonce, lost) -> new Watch(UUID.randomUUID(), exact, () -> {
            closed.incrementAndGet();
            throw new Exception("close-failed");
        }), drain);
        assertThatThrownBy(() -> fence.acquireAfterReconciliation(inventory, () -> {
            throw new IllegalStateException("revoke-failed");
        })).isInstanceOf(IllegalStateException.class).hasMessage("Clone watch closure unconfirmed")
                .satisfies(error -> {
                    assertThat(error.getCause()).hasMessage("close-failed");
                    assertThat(error.getSuppressed()).extracting(Throwable::getMessage).containsExactly("revoke-failed");
                });
        assertThat(closed.get()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isZero();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void lostDuringCommitConsumesGenerationWithoutReturningHandle() throws Exception {
        var source = source();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var once = new AtomicBoolean(true);
        var manager = new DataSourceTransactionManager(source) {
            @Override
            protected void doCommit(DefaultTransactionStatus status) {
                super.doCommit(status);
                if (once.getAndSet(false)) {
                    entered.countDown();
                    try {
                        release.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        };
        var drain = new CloneColdDrain(new ManagedSchemaJdbcTemplate(source), manager);
        var inventory = inventory(8, "instance");
        var exact = new Clearance(new Claim(0, null, null), new Claim(8, "instance", CloneInventoryDigest.of(inventory)),
                "tenant", "actor", Map.of());
        var lost = new AtomicReference<Runnable>();
        var closed = new AtomicInteger();
        var revoked = new AtomicInteger();
        var fence = new CloneRestartFence((i, nonce, callback) -> {
            lost.set(callback);
            return new Watch(nonce, exact, closed::incrementAndGet);
        }, drain);
        try (var pool = Executors.newSingleThreadExecutor(Thread.ofPlatform().factory())) {
            var result = pool.submit(() -> fence.acquireAfterReconciliation(inventory, revoked::incrementAndGet));
            try {
                assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
                lost.get().run();
            } finally {
                release.countDown();
            }
            assertThat(result.get(10, TimeUnit.SECONDS)).isNull();
        }
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isEqualTo(8L);
        assertThat(jdbc.queryForObject("SELECT approved_digest FROM ma_clone_gate", String.class)).isNull();
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim", Long.class)).containsExactly(8L);
        assertThat(closed.get()).isEqualTo(1);
        assertThat(revoked.get()).isEqualTo(1);
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void retriesFailedRevokeAndClosesWatchWhenRevokeThrowsError() {
        var source = source();
        var drain = new CloneColdDrain(new ManagedSchemaJdbcTemplate(source), new DataSourceTransactionManager(source));
        var inventory = inventory(4, "next-instance");
        var closed = new AtomicInteger();
        var attempts = new AtomicInteger();
        var transientFence = new CloneRestartFence((i, nonce, lost) -> {
            try {
                lost.run();
            } catch (RuntimeException expected) {
                // The first revoke attempt fails; cleanup retries it.
            }
            return new Watch(nonce, null, closed::incrementAndGet);
        }, drain);
        assertThat(transientFence.acquireAfterReconciliation(inventory, () -> {
            if (attempts.incrementAndGet() == 1) {
                throw new IllegalStateException("transient");
            }
        })).isNull();
        assertThat(attempts.get()).isEqualTo(2);
        assertThat(closed.get()).isEqualTo(1);

        assertThatThrownBy(() -> new CloneRestartFence((i, nonce, lost) -> new Watch(nonce, null, closed::incrementAndGet), drain)
                .acquireAfterReconciliation(inventory, () -> {
                    throw new AssertionError("revoke-error");
                })).isInstanceOf(IllegalStateException.class).hasMessage("Clone revoke failed")
                .hasCauseInstanceOf(AssertionError.class);
        assertThat(closed.get()).isEqualTo(2);
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void witnessFailureBeforeWatchCleansListenerAndStillRevokesLease() {
        var source = source();
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var drain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(source));
        var inventory = inventory(5, "next-instance");
        var listening = new AtomicBoolean(true);
        var closed = new AtomicInteger();
        var revoked = new AtomicInteger();
        var fence = new CloneRestartFence((i, nonce, lost) -> {
            try {
                if (!listening.get()) {
                    throw new AssertionError("listener already stopped");
                }
                throw new IllegalStateException("witness-timeout");
            } catch (RuntimeException failure) {
                listening.set(false);
                closed.incrementAndGet();
                throw failure;
            }
        }, drain);
        assertThatThrownBy(() -> fence.acquireAfterReconciliation(inventory, revoked::incrementAndGet))
                .isInstanceOf(IllegalStateException.class).hasMessage("witness-timeout");
        assertThat(listening.get()).isFalse();
        assertThat(closed.get()).isEqualTo(1);
        assertThat(revoked.get()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT generation FROM ma_clone_gate", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isZero();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void refusesForeignTenantClearance() {
        var source = source();
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var drain = new CloneColdDrain(jdbc, new DataSourceTransactionManager(source));
        var inventory = inventory(3, "next-instance");
        var foreign = new Clearance(new Claim(0, null, null),
                new Claim(3, "next-instance", CloneInventoryDigest.of(inventory)), "other", "actor", Map.of());
        var closed = new AtomicInteger();
        var fence = new CloneRestartFence((i, nonce, lost) -> new Watch(nonce, foreign, closed::incrementAndGet), drain);
        assertThat(fence.acquireAfterReconciliation(inventory, () -> {})).isNull();
        assertThat(closed.get()).isEqualTo(1);
        assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_claim")).isEmpty();
    }

    private static DriverManagerDataSource source() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:fence-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    private static Inventory inventory(long generation, String instance) {
        var boot = UUID.randomUUID();
        var binding = new Binding("tenant", "actor", "version", "a".repeat(64), Path.of("/relay"), "1:2",
                "host", boot.toString(), instance, "b".repeat(64), generation);
        var disk = new Expected(Path.of("/data"), 1024, boot, 11, 12, "8:1", 13, UUID.randomUUID(), UUID.randomUUID(), 2);
        return new Inventory(binding, disk);
    }
}
