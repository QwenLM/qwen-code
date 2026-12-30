package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Closed persistence and internal callback models for cloud-native JSONL Session imports. */
public final class SessionImportModels {
    public static final String IMPORTED_TOOL_DETAILS_KIND = "managed-imported-tool-details";
    public static final String IMPORTED_TOOL_DETAILS_REF_ATTRIBUTE = "importedToolDetailsRef";

    private SessionImportModels() {
    }

    public enum Phase {
        AWAITING_UPLOAD,
        QUEUED,
        INDEXING,
        INGESTING_PUBLIC,
        INGESTING_JOURNAL,
        FINALIZING,
        COMPLETED,
        FAILED,
        CANCELLED,
        EXPIRED;

        public String wireValue() {
            return name().toLowerCase(Locale.ROOT);
        }

        public static Phase fromWire(String raw) {
            if (raw == null || raw.isBlank()) {
                return null;
            }
            String normalized = raw.trim().toUpperCase(Locale.ROOT);
            for (Phase phase : values()) {
                if (phase.name().equals(normalized)) {
                    return phase;
                }
            }
            return null;
        }
    }

    public record ImportRecord(
            String importId,
            String tenantId,
            String actorId,
            String workspaceId,
            String sessionId,
            String state,
            Phase phase,
            String claimOwner,
            long claimGeneration,
            Long claimUntil,
            int attemptCount,
            Long deadline,
            String requestJson,
            String resultJson,
            Integer failureStatus,
            String failureCode,
            long createdAt,
            long updatedAt,
            Long completedAt) {
    }

    public record InitiateCommand(
            String importId,
            String tenantId,
            String actorId,
            String workspaceId,
            String idempotencyKey,
            String requestDigest,
            String requestJson,
            long deadline,
            int maxConcurrentPerTenant) {
    }

    public record InitiateAdmission(ImportRecord record, boolean replayed) {
    }

    public record StartSessionSpec(
            String sessionId,
            String agentId,
            String agentRevision,
            String agentDefinitionDigest,
            String title,
            String approvalMode,
            String toolProfile,
            String creatorActorKey,
            String ownerActorKey,
            boolean ownerOnly,
            ContextBinding workspaceBinding,
            String workspaceConfigRef,
            String workspacePolicyRef,
            String modelId,
            String modelConfigDigest,
            String modelConfigKeyId,
            String modelConfigCiphertext,
            String reasoningEffort,
            boolean modelConfigReasoningEffort,
            String startRequestDigest,
            long actualBytes,
            String sourceSha256) {
    }

    public record StartAdmission(ImportRecord record, boolean replayed) {
    }

    public record ClaimedImport(
            ImportRecord record,
            String claimOwner,
            long claimGeneration,
            long leaseUntil) {
    }

    public record HeartbeatCommand(
            Phase phase,
            long processedBytes,
            long totalBytes,
            Integer importedTurns,
            Integer totalTurns,
            Integer nextHotRecordIndex) {
    }

    public record HeartbeatResult(boolean cancelled, Long leaseUntil) {
    }

    public record ImportedPart(
            String partId,
            String type,
            String text,
            long createdAt,
            long updatedAt) {
    }

    public record ImportedMessage(
            String itemId,
            String turnId,
            String type,
            String role,
            String status,
            Map<String, Object> attributes,
            List<ImportedPart> parts,
            long createdAt,
            long updatedAt) {
    }

    public record ImportedTurn(
            int turnIndex,
            String turnId,
            String promptId,
            List<Map<String, Object>> input,
            String status,
            long createdAt,
            long completedAt) {
    }

    public record ImportedToolDetailsEntry(
            JsonNode input,
            String inputStatus,
            String output,
            String error,
            boolean truncated,
            String resultStatus,
            boolean mediaOmitted,
            WebShellShellResult shellResult) {
        public Map<String, Object> toWire() {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("input", input);
            map.put("inputStatus", inputStatus);
            map.put("output", output);
            map.put("error", error);
            map.put("truncated", truncated);
            map.put("resultStatus", resultStatus);
            map.put("mediaOmitted", mediaOmitted);
            if (shellResult != null) {
                Map<String, Object> shell = new LinkedHashMap<>();
                shell.put("type", shellResult.type());
                shell.put("version", shellResult.version());
                shell.put("text", shellResult.text());
                shell.put("output", shellResult.output());
                shell.put("directory", shellResult.directory());
                shell.put("exitCode", shellResult.exitCode());
                shell.put("signal", shellResult.signal());
                shell.put("pid", shellResult.pid());
                shell.put("error", shellResult.error());
                shell.put("outcome", shellResult.outcome());
                shell.put("notices", shellResult.notices());
                shell.put("truncated", shellResult.truncated());
                shell.put("outputFiles", shellResult.outputFiles());
                map.put("shellResult", shell);
            }
            return map;
        }
    }

    public record PublicBatchCommand(
            int batchIndex,
            List<ImportedTurn> turns,
            List<ImportedMessage> messages,
            Map<String, ImportedToolDetailsEntry> toolDetails,
            int truncatedDisplayItems,
            List<Integer> truncatedDisplayTurns,
            int closedDanglingToolCalls,
            Map<Integer, Integer> closedDanglingToolCallsByTurn) {
        public PublicBatchCommand(
                int batchIndex,
                List<ImportedTurn> turns,
                List<ImportedMessage> messages,
                Map<String, ImportedToolDetailsEntry> toolDetails) {
            this(batchIndex, turns, messages, toolDetails, 0, List.of(), 0, Map.of());
        }
    }

    public record PublicBatchResult(
            int nextPublicBatchIndex,
            long lastPublicSequence,
            boolean replayed) {
    }

    public record CompleteCommand(
            String sourceSha256,
            long totalBytes,
            String resolvedTitle,
            String resolvedTitleSource,
            int totalTurns,
            int hotStartTurnIndex,
            String hotBoundaryKind,
            long committedSequence,
            String committedPrefixHash,
            JsonNode report) {
    }

    public record FailCommand(
            String failureCode,
            String message,
            boolean retryable,
            JsonNode diagnostics,
            int maxAttempts,
            long retryDelayMs) {
    }
}
