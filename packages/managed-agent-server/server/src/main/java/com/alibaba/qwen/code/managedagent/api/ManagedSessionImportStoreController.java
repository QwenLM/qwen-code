package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedMessage;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedToolDetailsEntry;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator.ByteRange;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator.SourceStream;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import org.apache.commons.lang3.StringUtils;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.lang.Nullable;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.WebAsyncUtils;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

import java.io.InputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lease-fenced internal callback surface consumed by the Hosted Harness Session import worker
 * ({@code packages/serve/src/hosted-session-import-client.ts}). Internal listener only.
 */
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store",
        name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-session-store/v1/session-imports")
public class ManagedSessionImportStoreController {
    public static final String CLAIM_GENERATION_HEADER = "X-Qwen-Import-Claim-Generation";
    private static final Pattern SINGLE_BYTE_RANGE = Pattern.compile("^bytes=([0-9]+)-([0-9]*)$");
    private static final int STREAM_BUFFER_BYTES = 64 * 1024;

    private final SessionImportCoordinator coordinator;

    public ManagedSessionImportStoreController(SessionImportCoordinator coordinator) {
        this.coordinator = coordinator;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record HeartbeatRequest(
            @NotBlank String workspaceId,
            @Min(1) long claimGeneration,
            @NotBlank String phase,
            long processedBytes,
            long totalBytes,
            @Nullable Integer importedTurns,
            @Nullable Integer totalTurns,
            @Nullable Integer nextHotRecordIndex) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record HeartbeatResponse(boolean cancelled, @Nullable Long leaseUntil) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record PartPayload(
            String partId,
            String type,
            String text,
            long createdAt,
            long updatedAt) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record MessagePayload(
            String itemId,
            String turnId,
            String type,
            String role,
            String status,
            @Nullable Map<String, Object> attributes,
            @Nullable List<PartPayload> parts,
            long createdAt,
            long updatedAt) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record TurnPayload(
            int turnIndex,
            String turnId,
            String promptId,
            @Nullable List<Map<String, Object>> input,
            String status,
            long createdAt,
            long completedAt) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ToolDetailsPayload(
            @Nullable JsonNode input,
            String inputStatus,
            @Nullable String output,
            @Nullable String error,
            boolean truncated,
            String resultStatus,
            boolean mediaOmitted,
            @Nullable WebShellShellResult shellResult) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record PublicBatchRequest(
            @NotBlank String workspaceId,
            @Min(1) long claimGeneration,
            int batchIndex,
            int totalBatches,
            @Nullable List<TurnPayload> turns,
            @Nullable List<MessagePayload> messages,
            @Nullable Map<String, ToolDetailsPayload> toolDetails,
            int truncatedDisplayItems,
            int truncatedDisplayTurns,
            int closedDanglingToolCalls,
            @Nullable Map<String, Integer> closedDanglingToolCallsByTurn) {
    }

    public record PublicBatchResponse(
            int nextPublicBatchIndex,
            long lastPublicSequence,
            boolean replayed) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record CompleteRequest(
            @NotBlank String workspaceId,
            @Min(1) long claimGeneration,
            @Nullable String sourceSha256,
            long totalBytes,
            @Nullable String resolvedTitle,
            @Nullable String resolvedTitleSource,
            int totalTurns,
            int hotStartTurnIndex,
            @NotBlank String hotBoundaryKind,
            long committedSequence,
            @Nullable String committedPrefixHash,
            @Nullable JsonNode report) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record FailRequest(
            @NotBlank String workspaceId,
            @Min(1) long claimGeneration,
            @NotBlank String failureCode,
            @Nullable String message,
            boolean retryable,
            @Nullable JsonNode diagnostics) {
    }

    @GetMapping(value = "/{importId}/source", produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<StreamingResponseBody> source(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestHeader(value = CLAIM_GENERATION_HEADER, required = false) String claimGenerationHeader,
            @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
            @RequestHeader(value = HttpHeaders.RANGE, required = false) String rangeHeader,
            HttpServletRequest request) {
        long claimGeneration = parseClaimGeneration(claimGenerationHeader);
        ByteRange range = parseRangeHeader(rangeHeader);
        SourceStream opened = coordinator.openSource(
                tenant.tenantId(), importId, claimGeneration, authorization, range);
        // Existing worker/client deadlines govern streaming completion; disable
        // the servlet container's shorter default asynchronous timeout for up to 1 GiB streams
        // (Servlet AsyncContext.setTimeout <= 0 disables timeout; -1 also preserves MockMvc async waits).
        var asyncRequest = WebAsyncUtils.getAsyncManager(request).getAsyncWebRequest();
        if (asyncRequest != null) {
            asyncRequest.setTimeout(-1L);
        }
        long contentLength = opened.end() - opened.start() + 1L;
        StreamingResponseBody body = output -> {
            try (InputStream input = opened.stream()) {
                byte[] buffer = new byte[STREAM_BUFFER_BYTES];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                }
                output.flush();
            }
        };
        ResponseEntity.BodyBuilder response = opened.partial()
                ? ResponseEntity.status(HttpStatus.PARTIAL_CONTENT)
                        .header(HttpHeaders.CONTENT_RANGE,
                                "bytes " + opened.start() + "-" + opened.end() + "/" + opened.totalBytes())
                : ResponseEntity.ok();
        return response
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .header(HttpHeaders.ACCEPT_RANGES, "bytes")
                .header(HttpHeaders.CONTENT_LENGTH, Long.toString(contentLength))
                .body(body);
    }

    @PostMapping("/{importId}/heartbeat")
    public HeartbeatResponse heartbeat(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
            @Valid @RequestBody HeartbeatRequest request) {
        Phase phase = Phase.fromWire(request.phase());
        if (phase == null) {
            throw new ManagedAgentException(400, "invalid_phase",
                    "Unsupported Session import phase: " + request.phase() + ".");
        }
        HeartbeatResult result = coordinator.heartbeat(
                tenant.tenantId(), importId, request.claimGeneration(), request.workspaceId(),
                authorization,
                new HeartbeatCommand(
                        phase,
                        request.processedBytes(),
                        request.totalBytes(),
                        request.importedTurns(),
                        request.totalTurns(),
                        request.nextHotRecordIndex()));
        return new HeartbeatResponse(result.cancelled(), result.leaseUntil());
    }

    @PostMapping("/{importId}/public-batches")
    public PublicBatchResponse publicBatch(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
            @Valid @RequestBody PublicBatchRequest request) {
        PublicBatchCommand command = toPublicBatchCommand(request);
        PublicBatchResult result = coordinator.commitPublicBatch(
                tenant.tenantId(), importId, request.claimGeneration(), request.workspaceId(),
                authorization, command);
        return new PublicBatchResponse(
                result.nextPublicBatchIndex(), result.lastPublicSequence(), result.replayed());
    }

    @PostMapping("/{importId}:complete")
    public Map<String, Object> complete(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
            @Valid @RequestBody CompleteRequest request) {
        ImportRecord completed = coordinator.complete(
                tenant.tenantId(), importId, request.claimGeneration(), request.workspaceId(),
                authorization,
                new CompleteCommand(
                        request.sourceSha256(),
                        request.totalBytes(),
                        request.resolvedTitle(),
                        request.resolvedTitleSource(),
                        request.totalTurns(),
                        request.hotStartTurnIndex(),
                        request.hotBoundaryKind(),
                        request.committedSequence(),
                        request.committedPrefixHash(),
                        request.report()));
        return Map.of("state", completed.state().toLowerCase(Locale.ROOT),
                "phase", completed.phase().wireValue());
    }

    @PostMapping("/{importId}:fail")
    public Map<String, Object> fail(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestHeader(value = HttpHeaders.AUTHORIZATION, required = false) String authorization,
            @Valid @RequestBody FailRequest request) {
        ImportRecord updated = coordinator.fail(
                tenant.tenantId(), importId, request.claimGeneration(), request.workspaceId(),
                authorization,
                request.failureCode(), request.message(), request.retryable(), request.diagnostics());
        return Map.of("state", updated.state().toLowerCase(Locale.ROOT),
                "phase", updated.phase().wireValue());
    }

    private static long parseClaimGeneration(@Nullable String raw) {
        if (StringUtils.isBlank(raw) || !raw.trim().matches("[1-9][0-9]{0,18}")) {
            throw new ManagedAgentException(400, "invalid_claim_generation",
                    CLAIM_GENERATION_HEADER + " must be a positive integer.");
        }
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException error) {
            throw new ManagedAgentException(400, "invalid_claim_generation",
                    CLAIM_GENERATION_HEADER + " must be a positive integer.", error);
        }
    }

