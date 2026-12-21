package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;

import java.util.List;
import java.util.Map;

/** Persistence contract for the bounded TTL Personal NAT Worker outbound relay queue. */
public interface PersonalWorkerRelayRepository {
    boolean enqueueBounded(RelayRequest request, int maxQueueDepth);

    List<RelayRequest> claimNext(
            String tenantId,
            String nodeId,
            String connectionId,
            int maxItems,
            long now);

    boolean completeClaimed(
            String tenantId,
            String nodeId,
            String requestId,
            String claimedConnectionId,
            int status,
            Map<String, String> responseHeaders,
            String responseBody,
            String errorCode,
            long now);

    RelayRequest find(String tenantId, String nodeId, String requestId);

    default void scrubPayloads(String tenantId, String nodeId, String requestId, long now) {}

    int expireStale(long now);

    int deleteSettledBefore(long cutoffMillis, int limit);
}
