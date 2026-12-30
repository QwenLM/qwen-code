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

import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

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
}
