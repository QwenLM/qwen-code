package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository.ChannelDelivery;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.PendingChild;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.time.Duration;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// Java instances whose clocks disagree by ten minutes share one database. The time a caller passes
// only stamps rows: who holds a claim, and when a retry is due, follow the database clock.
class ClaimDatabaseClockTest {
    private static final long SKEW = Duration.ofMinutes(10).toMillis();
    private static final long LEASE = 30_000;

    private final long ahead = System.currentTimeMillis() + SKEW;
    private final long behind = System.currentTimeMillis() - SKEW;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:claim-clock-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
    }

    @Test
    void childResultRelaysAgreeOnClaimsAndRetries() {
        record("child_run", "run");
        var store = new JdbcChildResultRelayStore(jdbc);

        var held = store.claim("tenant", "session", "run", "key", "a", LEASE, behind);
        assertThat(store.findPendingChildren("b", 10)).isEmpty();
        assertThat(store.claim("tenant", "session", "run", "key", "b", LEASE, ahead)).isNull();

        store.scheduleRetry(held, "a", 5_000, LEASE, ahead);
        assertThat(store.findPendingChildren("a", 10)).isEmpty();
        assertThat(store.claim("tenant", "session", "run", "key", "a", LEASE, ahead)).isNull();
        elapse("ma_operation", 5_000);
        assertThat(store.findPendingChildren("a", 10)).extracting(PendingChild::childRunId).containsExactly("run");
        assertThat(store.claim("tenant", "session", "run", "key", "b", LEASE, ahead)).isNull();

        // A renewal runs from the database time, not from the claim's end.
        elapse("ma_operation", LEASE - 10_000);
        assertThat(store.renew(held, "a", LEASE)).isTrue();
        elapse("ma_operation", LEASE - 5_000);
        assertThat(store.claim("tenant", "session", "run", "key", "b", LEASE, ahead)).isNull();

        // A step that outlived its lease still lands while nobody else took the row.
        elapse("ma_operation", LEASE);
        store.advance(held, "a", "watching", "child", 0, null, LEASE, behind);
        assertThat(store.find("tenant", "session", "run").state()).isEqualTo("watching");

        elapse("ma_operation", LEASE + 1);
        assertThat(store.claim("tenant", "session", "run", "key", "b", LEASE, behind)).isNotNull();
        assertThat(store.renew(held, "a", LEASE)).isFalse();
        store.classify(held, "a", "unknown", "stale", ahead);
        assertThat(store.find("tenant", "session", "run").state()).isEqualTo("watching");
    }

    @Test
    void sessionMessageRelaysAgreeOnClaimsAndRetries() {
        record("session_message", "message");
        var store = new JdbcSessionMessageRelayStore(jdbc);

        var held = store.claim("tenant", "session", "message", "a", LEASE, behind);
        assertThat(held).isNotNull();
        assertThat(store.findPendingMessages("b", 10)).isEmpty();
        assertThat(store.claim("tenant", "session", "message", "b", LEASE, ahead)).isNull();

        store.scheduleRetry(held, "a", 5_000, LEASE, ahead);
        assertThat(store.findPendingMessages("a", 10)).isEmpty();
        assertThat(store.claim("tenant", "session", "message", "a", LEASE, ahead)).isNull();
        elapse("ma_delivery", 5_000);
        assertThat(store.findPendingMessages("a", 10)).hasSize(1);
        assertThat(store.claim("tenant", "session", "message", "b", LEASE, ahead)).isNull();

        // A renewal runs from the database time, not from the claim's end.
        elapse("ma_delivery", LEASE - 10_000);
        assertThat(store.renew(held, "a", LEASE)).isTrue();
        elapse("ma_delivery", LEASE - 5_000);
        assertThat(store.claim("tenant", "session", "message", "b", LEASE, ahead)).isNull();

        // A step that outlived its lease still lands while nobody else took the row.
        elapse("ma_delivery", LEASE);
        store.advance(held, "a", "delivered", "target", 0, LEASE, behind);
        assertThat(store.find("tenant", "session", "message").state()).isEqualTo("delivered");

        elapse("ma_delivery", LEASE + 1);
        assertThat(store.claim("tenant", "session", "message", "b", LEASE, behind)).isNotNull();
        assertThat(store.renew(held, "a", LEASE)).isFalse();
        store.classify(held, "a", "unknown", "stale", ahead);
        assertThat(store.find("tenant", "session", "message").state()).isEqualTo("delivered");
    }

    @Test
    void childWorkspaceWorkersAgreeOnClaimsAndRetries() {
        localStorage();
        var store = new JdbcChildWorkspaceStore(jdbc, manager);
        var parent = new ContextBinding("tenant", "workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);

        // Due at once for every instance, whichever clock admitted it.
        var admitted = store.admit("tenant", "session", "run", parent, ahead);
        assertThat(admitted.due()).isTrue();
        assertThat(store.findDue(10)).hasSize(1);

        var held = store.claim(admitted, "a", behind, LEASE);
        assertThat(store.findDue(10)).isEmpty();
        assertThat(store.claim(admitted, "b", ahead, LEASE)).isNull();
        elapse("ma_operation", LEASE - 5_000);
        assertThat(store.renew(held, "a", LEASE, ahead)).isTrue();
        elapse("ma_operation", LEASE - 5_000);
        assertThat(store.claim(admitted, "b", ahead, LEASE)).isNull();

        assertThat(store.retry(held, "a", true, 5_000, "busy", ahead)).isTrue();
        assertThat(store.find("tenant", "session", "run").due()).isFalse();
        assertThat(store.findDue(10)).isEmpty();
        elapse("ma_operation", 5_000);
        assertThat(store.findDue(10)).singleElement().satisfies(row -> assertThat(row.due()).isTrue());

        var lapsed = store.claim(admitted, "a", behind, LEASE);
        elapse("ma_operation", LEASE + 1);
        assertThat(store.renew(lapsed, "a", LEASE, behind)).isFalse();
        assertThat(store.transition(lapsed, "a", JdbcChildWorkspaceStore.READY, Map.of(), behind)).isFalse();
        assertThat(store.claim(admitted, "b", behind, LEASE)).isNotNull();
    }

    @Test
    void automationScannersAgreeOnDefinitionLeases() {
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                + " record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                + " session_mode, overlap, catch_up, is_enabled, state, armed_at, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'schedule', 'session', 'w', 'actor', 1, 1, 'digest', 'Goal', '* * * * *',"
                + " 'UTC', 'default', 'allow', 'none', TRUE, 'live', 0, 0, 0)");
        jdbc.update("INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key, session_id, run_id,"
                + " trigger_kind, outcome, definition_revision, fence, attempts, next_retry_at, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'schedule', 'manual:1', 'session', 'run', 'manual', 'firing', 1, 1, 0, 0, 0, 0)");
        var store = new JdbcAutomationLedgerStore(jdbc);

        assertThat(store.findArmed(10)).hasSize(1);
        assertThat(store.findFiringSchedules(ahead, 10)).hasSize(1);
        long fence = store.claim("tenant", "schedule", "a", LEASE, behind);
        assertThat(fence).isPositive();
        assertThat(store.findArmed(10)).isEmpty();
        assertThat(store.findFiringSchedules(ahead, 10)).isEmpty();
        assertThat(store.claim("tenant", "schedule", "b", LEASE, ahead)).isEqualTo(-1);

        jdbc.update("UPDATE ma_schedule SET lease_until = lease_until - ?", LEASE + 1);
        assertThat(store.findArmed(10)).hasSize(1);
        assertThat(store.claim("tenant", "schedule", "b", LEASE, behind)).isGreaterThan(fence);
    }

    // The next two stores take no time from their caller, so here the database clock is the one that is off.
    @ParameterizedTest
    @ValueSource(longs = {-600, 600})
    void sessionWorktreeClaimsFollowTheDatabaseClock(long skewSeconds) throws Exception {
        shiftDatabaseClock(skewSeconds);
        localStorage();
        var plan = new Plan("tenant", "workspace", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1,
                "/root", "root", ".", ".", ".git", "common", null, "commit", "worktree", "worktree", "worktree", "branch");
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'session', 'workspace', 'storage', 'physical', 'worktree', 'actor', 'PREPARING', 1,"
                + " ?, 'worktree', 0, 0)", new ObjectMapper().writeValueAsString(plan));
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.SESSION_WORKTREE, "worktree",
                WorkspaceOperations.values("session_id", "session", "state", "PREPARING", "phase", "PREPARING",
                        "delivery_state", "PENDING"));
        var store = new JdbcSessionWorktreeStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc),
                mock(WorkspaceStorageGuard.class));

        assertThat(store.due()).hasSize(1);
        var held = store.claim(store.due().getFirst(), "a", LEASE);
        assertThat(claimLeft()).isBetween(LEASE - 5_000, LEASE);
        assertThat(store.due()).isEmpty();
        assertThat(store.claim(held, "b", LEASE)).isNull();

        elapse("ma_operation", LEASE - 10_000);
        assertThat(store.renew(held, "a", LEASE)).isTrue();
        assertThat(claimLeft()).isBetween(LEASE - 5_000, LEASE);
        elapse("ma_operation", LEASE + 1);
        assertThat(store.renew(held, "a", LEASE)).isFalse();
        assertThat(store.due()).hasSize(1);
        var taken = store.claim(held, "b", LEASE);
        assertThat(taken).isNotNull();

        store.retry(taken, "b", "busy");
        assertThat(store.due()).isEmpty();
        elapse("ma_operation", 1_000);
        assertThat(store.due()).hasSize(1);
    }

    @ParameterizedTest
    @ValueSource(longs = {-600, 600})
    void channelClaimsExpireByTheDatabaseClock(long skewSeconds) {
        shiftDatabaseClock(skewSeconds);
        new JdbcChannelDeliveryRepository(jdbc).findOrCreate(
                new ChannelDelivery("tenant", "channel", "delivery", "segment", 0, "planned", null, 0, 0, 1));
        var store = new JdbcChannelInstanceStore(jdbc);

        store.claim("tenant", "channel", "delivery", "session");
        assertThat(store.findExpiredClaims(LEASE, 10)).isEmpty();
        jdbc.update("UPDATE ma_delivery SET claimed_at = claimed_at - ?", LEASE + 1);
        assertThat(store.findExpiredClaims(LEASE, 10)).hasSize(1);
        store.touchClaim("tenant", "channel", "delivery");
        assertThat(store.findExpiredClaims(LEASE, 10)).isEmpty();
    }

    private void shiftDatabaseClock(long seconds) {
        jdbc.execute("SET BUILTIN_ALIAS_OVERRIDE TRUE");
        // Derive seconds from H2's statement timestamp (cast to scale 6 like CURRENT_TIMESTAMP(6))
        // so SQL_NOW cannot tear across a whole-second boundary against System.currentTimeMillis().
        jdbc.execute("CREATE ALIAS UNIX_TIMESTAMP AS 'long now(java.sql.Connection conn) {"
                + " org.h2.jdbc.JdbcConnection h2 = (org.h2.jdbc.JdbcConnection) conn;"
                + " org.h2.value.Value ts = h2.currentTimestamp().castTo("
                + "org.h2.value.TypeInfo.getTypeInfo(org.h2.value.Value.TIMESTAMP_TZ, 0L, 6, null), h2);"
                + " return org.h2.util.JSR310Utils.valueToInstant(ts, h2).getEpochSecond() + "
                + seconds + "; }'");
    }

    private long claimLeft() {
        return jdbc.queryForObject("SELECT claim_until - (" + ManagedSchemaTime.SQL_NOW + ") FROM ma_operation", Long.class);
    }

    // Ages every deadline as if that much database time had passed.
    private void elapse(String table, long millis) {
        jdbc.update("UPDATE " + table + " SET claim_until = GREATEST(claim_until, ?) - ?,"
                + " available_at = GREATEST(available_at, ?) - ?", millis, millis, millis, millis);
    }

    private void record(String domain, String id) {
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                + " record_resource_id, task_kind, delivery_state, gmt_create)"
                + " VALUES ('tenant', 'workspace', 'session', ?, ?, 1, 'resource', 'child_agent', 'planned', 0)", domain, id);
    }

    private void localStorage() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage', 'Project', ?, ?, 'ACTIVE')",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        String physical = WorkspaceTestStorage.key("tenant", "storage");
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, mount_state, mount_revision)"
                + " VALUES (?, 'LOCAL', 'READY', 1)", physical);
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind, physical_id, registration_state,"
                + " registration_revision, registration_json, mount_revision)"
                + " VALUES ('tenant', 'storage', 'LOCAL', ?, 'REGISTERED', 1, '{}', 1)", physical);
    }
}
