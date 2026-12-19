package com.alibaba.qwen.code.managedagent.model;

import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

import java.util.List;
import java.util.Map;

public final class DeliverableApiModels {
    private DeliverableApiModels() {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicDeliverableTurnAttribution(
            String turnId,
            String action,
            long revision,
            long occurredAt,
            String source,
            String toolName,
            String toolCallId,
            String hookEventName) {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicDeliverableArtifact(
            String id,
            String object,
            String sessionId,
            String kind,
            String storage,
            String source,
            String status,
            String contentStatus,
            String title,
            String description,
            String workspacePath,
            String managedId,
            String url,
            String mimeType,
            Long sizeBytes,
            String sha256,
            Map<String, Object> metadata,
            long revision,
            String turnId,
            String toolName,
            String toolCallId,
            String hookEventName,
            List<PublicDeliverableTurnAttribution> turnAttributions,
            boolean canReadContent,
            long createdAt,
            long updatedAt) {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record CreateDeliverableRequest(
            @NotBlank @Size(max = 200) String title,
            @Size(max = 32) String kind,
            @Size(max = 32) String storage,
            @Size(max = 2000) String description,
            @Size(max = 500) String workspacePath,
            @Size(max = 256) String managedId,
            @Size(max = 2048) String url,
            @Size(max = 255) String mimeType,
            @Min(0) Long sizeBytes,
            Map<String, Object> metadata,
            @Size(max = 64) String turnId,
            @Size(max = 128) String toolName,
            @Size(max = 128) String toolCallId,
            @Size(max = 64) String hookEventName) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown deliverable create request field: " + name);
        }
    }

    public record WebShellDeliverableQueryRequest(
            @NotBlank @Size(max = 64) String sessionId,
            @Size(max = 64) String turnId,
            @Size(max = 100) List<String> turnIds,
            Boolean includeRemoved,
            @Size(max = 2048) String cursor,
            @Min(1) @Max(100) Integer limit) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown deliverable query request field: " + name);
        }
    }

    public record WebShellDeliverableGetRequest(
            @NotBlank @Size(max = 64) String sessionId,
            @NotBlank @Size(max = 64) String deliverableId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown deliverable get request field: " + name);
        }
    }

    public record WebShellDeliverableCreateRequest(
            @NotBlank @Size(max = 64) String sessionId,
            @NotBlank @Size(max = 200) String title,
            @Size(max = 32) String kind,
            @Size(max = 32) String storage,
            @Size(max = 2000) String description,
            @Size(max = 500) String workspacePath,
            @Size(max = 256) String managedId,
            @Size(max = 2048) String url,
            @Size(max = 255) String mimeType,
            @Min(0) Long sizeBytes,
            Map<String, Object> metadata,
            @Size(max = 64) String turnId,
            @Size(max = 128) String toolName,
            @Size(max = 128) String toolCallId,
            @Size(max = 64) String hookEventName) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown deliverable create request field: " + name);
        }

        public CreateDeliverableRequest toCreateRequest() {
            return new CreateDeliverableRequest(title, kind, storage,
                    description, workspacePath, managedId, url, mimeType,
                    sizeBytes, metadata, turnId, toolName, toolCallId,
                    hookEventName);
        }
    }

    public record WebShellDeliverableDeleteRequest(
            @NotBlank @Size(max = 64) String sessionId,
            @NotBlank @Size(max = 64) String deliverableId,
            @Size(max = 64) String turnId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown deliverable delete request field: " + name);
        }
    }

    public record InternalDeliverableItem(
            @NotBlank @Size(max = 200) String title,
            @Size(max = 32) String kind,
            @Size(max = 32) String storage,
            @Size(max = 32) String source,
            @Size(max = 32) String contentStatus,
            @Size(max = 2000) String description,
            @Size(max = 500) String workspacePath,
            @Size(max = 256) String managedId,
            @Size(max = 2048) String url,
            @Size(max = 255) String mimeType,
            @Min(0) Long sizeBytes,
            Map<String, Object> metadata,
            @Size(max = 128) String toolName,
            @Size(max = 128) String toolCallId,
            @Size(max = 64) String hookEventName,
            Boolean updateOnly) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown internal deliverable item field: " + name);
        }
    }

    public record InternalRecordDeliverablesRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) long writerGeneration,
            @Size(max = 64) String promptId,
            @Size(max = 64) String turnId,
            @NotNull @Size(min = 1, max = 100) List<@NotNull @Valid InternalDeliverableItem> deliverables) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown internal deliverable record request field: " + name);
        }
    }

    public record InternalRecordDeliverablesResponse(
            String turnId,
            List<PublicDeliverableArtifact> deliverables) {
    }

    public record InternalUploadDeliverableContentResponse(
            PublicDeliverableArtifact deliverable) {
    }
}
