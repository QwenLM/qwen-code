package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ManagedUsageRollupStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupDelta;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.ModelPerformanceEntry;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.ModelUsageEntry;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.RollupRecordInput;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQueryResult;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.within;

class ManagedUsageRollupTest {
    private static final Instant FIXED_NOW = Instant.parse("2026-12-19T12:35:00Z");
    private static final long HOUR_11 = Instant.parse("2026-12-19T11:00:00Z").toEpochMilli();
    private static final long HOUR_12 = Instant.parse("2026-12-19T12:00:00Z").toEpochMilli();

    private JdbcTemplate jdbc;
    private ManagedUsageRollupStore store;
    private ManagedUsageRollupService service;
    private List<String> executedSql;

    @BeforeEach
    void setUp() {
        DataSource source = createDataSource();
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
        executedSql = new CopyOnWriteArrayList<>();
        jdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public <T> List<T> query(String sql, org.springframework.jdbc.core.RowMapper<T> rowMapper,
                    Object... args) {
                executedSql.add(sql);
                return super.query(sql, rowMapper, args);
            }

            @Override
            public <T> T queryForObject(String sql, Class<T> requiredType, Object... args) {
                executedSql.add(sql);
                return super.queryForObject(sql, requiredType, args);
            }
        };
        store = new ManagedUsageRollupStore(jdbc);
        JdbcManagedWorkspaceRegistry workspaces = new JdbcManagedWorkspaceRegistry(jdbc);
        service = new ManagedUsageRollupService(
                store, workspaces, Clock.fixed(FIXED_NOW, ZoneOffset.UTC), Runnable::run);

        seedWorkspace("tenant-a", "ws-1", "Workspace One");
        seedWorkspace("tenant-a", "ws-2", "Workspace Two");
        seedWorkspace("tenant-a", "ws-secret", "Restricted Workspace");
        seedWorkspace("tenant-b", "ws-1", "Other Tenant Workspace");

