package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Persistence boundary for physical Runtime generations. */
public interface RuntimeBindingRepository {
    /** Reserve a control dispatch until its transport completes; returns the exact release action. */
    public Runnable beginControlDispatch(RuntimeBindingRecord binding);

    /** Inserts only while the parent generation is READY and not draining.
     * Must share the generation lock used by compareAndSet. */
    public RuntimeSessionRecord admitSession(RuntimeSessionRepository sessions,
            RuntimeSessionRecord candidate);

    /** Creates a RELEASED receipt under the same generation lock as admission. */
    public default RuntimeSessionRecord createSessionTombstone(RuntimeSessionRepository sessions,
            RuntimeSessionRecord candidate) {
        throw new RuntimeBrokerException(501, "runtime_session_tombstone_unavailable",
                "Runtime repository does not support atomic Session retirement", false);
    }

    /** Rechecks admission for an existing READY Session without inserting or updating it. */
    public default RuntimeSessionRecord requireSessionAdmission(RuntimeSessionRepository sessions,
            RuntimeSessionRecord expected) {
        throw new RuntimeBrokerException(501, "runtime_session_admission_unavailable",
                "Runtime repository does not support atomic Session admission checks", false);
    }

    /** Existing idempotency receipts remain readable after admission closes. */
    public ToolExecutionRecord admitExecution(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, ToolExecutionRecord candidate);

    /** Authorizes DISPATCHING to EXECUTING under the parent admission lock.
     * Native repositories retain the locked parent version and dispatch generation.
     * A dispatch coordinator claim alone grants no execution permission. */
    public default ToolExecutionRecord authorizeDispatch(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, ToolExecutionRecord expected,
            String owner, long dispatchGeneration) {
        throw new RuntimeBrokerException(501, "runtime_dispatch_admission_unavailable",
                "Runtime repository does not support atomic dispatch admission", false);
    }

    /** Performs one bounded recovery transaction under the exact generation
     * claim. Returns LOST while more work or physical stop proof is needed. */
    public RuntimeBindingRecord recoverLost(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeBindingRecord expected);

    /** Finalizes a stopped generation after its provisioner cleared physical holders. */
    public RuntimeBindingRecord finishLostRecovery(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeBindingRecord expected);

    /** Bounded maintenance candidates, ordered by binding ID after the exclusive cursor. */
    public List<RuntimeBindingRecord> findRecoveryCandidates(String provisionerKind, String afterBindingId, int limit);

    /** Finalizes release under the parent generation lock; managed LOST requires generation recovery. */
    public RuntimeSessionRecord completeSessionRelease(RuntimeSessionRepository sessions,
            RuntimeSessionRecord expected);

