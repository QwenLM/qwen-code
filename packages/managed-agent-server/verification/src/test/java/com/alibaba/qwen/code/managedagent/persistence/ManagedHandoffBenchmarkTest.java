package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessagePage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Before/after benchmark comparing legacy forward-export polling ({@code findMessagePage}
 * + 50ms retry) against the chronological handoff reader ({@code findMessageHandoffPage})
 * under active delta materialization pacing and against an idle Session of the same size.
 *
 * <p>Uses a compact pacing window in routine CI so the test stays under the 3s shard
 * warning and asserts only the handoff's own retry and timeout counts; pass
 * {@code -Dqwen.handoff.benchmark.full=true} to run the full 2s default pacing / 200ms
 * delta cadence benchmark with its before/after comparisons.
 */
class ManagedHandoffBenchmarkTest {
    private static final String TENANT = "bench-tenant";
    private static final String OWNER = "bench-owner";
    private static final String EPOCH = "bench-epoch";

    @Test
    void handoffReducesFirstPageLatencyPendingRetriesAndSqlReadsWhileRetainingBatchedWrites() throws Exception {
        boolean full = Boolean.getBoolean("qwen.handoff.benchmark.full");
        long pacingMs = full ? 2_000L : 200L;
        long deltaIntervalMs = full ? 200L : 80L;
        int[] offsetsPercent = full ? new int[] {10, 25, 45, 65, 85} : new int[] {20, 60};
        int historicalTurns = 30; // 60 historical items -> 2 ACP pages of 50.

        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:handoff-bench-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);

