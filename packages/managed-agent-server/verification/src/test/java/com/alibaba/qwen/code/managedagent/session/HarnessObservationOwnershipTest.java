package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessObservationTarget;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;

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
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessObservationOwnershipTest {
    DataSource source() {
        var dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:harness-observation-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return dataSource;
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing", "wrong-boot", "same-boot"})
    void onlyOneReplicaObservesTheOriginalBoot(String peer) {
        var dataSource = source();
        ManagedSchema.initialize(dataSource);
        var jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        var properties = new ManagedAgentProperties();
        var clock = Clock.fixed(Instant.ofEpochMilli(1_000), ZoneOffset.UTC);
        var initialStore = store(jdbc, clock, properties);
        String tenant = "tenant";
        String sessionId = initialStore.insertSessionCommand(tenant, "CREATE_SESSION",
                "create-key", "digest-create", "qwen-code", "1", null, List.of(), null).sessionId();
        var admission = initialStore.insertTurnCommand(tenant, "SUBMIT", "submit-key",
                "digest-submit", sessionId, List.of(Map.of("type", "text", "text", "hi")), "payload");
        String turnId = admission.turnId();
        String bootId = "original-boot";
        String epoch = "original-epoch";
        var claimed = initialStore.claimTurn(tenant, sessionId, turnId, "initial-owner",
                Duration.ofMinutes(1)).orElseThrow();
        assertThat(initialStore.bindHarness(tenant, sessionId, turnId, "initial-owner", bootId)).isTrue();
        initialStore.markSubmissionAttempted(tenant, sessionId, turnId, "initial-owner");
        initialStore.recordAdmission(tenant, sessionId, turnId, "initial-owner", epoch, 1);
        assertThat(initialStore.markTurnRecoveryBlocked(tenant, sessionId, turnId, "initial-owner",
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, "Awaiting original journal")).isTrue();
        // The recheck is due on the database clock, so the simulated arrival of
        // that time must move retry_after in the database, not the store Clock.
        jdbc.update("UPDATE ma_turn SET retry_after = 0 WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, sessionId, turnId);
        var parked = initialStore.findTurn(tenant, sessionId, turnId).orElseThrow();
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'original', harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 2, harness_placement_state = 'ACTIVE' WHERE tenant_id = ? AND session_id = ?",
                bootId, tenant, sessionId);

        var retryClock = Clock.fixed(Instant.ofEpochMilli(parked.retryAfter()), ZoneOffset.UTC);
        var otherStore = store(jdbc, retryClock, properties);
        var originalStore = store(jdbc, retryClock, properties);
        var target = new HarnessObservationTarget(tenant, sessionId, turnId, bootId, epoch, 2);
        for (var ineligible : List.of(new HarnessObservationTarget(tenant, sessionId, turnId, "other-boot", epoch, 2),
                new HarnessObservationTarget(tenant, sessionId, turnId, bootId, "other-epoch", 2),
                new HarnessObservationTarget(tenant, sessionId, turnId, bootId, epoch, 1))) {
            assertThat(otherStore.claimHarnessObservation(ineligible, "ineligible", Duration.ofMinutes(1))).isEmpty();
        }
        var otherHarness = mock(HarnessConnector.class);
        when(otherHarness.isAvailable()).thenReturn(true);
        List<String> peerBootIds = switch (peer) {
            case "same-boot" -> List.of(bootId);
            case "wrong-boot" -> List.of("other-boot");
            default -> List.of();
        };
        when(otherHarness.observationBootIds()).thenReturn(peerBootIds);
        var originalHarness = mock(HarnessConnector.class);
        when(originalHarness.isAvailable()).thenReturn(true);
        when(originalHarness.observationBootIds()).thenReturn(List.of(bootId));
        var stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn(epoch);
        when(stream.next()).thenReturn(new SourceEvent(2L, "turn_complete",
                Map.of("stopReason", "end_turn"), claimed.promptId(), Map.of()), null);
        var other = coordinator(otherStore, otherHarness, retryClock, properties);
        var original = coordinator(originalStore, originalHarness, retryClock, properties);
        when(originalHarness.observeStream(tenant, sessionId, bootId, 1, epoch)).thenAnswer(invocation -> {
            assertThat(otherStore.findTurn(tenant, sessionId, turnId).orElseThrow().dispatchOwner()).isNotNull();
            assertThat(otherStore.claimHarnessObservation(target, "competing-observer",
                    Duration.ofMinutes(1))).isEmpty();
            other.recoverExpiredTurns();
            return stream;
        });
        try {
            if (!"same-boot".equals(peer)) {
                other.recoverExpiredTurns();
                assertThat(originalStore.findTurn(tenant, sessionId, turnId).orElseThrow()).isEqualTo(parked);
            }
            original.recoverExpiredTurns();

            assertThat(originalStore.findTurn(tenant, sessionId, turnId).orElseThrow().status())
                    .isEqualTo("COMPLETED");
            verify(otherHarness, never()).observeStream(tenant, sessionId, bootId, 1, epoch);
            verify(originalHarness).observeStream(tenant, sessionId, bootId, 1, epoch);
        } finally {
            other.close();
            original.close();
        }
    }

    private static ManagedAgentStore store(JdbcTemplate jdbc, Clock clock, ManagedAgentProperties properties) {
        return VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), clock, events -> {},
                mock(JdbcManagedWorkspaceRegistry.class), properties, new SdkHarnessRules());
    }

    private static HarnessCoordinator coordinator(ManagedAgentStore store, HarnessConnector harness,
            Clock clock, ManagedAgentProperties properties) {
        return new HarnessCoordinator(store, harness, new HarnessEventProjector(), mock(RuntimeWarmer.class),
                CoordinatorTestSupport.directExecutor(), clock, properties);
    }
}
