package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedTurnTimelineService;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.Objects;

/**
 * Exposes read-only turn timeline and coarse platform wait summaries for a
 * readable Managed Agent session.
 */
@RestController
public class ManagedTurnTimelineController {
    private final ManagedTurnTimelineService timeline;

    public ManagedTurnTimelineController(ManagedTurnTimelineService timeline) {
        this.timeline = Objects.requireNonNull(timeline, "timeline");
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/turn-timeline")
    public ResponseEntity<JsonNode> timeline(TenantContext tenant, @PathVariable String sessionId) {
        return noStore(timeline.timeline(tenant.tenantId(), tenant.requireActorId(), sessionId));
    }

    @PostMapping("/api/agent/web-shell/v1/session-turn-timeline/query")
    public ResponseEntity<JsonNode> queryTimeline(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return timeline(tenant, request.sessionId());
    }

    private static ResponseEntity<JsonNode> noStore(JsonNode body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(body);
    }
}