    /** Atomically releases one original Session and its holder under a live drain claim and persisted stop receipt. */
    public default RuntimeSessionRecord completeStoppedSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected, RuntimeBindingRecord claim) {
        throw new RuntimeBrokerException(501, "runtime_stopped_release_unavailable",
                "Runtime repository does not support stopped Session release", false);
    }

    /**
     * Moves the Session to RELEASING in one decision with the no-active-
     * execution check, under the same Session row lock admission takes, so
     * two Broker processes cannot interleave an admission into the gap.
     * Returns null when the row no longer matches {@code expected}, the
     * current record when it is already RELEASING or RELEASED, throws
     * {@code runtime_session_busy} when an execution is still active, and
     * throws {@code runtime_session_not_ready} when the Session is in any
     * other state.
     */
    public RuntimeSessionRecord beginSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected);

    public void requestHarnessDrain(String tenantId, String harnessSessionId);

    public boolean isHarnessDraining(String tenantId, String harnessSessionId);

    public default boolean isHarnessAdmissionClosed(String tenantId, String harnessSessionId) {
        return isHarnessDraining(tenantId, harnessSessionId);
    }

    public default void requireHarnessAdmission(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        if (authority != null || isHarnessDraining(scope.getTenantId(), harnessSessionId)) {
            throw new RuntimeBrokerException(409, "runtime_admission_closed", "Session admission is closed", false);
        }
    }

    public default boolean requireHarnessRecovery(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        if (authority != null) {
            requireHarnessCleanup(scope, harnessSessionId, authority);
        }
        return authority != null;
    }

    public default void requireHarnessCleanup(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        throw new RuntimeBrokerException(409, "runtime_admission_closed", "Lifecycle cleanup is unavailable", false);
    }

    /** As the scope check, for work of the closing Session that needs no Runtime. */
    public default void requireHarnessCleanup(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        throw new RuntimeBrokerException(409, "runtime_admission_closed", "Lifecycle cleanup is unavailable", false);
    }

    public default void requireHookAdmission(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        requireHarnessAdmission(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    public default void requireHarnessAdmission(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHarnessAdmission(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    public default boolean requireHarnessRecovery(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return requireHarnessRecovery(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    public default void requireHarnessCleanup(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHarnessCleanup(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    public default void requireHookAdmission(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHookAdmission(scope, harnessSessionId, authority);
    }

    /** Bindings isolated to one Harness Session ({@code isolation_class = 'session'}),
     * in any state. Shared Workspace bindings never match; resolve those by
     * request key ({@link #findActive}) or by id. See {@link HarnessOwnership}. */
    public List<RuntimeBindingRecord> findByHarnessSession(String tenantId, String harnessSessionId,
            String afterBindingId, int limit);

    public void requestStorageFence(String tenantId, String storageId, String operationId);

    public boolean isStorageFenced(String tenantId, String storageId, String operationId);

    public List<RuntimeBindingRecord> findByStorage(String tenantId, String storageId, String afterBindingId, int limit);

    /**
     * Non-terminal bindings (excluding {@code FAILED} and {@code RELEASED}
     * history) for one tenant and storage, ordered by binding ID after the
     * exclusive cursor. Callers that only need live slots use this instead of
     * paging through the unbounded terminal history of {@link #findByStorage}.
     */
    public List<RuntimeBindingRecord> findActiveByStorage(String tenantId, String storageId,
            String afterBindingId, int limit);

    /**
     * Finds the active binding matching {@code leaseId} within the given tenant
     * and storage without scanning and decrypting unrelated historical rows.
     */
    public default Optional<RuntimeBindingRecord> findActiveByLeaseId(
            String tenantId, String storageId, String leaseId) {
        if (tenantId == null || storageId == null || leaseId == null) {
            return Optional.empty();
        }
        String cursor = null;
        RuntimeBindingRecord match = null;
        for (int page = 0; page < 10; page++) {
            List<RuntimeBindingRecord> batch = findByStorage(tenantId, storageId, cursor, 100);
            if (batch.isEmpty()) {
                break;
            }
            for (RuntimeBindingRecord record : batch) {
                boolean matchesLease = record != null && record.isActive()
                        && ((record.getLease() != null && leaseId.equals(record.getLease().getLeaseId()))
                                || (record.getProvisionSeed() != null && leaseId.equals(record.getProvisionSeed().getLeaseId())));
                if (matchesLease) {
                    if (match != null) {
                        return Optional.empty();
                    }
                    match = record;
                }
            }
            if (batch.size() < 100) {
                break;
            }
            cursor = batch.get(batch.size() - 1).getBindingId();
        }
        return Optional.ofNullable(match);
    }

    public RuntimeBindingRecord findOrCreate(RuntimeProvisionRequest request);

    public RuntimeBindingRecord findActive(RuntimeProvisionRequest request);

    /**
     * Returns the durable generation that most recently represented this
     * request, including a released generation. Trusted saved-runtime
     * recovery uses this to distinguish "never provisioned" from "the
     * original generation was retired"; normal admission uses
     * {@link #findActive(RuntimeProvisionRequest)}. Implementations must not
     * fall back to {@code findActive}: after a retirement that fallback
     * reports "never provisioned" for a request that was provisioned.
     */
    public RuntimeBindingRecord findLatestForRequest(RuntimeProvisionRequest request);

    public List<RuntimeBindingRecord> findActiveByIsolationKey(RuntimeScope scope,
            String isolationKey);

    public RuntimeBindingRecord findById(String bindingId);

    /**
     * Returns active {@code bindingId -> provisionRequestId} entries among
     * {@code bindingIds} (excluding {@code RELEASED} and {@code FAILED}).
     */
    public default Map<String, String> findActiveProvisionRequests(
            Collection<String> bindingIds) {
        if (bindingIds == null || bindingIds.isEmpty()) {
            return Map.of();
        }
        Map<String, String> active = new HashMap<>();
        for (String bindingId : bindingIds) {
            RuntimeBindingRecord record = findById(bindingId);
            if (record != null && record.isActive() && record.getProvisionSeed() != null) {
                active.put(record.getBindingId(),
                        record.getProvisionSeed().getProvisionRequestId());
            }
        }
        return Map.copyOf(active);
    }

    /** Advisory only. Implementations without an atomic drain fence must refuse. */
    public default boolean isIdleBinding(RuntimeBindingRecord expected) {
        return false;
    }

    /** Rechecks idleness under both the Turn and Runtime admission locks before sealing READY. */
    public default RuntimeBindingRecord beginIdleDrain(RuntimeBindingRecord expected,
            RuntimeBindingRecord draining) {
        return null;
    }

    public RuntimeBindingRecord compareAndSet(RuntimeBindingRecord expected,
            RuntimeBindingRecord replacement);

    /** Commits the first lease with the usual CAS and the current storage admission fence. */
    public RuntimeBindingRecord completeFirstLeaseRetry(RuntimeBindingRecord expected,
            RuntimeBindingRecord ready);

    public RuntimeBindingRecord claimOperation(String bindingId, String owner,
            Duration leaseDuration);

    public RuntimeBindingRecord renewOperation(String bindingId, String owner,
            long operationGeneration, Duration leaseDuration);

    /** Clears the caller's operation claim so another Broker can take over
     * without waiting for the lease to lapse. Returns the updated record,
     * or null when the claim no longer matches. Releasing a lapsed claim is
     * permitted cleanup. */
    public RuntimeBindingRecord releaseOperation(String bindingId, String owner,
            long operationGeneration);
}
