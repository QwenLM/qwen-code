package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class StoreModels {
    private StoreModels() {
    }

    public static String inputItemId(String turnId) {
        return "item_" + turnId + "_input";
    }

    public record SessionRecord(String tenantId, String sessionId,
            String agentId, String agentRevision, String title,
            String status, String harnessBootId, String harnessEventEpoch,
            long harnessLastEventId, long lastSequence,
            long replayFloorSequence, long createdAt, long updatedAt,
            Long deletedAt, long version, ContextBinding workspace,
            String approvalMode, String toolProfile,
            String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
            String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity,
            boolean modelConfigReasoningEffort, boolean askUserQuestionEnabled, boolean confirmedNonPlanRoot,
            boolean shellEnvironment, boolean hostInstructions, boolean disabledSkills) {
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile,
                String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
                String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity,
                boolean modelConfigReasoningEffort, boolean askUserQuestionEnabled, boolean confirmedNonPlanRoot) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId,
                    ownerOnly, preview, lastActivity, modelConfigReasoningEffort, askUserQuestionEnabled,
                    confirmedNonPlanRoot, false, false, false);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile,
                String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
                String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity,
                boolean modelConfigReasoningEffort, boolean askUserQuestionEnabled) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId,
                    ownerOnly, preview, lastActivity, modelConfigReasoningEffort, askUserQuestionEnabled, false);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile,
                String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
                String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity,
                boolean modelConfigReasoningEffort) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId,
                    ownerOnly, preview, lastActivity, modelConfigReasoningEffort, true, false);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile,
                String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
                String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId,
                    ownerOnly, preview, lastActivity, false);
        }
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest, int publicChildAgentsVersion,
                String modelConfigDigest) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId, harnessEventEpoch,
                    harnessLastEventId, lastSequence, replayFloorSequence, createdAt, updatedAt, deletedAt, version,
                    workspace, approvalMode, toolProfile, agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest,
                    null, false, null, null);
        }
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest, int publicChildAgentsVersion) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, null);
        }
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, 0);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile) {
            this(tenantId, sessionId, agentId, agentRevision, title, status,
                    harnessBootId, harnessEventEpoch, harnessLastEventId,
                    lastSequence, replayFloorSequence, createdAt, updatedAt,
                    deletedAt, version, workspace, approvalMode, toolProfile,
                    null);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String title, String status,
                String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long createdAt,
                long updatedAt, Long deletedAt, long version) {
            this(tenantId, sessionId, agentId, null, title, status,
                    harnessBootId, harnessEventEpoch, harnessLastEventId,
                    lastSequence, 0, createdAt, updatedAt, deletedAt, version,
                    null, "yolo", null, null);
        }

        public SessionRecord withStatus(String value) {
            return new SessionRecord(tenantId, sessionId, agentId,
                    agentRevision, title, value, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence,
                    replayFloorSequence, createdAt, updatedAt, deletedAt,
                    version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId, ownerOnly,
                    preview, lastActivity, modelConfigReasoningEffort, askUserQuestionEnabled, confirmedNonPlanRoot,
                    shellEnvironment, hostInstructions, disabledSkills);
        }
    }

    public record TurnRecord(String tenantId, String sessionId,
            String turnId, String promptId,
            List<Map<String, Object>> input, String payloadDigest,
            String status, boolean submissionAttempted,
            String harnessEventEpoch,
            Long harnessLastEventId, long harnessLastDeltaId, String dispatchOwner,
            Long dispatchLeaseUntil, int retryCount, int consecutiveFailures,
            int budgetExemptFailures, Long retryAfter, String errorCode,
            String errorMessage,
            long createdAt, long updatedAt, Long completedAt,
            long version, TraceContext traceContext) {
        public TurnRecord(String tenantId, String sessionId,
                String turnId, String promptId,
                List<Map<String, Object>> input, String payloadDigest,
                String status, boolean submissionAttempted,
                String harnessEventEpoch,
                Long harnessLastEventId, String dispatchOwner,
                Long dispatchLeaseUntil, int retryCount, int consecutiveFailures,
                int budgetExemptFailures, Long retryAfter, String errorCode,
                String errorMessage,
                long createdAt, long updatedAt, Long completedAt,
                long version, TraceContext traceContext) {
            this(tenantId, sessionId, turnId, promptId, input, payloadDigest,
                    status, submissionAttempted, harnessEventEpoch,
                    harnessLastEventId, 0L, dispatchOwner, dispatchLeaseUntil,
                    retryCount, consecutiveFailures, budgetExemptFailures,
                    retryAfter, errorCode, errorMessage, createdAt, updatedAt,
                    completedAt, version, traceContext);
        }

        public TurnRecord(String tenantId, String sessionId,
                String turnId, String promptId,
                List<Map<String, Object>> input, String payloadDigest,
                String status, boolean submissionAttempted,
                String harnessEventEpoch,
                Long harnessLastEventId, String dispatchOwner,
                Long dispatchLeaseUntil, int retryCount, int consecutiveFailures,
                int budgetExemptFailures, Long retryAfter, String errorCode,
                String errorMessage,
                long createdAt, long updatedAt, Long completedAt,
                long version) {
            this(tenantId, sessionId, turnId, promptId, input, payloadDigest,
                    status, submissionAttempted, harnessEventEpoch,
                    harnessLastEventId, 0L, dispatchOwner, dispatchLeaseUntil,
                    retryCount, consecutiveFailures, budgetExemptFailures,
                    retryAfter, errorCode, errorMessage, createdAt, updatedAt,
                    completedAt, version, null);
        }
    }

    /**
     * The model, the Shell environment, the host's instructions and the disabled Skills frozen for a Turn; null
     * for each that the Turn does not have.
     */
    public record TurnSelection(TurnModelSelection model, Map<String, String> shellEnvironment,
            ToolResultResourceRef hostInstructions, List<String> disabledSkills) {
        public TurnSelection(TurnModelSelection model, Map<String, String> shellEnvironment) {
            this(model, shellEnvironment, null, null);
        }
    }

    /** A Turn and whether its dispatch lease was live by database time when it was read. */
    public record LeasedTurn(TurnRecord turn, boolean leaseLive) {
    }

    /** Frozen catalog model metadata persisted on a Session or Turn for Hosted execution. */
    public record TurnModelSelection(
            String modelId,
            long revision,
            String reasoningEffort,
            Long contextWindowSize,
            List<String> reasoningEfforts,
            boolean hostCatalog,
            ReasoningDeclaration reasoning) {
        public TurnModelSelection {
            reasoningEfforts = reasoningEfforts == null || reasoningEfforts.isEmpty()
                    ? null : List.copyOf(reasoningEfforts);
        }

        public TurnModelSelection(String modelId, long revision, String reasoningEffort, Long contextWindowSize,
                List<String> reasoningEfforts, boolean hostCatalog) {
            this(modelId, revision, reasoningEffort, contextWindowSize, reasoningEfforts, hostCatalog, null);
        }

        public boolean requiresHostModelCatalog() {
            return hostCatalog || contextWindowSize != null;
        }
    }

    public record EventRecord(String tenantId, String sessionId,
            long sequence, String eventId, String turnId, String type,
            Map<String, Object> data, boolean terminal, String sourceKey,
            long createdAt, int schemaVersion, int projectionVersion,
            String itemId, String contentPartId) {
        public EventRecord(String tenantId, String sessionId, long sequence,
                String eventId, String turnId, String type,
                Map<String, Object> data, boolean terminal, String sourceKey,
                long createdAt) {
            this(tenantId, sessionId, sequence, eventId, turnId, type, data,
                    terminal, sourceKey, createdAt,
                    EventIdentity.SCHEMA_VERSION,
                    EventIdentity.PROJECTION_VERSION, null, null);
        }
    }

    /**
     * Events at or below the floor may be pruned. Resynchronization reads the
     * message projection through snapshotThroughSequence, a retained wire name.
     * Reads wait when projection rebuild temporarily falls behind the floor.
     */
    public record ReplayWindow(long floorSequence,
            long snapshotThroughSequence) {
    }

    public record CommandRecord(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String status, String sessionStatusBefore,
            byte[] actorKey, long createdAt, long updatedAt) {
        public boolean admitsReplayBy(String actorId) {
            if (actorId == null || actorKey == null) {
                return false;
            }
            try {
                return Arrays.equals(actorKey,
                        ManagedWorkspaceRegistry.actorKey(tenantId, actorId));
            } catch (IllegalArgumentException error) {
                return false;
            }
        }
    }

    /**
     * H4b: a child Session's ancestry (V54). v1 children run at depth 1;
     * the tree root for a first-level child is the parent Session itself.
     * At creation it also hands over the Shell environment and the disabled
     * Skills of the parent's Turn and the parent's resource with the host's
     * instructions; a lineage read back never has them.
     */
    public record SessionLineage(String parentSessionId, String rootSessionId,
            String parentChildRunId, int depth, Map<String, String> shellEnvironment,
            String hostInstructionsResourceId, List<String> disabledSkills) {
        public SessionLineage(String parentSessionId, String rootSessionId,
                String parentChildRunId, int depth) {
            this(parentSessionId, rootSessionId, parentChildRunId, depth, null, null, null);
        }
    }

    public enum SessionMutationKind {
        RENAME,
        UNARCHIVE
    }

    public record SessionMutationCommand(String sessionId, String status,
            boolean replayed) {
    }

    public record SessionMutation(SessionRecord session, boolean replayed) {
    }

    /**
     * A synchronously settled rename: the public SQL row is the display
     * authority. The revision orders the best-effort journal notification the
     * caller sends after the settlement transaction commits.
     */
    public record SyncRename(SessionRecord session, long revision, boolean replayed) {
    }

    public enum OperationKind {
        CLOSE,
        ARCHIVE,
        DELETE,
        ACTION_RESPONSE,
        CWD_CHANGE,
        CONTEXT_COMPRESSION,
        TASK_CANCEL,
        SUBMIT_INPUT,
        CANCEL
    }

    /**
     * A durable lifecycle operation. {@code sessionStatusBefore} is the
     * Session status when it was admitted; only an operation admitted on an
     * active Session closes the Harness. The cwd fields, {@code taskId} and
     * {@code failureCode} are set only for the kinds that populate
     * them. {@code budgetExemptAttempt} counts the attempts that never
     * consumed the terminal retry budget:
     * failures that waited on an external condition (a live journal
     * writer, or Java's stale view of a restarted Harness) and, for
     * an action response, every attempt once the Harness has
     * answered — the decision is committed then and only Java's
     * projection lag remains.
     */
    public record OperationRecord(String tenantId, String sessionId,
            String operationId, OperationKind kind, String requestDigest,
            String state, String admissionStage, String deliveryState,
            String sessionStatusBefore, String receiptId, String leaseOwner,
            long claimGeneration, int attemptCount, String targetCwdRelative,
            Long expectedContextRevision, Long resultContextRevision,
            String failureCode, int budgetExemptAttempt,
            int lifecycleProtocolVersion, byte[] actorKey, String taskId,
            TraceContext traceContext, long createdAt) {
        public OperationRecord(String tenantId, String sessionId,
                String operationId, OperationKind kind, String requestDigest,
                String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner,
                long claimGeneration, int attemptCount, String targetCwdRelative,
                Long expectedContextRevision, Long resultContextRevision,
                String failureCode, int budgetExemptAttempt,
                int lifecycleProtocolVersion, byte[] actorKey, String taskId,
                TraceContext traceContext) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state,
                    admissionStage, deliveryState, sessionStatusBefore,
                    receiptId, leaseOwner, claimGeneration, attemptCount,
                    targetCwdRelative, expectedContextRevision,
                    resultContextRevision, failureCode, budgetExemptAttempt,
                    lifecycleProtocolVersion, actorKey, taskId, traceContext, 0L);
        }

        public OperationRecord(String tenantId, String sessionId,
                String operationId, OperationKind kind, String requestDigest,
                String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner,
                long claimGeneration, int attemptCount, String targetCwdRelative,
                Long expectedContextRevision, Long resultContextRevision,
                String failureCode, int budgetExemptAttempt,
                int lifecycleProtocolVersion, byte[] actorKey, String taskId) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state,
                    admissionStage, deliveryState, sessionStatusBefore,
                    receiptId, leaseOwner, claimGeneration, attemptCount,
                    targetCwdRelative, expectedContextRevision,
                    resultContextRevision, failureCode, budgetExemptAttempt,
                    lifecycleProtocolVersion, actorKey, taskId, null, 0L);
        }
        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner, long claimGeneration,
                int attemptCount, String targetCwdRelative, Long expectedContextRevision,
                Long resultContextRevision, String failureCode, int lifecycleProtocolVersion, byte[] actorKey) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, targetCwdRelative,
                    expectedContextRevision, resultContextRevision, failureCode, 0, lifecycleProtocolVersion,
                    actorKey, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String targetCwdRelative,
                Long expectedContextRevision, Long resultContextRevision, String failureCode) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, targetCwdRelative,
                    expectedContextRevision, resultContextRevision, failureCode, 0, 0, null, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String failureCode,
                int lifecycleProtocolVersion) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, null, null, null,
                    failureCode, 0, lifecycleProtocolVersion, null, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String failureCode) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, failureCode, 0);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner, long claimGeneration, int attemptCount) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, null, 0);
        }
    }

    public record OperationAdmission(OperationRecord operation,
            boolean replayed) {
    }

    public record OperationTarget(String tenantId, String sessionId,
            String operationId) {
    }

    /**
     * D7-2: an operation parked recovery_blocked because its command's
     * acceptance is unknown, due for reconciliation from its kind's evidence.
     * The kind is the stored operation kind; sessionId is null for a kind that
     * belongs to no Session.
     */
    public record ParkedOperation(String tenantId, String sessionId,
            String operationId, String kind) {
    }

    /** What an operation's own keyed evidence proves about its command. */
    public enum Acceptance {
        COMMITTED,
        NOT_COMMITTED,
        UNKNOWN
    }

    /**
     * An evidence verdict. A not-committed one names the failure the evidence
     * proves; an unknown one leaves the operation parked.
     */
    public record AcceptanceVerdict(Acceptance acceptance,
            String failureCode) {
        public static AcceptanceVerdict committed() {
            return new AcceptanceVerdict(Acceptance.COMMITTED, null);
        }

        public static AcceptanceVerdict notCommitted(String failureCode) {
            return new AcceptanceVerdict(Acceptance.NOT_COMMITTED,
                    failureCode);
        }

        public static AcceptanceVerdict unknown() {
            return new AcceptanceVerdict(Acceptance.UNKNOWN, null);
        }
    }

    /**
     * {@code operationId} names the durable operation of a Turn input or
     * cancel command (D7-1); it is null for every other command.
     */
    public record Admission(String sessionId, String turnId,
            boolean replayed, boolean commandEffect, String operationId) {
        public Admission(String sessionId, String turnId, boolean replayed,
                boolean commandEffect) {
            this(sessionId, turnId, replayed, commandEffect, null);
        }
    }

    public record SessionPage(List<SessionRecord> sessions,
            boolean hasMore, Map<String, SessionWorktreeStore.Descriptor> worktrees) {
        public SessionPage(List<SessionRecord> sessions, boolean hasMore) {
            this(sessions, hasMore, Map.of());
        }
    }

    public record SessionSearchMatch(String field, String snippet,
            Integer matchStart, Integer matchEnd, String role) {
    }

    public record SessionSearchHit(SessionRecord session,
            SessionSearchMatch match) {
    }

    public record SessionSearchResult(List<SessionSearchHit> hits,
            boolean truncated, Map<String, SessionWorktreeStore.Descriptor> worktrees) {
    }

    /** The fields of a Turn that its public view shows, without its input. */
    public record TurnSummary(String sessionId, String turnId, String status,
            long createdAt, Long completedAt, String errorCode,
            int retryCount, int consecutiveFailures, Long retryAfter) {
        public TurnSummary(String sessionId, String turnId, String status,
                long createdAt, Long completedAt, String errorCode) {
            this(sessionId, turnId, status, createdAt, completedAt, errorCode,
                    0, 0, null);
        }
    }

    /** Batched summary counters shown on Web Shell session cards and tooltips. */
    public record SessionSummaryMetrics(int queuedMessageCount,
            boolean hasRunningBackgroundTasks, int childSessionCount) {
        public static final SessionSummaryMetrics EMPTY =
                new SessionSummaryMetrics(0, false, 0);
    }

    public record TurnPage(List<TurnSummary> turns, boolean hasMore) {
    }

    public record EventPage(List<EventRecord> events, boolean hasMore) {
    }

    public record ItemPartRecord(String partId, String type, String text,
            long firstSequence, long lastSequence, long createdAt,
            long updatedAt, long revision) {
    }

    public record ItemRecord(String tenantId, String sessionId,
            String itemId, String turnId, String type, String role,
            String status, Map<String, Object> attributes,
            long firstSequence, long lastSequence, long createdAt,
            long updatedAt, long revision, List<ItemPartRecord> content) {
    }

    public record MessagePage(List<ItemRecord> items, List<EventRecord> events,
            boolean hasMore, String nextCursor, long coveredSequence, long throughSequence) {}

    public record UnprojectedTail(boolean truncated, Set<String> eventTypes,
            Set<String> turnIds) {
        public static final UnprojectedTail EMPTY =
                new UnprojectedTail(false, Set.of(), Set.of());

        public UnprojectedTail {
            eventTypes = eventTypes == null ? Set.of() : Set.copyOf(eventTypes);
            turnIds = turnIds == null ? Set.of() : Set.copyOf(turnIds);
        }
    }

    /** {@code usage} holds a settled Turn's usage, keyed by its assistant Item. */
    public record MessageHandoffPage(List<ItemRecord> items, Map<String, Map<String, Object>> usage,
            boolean hasMore, String nextCursor, long coveredSequence, long throughSequence,
            long lastSequence, String activeTurnId, UnprojectedTail unprojectedTail) {
        public MessageHandoffPage {
            items = items == null ? List.of() : List.copyOf(items);
            usage = usage == null ? Map.of() : Map.copyOf(usage);
            unprojectedTail = unprojectedTail == null ? UnprojectedTail.EMPTY : unprojectedTail;
        }
    }

    public record MaterializationTarget(String tenantId, String sessionId) {
    }

    public record MaterializationResult(boolean advanced,
            long coveredSequence) {
    }

    /** A Session whose Snapshot covers more than its replay floor. */
    public record ReplayFloorTarget(String tenantId, String sessionId) {
    }

    /** A Session named across tenants. */
    public record SessionKey(String tenantId, String sessionId) {
    }

    public record DispatchTarget(String tenantId, String sessionId,
            String turnId) {
    }

    public record ProjectedEvent(String type, Map<String, Object> data,
            boolean terminal, String terminalStatus, String errorCode,
            String errorMessage) {
    }

    public record AssistantTextReconciliation(String messageId, String text) {
    }

    public record HarnessEvent(long sourceId, long deltaId, String sourceKey,
            ProjectedEvent projection,
            AssistantTextReconciliation textReconciliation) {
        public HarnessEvent(long sourceId, String sourceKey,
                ProjectedEvent projection) {
            this(sourceId, 0L, sourceKey, projection, null);
        }

        public HarnessEvent(long sourceId, long deltaId, String sourceKey,
                ProjectedEvent projection) {
            this(sourceId, deltaId, sourceKey, projection, null);
        }

        public HarnessEvent(long sourceId, String sourceKey,
                ProjectedEvent projection,
                AssistantTextReconciliation textReconciliation) {
            this(sourceId, 0L, sourceKey, projection, textReconciliation);
        }

        public boolean ephemeralDelta() {
            return deltaId > 0;
        }
    }
}
