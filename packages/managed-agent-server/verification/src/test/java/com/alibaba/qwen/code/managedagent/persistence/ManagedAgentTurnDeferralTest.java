package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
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

class ManagedAgentTurnDeferralTest {
    // deferTurnRetry carries the outage hold: it must free the lease so the
    // availability-gated sweep can re-offer the Turn, hold it back until
    // retry_after, and still spend the pre-admission budget so a permanent
    // outage terminates instead of holding the Turn ACCEPTED forever.
    @Test
    void deferTurnRetryHoldsTheTurnUntilItsBackoffElapses() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:defer-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"
                + ";LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc,
                new ObjectMapper(), Clock.systemUTC(), events -> {},
                org.mockito.Mockito.mock(JdbcManagedWorkspaceRegistry.class),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        String tenant = "tenant-defer";
        Admission session = store.insertSessionCommand(tenant,
                "CREATE_SESSION", "create-key", "digest-create", "qwen-code",
                "1", null, List.of(), null);
        Admission turn = store.insertTurnCommand(tenant, "SUBMIT",
                "submit-key", "digest-submit", session.sessionId(),
                List.of(Map.of("type", "text", "text", "hi")), "payload");
        assertThat(store.claimTurn(tenant, session.sessionId(), turn.turnId(),
                "owner-a", Duration.ofSeconds(30))).isPresent();

        long before = store.databaseNow();
        store.deferTurnRetry(tenant, session.sessionId(), turn.turnId(),
                "owner-a", 60_000L);
        long after = store.databaseNow();

        assertThat(jdbc.queryForObject("SELECT status FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", String.class, tenant, turn.turnId()))
                .isEqualTo("ACCEPTED");
        assertThat(jdbc.queryForObject("SELECT retry_count FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Integer.class, tenant,
                turn.turnId())).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT retry_after FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Long.class, tenant, turn.turnId()))
                .isBetween(before + 60_000L, after + 60_000L);
        assertThat(jdbc.queryForObject("SELECT dispatch_owner FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", String.class, tenant,
                turn.turnId())).isNull();
        assertThat(jdbc.queryForObject("SELECT dispatch_lease_until FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Long.class, tenant,
                turn.turnId())).isNull();

        assertThat(store.findDispatchable(10)).isEmpty();
        jdbc.update("UPDATE ma_turn SET retry_after = retry_after - 60000 WHERE tenant_id = ?", tenant);
        assertThat(store.findDispatchable(10))
                .extracting(DispatchTarget::turnId)
                .containsExactly(turn.turnId());
    }
}
