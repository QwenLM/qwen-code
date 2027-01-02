package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHostedRecoveryRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.ManagedCheckpointHistory;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;

final class JournalCommit {
    private final JournalFencing fencing;
    private final JournalLifecycleAuthorization lifecycleAuthorization;
    private final JournalResourceWrites resourceWrites;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final JdbcManagedToolResultStore toolResults;
    private final JournalEventTransport journalEventTransport;
    private final JdbcManagedExtensionRecordStore extensionRecords;
    private final JdbcManagedActionStore actions;
    private final JournalCheckpointValidation checkpoints;
    private final WakeReplyProjection wakeReplies;

    JournalCommit(JournalFencing fencing,
            JournalLifecycleAuthorization lifecycleAuthorization,
            JournalResourceWrites resourceWrites,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            JdbcManagedToolResultStore toolResults,
            JournalEventTransport journalEventTransport,
            JdbcManagedExtensionRecordStore extensionRecords,
            JdbcManagedActionStore actions) {
        this.fencing = fencing;
        this.lifecycleAuthorization = lifecycleAuthorization;
        this.resourceWrites = resourceWrites;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.toolResults = toolResults;
        this.journalEventTransport = journalEventTransport;
        this.extensionRecords = extensionRecords;
        this.actions = actions;
        this.checkpoints = new JournalCheckpointValidation(jdbc);
        this.wakeReplies = new WakeReplyProjection(jdbc, extensionRecords.sessions());
    }

