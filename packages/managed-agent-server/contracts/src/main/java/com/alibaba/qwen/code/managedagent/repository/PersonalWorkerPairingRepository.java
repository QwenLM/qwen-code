package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingSession;

/** Persistence contract for ephemeral device-code pairings and one-time enrollment tokens. */
public interface PersonalWorkerPairingRepository {
    void insert(PairingSession session);

    PairingSession findByDeviceCodeHash(String deviceCodeHash);

    PairingSession findPendingByUserCodeHash(String userCodeHash);

    boolean approveByUserCodeHash(
            String userCodeHash,
            String tenantId,
            String actorId,
            String displayNameOverride,
            long now);

    boolean denyByUserCodeHash(String userCodeHash, long now);

    /**
     * Atomically marks an {@code APPROVED} unexpired pairing as {@code CONSUMED}
     * and binds the newly assigned {@code nodeId}.
     */
    PairingSession consumeApprovedByDeviceCodeHash(
            String deviceCodeHash,
            String expectedKind,
            String nodeId,
            long now);

    int incrementAttempt(String pairingId, long now);

    int countActivePending(long now);

    int expireStale(long now);

    int deleteTerminatedBefore(long cutoffMillis, int limit);
}
