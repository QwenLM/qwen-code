package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import java.util.List;
import java.util.Map;
import java.util.Set;

public final class ManagedSessionStoreModels {
    public static final String WRITER_TOKEN_HEADER =
            "X-Qwen-Managed-Writer-Token";
    public static final int MAX_INLINE_RESOURCE_BYTES = 64 * 1024;
    public static final int MAX_MESSAGE_READ_BATCH = 32;
    public static final int MAX_ATTACHMENT_INPUT_BYTES = 8 * 1024 * 1024;
    public static final int MAX_MODEL_REQUEST_BYTES = 32 * 1024 * 1024;
    public static final int MAX_INLINE_RESOURCE_BASE64_CHARS = ((MAX_MODEL_REQUEST_BYTES + 2) / 3) * 4;
    public static final int MAX_INLINE_TRANSACTION_BYTES = 40 * 1024 * 1024;
    /** The agent-instructions bound the publisher and both verifiers
     * must agree on (admission, publish, verify, recovery read). */
    public static final int MAX_AGENT_INSTRUCTIONS_BYTES = 64 * 1024;
    public static final int MAX_AGENT_SKILLS_BYTES = 2 * 1024 * 1024;
    public static final int MAX_RESOURCES_PER_TRANSACTION = 1024;
    public static final int MAX_TRANSACTION_BYTES = 8 * 1024 * 1024;
    public static final int MAX_TRANSACTION_EVENTS = 256;
    public static final int MAX_BATCH_TRANSACTIONS = 8;
    /** The deepest record line the Session authority's reader accepts. */
    public static final int MAX_JSON_DEPTH = 64;
    /** The largest record line the authority's reader parses. */
    public static final int MAX_EVENT_BYTES = 1024 * 1024;
    /** The largest commit marker the authority's reader derives a digest of. */
    public static final int MAX_COMMIT_MARKER_BYTES = 64 * 1024;
    public static final int MIN_WRITER_TOKEN_LENGTH = 32;
    public static final int MAX_WRITER_TOKEN_LENGTH = 512;
    public static final long MIN_LEASE_MILLIS = 1_000;
    public static final long MAX_LEASE_MILLIS = 300_000;
    public static final long MAX_SAFE_COUNTER = 9_007_199_254_740_990L;
    /** Commit-side character limits keep activation payloads representable in the head. */
    public static final int MAX_ACTIVATION_ID_CHARS = 512;
    public static final int MAX_ACTIVATION_PHASE_CHARS = 32;
    public static final String ERROR_WRITER_CONFLICT =
            "managed_session_writer_conflict";
    /** The writer still owns the head, but the boot it acquired the head under has lapsed; re-acquire. */
    public static final String ERROR_WRITER_BOOT_LAPSED =
            "managed_session_writer_boot_lapsed";
    public static final String ERROR_IDEMPOTENCY_CONFLICT =
            "managed_session_idempotency_conflict";
    public static final String ERROR_RESOURCE_MISSING =
            "managed_session_resource_missing";
    public static final String ERROR_RESOURCE_NOT_FOUND =
            "managed_session_resource_not_found";
    public static final String ERROR_MESSAGE_READ_BATCH_UNSUPPORTED =
            "managed_session_message_read_batch_unsupported";
    public static final String ERROR_WRITER_CREDENTIAL_INVALID =
            "writer_credential_invalid";
    public static final String ERROR_OSS_DISABLED =
            "managed_session_oss_disabled";
    public static final String ERROR_INVALID_REQUEST =
            "invalid_managed_session_store_request";
    public static final String ERROR_PAYLOAD_TOO_LARGE =
            "managed_session_payload_too_large";
    public static final String ERROR_JOURNAL_CORRUPT =
            "managed_session_journal_corrupt";
    public static final String ERROR_HEAD_CORRUPT =
            "managed_session_head_corrupt";
    public static final String ERROR_RECOVERY_CONFLICT =
            "managed_session_recovery_conflict";
    public static final String ERROR_INGEST_CURSOR_MISMATCH =
            "managed_event_ingest_cursor_mismatch";
    public static final String ERROR_INGEST_NOT_READY =
            "managed_event_ingest_not_ready";
    public static final String ERROR_INGEST_NOT_OWNER =
            "managed_event_ingest_not_owner";
    public static final String ERROR_INGEST_END_REFUSED =
            "managed_event_ingest_end_refused";
    public static final int MAX_INGEST_EVENTS = 64;
    public static final String INGEST_END_PARKED = "parked";
    public static final String INGEST_END_HANDED_OVER = "handed_over";
    public static final String INGEST_END_RECOVERY_BLOCKED = "recovery_blocked";
    private static final String DIGEST_PATTERN = "^[0-9a-f]{64}$";

