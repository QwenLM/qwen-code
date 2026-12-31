package com.alibaba.qwen.code.managedagent.model;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.annotation.JsonNaming;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

import java.util.List;
import java.util.Map;

/**
 * Public (snake_case) and WebShell (camelCase) HTTP request and response records for
 * cloud-native JSONL Session import.
 */
public final class SessionImportApiModels {
    private SessionImportApiModels() {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicCreateRequest(
            @NotBlank @Size(max = 128) String agentId,
            @Size(max = 64) String agentRevision,
            @Size(max = 256) String title,
            JsonNode workspace,
            @Size(max = 256) String modelId,
            @Size(max = 64) String approvalMode,
            @NotBlank @Size(max = 64) String sourceFormat,
            @NotNull @Min(1) Long expectedBytes,
            @Size(max = 64) String expectedSha256,
            @Size(max = 64) String hotContextMode) {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicUploadUrlsRequest(
            @NotEmpty @Size(max = 64) List<@NotNull @Min(1) Integer> partNumbers) {
        public PublicUploadUrlsRequest {
            partNumbers = partNumbers == null ? List.of() : List.copyOf(partNumbers);
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicStartPart(
            @Min(1) int partNumber,
            @NotBlank @Size(max = 256) String etag) {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    public record PublicStartRequest(
            @Size(max = 10000) List<@NotNull @Valid PublicStartPart> parts,
            @Size(max = 64) String sha256) {
        public PublicStartRequest {
            parts = parts == null ? null : List.copyOf(parts);
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicUploadUrl(
            int partNumber,
            String url,
            String method,
            Map<String, String> headers,
            long expiresAt) {
        public PublicUploadUrl {
            headers = headers == null ? Map.of() : Map.copyOf(headers);
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicUploadPlan(
            String mode,
            int partSizeBytes,
            int partCount,
            List<PublicUploadUrl> urls) {
        public PublicUploadPlan {
            urls = urls == null ? List.of() : List.copyOf(urls);
        }
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicProgress(
            long processedBytes,
            long totalBytes,
            Integer importedTurns,
            Integer totalTurns) {
    }

    @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicImport(
            String importId,
            String state,
            String phase,
            String sessionId,
            Long expiresAt,
            PublicUploadPlan upload,
            PublicProgress progress,
            JsonNode report,
            String failureCode,
            String failureMessage,
            JsonNode diagnostics) {
    }

    public record WebShellCreateRequest(
            @Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @NotBlank @Size(max = 128) String agentId,
            @Size(max = 64) String agentRevision,
            @Size(max = 256) String title,
            JsonNode workspace,
            @Size(max = 256) String modelId,
            @Size(max = 64) String approvalMode,
            @NotBlank @Size(max = 64) String sourceFormat,
            @NotNull @Min(1) Long expectedBytes,
            @Size(max = 64) String expectedSha256,
            @Size(max = 64) String hotContextMode) {
    }

    public record WebShellUploadUrlsRequest(
            @Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String importId,
            @NotEmpty @Size(max = 64) List<@NotNull @Min(1) Integer> partNumbers) {
        public WebShellUploadUrlsRequest {
            partNumbers = partNumbers == null ? List.of() : List.copyOf(partNumbers);
        }
    }

    public record WebShellStartPart(
            @Min(1) int partNumber,
            @NotBlank @Size(max = 256) String etag) {
    }

    public record WebShellStartRequest(
            @Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String importId,
            @Size(max = 10000) List<@NotNull @Valid WebShellStartPart> parts,
            @Size(max = 64) String sha256) {
        public WebShellStartRequest {
            parts = parts == null ? null : List.copyOf(parts);
        }
    }

    public record WebShellImportRequest(
            @Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String importId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellUploadUrl(
            int partNumber,
            String url,
            String method,
            Map<String, String> headers,
            long expiresAt) {
        public WebShellUploadUrl {
            headers = headers == null ? Map.of() : Map.copyOf(headers);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellUploadPlan(
            String mode,
            int partSizeBytes,
            int partCount,
            List<WebShellUploadUrl> urls) {
        public WebShellUploadPlan {
            urls = urls == null ? List.of() : List.copyOf(urls);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellProgress(
            long processedBytes,
            long totalBytes,
            Integer importedTurns,
            Integer totalTurns) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellImport(
            String importId,
            String state,
            String phase,
            String sessionId,
            Long expiresAt,
            WebShellUploadPlan upload,
            WebShellProgress progress,
            JsonNode report,
            String failureCode,
            String failureMessage,
            JsonNode diagnostics) {
    }
}
