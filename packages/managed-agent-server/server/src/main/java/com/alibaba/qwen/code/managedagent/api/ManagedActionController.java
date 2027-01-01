package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PermissionResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicActionList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchTarget;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionGetRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionRespondRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;

@RestController
public class ManagedActionController {
    private static final int MAX_RESULT_BYTES = 256 * 1024;
    private final ManagedActionService actions;
    private final ObjectMapper json;

    public ManagedActionController(ManagedActionService actions, ObjectMapper json) {
        this.actions = actions;
        this.json = json;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/actions")
    public PublicActionList list(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit,
            @RequestParam(name = "include_children", defaultValue = "false") boolean includeChildren) {
        return actions.listPublic(tenant.tenantId(), tenant.actorId(), sessionId, cursor, limit, includeChildren);
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/actions/{actionId}")
    public JsonNode get(
            TenantContext tenant, @PathVariable String sessionId, @PathVariable String actionId) {
        return actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, false);
    }

    @PostMapping("/v1/agents/sessions/{sessionId}/actions/{actionId}/responses")
    public ResponseEntity<PublicCommandOperation> respond(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String actionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody PermissionResponse response) {
        var admission =
                actions.respond(
                        tenant.tenantId(),
                        tenant.actorId(),
                        sessionId,
                        actionId,
                        idempotencyKey,
                        response.kind(),
                        response.inputRevision(),
                        response.policyRevision(),
                        response.optionId(), response.answers(), true);
        return ResponseEntity.accepted()
                .header("X-Qwen-Idempotent-Replay", Boolean.toString(admission.replayed()))
                .body(actions.publicOperation(admission.operation(), admission.replayed()));
    }

    @PostMapping("/api/agent/web-shell/v1/actions/query")
    public WebShellPage<JsonNode> query(
            TenantContext tenant, @Valid @RequestBody WebShellActionQueryRequest request) {
        return actions.listWebShell(
                tenant.tenantId(),
                tenant.actorId(),
                request.sessionId(),
                request.cursor(),
                request.limit() == null ? 20 : request.limit(), Boolean.TRUE.equals(request.includeChildren()));
    }

    @PostMapping("/api/agent/web-shell/v1/actions/query-batch")
    public Map<String, List<Map<String, Object>>> queryBatch(
            TenantContext tenant, @Valid @RequestBody WebShellActionBatchRequest request) throws JsonProcessingException {
        var targets = request.targets();
        if (targets.stream().map(WebShellActionBatchTarget::sessionId).distinct().count() != targets.size()) {
            throw new ManagedAgentException(400, "invalid_request", "Duplicate Action target");
        }
        int limit = request.limit() == null ? 20 : request.limit();
        List<Map<String, Object>> results = new ArrayList<>(targets.size());
        for (var target : targets) {
            if (Thread.currentThread().isInterrupted()) {
                throw new CancellationException();
            }
            String id = target.sessionId();
            try {
                var page = actions.listWebShell(tenant.tenantId(), tenant.actorId(), id,
                        target.cursor(), limit, Boolean.TRUE.equals(target.includeChildren()));
                Map<String, Object> result = Map.of("sessionId", id, "page", page);
                results.add(json.writeValueAsBytes(result).length <= MAX_RESULT_BYTES
                        ? result : Map.of("sessionId", id, "error", "page_too_large"));
            } catch (ManagedAgentException error) {
                String code = error.getCode();
                if (error.getStatus() == 404 && "session_not_found".equals(code)
                        || error.getStatus() == 400 && ("invalid_cursor".equals(code) || "unsupported_feature".equals(code))) {
                    results.add(Map.of("sessionId", id, "error", code));
                } else {
                    throw error;
                }
            }
        }
        if (Thread.currentThread().isInterrupted()) {
            throw new CancellationException();
        }
        return Map.of("results", results);
    }

    @PostMapping("/api/agent/web-shell/v1/actions/get")
    public JsonNode getWebShell(
            TenantContext tenant, @Valid @RequestBody WebShellActionGetRequest request) {
        return actions.get(
                tenant.tenantId(), tenant.actorId(), request.sessionId(), request.actionId(), true);
    }

    @PostMapping("/api/agent/web-shell/v1/actions/respond")
    public ResponseEntity<WebShellCommandOperation> respondWebShell(
            TenantContext tenant,
            @Valid @RequestBody WebShellActionRespondRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        var response = request.response();
        var admission =
                actions.respond(
                        tenant.tenantId(),
                        tenant.actorId(),
                        request.sessionId(),
                        request.actionId(),
                        request.idempotencyKey(),
                        response.kind(),
                        response.inputRevision(),
                        response.policyRevision(),
                        response.optionId(), response.answers(), false);
        return ResponseEntity.accepted()
                .body(actions.webOperation(admission.operation(), admission.replayed()));
    }
}
