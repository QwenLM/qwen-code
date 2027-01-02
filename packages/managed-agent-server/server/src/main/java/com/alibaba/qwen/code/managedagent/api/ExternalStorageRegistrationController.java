package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.List;
import java.util.Map;

@RestController
public final class ExternalStorageRegistrationController {
    private static final int MATERIALIZE_LIMIT = 1280 * 1024;
    private final ExternalStorageRegistrationStore store;
    private final ExternalWorkspaceMaterializationStore workspaces;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

    public ExternalStorageRegistrationController(ExternalStorageRegistrationStore store,
            ExternalWorkspaceMaterializationStore workspaces, ManagedAgentProperties properties, ServerProperties server) {
        this.store = store;
        this.workspaces = workspaces;
        this.properties = properties;
        this.server = server;
    }

    public record Request(ExternalStorageRegistration.ExternalStorageIdentity identity,
            ExternalStorageRegistration.StorageAlias alias, String idempotencyKey, String requestId) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/storage:register-external", consumes = "application/json")
    public ResponseEntity<ExternalStorageRegistrationStore.Receipt> register(
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        String tenant = request.getHeader(TenantContextFilter.HEADER);
        byte[] bytes = request.getInputStream().readNBytes(16385);
        if (bytes.length > 16384) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Registration payload exceeds the limit.", false);
        }
        Request input;
        ExternalStorageRegistration registration;
        try {
            input = json.readValue(bytes, Request.class);
            if (input == null || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
            registration = new ExternalStorageRegistration(input.identity(), input.alias());
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_registration",
                    "Invalid external storage registration.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(store.registerExternalStorage(tenant, input.idempotencyKey(), registration));
    }

    public record UpdateCapabilitiesRequest(String providerId, String tenantWorkspaceId,
            Boolean foregroundShellSupported,
            @JsonDeserialize(using = ExternalStorageRegistration.GrepFlag.class) Boolean grepSupported, String requestId) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/storage:update-capabilities", consumes = "application/json")
    public ResponseEntity<ExternalStorageRegistrationStore.CapabilityUpdateReceipt> updateCapabilities(
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        String tenant = request.getHeader(TenantContextFilter.HEADER);
        byte[] bytes = request.getInputStream().readNBytes(16385);
        if (bytes.length > 16384) {
            throw new RuntimeBrokerException(413, "payload_too_large",
                    "Capability update payload exceeds the limit.", false);
        }
        UpdateCapabilitiesRequest input;
        try {
            input = json.readValue(bytes, UpdateCapabilitiesRequest.class);
            if (input == null
                    || input.foregroundShellSupported() == null
                    || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_capability_update",
                    "Invalid external storage capability update.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(
                store.updateExternalStorageCapabilities(
                        tenant, input.providerId(), input.tenantWorkspaceId(),
                        input.foregroundShellSupported(), input.grepSupported()));
    }

    public record MaterializeRequest(String registeredAliasId, String displayName, String ownerActorId,
            String idempotencyKey, String requestId, List<InstructionTexts.InstructionFile> instructionFiles,
            List<WorkspaceRules.RuleFile> ruleFiles) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/workspace:materialize-external", consumes = "application/json")
    public ResponseEntity<ExternalWorkspaceMaterializationStore.Receipt> materialize(
            HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        byte[] bytes = request.getInputStream().readNBytes(MATERIALIZE_LIMIT + 1);
        if (bytes.length > MATERIALIZE_LIMIT) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Materialization payload exceeds the limit.", false);
        }
        MaterializeRequest input;
        try {
            input = json.readValue(bytes, MaterializeRequest.class);
            if (input == null || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_materialization",
                    "Invalid external Workspace materialization.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(workspaces.materialize(
                request.getHeader(TenantContextFilter.HEADER), input.registeredAliasId(), input.displayName(),
                input.ownerActorId(), input.idempotencyKey(), input.instructionFiles(), input.ruleFiles()));
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/workspace:manage-external", consumes = "application/json")
    public ResponseEntity<Map<String, String>> manage(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        response.setHeader("Cache-Control", "no-store");
        requireOperator(request);
        byte[] bytes = request.getInputStream().readNBytes(16385);
        if (bytes.length > 16384) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Workspace payload exceeds the limit.", false);
        }
        try {
            var input = json.readTree(bytes);
            String operation = input.path("operation").textValue();
            String workspace = input.path("workspaceId").textValue();
            String actor = input.path("ownerActorId").textValue();
            String id = input.path("requestId").textValue();
            String name = input.path("displayName").textValue();
            boolean rename = "rename".equals(operation);
            if (workspace == null || !workspace.matches("[A-Za-z0-9._-]{1,128}")
                    || actor == null || actor.isBlank() || id == null || !id.matches("[\\x21-\\x7e]{1,128}")
                    || input.size() != (rename ? 5 : 4) || !rename && !"remove".equals(operation)
                    || rename && (name == null || name.isBlank() || name.length() > 128
                            || name.codePoints().anyMatch(Character::isISOControl))) {
                throw new IllegalArgumentException();
            }
            RequestIdFilter.useClientId(request, response, id);
            workspaces.manage(request.getHeader(TenantContextFilter.HEADER), workspace, actor, operation, name, id);
            return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                    .body(Map.of("workspaceId", workspace, "operation", operation));
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_management",
                    "Invalid external Workspace management request.", false);
        }
    }

    private void requireOperator(HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
    }
}