        CountingJdbc jdbc = new CountingJdbc(source);
        DataSourceTransactionManager txManager = new DataSourceTransactionManager(source);
        TransactionTemplate writeTx = new TransactionTemplate(txManager);
        TransactionTemplate readTx = new TransactionTemplate(txManager);
        readTx.setReadOnly(true);
        readTx.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);

        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setDeltaMaterializeDelay(Duration.ofMillis(pacingMs));
        ManagedAgentStore store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
        MessageMaterializer materializer = new MessageMaterializer(store);

        String idleSession = "bench-idle";
        seedHistoricalTurns(jdbc, writeTx, store, idleSession, historicalTurns);
        BenchmarkSummary idleAfter = measureIdle(jdbc, readTx, store, idleSession, offsetsPercent.length);

        BenchmarkSummary beforeStreaming = measureStreaming(
                jdbc, writeTx, readTx, store, materializer, "bench-before",
                historicalTurns, pacingMs, deltaIntervalMs, offsetsPercent, true);
        BenchmarkSummary afterStreaming = measureStreaming(
                jdbc, writeTx, readTx, store, materializer, "bench-after",
                historicalTurns, pacingMs, deltaIntervalMs, offsetsPercent, false);

        System.out.printf(Locale.ROOT,
                "BENCHMARK (pacing=%dms delta=%dms pages=2 samples=%d)%n"
                        + "  idle-after     : firstPage p50=%.1fms p95=%.1fms | complete p50=%.1fms p95=%.1fms | avgRetries=%.1f | avgSqlReads=%.1f | timeouts=%d%n"
                        + "  stream-before  : firstPage p50=%.1fms p95=%.1fms | complete p50=%.1fms p95=%.1fms | avgRetries=%.1f | avgSqlReads=%.1f | timeouts=%d | matWrites/turn=%d%n"
                        + "  stream-after   : firstPage p50=%.1fms p95=%.1fms | complete p50=%.1fms p95=%.1fms | avgRetries=%.1f | avgSqlReads=%.1f | timeouts=%d | matWrites/turn=%d%n",
                pacingMs, deltaIntervalMs, offsetsPercent.length,
                idleAfter.firstPageP50Ms, idleAfter.firstPageP95Ms,
                idleAfter.completeP50Ms, idleAfter.completeP95Ms,
                idleAfter.avgRetries, idleAfter.avgSqlReads, idleAfter.timeouts,
                beforeStreaming.firstPageP50Ms, beforeStreaming.firstPageP95Ms,
                beforeStreaming.completeP50Ms, beforeStreaming.completeP95Ms,
                beforeStreaming.avgRetries, beforeStreaming.avgSqlReads,
                beforeStreaming.timeouts, beforeStreaming.materializationWrites,
                afterStreaming.firstPageP50Ms, afterStreaming.firstPageP95Ms,
                afterStreaming.completeP50Ms, afterStreaming.completeP95Ms,
                afterStreaming.avgRetries, afterStreaming.avgSqlReads,
                afterStreaming.timeouts, afterStreaming.materializationWrites);

        assertThat(afterStreaming.avgRetries).isZero();
        assertThat(afterStreaming.timeouts).isZero();
        if (full) {
            // A loaded runner can oversleep an offset and let materialization win the
            // pacing window, so the before/after comparisons run only in full mode.
            assertThat(beforeStreaming.avgRetries).isGreaterThan(0.0);
            assertThat(afterStreaming.firstPageP50Ms).isLessThan(beforeStreaming.firstPageP50Ms);
            assertThat(afterStreaming.avgSqlReads).isLessThan(beforeStreaming.avgSqlReads);
            // Batched materialization writes stay bounded (1 initial + ~1 paced batch per window, not per delta).
            assertThat(afterStreaming.materializationWrites)
                    .isLessThanOrEqualTo(beforeStreaming.materializationWrites + 1);
        }
    }

    private BenchmarkSummary measureIdle(CountingJdbc jdbc, TransactionTemplate readTx,
            ManagedAgentStore store, String sessionId, int samples) {
        double[] firstPageMs = new double[samples];
        double[] completeMs = new double[samples];
        long totalReads = 0L;
        for (int index = 0; index < samples; index++) {
            long readsBefore = jdbc.startMeasuringCurrentThread();
            long start = System.nanoTime();
            MessageHandoffPage first = readTx.execute(
                    status -> store.findMessageHandoffPage(TENANT, sessionId, null, 50));
            firstPageMs[index] = (System.nanoTime() - start) / 1_000_000.0;
            String cursor = first.nextCursor();
            int count = first.items().size();
            while (cursor != null) {
                String nextCursor = cursor;
                MessageHandoffPage page = readTx.execute(
                        status -> store.findMessageHandoffPage(TENANT, sessionId, nextCursor, 50));
                count += page.items().size();
                cursor = page.nextCursor();
            }
            completeMs[index] = (System.nanoTime() - start) / 1_000_000.0;
            totalReads += jdbc.stopMeasuringCurrentThread() - readsBefore;
            assertThat(count).isEqualTo(60);
        }
        return BenchmarkSummary.of(firstPageMs, completeMs, 0.0, (double) totalReads / samples, 0, 0);
    }

    private BenchmarkSummary measureStreaming(CountingJdbc jdbc, TransactionTemplate writeTx,
            TransactionTemplate readTx, ManagedAgentStore store, MessageMaterializer materializer,
            String sessionId, int historicalTurns, long pacingMs, long deltaIntervalMs,
            int[] offsetsPercent, boolean legacyPolling) throws Exception {
        seedHistoricalTurns(jdbc, writeTx, store, sessionId, historicalTurns);

        double[] firstPageMs = new double[offsetsPercent.length];
        double[] completeMs = new double[offsetsPercent.length];
        long totalRetries = 0L;
        long totalReads = 0L;
        int timeouts = 0;
        int lastTurnMatWrites = 0;

        for (int sample = 0; sample < offsetsPercent.length; sample++) {
            String turnId = "turn-stream-" + sample;
            long matWritesBefore = jdbc.messageWriteCount.get();
            startRunningTurnWithFirstDelta(jdbc, writeTx, store, sessionId, turnId, "First");
            AtomicLong sourceId = new AtomicLong(1L);

            ScheduledExecutorService bg = Executors.newScheduledThreadPool(2);
            try {
                // Append continuing deltas at deltaIntervalMs while background materializer sweeps every 20ms.
                var deltaTask = bg.scheduleAtFixedRate(() -> writeTx.executeWithoutResult(status ->
                        store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, EPOCH,
                                List.of(delta(sourceId.incrementAndGet(), " chunk")))),
                        0L, deltaIntervalMs, TimeUnit.MILLISECONDS);
                var matTask = bg.scheduleAtFixedRate(() -> writeTx.executeWithoutResult(status ->
                        materializer.materialize()),
                        20L, 20L, TimeUnit.MILLISECONDS);

                long offsetMs = Math.max(10L, (pacingMs * offsetsPercent[sample]) / 100L);
                Thread.sleep(offsetMs);

                long readsBefore = jdbc.startMeasuringCurrentThread();
                long start = System.nanoTime();
                if (legacyPolling) {
                    AtomicInteger retries = new AtomicInteger();
                    long legacyDeadlineMs = pacingMs >= 1_000L ? 3_000L : pacingMs * 2L + 500L;
                    MessagePage first = pollLegacyFirstPage(readTx, store, sessionId, retries,
                            legacyDeadlineMs);
                    firstPageMs[sample] = (System.nanoTime() - start) / 1_000_000.0;
                    totalRetries += retries.get();
                    if (first == null) {
                        timeouts++;
                        completeMs[sample] = firstPageMs[sample];
                    } else {
                        String cursor = first.nextCursor();
                        while (cursor != null) {
                            String nextCursor = cursor;
                            cursor = readTx.execute(
                                    status -> store.findMessagePage(TENANT, sessionId, nextCursor, 50, false))
                                    .nextCursor();
                        }
                        completeMs[sample] = (System.nanoTime() - start) / 1_000_000.0;
                    }
                } else {
                    MessageHandoffPage first = readTx.execute(
                            status -> store.findMessageHandoffPage(TENANT, sessionId, null, 50));
                    firstPageMs[sample] = (System.nanoTime() - start) / 1_000_000.0;
                    String cursor = first.nextCursor();
                    while (cursor != null) {
                        String nextCursor = cursor;
                        cursor = readTx.execute(
                                status -> store.findMessageHandoffPage(TENANT, sessionId, nextCursor, 50))
                                .nextCursor();
                    }
                    completeMs[sample] = (System.nanoTime() - start) / 1_000_000.0;
                }
                totalReads += jdbc.stopMeasuringCurrentThread() - readsBefore;

                // Stop streaming deltas, settle Turn, and drain remaining batch.
                deltaTask.cancel(false);
                matTask.cancel(false);
                bg.shutdown();
                bg.awaitTermination(5, TimeUnit.SECONDS);

                writeTx.executeWithoutResult(status -> store.recordHarnessEvents(
                        TENANT, sessionId, turnId, OWNER, EPOCH,
                        List.of(terminal(sourceId.incrementAndGet()))));
                drainMaterializer(writeTx, store, sessionId);
                lastTurnMatWrites = (int) (jdbc.messageWriteCount.get() - matWritesBefore);
            } finally {
                bg.shutdownNow();
            }
        }
        return BenchmarkSummary.of(firstPageMs, completeMs,
                (double) totalRetries / offsetsPercent.length,
                (double) totalReads / offsetsPercent.length,
                timeouts,
                lastTurnMatWrites);
    }

    private static MessagePage pollLegacyFirstPage(TransactionTemplate readTx, ManagedAgentStore store,
            String sessionId, AtomicInteger retries, long deadlineMs) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(deadlineMs);
        while (true) {
            try {
                return readTx.execute(status -> store.findMessagePage(TENANT, sessionId, null, 50, false));
            } catch (ManagedAgentException pending) {
                if (!"message_projection_pending".equals(pending.getCode())) {
                    throw pending;
                }
                retries.incrementAndGet();
                if (System.nanoTime() >= deadline) {
                    return null;
                }
                Thread.sleep(50L);
            }
        }
    }

    private static void seedHistoricalTurns(JdbcTemplate jdbc, TransactionTemplate writeTx,
            ManagedAgentStore store, String sessionId, int turnCount) {
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " harness_boot_id, harness_event_epoch, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 'boot-1', ?, ?, ?)",
                TENANT, sessionId, EPOCH, now, now);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, ?)",
                TENANT, sessionId, now);
        for (int index = 1; index <= turnCount; index++) {
            String turnId = "hist-" + index;
            startRunningTurnWithFirstDelta(jdbc, writeTx, store, sessionId, turnId, "History " + index);
            writeTx.executeWithoutResult(status -> store.recordHarnessEvents(
                    TENANT, sessionId, turnId, OWNER, EPOCH, List.of(terminal(2L))));
            drainMaterializer(writeTx, store, sessionId);
        }
    }

    private static void startRunningTurnWithFirstDelta(JdbcTemplate jdbc, TransactionTemplate writeTx,
            ManagedAgentStore store, String sessionId, String turnId, String firstDelta) {
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                        + " dispatch_lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[{\"type\":\"text\",\"text\":\"hi\"}]', 'digest',"
                        + " 'RUNNING', ?, ?, ?, ?, ?)",
                TENANT, sessionId, turnId, "prompt-" + sessionId + "-" + turnId,
                EPOCH, OWNER, now + 3_600_000L, now, now);
        writeTx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, turnId, "turn.accepted",
                Map.of("input", List.of(Map.of("type", "text", "text", "hi"))),
                false, "accepted:" + sessionId + ":" + turnId));
        writeTx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH, List.of(delta(1L, firstDelta))));
        drainMaterializer(writeTx, store, sessionId);
    }

    private static void drainMaterializer(TransactionTemplate writeTx, ManagedAgentStore store,
            String sessionId) {
        while (Boolean.TRUE.equals(writeTx.execute(
                status -> store.materializeNextBatch(TENANT, sessionId, 200).advanced()))) {
            // Drain pending batches.
        }
    }

    private static HarnessEvent delta(long sourceId, String text) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent("item.output_text.delta", Map.of("text", text), false, null, null, null));
    }

    private static HarnessEvent terminal(long sourceId) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent("turn.completed", Map.of("stopReason", "end_turn"), true, "COMPLETED", null, null));
    }

    private record BenchmarkSummary(double firstPageP50Ms, double firstPageP95Ms,
            double completeP50Ms, double completeP95Ms, double avgRetries,
            double avgSqlReads, int timeouts, int materializationWrites) {
        static BenchmarkSummary of(double[] firstPageMs, double[] completeMs,
                double avgRetries, double avgSqlReads, int timeouts, int materializationWrites) {
            return new BenchmarkSummary(
                    percentile(firstPageMs, 50), percentile(firstPageMs, 95),
                    percentile(completeMs, 50), percentile(completeMs, 95),
                    avgRetries, avgSqlReads, timeouts, materializationWrites);
        }

        private static double percentile(double[] values, int pct) {
            double[] sorted = values.clone();
            Arrays.sort(sorted);
            int index = Math.min(sorted.length - 1,
                    Math.max(0, (int) Math.ceil((pct / 100.0) * sorted.length) - 1));
            return sorted[index];
        }
    }

    private static final class CountingJdbc extends ManagedSchemaJdbcTemplate {
        private final AtomicReference<Thread> measuredThread = new AtomicReference<>();
        private final AtomicLong selectCount = new AtomicLong();
        private final AtomicLong messageWriteCount = new AtomicLong();

        CountingJdbc(DataSource source) {
            super(source);
        }

        long startMeasuringCurrentThread() {
            measuredThread.set(Thread.currentThread());
            return selectCount.get();
        }

        long stopMeasuringCurrentThread() {
            long value = selectCount.get();
            measuredThread.set(null);
            return value;
        }

        private void countRead() {
            if (measuredThread.get() == Thread.currentThread()) {
                selectCount.incrementAndGet();
            }
        }

        @Override
        public Map<String, Object> queryForMap(String sql, Object... args) {
            countRead();
            return super.queryForMap(sql, args);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> rowMapper, Object... args) {
            countRead();
            return super.query(sql, rowMapper, args);
        }

        @Override
        public void query(String sql, RowCallbackHandler rch, Object... args) {
            countRead();
            super.query(sql, rch, args);
        }

        @Override
        public <T> T query(String sql, ResultSetExtractor<T> rse, Object... args) {
            countRead();
            return super.query(sql, rse, args);
        }

        @Override
        public int update(String sql, Object... args) {
            if (sql.contains("INTO ma_message") || sql.contains("UPDATE ma_message")) {
                messageWriteCount.incrementAndGet();
            }
            return super.update(sql, args);
        }
    }
}