    @Nullable
    private static ByteRange parseRangeHeader(@Nullable String rangeHeader) {
        if (StringUtils.isBlank(rangeHeader)) {
            return null;
        }
        Matcher matcher = SINGLE_BYTE_RANGE.matcher(rangeHeader.trim());
        if (!matcher.matches()) {
            throw new ManagedAgentException(416, "range_not_satisfiable",
                    "Only single byte ranges of form bytes=<start>-<end> are supported.");
        }
        try {
            long start = Long.parseLong(matcher.group(1));
            Long end = matcher.group(2).isEmpty() ? null : Long.parseLong(matcher.group(2));
            if (end != null && end < start) {
                throw new ManagedAgentException(416, "range_not_satisfiable",
                        "Range end must be greater than or equal to start.");
            }
            return new ByteRange(start, end);
        } catch (NumberFormatException error) {
            throw new ManagedAgentException(416, "range_not_satisfiable",
                    "Byte range bounds are out of range.", error);
        }
    }

    private static PublicBatchCommand toPublicBatchCommand(PublicBatchRequest request) {
        if (request.totalBatches() < 1
                || request.batchIndex() < 0
                || request.batchIndex() >= request.totalBatches()) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "batchIndex must be between 0 and totalBatches - 1 with totalBatches >= 1.");
        }
        List<ImportedTurn> turns = new ArrayList<>();
        if (request.turns() != null) {
            for (TurnPayload turn : request.turns()) {
                if (turn == null) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "Turn entries must not be null.");
                }
                turns.add(new ImportedTurn(
                        turn.turnIndex(),
                        turn.turnId(),
                        turn.promptId(),
                        turn.input() == null ? List.of() : turn.input(),
                        turn.status(),
                        turn.createdAt(),
                        turn.completedAt()));
            }
        }
        List<ImportedMessage> messages = new ArrayList<>();
        if (request.messages() != null) {
            for (MessagePayload msg : request.messages()) {
                if (msg == null) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "Message entries must not be null.");
                }
                List<ImportedPart> parts = new ArrayList<>();
                if (msg.parts() != null) {
                    for (PartPayload part : msg.parts()) {
                        if (part == null) {
                            throw new ManagedAgentException(400, "invalid_public_batch",
                                    "Message parts must not be null.");
                        }
                        parts.add(new ImportedPart(
                                part.partId(),
                                part.type(),
                                part.text(),
                                part.createdAt(),
                                part.updatedAt()));
                    }
                }
                messages.add(new ImportedMessage(
                        msg.itemId(),
                        msg.turnId(),
                        msg.type(),
                        msg.role(),
                        msg.status(),
                        msg.attributes() == null ? Map.of() : msg.attributes(),
                        parts,
                        msg.createdAt(),
                        msg.updatedAt()));
            }
        }
        Map<String, ImportedToolDetailsEntry> toolDetails = new LinkedHashMap<>();
        if (request.toolDetails() != null) {
            for (Map.Entry<String, ToolDetailsPayload> entry : request.toolDetails().entrySet()) {
                ToolDetailsPayload payload = entry.getValue();
                if (payload == null) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "Tool details entries must not be null.");
                }
                toolDetails.put(entry.getKey(), new ImportedToolDetailsEntry(
                        payload.input(),
                        payload.inputStatus(),
                        payload.output(),
                        payload.error(),
                        payload.truncated(),
                        payload.resultStatus(),
                        payload.mediaOmitted(),
                        payload.shellResult()));
            }
        }
        Map<Integer, Integer> closedByTurn = new LinkedHashMap<>();
        if (request.closedDanglingToolCallsByTurn() != null) {
            for (Map.Entry<String, Integer> entry : request.closedDanglingToolCallsByTurn().entrySet()) {
                String key = entry.getKey();
                Integer count = entry.getValue();
                if (key == null || !key.matches("0|[1-9][0-9]{0,8}") || count == null || count < 0) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "closedDanglingToolCallsByTurn contains an invalid turn index or count.");
                }
                if (count > 0) {
                    closedByTurn.put(Integer.parseInt(key), count);
                }
            }
        }
        return new PublicBatchCommand(
                request.batchIndex(),
                turns,
                messages,
                toolDetails,
                request.truncatedDisplayItems(),
                request.truncatedDisplayTurns(),
                request.closedDanglingToolCalls(),
                closedByTurn);
    }
}
