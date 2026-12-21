package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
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

import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.Objects;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;

/**
 * Public-surface scoped Tool Publication upload endpoints for Personal NAT
 * Workers ({@code /v1/worker/v1/sessions/{sessionId}/publications/{publicationId}/...}).
 *
 * <p>Requires both a valid device bearer credential from
 * {@link WorkerTokenAuthFilter} bound to the target {@code PERSONAL} Workspace
 * and the single-execution {@code X-Qwen-Tool-Publication-Token} grant checked
 * by {@link ToolPublicationDataStore}. Enforces the same bounded entry
 * concurrency semaphore and streaming payload bounds as
 * {@link ToolPublicationController}.
 */
@RestController
@RequestMapping("/v1/worker/v1/sessions/{sessionId}/publications/{publicationId}")
public class WorkerPublicationController {
    private static final long FAST_VERIFICATION_WAIT_MILLIS = 100L;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
    private static final int MAX_CONTROL_BYTES = 64 * 1024;
    private static final int MAX_FINISH_BYTES = 2 * 1024 * 1024;

    private final ObjectProvider<ToolPublicationDataStore> dataStoreProvider;
    private final PersonalWorkerWorkspaceRepository workspaceRepository;
    private final PersonalWorkerNodeService nodeService;
    private final Semaphore entries;