    private ManagedSessionStoreModels() {
    }

    public static int inlineResourceBytes(String kind) {
        return switch (kind) {
            case "managed-checkpoint", "managed-hook-plan", "managed-hook-input" -> MAX_EVENT_BYTES;
            case "managed-input" -> MAX_ATTACHMENT_INPUT_BYTES;
            case "managed-agent-skills" -> MAX_AGENT_SKILLS_BYTES;
            case WorkspaceRules.KIND -> WorkspaceRules.MAX_ENCODED_BYTES;
            case "hosted-model-request" -> MAX_MODEL_REQUEST_BYTES;
            default -> MAX_INLINE_RESOURCE_BYTES;
        };
    }

    /** The extension-package kinds a package child inherits from its
     * parent's active configuration. {@code publishInheritedExtensionResource}
     * copies exactly these into the child Session, reusing the parent's
     * resource ids. */
    public static final Set<String> INHERITED_EXTENSION_KINDS = Set.of(
            "managed-extension-config-bundle",
            "managed-extension-contributions",
            "managed-extension-contributions-part");

    /**
     * Whether a PUBLISHED row is already this Session's committed terminal
     * resource, and the most bytes that verdict may cover for its kind.
     *
     * <p>Agent configuration and inherited extension packages are published
     * once and stay PUBLISHED for the Session's whole life:
     * {@code JournalResourceWrites.publishAgentResource} writes that state and
     * no writer promotes these kinds to REFERENCED. Every reader of a
     * committed resource therefore has to answer the same question the same
     * way, under the same bounds — the transaction verifier, the record
     * reader's SQL and the owner read all consult this one predicate rather
     * than keeping their own copies of the whitelist.
     *
     * <p>Null for every other kind: those still have to reach REFERENCED, and
     * the tool-result kinds keep their own separate bounds in
     * {@code JournalStoreRows.toolResultLimit}.
     */
    public static Integer publishedConfigurationByteLimit(String kind) {
        if (kind == null) {
            return null;
        }
        // One copy of the inherited whitelist: restating the three names in
        // the switch below let the two drift apart, which is the defect
        // INHERITED_EXTENSION_KINDS exists to prevent.
        if (INHERITED_EXTENSION_KINDS.contains(kind)) {
            return MAX_INLINE_RESOURCE_BYTES;
        }
        return switch (kind) {
            // Instructions may legitimately be empty; the publisher writes
            // whatever the definition carries, including no bytes at all.
            case "managed-agent-instructions", "managed-workspace-instructions", "managed-user-instructions",
                    "managed-host-instructions" -> MAX_AGENT_INSTRUCTIONS_BYTES;
            case "managed-agent-skills" -> MAX_AGENT_SKILLS_BYTES;
            case WorkspaceRules.KIND -> WorkspaceRules.MAX_ENCODED_BYTES;
            default -> null;
        };
    }

