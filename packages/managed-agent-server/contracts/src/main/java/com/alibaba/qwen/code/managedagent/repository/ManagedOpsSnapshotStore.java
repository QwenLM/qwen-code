package com.alibaba.qwen.code.managedagent.repository;

/** Read-only control-plane workload counters surfaced to internal ops status probes. */
public interface ManagedOpsSnapshotStore {
    WorkloadSnapshot readWorkload();

    record WorkloadSnapshot(
            long activeSessions,
            long harnessPlacedSessions,
            long activeTurns,
            long actionParkedTurns,
            long recoveryBlockedTurns,
            long pendingActions,
            long recoveryBlockedHeads) {
    }
}
