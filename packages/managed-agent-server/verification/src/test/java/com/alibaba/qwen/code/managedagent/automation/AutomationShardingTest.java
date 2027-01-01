package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.AutomationHarnessFake;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.DueCursor;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.RejectedExecutionException;

import static org.assertj.core.api.Assertions.assertThat;

class AutomationShardingTest {
    private static final long START = Instant.parse("2026-06-01T10:00:00Z").toEpochMilli();
    private static final long DUE = START + 60_000;
    private static final String SLOT = "schedule:2026-06-01T10:01:00Z";

    DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:shards-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    private void arm(JdbcTemplate jdbc, String id, Long next) {
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                + " record_revision, definition_revision, definition_digest, goal, cron, timezone, session_mode,"
                + " overlap, catch_up, is_enabled, state, armed_at, watermark_slot, next_fire_at, fence,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'session', 'ws', 'actor', 1, 1, 'digest',"
                + " 'Goal', '* * * * *', 'UTC', 'default', 'allow', 'none', TRUE, 'live', ?, ?, ?, 7, ?, ?)",
                id, START, START, next, START, START);
    }

    @Test
    void upgradesPopulatedV28WithMatchingScheduleAndOccurrenceShards() {
        var source = source();
        var schema = new ManagedSchemaConfiguration();
        var before = ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "28") <= 0)
                .toList();
        var tables = ManagedSchema.canonicalTargetTables(before);
        schema.migrationStrategy(source, before, tables).migrate(Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).target("28").load());
        assertThat(ManagedSchema.schemaVersion(source, before, tables)).isEqualTo(28);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        for (String id : List.of("asch_00", "asch_7F", "asch_80", "asch_ff", "asch_bz", "old", "otherff")) {
            arm(jdbc, id, DUE);
            jdbc.update("INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key, run_id,"
                    + " session_id, slot, trigger_kind, outcome, definition_revision, fence, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', ?, ?, 'run', 'session', ?, 'scheduled', 'firing', 1, 7, ?, ?)",
                    id, SLOT, DUE, START, START);
        }
        schema.freshManagedSchema(source).migrate(Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load());
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(31);
        assertThat(jdbc.queryForList("SELECT s.shard_id FROM ma_schedule s JOIN ma_schedule_occurrence o"
                + " ON s.tenant_id = o.tenant_id AND s.schedule_id = o.schedule_id AND s.shard_id = o.shard_id"
                + " WHERE s.watermark_slot = ? AND s.next_fire_at = ? AND s.fence = 7 AND o.fence = 7"
                + " AND o.occurrence_key = ? AND o.outcome = 'firing' ORDER BY s.schedule_id",
                Integer.class, START, DUE, SLOT)).containsExactly(0, 127, 128, 0, 255, 0, 0);
        var store = new JdbcAutomationLedgerStore(jdbc);
        var upper = new AutomationShards(List.of(128, 255));
        assertThat(store.findArmed(DUE, 1, Set.of(), Set.of(), false,
                new DueCursor(DUE, "asch_ff", "tenant"), upper)).extracting(ScheduleRow::scheduleId)
                .containsExactly("asch_80");
        jdbc.update("UPDATE ma_schedule SET is_enabled = FALSE, state = 'retired' WHERE schedule_id = 'asch_ff'");
        assertThat(store.findFiringSchedules(DUE, 10, upper)).extracting(ScheduleRow::scheduleId)
                .containsExactlyInAnyOrder("asch_80", "asch_ff");
        assertThat(store.deliveryBacklog(DUE, 10, upper).byTenant()).containsExactlyEntriesOf(Map.of("tenant", 2L));
    }

    private JdbcTemplate freshLedger() {
        var source = source();
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'session', 'agent', 0, 0)");
        return jdbc;
    }

    @Test
    void membershipChangesDoNotReplayARejectedFirstPageForever() {
        var jdbc = freshLedger();
        var store = new JdbcAutomationLedgerStore(jdbc);
        store.renewScheduler("b", 60_000);
        int shard = AutomationShards.ownedBy(List.of("a", "b"), "a").ids().getFirst();
        String prefix = "asch_%02x".formatted(shard);
        long now = DUE + 60_000;
        for (int i = 0; i < 4; i++) {
            arm(jdbc, prefix + i, DUE);
        }
        arm(jdbc, prefix + "4", now);
        jdbc.update("UPDATE ma_schedule SET shard_id = ?", shard);
        jdbc.update("UPDATE ma_schedule SET watermark_slot = ? WHERE schedule_id = ?", DUE, prefix + "4");
        var settings = new ManagedAgentProperties.Automation();
        settings.setShardingEnabled(true);
        settings.setScannerThreads(1);
        settings.setScannerQueueCapacity(1);
        var scanner = new AutomationScanner(store, new AutomationScannerTest.FakeConnector(new AutomationHarnessFake()),
                settings, () -> now, "a", Runnable::run, task -> { throw new RejectedExecutionException(); });
        scanner.scan();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule WHERE fence = 8", Integer.class))
                .isEqualTo(4);
        assertThat(store.deliveryBacklog(now, 2).pending()).isZero();
        assertThat(jdbc.update("UPDATE ma_automation_scheduler SET lease_until = 0 WHERE node_id = 'b'"))
                .isEqualTo(1);
        scanner.scan();
        assertThat(store.findFiringSchedules(now, 10)).extracting(ScheduleRow::scheduleId)
                .containsExactly(prefix + "4");
    }

    private AutomationScannerTest.FakeConnector recordingConnector(List<String> calls) {
        return new AutomationScannerTest.FakeConnector(new AutomationHarnessFake()) {
            @Override
            public Map<String, Object> runAutomationOperation(String tenant, String session, Map<String, Object> body) {
                assertThat(body.get("kind")).isEqualTo("fire_run");
                assertThat(body.get("occurrenceKey")).isEqualTo(SLOT);
                calls.add((String) body.get("scheduleId"));
                return Map.of("operationId", body.get("operationId"), "state", "settled");
            }
        };
    }

    @Test
    void failedDiscoveryLetsAPeerTakeOverWhileTheOwnerKeepsScanning() {
        var jdbc = freshLedger();
        var store = new JdbcAutomationLedgerStore(jdbc);
        store.renewScheduler("a", 60_000);
        store.renewScheduler("b", 600_000);
        int shard = store.schedulerShards("b").ids().getFirst();
        String id = "asch_%02x".formatted(shard);
        arm(jdbc, id, DUE);
        jdbc.update("UPDATE ma_schedule SET shard_id = ?", shard);
        var settings = new ManagedAgentProperties.Automation();
        settings.setShardingEnabled(true);
        var calls = new ArrayList<String>();
        var connector = recordingConnector(calls);
        var failing = new JdbcAutomationLedgerStore(jdbc) {
            int attempts;

            @Override
            public DeliveryBacklog deliveryBacklog(long now, long capacity, AutomationShards shards) {
                if (++attempts <= 2) {
                    throw new QueryTimeoutException("backlog timeout");
                }
                return super.deliveryBacklog(now, capacity, shards);
            }
        };
        var owner = new AutomationScanner(failing, connector, settings, () -> DUE, "b");
        var survivor = new AutomationScanner(store, connector, settings, () -> DUE, "a");
        String heartbeat = "SELECT lease_until FROM ma_automation_scheduler WHERE node_id = 'b'";
        Long expiry = jdbc.queryForObject(heartbeat, Long.class);
        owner.scan();
        assertThat(jdbc.queryForObject(heartbeat, Long.class)).isEqualTo(expiry);
        survivor.scan();
        assertThat(calls).isEmpty();
        jdbc.update("UPDATE ma_automation_scheduler SET lease_until = 0 WHERE node_id = 'b'");
        owner.scan();
        assertThat(failing.attempts).isEqualTo(2);
        assertThat(store.schedulerShards("a")).isEqualTo(AutomationShards.ALL);
        survivor.scan();
        assertThat(jdbc.queryForList("SELECT outcome FROM ma_schedule_occurrence WHERE schedule_id = ?"
                + " AND occurrence_key = ?", String.class, id, SLOT)).containsExactly("fired");
        owner.scan();
        assertThat(store.schedulerShards("a").ids()).doesNotContain(shard);
        assertThat(calls).containsExactly(id);
    }

    @Test
    void survivorTakesOverHeldDeliveriesWithoutBlockingItsOwnTenantOrDuplicatingTheSlot() {
        var jdbc = freshLedger();
        var owners = List.of("a", "b");
        var first = AutomationShards.ownedBy(owners, "a");
        var second = AutomationShards.ownedBy(owners, "b");
        var schedules = new ArrayList<String>();
        for (int shard : List.of(first.ids().get(0), first.ids().get(1), second.ids().get(0),
                second.ids().get(1), second.ids().get(2), second.ids().get(3))) {
            String id = "asch_%02x".formatted(shard);
            arm(jdbc, id, schedules.size() == 1 ? null : DUE);
            jdbc.update("UPDATE ma_schedule SET shard_id = ? WHERE schedule_id = ?", shard, id);
            schedules.add(id);
        }
        var settings = new ManagedAgentProperties.Automation();
        settings.setShardingEnabled(true);
        settings.setScannerThreads(1);
        settings.setScannerQueueCapacity(1);
        var calls = new ArrayList<String>();
        var connector = recordingConnector(calls);
        var store = new JdbcAutomationLedgerStore(jdbc);
        store.renewScheduler("a", 60_000);
        assertThat(store.schedulerShards("a")).isEqualTo(AutomationShards.ALL);
        var survivor = new AutomationScanner(store, connector, settings, () -> DUE, "a");
        var held = new ArrayList<Runnable>();
        var other = new AutomationScanner(new JdbcAutomationLedgerStore(jdbc), connector,
                settings, () -> DUE, "b", Runnable::run, held::add);
        other.scan();
        assertThat(held).hasSize(4);
        assertThat(store.deliveryBacklog(DUE, 2).pending()).isEqualTo(4);
        assertThat(store.deliveryBacklog(DUE, 2, first).pending()).isZero();
        survivor.scan();
        assertThat(calls).containsExactlyInAnyOrderElementsOf(schedules.subList(0, 2));
        assertThat(store.deliveryBacklog(DUE, 2).pending()).isEqualTo(4);
        assertThat(jdbc.update("UPDATE ma_automation_scheduler SET lease_until = 0 WHERE node_id = 'b'"))
                .isEqualTo(1);
        survivor.scan();
        assertThat(store.deliveryBacklog(DUE, 2).pending()).isZero();
        assertThat(jdbc.queryForList("SELECT node_id FROM ma_automation_scheduler", String.class)).containsExactly("a");
        held.forEach(Runnable::run);
        assertThat(calls).containsExactlyInAnyOrderElementsOf(schedules);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule_occurrence WHERE outcome = 'fired'"
                + " AND occurrence_key = ?", Integer.class, SLOT)).isEqualTo(6);
    }
}
