package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;

import java.util.List;
import java.util.Optional;

/** Durable store for cloud-native JSONL Session import operations and public batch commits. */
public interface SessionImportStore {
    InitiateAdmission initiate(InitiateCommand command);

    Optional<ImportRecord> findForActor(String tenantId, String actorId, String importId);

    Optional<ImportRecord> findById(String tenantId, String importId);

    StartAdmission startImport(String tenantId, String actorId, String importId, StartSessionSpec spec);

    List<ClaimedImport> claimDueImports(String claimOwner, long leaseDurationMs, int limit);

    /** Fast non-locking probe used by work-poll ticks to wake pollers with free import slots. */
    default boolean hasDueImports() {
        return false;
    }

    /**
     * Verifies the target storage alias is open for admission (not migration-fenced or unmounted)
     * and returns whether it is backed by {@code SSH_LOCAL} storage.
     */
    default boolean verifyStorageOpenForAdmission(String tenantId, String storageId) {
        return false;
    }

    HeartbeatResult heartbeat(String tenantId, String importId, long claimGeneration,
            HeartbeatCommand command, long leaseDurationMs);

    PublicBatchResult commitPublicBatch(String tenantId, String importId, long claimGeneration,
            PublicBatchCommand command);

    ImportRecord complete(String tenantId, String importId, long claimGeneration, CompleteCommand command);

    ImportRecord fail(String tenantId, String importId, long claimGeneration, FailCommand command);

    /**
     * Releases a claimed import whose dispatch reply was never delivered to the poller, restoring
     * {@code attempt_count} while keeping {@code claim_generation} monotonic.
     */
    default boolean releaseUndelivered(String tenantId, String importId, long claimGeneration) {
        return false;
    }

    ImportRecord cancel(String tenantId, String actorId, String importId);

    int expireAwaitingUploads(int limit);

    List<ImportRecord> findStagingCleanupCandidates(int limit);

    void markStagingCleaned(String tenantId, String importId);
}
