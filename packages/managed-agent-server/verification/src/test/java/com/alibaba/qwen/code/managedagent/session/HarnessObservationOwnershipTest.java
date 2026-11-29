package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.ObservationAttachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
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
    @ValueSource(strings = {"missing", "wrong-boot", "wrong-epoch"})
    void replicaWithoutOriginalAttachmentDoesNotPostponeOwnersObservation(String attachment) {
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
        var parked = initialStore.findTurn(tenant, sessionId, turnId).orElseThrow();

        var retryClock = Clock.fixed(Instant.ofEpochMilli(parked.retryAfter()), ZoneOffset.UTC);
        var otherStore = store(jdbc, retryClock, properties);
        var originalStore = store(jdbc, retryClock, properties);
        var otherHarness = mock(HarnessConnector.class);
        when(otherHarness.isAvailable()).thenReturn(true);
        if (!"missing".equals(attachment)) {
            String candidateBoot = "wrong-boot".equals(attachment) ? "other-boot" : bootId;
            String candidateEpoch = "wrong-epoch".equals(attachment) ? "other-epoch" : epoch;
            when(otherHarness.cachedObservationAttachments()).thenReturn(
                    List.of(new ObservationAttachment(tenant, sessionId, candidateBoot, candidateEpoch, 0)));
            assertThat(otherStore.claimHarnessObservation(tenant, sessionId, turnId, "ineligible",
                    Duration.ofMinutes(1), candidateBoot, candidateEpoch)).isEmpty();
        }
        when(otherHarness.observeStream(tenant, sessionId, bootId, 1, epoch))
                .thenThrow(new IllegalStateException("Original Harness attachment is unavailable"));
        var originalHarness = mock(HarnessConnector.class);
        when(originalHarness.isAvailable()).thenReturn(true);
        when(originalHarness.cachedObservationAttachments()).thenReturn(
                List.of(new ObservationAttachment(tenant, sessionId, bootId, epoch, 0)));
        when(originalHarness.cachedRecoveryAttachment(tenant, sessionId))
                .thenReturn(new Attachment(bootId, null, 1L, epoch));
        var stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn(epoch);
        when(stream.next()).thenReturn(new SourceEvent(2L, "turn_complete",
                Map.of("stopReason", "end_turn"), claimed.promptId(), Map.of()), null);
        when(originalHarness.observeStream(tenant, sessionId, bootId, 1, epoch)).thenReturn(stream);

        var other = coordinator(otherStore, otherHarness, retryClock, properties);
        var original = coordinator(originalStore, originalHarness, retryClock, properties);
        try {
            other.recoverExpiredTurns();
            var afterOtherScan = originalStore.findTurn(tenant, sessionId, turnId).orElseThrow();
            original.recoverExpiredTurns();

            assertThat(afterOtherScan).isEqualTo(parked);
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