    public WorkerPublicationController(
            ObjectProvider<ToolPublicationDataStore> dataStoreProvider,
            PersonalWorkerWorkspaceRepository workspaceRepository,
            PersonalWorkerNodeService nodeService,
            ManagedAgentProperties properties) {
        this.dataStoreProvider = Objects.requireNonNull(dataStoreProvider, "dataStoreProvider");
        this.workspaceRepository =
                Objects.requireNonNull(workspaceRepository, "workspaceRepository");
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        Integer configured = properties.getToolPublication().getEntryConcurrency();
        int permits = configured == null ? 64 : Math.max(1, configured);
        this.entries = new Semaphore(permits);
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
            @RequestHeader(value = "X-Qwen-Tool-Segment-Digest", required = false) String digest) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode key = scope(worker.tenantId(), workspaceId, sessionId);
        JsonNode result =
                limited(
                        () -> {
                            byte[] bytes = readBounded(request, MAX_SEGMENT_BYTES);
                            return data.publishSegment(
                                    key, publicationId, token, operationId, streamId, ordinal,
                                    bytes, digest);
                        });
        return awaitIfPending(data, key, publicationId, token, operationId, result);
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
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode key = scope(worker.tenantId(), workspaceId, sessionId);
        JsonNode result =
                limited(
                        () -> {
                            byte[] bytes = readBounded(request, MAX_SEGMENT_BYTES);
                            return data.publishResource(
                                    key, publicationId, token, operationId, slot, kind, bytes);
                        });
        return awaitIfPending(data, key, publicationId, token, operationId, result);
    }

    @PostMapping("/streams/{streamId}/seal")
    public ResponseEntity<JsonNode> sealStream(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("streamId") String streamId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode key = scope(worker.tenantId(), workspaceId, sessionId);
        JsonNode result =
                limited(
                        () -> {
                            JsonNode body =
                                    ToolPublicationContract.readJson(
                                            readBounded(request, MAX_CONTROL_BYTES));
                            return data.seal(
                                    key,
                                    publicationId,
                                    token,
                                    operationId,
                                    streamId,
                                    body.path("segmentCount").asInt(-1),
                                    body.path("byteLength").asLong(-1),
                                    body.path("digest").asText(null));
                        });
        return awaitIfPending(data, key, publicationId, token, operationId, result);
    }

    @PostMapping("/streams/{streamId}/prefix")
    public ResponseEntity<JsonNode> prefixStream(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("streamId") String streamId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode key = scope(worker.tenantId(), workspaceId, sessionId);
        JsonNode result =
                limited(() -> data.prefix(key, publicationId, token, operationId, streamId));
        return awaitIfPending(data, key, publicationId, token, operationId, result);
    }

    @PostMapping("/finish")
    public ResponseEntity<JsonNode> finishPublication(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token,
            @RequestHeader(ToolPublicationController.OPERATION_ID_HEADER) String operationId) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        JsonNode key = scope(worker.tenantId(), workspaceId, sessionId);
        JsonNode result =
                limited(
                        () -> {
                            byte[] body = readBounded(request, MAX_FINISH_BYTES);
                            return data.finish(key, publicationId, token, operationId, body);
                        });
        return awaitIfPending(data, key, publicationId, token, operationId, result);
    }

    @GetMapping("/operations/{operationId}")
    public JsonNode operationStatus(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("operationId") String operationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        return limited(
                () -> data.operationStatus(
                        scope(worker.tenantId(), workspaceId, sessionId),
                        publicationId,
                        token,
                        operationId));
    }

    @PostMapping("/operations/{operationId}/recover")
    public JsonNode recoverOperation(
            HttpServletRequest request,
            @PathVariable("sessionId") String sessionId,
            @PathVariable("publicationId") String publicationId,
            @PathVariable("operationId") String operationId,
            @RequestParam("workspaceId") String workspaceId,
            @RequestHeader(ToolPublicationController.PUBLICATION_TOKEN_HEADER) String token) {
        AuthenticatedWorkerNode worker = requireWorkerForWorkspace(request, workspaceId);
        ToolPublicationDataStore data = requireDataStore();
        return limited(
                () -> data.recoverOperation(
                        scope(worker.tenantId(), workspaceId, sessionId),
                        publicationId,
                        token,
                        operationId));
    }

    private <T> T limited(Supplier<T> operation) {
        if (!entries.tryAcquire()) {
            throw new ManagedAgentException(
                    429,
                    "managed_tool_publication_busy",
                    "Tool publication entry capacity is exhausted");
        }
        try {
            return operation.get();
        } finally {
            entries.release();
        }
    }

    private AuthenticatedWorkerNode requireWorkerForWorkspace(
            HttpServletRequest request, String workspaceId) {
        if (!nodeService.enabled()) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
        }
        Object attr = request.getAttribute(WorkerTokenAuthFilter.ATTRIBUTE);
        if (!(attr instanceof AuthenticatedWorkerNode worker)) {
            throw new ManagedAgentException(
                    401, "worker_unauthorized", "Worker device token is required.");
        }
        PersonalWorkerStorage storage =
                workspaceRepository.findStorageByWorkspace(worker.tenantId(), workspaceId);
        if (storage == null
                || !worker.nodeId().equals(storage.nodeId())
                || !worker.actorId().equals(storage.actorId())) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_workspace_not_found",
                    "Worker device is not bound to the target workspace.");
        }
        return worker;
    }

    private ToolPublicationDataStore requireDataStore() {
        ToolPublicationDataStore store = dataStoreProvider.getIfAvailable();
        if (store == null) {
            throw new ManagedAgentException(
                    503,
                    "tool_publication_disabled",
                    "Tool publication storage is not enabled on this server.");
        }
        return store;
    }

    private ResponseEntity<JsonNode> awaitIfPending(
            ToolPublicationDataStore data,
            JsonNode key,
            String publicationId,
            String token,
            String operationId,
            JsonNode result) {
        if ("PENDING".equals(result.path("state").asText()) && data.hasActiveVerifier()) {
            try {
                result =
                        data.awaitVerification(
                                key,
                                publicationId,
                                token,
                                operationId,
                                FAST_VERIFICATION_WAIT_MILLIS);
            } catch (RuntimeException ignored) {
                // Durable submission succeeded; return 202 PENDING on transient wait failure.
            }
        }
        return ResponseEntity.status(
                        "PENDING".equals(result.path("state").asText())
                                ? HttpStatus.ACCEPTED
                                : HttpStatus.OK)
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .body(result);
    }

    private static byte[] readBounded(HttpServletRequest request, int maxBytes) {
        long declared = request.getContentLengthLong();
        if (declared > maxBytes) {
            throw new ManagedAgentException(
                    413,
                    "managed_tool_publication_too_large",
                    "Tool publication body exceeds its limit");
        }
        try {
            byte[] body = request.getInputStream().readNBytes(maxBytes + 1);
            if (body.length > maxBytes) {
                throw new ManagedAgentException(
                        413,
                        "managed_tool_publication_too_large",
                        "Tool publication body exceeds its limit");
            }
            return body;
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    private static JsonNode scope(String tenantId, String workspaceId, String sessionId) {
        return JSON.createObjectNode()
                .put("tenantId", tenantId)
                .put("workspaceId", workspaceId)
                .put("sessionId", sessionId);
    }
}
