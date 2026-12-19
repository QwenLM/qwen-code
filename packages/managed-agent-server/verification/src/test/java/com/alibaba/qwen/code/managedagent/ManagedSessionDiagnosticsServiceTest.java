package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.AttemptPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.RecentAttempts;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.TurnWindow;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedSessionDiagnosticsServiceTest {
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final ManagedModelAttemptStore attempts = mock(ManagedModelAttemptStore.class);
    private final ManagedSessionDiagnosticsService service = new ManagedSessionDiagnosticsService(
            sessions, records, null, attempts);

    @Test
    void publishesOnlyTheBoundedPublicFieldsAndPreservesCoverageAndFreshness() throws Exception {
        var fixture = new ObjectMapper().readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .get("valid").get(0).get("body");
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session")).thenReturn(new ModelDiagnostics(
                fixture.get("context"), fixture.get("statistics"), 10L, 11L, 0L, 12L, true,
                List.of("unclosed_turn")));
        when(records.diagnosticCommittedSequence("tenant", "session")).thenReturn("12");
        when(attempts.countSessionTurns("tenant", "session")).thenReturn(3L);
        when(attempts.listRecentAttempts(eq("tenant"), eq("session"), eq(12L), anyInt()))
                .thenReturn(new RecentAttempts(List.of(), false));
        when(attempts.listSessionTurns(eq("tenant"), eq("session"), anyInt())).thenReturn(List.of());
        when(attempts.listCompactionTimestamps(eq("tenant"), eq("session"), eq(12L), anyInt())).thenReturn(List.of());
        when(attempts.publicTurnIds(eq("tenant"), eq("session"), anyCollection()))
                .thenReturn(Map.of("turn-1", "turn_pub_1"));

        JsonNode context = service.context("tenant", "actor", "session");
        assertThat(context.path("context").has("providerPin")).isFalse();
        assertThat(context.path("context").path("turnId").asText()).isEqualTo("turn_pub_1");
        assertThat(context.path("stale").asBoolean()).isTrue();
        assertThat(context.path("sourceSequence").asText()).isEqualTo("10");
        assertThat(context.path("staleReasons").get(0).asText()).isEqualTo("context_changed");
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticContextUsage", context))
                .isEmpty();

        JsonNode statistics = service.statistics("tenant", "actor", "session");
        assertThat(statistics.path("statistics").has("rawOutputTokensTotal")).isFalse();
        assertThat(statistics.path("statistics").has("budget")).isFalse();
        assertThat(statistics.path("availability").asText()).isEqualTo("partial");
        assertThat(statistics.path("coverageReasons").get(0).asText()).isEqualTo("unclosed_turn");
        assertThat(statistics.path("readRevision").asText()).isEqualTo("12");
        assertThat(statistics.path("promptCount").asLong()).isEqualTo(3L);
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticStats", statistics)).isEmpty();
    }

    @Test
    void authorizesBeforeReadingAnyPrivateResources() {
        when(sessions.requireReadableSession("tenant", "stranger", "session"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Session not found"));
        assertThatThrownBy(() -> service.context("tenant", "stranger", "session"))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.statistics("tenant", "stranger", "session"))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.modelAttempts("tenant", "stranger", "session", null, null, null, 20))
                .isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(records, attempts);
    }

    @Test
    void doesNotInventObservationsForLegacySessions() {
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session"))
                .thenReturn(new ModelDiagnostics(null, null, null, null, null, null, false, List.of()));
        when(attempts.countSessionTurns("tenant", "session")).thenReturn(0L);
        when(attempts.listSessionTurns(eq("tenant"), eq("session"), anyInt())).thenReturn(List.of());
        JsonNode result = service.statistics("tenant", "actor", "session");
        assertThat(result.path("availability").asText()).isEqualTo("unsupported");
        assertThat(result.path("statistics").isNull()).isTrue();
        verify(records).findModelDiagnostics("tenant", "session");
    }

    @Test
    void enrichesStatisticsAndPaginatesModelAttemptsWithOpenApiConformance() throws Exception {
        var mapper = new ObjectMapper();
        var v2 = mapper.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body");
        ObjectNode okAttempt = v2.at("/statistics/recent/0").deepCopy();
        ObjectNode failedAttempt = okAttempt.deepCopy();
        failedAttempt.put("executionId", "22222222-2222-4222-8222-222222222222")
                .put("startedAt", 1766000060000L).put("at", 1766000061500L)
                .put("durationMs", 1500).put("outcome", "error")
                .put("failureKind", "http").put("statusCode", 429)
                .put("backoffRetryOrdinal", 1).put("model", "qwen-other")
                .put("modelKey", "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210")
                .put("turnId", "turn-2");

        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session")).thenReturn(new ModelDiagnostics(
                null, v2.get("statistics"), null, 20L, 0L, 20L, false, List.of()));
        when(records.diagnosticReadRevision("tenant", "session")).thenReturn("20");
        when(records.diagnosticCommittedSequence("tenant", "session")).thenReturn("20");
        when(attempts.countSessionTurns("tenant", "session")).thenReturn(2L);
        when(attempts.listRecentAttempts("tenant", "session", 20L, 500))
                .thenReturn(new RecentAttempts(List.of(failedAttempt, okAttempt), false));
        when(attempts.listSessionTurns("tenant", "session", 200)).thenReturn(List.of(
                new TurnWindow("turn_pub_2", 1766000060000L, 1766000062000L, "qwen-other", "COMPLETED"),
                new TurnWindow("turn_pub_1", 1766000000000L, 1766000003000L, "qwen-test", "COMPLETED")));
        // Attempt records carry Harness prompt ids; the public contract speaks public Turn ids.
        when(attempts.publicTurnIds(eq("tenant"), eq("session"), anyCollection()))
                .thenReturn(Map.of("turn-1", "turn_pub_1", "turn-2", "turn_pub_2"));
        when(attempts.promptIdOf("tenant", "session", "turn_pub_2")).thenReturn("turn-2");
        when(attempts.listCompactionTimestamps("tenant", "session", 20L, 60))
                .thenReturn(List.of(1766000061000L));

        JsonNode stats = service.statistics("tenant", "actor", "session");
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticStats", stats)).isEmpty();
        assertThat(stats.path("promptCount").asLong()).isEqualTo(2L);
        assertThat(stats.path("recentSamples")).hasSize(2);
        assertThat(stats.path("recentSamples").get(0).path("executionId").asText())
                .isEqualTo("11111111-1111-4111-8111-111111111111");
        assertThat(stats.path("recentFailures")).hasSize(1);
        assertThat(stats.path("recentFailures").get(0).path("kind").asText()).isEqualTo("http_429");
        assertThat(stats.path("failuresByKind").path("http_429").asLong()).isEqualTo(1L);
        assertThat(stats.path("usageHistory").path("minutes")).hasSize(2);
        assertThat(stats.path("usageHistory").path("minutes").get(1).path("retry").asBoolean()).isTrue();
        assertThat(stats.path("usageHistory").path("minutes").get(1).path("compression").asBoolean()).isTrue();
        assertThat(stats.path("usageHistory").path("minutes").get(1).path("modelChange").asBoolean()).isTrue();
        assertThat(stats.path("usageHistory").path("turns")).hasSize(2);
        // Turn rows must carry the requests of their own attempts (joined through prompt id -> public Turn id).
        var turns = stats.path("usageHistory").path("turns");
        assertThat(turns.get(0).path("turnId").asText()).isEqualTo("turn_pub_1");
        assertThat(turns.get(0).path("requests").asInt()).isEqualTo(1);
        assertThat(turns.get(1).path("turnId").asText()).isEqualTo("turn_pub_2");
        assertThat(turns.get(1).path("requests").asInt()).isEqualTo(1);
        assertThat(turns.get(1).path("errors").asInt()).isEqualTo(1);
        // Every projection of a sample speaks public Turn ids, never the stored prompt id.
        assertThat(stats.path("recentSamples").get(0).path("turnId").asText()).isEqualTo("turn_pub_1");
        assertThat(stats.path("recentSamples").get(1).path("turnId").asText()).isEqualTo("turn_pub_2");
        assertThat(stats.path("recentFailures").get(0).path("turnId").asText()).isEqualTo("turn_pub_2");
        assertThat(stats.path("statistics").path("recent").get(0).path("turnId").asText()).isEqualTo("turn_pub_1");

        when(attempts.listAttempts(eq("tenant"), eq("session"), isNull(), isNull(), eq(20L), isNull(), isNull(), eq(1)))
                .thenReturn(new AttemptPage(List.of(failedAttempt), true, false,
                        1766000061500L, "22222222-2222-4222-8222-222222222222"));
        JsonNode page = service.modelAttempts("tenant", "actor", "session", null, null, null, 1);
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticModelAttemptsPage", page))
                .isEmpty();
        assertThat(page.path("availability").asText()).isEqualTo("available");
        assertThat(page.path("hasMore").asBoolean()).isTrue();
        assertThat(page.path("items").get(0).path("turnId").asText()).isEqualTo("turn_pub_2");
        String cursor = page.path("nextCursor").asText();
        assertThat(cursor).isNotBlank();

        // Cursor bound to unfiltered query must be rejected when replayed with a source filter.
        assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "session", null, "main", cursor, 1))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("cursor");
        assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "session", null, "invalid", null, 1))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "session", null, null, null, 201))
                .isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void filtersAttemptsByPublicTurnIdAndReadsUnmappedPromptsAsNoTurn() throws Exception {
        var mapper = new ObjectMapper();
        ObjectNode attempt = mapper.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body").at("/statistics/recent/0").deepCopy();
        attempt.put("turnId", "wake-reconcile:op-1");
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.diagnosticReadRevision("tenant", "session")).thenReturn("20");
        when(records.diagnosticCommittedSequence("tenant", "session")).thenReturn("20");
        when(attempts.promptIdOf("tenant", "session", "turn_pub_2")).thenReturn("turn-2");
        when(attempts.promptIdOf("tenant", "session", "turn_unknown")).thenReturn(null);
        when(attempts.listAttempts(eq("tenant"), eq("session"), eq("turn-2"), isNull(), eq(20L), isNull(), isNull(), eq(5)))
                .thenReturn(new AttemptPage(List.of(attempt), false, false, 1L,
                        "11111111-1111-4111-8111-111111111111"));
        when(attempts.publicTurnIds(eq("tenant"), eq("session"), anyCollection())).thenReturn(Map.of());

        JsonNode filtered = service.modelAttempts("tenant", "actor", "session", "turn_pub_2", null, null, 5);
        assertThat(filtered.path("availability").asText()).isEqualTo("available");
        assertThat(filtered.path("items")).hasSize(1);
        assertThat(filtered.path("items").get(0).path("turnId").isNull()).isTrue();

        JsonNode unknown = service.modelAttempts("tenant", "actor", "session", "turn_unknown", null, null, 5);
        assertThat(unknown.path("availability").asText()).isEqualTo("available");
        assertThat(unknown.path("items")).isEmpty();
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticModelAttemptsPage", unknown))
                .isEmpty();
        verify(attempts, never()).listAttempts(eq("tenant"), eq("session"), eq("turn_unknown"), isNull(),
                eq(20L), isNull(), isNull(), eq(5));
    }
}
