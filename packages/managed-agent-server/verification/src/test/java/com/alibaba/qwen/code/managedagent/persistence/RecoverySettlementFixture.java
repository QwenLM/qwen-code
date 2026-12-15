package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

abstract class RecoverySettlementFixture {
    protected static final String TENANT = "tenant-recovery";
    protected static final String OWNER = "original-owner";
    protected JdbcTemplate jdbc;
    protected ManagedAgentStore store;
    protected TransactionTemplate transactions;
    protected String sessionId;
    protected String turnId;
    final Clock clock = Clock.fixed(Instant.now(), ZoneOffset.UTC);

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:recovery-settlement-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        store = newStore();
        transactions.executeWithoutResult(status -> {
            Admission session = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create-key",
                    "create-digest", "qwen-code", "1", null, List.of(), null);
            sessionId = session.sessionId();
            turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit-key", "submit-digest",
                    sessionId, List.of(Map.of("type", "text", "text", "task")), "payload").turnId();
            assertThat(store.claimTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1)))
                    .isPresent();
            store.markSubmissionAttempted(TENANT, sessionId, turnId, OWNER);
            store.recordAdmission(TENANT, sessionId, turnId, OWNER, "epoch-original", 1);
        });
    }

    protected TurnRecord turn() {
        return store.findTurn(TENANT, sessionId, turnId).orElseThrow();
    }

    protected HarnessEvent terminal(String type, String status) {
        return new HarnessEvent(2, "boot:epoch-original:2",
                new ProjectedEvent(type, Map.of(), true, status, null, null));
    }

    ManagedAgentStore newStore() {
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), clock, events -> {},
                mock(JdbcManagedWorkspaceRegistry.class), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }
}
