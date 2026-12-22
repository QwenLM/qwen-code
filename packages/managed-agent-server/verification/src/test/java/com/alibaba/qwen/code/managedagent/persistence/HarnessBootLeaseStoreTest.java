package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.util.UUID;

import static com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessBootLeaseStore.BOOT_LEASE_MILLIS;
import static org.assertj.core.api.Assertions.assertThat;

/** The boot lease the work poll writes; {@link HarnessBootLeaseStoreMySqlIT} runs the same cases on MySQL. */
public class HarnessBootLeaseStoreTest {
    protected JdbcTemplate jdbc;
    private JdbcHarnessBootLeaseStore boots;

    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:boot-lease-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @BeforeEach
    void setup() {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        boots = new JdbcHarnessBootLeaseStore(jdbc);
    }

    @Test
    void aRenewalExtendsALiveLeaseAndMovesALapsedOneToANewEpoch() {
        long before = JdbcHarnessPlacementStore.now(jdbc);
        assertThat(boots.renew("boot-a", "pod-a")).isEqualTo(1);
        assertThat(leaseUntil()).isBetween(before + BOOT_LEASE_MILLIS,
                JdbcHarnessPlacementStore.now(jdbc) + BOOT_LEASE_MILLIS);

        jdbc.update("UPDATE ma_harness_boot SET lease_until = ? WHERE boot_id = 'boot-a'", before + 600_000);
        assertThat(boots.renew("boot-a", "pod-a")).isEqualTo(1);
        assertThat(leaseUntil()).isEqualTo(before + 600_000);

        jdbc.update("UPDATE ma_harness_boot SET lease_until = 1 WHERE boot_id = 'boot-a'");
        assertThat(boots.renew("boot-a", "pod-a")).isEqualTo(2);
        assertThat(leaseUntil()).isGreaterThanOrEqualTo(before + BOOT_LEASE_MILLIS);
        assertThat(boots.renew("boot-a", "pod-a")).isEqualTo(2);
    }

    @Test
    void theSweepDeletesOnlyLeasesThatLapsedBeforeAnyWriterLeaseTheyBound() {
        long now = JdbcHarnessPlacementStore.now(jdbc);
        insert("old", now - ManagedSessionStoreModels.MAX_LEASE_MILLIS - 60_000);
        insert("recent", now - 60_000);
        insert("live", now + 60_000);
        assertThat(boots.sweep(100)).isEqualTo(1);
        assertThat(jdbc.queryForList("SELECT boot_id FROM ma_harness_boot ORDER BY boot_id", String.class))
                .containsExactly("live", "recent");
    }

    private long leaseUntil() {
        return jdbc.queryForObject("SELECT lease_until FROM ma_harness_boot WHERE boot_id = 'boot-a'", Long.class);
    }

    private void insert(String boot, long leaseUntil) {
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES (?, 'pod-a', ?, 1, 1, 1)", boot, leaseUntil);
    }
}
