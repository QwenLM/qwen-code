package com.alibaba.qwen.code.managedagent.telemetry;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.api.ManagedDiagnosticsController;
import com.alibaba.qwen.code.managedagent.catalog.ManagedSessionResourcesService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTurnTimingsQueryRequest;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ActivityPage;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentTraceService;
import com.alibaba.qwen.code.managedagent.session.ManagedModelHealthService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionActivityService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionTurnTimingsService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.aop.support.AopUtils;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedPhaseTimingsDiagnosticsApiTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant-a";
    private static final String ACTOR = "actor-1";
    private static final String SESSION = "11111111-1111-4111-8111-111111111111";
    private static final String TRACE_ID_A = "0123456789abcdef0123456789abcdef";
    private static final String TRACE_ID_B = "fedcba9876543210fedcba9876543210";

    @Test
    void turnTimingsReturnsSanitizedPhasesAndRespectsExposeTraceIdToggle() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionQueryStore store = mock(SessionQueryStore.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();
        when(store.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 20)).thenReturn(Optional.of(
                new TurnPhaseDiagnosticsPage(List.of(
                        new TurnPhaseDiagnostics(
                                "turn-1",
                                "prompt-1",
                                new TurnPhaseTimings(22L, 9L, 41L, null, 2),
                                TRACE_ID_A),
                        new TurnPhaseDiagnostics(
                                "turn-2",
                                null,
                                TurnPhaseTimings.EMPTY,
                                "00-invalid-traceparent-should-never-leak")), false)));

        ManagedSessionTurnTimingsService service =
                new ManagedSessionTurnTimingsService(sessions, store, settings, JSON);
        JsonNode exposed = service.query(TENANT, ACTOR, SESSION, null, null, null);
        assertThat(exposed.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(exposed.path("sessionId").asText()).isEqualTo(SESSION);
        assertThat(exposed.path("availability").asText()).isEqualTo("partial");
        assertThat(exposed.path("hasMore").asBoolean()).isFalse();
        assertThat(exposed.path("nextCursor").isNull()).isTrue();
        assertThat(exposed.path("items")).hasSize(2);

        JsonNode first = exposed.path("items").get(0);
        assertThat(first.path("turnId").asText()).isEqualTo("turn-1");
        assertThat(first.path("promptId").asText()).isEqualTo("prompt-1");
        assertThat(first.path("traceId").asText()).isEqualTo(TRACE_ID_A);
        assertThat(first.path("phaseTimings").path("claimWaitMs").asLong()).isEqualTo(22L);
        assertThat(first.path("phaseTimings").path("harnessQueueWaitMs").asLong()).isEqualTo(9L);
        assertThat(first.path("phaseTimings").path("harnessExecutionMs").asLong()).isEqualTo(41L);
        assertThat(first.path("phaseTimings").path("dispatchAttempts").asInt()).isEqualTo(2);
        assertThat(first.path("phaseTimings").has("environmentProvisionMs")).isFalse();

        JsonNode second = exposed.path("items").get(1);
        assertThat(second.path("turnId").asText()).isEqualTo("turn-2");
        assertThat(second.path("promptId").isNull()).isTrue();
        assertThat(second.path("phaseTimings").isNull()).isTrue();
        assertThat(second.path("traceId").isNull()).isTrue();

        settings.getDiagnostics().setExposeTraceId(false);
        JsonNode masked = service.query(TENANT, ACTOR, SESSION, null, null, null);
        assertThat(masked.path("items").get(0).path("traceId").isNull()).isTrue();
        assertThat(masked.path("items").get(0).path("phaseTimings").path("claimWaitMs").asLong())
                .isEqualTo(22L);
        verify(store, never()).listTurnPhaseDiagnostics(anyString(), anyString());
    }

    @Test
    void turnTimingsPaginationTurnIdFilterAndBoundsEnforceTenantAndActorIsolation() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionQueryStore store = mock(SessionQueryStore.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();
        TurnPhaseDiagnostics t1 = new TurnPhaseDiagnostics(
                "turn-1", "p-1", new TurnPhaseTimings(10L, null, null, null, 1), TRACE_ID_A);
        TurnPhaseDiagnostics t2 = new TurnPhaseDiagnostics(
                "turn-2", "p-2", new TurnPhaseTimings(20L, null, null, null, 1), TRACE_ID_B);
        TurnPhaseDiagnostics t3 = new TurnPhaseDiagnostics(
                "turn-3", "p-3", new TurnPhaseTimings(30L, null, null, null, 1), null);
        when(store.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 2))
                .thenReturn(Optional.of(new TurnPhaseDiagnosticsPage(List.of(t1, t2), true)));
        when(store.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-2", 2))
                .thenReturn(Optional.of(new TurnPhaseDiagnosticsPage(List.of(t3), false)));
        when(store.findTurnPhaseDiagnostics(TENANT, SESSION, "turn-2")).thenReturn(Optional.of(t2));
        when(store.findTurnPhaseDiagnosticsByTurnIds(
                eq(TENANT), eq(SESSION), eq(Set.of("turn-1", "turn-3", "missing"))))
                .thenReturn(List.of(t1, t3));

        ManagedSessionTurnTimingsService service =
                new ManagedSessionTurnTimingsService(sessions, store, settings, JSON);

        JsonNode page1 = service.query(TENANT, ACTOR, SESSION, null, null, 2);
        assertThat(page1.path("availability").asText()).isEqualTo("available");
        assertThat(page1.path("hasMore").asBoolean()).isTrue();
        assertThat(page1.path("items")).hasSize(2);
        String cursor = page1.path("nextCursor").asText();
        assertThat(cursor).isNotBlank();

        JsonNode page2 = service.query(TENANT, ACTOR, SESSION, null, cursor, 2);
        assertThat(page2.path("hasMore").asBoolean()).isFalse();
        assertThat(page2.path("nextCursor").isNull()).isTrue();
        assertThat(page2.path("items")).hasSize(1);
        assertThat(page2.path("items").get(0).path("turnId").asText()).isEqualTo("turn-3");

        assertThatThrownBy(() -> service.query(TENANT, "other-actor", SESSION, null, cursor, 2))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(400);

        JsonNode single = service.query(TENANT, ACTOR, SESSION, List.of("turn-2"), null, null);
        assertThat(single.path("items")).hasSize(1);
        assertThat(single.path("items").get(0).path("turnId").asText()).isEqualTo("turn-2");
        verify(store).findTurnPhaseDiagnostics(TENANT, SESSION, "turn-2");

        JsonNode multi = service.query(TENANT, ACTOR, SESSION, List.of("turn-1", "turn-3", "missing"), null, null);
        assertThat(multi.path("items")).hasSize(2);
        assertThat(multi.path("items").get(0).path("turnId").asText()).isEqualTo("turn-1");
        assertThat(multi.path("items").get(1).path("turnId").asText()).isEqualTo("turn-3");
        verify(store).findTurnPhaseDiagnosticsByTurnIds(
                eq(TENANT), eq(SESSION), eq(Set.of("turn-1", "turn-3", "missing")));

        JsonNode emptyFilter = service.query(TENANT, ACTOR, SESSION, List.of(), null, null);
        assertThat(emptyFilter.path("items")).isEmpty();
        assertThat(emptyFilter.path("availability").asText()).isEqualTo("not_recorded");

        List<String> tooMany = IntStream.range(0, 101).mapToObj(i -> "turn-" + i).toList();
        assertThatThrownBy(() -> service.query(TENANT, ACTOR, SESSION, tooMany, null, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(400);
        assertThatThrownBy(() -> service.query(TENANT, ACTOR, SESSION, List.of("turn-1"), cursor, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(400);
        assertThatThrownBy(() -> service.query(TENANT, ACTOR, SESSION, null, null, 0))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(400);
        assertThatThrownBy(() -> service.query(TENANT, ACTOR, SESSION, null, null, 101))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(400);

        when(sessions.requireReadableSession("other-tenant", "stranger", SESSION))
                .thenThrow(new ManagedAgentException(404, "not_found", "Session not found."));
        assertThatThrownBy(() -> service.query("other-tenant", "stranger", SESSION, null, null, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(404);
        verify(store, never()).listTurnPhaseDiagnostics(anyString(), anyString());
        verify(store, never()).listTurnPhaseDiagnosticsPage(eq("other-tenant"), anyString(), isNull(), anyInt());
    }

    @Test
    void diagnosticsControllerPublicAndWebShellSurfacesReturnIdenticalNoStorePayloads() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionQueryStore store = mock(SessionQueryStore.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();
        TurnPhaseDiagnostics t1 = new TurnPhaseDiagnostics(
                "turn-1", "prompt-1", new TurnPhaseTimings(15L, 4L, 120L, 60L, 1), TRACE_ID_A);
        when(store.findTurnPhaseDiagnostics(TENANT, SESSION, "turn-1")).thenReturn(Optional.of(t1));

        ManagedSessionTurnTimingsService turnTimings =
                new ManagedSessionTurnTimingsService(sessions, store, settings, JSON);
        ManagedDiagnosticsController controller = new ManagedDiagnosticsController(
                mock(ManagedSessionDiagnosticsService.class),
                mock(ManagedSessionResourcesService.class),
                mock(ManagedAgentTraceService.class),
                mock(ManagedSessionActivityService.class),
                turnTimings,
                mock(ManagedModelHealthService.class));

        TenantContext tenant = new TenantContext(TENANT, ACTOR);
        ResponseEntity<JsonNode> publicResp = controller.turnTimings(tenant, SESSION, "turn-1", null, 20);
        ResponseEntity<JsonNode> webShellResp = controller.queryTurnTimings(
                tenant, new WebShellTurnTimingsQueryRequest(SESSION, List.of("turn-1"), null, 20));

        assertThat(publicResp.getHeaders().getCacheControl()).contains("no-store").contains("private");
        assertThat(webShellResp.getHeaders().getCacheControl()).contains("no-store").contains("private");
        assertThat(webShellResp.getBody()).isEqualTo(publicResp.getBody());
        assertThat(publicResp.getBody().path("items").get(0).path("traceId").asText()).isEqualTo(TRACE_ID_A);
    }

    @Test
    void sessionActivityEnrichesToolsWithPhaseTimingsAndTraceIdWithoutBreakingLegacyMeasurements() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
        ToolExecutionRepository toolExecutions = mock(ToolExecutionRepository.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();

        stubReadyActivityStore(records, List.of(
                toolActivityItem("inv-1", "call-1", "exec-1", "750"),
                toolActivityItem("inv-2", "call-2", null, "310"),
                toolActivityItem("inv-3", "call-ambiguous", null, "90"),
                toolActivityItem("inv-4", null, "exec-only", "50"),
                toolActivityItem("inv-5", "call-mismatched", "exec-fallback", "40")));

        when(toolExecutions.listPhaseDiagnosticsByToolCalls(eq(TENANT), eq(SESSION), any())).thenReturn(List.of(
                new ToolExecutionPhaseDiagnostics(
                        "exec-1", "turn-1", "call-1",
                        new ToolPhaseTimings(120L, 35L, 14L, 5L), TRACE_ID_A),
                new ToolExecutionPhaseDiagnostics(
                        "exec-2", "turn-1", "call-2",
                        new ToolPhaseTimings(null, 18L, 6L, null), TRACE_ID_B),
                new ToolExecutionPhaseDiagnostics(
                        "exec-2:process", "turn-1", "call-2",
                        new ToolPhaseTimings(999L, 999L, 999L, 999L), TRACE_ID_A),
                new ToolExecutionPhaseDiagnostics(
                        "exec-amb-a", "turn-1", "call-ambiguous",
                        new ToolPhaseTimings(1L, null, null, null), TRACE_ID_A),
                new ToolExecutionPhaseDiagnostics(
                        "exec-amb-b", "turn-2", "call-ambiguous",
                        new ToolPhaseTimings(2L, null, null, null), TRACE_ID_B)));
        when(toolExecutions.listPhaseDiagnosticsBySession(TENANT, SESSION)).thenReturn(List.of(
                new ToolExecutionPhaseDiagnostics(
                        "exec-only", "turn-3", "call-only",
                        new ToolPhaseTimings(null, null, 7L, 3L), TRACE_ID_B),
                new ToolExecutionPhaseDiagnostics(
                        "exec-fallback", "turn-4", "call-other",
                        new ToolPhaseTimings(null, 11L, 2L, null), TRACE_ID_A)));

        ManagedSessionActivityService service = new ManagedSessionActivityService(
                sessions, records, null, toolExecutions, settings);
        JsonNode result = service.list(TENANT, ACTOR, SESSION, "tools", null, 50);
        JsonNode items = result.path("items");
        assertThat(items).hasSize(5);

        // Matched by executionCallId; preserves existing measurements.executionDurationMs.
        JsonNode item1 = items.get(0);
        assertThat(item1.at("/measurements/executionDurationMs").asText()).isEqualTo("750");
        assertThat(item1.at("/phaseTimings/approvalWaitMs").asLong()).isEqualTo(120L);
        assertThat(item1.at("/phaseTimings/runtimeWaitMs").asLong()).isEqualTo(35L);
        assertThat(item1.at("/phaseTimings/brokerDispatchMs").asLong()).isEqualTo(14L);
        assertThat(item1.at("/phaseTimings/deliveryMs").asLong()).isEqualTo(5L);
        assertThat(item1.path("traceId").asText()).isEqualTo(TRACE_ID_A);

        // Matched unambiguously by functionCallId after excluding :process child row.
        JsonNode item2 = items.get(1);
        assertThat(item2.at("/measurements/executionDurationMs").asText()).isEqualTo("310");
        assertThat(item2.at("/phaseTimings/runtimeWaitMs").asLong()).isEqualTo(18L);
        assertThat(item2.at("/phaseTimings/brokerDispatchMs").asLong()).isEqualTo(6L);
        assertThat(item2.path("phaseTimings").has("approvalWaitMs")).isFalse();
        assertThat(item2.path("traceId").asText()).isEqualTo(TRACE_ID_B);

        // Ambiguous functionCallId without executionCallId refuses to guess.
        JsonNode item3 = items.get(2);
        assertThat(item3.at("/measurements/executionDurationMs").asText()).isEqualTo("90");
        assertThat(item3.path("phaseTimings").isNull()).isTrue();
        assertThat(item3.path("traceId").isNull()).isTrue();

        // Missing functionCallId falls back to session-scoped lookup by executionCallId.
        JsonNode item4 = items.get(3);
        assertThat(item4.at("/phaseTimings/brokerDispatchMs").asLong()).isEqualTo(7L);
        assertThat(item4.at("/phaseTimings/deliveryMs").asLong()).isEqualTo(3L);
        assertThat(item4.path("traceId").asText()).isEqualTo(TRACE_ID_B);

        // Both functionCallId and executionCallId present, but executionCallId not returned by toolCallId batch.
        JsonNode item5 = items.get(4);
        assertThat(item5.at("/phaseTimings/runtimeWaitMs").asLong()).isEqualTo(11L);
        assertThat(item5.at("/phaseTimings/brokerDispatchMs").asLong()).isEqualTo(2L);
        assertThat(item5.path("traceId").asText()).isEqualTo(TRACE_ID_A);

        // Toggle expose-trace-id=false masks traceId while keeping phaseTimings intact.
        settings.getDiagnostics().setExposeTraceId(false);
        JsonNode masked = service.list(TENANT, ACTOR, SESSION, "tools", null, 50);
        assertThat(masked.path("items").get(0).path("traceId").isNull()).isTrue();
        assertThat(masked.path("items").get(0).at("/phaseTimings/approvalWaitMs").asLong()).isEqualTo(120L);
    }

    @Test
    void sessionActivityGracefullyDegradesWithoutToolRepositoryAndSkipsNonToolKinds() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
        ToolExecutionRepository toolExecutions = mock(ToolExecutionRepository.class);
        stubReadyActivityStore(records, List.of(toolActivityItem("inv-1", "call-1", "exec-1", "123")));

        ManagedSessionActivityService withoutRepo = new ManagedSessionActivityService(sessions, records);
        JsonNode degraded = withoutRepo.list(TENANT, ACTOR, SESSION, "tools", null, 50);
        JsonNode toolItem = degraded.path("items").get(0);
        assertThat(toolItem.at("/measurements/executionDurationMs").asText()).isEqualTo("123");
        assertThat(toolItem.path("phaseTimings").isNull()).isTrue();
        assertThat(toolItem.path("traceId").isNull()).isTrue();

        ManagedSessionActivityService withRepo = new ManagedSessionActivityService(
                sessions, records, null, toolExecutions, new ManagedAgentProperties());
        JsonNode files = withRepo.list(TENANT, ACTOR, SESSION, "files", null, 50);
        assertThat(files.path("items").get(0).has("phaseTimings")).isFalse();
        assertThat(files.path("items").get(0).has("traceId")).isFalse();
        verifyNoInteractions(toolExecutions);

        when(sessions.requireReadableSession("foreign-tenant", ACTOR, SESSION))
                .thenThrow(new ManagedAgentException(404, "not_found", "Session not found."));
        assertThatThrownBy(() -> withRepo.list("foreign-tenant", ACTOR, SESSION, "tools", null, 50))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(404);
        verifyNoInteractions(toolExecutions);
    }

    @Test
    void turnTimingsPaginationRoundTripsMaxLengthTurnIdCursor() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionQueryStore store = mock(SessionQueryStore.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();
        String maxTurnId = "t".repeat(128);
        TurnPhaseDiagnostics t1 = new TurnPhaseDiagnostics(
                maxTurnId, "p-1", new TurnPhaseTimings(10L, null, null, null, 1), TRACE_ID_A);
        TurnPhaseDiagnostics t2 = new TurnPhaseDiagnostics(
                "turn-after-max", "p-2", new TurnPhaseTimings(20L, null, null, null, 1), TRACE_ID_B);
        when(store.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 1))
                .thenReturn(Optional.of(new TurnPhaseDiagnosticsPage(List.of(t1), true)));
        when(store.listTurnPhaseDiagnosticsPage(TENANT, SESSION, maxTurnId, 1))
                .thenReturn(Optional.of(new TurnPhaseDiagnosticsPage(List.of(t2), false)));

        ManagedSessionTurnTimingsService service =
                new ManagedSessionTurnTimingsService(sessions, store, settings, JSON);
        JsonNode page1 = service.query(TENANT, ACTOR, SESSION, null, null, 1);
        assertThat(page1.path("hasMore").asBoolean()).isTrue();
        String cursor = page1.path("nextCursor").asText();
        assertThat(cursor.length()).isGreaterThan(256);

        JsonNode page2 = service.query(TENANT, ACTOR, SESSION, null, cursor, 1);
        assertThat(page2.path("hasMore").asBoolean()).isFalse();
        assertThat(page2.path("items")).hasSize(1);
        assertThat(page2.path("items").get(0).path("turnId").asText()).isEqualTo("turn-after-max");
        verify(store, never()).listTurnPhaseDiagnostics(anyString(), anyString());
    }

    @Test
    void turnTimingsQueryAppliesExplicitLimitToTurnIdsAndReturnsAllWhenLimitOmitted() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionQueryStore store = mock(SessionQueryStore.class);
        ManagedAgentProperties settings = new ManagedAgentProperties();
        List<TurnPhaseDiagnostics> all = IntStream.rangeClosed(1, 25)
                .mapToObj(index -> new TurnPhaseDiagnostics(
                        "turn-" + index, "p-" + index,
                        new TurnPhaseTimings((long) index, null, null, null, 1), TRACE_ID_A))
                .toList();
        List<String> requested = all.stream().map(TurnPhaseDiagnostics::turnId).toList();
        when(store.findTurnPhaseDiagnosticsByTurnIds(eq(TENANT), eq(SESSION), any(Collection.class)))
                .thenReturn(all);

        ManagedSessionTurnTimingsService service =
                new ManagedSessionTurnTimingsService(sessions, store, settings, JSON);

        // Omitted limit returns all matched turnIds (beyond default 20) without truncation.
        JsonNode full = service.query(TENANT, ACTOR, SESSION, requested, null, null);
        assertThat(full.path("items")).hasSize(25);
        assertThat(full.path("hasMore").asBoolean()).isFalse();
        assertThat(full.path("nextCursor").isNull()).isTrue();

        // Explicit limit caps matched turnIds and flags hasMore without emitting a cursor.
        JsonNode capped = service.query(TENANT, ACTOR, SESSION, requested, null, 5);
        assertThat(capped.path("items")).hasSize(5);
        assertThat(capped.path("items").get(0).path("turnId").asText()).isEqualTo("turn-1");
        assertThat(capped.path("items").get(4).path("turnId").asText()).isEqualTo("turn-5");
        assertThat(capped.path("hasMore").asBoolean()).isTrue();
        assertThat(capped.path("nextCursor").isNull()).isTrue();

        // Explicit limit equal to matches does not set hasMore.
        JsonNode exact = service.query(TENANT, ACTOR, SESSION, requested, null, 25);
        assertThat(exact.path("items")).hasSize(25);
        assertThat(exact.path("hasMore").asBoolean()).isFalse();
        assertThat(exact.path("nextCursor").isNull()).isTrue();
        verify(store, never()).listTurnPhaseDiagnostics(anyString(), anyString());
    }

    @Test
    void sessionQueryStoreDefaultFallbackMethodsMatchPushdownContract() {
        SessionQueryStore fallback = mock(SessionQueryStore.class, CALLS_REAL_METHODS);
        TurnPhaseDiagnostics t1 = new TurnPhaseDiagnostics(
                "turn-1", "p-1", new TurnPhaseTimings(10L, null, null, null, 1), TRACE_ID_A);
        TurnPhaseDiagnostics t2 = new TurnPhaseDiagnostics(
                "turn-2", "p-2", new TurnPhaseTimings(20L, null, null, null, 1), TRACE_ID_B);
        TurnPhaseDiagnostics t3 = new TurnPhaseDiagnostics(
                "turn-3", "p-3", new TurnPhaseTimings(30L, null, null, null, 1), null);
        when(fallback.listTurnPhaseDiagnostics(TENANT, SESSION)).thenReturn(List.of(t1, t2, t3));

        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 2))
                .contains(new TurnPhaseDiagnosticsPage(List.of(t1, t2), true));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-2", 2))
                .contains(new TurnPhaseDiagnosticsPage(List.of(t3), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-3", 2))
                .contains(new TurnPhaseDiagnosticsPage(List.of(), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "missing", 2))
                .isEmpty();
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 0))
                .contains(new TurnPhaseDiagnosticsPage(List.of(), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-1", Integer.MAX_VALUE))
                .contains(new TurnPhaseDiagnosticsPage(List.of(t2, t3), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-3", Integer.MAX_VALUE))
                .contains(new TurnPhaseDiagnosticsPage(List.of(), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(" ", SESSION, null, 2))
                .contains(new TurnPhaseDiagnosticsPage(List.of(), false));
        assertThat(fallback.listTurnPhaseDiagnosticsPage(" ", SESSION, "turn-1", 2))
                .isEmpty();

        List<String> withNulls = new ArrayList<>();
        withNulls.add(null);
        withNulls.add(" ");
        withNulls.add("turn-3");
        withNulls.add("turn-1");
        assertThat(fallback.findTurnPhaseDiagnosticsByTurnIds(TENANT, SESSION, withNulls))
                .containsExactly(t1, t3);
    }

    @Test
    void turnTimingsServicePushesDownKeysetPaginationAndBatchTurnIdsOnRealStore() throws Exception {
        try (DruidDataSource pool = new DruidDataSource()) {
            pool.setUrl("jdbc:h2:mem:turn_timings_pushdown_" + UUID.randomUUID().toString().replace("-", "")
                    + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
            pool.setUsername("sa");
            pool.setPassword("");
            pool.setDriverClassName("org.h2.Driver");
            pool.setInitialSize(1);
            pool.setMinIdle(1);
            pool.setMaxActive(1);
            pool.setMaxWait(250L);
            pool.init();

            ManagedSchema.initialize(pool);
            record RecordedQuery(String sql, List<Object> args) {
            }
            List<RecordedQuery> executedQueries = new ArrayList<>();
            JdbcTemplate recordingJdbc = new JdbcTemplate(pool) {
                @Override
                public <T> List<T> query(String sql, RowMapper<T> rowMapper, Object... args) {
                    executedQueries.add(new RecordedQuery(
                            sql, args == null ? List.of() : Arrays.asList(args)));
                    return super.query(sql, rowMapper, args);
                }
            };
            ManagedAgentStore store = new ManagedAgentStore(
                    recordingJdbc, JSON, Clock.systemUTC(), events -> {},
                    new JdbcManagedWorkspaceRegistry(recordingJdbc),
                    new ManagedAgentProperties(), mock(HarnessRules.class), null,
                    new JdbcManagedSessionSkills(recordingJdbc, JSON, new RequestDigests(), null),
                    null, null, null, null, null, null, null, null, null);

            recordingJdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,"
                    + "approval_mode,gmt_create,gmt_modified) VALUES (?,?,'agent','ACTIVE','manual',0,0)",
                    TENANT, SESSION);
            recordingJdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,"
                    + "approval_mode,gmt_create,gmt_modified) VALUES ('tenant-b',?,'agent','ACTIVE','manual',0,0)",
                    SESSION);

            List<String> expectedOrder = new ArrayList<>();
            for (int i = 0; i < 65; i++) {
                String turnId = String.format("turn-%03d", i);
                // Force five same-millisecond turns around the page boundary (indices 18..22).
                // index 17 is 1170, indices 18..22 share 1200, index 23 is 1230.
                long createdAt = (i >= 18 && i <= 22) ? 1200L : 1000L + i * 10L;
                recordingJdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,"
                                + "input_json,payload_digest,status,gmt_create,gmt_modified,version)"
                                + " VALUES (?,?,?,?,'[]','sha256:" + "a".repeat(64)
                                + "','COMPLETED',?,?,1)",
                        TENANT, SESSION, turnId, "prompt-" + turnId, createdAt, createdAt);
                store.mergeTurnPhaseTimings(TENANT, SESSION, turnId,
                        new TurnPhaseTimings((long) (i + 1), null, null, null, 1));
                expectedOrder.add(turnId);
            }
            recordingJdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,"
                            + "input_json,payload_digest,status,gmt_create,gmt_modified,version)"
                            + " VALUES ('tenant-b',?,'turn-foreign','prompt-foreign','[]','sha256:"
                            + "b".repeat(64) + "','COMPLETED',500,500,1)",
                    SESSION);

            ManagedAgentService sessions = mock(ManagedAgentService.class);
            try (AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext()) {
                context.getBeanFactory().registerSingleton("managedAgentDataSource", pool);
                context.getBeanFactory().registerSingleton("managedAgentService", sessions);
                context.getBeanFactory().registerSingleton("sessionQueryStore", store);
                context.register(SinglePoolTurnTimingsTxConfig.class);
                context.refresh();

                ManagedSessionTurnTimingsService proxied =
                        context.getBean(ManagedSessionTurnTimingsService.class);
                assertThat(AopUtils.isAopProxy(proxied)).isTrue();

                executedQueries.clear();
                List<String> collected = new ArrayList<>();
                String cursor = null;
                int pages = 0;
                while (true) {
                    JsonNode page = proxied.query(TENANT, ACTOR, SESSION, null, cursor, 20);
                    pages++;
                    for (JsonNode item : page.path("items")) {
                        collected.add(item.path("turnId").asText());
                    }
                    if (!page.path("hasMore").asBoolean()) {
                        assertThat(page.path("nextCursor").isNull()).isTrue();
                        break;
                    }
                    cursor = page.path("nextCursor").asText();
                    assertThat(cursor).isNotBlank();
                }

                assertThat(pages).isEqualTo(4);
                assertThat(collected).containsExactlyElementsOf(expectedOrder);
                // Every page SQL must either look up one cursor anchor or bind LIMIT 21 (20 + 1); never full scan.
                assertThat(executedQueries).isNotEmpty();
                assertThat(executedQueries).allMatch(query -> query.sql().contains("LIMIT ?")
                        || query.sql().contains("SELECT gmt_create, turn_id FROM ma_turn WHERE tenant_id = ?"));
                List<RecordedQuery> pagedQueries = executedQueries.stream()
                        .filter(query -> query.sql().contains("LIMIT ?"))
                        .toList();
                assertThat(pagedQueries).hasSize(4);
                assertThat(pagedQueries).allSatisfy(query ->
                        assertThat(query.args().getLast()).isEqualTo(21));

                // Unknown or trailing-space cursor anchor fails closed with 400 invalid_cursor.
                String forgedLastPage = proxied.query(TENANT, ACTOR, SESSION, null, null, 1)
                        .path("nextCursor").asText();
                String deletedTurnCursor = Base64.getUrlEncoder().withoutPadding().encodeToString(
                        (new String(Base64.getUrlDecoder().decode(forgedLastPage),
                                StandardCharsets.UTF_8).replace("turn-000", "turn-missing"))
                                .getBytes(StandardCharsets.UTF_8));
                assertThatThrownBy(() -> proxied.query(TENANT, ACTOR, SESSION, null, deletedTurnCursor, 20))
                        .isInstanceOf(ManagedAgentException.class)
                        .extracting("status", "code")
                        .containsExactly(400, "invalid_cursor");

                // Multi-turnIds batch query uses WHERE ... turn_id IN (...) and never full-table scans.
                executedQueries.clear();
                JsonNode batch = proxied.query(TENANT, ACTOR, SESSION,
                        List.of("turn-064", "turn-019", "turn-000", "turn-foreign", "turn-000 "),
                        null, null);
                assertThat(batch.path("items")).hasSize(3);
                assertThat(batch.path("items").get(0).path("turnId").asText()).isEqualTo("turn-000");
                assertThat(batch.path("items").get(1).path("turnId").asText()).isEqualTo("turn-019");
                assertThat(batch.path("items").get(2).path("turnId").asText()).isEqualTo("turn-064");
                assertThat(batch.path("hasMore").asBoolean()).isFalse();
                assertThat(executedQueries).hasSize(1);
                assertThat(executedQueries.getFirst().sql()).contains("AND turn_id IN (");

                JsonNode cappedBatch = proxied.query(TENANT, ACTOR, SESSION,
                        List.of("turn-064", "turn-019", "turn-000"), null, 2);
                assertThat(cappedBatch.path("items")).hasSize(2);
                assertThat(cappedBatch.path("items").get(0).path("turnId").asText()).isEqualTo("turn-000");
                assertThat(cappedBatch.path("items").get(1).path("turnId").asText()).isEqualTo("turn-019");
                assertThat(cappedBatch.path("hasMore").asBoolean()).isTrue();
                assertThat(cappedBatch.path("nextCursor").isNull()).isTrue();
            }
        }
    }

    @Test
    void sessionActivityIsolatesToolPhaseTimingsAcrossTenantsSharingSameSessionIdInJdbc() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:activity-tenant-isolation-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        AesGcmSecretProtector protector = new AesGcmSecretProtector("test", new byte[32]);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, protector);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source);

        RuntimeBindingRecord bindingA = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope(TENANT, "ws-1", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-a"));
        RuntimeBindingRecord bindingB = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope("tenant-b", "ws-1", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-b"));

        repo.findOrCreate(new ToolExecutionRecord(
                "exec-tenant-a", "idem-a", bindingA.getBindingId(), bindingA.getGeneration(),
                SESSION, "rt-a", "turn-1", "call-shared",
                "sha256:" + "a".repeat(64),
                Map.of("sessionId", "rt-a", "promptId", "turn-1",
                        "callId", "call-shared", "argsDigest", "sha256:" + "a".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        repo.findOrCreate(new ToolExecutionRecord(
                "exec-tenant-b", "idem-b", bindingB.getBindingId(), bindingB.getGeneration(),
                SESSION, "rt-b", "turn-1", "call-shared",
                "sha256:" + "b".repeat(64),
                Map.of("sessionId", "rt-b", "promptId", "turn-1",
                        "callId", "call-shared", "argsDigest", "sha256:" + "b".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        repo.findOrCreate(new ToolExecutionRecord(
                "exec-b-only", "idem-b-only", bindingB.getBindingId(), bindingB.getGeneration(),
                SESSION, "rt-b", "turn-2", "call-b-only",
                "sha256:" + "c".repeat(64),
                Map.of("sessionId", "rt-b", "promptId", "turn-2",
                        "callId", "call-b-only", "argsDigest", "sha256:" + "c".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));

        repo.mergePhaseTimings("exec-tenant-a", new ToolPhaseTimings(10L, 20L, 30L, 40L));
        repo.mergePhaseTimings("exec-tenant-b", new ToolPhaseTimings(900L, 800L, 700L, 600L));
        repo.mergePhaseTimings("exec-b-only", new ToolPhaseTimings(555L, null, null, null));
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                "00-" + TRACE_ID_A + "-1111111111111111-01", "exec-tenant-a");
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                "00-" + TRACE_ID_B + "-2222222222222222-01", "exec-tenant-b");
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                "00-" + TRACE_ID_B + "-3333333333333333-01", "exec-b-only");

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
        stubReadyActivityStore(records, List.of(
                toolActivityItem("inv-a", "call-shared", null, "100"),
                toolActivityItem("inv-foreign-call", "call-b-only", null, "200"),
                toolActivityItem("inv-foreign-exec", null, "exec-b-only", "300")));

        ManagedSessionActivityService service = new ManagedSessionActivityService(
                sessions, records, null, repo, new ManagedAgentProperties());
        JsonNode result = service.list(TENANT, ACTOR, SESSION, "tools", null, 50);
        JsonNode items = result.path("items");
        assertThat(items).hasSize(3);

        // Tenant A gets only its own row even when Tenant B shares the same sessionId & functionCallId.
        assertThat(items.get(0).at("/phaseTimings/approvalWaitMs").asLong()).isEqualTo(10L);
        assertThat(items.get(0).path("traceId").asText()).isEqualTo(TRACE_ID_A);

        // Tenant B-only rows are invisible to Tenant A by both functionCallId and executionCallId.
        assertThat(items.get(1).path("phaseTimings").isNull()).isTrue();
        assertThat(items.get(1).path("traceId").isNull()).isTrue();
        assertThat(items.get(2).path("phaseTimings").isNull()).isTrue();
        assertThat(items.get(2).path("traceId").isNull()).isTrue();
    }

    @Test
    void activityListReusesTransactionConnectionOnSingleConnectionDruidPool() throws Exception {
        try (DruidDataSource pool = new DruidDataSource()) {
            pool.setUrl("jdbc:h2:mem:phase_diag_pool_" + UUID.randomUUID().toString().replace("-", "")
                    + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
            pool.setUsername("sa");
            pool.setPassword("");
            pool.setDriverClassName("org.h2.Driver");
            pool.setInitialSize(1);
            pool.setMinIdle(1);
            pool.setMaxActive(1);
            pool.setMaxWait(250L);
            pool.init();

            ManagedSchema.initialize(pool);
            JdbcTemplate jdbc = new JdbcTemplate(pool);
            AesGcmSecretProtector protector = new AesGcmSecretProtector("test", new byte[32]);
            JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(pool, protector);
            JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(pool);

            RuntimeBindingRecord binding = bindings.findOrCreate(new RuntimeProvisionRequest(
                    new RuntimeScope(TENANT, "ws-pool", "1", "/tmp/ws-pool",
                            WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                    null, "local-process", "storage-pool"));
            repo.findOrCreate(new ToolExecutionRecord(
                    "exec-call-1", "idem-1", binding.getBindingId(), binding.getGeneration(),
                    SESSION, "rt-pool", "turn-1", "call-1",
                    "sha256:" + "a".repeat(64),
                    Map.of("sessionId", "rt-pool", "promptId", "turn-1",
                            "callId", "call-1", "argsDigest", "sha256:" + "a".repeat(64)),
                    ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                    null, null, 0L, 0L, null));
            repo.findOrCreate(new ToolExecutionRecord(
                    "exec-call-2", "idem-2", binding.getBindingId(), binding.getGeneration(),
                    SESSION, "rt-pool", "turn-1", "call-2",
                    "sha256:" + "b".repeat(64),
                    Map.of("sessionId", "rt-pool", "promptId", "turn-1",
                            "callId", "call-2", "argsDigest", "sha256:" + "b".repeat(64)),
                    ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                    null, null, 0L, 0L, null));
            repo.mergePhaseTimings("exec-call-1", new ToolPhaseTimings(15L, 25L, 35L, 45L));
            repo.mergePhaseTimings("exec-call-2", new ToolPhaseTimings(55L, null, null, null));
            jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                    "00-" + TRACE_ID_A + "-1111111111111111-01", "exec-call-1");
            jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                    "00-" + TRACE_ID_B + "-2222222222222222-01", "exec-call-2");

            ManagedAgentService sessions = mock(ManagedAgentService.class);
            ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
            // Item 1 exercises listPhaseDiagnosticsByToolCalls; item 2 (no functionCallId)
            // forces the session-scoped listPhaseDiagnosticsBySession fallback inside the same
            // REPEATABLE_READ transaction.
            stubReadyActivityStore(records, List.of(
                    toolActivityItem("inv-1", "call-1", null, "100"),
                    toolActivityItem("inv-2", null, "exec-call-2", "200")));

            try (AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext()) {
                context.getBeanFactory().registerSingleton("managedAgentDataSource", pool);
                context.getBeanFactory().registerSingleton("managedAgentService", sessions);
                context.getBeanFactory().registerSingleton("managedExtensionRecordStore", records);
                context.getBeanFactory().registerSingleton("toolExecutionRepository", repo);
                context.register(SinglePoolActivityTxConfig.class);
                context.refresh();

                ManagedSessionActivityService proxied = context.getBean(ManagedSessionActivityService.class);
                assertThat(AopUtils.isAopProxy(proxied)).isTrue();

                JsonNode result = proxied.list(TENANT, ACTOR, SESSION, "tools", null, 50);
                JsonNode items = result.path("items");
                assertThat(items).hasSize(2);
                assertThat(items.get(0).at("/measurements/executionDurationMs").asText()).isEqualTo("100");
                assertThat(items.get(0).at("/phaseTimings/approvalWaitMs").asLong()).isEqualTo(15L);
                assertThat(items.get(0).path("traceId").asText()).isEqualTo(TRACE_ID_A);
                assertThat(items.get(1).at("/measurements/executionDurationMs").asText()).isEqualTo("200");
                assertThat(items.get(1).at("/phaseTimings/approvalWaitMs").asLong()).isEqualTo(55L);
                assertThat(items.get(1).path("traceId").asText()).isEqualTo(TRACE_ID_B);
            }
        }
    }

    @Configuration
    @EnableTransactionManagement(proxyTargetClass = true)
    static class SinglePoolActivityTxConfig {
        @Bean(name = "managedAgentTransactionManager")
        PlatformTransactionManager managedAgentTransactionManager(DataSource dataSource) {
            return new DataSourceTransactionManager(dataSource);
        }

        @Bean
        ManagedSessionActivityService managedSessionActivityService(
                ManagedAgentService sessions,
                ManagedExtensionRecordStore records,
                ToolExecutionRepository toolExecutions) {
            return new ManagedSessionActivityService(
                    sessions, records, null, toolExecutions, new ManagedAgentProperties());
        }
    }

    @Configuration
    @EnableTransactionManagement(proxyTargetClass = true)
    static class SinglePoolTurnTimingsTxConfig {
        @Bean(name = "managedAgentTransactionManager")
        PlatformTransactionManager managedAgentTransactionManager(DataSource dataSource) {
            return new DataSourceTransactionManager(dataSource);
        }

        @Bean
        ManagedSessionTurnTimingsService managedSessionTurnTimingsService(
                ManagedAgentService sessions,
                SessionQueryStore store) {
            return new ManagedSessionTurnTimingsService(
                    sessions, store, new ManagedAgentProperties(), JSON);
        }
    }

    private static void stubReadyActivityStore(
            ManagedExtensionRecordStore records, List<JsonNode> items) {
        ObjectNode stats = JSON.createObjectNode()
                .put("readiness", "ready")
                .put("coverageStartSequence", "1")
                .put("startedAt", "2026-12-18T00:00:00Z");
        stats.putArray("coverageReasons");
        when(records.findActivityStatistics(TENANT, SESSION)).thenReturn(stats);
        when(records.diagnosticReadRevision(TENANT, SESSION)).thenReturn("1");
        when(records.diagnosticCommittedSequence(TENANT, SESSION)).thenReturn("10");
        when(records.listActivity(eq(TENANT), eq(SESSION), anyString(), anyLong(), any(), any(), anyInt()))
                .thenReturn(new ActivityPage(items, false, false, null, null));
        when(records.findTasks(eq(TENANT), eq(SESSION), any())).thenReturn(Map.of());
    }

    private static ObjectNode toolActivityItem(
            String invocationId, String functionCallId, String executionCallId, String durationMs) {
        ObjectNode item = JSON.createObjectNode()
                .put("invocationId", invocationId)
                .put("assistantMessageId", "msg-1")
                .put("ordinal", 0)
                .put("toolName", "run_shell_command")
                .put("toolKind", "hosted")
                .put("admission", "allowed")
                .put("execution", "success")
                .put("delivery", "complete")
                .put("capture", "complete")
                .put("requestSequence", "2")
                .put("requestedAt", 1000L);
        if (functionCallId == null) {
            item.putNull("functionCallId");
        } else {
            item.put("functionCallId", functionCallId);
        }
        item.putNull("providerCallId");
        if (executionCallId == null) {
            item.putNull("executionCallId");
        } else {
            item.put("executionCallId", executionCallId);
        }
        item.putNull("taskId");
        item.putNull("serverId");
        item.putNull("file");
        item.putNull("skill");
        item.putObject("measurements").put("executionDurationMs", durationMs);
        return item;
    }
}
