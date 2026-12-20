package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ComponentTimingTracer;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SessionComponentTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.List;
import java.util.Optional;

import static org.hamcrest.Matchers.nullValue;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedComponentTimingsControllerTest {
    private static final String TRACE_ID = "0123456789abcdef0123456789abcdef";
    private static final String SPAN_ID = "0123456789abcdef";

    private ManagedAgentService sessions;
    private AgentStateStore store;
    private SessionComponentTimingCollector collector;
    private ManagedAgentProperties properties;
    private MockMvc mvc;

    @BeforeEach
    void setup() {
        sessions = mock(ManagedAgentService.class);
        store = mock(AgentStateStore.class);
        collector = new SessionComponentTimingCollector();
        properties = new ManagedAgentProperties();
        mvc = MockMvcBuilders.standaloneSetup(
                        new ManagedComponentTimingsController(sessions, store, collector, properties))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
    }

    @Test
    void disabledSwitchReturnsDisabledWithEmptyArraysAndNeverLeaksBufferedData() throws Exception {
        properties.getTelemetry().setSessionComponentTimingsEnabled(false);
        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);
        try (var span = tracer.spanBuilder("managed_agent.harness.exchange")
                .attribute("managed_agent.tenant_id", "tenant-1")
                .attribute("session.id", "session-1")
                .start()) {
            span.setAttribute("managed_agent.harness.exchange.execution_ms", 42L);
        }

        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1")))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.schemaVersion").value(1))
                .andExpect(jsonPath("$.sessionId").value("session-1"))
                .andExpect(jsonPath("$.availability").value("disabled"))
                .andExpect(jsonPath("$.scope").value("process_memory"))
                .andExpect(jsonPath("$.capturedSince").value(nullValue()))
                .andExpect(jsonPath("$.updatedAt").value(nullValue()))
                .andExpect(jsonPath("$.truncated").value(false))
                .andExpect(jsonPath("$.groups").isEmpty())
                .andExpect(jsonPath("$.slowCalls").isEmpty())
                .andExpect(jsonPath("$.recentTurns").isEmpty());

        mvc.perform(post("/api/agent/web-shell/v1/session-component-timings/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.availability").value("disabled"))
                .andExpect(jsonPath("$.groups").isEmpty());

        verifyNoInteractions(store);
    }

    @Test
    void returnsNotRecordedThenAvailableWithGroupsSlowCallsAndRecentTurnTraceUrls() throws Exception {
        properties.getTelemetry().setSessionComponentTimingsEnabled(true);
        properties.getTelemetry().setTraceUrlTemplate("https://tracing.example.com/traces/{traceId}");
        when(store.listTurns(eq("tenant-1"), eq("session-1"), isNull(), isNull(), eq(20)))
                .thenReturn(new TurnPage(List.of(
                        new TurnSummary("session-1", "turn-2", "COMPLETED", 2000L, 2500L, null),
                        new TurnSummary("session-1", "turn-1", "COMPLETED", 1000L, 1200L, null)), false));
        when(store.findTurn("tenant-1", "session-1", "turn-2"))
                .thenReturn(Optional.of(turn("tenant-1", "session-1", "turn-2",
                        TraceContext.parse("00-" + TRACE_ID + "-" + SPAN_ID + "-01", null))));
        when(store.findTurn("tenant-1", "session-1", "turn-1"))
                .thenReturn(Optional.of(turn("tenant-1", "session-1", "turn-1", null)));

        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1")))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.availability").value("not_recorded"))
                .andExpect(jsonPath("$.groups").isEmpty())
                .andExpect(jsonPath("$.recentTurns.length()").value(2))
                .andExpect(jsonPath("$.recentTurns[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.recentTurns[0].traceId").value(TRACE_ID))
                .andExpect(jsonPath("$.recentTurns[0].traceUrl")
                        .value("https://tracing.example.com/traces/" + TRACE_ID))
                .andExpect(jsonPath("$.recentTurns[1].turnId").value("turn-1"))
                .andExpect(jsonPath("$.recentTurns[1].traceId").value(nullValue()))
                .andExpect(jsonPath("$.recentTurns[1].traceUrl").value(nullValue()));

        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);
        try (var dispatch = tracer.spanBuilder("managed_agent.turn.dispatch")
                .attribute("managed_agent.tenant_id", "tenant-1")
                .attribute("session.id", "session-1")
                .attribute("managed_agent.turn_id", "turn-2")
                .start()) {
            try (var exchange = tracer.spanBuilder("managed_agent.harness.exchange")
                    .attribute("http.route", "/session/{sessionId}/prompt")
                    .start()) {
                exchange.setAttribute("managed_agent.harness.exchange.enqueue_ms", 3L);
                exchange.setAttribute("managed_agent.harness.exchange.queue_wait_ms", 12L);
                exchange.setAttribute("managed_agent.harness.exchange.execution_ms", 80L);
                exchange.setAttribute("managed_agent.outcome", "ok");
            }
        }

        mvc.perform(post("/api/agent/web-shell/v1/session-component-timings/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.availability").value("available"))
                .andExpect(jsonPath("$.groups.length()").value(2))
                .andExpect(jsonPath("$.groups[0].id").value("harness"))
                .andExpect(jsonPath("$.groups[0].phases[0].key").value("enqueue_ms"))
                .andExpect(jsonPath("$.groups[0].phases[0].totalMs").value(3))
                .andExpect(jsonPath("$.groups[1].id").value("event_dispatch"))
                .andExpect(jsonPath("$.slowCalls.length()").value(2))
                .andExpect(jsonPath("$.recentTurns[0].traceUrl")
                        .value("https://tracing.example.com/traces/" + TRACE_ID));
    }

    @Test
    void rejectsUnknownFieldsMissingActorAndUnauthorizedSessions() throws Exception {
        properties.getTelemetry().setSessionComponentTimingsEnabled(true);
        when(sessions.requireReadableSession("tenant-2", "actor-2", "session-1"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Session was not found"));
        when(store.listTurns(eq("tenant-1"), eq("session-1"), isNull(), isNull(), anyInt()))
                .thenReturn(new TurnPage(List.of(), false));

        mvc.perform(post("/api/agent/web-shell/v1/session-component-timings/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\",\"extraField\":true}"))
                .andExpect(status().isBadRequest());

        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", null)))
                .andExpect(status().isUnauthorized());

        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-2", "actor-2")))
                .andExpect(status().isNotFound());
    }

    @Test
    void diagnosticsExposeTraceIdFalseRedactsSlowCallAndRecentTurnTraceIdOnBothRoutes()
            throws Exception {
        properties.getTelemetry().setSessionComponentTimingsEnabled(true);
        properties.getTelemetry().setTraceUrlTemplate("https://tracing.example.com/traces/{traceId}");
        properties.getDiagnostics().setExposeTraceId(false);
        TraceContext turnTrace =
                TraceContext.parse("00-" + TRACE_ID + "-" + SPAN_ID + "-01", null);
        when(store.listTurns(eq("tenant-1"), eq("session-1"), isNull(), isNull(), eq(20)))
                .thenReturn(new TurnPage(List.of(
                        new TurnSummary("session-1", "turn-2", "COMPLETED", 2000L, 2500L, null)), false));
        when(store.findTurn("tenant-1", "session-1", "turn-2"))
                .thenReturn(Optional.of(turn("tenant-1", "session-1", "turn-2", turnTrace)));

        ComponentTimingTracer tracer = new ComponentTimingTracer(ManagedTracer.NOOP, collector);
        try (var span = tracer.spanBuilder("managed_agent.harness.exchange")
                .parent(turnTrace)
                .attribute("managed_agent.tenant_id", "tenant-1")
                .attribute("session.id", "session-1")
                .attribute("managed_agent.turn_id", "turn-2")
                .start()) {
            span.setAttribute("managed_agent.harness.exchange.execution_ms", 55L);
        }

        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1")))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.availability").value("available"))
                .andExpect(jsonPath("$.groups[0].phases[0].totalMs").value(55))
                .andExpect(jsonPath("$.slowCalls.length()").value(1))
                .andExpect(jsonPath("$.slowCalls[0].spanName").value("managed_agent.harness.exchange"))
                .andExpect(jsonPath("$.slowCalls[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.slowCalls[0].durationMs").isNumber())
                .andExpect(jsonPath("$.slowCalls[0].phasesMs.execution_ms").value(55))
                .andExpect(jsonPath("$.slowCalls[0].traceId").value(nullValue()))
                .andExpect(jsonPath("$.recentTurns.length()").value(1))
                .andExpect(jsonPath("$.recentTurns[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.recentTurns[0].createdAt").value(2000))
                .andExpect(jsonPath("$.recentTurns[0].completedAt").value(2500))
                .andExpect(jsonPath("$.recentTurns[0].traceId").value(nullValue()))
                .andExpect(jsonPath("$.recentTurns[0].traceUrl").value(nullValue()));

        mvc.perform(post("/api/agent/web-shell/v1/session-component-timings/query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"session-1\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andExpect(jsonPath("$.availability").value("available"))
                .andExpect(jsonPath("$.groups[0].phases[0].totalMs").value(55))
                .andExpect(jsonPath("$.slowCalls.length()").value(1))
                .andExpect(jsonPath("$.slowCalls[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.slowCalls[0].phasesMs.execution_ms").value(55))
                .andExpect(jsonPath("$.slowCalls[0].traceId").value(nullValue()))
                .andExpect(jsonPath("$.recentTurns[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.recentTurns[0].traceId").value(nullValue()))
                .andExpect(jsonPath("$.recentTurns[0].traceUrl").value(nullValue()));

        properties.getDiagnostics().setExposeTraceId(true);
        mvc.perform(get("/v1/agents/sessions/session-1/component-timings")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-1", "actor-1")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.slowCalls[0].traceId").value(TRACE_ID))
                .andExpect(jsonPath("$.slowCalls[0].turnId").value("turn-2"))
                .andExpect(jsonPath("$.recentTurns[0].traceId").value(TRACE_ID))
                .andExpect(jsonPath("$.recentTurns[0].traceUrl")
                        .value("https://tracing.example.com/traces/" + TRACE_ID));
    }

    private static TurnRecord turn(String tenant, String session, String turnId, TraceContext trace) {
        return new TurnRecord(tenant, session, turnId, "prompt", List.of(), "digest",
                "COMPLETED", true, null, null, null, null, 0, 0, 0, null, null, null,
                1000L, 1200L, 1200L, 1L, trace);
    }
}
