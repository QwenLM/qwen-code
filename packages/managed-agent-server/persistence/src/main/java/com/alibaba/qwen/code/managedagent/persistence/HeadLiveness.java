package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;

import java.sql.Timestamp;
import java.util.Map;

/**
 * Compares a Session head's writer or activation lease with the clock; production SQL does so nowhere
 * else. A head acquired by a boot-bounded writer ({@code writer_boot_epoch} set) is live only while its stored lease
 * lasts and its boot's row in {@code ma_harness_boot} is unexpired at the epoch the head recorded; any
 * other head is live while its stored lease lasts. The boot row is read in a subquery, never joined, so
 * a locking head read does not also lock it.
 */
final class HeadLiveness {
    static final String BOOT_LEASE_UNTIL = "writer_boot_lease_until";

    private HeadLiveness() {
    }

    /**
     * A select-list column, named {@link #BOOT_LEASE_UNTIL}: the lease of the head's boot at the recorded
     * epoch, or NULL. A locking read compares it in Java with a clock read after the lock, because the
     * statement's own clock is read before it waits.
     */
    static String bootLeaseColumn(String head) {
        return "(SELECT hb.lease_until FROM ma_harness_boot hb WHERE hb.boot_id = " + head + ".writer_id"
                + " AND hb.lease_epoch = " + head + ".writer_boot_epoch) AS " + BOOT_LEASE_UNTIL;
    }

    static String writerLive(String head) {
        return "(" + head + ".writer_lease_until > " + ManagedSchemaTime.SQL_NOW + " AND " + bootLive(head) + ")";
    }

    /** Lapsed for a head whose writer lease is set; a NULL lease is unknown here, as in a plain comparison. */
    static String writerLapsed(String head) {
        return "(" + head + ".writer_lease_until <= " + ManagedSchemaTime.SQL_NOW + " OR NOT " + bootLive(head) + ")";
    }

    /** Lapsed for a head whose activation expiry is set. */
    static String activationLapsed(String head) {
        return "(" + head + ".activation_expires_at <= " + ManagedSchemaTime.SQL_NOW
                + " OR NOT " + bootLive(head) + ")";
    }

    private static String bootLive(String head) {
        return "(" + head + ".writer_boot_epoch IS NULL OR EXISTS (SELECT 1 FROM ma_harness_boot hb"
                + " WHERE hb.boot_id = " + head + ".writer_id AND hb.lease_epoch = " + head + ".writer_boot_epoch"
                + " AND hb.lease_until > " + ManagedSchemaTime.SQL_NOW + "))";
    }

    static boolean live(Long until, Long bootEpoch, Long bootLeaseUntil, long now) {
        return until != null && until > now && bootLive(bootEpoch, bootLeaseUntil, now);
    }

    private static boolean bootLive(Long bootEpoch, Long bootLeaseUntil, long now) {
        return bootEpoch == null || bootLeaseUntil != null && bootLeaseUntil > now;
    }

    /** Live by its stored lease but not by its boot: the writer must re-acquire under its boot's new epoch. */
    static boolean bootLapsed(JournalStoreRows.HeadRow head, Timestamp now) {
        return head.writerLeaseUntil() != null && head.writerLeaseUntil().getTime() > now.getTime()
                && !bootLive(head.writerBootEpoch(), head.writerBootLeaseUntil(), now.getTime());
    }

    /** Acquired under a boot that is still live, so the writer's grant advertises the boot lease. */
    static boolean bootLease(JournalStoreRows.HeadRow head, Timestamp now) {
        return head.writerBootEpoch() != null
                && bootLive(head.writerBootEpoch(), head.writerBootLeaseUntil(), now.getTime());
    }

    static boolean writerLive(JournalStoreRows.HeadRow head, Timestamp now) {
        return head.writerLeaseUntil() != null && live(head.writerLeaseUntil().getTime(),
                head.writerBootEpoch(), head.writerBootLeaseUntil(), now.getTime());
    }

    /** For a head read as a column map holding the lease, {@code writer_boot_epoch} and the boot lease column. */
    static boolean writerLive(Map<String, Object> head, long now) {
        return live(longValue(head.get("writer_lease_until")), longValue(head.get("writer_boot_epoch")),
                longValue(head.get(BOOT_LEASE_UNTIL)), now);
    }

    private static Long longValue(Object value) {
        return value instanceof Number number ? Long.valueOf(number.longValue())
                : value instanceof Timestamp timestamp ? Long.valueOf(timestamp.getTime()) : null;
    }
}