        grantWorkspace("tenant-a", "ws-1", "actor-1", "READER");
        grantWorkspace("tenant-a", "ws-2", "actor-1", "OPERATOR");
        grantWorkspace("tenant-a", "ws-secret", "actor-other", "OWNER");
        grantWorkspace("tenant-b", "ws-1", "actor-1", "OWNER");
    }

    @Test
    void hourlyUpsertAccumulatesIncrementsAndAlignsTimestampsToUtcHour() throws Exception {
        long t1 = HOUR_12 + 5 * 60_000L;
        long t2 = HOUR_12 + 42 * 60_000L;

        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "qwen3-coder-plus", t1,
                2, 2, 0, 1000, 400, 300, 1000, 2,
                600, 2, 3400, 2, 400, 600, 3400,
                1, 0, 0, 0, 0, 250, 1, 80, 2));

        service.recordSettledUsageAsync(input(
                "tenant-a", "ws-1", "main", "qwen3-coder-plus", t2,
                3, 2, 1, 1500, 500, 700, 1500, 3,
                900, 3, 2100, 2, 500, 900, 2100,
                2, 1, 0, 0, 0, 350, 1, 120, 3));

        Integer rowCount = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_usage_rollup_hourly WHERE tenant_id = 'tenant-a'",
                Integer.class);
        assertThat(rowCount).isEqualTo(1);

        int threads = 4;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        List<Throwable> errors = new CopyOnWriteArrayList<>();
        try {
            for (int i = 0; i < threads; i++) {
                pool.submit(() -> {
                    try {
                        start.await();
                        service.recordSettledUsage(input(
                                "tenant-a", "ws-1", "main", "qwen3-coder-plus", t2,
                                1, 1, 0, 100, 50, 25, 100, 1,
                                100, 1, 400, 1, 50, 100, 400,
                                0, 0, 0, 0, 0, 0, 0, 0, 0));
                    } catch (Throwable error) {
                        errors.add(error);
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            pool.shutdownNow();
        }
        assertThat(errors).isEmpty();

        UsageQueryResult usage = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "7d", null, null, 0, null, null));

        assertThat(usage.totals().requestsTotal()).isEqualTo(9);
        assertThat(usage.totals().requestsSuccess()).isEqualTo(8);
        assertThat(usage.totals().requestsError()).isEqualTo(1);
        assertThat(usage.totals().promptTokens()).isEqualTo(2900);
        assertThat(usage.totals().outputTokens()).isEqualTo(1100);
        assertThat(usage.totals().cachedTokens()).isEqualTo(1100);
        assertThat(usage.totals().cacheKnownPromptTokens()).isEqualTo(2900);
        assertThat(usage.totals().cacheKnownRequests()).isEqualTo(9);
        assertThat(usage.hourlySeries()).hasSize(1);
        assertThat(usage.hourlySeries().getFirst().bucketHourMs()).isEqualTo(HOUR_12);
    }

    @Test
    void returnsRequestedHeatmapWindowIndependentlyOfSelectedRange() {
        long oldHour = HOUR_12 - 10 * 86_400_000L;
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a", HOUR_12,
                1, 1, 0, 100, 20, 0, 100, 1,
                50, 1, 100, 1, 20, 50, 100,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a", oldHour,
                3, 3, 0, 300, 60, 0, 300, 3,
                150, 3, 300, 3, 60, 150, 300,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        UsageQueryResult result = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null, 365));
        assertThat(result.totals().requestsTotal()).isEqualTo(1);
        assertThat(result.dailySeries()).hasSize(1);
        assertThat(result.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-09", "2026-12-19");

        UsageQueryResult fallback = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null));
        assertThat(fallback.heatmap()).isEqualTo(fallback.dailySeries());

        assertThatThrownBy(() -> service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_usage_query");
                });
    }

    @Test
    void isolatesOwnerOnlyUsageAndAsyncCountsPerActor() {
        grantWorkspace("tenant-a", "ws-1", "actor-2", "READER");
        seedSession("tenant-a", "ws-1", "sess-shared-u");
        seedSession("tenant-a", "ws-1", "sess-a1-u");
        seedSession("tenant-a", "ws-1", "sess-a2-u");
        jdbc.update("UPDATE ma_session SET owner_only = 1, owner_actor_key = 'actor-1'"
                + " WHERE tenant_id = 'tenant-a' AND session_id = 'sess-a1-u'");
        jdbc.update("UPDATE ma_session SET owner_only = 1, owner_actor_key = 'actor-2'"
                + " WHERE tenant_id = 'tenant-a' AND session_id = 'sess-a2-u'");

        store.upsertIncrement(ownerDelta("ws-1", "", "model-a", 1, 100, HOUR_12));
        store.upsertIncrement(ownerDelta("ws-1", "actor-1", "model-a", 2, 200, HOUR_12));
        store.upsertIncrement(ownerDelta("ws-1", "actor-2", "model-a", 4, 400, HOUR_12));

        UsageQueryResult actor1Usage = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null, 1));
        assertThat(actor1Usage.totals().requestsTotal()).isEqualTo(3L);
        assertThat(actor1Usage.totals().promptTokens()).isEqualTo(300L);
        assertThat(actor1Usage.models()).hasSize(1);
        assertThat(actor1Usage.models().getFirst().requestsTotal()).isEqualTo(3L);
        assertThat(actor1Usage.heatmap()).hasSize(1);
        assertThat(actor1Usage.heatmap().getFirst().promptTokens()).isEqualTo(300L);

        UsageQueryResult actor2Usage = service.queryUsage(
                new TenantContext("tenant-a", "actor-2"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null, 1));
        assertThat(actor2Usage.totals().requestsTotal()).isEqualTo(5L);
        assertThat(actor2Usage.totals().promptTokens()).isEqualTo(500L);
        assertThat(actor2Usage.heatmap().getFirst().promptTokens()).isEqualTo(500L);

        seedSideQuery("tenant-a", "sess-shared-u", "sq-shared", "running");
        seedSideQuery("tenant-a", "sess-a1-u", "sq-a1", "running");
        seedSideQuery("tenant-a", "sess-a2-u", "sq-a2", "running");
        seedWorktree("tenant-a", "ws-1", "sess-shared-u", "wt-shared", "PREPARING");
        seedWorktree("tenant-a", "ws-1", "sess-a1-u", "wt-a1", "PREPARING");
        seedWorktree("tenant-a", "ws-1", "sess-a2-u", "wt-a2", "PREPARING");
        seedOutputCapture("tenant-a", "ws-1", "sess-shared-u", "pub-shared", "OPEN");
        seedOutputCapture("tenant-a", "ws-1", "sess-a1-u", "pub-a1", "OPEN");
        seedOutputCapture("tenant-a", "ws-1", "sess-a2-u", "pub-a2", "OPEN");

        PerformanceQueryResult actor1Perf = service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery("ws-1", "24h", null, null, 0, null, null));
        assertThat(actor1Perf.summary().requestsTotal()).isEqualTo(3L);
        assertThat(actor1Perf.asyncWorkloads().activeSideQueries()).isEqualTo(2L);
        assertThat(actor1Perf.asyncWorkloads().activeWorktrees()).isEqualTo(2L);
        assertThat(actor1Perf.asyncWorkloads().activeOutputCaptures()).isEqualTo(2L);

        PerformanceQueryResult actor2Perf = service.queryPerformance(
                new TenantContext("tenant-a", "actor-2"),
                new PerformanceQuery("ws-1", "24h", null, null, 0, null, null));
        assertThat(actor2Perf.summary().requestsTotal()).isEqualTo(5L);
        assertThat(actor2Perf.asyncWorkloads().activeSideQueries()).isEqualTo(2L);
        assertThat(actor2Perf.asyncWorkloads().activeWorktrees()).isEqualTo(2L);
        assertThat(actor2Perf.asyncWorkloads().activeOutputCaptures()).isEqualTo(2L);
    }

    @Test
    void alignsHeatmapToCallerCalendarDayAcrossUtcMidnight() {
        ManagedUsageRollupService lateService = new ManagedUsageRollupService(
                store, new JdbcManagedWorkspaceRegistry(jdbc),
                Clock.fixed(Instant.parse("2026-12-19T16:30:00Z"), ZoneOffset.UTC),
                Runnable::run);
        long localMidnightBucket = Instant.parse("2026-12-19T16:00:00Z").toEpochMilli();
        long previousLocalDayBucket = Instant.parse("2026-12-19T15:00:00Z").toEpochMilli();
        lateService.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a", localMidnightBucket,
                1, 1, 0, 123, 0, 0, 123, 1,
                10, 1, 20, 1, 0, 10, 20,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        lateService.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a", previousLocalDayBucket,
                1, 1, 0, 77, 0, 0, 77, 1,
                10, 1, 20, 1, 0, 10, 20,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        UsageQueryResult utcPlus8 = lateService.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 480, null, null, 1));
        assertThat(utcPlus8.totals().requestsTotal()).isEqualTo(1L);
        assertThat(utcPlus8.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-20");
        assertThat(utcPlus8.heatmap().getFirst().promptTokens()).isEqualTo(123L);

        UsageQueryResult utcZero = lateService.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 0, null, null, 1));
        assertThat(utcZero.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-19");
        assertThat(utcZero.heatmap().getFirst().promptTokens()).isEqualTo(200L);

        UsageQueryResult twoDays = lateService.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 480, null, null, 2));
        assertThat(twoDays.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-19", "2026-12-20");
        assertThat(twoDays.heatmap())
                .extracting(point -> point.promptTokens())
                .containsExactly(77L, 123L);
    }

    @Test
    void alignsHalfHourTimezoneTotalsDailySeriesAndHeatmapToBucketMidpointDay() {
        ManagedUsageRollupService halfHourService = new ManagedUsageRollupService(
                store, new JdbcManagedWorkspaceRegistry(jdbc),
                Clock.fixed(Instant.parse("2026-12-19T18:40:00Z"), ZoneOffset.UTC),
                Runnable::run);
        halfHourService.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a",
                Instant.parse("2026-12-19T18:40:00Z").toEpochMilli(),
                1, 1, 0, 123, 0, 0, 123, 1,
                10, 1, 20, 1, 0, 10, 20,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        halfHourService.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a",
                Instant.parse("2026-12-18T18:40:00Z").toEpochMilli(),
                1, 1, 0, 77, 0, 0, 77, 1,
                10, 1, 20, 1, 0, 10, 20,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        UsageQueryResult today = halfHourService.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 330, null, null, 1));
        assertThat(today.totals().requestsTotal()).isEqualTo(1L);
        assertThat(today.totals().promptTokens()).isEqualTo(123L);
        assertThat(today.dailySeries())
                .extracting(point -> point.date())
                .containsExactly("2026-12-20");
        assertThat(today.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-20");
        assertThat(today.heatmap().getFirst().promptTokens()).isEqualTo(123L);

        UsageQueryResult twoDays = halfHourService.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 330, null, null, 2));
        assertThat(twoDays.heatmap())
                .extracting(point -> point.date())
                .containsExactly("2026-12-19", "2026-12-20");
        assertThat(twoDays.heatmap())
                .extracting(point -> point.promptTokens())
                .containsExactly(77L, 123L);
    }

    @Test
    void enforcesCrossTenantIsolationAndWorkspaceAccessFailClosed() {
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "model-a", HOUR_12,
                2, 2, 0, 500, 200, 100, 500, 2,
                200, 2, 800, 2, 200, 200, 800,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        service.recordSettledUsage(input(
                "tenant-a", "ws-2", "side_query", "model-a", HOUR_12,
                1, 1, 0, 300, 100, 60, 300, 1,
                100, 1, 400, 1, 100, 100, 400,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        service.recordSettledUsage(input(
                "tenant-a", "ws-secret", "main", "model-secret", HOUR_12,
                50, 50, 0, 99_000, 50_000, 0, 0, 0,
                500, 50, 5000, 50, 50_000, 500, 5000,
                0, 0, 0, 0, 0, 0, 0, 0, 0));
        service.recordSettledUsage(input(
                "tenant-b", "ws-1", "main", "model-other-tenant", HOUR_12,
                99, 99, 0, 88_000, 40_000, 0, 0, 0,
                100, 99, 900, 99, 40_000, 100, 900,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        executedSql.clear();
        UsageQueryResult allAuthorized = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                UsageQuery.EMPTY);

        assertThat(allAuthorized.workspaceScope()).isEqualTo("authorized_all");
        assertThat(allAuthorized.authorizedWorkspaceCount()).isEqualTo(2);
        assertThat(allAuthorized.totals().requestsTotal()).isEqualTo(3);
        assertThat(allAuthorized.totals().promptTokens()).isEqualTo(800);
        assertThat(allAuthorized.totals().outputTokens()).isEqualTo(300);
        assertThat(allAuthorized.byWorkspace())
                .extracting(entry -> entry.workspaceId())
                .containsExactlyInAnyOrder("ws-1", "ws-2");
        assertThat(allAuthorized.models())
                .extracting(ModelUsageEntry::modelDisplayName)
                .containsExactly("model-a");

        // Never scans ma_message or ma_session_journal_tx.
        assertThat(executedSql).isNotEmpty();
        assertThat(executedSql).noneMatch(sql ->
                sql.toLowerCase().contains("ma_message")
                        || sql.toLowerCase().contains("ma_session_journal_tx"));

        // Unauthorized workspace in same tenant fails closed with 404.
        assertThatThrownBy(() -> service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-secret", "7d", null, null, 0, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(404);
                    assertThat(ex.getCode()).isEqualTo("workspace_not_found");
                });

        // Unknown workspace fails closed with 404 on performance endpoint too.
        assertThatThrownBy(() -> service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery("ws-does-not-exist", "24h", null, null, 0, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(404);
                    assertThat(ex.getCode()).isEqualTo("workspace_not_found");
                });

        // Actor with zero grants sees empty scope, never tenant-wide data.
        UsageQueryResult ungranted = service.queryUsage(
                new TenantContext("tenant-a", "actor-no-grants"),
                UsageQuery.EMPTY);
        assertThat(ungranted.authorizedWorkspaceCount()).isZero();
        assertThat(ungranted.totals().requestsTotal()).isZero();
        assertThat(ungranted.totals().cacheHitUnknown()).isTrue();
        assertThat(ungranted.totals().cacheHitRate()).isNull();
    }

    @Test
    void upholdsCacheHonestyForUnknownOnlyAndMixedModelBuckets() {
        // Pure cache-unknown model must report cacheHitUnknown=true and cacheHitRate=null (never 0%).
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "legacy-no-cache-model", HOUR_11,
                4, 4, 0, 3000, 600, 0, 0, 0,
                400, 4, 2000, 4, 600, 400, 2000,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        UsageQueryResult unknownOnly = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "7d", null, null, 0, null, null));
        assertThat(unknownOnly.totals().cacheHitUnknown()).isTrue();
        assertThat(unknownOnly.totals().cacheHitRate()).isNull();
        assertThat(unknownOnly.totals().unknownCachePromptTokens()).isEqualTo(3000);
        assertThat(unknownOnly.models()).hasSize(1);
        assertThat(unknownOnly.models().getFirst().cacheHitUnknown()).isTrue();
        assertThat(unknownOnly.models().getFirst().cacheHitRate()).isNull();

        // Add cache-aware model: 400 cached / 1000 prompt = 40.0%.
        // Mixed total must exclude the 3000 unknown prompt tokens from denominator (stay 40.0%, not 10.0%).
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "qwen3-coder-cache-aware", HOUR_12,
                5, 5, 0, 1000, 500, 400, 1000, 5,
                500, 5, 2500, 5, 500, 500, 2500,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        UsageQueryResult mixed = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "7d", null, null, 0, null, null));
        assertThat(mixed.totals().promptTokens()).isEqualTo(4000);
        assertThat(mixed.totals().cachedTokens()).isEqualTo(400);
        assertThat(mixed.totals().cacheKnownPromptTokens()).isEqualTo(1000);
        assertThat(mixed.totals().unknownCachePromptTokens()).isEqualTo(3000);
        assertThat(mixed.totals().cacheHitUnknown()).isFalse();
        assertThat(mixed.totals().cacheHitRate()).isCloseTo(0.4, within(1e-9));

        ModelUsageEntry unknownBucket = mixed.models().stream()
                .filter(m -> "legacy-no-cache-model".equals(m.modelDisplayName()))
                .findFirst()
                .orElseThrow();
        assertThat(unknownBucket.cacheHitUnknown()).isTrue();
        assertThat(unknownBucket.cacheHitRate()).isNull();
        assertThat(unknownBucket.unknownCachePromptTokens()).isEqualTo(3000);

        ModelUsageEntry knownBucket = mixed.models().stream()
                .filter(m -> "qwen3-coder-cache-aware".equals(m.modelDisplayName()))
                .findFirst()
                .orElseThrow();
        assertThat(knownBucket.cacheHitUnknown()).isFalse();
        assertThat(knownBucket.cacheHitRate()).isCloseTo(0.4, within(1e-9));
        assertThat(knownBucket.unknownCachePromptTokens()).isZero();
    }

    @Test
    void computesEffectiveOutputSpeedRetryRateFailuresAndAuthorizedAsyncWorkloads() {
        // 1 complete request: output=300, ttft=500ms, generation=2500ms
        // Effective speed = 300 / (0.5 + 2.5) = 100.0 tok/s (not 300 / 2.5 = 120.0).
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "qwen3-max", HOUR_12,
                1, 1, 0, 1200, 300, 600, 1200, 1,
                500, 1, 2500, 1, 300, 500, 2500,
                0, 0, 0, 0, 0, 1200, 1, 300, 1));

        // 3 failed/retried requests: 1 has TTFT only (no generation, no output tokens) so it must not
        // distort effectiveOutputTokensPerSec denominator.
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "main", "qwen3-max", HOUR_12,
                3, 0, 3, 800, 0, 0, 0, 0,
                700, 1, 0, 0, 0, 0, 0,
                6, 1, 1, 1, 0, 800, 1, 500, 3));

        // Seed async workloads: authorized ws-1 vs unauthorized ws-secret vs other tenant.
        seedSession("tenant-a", "ws-1", "sess-1");
        seedSession("tenant-a", "ws-secret", "sess-secret");
        seedSession("tenant-b", "ws-1", "sess-b");

        seedSideQuery("tenant-a", "sess-1", "q-1", "running");
        seedSideQuery("tenant-a", "sess-1", "q-2", "completed");
        seedSideQuery("tenant-a", "sess-secret", "q-secret", "preparing");
        seedSideQuery("tenant-b", "sess-b", "q-b", "running");

        seedWorktree("tenant-a", "ws-1", "sess-1", "wt-1", "PREPARING");
        seedWorktree("tenant-a", "ws-secret", "sess-secret", "wt-2", "PREPARING");

        seedOutputCapture("tenant-a", "ws-1", "sess-1", "pub-1", "OPEN");
        seedOutputCapture("tenant-a", "ws-1", "sess-1", "pub-2", "FENCED");
        seedOutputCapture("tenant-a", "ws-secret", "sess-secret", "pub-secret", "OPEN");

        executedSql.clear();
        PerformanceQueryResult perf = service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery(null, "24h", null, null, 0, null, null));

        assertThat(perf.summary().requestsTotal()).isEqualTo(4);
        assertThat(perf.summary().requestsSuccess()).isEqualTo(1);
        assertThat(perf.summary().requestsError()).isEqualTo(3);
        assertThat(perf.summary().avgTtftMs()).isCloseTo(600.0, within(1e-9));
        assertThat(perf.summary().avgGenerationMs()).isCloseTo(2500.0, within(1e-9));
        assertThat(perf.summary().effectiveOutputTokensPerSec()).isCloseTo(100.0, within(1e-9));
        assertThat(perf.summary().errorRate()).isCloseTo(0.75, within(1e-9));
        assertThat(perf.summary().retryRate()).isCloseTo(1.5, within(1e-9));

        assertThat(perf.failures().rateLimit429()).isEqualTo(1);
        assertThat(perf.failures().provider5xx()).isEqualTo(1);
        assertThat(perf.failures().timeout()).isEqualTo(1);
        assertThat(perf.failures().other()).isZero();
        assertThat(perf.failures().backoffRetries()).isEqualTo(6);

        assertThat(perf.queueAndProvision().avgRuntimeProvisionMs()).isCloseTo(1000.0, within(1e-9));
        assertThat(perf.queueAndProvision().runtimeProvisionSamples()).isEqualTo(2);
        assertThat(perf.queueAndProvision().avgClaimWaitMs()).isCloseTo(200.0, within(1e-9));
        assertThat(perf.queueAndProvision().claimWaitSamples()).isEqualTo(4);

        assertThat(perf.asyncWorkloads().activeSideQueries()).isEqualTo(1);
        assertThat(perf.asyncWorkloads().activeWorktrees()).isEqualTo(1);
        assertThat(perf.asyncWorkloads().activeOutputCaptures()).isEqualTo(1);

        assertThat(perf.models()).hasSize(1);
        ModelPerformanceEntry modelPerf = perf.models().getFirst();
        assertThat(modelPerf.effectiveOutputTokensPerSec()).isCloseTo(100.0, within(1e-9));
        assertThat(modelPerf.cacheHitUnknown()).isFalse();
        assertThat(modelPerf.cacheHitRate()).isCloseTo(0.5, within(1e-9));

        assertThat(executedSql).noneMatch(sql ->
                sql.toLowerCase().contains("ma_message")
                        || sql.toLowerCase().contains("ma_session_journal_tx"));

        // Model with TTFT-only failed samples reports null effectiveOutputTokensPerSec (never fabricates 0).
        service.recordSettledUsage(input(
                "tenant-a", "ws-2", "main", "ttft-only-model", HOUR_12,
                2, 0, 2, 500, 0, 0, 0, 0,
                900, 2, 0, 0, 0, 0, 0,
                0, 0, 2, 0, 0, 0, 0, 0, 0));
        PerformanceQueryResult ttftOnly = service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery("ws-2", "24h", null, null, 0, null, null));
        assertThat(ttftOnly.summary().avgTtftMs()).isCloseTo(450.0, within(1e-9));
        assertThat(ttftOnly.summary().avgGenerationMs()).isNull();
        assertThat(ttftOnly.summary().effectiveOutputTokensPerSec()).isNull();
    }

    @Test
    void usesTurnPhaseTimingsForQueueProvisionAveragesAndKeepsMissingSamplesUnavailable() {
        seedSession("tenant-a", "ws-1", "sess-phase-1");
        seedSession("tenant-a", "ws-1", "sess-phase-2");
        seedSession("tenant-a", "ws-1", "sess-private");
        jdbc.update("UPDATE ma_session SET owner_only = 1, owner_actor_key = 'other-actor'"
                        + " WHERE tenant_id = 'tenant-a' AND session_id = 'sess-private'");
        seedTurnPhase("tenant-a", "sess-phase-1", "turn-phase-1",
                HOUR_12 + 5 * 60_000L, "{\"claimWaitMs\":300,\"environmentProvisionMs\":900}");
        seedTurnPhase("tenant-a", "sess-phase-2", "turn-phase-2",
                HOUR_12 + 20 * 60_000L, "{\"claimWaitMs\":100,\"environmentProvisionMs\":1500}");
        seedTurnPhase("tenant-a", "sess-private", "turn-private",
                HOUR_12 + 25 * 60_000L,
                "{\"claimWaitMs\":9000,\"environmentProvisionMs\":20000}");

        PerformanceQueryResult perf = service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery("ws-1", "24h", null, null, 0, null, null));
        assertThat(perf.queueAndProvision().avgRuntimeProvisionMs()).isCloseTo(1200.0, within(1e-9));
        assertThat(perf.queueAndProvision().runtimeProvisionSamples()).isEqualTo(2);
        assertThat(perf.queueAndProvision().avgClaimWaitMs()).isCloseTo(200.0, within(1e-9));
        assertThat(perf.queueAndProvision().claimWaitSamples()).isEqualTo(2);
        assertThat(perf.hourlySeries()).hasSize(1);
        assertThat(perf.hourlySeries().getFirst().avgRuntimeProvisionMs())
                .isCloseTo(1200.0, within(1e-9));
        assertThat(perf.hourlySeries().getFirst().avgClaimWaitMs())
                .isCloseTo(200.0, within(1e-9));

        PerformanceQueryResult empty = service.queryPerformance(
                new TenantContext("tenant-a", "actor-1"),
                new PerformanceQuery("ws-2", "24h", null, null, 0, null, null));
        assertThat(empty.queueAndProvision().avgRuntimeProvisionMs()).isNull();
        assertThat(empty.queueAndProvision().runtimeProvisionSamples()).isZero();
        assertThat(empty.queueAndProvision().avgClaimWaitMs()).isNull();
        assertThat(empty.queueAndProvision().claimWaitSamples()).isZero();
    }

    @Test
    void validatesTimeWindowAndFiltersAndGroupsDailySeriesWithUtcOffset() {
        long utc23 = Instant.parse("2026-12-18T23:00:00Z").toEpochMilli();
        service.recordSettledUsage(input(
                "tenant-a", "ws-1", "schedule", "qwen3-coder", utc23,
                1, 1, 0, 200, 100, 0, 0, 0,
                100, 1, 400, 1, 100, 100, 400,
                0, 0, 0, 0, 0, 0, 0, 0, 0));

        // UTC+8 maps 2026-12-18T23:00Z to 2026-12-19 local date.
        UsageQueryResult utcPlus8 = service.queryUsage(
                new TenantContext("tenant-a", "actor-1"),
                new UsageQuery("ws-1", "today", null, null, 480, "schedule", "qwen3-coder"));
        assertThat(utcPlus8.dailySeries()).hasSize(1);
        assertThat(utcPlus8.dailySeries().getFirst().date()).isEqualTo("2026-12-19");

        // Invalid range and source filters return 400 invalid_usage_query.
        List<UsageQuery> invalidQueries = new ArrayList<>();
        invalidQueries.add(new UsageQuery(null, "bogus", null, null, 0, null, null));
        invalidQueries.add(new UsageQuery(null, "custom", HOUR_12, HOUR_11, 0, null, null));
        invalidQueries.add(new UsageQuery(null, "7d", null, null, 999, null, null));
        invalidQueries.add(new UsageQuery(null, "7d", null, null, 0, "unknown_source", null));
        for (UsageQuery bad : invalidQueries) {
            assertThatThrownBy(() -> service.queryUsage(new TenantContext("tenant-a", "actor-1"), bad))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(error -> {
                        ManagedAgentException ex = (ManagedAgentException) error;
                        assertThat(ex.getStatus()).isEqualTo(400);
                        assertThat(ex.getCode()).isEqualTo("invalid_usage_query");
                    });
        }
    }

    private static RollupDelta ownerDelta(
            String workspaceId,
            String ownerActorKey,
            String modelName,
            long requestsTotal,
            long promptTokens,
            long bucketHourMs) {
        return new RollupDelta(
                "tenant-a", bucketHourMs, workspaceId, ownerActorKey, "main",
                ManagedUsageRollupService.canonicalModelKey(modelName), modelName,
                requestsTotal, requestsTotal, 0L, promptTokens, 0L, 0L,
                promptTokens, requestsTotal,
                10L, 1L, 20L, 1L, 0L, 10L, 20L,
                0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, bucketHourMs);
    }

    private static RollupRecordInput input(
            String tenantId,
            String workspaceId,
            String sourceKind,
            String modelName,
            long occurredAtMs,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long cacheKnownRequests,
            long totalTtftMs,
            long ttftCount,
            long totalGenerationMs,
            long generationCount,
            long throughputOutputTokens,
            long throughputTtftMs,
            long throughputGenerationMs,
            long backoffRetries,
            long failures429,
            long failures5xx,
            long failuresTimeout,
            long failuresOther,
            long runtimeProvisionMsSum,
            long runtimeProvisionCount,
            long claimWaitMsSum,
            long claimWaitCount) {
        return new RollupRecordInput(
                tenantId, workspaceId, sourceKind, null, modelName, occurredAtMs,
                requestsTotal, requestsSuccess, requestsError,
                promptTokens, outputTokens, cachedTokens,
                cacheKnownPromptTokens, cacheKnownRequests,
                totalTtftMs, ttftCount, totalGenerationMs, generationCount,
                throughputOutputTokens, throughputTtftMs, throughputGenerationMs,
                backoffRetries, failures429, failures5xx, failuresTimeout, failuresOther,
                runtimeProvisionMsSum, runtimeProvisionCount, claimWaitMsSum, claimWaitCount);
    }

    private void seedWorkspace(String tenantId, String workspaceId, String displayName) {
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, 'storage-1', ?, ?, ?, 'ACTIVE')",
                tenantId, workspaceId, displayName,
                "cfg".getBytes(StandardCharsets.UTF_8),
                "pol".getBytes(StandardCharsets.UTF_8));
    }

    private void grantWorkspace(String tenantId, String workspaceId, String actorId, String role) {
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenantId, workspaceId, actorId, role);
    }

    private void seedSession(String tenantId, String workspaceId, String sessionId) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', ?, 1, 'storage-1', '.', ?, 1, ?, ?, 1, 1)",
                tenantId, sessionId, workspaceId,
                "ctx".getBytes(StandardCharsets.UTF_8),
                "cfg".getBytes(StandardCharsets.UTF_8),
                "pol".getBytes(StandardCharsets.UTF_8));
    }

    private void seedTurnPhase(
            String tenantId, String sessionId, String turnId, long occurredAtMs, String phaseJson) {
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified, phase_timings_json)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, 'COMPLETED', ?, ?, ?)",
                tenantId, sessionId, turnId, "prompt-" + turnId,
                "sha256:" + "1".repeat(64), occurredAtMs, occurredAtMs, phaseJson);
    }

    private void seedSideQuery(String tenantId, String sessionId, String queryId, String state) {
        String scope = tenantId + ":" + sessionId + ":actor-1";
        jdbc.update(
                "INSERT INTO ma_side_query (query_id, tenant_id, session_id, actor_id,"
                        + " actor_scope_ref, kind, trigger_kind, state, source_json,"
                        + " private_history_json, model_config_digest, processing_version,"
                        + " read_deadline_at, deadline_at, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'actor-1', ?, 'btw', 'manual', ?, '{}', '[]',"
                        + " 'sha256:0000', 'v1', 999999, 999999, 1, 1)",
                queryId, tenantId, sessionId, scope.getBytes(StandardCharsets.UTF_8), state);
    }

    private void seedWorktree(
            String tenantId, String workspaceId, String sessionId, String worktreeId, String state) {
        String paddedId = String.format("%-32s", worktreeId).replace(' ', '0');
        jdbc.update(
                "INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id,"
                        + " storage_id, physical_id, worktree_id, owner_actor_key, state,"
                        + " revision, plan_json, operation_id, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'storage-1', ?, ?, 'actor-1', ?, 1, '{}', 'op-1', 1, 1)",
                tenantId, sessionId, workspaceId,
                "phys".getBytes(StandardCharsets.UTF_8), paddedId, state);
    }

    private void seedOutputCapture(
            String tenantId, String workspaceId, String sessionId, String pubId, String state) {
        String scope = tenantId + ":" + workspaceId + ":" + sessionId;
        jdbc.update(
                "INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                        + " publication_id, execution_call_id, capture_id, binding_json,"
                        + " binding_digest, token_hash, state, capture_bytes, producer_bytes,"
                        + " admission_bytes)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, 1024, 1024, 1024)",
                scope.getBytes(StandardCharsets.UTF_8),
                tenantId, workspaceId, sessionId, pubId,
                "call-" + pubId, "cap-" + pubId,
                "a".repeat(64), "b".repeat(64), state);
    }

    private static DataSource createDataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:usage-rollup-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        source.setUser("sa");
        source.setPassword("");
        return source;
    }
}
