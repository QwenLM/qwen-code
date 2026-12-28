package com.alibaba.qwen.code.managedagent.model;

import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.constraints.Size;

import java.util.List;

public final class ManagedModelHealthModels {
    private ManagedModelHealthModels() {
    }

    public record WebShellModelHealthQueryRequest(@Size(max = 512) String workspaceId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown model health query field");
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelHealthSnapshot(
            int v,
            long generatedAt,
            long windowMs,
            long activeSessionWindowMs,
            List<ModelRouteHealth> routes) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelRouteHealth(
            String routeKey,
            String authType,
            String modelId,
            String source,
            String status,
            Double outputTokensPerSec,
            Double generationTokensPerSec,
            Long ttftP50Ms,
            Long ttftP95Ms,
            double errorRate,
            Double retryRate,
            Double cacheReadRate,
            int requests,
            int errors,
            int retries,
            int consecutiveErrors,
            int sampleCount,
            int activeSessions,
            ModelHealthLastError lastError,
            long updatedAt,
            ModelRouteHealthBaseline baseline) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelHealthLastError(
            long at,
            Integer statusCode,
            String failureReason,
            String errorType) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelRouteHealthBaseline(
            long windowMs,
            long updatedAt,
            Double outputTokensPerSec,
            Double generationTokensPerSec,
            Long ttftP50Ms,
            Long ttftP95Ms,
            Double errorRate,
            Double retryRate,
            Double cacheReadRate,
            int requests,
            int sampleCount) {
    }
}
