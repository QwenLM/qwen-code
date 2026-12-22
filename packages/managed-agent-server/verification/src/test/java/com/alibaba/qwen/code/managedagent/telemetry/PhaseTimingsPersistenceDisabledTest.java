package com.alibaba.qwen.code.managedagent.telemetry;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

class PhaseTimingsPersistenceDisabledTest {
    @Test
    void propertyDefaultsToEnabledAndBindsFalse() {
        assertThat(new ManagedAgentProperties().getDiagnostics().isPhaseTimingsPersistenceEnabled())
                .isTrue();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfig.class)
                .withPropertyValues("qwen.managed-agent.diagnostics.phase-timings-persistence-enabled=false")
                .run(context -> assertThat(context.getBean(ManagedAgentProperties.class)
                        .getDiagnostics().isPhaseTimingsPersistenceEnabled()).isFalse());
    }

    @Test
    void storeSkipsTurnPhaseTimingWritesWhenDisabled() {
        JdbcDataSource source = newH2("turn-timings-off");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        ObjectMapper mapper = new ObjectMapper();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDiagnostics().setPhaseTimingsPersistenceEnabled(false);
        ManagedAgentStore store = new ManagedAgentStore(
                jdbc, mapper, Clock.systemUTC(), events -> {},
                new JdbcManagedWorkspaceRegistry(jdbc),
                properties, mock(HarnessRules.class), null,
                new JdbcManagedSessionSkills(jdbc, mapper, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null);
        StoreModels.Admission created = store.insertSessionCommand(
                "tenant-a", "actor-a", "create_session", "idem-turn-off",
                "req-digest-off", "qwen-code", null, "Timings Off",
                List.of(Map.of("type", "text", "text", "hello")),
                "payload-digest-off", null);

        store.mergeTurnPhaseTimings("tenant-a", created.sessionId(), created.turnId(),
                new TurnPhaseTimings(22L, 9L, 41L, 85L, 1));

        assertThat(jdbc.queryForObject("SELECT phase_timings_json FROM ma_turn WHERE turn_id = ?",
                String.class, created.turnId())).isNull();
    }

    @Test
    void repositorySkipsToolPhaseTimingWritesWhenDisabled() {
        JdbcDataSource source = newH2("tool-timings-off");
        ManagedSchema.initialize(source);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source, null, false);
        ToolExecutionRecord created = repo.findOrCreate(new ToolExecutionRecord(
                "exec-off", "idem-tool-off", "binding-1", 1L,
                "sess-1", "rt-sess-1", "prompt-1", "call-1",
                "sha256:" + "a".repeat(64),
                Map.of("sessionId", "rt-sess-1", "promptId", "prompt-1",
                        "callId", "call-1", "argsDigest", "sha256:" + "a".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));

        repo.mergePhaseTimings(created.getExecutionCallId(), new ToolPhaseTimings(null, 14L, 6L, 3L));
        assertThat(repo.mergePhaseTimingsByToolCall("sess-1", "prompt-1", "call-1",
                new ToolPhaseTimings(250L, null, null, null))).isZero();

        assertThat(new JdbcTemplate(source).queryForObject(
                "SELECT phase_timings_json FROM ma_tool_execution WHERE execution_call_id = ?",
                String.class, created.getExecutionCallId())).isNull();
    }

    private static JdbcDataSource newH2(String prefix) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + prefix + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfig {
    }
}
