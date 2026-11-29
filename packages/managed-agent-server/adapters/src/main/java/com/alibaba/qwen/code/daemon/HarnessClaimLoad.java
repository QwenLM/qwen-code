package com.alibaba.qwen.code.daemon;

import java.util.List;
import java.util.Map;

/** SDK-package serializer for a claim load that must not construct or negotiate an HTTP client. */
public final class HarnessClaimLoad {
    public static Map<String, Object> body(LoadHarnessSession request, List<String> features) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        Map<String, Object> body = request.toJson();
        if (body.containsKey("memoryStoreId") && !features.contains("session-memory/1")) {
            throw new DaemonProtocolException("Hosted personal memory capability is required");
        }
        if (body.containsKey("modelConfigDigest") && !features.contains("session-model-config/1")) {
            throw new DaemonProtocolException("Hosted Session model configuration capability is required");
        }
        if (request.getRecoveryCleanupPromptId() != null && !features.contains("recovery-cleanup/1")) {
            throw new DaemonProtocolException("Hosted cleanup-only load capability is required");
        }
        if (request.getCancellationPromptId() != null && !features.contains("targeted-cancel/1")) {
            throw new DaemonProtocolException("Hosted targeted cancellation capability is required");
        }
        return body;
    }

    private HarnessClaimLoad() {}
}
