package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.Map;
import java.util.concurrent.CompletionStage;

/**
 * Operator-run placement service for Session-exclusive tool workers. The
 * provider owns only the physical lifecycle; the Broker mints identity and
 * attests every endpoint it returns.
 */
public interface ExternalRuntimeClient {
    /** Idempotent on {@code provisionRequestId}; returns {@code handle} and {@code endpoint}. */
    public CompletionStage<Map<String, Object>> provision(Map<String, Object> request);

    /**
     * Returns {@code state} RUNNING, STARTING, GONE or UNKNOWN, and {@code endpoint} when RUNNING.
     *
     * <p>GONE alone never replaces a Worker. A provider that has confirmed that the container and all its
     * processes are gone, and that nothing will start or resume under this identity again, adds
     * {@code termination} with exactly {@code provisionRequestId} and {@code runtimeIncarnation} of the original
     * request, and its own {@code terminationId} of at most 128 characters. The answer must not carry
     * {@code storage}. For a shared Workspace the Broker may then start another Worker on the same durable storage,
     * so a wrong record lets two Workers write to it. For any other Workspace it refuses the record.
     */
    public CompletionStage<Map<String, Object>> observe(Map<String, Object> request);

    /**
     * Reattaches the provider to the persisted original Worker after a
     * provider-process restart. The request carries the original boot, scope,
     * handle and endpoint; implementations must never provision a replacement.
     */
    public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request);
}
