package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupService;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Surface A WebShell endpoints for tenant/Workspace hourly usage ledger and
 * performance SLO queries.
 */
@RestController
@RequestMapping("/api/agent/web-shell/v1/status")
public class ManagedUsageStatusController {
    private final ManagedUsageRollupService rollupService;

    public ManagedUsageStatusController(ManagedUsageRollupService rollupService) {
        this.rollupService = rollupService;
    }

    @PostMapping("/usage/query")
    public ResponseEntity<UsageQueryResult> queryUsage(
            TenantContext context,
            @RequestBody(required = false) UsageQueryRequest body) {
        context.requireActorId();
        UsageQuery query = body == null
                ? UsageQuery.EMPTY
                : new UsageQuery(
                        body.workspaceId(),
                        body.range(),
                        body.fromMs(),
                        body.toMs(),
                        body.utcOffsetMinutes(),
                        body.sourceKind(),
                        body.modelKey(),
                        body.heatmapDays());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(rollupService.queryUsage(context, query));
    }

    @PostMapping("/performance/query")
    public ResponseEntity<PerformanceQueryResult> queryPerformance(
            TenantContext context,
            @RequestBody(required = false) PerformanceQueryRequest body) {
        context.requireActorId();
        String effectiveRange = body == null
                ? null
                : (body.range() != null && !body.range().isBlank() ? body.range() : body.window());
        PerformanceQuery query = body == null
                ? PerformanceQuery.EMPTY
                : new PerformanceQuery(
                        body.workspaceId(),
                        effectiveRange,
                        body.fromMs(),
                        body.toMs(),
                        body.utcOffsetMinutes(),
                        body.sourceKind(),
                        body.modelKey());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(rollupService.queryPerformance(context, query));
    }

    public record UsageQueryRequest(
            String workspaceId,
            String range,
            Long fromMs,
            Long toMs,
            Integer utcOffsetMinutes,
            String sourceKind,
            String modelKey,
            Integer heatmapDays) {
    }

    public record PerformanceQueryRequest(
            String workspaceId,
            String range,
            String window,
            Long fromMs,
            Long toMs,
            Integer utcOffsetMinutes,
            String sourceKind,
            String modelKey) {
    }
}
