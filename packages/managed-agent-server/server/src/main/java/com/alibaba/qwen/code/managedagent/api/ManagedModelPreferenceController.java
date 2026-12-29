package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelPreferenceStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/api/agent/web-shell/v1/model-preferences")
public class ManagedModelPreferenceController {
    private final ManagedAgentService service;
    private final ManagedModelPreferenceStore store;

    public ManagedModelPreferenceController(ManagedAgentService service, ManagedModelPreferenceStore store) {
        this.service = service;
        this.store = store;
    }

    @PostMapping("/query")
    public ResponseEntity<Map<String, Object>> query(TenantContext tenant, @RequestBody JsonNode body) {
        return preferences(tenant, body, false);
    }

    @PostMapping("/update")
    public ResponseEntity<Map<String, Object>> update(TenantContext tenant, @RequestBody JsonNode body) {
        return preferences(tenant, body, true);
    }

    private ResponseEntity<Map<String, Object>> preferences(TenantContext tenant, JsonNode body, boolean update) {
        String actor = tenant.requireActorId();
        String tenantId = tenant.tenantId();
        JsonNode selection = update ? body.get("selection") : null;
        int fields = (body.has("workspaceId") ? 1 : 0) + (selection == null ? 0 : 1);
        if (!body.isObject() || body.size() != fields) {
            throw invalid();
        }
        String workspace = body.has("workspaceId")
                ? new WorkspaceSelection(body.get("workspaceId").textValue(), ".").workspaceId() : null;
        var models = service.modelPreferenceOptions(tenantId, actor, workspace);
        if (selection != null) {
            String model = selection.path("modelId").textValue();
            String effort = selection.path("reasoningEffort").textValue();
            if (model == null || selection.size() != (effort == null ? 1 : 2)) {
                throw invalid();
            }
            var option = models.stream().filter(item -> model.equals(item.modelId())).findFirst()
                    .orElseThrow(() -> new ManagedAgentException(400, "unsupported_model", "Model is unavailable."));
            if (effort != null) {
                if (!SessionModelConfig.isValidReasoningEffort(effort)) {
                    throw new ManagedAgentException(400, "invalid_reasoning_effort", "Invalid reasoning effort.");
                }
                if (!service.queryWebShellSessionOptions(tenantId, actor, "qwen-code").reasoningEffortSupported()) {
                    throw new ManagedAgentException(409, "unsupported_feature",
                            "Reasoning effort selection is unavailable.");
                }
                if (option.reasoningEfforts() == null || !option.reasoningEfforts().contains(effort)) {
                    throw new ManagedAgentException(400, "unsupported_reasoning_effort",
                            "The selected model does not support the requested reasoning effort.");
                }
            }
            store.update(tenantId, actor, workspace, model, effort);
        } else if (update) {
            store.update(tenantId, actor, workspace, null, null);
        }
        var result = store.read(tenantId, actor, workspace);
        result.put("models", models);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid model preferences.");
    }
}
