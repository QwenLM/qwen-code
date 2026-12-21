package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.catalog.ManagedSessionResourcesService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActivityQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellDiagnosticStatsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellDiagnosticTraceRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelAttemptsQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelStatsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTurnTimingsQueryRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentTraceService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionActivityService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionTurnTimingsService;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
public class ManagedDiagnosticsController {
    private final ManagedSessionDiagnosticsService diagnostics;
    private final ManagedSessionResourcesService resources;
    private final ManagedAgentTraceService traces;
    private final ManagedSessionActivityService activity;
    private final ManagedSessionTurnTimingsService turnTimings;

    public ManagedDiagnosticsController(ManagedSessionDiagnosticsService diagnostics,
            ManagedSessionResourcesService resources, ManagedAgentTraceService traces,
            ManagedSessionActivityService activity,
            ManagedSessionTurnTimingsService turnTimings) {
        this.diagnostics = diagnostics;
        this.resources = resources;
        this.traces = traces;
        this.activity = activity;
        this.turnTimings = turnTimings;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/context-usage")
    public ResponseEntity<JsonNode> context(TenantContext tenant, @PathVariable String sessionId) {
        return noStore(diagnostics.context(tenant.tenantId(), tenant.requireActorId(), sessionId));
    }

    @PostMapping("/api/agent/web-shell/v1/session-context-usage/query")
    public ResponseEntity<JsonNode> queryContext(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return context(tenant, request.sessionId());
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/stats")
    public ResponseEntity<JsonNode> statistics(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam(name = "include_children", defaultValue = "false") boolean includeChildren,
            @RequestParam(name = "include_history", defaultValue = "false") boolean includeHistory) {
        return noStore(diagnostics.statistics(
                tenant.tenantId(), tenant.requireActorId(), sessionId, includeChildren, includeHistory));
    }

    @PostMapping("/api/agent/web-shell/v1/session-stats/query")
    public ResponseEntity<JsonNode> queryStatistics(TenantContext tenant,
            @Valid @RequestBody WebShellModelStatsRequest request) {
        return statistics(tenant, request.sessionId(),
                Boolean.TRUE.equals(request.includeChildren()), Boolean.TRUE.equals(request.includeHistory()));
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/model-attempts")
    public ResponseEntity<JsonNode> modelAttempts(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam(name = "turn_id", required = false) String turnId,
            @RequestParam(required = false) String source,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "50") int limit) {
        return noStore(diagnostics.modelAttempts(tenant.tenantId(), tenant.requireActorId(),
                sessionId, turnId, source, cursor, limit));
    }

    @PostMapping("/api/agent/web-shell/v1/session-model-attempts/query")
    public ResponseEntity<JsonNode> queryModelAttempts(TenantContext tenant,
            @Valid @RequestBody WebShellModelAttemptsQueryRequest request) {
        return modelAttempts(tenant, request.sessionId(), request.turnId(), request.source(),
                request.cursor(), request.limit() == null ? 50 : request.limit());
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/resources")
    public ResponseEntity<JsonNode> resources(TenantContext tenant, @PathVariable String sessionId) {
        return noStore(resources.get(tenant.tenantId(), tenant.requireActorId(), sessionId));
    }

    @PostMapping("/api/agent/web-shell/v1/session-resources/query")
    public ResponseEntity<JsonNode> queryResources(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return resources(tenant, request.sessionId());
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/agent-trace")
    public ResponseEntity<JsonNode> traces(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        return noStore(traces.list(tenant.tenantId(), tenant.requireActorId(), sessionId, cursor, limit));
    }

    @PostMapping("/api/agent/web-shell/v1/session-agent-trace/query")
    public ResponseEntity<JsonNode> queryTraces(TenantContext tenant,
            @Valid @RequestBody WebShellDiagnosticTraceRequest request) {
        return traces(tenant, request.sessionId(), request.cursor(), request.limit() == null ? 20 : request.limit());
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/activity-stats")
    public ResponseEntity<JsonNode> activityStatistics(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam(name = "include_children", defaultValue = "false") boolean includeChildren) {
        return noStore(activity.statistics(tenant.tenantId(), tenant.requireActorId(), sessionId, includeChildren));
    }

    @PostMapping("/api/agent/web-shell/v1/session-activity-stats/query")
    public ResponseEntity<JsonNode> queryActivityStatistics(TenantContext tenant,
            @Valid @RequestBody WebShellDiagnosticStatsRequest request) {
        return activityStatistics(tenant, request.sessionId(), Boolean.TRUE.equals(request.includeChildren()));
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/activity")
    public ResponseEntity<JsonNode> activity(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam String kind, @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "50") int limit) {
        return noStore(activity.list(tenant.tenantId(), tenant.requireActorId(), sessionId, kind, cursor, limit));
    }

    @PostMapping("/api/agent/web-shell/v1/session-activity/query")
    public ResponseEntity<JsonNode> queryActivity(TenantContext tenant, @Valid @RequestBody WebShellActivityQueryRequest request) {
        return activity(tenant, request.sessionId(), request.kind(), request.cursor(), request.limit() == null ? 50 : request.limit());
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/turn-timings")
    public ResponseEntity<JsonNode> turnTimings(TenantContext tenant, @PathVariable String sessionId,
            @RequestParam(name = "turn_id", required = false) String turnId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        List<String> turnIds = turnId == null ? null : List.of(turnId);
        return noStore(turnTimings.query(
                tenant.tenantId(), tenant.requireActorId(), sessionId, turnIds, cursor, limit));
    }

    @PostMapping("/api/agent/web-shell/v1/session-turn-timings/query")
    public ResponseEntity<JsonNode> queryTurnTimings(TenantContext tenant,
            @Valid @RequestBody WebShellTurnTimingsQueryRequest request) {
        return noStore(turnTimings.query(
                tenant.tenantId(), tenant.requireActorId(), request.sessionId(),
                request.turnIds(), request.cursor(), request.limit()));
    }

    private static ResponseEntity<JsonNode> noStore(JsonNode body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(body);
    }
}
