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
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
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
    void skipsHistoryScanByDefaultAndWhenPersistenceDisabled() throws Exception {
        var mapper = new ObjectMapper();
        var v2 = mapper.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body");
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session")).thenReturn(new ModelDiagnostics(
                null, v2.get("statistics"), null, 20L, 0L, 20L, false, List.of()));
        when(attempts.countSessionTurns("tenant", "session")).thenReturn(2L);
        when(attempts.publicTurnIds(eq("tenant"), eq("session"), anyCollection()))
                .thenReturn(Map.of("turn-1", "turn_pub_1"));

        // Persistence disabled by default: even includeHistory=true skips history scans,
        // and modelAttempts returns unsupported without reading records or attempts.
        JsonNode disabledStats = service.statistics("tenant", "actor", "session", false, true);
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticStats", disabledStats))
                .isEmpty();
        assertThat(disabledStats.path("promptCount").asLong()).isEqualTo(2L);
        assertThat(disabledStats.has("recentSamples")).isFalse();
        assertThat(disabledStats.has("usageHistory")).isFalse();
        verify(attempts, never()).listRecentAttempts(eq("tenant"), eq("session"), eq(20L), anyInt());
        verify(attempts, never()).listSessionTurns(eq("tenant"), eq("session"), anyInt());
        verify(attempts, never()).listCompactionTimestamps(eq("tenant"), eq("session"), eq(20L), anyInt());

        JsonNode disabledAttempts = service.modelAttempts("tenant", "actor", "session", null, null, null, 20);
        assertThat(OpenApiContract.load()
                .validate("/components/schemas/ManagedDiagnosticModelAttemptsPage", disabledAttempts)).isEmpty();
        assertThat(disabledAttempts.path("availability").asText()).isEqualTo("unsupported");
        assertThat(disabledAttempts.path("items")).isEmpty();
        verify(records, never()).diagnosticCommittedSequence("tenant", "session");
        assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "session", null, null, "any-cursor", 20))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("cursor");

        // Persistence enabled, but includeHistory=false (lightweight default): still skips history scans.
        service.configurePersistModelAttempts(() -> true);
        JsonNode lightweightStats = service.statistics("tenant", "actor", "session", false, false);
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticStats", lightweightStats))
                .isEmpty();
        assertThat(lightweightStats.path("promptCount").asLong()).isEqualTo(2L);
        assertThat(lightweightStats.has("recentSamples")).isFalse();
        assertThat(lightweightStats.has("usageHistory")).isFalse();
        verify(attempts, never()).listRecentAttempts(eq("tenant"), eq("session"), eq(20L), anyInt());
        verify(attempts, never()).listSessionTurns(eq("tenant"), eq("session"), anyInt());
        verify(attempts, never()).listCompactionTimestamps(eq("tenant"), eq("session"), eq(20L), anyInt());
    }

    @Test
    void enrichesStatisticsAndPaginatesModelAttemptsWithOpenApiConformance() throws Exception {
        service.configurePersistModelAttempts(() -> true);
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

        JsonNode stats = service.statistics("tenant", "actor", "session", false, true);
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
        service.configurePersistModelAttempts(() -> true);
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

    @Test
    void roundTripsAttemptCursorAndMarksPartialPages() throws Exception {
        service.configurePersistModelAttempts(() -> true);
        var mapper = new ObjectMapper();
        ObjectNode first = mapper.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body").at("/statistics/recent/0").deepCopy();
        ObjectNode second = first.deepCopy()
                .put("executionId", "22222222-2222-4222-8222-222222222222")
                .put("at", 1766000001000L);
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.diagnosticReadRevision("tenant", "session")).thenReturn("25");
        when(records.diagnosticCommittedSequence("tenant", "session")).thenReturn("25");
        when(attempts.publicTurnIds(eq("tenant"), eq("session"), anyCollection()))
                .thenReturn(Map.of("turn-1", "turn_pub_1"));
        when(attempts.listAttempts("tenant", "session", null, "main", 25L, null, null, 1))
                .thenReturn(new AttemptPage(List.of(first), true, true,
                        1766000002450L, "11111111-1111-4111-8111-111111111111"));
        when(attempts.listAttempts("tenant", "session", null, "main", 25L,
                1766000002450L, "11111111-1111-4111-8111-111111111111", 1))
                .thenReturn(new AttemptPage(List.of(second), false, false,
                        1766000001000L, "22222222-2222-4222-8222-222222222222"));

        JsonNode page1 = service.modelAttempts("tenant", "actor", "session", null, "main", null, 1);
        assertThat(page1.path("availability").asText()).isEqualTo("partial");
        assertThat(page1.path("coverageReasons").get(0).asText()).isEqualTo("page_budget_exhausted");
        assertThat(page1.path("coveredThroughSequence").asText()).isEqualTo("25");
        String nextCursor = page1.path("nextCursor").asText();
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticModelAttemptsPage", page1))
                .isEmpty();

        // Advance head to 26 before fetching page 2: coveredThroughSequence must stay pinned to the cursor upper 25.
        when(records.diagnosticReadRevision("tenant", "session")).thenReturn("26");
        when(records.diagnosticCommittedSequence("tenant", "session")).thenReturn("26");
        JsonNode page2 = service.modelAttempts("tenant", "actor", "session", null, "main", nextCursor, 1);
        assertThat(page2.path("availability").asText()).isEqualTo("available");
        assertThat(page2.path("hasMore").asBoolean()).isFalse();
        assertThat(page2.path("readRevision").asText()).isEqualTo("26");
        assertThat(page2.path("coveredThroughSequence").asText()).isEqualTo("25");
        assertThat(page2.path("items").get(0).path("executionId").asText())
                .isEqualTo("22222222-2222-4222-8222-222222222222");
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticModelAttemptsPage", page2))
                .isEmpty();
        verify(attempts).listAttempts("tenant", "session", null, "main", 25L,
                1766000002450L, "11111111-1111-4111-8111-111111111111", 1);
    }

    @Test
    void handlesAbsentHeadEmptyFirstPageAndRejectsInvalidAttemptInputs() throws Exception {
        service.configurePersistModelAttempts(() -> true);
        var workspace = mock(ContextBinding.class);
        var bound = mock(SessionRecord.class);
        when(bound.sessionId()).thenReturn("bound");
        when(bound.workspace()).thenReturn(workspace);
        var unbound = mock(SessionRecord.class);
        when(unbound.sessionId()).thenReturn("unbound");
        when(unbound.workspace()).thenReturn(null);
        when(sessions.requireReadableSession("tenant", "actor", "bound")).thenReturn(bound);
        when(sessions.requireReadableSession("tenant", "actor", "unbound")).thenReturn(unbound);

        // head == null: not_recorded for bound sessions, unsupported for unbound, rejects cursor.
        JsonNode boundAbsent = service.modelAttempts("tenant", "actor", "bound", null, null, null, 10);
        assertThat(boundAbsent.path("availability").asText()).isEqualTo("not_recorded");
        assertThat(boundAbsent.path("coverageReasons").get(0).asText()).isEqualTo("not_recorded");
        JsonNode unboundAbsent = service.modelAttempts("tenant", "actor", "unbound", null, null, null, 10);
        assertThat(unboundAbsent.path("availability").asText()).isEqualTo("unsupported");
        assertThat(unboundAbsent.path("coverageReasons")).isEmpty();
        assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "bound", null, null, "any-cursor", 10))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("cursor");

        // Empty unfiltered first page when head exists.
        when(records.diagnosticReadRevision("tenant", "bound")).thenReturn("10");
        when(records.diagnosticCommittedSequence("tenant", "bound")).thenReturn("10");
        when(attempts.listAttempts("tenant", "bound", null, null, 10L, null, null, 10))
                .thenReturn(new AttemptPage(List.of(), false, false, null, null));
        JsonNode emptyFirst = service.modelAttempts("tenant", "actor", "bound", null, null, null, 10);
        assertThat(emptyFirst.path("availability").asText()).isEqualTo("not_recorded");
        assertThat(emptyFirst.path("coverageReasons").get(0).asText()).isEqualTo("not_recorded");

        // Invalid turnId values.
        for (String badTurn : List.of("   ", "t".repeat(129), "turn\n1")) {
            assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "bound", badTurn, null, null, 10))
                    .isInstanceOf(ManagedAgentException.class)
                    .hasMessageContaining("Turn id");
        }

        // Invalid cursor shapes (oversized, invalid base64, wrong part count, upper > head).
        String overHead = Base64.getUrlEncoder().withoutPadding().encodeToString(
                ("0".repeat(64) + ":99:1000:11111111-1111-4111-8111-111111111111")
                        .getBytes(StandardCharsets.UTF_8));
        for (String badCursor : List.of("a".repeat(513), "!!!not-base64!!!", "YWJj", overHead)) {
            assertThatThrownBy(() -> service.modelAttempts("tenant", "actor", "bound", null, null, badCursor, 10))
                    .isInstanceOf(ManagedAgentException.class)
                    .hasMessageContaining("cursor");
        }
    }
}
