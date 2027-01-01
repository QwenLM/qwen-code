package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.AutomationHarnessFake;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.DueCursor;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedAutomationCapacityMySqlIT {
    private static final String PREFIX = "managed.automation.capacity.";
    private static final long T0 = Instant.parse("2026-06-01T10:00:00Z").toEpochMilli();
    private static final long NOW = T0 + 61_000L;
    private static final String SLOT = "schedule:2026-06-01T10:01:00Z";
    private static final int PAGE = 100;
    private final ObjectMapper json = new ObjectMapper();

    @Test
    @EnabledIfSystemProperty(named = "managed.automation.capacity.enabled", matches = "true")
    void measuresScannerDiscoveryRowPoolAndMultiScannerRace() throws Exception {
        List<Integer> sizes = sizes("schedule-sizes", "100,1000,5000", 100_000);
        List<Integer> pools = sizes("pool-sizes", "1,4,8", 32);
        int scanners = Integer.parseInt(System.getProperty(PREFIX + "scanner-count", "2"));
        int delay = Integer.parseInt(System.getProperty(PREFIX + "harness-delay-ms", "5"));
        assertThat(scanners).isBetween(2, 16);
        assertThat(delay).isBetween(0, 250);
        String filename = System.getProperty(PREFIX + "output", "managed-automation-capacity-t0.json");
        assertThat(filename).matches("[A-Za-z0-9][A-Za-z0-9_-]{0,100}\\.json");
        Path output = Path.of("target", filename);
        assertThat(output).doesNotExist();
        ObjectNode report = json.createObjectNode()
                .put("scope", "MySQL scanner tick, shared Druid pool, simulated Harness; not end-to-end capacity")
                .put("createdAt", Instant.now().toString()).put("scannerCount", scanners)
                .put("harnessDelayMs", delay).put("javaVersion", System.getProperty("java.version"));
        report.set("datasetSizes", json.valueToTree(sizes));
        report.set("poolSizes", json.valueToTree(pools));
        var discovery = report.putArray("discovery");
        var rowPool = report.putArray("rowPool");
        var race = report.putArray("scannerRace");
        Path progress = output.resolveSibling(filename + ".jsonl");
        try (var log = Files.newBufferedWriter(progress, StandardOpenOption.CREATE_NEW);
                var db = new IsolatedManagedSchemaMySqlTestDatabase();
                var source = new DruidDataSource()) {
            ManagedSchema.initialize(db.source());
            source.setUrl(db.url());
            source.setUsername(System.getProperty("mysql.user"));
            source.setPassword(System.getProperty("mysql.password", ""));
            source.setMaxActive(Math.max(32, scanners * 4));
            source.setMaxWait(10_000);
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
            String version = jdbc.queryForObject("SELECT VERSION()", String.class);
            assertThat(version).startsWith("8.4.");
            report.put("serverVersion", version).put("maxConnections", source.getMaxActive());
            seedSession(jdbc, "capacity");
            long started = System.nanoTime();
            long annual = Instant.parse("2027-01-01T00:00:00Z").toEpochMilli();
            for (int i = 0; i < 1000; i++) {
                assertThat(CronSlots.nextSlotAfter(CronSlots.compile("0 0 1 1 *"),
                        java.time.ZoneOffset.UTC, T0 + i)).hasValue(annual);
            }
            report.put("coldAnnual1000Ms", (System.nanoTime() - started) / 1e6);
            measureTenantBacklog(jdbc, report);
            report.set("backpressure", measureBackpressure(jdbc));
            report.set("concurrentPressure", measureConcurrentPressure(jdbc));
            measure(jdbc, 1, 4, delay);
            for (int sample = 0; sample < 3; sample++) {
                for (int pool : pools) {
                    rowPool.add(measure(jdbc, 1, pool, delay));
                }
                race.add(measure(jdbc, scanners, 4, delay));
                log.write(report + "\n");
                log.flush();
            }
            var store = new JdbcAutomationLedgerStore(jdbc);
            for (int size : sizes) {
                seed(jdbc, size);
                store.findArmed(NOW, PAGE);
                for (int sample = 0; sample < 5; sample++) {
                    long start = System.nanoTime();
                    var rows = store.findArmed(NOW, PAGE);
                    double ms = (System.nanoTime() - start) / 1e6;
                    assertThat(rows).hasSize(Math.min(size, PAGE));
                    long hits = rows.stream().filter(row -> "* * * * *".equals(row.cron())).count();
                    discovery.addObject().put("size", size).put("returnedRows", rows.size())
                            .put("dueTotal", Math.min(size, PAGE)).put("dueInPage", hits)
                            .put("createdAt", Instant.now().toString()).put("durationMs", ms);
                }
                log.write(report + "\n");
                log.flush();
            }
        }
        Files.writeString(output, json.writerWithDefaultPrettyPrinter().writeValueAsString(report)
                + System.lineSeparator(), StandardOpenOption.CREATE_NEW);
    }

    private void measureTenantBacklog(JdbcTemplate jdbc, ObjectNode report) {
        var store = new JdbcAutomationLedgerStore(jdbc);
        var samples = report.putArray("tenantBacklog");
        for (int tenants : List.of(100, 1000, 10000)) {
            jdbc.batchUpdate("INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key,"
                            + " run_id, session_id, trigger_kind, outcome, definition_revision, fence,"
                            + " next_retry_at, gmt_create, gmt_modified)"
                            + " VALUES (?, 'rule', ?, ?, 'session', 'manual', 'firing', 1, 1, ?, ?, ?)",
                    IntStream.range(0, tenants * 10).boxed().toList(), 1000, (ps, i) -> {
                        ps.setString(1, "sample-" + i / 10);
                        ps.setString(2, "manual:" + i);
                        ps.setString(3, "run-" + i);
                        ps.setLong(4, i % 2 == 0 ? NOW : NOW + 30_000);
                        ps.setLong(5, T0);
                        ps.setLong(6, T0);
                    });
            store.deliveryBacklog(NOW, 104);
            for (int sample = 0; sample < 5; sample++) {
                long start = System.nanoTime();
                var backlog = store.deliveryBacklog(NOW, 104);
                double ms = (System.nanoTime() - start) / 1e6;
                assertThat(backlog.byTenant()).hasSize(tenants);
                assertThat(backlog.pending()).isEqualTo(10L * tenants);
                assertThat(backlog.readyPressure()).isEqualTo(5L * tenants);
                samples.addObject().put("tenants", tenants).put("pending", backlog.pending())
                        .put("durationMs", ms);
            }
            jdbc.update("DELETE FROM ma_schedule_occurrence WHERE tenant_id LIKE 'sample-%'");
        }
    }

    @Test
    void aRejectedFullPageDoesNotStarveTheNextSchedule() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(db.source());
            seedSession(jdbc, "capacity");
            seed(jdbc, PAGE + 1);
            jdbc.update("UPDATE ma_schedule SET armed_at = ?, next_fire_at = ?"
                    + " WHERE schedule_id <> 'schedule-0'", T0 - 60_000, T0);
            jdbc.update("UPDATE ma_schedule SET cron = '* * * * *', next_fire_at = ?"
                    + " WHERE schedule_id = 'schedule-0'", T0 + 60_000);
            var store = new JdbcAutomationLedgerStore(jdbc);
            var scanner = new AutomationScanner(store, new TimedConnector(0),
                    new ManagedAgentProperties.Automation(), () -> NOW, "busy", Runnable::run,
                    task -> { throw new java.util.concurrent.RejectedExecutionException(); });
            scanner.scan();
            assertThat(store.findFiringSchedules(NOW, PAGE)).isEmpty();
            scanner.scan();
            assertThat(store.findFiringSchedules(NOW, PAGE)).singleElement()
                    .satisfies(row -> assertThat(row.scheduleId()).isEqualTo("schedule-0"));
        }
    }

    @Test
    void dueCursorResumesWithinATieThenContinuesToTheNextSlot() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(db.source());
            seed(jdbc, 4);
            jdbc.update("UPDATE ma_schedule SET tenant_id = 'second', schedule_id = 'schedule-1'"
                    + " WHERE schedule_id = 'schedule-0'");
            jdbc.update("UPDATE ma_schedule SET next_fire_at = ?, schedule_id = 'schedule-0'"
                    + " WHERE schedule_id = 'schedule-3'", T0 + 120_000);
            var store = new JdbcAutomationLedgerStore(jdbc);
            var cursor = new DueCursor(T0 + 60_000, "schedule-1", "capacity");
            var page = store.findArmed(T0 + 120_000, PAGE, Set.of(), Set.of(), false, cursor);
            assertThat(page).extracting(row -> row.tenantId() + "/" + row.scheduleId())
                    .containsExactly("second/schedule-1", "capacity/schedule-2", "capacity/schedule-0");
        }
    }

    @Test
    void reservesTenSlotsForInitializationOnAFullDuePage() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(db.source());
            seed(jdbc, 120);
            var store = new JdbcAutomationLedgerStore(jdbc);
            jdbc.update("UPDATE ma_schedule SET next_fire_at = NULL WHERE cron = '0 12 * * *'");
            var page = store.findArmed(NOW, PAGE);
            assertThat(page).hasSize(PAGE);
            assertThat(page.stream().filter(row -> row.nextFireAt() == null).count()).isEqualTo(10);
            jdbc.update("UPDATE ma_schedule SET next_fire_at = NULL");
            jdbc.update("UPDATE ma_schedule SET gmt_modified = ? WHERE schedule_id = 'schedule-99'", T0 - 1);
            var cold = store.findArmed(NOW, PAGE);
            assertThat(cold).hasSize(PAGE);
            assertThat(cold.getFirst().scheduleId()).isEqualTo("schedule-99");
        }
    }

    @Test
    void aTenantAtItsBacklogLimitDoesNotBlockAnotherTenant() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(db.source());
            seedSession(jdbc, "capacity");
            seed(jdbc, 7);
            var settings = new ManagedAgentProperties.Automation();
            settings.setScannerThreads(1);
            settings.setScannerQueueCapacity(1);
            var store = new JdbcAutomationLedgerStore(jdbc);
            var connector = new TimedConnector(0);
            var blocked = new ArrayList<Runnable>();
            new AutomationScanner(store, connector, settings, () -> NOW,
                    "blocked", Runnable::run, blocked::add).scan();
            long capacity = settings.getScannerThreads() + settings.getScannerQueueCapacity();
            var ready = store.deliveryBacklog(NOW, capacity);
            assertThat(ready.pending()).isEqualTo(4);
            assertThat(ready.byTenant()).containsExactlyEntriesOf(Map.of("capacity", 4L));
            assertThat(ready.readyPressure()).isEqualTo(capacity);
            jdbc.update("UPDATE ma_schedule_occurrence SET next_retry_at = ?", NOW + 30_000L);
            seedSession(jdbc, "healthy");
            jdbc.update("UPDATE ma_schedule SET tenant_id = 'healthy' WHERE schedule_id = 'schedule-6'");
            new AutomationScanner(store, connector, settings, () -> NOW, "healthy").scan();
            assertThat(connector.calls).containsExactly("schedule-6");
            var deferred = store.deliveryBacklog(NOW, capacity);
            assertThat(deferred.pending()).isEqualTo(4);
            assertThat(deferred.byTenant()).containsExactlyEntriesOf(Map.of("capacity", 4L));
            assertThat(deferred.readyPressure()).isZero();
        }
    }

    private ObjectNode measureBackpressure(JdbcTemplate jdbc) throws Exception {
        seed(jdbc, 6);
        var store = new JdbcAutomationLedgerStore(jdbc);
        var connector = new TimedConnector(0);
        var settings = new ManagedAgentProperties.Automation();
        settings.setScannerThreads(1);
        settings.setScannerQueueCapacity(1);
        List<Runnable> held = new ArrayList<>();
        var producer = new AutomationScanner(store, connector, settings, () -> NOW,
                "producer", Runnable::run, task -> {
                    if (held.size() >= 2) {
                        throw new java.util.concurrent.RejectedExecutionException();
                    }
                    held.add(task);
                });
        producer.scan();
        var peer = new AutomationScanner(store, connector, settings, () -> NOW,
                "peer", Runnable::run, task -> {
                    throw new java.util.concurrent.RejectedExecutionException();
                });
        for (int i = 0; i < 20; i++) {
            (i % 2 == 0 ? peer : producer).scan();
            assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isEqualTo(4);
            assertThat(store.findArmed(NOW, PAGE)).hasSize(2);
        }
        var backlog = store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity());
        assertThat(backlog.pending()).isEqualTo(4);
        assertThat(backlog.oldestCreatedAt()).isEqualTo(NOW);
        assertThat(store.findArmed(NOW, PAGE)).hasSize(2);
        assertThat(held).hasSize(2);
        assertThat(connector.calls).isEmpty();
        held.forEach(Runnable::run);
        held.clear();
        assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isEqualTo(2);
        var newIds = store.findArmed(NOW, PAGE).stream().map(row -> row.scheduleId()).toList();
        producer.scan();
        assertThat(store.findArmed(NOW, PAGE)).isEmpty();
        assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isEqualTo(4);
        assertThat(held).hasSize(2);
        held.removeFirst().run();
        assertThat(connector.calls).hasSize(3).doesNotContainAnyElementsOf(newIds);
        held.removeFirst().run();
        assertThat(connector.calls).hasSize(4).containsAnyElementsOf(newIds);
        var replacement = new AutomationScanner(store, connector, settings, () -> NOW, "replacement");
        var other = new AutomationScanner(store, connector, settings, () -> NOW, "other");
        producer.scan();
        assertThat(held).hasSize(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var start = new CountDownLatch(1);
            var scans = List.of(replacement, other).stream().map(scanner -> pool.submit(() -> {
                start.await();
                scanner.scan();
                return null;
            })).toList();
            start.countDown();
            for (var scan : scans) {
                scan.get(30, TimeUnit.SECONDS);
            }
        }
        assertThat(connector.calls).hasSize(6);
        held.forEach(Runnable::run);
        assertThat(connector.calls).hasSize(6).doesNotHaveDuplicates();
        assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isZero();
        assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).oldestCreatedAt()).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule_occurrence"
                + " WHERE outcome = 'fired'", Integer.class)).isEqualTo(6);
        return json.createObjectNode().put("pendingAtLimit", backlog.pending())
                .put("deliveredAfterTakeover", connector.calls.size());
    }

    private ObjectNode measureConcurrentPressure(JdbcTemplate jdbc) throws Exception {
        seed(jdbc, PAGE);
        var store = new JdbcAutomationLedgerStore(jdbc);
        var settings = new ManagedAgentProperties.Automation();
        settings.setScannerThreads(4);
        settings.setScannerQueueCapacity(8);
        var connector = new TimedConnector(0);
        var held = new ConcurrentLinkedQueue<Runnable>();
        var first = new AutomationScanner(store, connector, settings, () -> NOW,
                "first", Runnable::run, held::add);
        var sampled = new CountDownLatch(1);
        var resume = new CountDownLatch(1);
        // Suspend one node between the shared backlog read and candidate discovery.
        var delayed = new JdbcAutomationLedgerStore(jdbc) {
            @Override
            public DeliveryBacklog deliveryBacklog(long now, long capacity, AutomationShards shards) {
                var snapshot = super.deliveryBacklog(now, capacity, shards);
                sampled.countDown();
                try {
                    assertThat(resume.await(60, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    throw new AssertionError(error);
                }
                return snapshot;
            }
        };
        var second = new AutomationScanner(delayed, connector, settings, () -> NOW,
                "second", Runnable::run, held::add);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var scan = pool.submit(second::scan);
            try {
                assertThat(sampled.await(10, TimeUnit.SECONDS)).isTrue();
                first.scan();
                assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isEqualTo(24);
            } finally {
                resume.countDown();
            }
            scan.get(60, TimeUnit.SECONDS);
        }
        long peak = store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending();
        assertThat(peak).isBetween(24L, 48L);
        for (int round = 0; round < 20; round++) {
            first.scan();
            second.scan();
            assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isEqualTo(peak);
        }
        assertThat(connector.calls).isEmpty();
        var recovery = new AutomationScanner(store, connector, settings, () -> NOW, "recovery");
        for (int round = 0; round < 6 && connector.calls.size() < PAGE; round++) {
            recovery.scan();
        }
        assertThat(connector.calls).hasSize(PAGE);
        held.forEach(Runnable::run);
        assertThat(connector.calls).doesNotHaveDuplicates().hasSize(PAGE);
        assertThat(store.deliveryBacklog(NOW, settings.getScannerThreads() + settings.getScannerQueueCapacity()).pending()).isZero();
        assertThat(store.findArmed(NOW, PAGE)).isEmpty();
        return json.createObjectNode().put("softLimit", 24).put("peakPending", peak)
                .put("blockedRounds", 20).put("uniqueDeliveries", connector.calls.size());
    }

    private ObjectNode measure(JdbcTemplate jdbc, int scanners, int pool, int delay) throws Exception {
        try (var ticks = Executors.newFixedThreadPool(scanners)) {
            seed(jdbc, PAGE);
            var store = new JdbcAutomationLedgerStore(jdbc);
            var connector = new TimedConnector(delay);
            var settings = new ManagedAgentProperties.Automation();
            settings.setEnabled(true);
            var ready = new CountDownLatch(scanners);
            var start = new CountDownLatch(1);
            var results = IntStream.range(0, scanners).mapToObj(index -> ticks.submit(() -> {
                try (var rows = Executors.newFixedThreadPool(pool)) {
                    var scanner = new AutomationScanner(store, connector, settings,
                            () -> NOW, "capacity-" + index, rows);
                    ready.countDown();
                    assertThat(start.await(10, TimeUnit.SECONDS)).isTrue();
                    return scanner.tick(NOW);
                }
            })).toList();
            assertThat(ready.await(10, TimeUnit.SECONDS)).isTrue();
            long started = System.nanoTime();
            start.countDown();
            List<Integer> fires = new ArrayList<>();
            for (var result : results) {
                fires.add(result.get(60, TimeUnit.SECONDS));
            }
            double ms = (System.nanoTime() - started) / 1e6;
            int fired = fires.stream().mapToInt(Integer::intValue).sum();
            assertThat(fired).isEqualTo(PAGE);
            var expected = jdbc.queryForList("SELECT schedule_id FROM ma_schedule", String.class);
            assertThat(expected).hasSize(PAGE);
            assertThat(connector.calls).containsExactlyInAnyOrderElementsOf(expected);
            var settled = jdbc.queryForList("SELECT schedule_id FROM ma_schedule_occurrence"
                    + " WHERE tenant_id = 'capacity' AND outcome = 'fired' AND occurrence_key = ?"
                    + " AND slot = ?", String.class, SLOT, T0 + 60_000L);
            assertThat(settled).containsExactlyInAnyOrderElementsOf(expected);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule_occurrence",
                    Integer.class)).isEqualTo(PAGE);
            return json.createObjectNode().put("createdAt", Instant.now().toString())
                    .put("scannerCount", scanners).put("poolSize", pool).put("durationMs", ms)
                    .put("fired", fired).put("firesPerSecond", 1000.0 * fired / ms)
                    .put("connectorCalls", connector.calls.size()).put("terminalOccurrences", settled.size())
                    .put("duplicateOccurrences", settled.size() - settled.stream().distinct().count())
                    .put("maxConnectorConcurrency", connector.maximum.get())
                    .set("firesByScanner", json.valueToTree(fires));
        }
    }

    private void seedSession(JdbcTemplate jdbc, String tenant) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, 'session', 'agent', ?, ?)", tenant, T0, T0);
    }

    private void seed(JdbcTemplate jdbc, int size) {
        jdbc.update("DELETE FROM ma_schedule_occurrence WHERE tenant_id = 'capacity'");
        jdbc.update("DELETE FROM ma_schedule WHERE tenant_id = 'capacity'");
        jdbc.batchUpdate("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id,"
                + " actor_id, record_revision, definition_revision, definition_digest, goal, cron,"
                + " timezone, session_mode, overlap, catch_up, is_enabled, state, armed_at, next_fire_at, gmt_create, gmt_modified)"
                + " VALUES ('capacity', ?, 'session', 'workspace', 'actor', 1, 1, 'digest', 'Goal',"
                + " ?, 'UTC', 'default', 'allow', 'none', TRUE, 'live', ?, ?, ?, ?)",
                IntStream.range(0, size).boxed().toList(), 1000, (statement, i) -> {
                    statement.setString(1, "schedule-" + i);
                    boolean due = i >= size - PAGE;
                    statement.setString(2, due ? "* * * * *" : "0 12 * * *");
                    statement.setLong(3, T0);
                    statement.setLong(4, due ? T0 + 60_000L : T0 + 2 * 60 * 60_000L);
                    statement.setLong(5, T0);
                    statement.setLong(6, T0 + i / 10);
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule", Integer.class)).isEqualTo(size);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule WHERE cron = '* * * * *'",
                Integer.class)).isEqualTo(Math.min(size, PAGE));
    }

    private List<Integer> sizes(String key, String fallback, int max) {
        var values = Arrays.stream(System.getProperty(PREFIX + key, fallback).split(",", -1))
                .map(String::trim).map(Integer::parseInt).toList();
        assertThat(values).as(key).doesNotHaveDuplicates().allMatch(n -> n > 0 && n <= max);
        return values;
    }

    private static final class TimedConnector extends AutomationScannerTest.FakeConnector {
        private final int delay;
        private final ConcurrentLinkedQueue<String> calls = new ConcurrentLinkedQueue<>();
        private final AtomicInteger active = new AtomicInteger();
        private final AtomicInteger maximum = new AtomicInteger();

        private TimedConnector(int delay) {
            super(new AutomationHarnessFake());
            this.delay = delay;
        }

        @Override
        public Map<String, Object> runAutomationOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            if ("fire_run".equals(body.get("kind"))) {
                assertThat(body.get("occurrenceKey")).isEqualTo(SLOT);
                calls.add((String) body.get("scheduleId"));
                maximum.accumulateAndGet(active.incrementAndGet(), Math::max);
                try {
                    Thread.sleep(delay);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                } finally {
                    active.decrementAndGet();
                }
            }
            return Map.of("operationId", body.get("operationId"), "state", "settled");
        }
    }
}
