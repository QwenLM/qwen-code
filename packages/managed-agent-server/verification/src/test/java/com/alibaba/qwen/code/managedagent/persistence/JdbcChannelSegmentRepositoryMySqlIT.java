package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger;
import com.mysql.cj.conf.PropertyKey;
import com.mysql.cj.jdbc.JdbcConnection;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.sql.SQLException;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class JdbcChannelSegmentRepositoryMySqlIT extends JdbcChannelSegmentRepositoryTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    @Timeout(30)
    void concurrentReceiptsForOneSegmentLeaveExactlyOneDurableReceipt() throws Exception {
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, null)));
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var first = pool.submit(() -> receiptAfter(start, "m-first"));
            var second = pool.submit(() -> receiptAfter(start, "m-second"));
            start.countDown();
            String a = first.get(10, TimeUnit.SECONDS);
            String b = second.get(10, TimeUnit.SECONDS);
            // The write-once update admits exactly one of the two receipts.
            assertThat((a == null) ^ (b == null)).isTrue();
            String winner = a != null ? a : b;
            assertThat(segments.list(tenant, channel, "d1"))
                    .extracting(SegmentLedger::providerReceipt)
                    .containsExactly(winner);
        }
    }

    @Test
    @Timeout(60)
    void rewrittenInsertIgnoreBatchStillReportsOneCountPerSegment() throws Exception {
        // Production pools enable rewriteBatchedStatements, which collapses the
        // batch into one multi-row INSERT IGNORE and reports SUCCESS_NO_INFO
        // instead of per-row counts. plan() indexes that array per segment, so
        // the driver must still return one entry per row.
        DriverManagerDataSource base = database.initializedSource();
        String url = base.getUrl();
        var rewriting = new DriverManagerDataSource(
                url + (url.contains("?") ? "&" : "?") + "rewriteBatchedStatements=true",
                base.getUsername(), base.getPassword());
        try (var connection = rewriting.getConnection()) {
            assertThat(connection.unwrap(JdbcConnection.class).getPropertySet()
                    .getBooleanProperty(PropertyKey.rewriteBatchedStatements).getValue()).isTrue();
        }
        var rewritten = new JdbcChannelSegmentRepository(new ManagedSchemaJdbcTemplate(rewriting));

        // Fresh rows carry their receipt from the INSERT itself.
        rewritten.plan(tenant, channel, "rw-fresh", List.of(
                new SegmentLedger("rw-fresh:0", 0, "f0"),
                new SegmentLedger("rw-fresh:1", 1, "f1"),
                new SegmentLedger("rw-fresh:2", 2, "f2")));
        assertThat(rewritten.list(tenant, channel, "rw-fresh"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("f0", "f1", "f2");

        // Ignored rows take the guarded backfill instead, and a stored receipt
        // still wins over the replayed plan.
        rewritten.plan(tenant, channel, "rw-existing", List.of(
                new SegmentLedger("rw-existing:0", 0, null),
                new SegmentLedger("rw-existing:1", 1, null),
                new SegmentLedger("rw-existing:2", 2, null)));
        assertThat(rewritten.receipt(tenant, channel, "rw-existing", 0, "kept")).isTrue();
        rewritten.plan(tenant, channel, "rw-existing", List.of(
                new SegmentLedger("rw-existing:0", 0, "replayed"),
                new SegmentLedger("rw-existing:1", 1, "b1"),
                new SegmentLedger("rw-existing:2", 2, "b2")));
        assertThat(rewritten.list(tenant, channel, "rw-existing"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("kept", "b1", "b2");
        assertThat(countRows(rewriting, "rw-existing")).isEqualTo(3);
    }

    private int countRows(DataSource source, String delivery) throws SQLException {
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("SELECT COUNT(*) FROM ma_channel_segment"
                        + " WHERE tenant_id = ? AND channel_id = ? AND delivery_id = ?")) {
            statement.setString(1, tenant);
            statement.setString(2, channel);
            statement.setString(3, delivery);
            try (var rows = statement.executeQuery()) {
                assertThat(rows.next()).isTrue();
                return rows.getInt(1);
            }
        }
    }

    private String receiptAfter(CountDownLatch start, String receipt) throws InterruptedException {
        assertThat(start.await(5, TimeUnit.SECONDS)).isTrue();
        return segments.receipt(tenant, channel, "d1", 0, receipt) ? receipt : null;
    }
}