    public record AuthorizeLifecycleRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            String kind) {
        public AuthorizeLifecycleRequest(String workspaceId, String writerId, long writerGeneration) {
            this(workspaceId, writerId, writerGeneration, null);
        }
    }

    public record AcquireWriterRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @NotNull @Min(MIN_LEASE_MILLIS) @Max(MAX_LEASE_MILLIS)
                    Long leaseMillis) {
    }

    public record RenewWriterRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @NotNull @Min(MIN_LEASE_MILLIS) @Max(MAX_LEASE_MILLIS)
                    Long leaseMillis,
            @Valid ActivationRenewal activation) {
        public RenewWriterRequest(String workspaceId, String writerId, long writerGeneration, Long leaseMillis) {
            this(workspaceId, writerId, writerGeneration, leaseMillis, null);
        }
    }

    public record ActivationRenewal(@NotBlank @Size(max = 128) String activationId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long epoch,
            @Min(1) @Max(MAX_SAFE_COUNTER) long renewalSeq,
            @Min(MIN_LEASE_MILLIS) @Max(MAX_LEASE_MILLIS) long leaseDurationMs) {
    }

    public record ActivationLease(String activationId, long epoch, long renewalSeq, long expiresAt) {
    }

    /**
     * A recoverable Action wait certified by a clean suspension. A null owner
     * is a coordinator Turn row; {@code wake} is a wake-started Turn, which
     * only the wake-recovery scan can resume.
     */
    public record ParkedTurn(@NotBlank @Size(max = 128) String promptId,
            @Min(0) @Max(MAX_SAFE_COUNTER) long wakeAt,
            @Min(0) @Max(MAX_SAFE_COUNTER) Long approvalRevision,
            @Pattern(regexp = "wake") String owner) {
        public ParkedTurn(String promptId, long wakeAt, Long approvalRevision) {
            this(promptId, wakeAt, approvalRevision, null);
        }
    }

    /**
     * A clean suspension's wake projection of the committed prefix at
     * {@code revision}: whether a deliverable wake input remains, and when the
     * earliest one is due (0 when one is due now).
     *
     * <p>{@code backgroundHeld} additionally certifies that every unsettled run
     * and owed cleanup of this prefix is a verified background hold. Only the
     * writer can run that per-run evidence check, so the control plane reads the
     * certificate instead of re-deriving it.
     */
    public record WakeStamp(@Min(0) @Max(MAX_SAFE_COUNTER) long revision, boolean pending,
            @Min(0) @Max(MAX_SAFE_COUNTER) long dueAt, boolean backgroundHeld,
            @Valid ParkedTurn parkedTurn) {
        public WakeStamp(long revision, boolean pending, long dueAt) {
            this(revision, pending, dueAt, false, null);
        }
        public WakeStamp(long revision, boolean pending, long dueAt, boolean backgroundHeld) {
            this(revision, pending, dueAt, backgroundHeld, null);
        }
        public WakeStamp(long revision, boolean pending, long dueAt, ParkedTurn parkedTurn) {
            this(revision, pending, dueAt, false, parkedTurn);
        }
    }

    public record SealWriterRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @Valid WakeStamp wake) {
        public SealWriterRequest(String workspaceId, String writerId, long writerGeneration) {
            this(workspaceId, writerId, writerGeneration, null);
        }
    }

    public record OwnershipCommitProof(@Min(0) @Max(MAX_SAFE_COUNTER) long lastCommitSequence,
            @NotBlank @Pattern(regexp = "[0-9a-f]{64}") String committedPrefixHash) {
    }

    public record QuiesceOwnershipRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @Min(1) @Max(MAX_SAFE_COUNTER) long placementEpoch,
            @NotBlank @Size(max = 144) String instanceId,
            @NotBlank @Size(max = 144) String bootId) {
    }

    public record ReleaseOwnershipRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @Min(1) @Max(MAX_SAFE_COUNTER) long journalRevision,
            @Min(1) @Max(MAX_SAFE_COUNTER) long placementEpoch,
            @NotBlank @Size(max = 144) String instanceId,
            @NotBlank @Size(max = 144) String bootId,
            @NotBlank @Size(max = 128) String operationId,
            @NotNull @Valid OwnershipCommitProof commitProof) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WriterGrant(long writerGeneration, long leaseUntil,
            long journalRevision, long committedSequence,
            String lastCommitDigest, long activationEpoch,
            boolean replayed, boolean activationLeaseRenewal, ActivationLease activationLease,
            boolean wakeDispatch, boolean runtimeObservation, boolean actionParking,
            boolean backgroundActionParking, boolean wakeActionParking,
            boolean suspensionPlacementRelease, boolean ephemeralTextDeltas,
            Long actionParkIdleMs, boolean bootLease, boolean recoveryImages,
            boolean sessionResourceObjects, boolean commitBatches,
            boolean extendedCommitBatches, boolean stepHandOver, boolean shellEnvironment,
            boolean turnSettings, boolean wakeModelSelection) {
        public WriterGrant(long writerGeneration, long leaseUntil,
                long journalRevision, long committedSequence,
                String lastCommitDigest, long activationEpoch,
                boolean replayed, boolean activationLeaseRenewal, ActivationLease activationLease,
                boolean wakeDispatch, boolean runtimeObservation, boolean actionParking,
                boolean backgroundActionParking, boolean wakeActionParking,
                boolean suspensionPlacementRelease, boolean ephemeralTextDeltas) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, activationLeaseRenewal, activationLease, wakeDispatch,
                    runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, null, false, false, false, false, false, false,
                    false, false, false);
        }
        public WriterGrant(long writerGeneration, long leaseUntil,
                long journalRevision, long committedSequence,
                String lastCommitDigest, long activationEpoch,
                boolean replayed, boolean activationLeaseRenewal, ActivationLease activationLease,
                boolean wakeDispatch, boolean runtimeObservation, boolean actionParking,
                boolean backgroundActionParking, boolean wakeActionParking,
                boolean suspensionPlacementRelease) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, activationLeaseRenewal, activationLease, wakeDispatch,
                    runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, false, null, false, false, false, false, false, false, false, false, false);
        }
        public WriterGrant(long writerGeneration, long leaseUntil, long journalRevision,
                long committedSequence, String lastCommitDigest, long activationEpoch, boolean replayed,
                boolean activationLeaseRenewal, ActivationLease activationLease, boolean wakeDispatch,
                boolean runtimeObservation) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, activationLeaseRenewal, activationLease, wakeDispatch,
                    runtimeObservation, false, false, false, false, false, null, false, false, false, false, false,
                    false, false, false, false);
        }
        public WriterGrant(long writerGeneration, long leaseUntil, long journalRevision,
                long committedSequence, String lastCommitDigest, long activationEpoch, boolean replayed,
                boolean activationLeaseRenewal, ActivationLease activationLease, boolean wakeDispatch) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, activationLeaseRenewal, activationLease, wakeDispatch,
                    false, false, false, false, false, false, null, false, false, false, false, false, false, false,
                    false, false);
        }
        public WriterGrant(long writerGeneration, long leaseUntil, long journalRevision,
                long committedSequence, String lastCommitDigest, long activationEpoch, boolean replayed,
                boolean activationLeaseRenewal, ActivationLease activationLease) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, activationLeaseRenewal, activationLease, false, false, false,
                    false, false, false, false, null, false, false, false, false, false, false, false, false, false);
        }
        /** Advertises that this control plane consumes seal-time wake stamps. */
        public WriterGrant withWakeDispatch() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    true, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver,
                    shellEnvironment, turnSettings, wakeModelSelection);
        }
        /** Advertises that a background Session may suspend behind the pull. */
        public WriterGrant withRuntimeObservation() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, true, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver,
                    shellEnvironment, turnSettings, wakeModelSelection);
        }
        /**
         * Advertises Action parking, including a park sealed beside a
         * background hold and a wake-started Turn's park; a Harness sends
         * each of those shapes only on its own bit.
         */
        public WriterGrant withActionParking() {
            return withActionParking(null);
        }
        /**
         * Advertises Action parking together with an optional shorter idle
         * delay (ms) that the Harness applies while a Turn waits on an Action.
         */
        public WriterGrant withActionParking(Long parkIdleMs) {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, true, true, true, suspensionPlacementRelease,
                    ephemeralTextDeltas, parkIdleMs, bootLease, recoveryImages, sessionResourceObjects,
                    commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment, turnSettings, wakeModelSelection);
        }
        /** Advertises that a wake-stamped sealed writer can release its placement. */
        public WriterGrant withSuspensionPlacementRelease() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    true, ephemeralTextDeltas, actionParkIdleMs, bootLease, recoveryImages,
                    sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that {@code events:ingest} accepts anchored ephemeral text deltas. */
        public WriterGrant withEphemeralTextDeltas() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, true, actionParkIdleMs, bootLease, recoveryImages,
                    sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that the writer's boot holds a live boot lease, so the writer may take long leases. */
        public WriterGrant withBootLease() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, true, recoveryImages,
                    sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that the Store binds and serves Harness-published recovery images. */
        public WriterGrant withRecoveryImages() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease, true,
                    sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that oversized private Session resources may be externalized to OSS. */
        public WriterGrant withSessionResourceObjects() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, true, commitBatches, extendedCommitBatches, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that the Store applies {@code transactions:commit-batch}. */
        public WriterGrant withCommitBatches() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, true, extendedCommitBatches, stepHandOver,
                    shellEnvironment, turnSettings, wakeModelSelection);
        }
        /** Advertises that {@code transactions:commit-batch} accepts pre-model hook, MCP and extension commits. */
        public WriterGrant withExtendedCommitBatches() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, true, stepHandOver, shellEnvironment,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that a sealed writer can hand a running Turn over after a step. */
        public WriterGrant withStepHandOver() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, true,
                    shellEnvironment, turnSettings, wakeModelSelection);
        }
        /** Advertises that a Harness-started Turn must ask for its Shell environment. */
        public WriterGrant withShellEnvironment() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver, true,
                    turnSettings, wakeModelSelection);
        }
        /** Advertises that a Harness-started Turn must ask for its host settings in one query. */
        public WriterGrant withTurnSettings() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver,
                    shellEnvironment, true, wakeModelSelection);
        }
        /** Advertises that {@code turn-settings:query} also answers the model of a Harness-started Turn. */
        public WriterGrant withWakeModelSelection() {
            return new WriterGrant(writerGeneration, leaseUntil, journalRevision, committedSequence,
                    lastCommitDigest, activationEpoch, replayed, activationLeaseRenewal, activationLease,
                    wakeDispatch, runtimeObservation, actionParking, backgroundActionParking, wakeActionParking,
                    suspensionPlacementRelease, ephemeralTextDeltas, actionParkIdleMs, bootLease,
                    recoveryImages, sessionResourceObjects, commitBatches, extendedCommitBatches, stepHandOver,
                    shellEnvironment, turnSettings, true);
        }
        public WriterGrant(long writerGeneration, long leaseUntil, long journalRevision,
                long committedSequence, String lastCommitDigest, long activationEpoch, boolean replayed) {
            this(writerGeneration, leaseUntil, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, replayed, true, null);
        }
    }

    public record SealReceipt(long writerGeneration, String state,
            boolean replayed) {
    }

    public record BlockRecoveryRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @NotBlank @Pattern(regexp =
                    "BLOCKED_RESOURCE|BLOCKED_WORKSPACE|BLOCKED_EXECUTION")
                    String recoveryStatus,
            // Must stay within the recovery_detail_code VARCHAR(128) column;
            // a wider cap turns the one-way recovery block into a 500.
            @NotBlank @Size(max = 128) String recoveryDetailCode) {
    }

    public record RecoveryStateReceipt(long writerGeneration,
            String recoveryStatus, String recoveryDetailCode,
            boolean replayed) {
    }

    /**
     * Committed event envelopes of one Harness-owned Turn, in journal order,
     * covering {@code (afterSequence, throughSequence]}. The writer ID is the
     * Harness boot that owns the Turn.
     */
    public record IngestEventsRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @NotBlank @Size(max = 64) String eventEpoch,
            @NotBlank @Size(max = 64) String turnId,
            @NotBlank @Size(max = 64) String promptId,
            @Min(0) @Max(MAX_SAFE_COUNTER) long afterSequence,
            @Min(0) @Max(MAX_SAFE_COUNTER) long throughSequence,
            @NotNull @Size(max = MAX_INGEST_EVENTS) List<Map<String, Object>> events,
            @Pattern(regexp = INGEST_END_PARKED + "|" + INGEST_END_HANDED_OVER + "|"
                    + INGEST_END_RECOVERY_BLOCKED) String end) {
    }

    /** {@code terminal} means the request recorded the Turn's terminal event. */
    public record IngestReceipt(long cursor, long deltaCursor,
            long leaseRenewAfterMillis, boolean terminal) {
        public IngestReceipt(long cursor, long leaseRenewAfterMillis, boolean terminal) {
            this(cursor, 0L, leaseRenewAfterMillis, terminal);
        }
    }

    public record CommitResource(
            @NotBlank @Size(max = 512) String resourceId,
            @NotBlank @Size(max = 512) String kind,
            @Min(1) int schemaVersion,
            @Min(0) long byteLength,
            @NotBlank @Pattern(regexp = DIGEST_PATTERN) String digest,
            @Size(max = MAX_INLINE_RESOURCE_BASE64_CHARS) String bytesBase64) {
    }

    public record PublishToolResultRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @NotBlank @Size(max = 512) String resourceId,
            @NotBlank @Size(max = 512) String kind,
            @Min(1) @Max(1) int schemaVersion,
            @Min(1) @Max(1024 * 1024) long byteLength,
            @NotBlank @Pattern(regexp = DIGEST_PATTERN) String digest,
            @NotBlank @Size(max = 1_398_104) String bytesBase64) {
    }

    public record ToolResultResourceRef(String resourceId, String kind,
            int schemaVersion, long byteLength, String digest) {
    }

    public record CommitTransactionRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(MAX_SAFE_COUNTER) long writerGeneration,
            @Min(0) @Max(MAX_SAFE_COUNTER) long expectedJournalRevision,
            @Min(0) @Max(MAX_SAFE_COUNTER) long expectedCommittedSequence,
            @NotBlank @Size(max = 512) String transactionId,
            @NotBlank @Size(max = 4096) String operation,
            @NotBlank @Size(max = 512) String commandId,
            @NotBlank @Pattern(regexp = DIGEST_PATTERN)
                    String contentDigest,
            @Min(0) @Max(MAX_SAFE_COUNTER) long firstSequence,
            @Min(0) @Max(MAX_SAFE_COUNTER) long lastSequence,
            @Min(0) @Max(MAX_TRANSACTION_EVENTS) int eventCount,
            @Pattern(regexp = DIGEST_PATTERN) String eventsDigest,
            @Pattern(regexp = DIGEST_PATTERN) String previousCommitDigest,
            @Pattern(regexp = DIGEST_PATTERN) String commitDigest,
            @Min(0) @Max(MAX_SAFE_COUNTER) long activationEpoch,
            @Size(max = 512) String latestCheckpointResourceId,
            @Min(1) @Max(MAX_TRANSACTION_EVENTS + 1) int recordCount,
            @NotBlank @Size(max = 11_184_820) String recordBytesBase64,
            @NotBlank @Pattern(regexp = DIGEST_PATTERN)
                    String recordDigest,
            @Size(max = MAX_RESOURCES_PER_TRANSACTION)
                    List<@Valid CommitResource> resources) {
    }

    /** Ordinary commits of one Session, applied in order in one database transaction. */
    public record CommitBatchRequest(
            @NotNull @Size(min = 1, max = MAX_BATCH_TRANSACTIONS)
                    List<@NotNull @Valid CommitTransactionRequest> transactions) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CommitReceipt(long journalRevision,
            String transactionId, String commandId, String operation,
            long firstSequence, long lastSequence,
            long committedSequence, String commitDigest,
            boolean replayed) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RestoreHead(String state, boolean activityDiagnostics,
            long writerGeneration, long journalRevision,
            long committedSequence, String lastCommitDigest,
            long activationEpoch, String latestCheckpointResourceId,
            long compactedThroughRevision, String recoveryStatus,
            String recoveryDetailCode, ActivationLease activationLease) {
        public RestoreHead(String state, boolean activityDiagnostics, long writerGeneration, long journalRevision,
                long committedSequence, String lastCommitDigest, long activationEpoch,
                String latestCheckpointResourceId, long compactedThroughRevision, String recoveryStatus,
                String recoveryDetailCode) {
            this(state, activityDiagnostics, writerGeneration, journalRevision, committedSequence, lastCommitDigest,
                    activationEpoch, latestCheckpointResourceId, compactedThroughRevision, recoveryStatus,
                    recoveryDetailCode, null);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record StoredTransaction(long journalRevision,
            String transactionId, String operation, String commandId,
            String contentDigest, long firstSequence, long lastSequence,
            int eventCount, String eventsDigest,
            String previousCommitDigest, String commitDigest,
            long writerGeneration, long activationEpoch,
            String latestCheckpointResourceId,
            String recordEncoding, String recordBytesBase64,
            long byteLength, String recordDigest) {
    }

    public record TransactionPage(List<StoredTransaction> transactions,
            long nextRevision, boolean hasMore) {
    }

    public record RecentTransactionPage(List<StoredTransaction> transactions,
            long throughRevision, Long nextBeforeRevision, boolean hasMore) {
    }

    public record CommandTransaction(long throughRevision, StoredTransaction transaction) {
    }

    public record StoredResource(String resourceId, String kind,
            int schemaVersion, long byteLength, String digest,
            byte[] bytes) {
    }

    public record ReadMessageBatchRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotNull @Size(min = 1, max = MAX_MESSAGE_READ_BATCH) List<@NotBlank @Size(max = 512) String> resourceIds) {
    }
}