    CommitReceipt commit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority) {
        return commit(tenantId, sessionId, writerToken, request, authority, Map.of());
    }

    CommitReceipt commit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority,
            Map<String, byte[]> prefetchedExternalBodies) {
        Map<String, byte[]> externalBodies = prefetchedExternalBodies == null
                ? Map.of() : prefetchedExternalBodies;
        return JournalFencing.normalizeDeadlock(
                "Session journal commit transaction was selected as a deadlock victim.",
                () -> doCommit(tenantId, sessionId, writerToken, request, authority, externalBodies));
    }

    private CommitReceipt doCommit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority,
            Map<String, byte[]> prefetchedExternalBodies) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        ValidatedCommit validated = validateCommit(request);
        List<JsonNode> records = ManagedExtensionRecordStore.parseRecords(validated.recordBytes());
        if (HostedCleanupReferences.containsCleanup(records)) {
            fencing.lockPlacementBounded(tenantId);
        }
        // Other ordinary commits queue on their Session before any consistent
        // read, so lifecycle and placement cannot change it mid-commit. Cleanup
        // commits already hold placement; lifecycle authority holds both guards
        // (design 2026-11-03-managed-journal-commit-tenant-guard).
        JdbcHarnessPlacementStore.SessionRoot root = fencing.lockRegisteredRoot(tenantId, sessionId);
        JdbcHarnessPlacementStore.Placement placement = fencing.requirePlacement(root, tenantId, request.workspaceId(),
                sessionId, writerToken, request.writerId());
        boolean activityDiagnostics = ManagedModelDiagnosticProjection.hasActivityDiagnostics(records, validated.resources());
        JournalStoreRows.TransactionRow existing = storeRows.findTransactionByCommand(tenantId,
                sessionId, JournalStoreRows.commandKeyHash(request.operation(),
                        request.commandId()));
        if (existing != null) {
            JournalStoreRows.requireTransactionWorkspace(existing, request.workspaceId());
            // A duplicate is fenced like a first attempt: before #13800 the
            // v2 claim check ran ahead of this lookup.
            if (authority == null) {
                fencing.requireNoLifecycleClaim(tenantId, sessionId);
            }
            return replay(existing, request, validated.recordDigest(),
                    writerToken);
        }
        Admitted admitted = admit(tenantId, sessionId, writerToken, request.workspaceId(), request.writerId(),
                request.writerGeneration(), root, authority);
        return applyAdmitted(tenantId, sessionId, writerToken, request, authority, validated, records,
                placement, admitted.head(), admitted.now(), activityDiagnostics, prefetchedExternalBodies).receipt();
    }

    private record Admitted(JournalStoreRows.HeadRow head, Timestamp now) {
    }

    private record Applied(CommitReceipt receipt, JournalStoreRows.HeadRow head) {
    }

    /** The checks a commit makes after its replay lookup and before its own content. */
    private Admitted admit(String tenantId, String sessionId, String writerToken, String workspaceId,
            String writerId, long writerGeneration, JdbcHarnessPlacementStore.SessionRoot root,
            RuntimeLifecycleAuthority authority) {
        // Physical fencing and migration require stopped writers. Ordinary
        // commits only read storage state and need not block member updates.
        if (authority == null) {
            WorkspaceMigrationAdmission.requirePhysicalOpenForRead(jdbc, tenantId,
                    root != null && root.storageId() != null ? root.storageId()
                            : WorkspaceMigrationAdmission.workspaceStorage(jdbc, tenantId, workspaceId));
        } else {
            fencing.requireSessionStorageOpen(tenantId, workspaceId, sessionId);
        }
        JournalStoreRows.HeadRow head = fencing.requireHeadUnderRoot(root, tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        if (head.activityDiagnostics()) {
            requireActivityReady(tenantId, sessionId);
        }
        Timestamp now = authority == null
                ? fencing.requireNoLifecycleClaimAndNow(tenantId, sessionId)
                : storeRows.databaseNow();
        fencing.requireWriter(head, writerId, writerGeneration, writerToken, now, true);
        return new Admitted(head, now);
    }

    private void requireActivityReady(String tenantId, String sessionId) {
        JsonNode activity = extensionRecords.findActivityStatistics(tenantId, sessionId);
        if (activity == null || !"ready".equals(activity.path("readiness").asText())) {
            throw JournalStoreRows.conflict("managed_activity_rebuilding", "Session diagnostics are being restored before writer admission.");
        }
    }

    /**
     * Commits a Harness may send together. They take no lock beyond the
     * Session root, so one admission serves them all (design
     * 2026-12-21-hosted-journal-commit-batching).
     */
    private static final Set<String> BATCHABLE = Set.of(
            "commitMessage",
            "hostedModelAttempt",
            "hostedBatchPlan",
            "commitHookRecord",
            "commitMcpRecord",
            "applyExtensions.apply.prepared",
            "applyExtensions.apply.committed");
    private static final Set<String> BATCHABLE_DOMAINS = Set.of(
            "hook_registration",
            "hook_execution",
            "mcp_configuration",
            "mcp_operation",
            "config_install");

    List<CommitReceipt> commitBatch(String tenantId, String sessionId, String writerToken,
            List<CommitTransactionRequest> requests, List<Map<String, byte[]>> prefetchedExternalBodies) {
        return JournalFencing.normalizeDeadlock(
                "Session journal commit batch was selected as a deadlock victim.",
                () -> doCommitBatch(tenantId, sessionId, writerToken, requests, prefetchedExternalBodies));
    }

    private List<CommitReceipt> doCommitBatch(String tenantId, String sessionId, String writerToken,
            List<CommitTransactionRequest> requests, List<Map<String, byte[]>> prefetchedExternalBodies) {
        CommitTransactionRequest first = requests.getFirst();
        JournalStoreRows.validateScope(tenantId, first.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, first.workspaceId(), sessionId, writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, null);
        JournalStoreRows.validateStableId(first.writerId(), "writerId", 128);
        List<ValidatedCommit> validated = new ArrayList<>();
        List<List<JsonNode>> records = new ArrayList<>();
        for (var request : requests) {
            if (!BATCHABLE.contains(request.operation()) || !first.workspaceId().equals(request.workspaceId())
                    || !first.writerId().equals(request.writerId())
                    || first.writerGeneration() != request.writerGeneration()) {
                throw JournalStoreRows.invalid("A commit batch carries one writer's batchable commits only.");
            }
            ValidatedCommit commit = validateCommit(request);
            List<JsonNode> parsed = ManagedExtensionRecordStore.parseRecords(commit.recordBytes());
            if (HostedCleanupReferences.containsCleanup(parsed) || hasUnbatchableEvent(parsed)) {
                throw JournalStoreRows.invalid("A cleanup, activation, input or unbatchable domain commit cannot join a commit batch.");
            }
            validated.add(commit);
            records.add(parsed);
        }
        JdbcHarnessPlacementStore.SessionRoot root = fencing.lockRegisteredRoot(tenantId, sessionId);
        JdbcHarnessPlacementStore.Placement placement = fencing.requirePlacement(root, tenantId, first.workspaceId(),
                sessionId, writerToken, first.writerId());
        List<CommitReceipt> receipts = new ArrayList<>();
        JournalStoreRows.TransactionRow existing = storeRows.findTransactionByCommand(tenantId, sessionId,
                JournalStoreRows.commandKeyHash(first.operation(), first.commandId()));
        if (existing != null) {
            // The batch landed before and its reply was lost: every commit of it is stored.
            fencing.requireNoLifecycleClaim(tenantId, sessionId);
            for (int i = 0; i < requests.size(); i++) {
                var request = requests.get(i);
                var stored = i == 0 ? existing : storeRows.findTransactionByCommand(tenantId, sessionId,
                        JournalStoreRows.commandKeyHash(request.operation(), request.commandId()));
                if (stored == null) {
                    throw partlyStored();
                }
                JournalStoreRows.requireTransactionWorkspace(stored, request.workspaceId());
                receipts.add(replay(stored, request, validated.get(i).recordDigest(), writerToken));
            }
            return receipts;
        }
        Admitted admitted = admit(tenantId, sessionId, writerToken, first.workspaceId(), first.writerId(),
                first.writerGeneration(), root, null);
        JournalStoreRows.HeadRow head = admitted.head();
        boolean activityReady = head.activityDiagnostics();
        for (int i = 0; i < requests.size(); i++) {
            var request = requests.get(i);
            if (i > 0) {
                if (storeRows.findTransactionByCommand(tenantId, sessionId,
                        JournalStoreRows.commandKeyHash(request.operation(), request.commandId())) != null) {
                    throw partlyStored();
                }
                // The batch made the Session's first diagnostics: a commit
                // sent alone after it would check the statistics are ready.
                if (head.activityDiagnostics() && !activityReady) {
                    requireActivityReady(tenantId, sessionId);
                    activityReady = true;
                }
            }
            boolean activityDiagnostics = ManagedModelDiagnosticProjection.hasActivityDiagnostics(records.get(i),
                    validated.get(i).resources());
            Applied applied = applyAdmitted(tenantId, sessionId, writerToken, request, null, validated.get(i),
                    records.get(i), placement, head, admitted.now(), activityDiagnostics, prefetchedExternalBodies.get(i));
            receipts.add(applied.receipt());
            head = applied.head();
        }
        return receipts;
    }

    private static boolean hasUnbatchableEvent(List<JsonNode> records) {
        return records.stream().anyMatch(record -> {
            if (record == null) {
                return false;
            }
            JsonNode event = record.path("managedSession");
            String kind = event.path("kind").asText();
            if ("activation.changed".equals(kind)
                    || "input.accepted".equals(kind)
                    || "wake.requested".equals(kind)) {
                return true;
            }
            if ("domain.committed".equals(kind)) {
                return !BATCHABLE_DOMAINS.contains(event.path("payload").path("domain").asText());
            }
            return false;
        });
    }

    private static ManagedAgentException partlyStored() {
        return JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_IDEMPOTENCY_CONFLICT,
                "Only part of this commit batch is stored.");
    }

    private Applied applyAdmitted(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority, ValidatedCommit validated,
            List<JsonNode> records, JdbcHarnessPlacementStore.Placement placement, JournalStoreRows.HeadRow head,
            Timestamp now, boolean activityDiagnostics, Map<String, byte[]> prefetchedExternalBodies) {
        validateHead(head, request);
        long revision = JournalStoreRows.increment(head.journalRevision(),
                "journal revision");
        var heldResources = resourceWrites.commitResources(tenantId, sessionId, request, revision,
                now, validated.resources());
        Set<String> declaredResources = new HashSet<>();
        for (var resource : request.resources() == null ? List.<CommitResource>of() : request.resources()) {
            declaredResources.add(resource.resourceId());
        }
        var resourceCache = new HashMap<String, StoredResource>();
        var hostedReferences = new HashMap<String, JsonNode>();
        Function<String, StoredResource> reader = resourceId -> resourceCache.computeIfAbsent(resourceId,
                id -> {
                    StoredResource resolved = storeRows.storedResource(tenantId, request.workspaceId(), sessionId, id,
                            heldResources.get(id));
                    if (resolved.bytes() == null) {
                        byte[] cached = prefetchedExternalBodies.get(id);
                        if (cached != null && cached.length == resolved.byteLength()
                                && JournalStoreRows.sha256(cached).equals(resolved.digest())) {
                            return new StoredResource(resolved.resourceId(), resolved.kind(),
                                    resolved.schemaVersion(), resolved.byteLength(),
                                    resolved.digest(), cached);
                        }
                    }
                    return resolved;
                });
        ManagedHostedRecoveryRecords.HistoricalResources closureReader = new ManagedHostedRecoveryRecords.HistoricalResources() {
            @Override
            public StoredResource apply(String resourceId) {
                if (!declaredResources.contains(resourceId)) {
                    throw JournalStoreRows.invalid("Hosted nested reference is absent from the transaction census.");
                }
                return reader.apply(resourceId);
            }

            @Override
            public void checkpointHistory(JsonNode ref) {
                checkpoints.validateCheckpointHistory(ref, tenantId, request.workspaceId(), sessionId,
                        head.journalRevision(), declaredResources, reader);
            }
        };
        for (var resource : request.resources() == null ? List.<CommitResource>of() : request.resources()) {
            if (ManagedCheckpointHistory.KIND.equals(resource.kind())) {
                ObjectNode ref = JournalStoreRows.JSON.valueToTree(resource);
                ref.remove("bytesBase64");
                closureReader.checkpointHistory(ref);
            } else if ("managed-checkpoint".equals(resource.kind())) {
                checkpoints.validatePagedCheckpoint(closureReader.apply(resource.resourceId()), tenantId, request.workspaceId(), sessionId, closureReader);
            }
            if (ManagedHostedRecoveryRecords.KINDS.contains(resource.kind()) || "managed-action-options".equals(resource.kind())) {
                ManagedHostedRecoveryRecords.validateResource(closureReader.apply(resource.resourceId()), tenantId,
                        request.workspaceId(), sessionId, closureReader, hostedReferences);
            }
            if (ManagedModelDiagnostics.KINDS.contains(resource.kind())) {
                ManagedModelDiagnosticProjection.validateResource(closureReader.apply(resource.resourceId()));
            }
            if (ManagedActivityDiagnostics.KIND.equals(resource.kind())) {
                StoredResource evidence = closureReader.apply(resource.resourceId());
                JdbcManagedExtensionRecordStore.require(evidence.schemaVersion() == 1 && evidence.byteLength() <= 65_536,
                        "Invalid execution diagnostic resource.");
                ManagedActivityDiagnostics.requireEvidence(
                        JdbcManagedExtensionRecordStore.readBody(evidence));
            }
        }
        List<JsonNode> diagnosticEvents = new ArrayList<>();
        boolean wakeInput = false;
        for (JsonNode record : records) {
            if (record != null && record.has("managedSession")) {
                JsonNode event = record.get("managedSession");
                if (event.isObject() && event.has("kind")) {
                    diagnosticEvents.add(event);
                }
                wakeInput |= JdbcWakeRecoveryStore.isWakeInput(event);
                ManagedHostedRecoveryRecords.validateEvent(
                        event.path("kind").asText(),
                        event.path("payload"),
                        tenantId,
                        request.workspaceId(),
                        sessionId,
                        closureReader,
                        hostedReferences);
                if ("hosted.cleanup".equals(event.path("kind").asText())) {
                    HostedCleanupReferences.apply(jdbc, tenantId, request.workspaceId(), sessionId,
                            event.path("payload"), reader, revision, now.getTime());
                }
            }
        }
        lifecycleAuthorization.authorizeNewLifecycleDispatch(tenantId, sessionId, authority,
                validated.recordBytes(), reader);
        JdbcManagedExtensionRecordStore.require(ManagedActivityDiagnostics.matchesCommit(diagnosticEvents,
                request.operation(), request.commandId(), request.contentDigest()), "Execution diagnostic commit digest conflicts.");
        if (authority == null && head.operationId() != null) {
            extensionRecords.requireLifecycleSettlement(tenantId, sessionId, validated.recordBytes(),
                    reader);
        }
        var applied = extensionRecords.apply(tenantId, request.workspaceId(), sessionId,
                request.firstSequence(), request.eventCount(),
                validated.recordBytes(), records, reader, now.getTime());
        var receiptEvents = applied.receipts();
        if (actions != null) {
            actions.apply(
                    tenantId,
                    request.workspaceId(),
                    sessionId, request.firstSequence(), request.eventCount(),
                    records,
                    reader, hostedReferences);
        }
        ActivationLeaseRows.CommitMetadata activationMetadata =
                ActivationLeaseRows.extractCommitMetadata(request.operation(), records);
        jdbc.update("INSERT INTO ma_session_journal_tx"
                        + " (tenant_id, workspace_id, session_id,"
                        + " journal_revision, command_ref,"
                        + " transaction_id, operation, command_id,"
                        + " content_digest, first_sequence, last_sequence,"
                        + " event_count, events_digest,"
                        + " previous_commit_digest, commit_digest,"
                        + " writer_generation, writer_id,"
                        + " writer_token_hash, activation_epoch,"
                        + " latest_checkpoint_resource_id,"
                        + " record_encoding, record_bytes, byte_length,"
                        + " record_digest, activation_id, activation_event_epoch,"
                        + " activation_worker_id, activation_initial_renewal_seq,"
                        + " activation_initial_expires_at, gmt_create) VALUES (?, ?, ?, ?,"
                        + " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                        + " ?,"
                        + " 'identity', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tenantId, request.workspaceId(), sessionId, revision,
                ManagedSchemaKeys.identity(JournalStoreRows.commandKeyHash(request.operation(), request.commandId())),
                request.transactionId(), request.operation(),
                request.commandId(), request.contentDigest(),
                request.firstSequence(), request.lastSequence(),
                request.eventCount(), request.eventsDigest(),
                request.previousCommitDigest(), request.commitDigest(),
                request.writerGeneration(), request.writerId(),
                JournalFencing.tokenHash(writerToken), request.activationEpoch(),
                request.latestCheckpointResourceId(),
                validated.recordBytes(), validated.recordBytes().length,
                validated.recordDigest(),
                activationMetadata == null ? null : activationMetadata.activationId(),
                activationMetadata == null ? null : activationMetadata.eventEpoch(),
                activationMetadata == null ? null : activationMetadata.workerId(),
                activationMetadata == null ? null : activationMetadata.initialRenewalSeq(),
                activationMetadata == null ? null : activationMetadata.initialExpiresAt(),
                now.getTime());
        var activation = JournalStoreRows.activationChange(
                applied.lastActivation());
        if (placement != null && "QUIESCING".equals(placement.state()) && activation != null
                && "active".equals(activation.phase())
                && (!"active".equals(head.activationPhase()) || !Objects.equals(activation.id(), head.activationId())
                        || !Objects.equals(activation.epoch(), head.activationEventEpoch()))) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_quiescing");
        }
        // Never certify a skewed activation projection as current.
        Long activationHeadRevision = head.activationHeadRevision();
        if (activation != null || (activationHeadRevision != null
                && activationHeadRevision == head.journalRevision())) {
            activationHeadRevision = revision;
        }
        jdbc.update("UPDATE ma_session_head SET"
                        + " journal_revision = ?, committed_sequence = ?,"
                        + " is_wake_pending = is_wake_pending OR ?,"
                        + " wake_head_revision = CASE WHEN wake_head_revision = ? THEN ? ELSE wake_head_revision END,"
                        + " cleanup_head_revision = CASE WHEN cleanup_head_revision = ? THEN ? ELSE cleanup_head_revision END,"
                        + " last_commit_digest = ?, activation_epoch = ?,"
                        + " latest_checkpoint_resource_id = COALESCE(?,"
                        + " latest_checkpoint_resource_id),"
                        + " activation_id = ?, activation_phase = ?,"
                        + " activation_event_epoch = ?,"
                        + " activation_expires_at = ?,"
                        + " activation_head_revision = ?, has_activity_diagnostics = has_activity_diagnostics OR ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND"
                        + " harness_session_id = ?",
                revision, request.lastSequence(),
                wakeInput,
                head.journalRevision(), revision, head.journalRevision(), revision, request.commitDigest(),
                request.activationEpoch(),
                request.latestCheckpointResourceId(),
                activation == null ? head.activationId()
                        : activation.id(),
                activation == null ? head.activationPhase()
                        : activation.phase(),
                activation == null ? head.activationEventEpoch()
                        : Long.valueOf(activation.epoch()),
                activation == null ? head.activationExpiresAt()
                        : activation.expiresAt(),
                activationHeadRevision, activityDiagnostics, now.getTime(), tenantId, sessionId);
        if (toolResults != null) {
            toolResults.captureEvents(tenantId, request.workspaceId(), sessionId, revision, receiptEvents);
        }
        JdbcManagedUserMessageStore.capture(jdbc, tenantId, sessionId, applied.records());
        wakeReplies.apply(tenantId, sessionId, records, reader);
        publishJournalAfterCommit(validated.recordBytes());
        var next = new JournalStoreRows.HeadRow(head.tenantId(), head.workspaceId(), head.sessionId(), head.state(),
                head.activityDiagnostics() || activityDiagnostics, head.writerGeneration(), head.writerId(),
                head.writerLeaseUntil(), head.leaseTokenHash(), revision, request.lastSequence(),
                request.commitDigest(), request.activationEpoch(),
                request.latestCheckpointResourceId() == null ? head.latestCheckpointResourceId()
                        : request.latestCheckpointResourceId(),
                head.compactedThroughRevision(), head.packedThroughRevision(), head.recoveryStatus(),
                head.recoveryDetailCode(),
                activation == null ? head.activationId() : activation.id(),
                activation == null ? head.activationPhase() : activation.phase(),
                activation == null ? head.activationEventEpoch() : Long.valueOf(activation.epoch()),
                activation == null ? head.activationExpiresAt() : activation.expiresAt(),
                activationHeadRevision, head.wakeSealRevision(), head.operationId(), head.headKind(), head.phase(),
                head.writerBootEpoch(), head.writerBootLeaseUntil());
        return new Applied(new CommitReceipt(revision, request.transactionId(),
                request.commandId(), request.operation(),
                request.firstSequence(), request.lastSequence(),
                request.lastSequence(), request.commitDigest(), false), next);
    }

    // The authoritative-journal wire (design 2026-10-04-managed-agent-event-transport,
    // MQ2b): hands the committed journal record to the transport only after the
    // transaction is durable, and never from a replayed commit (those return
    // before this point). A no-op when no transport is enabled.
    void publishJournalAfterCommit(byte[] recordBytes) {
        JournalEventTransport transport = journalEventTransport;
        if (transport == null) {
            return;
        }
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            transport.publishCommitted(recordBytes);
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        transport.publishCommitted(recordBytes);
                    }
                });
    }

    static ValidatedCommit validateCommit(
            CommitTransactionRequest request) {
        JournalStoreRows.validateStableId(request.transactionId(), "transactionId", 128);
        JournalStoreRows.validateText(request.operation(), "operation", JournalStoreRows.MAX_TEXT_BYTES);
        JournalStoreRows.validateStableId(request.commandId(), "commandId", 128);
        // Encode the command reference at admission, before any lock or INSERT,
        // so an over-budget operation/commandId is a named 400 here rather than
        // a raw overflow on the commit or replay path.
        JournalStoreRows.commandKeyHash(request.operation(), request.commandId());
        JournalStoreRows.validateDigest(request.contentDigest(), "contentDigest", false);
        JournalStoreRows.validateDigest(request.eventsDigest(), "eventsDigest", true);
        JournalStoreRows.validateDigest(request.previousCommitDigest(),
                "previousCommitDigest", true);
        JournalStoreRows.validateDigest(request.commitDigest(), "commitDigest", true);
        JournalStoreRows.validateDigest(request.recordDigest(), "recordDigest", false);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateCounter(request.expectedJournalRevision(),
                "expectedJournalRevision", 0);
        JournalStoreRows.validateCounter(request.expectedCommittedSequence(),
                "expectedCommittedSequence", 0);
        JournalStoreRows.validateCounter(request.firstSequence(), "firstSequence", 0);
        JournalStoreRows.validateCounter(request.lastSequence(), "lastSequence", 0);
        JournalStoreRows.validateCounter(request.activationEpoch(), "activationEpoch", 0);
        if (request.latestCheckpointResourceId() != null) {
            JournalStoreRows.validateStableId(request.latestCheckpointResourceId(),
                    "latestCheckpointResourceId");
        }
        if (request.eventCount() < 0
                || request.eventCount()
                        > ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS
                || request.recordCount() < 1
                || request.recordCount()
                        > ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS
                                + 1) {
            throw JournalStoreRows.invalid("eventCount or recordCount is outside its bound.");
        }
        byte[] recordBytes = JournalStoreRows.decodeBase64(request.recordBytesBase64(),
                ManagedSessionStoreModels.MAX_TRANSACTION_BYTES,
                "recordBytesBase64");
        if (!JournalStoreRows.sha256(recordBytes).equals(request.recordDigest())) {
            throw JournalStoreRows.invalid("recordDigest does not match recordBytesBase64.");
        }
        JournalStoreRows.validateUtf8JsonLines(recordBytes, request.recordCount());
        if ("session.create".equals(request.operation())) {
            if (request.eventCount() != 0 || request.firstSequence() != 0
                    || request.lastSequence() != 0
                    || request.recordCount() != 2
                    || request.eventsDigest() != null
                    || request.previousCommitDigest() != null
                    || request.commitDigest() != null
                    || request.latestCheckpointResourceId() != null) {
                throw JournalStoreRows.invalid("The session.create transaction must use"
                        + " sequence zero and no commit digest chain.");
            }
        } else {
            if (request.eventCount() < 1
                    || request.firstSequence() < 1
                    || request.lastSequence() < request.firstSequence()
                    || request.lastSequence() - request.firstSequence() + 1
                            != request.eventCount()
                    || request.eventsDigest() == null
                    || request.commitDigest() == null
                    || request.recordCount() != request.eventCount() + 1) {
                throw JournalStoreRows.invalid("The transaction event range or record count"
                        + " is invalid.");
            }
        }
        List<JournalResourceWrites.ValidatedResource> resources = new ArrayList<>();
        long inlineBytes = 0;
        List<CommitResource> requestedResources = request.resources() == null
                ? List.of() : request.resources();
        if (requestedResources.size()
                > ManagedSessionStoreModels.MAX_RESOURCES_PER_TRANSACTION) {
            throw JournalStoreRows.invalid("resources exceeds its item limit.");
        }
        for (CommitResource resource : requestedResources) {
            if (resource == null) {
                throw JournalStoreRows.invalid("resources must not contain null entries.");
            }
            JournalStoreRows.validateStableId(resource.resourceId(), "resourceId", 256);
            JournalStoreRows.validateStableId(resource.kind(), "resource kind");
            if (ManagedNativeJournalSnapshots.isSnapshotKind(resource.kind())
                    || ManagedNativeJournalSnapshots.isSnapshotId(resource.resourceId())) {
                throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
            }
            JournalStoreRows.validateDigest(resource.digest(), "resource digest", false);
            if (resource.schemaVersion() < 1 || resource.byteLength() < 0) {
                throw JournalStoreRows.invalid("Resource version or length is invalid.");
            }
            int maxResourceBytes = ManagedSessionStoreModels.inlineResourceBytes(resource.kind());
            // Over-cap bodies must arrive as external references (bytesBase64 null);
            // admission of the referenced allocation happens in commitResources against
            // the finalized ma_resource row, never from this static validation.
            if (resource.byteLength() > maxResourceBytes && resource.bytesBase64() != null) {
                throw new ManagedAgentException(501,
                        ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                        "Resources larger than " + (maxResourceBytes / 1024) + " KiB require the disabled"
                                + " OSS storage path.");
            }
            byte[] bytes = resource.bytesBase64() == null ? null
                    : JournalStoreRows.decodeBase64(resource.bytesBase64(),
                            maxResourceBytes,
                            "resource bytesBase64");
            if (bytes != null && (bytes.length != resource.byteLength()
                    || !JournalStoreRows.sha256(bytes).equals(resource.digest()))) {
                throw JournalStoreRows.invalid("Resource bytes do not match their length or"
                        + " digest.");
            }
            if (bytes != null) {
                inlineBytes += bytes.length;
                if (inlineBytes
                        > ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES) {
                    throw JournalStoreRows.payloadTooLarge("Inline resources exceed their"
                            + " transaction byte limit.");
                }
            }
            resources.add(new JournalResourceWrites.ValidatedResource(resource, bytes));
        }
        if (request.latestCheckpointResourceId() != null
                && resources.stream().map(JournalResourceWrites.ValidatedResource::resource)
                        .noneMatch(resource -> request
                                .latestCheckpointResourceId()
                                .equals(resource.resourceId())
                                && "managed-checkpoint"
                                        .equals(resource.kind()))) {
            throw JournalStoreRows.invalid("latestCheckpointResourceId must identify a"
                    + " managed-checkpoint resource in this transaction.");
        }
        return new ValidatedCommit(recordBytes, request.recordDigest(),
                resources);
    }

    void validateHead(JournalStoreRows.HeadRow head,
            CommitTransactionRequest request) {
        if (request.expectedJournalRevision() != head.journalRevision()
                || request.expectedCommittedSequence()
                        != head.committedSequence()
                || !Objects.equals(request.previousCommitDigest(),
                        head.lastCommitDigest())) {
            throw JournalStoreRows.conflict("managed_session_head_conflict",
                    "The Managed Session head changed; reload before"
                            + " retrying.");
        }
        if (request.activationEpoch() < head.activationEpoch()) {
            throw JournalStoreRows.conflict("managed_session_activation_conflict",
                    "The activation epoch is stale.");
        }
        if (!"READY".equals(head.recoveryStatus())) {
            throw JournalStoreRows.conflict("managed_session_recovery_blocked",
                    "The Managed Session is blocked from new commits.");
        }
        if ("session.create".equals(request.operation())) {
            if (head.journalRevision() != 0
                    || head.committedSequence() != 0) {
                throw JournalStoreRows.conflict("managed_session_head_conflict",
                        "The Managed Session genesis is already committed.");
            }
        } else if (head.journalRevision() == 0
                || request.firstSequence()
                        != JournalStoreRows.increment(head.committedSequence(),
                                "committed sequence")) {
            throw JournalStoreRows.conflict("managed_session_head_conflict",
                    "The transaction does not extend the committed"
                            + " sequence.");
        }
    }

    CommitReceipt replay(JournalStoreRows.TransactionRow existing,
            CommitTransactionRequest request, String recordDigest,
            String writerToken) {
        if (!existing.operation().equals(request.operation())
                || !existing.commandId().equals(request.commandId())
                || !existing.transactionId()
                        .equals(request.transactionId())
                || !existing.contentDigest().equals(request.contentDigest())
                || !existing.recordDigest().equals(recordDigest)
                || existing.firstSequence() != request.firstSequence()
                || existing.lastSequence() != request.lastSequence()
                || existing.eventCount() != request.eventCount()
                || !Objects.equals(existing.eventsDigest(),
                        request.eventsDigest())
                || !Objects.equals(existing.previousCommitDigest(),
                        request.previousCommitDigest())
                || existing.writerGeneration()
                        != request.writerGeneration()
                || !existing.writerId().equals(request.writerId())
                || !JournalFencing.secureEquals(existing.writerTokenHash(),
                        JournalFencing.tokenHash(writerToken))
                || existing.activationEpoch() != request.activationEpoch()
                || !Objects.equals(existing.latestCheckpointResourceId(),
                        request.latestCheckpointResourceId())
                || !Objects.equals(existing.commitDigest(),
                        request.commitDigest())) {
            throw JournalStoreRows.conflict(
                    ManagedSessionStoreModels.ERROR_IDEMPOTENCY_CONFLICT,
                    "The command key was reused with different content.");
        }
        return new CommitReceipt(existing.journalRevision(),
                existing.transactionId(), existing.commandId(),
                existing.operation(), existing.firstSequence(),
                existing.lastSequence(), existing.lastSequence(),
                existing.commitDigest(), true);
    }

    record ValidatedCommit(byte[] recordBytes, String recordDigest,
            List<JournalResourceWrites.ValidatedResource> resources) {
    }
}
