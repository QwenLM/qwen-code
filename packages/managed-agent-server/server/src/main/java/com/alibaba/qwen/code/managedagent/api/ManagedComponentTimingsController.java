package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SessionComponentTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingSlowCall;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellComponentTimingTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionComponentTimings;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

@RestController
public class ManagedComponentTimingsController {
    private static final int SCHEMA_VERSION = 1;
    private static final int MAX_RECENT_TURNS = 20;
    private static final String SCOPE_PROCESS_MEMORY = "process_memory";
    private static final CacheControl NO_STORE = CacheControl.noStore().cachePrivate();

    private final ManagedAgentService sessions;
    private final AgentStateStore store;
    private final SessionComponentTimingCollector collector;
    private final ManagedAgentProperties properties;

    public ManagedComponentTimingsController(
            ManagedAgentService sessions,
            AgentStateStore store,
            SessionComponentTimingCollector collector,
            ManagedAgentProperties properties) {
        this.sessions = sessions;
        this.store = store;
        this.collector = collector;
        this.properties = properties;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/component-timings")
    public ResponseEntity<WebShellSessionComponentTimings> getSessionComponentTimings(
            TenantContext tenant,
            @PathVariable String sessionId) {
        return query(tenant, sessionId);
    }

    @PostMapping("/api/agent/web-shell/v1/session-component-timings/query")
    public ResponseEntity<WebShellSessionComponentTimings> queryWebShellSessionComponentTimings(
            TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return query(tenant, request.sessionId());
    }

    private ResponseEntity<WebShellSessionComponentTimings> query(
            TenantContext tenant,
            String sessionId) {
        String tenantId = tenant.tenantId();
        String actorId = tenant.requireActorId();
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (!properties.getTelemetry().isSessionComponentTimingsEnabled()) {
            return ResponseEntity.ok()
                    .cacheControl(NO_STORE)
                    .body(new WebShellSessionComponentTimings(
                            SCHEMA_VERSION,
                            sessionId,
                            "disabled",
                            SCOPE_PROCESS_MEMORY,
                            null,
                            null,
                            false,
                            List.of(),
                            List.of(),
                            List.of()));
        }
        SessionComponentTimingCollector.Snapshot snapshot =
                collector.snapshot(tenantId, sessionId);
        boolean exposeTraceId = properties.getDiagnostics().isExposeTraceId();
        List<WebShellComponentTimingTurn> recentTurns = recentTurns(
                tenantId,
                sessionId,
                exposeTraceId,
                properties.getTelemetry().getTraceUrlTemplate());
        String availability = snapshot.recorded() ? "available" : "not_recorded";
        return ResponseEntity.ok()
                .cacheControl(NO_STORE)
                .body(new WebShellSessionComponentTimings(
                        SCHEMA_VERSION,
                        sessionId,
                        availability,
                        SCOPE_PROCESS_MEMORY,
                        snapshot.capturedSince(),
                        snapshot.updatedAt(),
                        snapshot.truncated(),
                        snapshot.groups(),
                        redactSlowCallTraceIds(snapshot.slowCalls(), exposeTraceId),
                        recentTurns));
    }

    private static List<WebShellComponentTimingSlowCall> redactSlowCallTraceIds(
            List<WebShellComponentTimingSlowCall> slowCalls,
            boolean exposeTraceId) {
        if (exposeTraceId || slowCalls.isEmpty()) {
            return slowCalls;
        }
        List<WebShellComponentTimingSlowCall> redacted = new ArrayList<>(slowCalls.size());
        for (WebShellComponentTimingSlowCall call : slowCalls) {
            redacted.add(call.traceId() == null
                    ? call
                    : new WebShellComponentTimingSlowCall(
                            call.spanName(),
                            call.groupId(),
                            call.route(),
                            call.startedAt(),
                            call.durationMs(),
                            call.outcome(),
                            null,
                            call.turnId(),
                            call.phasesMs()));
        }
        return List.copyOf(redacted);
    }

    private List<WebShellComponentTimingTurn> recentTurns(
            String tenantId,
            String sessionId,
            boolean exposeTraceId,
            String traceUrlTemplate) {
        TurnPage page = store.listTurns(tenantId, sessionId, null, null, MAX_RECENT_TURNS);
        if (page == null || page.turns() == null || page.turns().isEmpty()) {
            return List.of();
        }
        List<WebShellComponentTimingTurn> result = new ArrayList<>(page.turns().size());
        for (TurnSummary summary : page.turns()) {
            String traceId = exposeTraceId
                    ? extractTraceId(store.findTurn(tenantId, sessionId, summary.turnId()).orElse(null))
                    : null;
            String traceUrl = exposeTraceId
                    ? ManagedAgentProperties.Telemetry.renderTraceUrl(traceUrlTemplate, traceId)
                    : null;
            result.add(new WebShellComponentTimingTurn(
                    summary.turnId(),
                    summary.status(),
                    summary.createdAt(),
                    summary.completedAt(),
                    traceId,
                    traceUrl));
        }
        return List.copyOf(result);
    }

    private static String extractTraceId(TurnRecord turn) {
        if (turn == null) {
            return null;
        }
        TraceContext context = turn.traceContext();
        if (context == null || context.traceId() == null) {
            return null;
        }
        String normalized = context.traceId().trim().toLowerCase(Locale.ROOT);
        return ManagedAgentProperties.Telemetry.isValidTraceId(normalized) ? normalized : null;
    }
}
