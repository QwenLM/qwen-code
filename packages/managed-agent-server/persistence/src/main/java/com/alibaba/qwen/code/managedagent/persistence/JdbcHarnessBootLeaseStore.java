package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager", isolation = Isolation.READ_COMMITTED)
public class JdbcHarnessBootLeaseStore implements HarnessBootLeaseStore {
    public static final long BOOT_LEASE_MILLIS = 60_000;
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private final JdbcTemplate jdbc;

    public JdbcHarnessBootLeaseStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public long renew(String bootId, String instanceId) {
        // The epoch is assigned first: MySQL applies the assignments left to right, so after lease_until it would
        // test the extended lease and never move. H2 reads the old values either way.
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES (?, ?, " + NOW + " + " + BOOT_LEASE_MILLIS + ", 1, " + NOW + ", " + NOW + ")"
                + " ON DUPLICATE KEY UPDATE lease_epoch = CASE WHEN lease_until <= " + NOW
                + " THEN lease_epoch + 1 ELSE lease_epoch END,"
                + " lease_until = GREATEST(lease_until, " + NOW + " + " + BOOT_LEASE_MILLIS + "),"
                + " gmt_modified = " + NOW, bootId, instanceId);
        return jdbc.queryForObject("SELECT lease_epoch FROM ma_harness_boot WHERE boot_id = ?", Long.class, bootId);
    }

    @Override
    public int sweep(int limit) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("Boot lease limit must be between 1 and 100");
        }
        return jdbc.update("DELETE FROM ma_harness_boot WHERE lease_until <= " + NOW + " - "
                + ManagedSessionStoreModels.MAX_LEASE_MILLIS + " LIMIT ?", limit);
    }

    /**
     * The epoch an acquisition by {@code writerId} records: its boot's current epoch, or null for a writer whose
     * boot never negotiated boot leases. A boot whose lease has lapsed refuses the acquisition.
     */
    static Long acquisitionEpoch(JdbcTemplate jdbc, String writerId, long now) {
        var boots = jdbc.query("SELECT lease_epoch, lease_until FROM ma_harness_boot WHERE boot_id = ?",
                (row, index) -> new long[] {row.getLong(1), row.getLong(2)}, writerId);
        if (boots.isEmpty()) {
            return null;
        }
        if (boots.getFirst()[1] <= now) {
            throw JournalFencing.writerBootLapsed();
        }
        return boots.getFirst()[0];
    }
}
