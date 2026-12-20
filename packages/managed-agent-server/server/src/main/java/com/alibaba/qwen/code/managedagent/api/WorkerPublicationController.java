package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;

/**
 * Public-surface scoped Tool Publication upload endpoints for Personal NAT
 * Workers ({@code /v1/worker/v1/sessions/{sessionId}/publications/{publicationId}/...}).
 *
 * <p>Requires both a valid device bearer credential from
 * {@link WorkerTokenAuthFilter} bound to the target {@code PERSONAL} Workspace
 * and the single-execution {@code X-Qwen-Tool-Publication-Token} grant checked
 * by {@link ToolPublicationDataStore}. Works transparently across self-hosted
 * SQL storage and multi-tenant OSS storage.
 */
@RestController
@RequestMapping("/v1/worker/v1/sessions/{sessionId}/publications/{publicationId}")
public class WorkerPublicationController {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
    private static final int MAX_CONTROL_BYTES = 64 * 1024;
    private static final int MAX_FINISH_BYTES = 2 * 1024 * 1024;

    private final ObjectProvider<ToolPublicationDataStore> dataStoreProvider;
    private final PersonalWorkerWorkspaceRepository workspaceRepository;

    public WorkerPublicationController(
            ObjectProvider<ToolPublicationDataStore> dataStoreProvider,
            PersonalWorkerWorkspaceRepository workspaceRepository) {
        this.dataStoreProvider = Objects.requireNonNull(dataStoreProvider, "dataStoreProvider");
        this.workspaceRepository = Objects.requireNonNull(workspaceRepository, "workspaceRepository");
    }

    @PostMapping("/segments/{streamId}/{ordinal}")
    public ResponseEntity<JsonNode> publishSegment(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("streamId") String streamId,
            @PathVariable("ordinal") int ordinal,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId,
            @RequestHeader(value = "X-Qwen-Tool-Segment-Digest", required = false) String digest)
            throws IOException {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        byte[] bytes = readBounded(request, MAX_SEGMENT_BYTES);
        JsonNode result =
                data.publishSegment(
                        key, publicationId, token, operationId, streamId, ordinal, bytes, digest);
        return producerResponse(result);
    }

    @PostMapping("/resources/{kind}/{slot}")
    public ResponseEntity<JsonNode> publishResource(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("kind") String kind,
            @PathVariable("slot") String slot,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId)
            throws IOException {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        byte[] bytes = readBounded(request, MAX_SEGMENT_BYTES);
        JsonNode result =
                data.publishResource(key, publicationId, token, operationId, slot, kind, bytes);
        return producerResponse(result);
    }

    @PostMapping("/streams/{streamId}/seal")
    public ResponseEntity<JsonNode> sealStream(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("streamId") String streamId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId)
            throws IOException {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode body = ToolPublicationContract.readJson(readBounded(request, MAX_CONTROL_BYTES));
        JsonNode result =
                data.seal(
                        key,
                        publicationId,
                        token,
                        operationId,
                        streamId,
                        body.path("segmentCount").asInt(-1),
                        body.path("byteLength").asLong(-1),
                        body.path("digest").asText(null));
        return producerResponse(result);
    }

    @PostMapping("/finish")
    public ResponseEntity<JsonNode> finish(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId)
            throws IOException {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        byte[] body = readBounded(request, MAX_FINISH_BYTES);
        JsonNode result = data.finish(key, publicationId, token, operationId, body);
        return producerResponse(result);
    }

    @GetMapping("/operations/{operationId}")
    public ResponseEntity<JsonNode> operationStatus(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("operationId") String operationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token) {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        return producerResponse(data.operationStatus(key, publicationId, token, operationId));
    }

    @PostMapping("/operations/{operationId}/recover")
    public ResponseEntity<JsonNode> recoverOperation(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("operationId") String operationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token) {
        JsonNode key = authorizeWorkerWorkspace(request, workspaceId, sessionId);
        ToolPublicationDataStore data = requireDataStore();
        return producerResponse(data.recoverOperation(key, publicationId, token, operationId));
    }

    private JsonNode authorizeWorkerWorkspace(
            HttpServletRequest request, String workspaceId, String sessionId) {
        Object attr = request.getAttribute(WorkerTokenAuthFilter.ATTRIBUTE);
        if (!(attr instanceof AuthenticatedWorkerNode worker)) {
            throw new ManagedAgentException(
                    401, "worker_token_invalid", "Personal worker authentication is required.");
        }
        PersonalWorkerStorage storage =
                workspaceRepository.findStorageByWorkspace(worker.tenantId(), workspaceId);
        if (storage == null
                || !worker.nodeId().equals(storage.nodeId())
                || !worker.actorId().equals(storage.actorId())) {
            throw new ManagedAgentException(
                    404, "workspace_not_found", "Personal worker Workspace was not found.");
        }
        return JSON.createObjectNode()
                .put("tenantId", worker.tenantId())
                .put("workspaceId", workspaceId)
                .put("sessionId", sessionId);
    }

    private ToolPublicationDataStore requireDataStore() {
        ToolPublicationDataStore data = dataStoreProvider.getIfAvailable();
        if (data == null) {
            throw new ManagedAgentException(
                    503,
                    "tool_publication_disabled",
                    "Tool publication is not enabled on this server.");
        }
        return data;
    }

    private static ResponseEntity<JsonNode> producerResponse(JsonNode result) {
        return ResponseEntity.status(
                        "PENDING".equals(result.path("state").asText())
                                ? HttpStatus.ACCEPTED
                                : HttpStatus.OK)
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .body(result);
    }

    private static byte[] readBounded(HttpServletRequest request, int maxBytes) throws IOException {
        try (InputStream in = request.getInputStream();
                ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > maxBytes) {
                    throw new ManagedAgentException(
                            413,
                            "payload_too_large",
                            "Tool publication payload exceeds maximum size.");
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }
}
