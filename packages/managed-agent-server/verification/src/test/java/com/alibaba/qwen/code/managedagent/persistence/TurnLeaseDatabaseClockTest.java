package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// #14248: Java instances whose clocks disagree by ten minutes share one database. Each leases,
// guards and schedules Turns on the database clock, so none takes over another's live claim.
class TurnLeaseDatabaseClockTest {
    private static final String TENANT = "tenant-skew";
    private static final Duration LEASE = Duration.ofMinutes(1);

    @Test
    void instancesWithSkewedClocksAgreeOnTurnLeasesAndRetries() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:turn-lease-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        ManagedAgentStore exact = store(jdbc, Duration.ZERO);
        ManagedAgentStore ahead = store(jdbc, Duration.ofMinutes(10));
        ManagedAgentStore behind = store(jdbc, Duration.ofMinutes(-10));
        String sessionId = exact.insertSessionCommand(TENANT, "CREATE_SESSION", "create", "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = exact.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit", "digest", sessionId,
                List.of(Map.of("type", "text", "text", "hi")), "payload").turnId();
        DispatchTarget target = new DispatchTarget(TENANT, sessionId, turnId);

        long before = exact.databaseNow();
        assertThat(exact.claimTurn(TENANT, sessionId, turnId, "owner-a", LEASE)).get()
                .satisfies(claimed -> assertThat(claimed.dispatchLeaseUntil())
                        .isBetween(before + 60_000, exact.databaseNow() + 60_000));
        assertThat(ahead.findDispatchable(10)).doesNotContain(target);
        assertThat(ahead.claimTurn(TENANT, sessionId, turnId, "owner-b", LEASE)).isEmpty();
        assertThat(ahead.renewTurn(TENANT, sessionId, turnId, "owner-a", LEASE)).isTrue();
        assertThat(ahead.bindHarness(TENANT, sessionId, turnId, "owner-a", "boot")).isTrue();
        ahead.markSubmissionAttempted(TENANT, sessionId, turnId, "owner-a");

        behind.scheduleTurnRetry(TENANT, sessionId, turnId, "owner-a", 30_000, false);
        assertThat(exact.findDispatchable(10)).doesNotContain(target);
        assertThat(exact.claimTurn(TENANT, sessionId, turnId, "owner-b", LEASE)).isEmpty();
        age(jdbc, "retry_after", 30_000);
        assertThat(exact.findDispatchable(10)).contains(target);

        assertThat(behind.claimTurn(TENANT, sessionId, turnId, "owner-b", LEASE)).isPresent();
        assertThat(exact.claimTurn(TENANT, sessionId, turnId, "owner-c", LEASE)).isEmpty();
        age(jdbc, "dispatch_lease_until", 61_000);
        assertThat(behind.renewTurn(TENANT, sessionId, turnId, "owner-b", LEASE)).isFalse();
        assertThat(behind.bindHarness(TENANT, sessionId, turnId, "owner-b", "boot")).isFalse();
        assertThat(exact.claimTurn(TENANT, sessionId, turnId, "owner-c", LEASE)).isPresent();
    }

    private static ManagedAgentStore store(JdbcTemplate jdbc, Duration skew) {
        return VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.offset(Clock.systemUTC(), skew), events -> {},
                mock(JdbcManagedWorkspaceRegistry.class), new ManagedAgentProperties(), new SdkHarnessRules());
    }

    // Ages one deadline as if that much database time had passed.
    private static void age(JdbcTemplate jdbc, String column, long millis) {
        jdbc.update("UPDATE ma_turn SET " + column + " = " + column + " - ? WHERE tenant_id = ?", millis, TENANT);
    }
}
