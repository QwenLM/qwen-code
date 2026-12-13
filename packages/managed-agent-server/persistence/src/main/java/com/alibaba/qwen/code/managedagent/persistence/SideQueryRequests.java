package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;

import java.util.Set;

/** Checks the shape of a side-query creation request. */
final class SideQueryRequests {
    private SideQueryRequests() {}

    static void validate(Create request) {
        if (request == null || request.kind() == null || !Set.of("btw", "recap").contains(request.kind())
                || request.idempotencyKey() == null || request.idempotencyKey().isBlank() || request.idempotencyKey().length() > 512
                || request.idempotencyKey().startsWith("automatic:")
                || request.trigger() != null && !Set.of("manual", "automatic").contains(request.trigger())
                || "btw".equals(request.kind()) && (request.question() == null || request.question().isBlank() || request.question().length() > 4096
                        || "automatic".equals(request.trigger()))
                || "recap".equals(request.kind()) && request.question() != null) {
            throw ManagedSideQueryStore.error(400, "invalid_side_query_request");
        }
    }
}
