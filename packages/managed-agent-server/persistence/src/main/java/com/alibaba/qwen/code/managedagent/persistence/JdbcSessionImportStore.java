package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.SELECT_COLUMNS;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.claimSuperseded;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.importNotFound;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.mapRow;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.operationRefBytes;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.parseObjectNode;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.truncateChars;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.truncateTitle;
import static com.alibaba.qwen.code.managedagent.persistence.SessionImportRows.writeJson;

/** Durable JDBC store for cloud-native JSONL Session imports backed by {@code ma_operation}. */
@Repository
public class JdbcSessionImportStore implements SessionImportStore {
    private static final String TARGET_KIND = "SESSION_IMPORT";
    private static final String DUE_IMPORT_PREDICATE = "operation_kind = 'SESSION_IMPORT'"
            + " AND state IN ('PENDING', 'RUNNING')"
            + " AND phase IN ('QUEUED', 'INDEXING', 'INGESTING_PUBLIC', 'INGESTING_JOURNAL', 'FINALIZING')"
            + " AND (claim_until IS NULL OR claim_until <= ?)"
            + " AND available_at <= ?";
    private static final Set<Phase> WORKER_PHASES = Set.of(
            Phase.INDEXING, Phase.INGESTING_PUBLIC, Phase.INGESTING_JOURNAL, Phase.FINALIZING);

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final TransactionTemplate initiateTransactions;
    private final ObjectMapper json;
    private final SessionImportPublicBatchWriter batchWriter;
    private final int maxAttempts;

    @Autowired
    public JdbcSessionImportStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<ToolPublicationObjectStore> objects,
            ObjectProvider<ManagedAgentSettings> settings) {
        this(jdbc, transactionManager, json,
                objects == null ? null : objects.getIfAvailable(),
                settings == null ? null : settings.getIfAvailable());
    }

    public JdbcSessionImportStore(
            JdbcTemplate jdbc,
            PlatformTransactionManager transactionManager,
            ObjectMapper json,
            @Nullable ToolPublicationObjectStore objects,
            @Nullable ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(transactionManager);
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.initiateTransactions = new TransactionTemplate(transactionManager);
        this.initiateTransactions.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.json = json;
        this.batchWriter = new SessionImportPublicBatchWriter(jdbc, transactionManager, json, objects, settings);
        this.maxAttempts = settings == null || settings.getSessionImport() == null
                ? 3 : Math.max(1, settings.getSessionImport().getMaxAttempts());
    }

    @Override
    public InitiateAdmission initiate(InitiateCommand command) {
        return initiateTransactions.execute(status -> initiateLocked(command));
    }

    private InitiateAdmission initiateLocked(InitiateCommand command) {
        // Serialize per-tenant admission on the durable tenant guard under READ COMMITTED
        // so concurrent initiates avoid InnoDB RR gap-lock deadlocks and enforce caps on H2.
        JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(
                jdbc, command.tenantId(), JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));

        byte[] actorKey = ManagedWorkspaceRegistry.actorKey(command.tenantId(), command.actorId());
        String actorScope = ManagedReceipts.actorScope(actorKey);
        ManagedReceipts.Receipt existing = ManagedReceipts.find(
                jdbc, ReceiptNamespace.SESSION_IMPORT, command.tenantId(),
                ReceiptScope.ACTOR, actorScope, command.idempotencyKey(), false);
        if (existing != null) {
            if (!command.requestDigest().equals(existing.requestDigest())) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "Idempotency-Key was already used with a different Session import request.");
            }
            ObjectNode receiptResult = parseObjectNode(json, existing.resultJson());
            String existingId = receiptResult.path("importId").asText("");
            ImportRecord record = findByIdInternal(command.tenantId(), existingId)
                    .orElseThrow(SessionImportRows::importNotFound);
            return new InitiateAdmission(record, true);
        }

        Integer activeCount = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND operation_kind = 'SESSION_IMPORT'"
                        + " AND state IN ('PENDING', 'RUNNING')",
                Integer.class, command.tenantId());
        if ((activeCount == null ? 0 : activeCount) >= command.maxConcurrentPerTenant()) {
            throw new ManagedAgentException(429, "session_import_concurrency_limit",
                    "Too many concurrent Session imports are active for this tenant.");
        }

        long now = databaseNow();
        ObjectNode initialResult = json.createObjectNode();
        initialResult.put("phase", Phase.AWAITING_UPLOAD.name());
        initialResult.put("stagingCleaned", false);
        byte[] opRef = operationRefBytes(command.tenantId(), command.importId());
        String receiptJson = writeJson(json, Map.of("importId", command.importId()));
        try {
            ManagedReceipts.insert(
                    jdbc, ReceiptNamespace.SESSION_IMPORT, command.tenantId(),
                    ReceiptScope.ACTOR, actorScope, command.idempotencyKey(),
                    command.requestDigest(), "initiateSessionImport", actorKey,
                    null, null, "ADMITTED", null, command.workspaceId() != null, receiptJson, now);
        } catch (DuplicateKeyException race) {
            ManagedReceipts.Receipt raced = ManagedReceipts.find(
                    jdbc, ReceiptNamespace.SESSION_IMPORT, command.tenantId(),
                    ReceiptScope.ACTOR, actorScope, command.idempotencyKey(), false);
            if (raced != null && command.requestDigest().equals(raced.requestDigest())) {
                String racedId = parseObjectNode(json, raced.resultJson()).path("importId").asText("");
                return new InitiateAdmission(
                        findByIdInternal(command.tenantId(), racedId)
                                .orElseThrow(SessionImportRows::importNotFound),
                        true);
            }
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "Idempotency-Key was already used with a different Session import request.", race);
        }

        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id,"
                        + " operation_kind, tenant_id, workspace_id, target_kind, target_id,"
                        + " actor_id, idempotency_key, idempotency_digest, request_digest,"
                        + " actor_digest, request_json, result_json, state, phase, delivery_state,"
                        + " claim_generation, available_at, attempt_count, deadline,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, 'TENANT', ?, ?, 'SESSION_IMPORT', ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                        + " ?, ?, 'PENDING', 'AWAITING_UPLOAD', 'AWAITING_UPLOAD', 0, 0, 0, ?, ?, ?)",
                opRef,
                ManagedSchemaKeys.identity(command.tenantId()),
                command.importId(),
                command.tenantId(),
                command.workspaceId(),
                TARGET_KIND,
                ManagedSchemaKeys.identity(command.importId()),
                command.actorId(),
                command.idempotencyKey(),
                ManagedSchemaKeys.key(command.idempotencyKey()),
                command.requestDigest(),
                "sha256:" + DigestUtils.sha256Hex(command.actorId()),
                command.requestJson(),
                writeJson(json, initialResult),
                command.deadline(),
                now,
                now);

        ImportRecord created = findByIdInternal(command.tenantId(), command.importId())
                .orElseThrow(() -> new IllegalStateException("Inserted Session import row is missing."));
        return new InitiateAdmission(created, false);
    }

    @Override
    public Optional<ImportRecord> findForActor(String tenantId, String actorId, String importId) {
        if (StringUtils.isBlank(tenantId) || StringUtils.isBlank(actorId) || StringUtils.isBlank(importId)) {
            return Optional.empty();
        }
        return findByIdInternal(tenantId, importId)
                .filter(record -> actorId.equals(record.actorId()));
    }

    @Override
    public Optional<ImportRecord> findById(String tenantId, String importId) {
        if (StringUtils.isBlank(tenantId) || StringUtils.isBlank(importId)) {
            return Optional.empty();
        }
        return findByIdInternal(tenantId, importId);
    }

    @Override
    public StartAdmission startImport(String tenantId, String actorId, String importId, StartSessionSpec spec) {
        StartAdmission admission = transactions.execute(
                status -> startImportLocked(tenantId, actorId, importId, spec));
        if (admission == null) {
            throw new ManagedAgentException(410, "session_import_expired",
                    "Session import upload window has expired.");
        }
        return admission;
    }

    @Nullable
    private StartAdmission startImportLocked(String tenantId, String actorId, String importId,
            StartSessionSpec spec) {
        ImportRecord current = lockOperationForUpdate(tenantId, importId);
        if (!actorId.equals(current.actorId())) {
            throw importNotFound();
        }
        ObjectNode resultNode = parseObjectNode(json, current.resultJson());
        if (current.phase() == Phase.EXPIRED) {
            return null;
        }
        if (current.phase() != Phase.AWAITING_UPLOAD) {
            String recordedDigest = resultNode.path("startRequestDigest").asText(null);
            if (recordedDigest != null && recordedDigest.equals(spec.startRequestDigest())
                    && current.phase() != Phase.CANCELLED) {
                return new StartAdmission(current, true);
            }
            if (recordedDigest != null && !recordedDigest.equals(spec.startRequestDigest())) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "Session import was already started with different parameters.");
            }
            throw new ManagedAgentException(409, "session_import_not_awaiting_upload",
                    "Session import cannot be started from phase " + current.phase().wireValue() + ".");
        }
        long now = databaseNow();
        if (current.deadline() != null && current.deadline() <= now) {
            resultNode.put("phase", Phase.EXPIRED.name());
            jdbc.update(
                    "UPDATE ma_operation SET state = 'EXPIRED', phase = 'EXPIRED', delivery_state = 'EXPIRED',"
                            + " claim_owner = NULL, claim_until = NULL,"
                            + " result_json = ?, completed_at = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                    writeJson(json, resultNode), now, now, operationRefBytes(tenantId, importId));
            return null;
        }

        if (!jdbc.queryForList(
                "SELECT tenant_id FROM ma_session WHERE session_id = ? LIMIT 1",
                String.class, spec.sessionId()).isEmpty()) {
            throw new ManagedAgentException(409, "session_id_conflict", "The Session ID is already in use.");
        }

        ContextBinding binding = spec.workspaceBinding();
        if (binding != null) {
            WorkspaceMigrationAdmission.requireOpen(jdbc, tenantId, binding.getStorageId());
        }
        try {
            jdbc.update(
                    "INSERT INTO ma_session (tenant_id, session_id, agent_id, agent_revision,"
                            + " agent_definition_digest, title, status, gmt_create, gmt_modified,"
                            + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                            + " context_config_ref, context_revision, workspace_config_ref,"
                            + " workspace_policy_ref, tool_profile, creator_actor_key, owner_actor_key,"
                            + " owner_only, approval_mode, model_id, model_revision,"
                            + " model_config_digest, model_config_key_id, model_config_ciphertext,"
                            + " reasoning_effort, is_model_config_reasoning)"
                            + " VALUES (?, ?, ?, ?, ?, ?, 'IMPORTING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                            + " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    tenantId,
                    spec.sessionId(),
                    spec.agentId(),
                    spec.agentRevision(),
                    spec.agentDefinitionDigest(),
                    truncateTitle(spec.title()),
                    now,
                    now,
                    binding == null ? null : binding.getWorkspaceId(),
                    binding == null ? null : binding.getWorkspaceGeneration(),
                    binding == null ? null : binding.getStorageId(),
                    binding == null ? null : binding.getCwdRelative(),
                    binding == null ? null : binding.getContextConfigRef(),
                    binding == null ? null : binding.getContextRevision(),
                    binding == null ? null : spec.workspaceConfigRef(),
                    binding == null ? null : spec.workspacePolicyRef(),
                    binding == null ? null : spec.toolProfile(),
                    spec.creatorActorKey(),
                    spec.ownerActorKey(),
                    spec.ownerOnly() ? 1 : 0,
                    StringUtils.isBlank(spec.approvalMode()) ? "yolo" : spec.approvalMode(),
                    spec.modelId(),
                    spec.modelId() == null ? 0L : 1L,
                    spec.modelConfigDigest(),
                    spec.modelConfigKeyId(),
                    spec.modelConfigCiphertext(),
                    spec.reasoningEffort(),
                    spec.modelConfigReasoningEffort() ? 1 : 0);
        } catch (DuplicateKeyException duplicate) {
            throw new ManagedAgentException(409, "session_id_conflict",
                    "The Session ID is already in use.", duplicate);
        }

        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, ?)",
                tenantId, spec.sessionId(), now);

        if (binding != null) {
            byte[] creationActorKey = ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
            String creationKey = "session-import:"
                    + (importId.length() <= 113 ? importId : ManagedSchemaKeys.key(importId));
            ManagedReceipts.insertCreation(
                    jdbc, tenantId, creationActorKey, creationKey,
                    spec.startRequestDigest(), spec.sessionId(), null, now);
        }

        resultNode.put("phase", Phase.QUEUED.name());
        resultNode.put("nextPublicBatchIndex", 0);
        resultNode.put("lastPublicSequence", 0L);
        resultNode.put("nextHotRecordIndex", 0);
        resultNode.put("journalRevision", 0L);
        resultNode.put("processedBytes", 0L);
        resultNode.put("totalBytes", spec.actualBytes());
        resultNode.put("importedTurns", 0);
        resultNode.put("importedMessages", 0L);
        resultNode.put("startRequestDigest", spec.startRequestDigest());
        if (spec.sourceSha256() != null) {
            resultNode.put("sourceSha256", spec.sourceSha256());
        }

        jdbc.update(
                "UPDATE ma_operation SET session_id = ?, workspace_id = ?, state = 'PENDING',"
                        + " phase = 'QUEUED', delivery_state = 'QUEUED', available_at = ?,"
                        + " result_json = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                spec.sessionId(),
                binding == null ? current.workspaceId() : binding.getWorkspaceId(),
                now,
                writeJson(json, resultNode),
                now,
                operationRefBytes(tenantId, importId));

        return new StartAdmission(
                findByIdInternal(tenantId, importId)
                        .orElseThrow(() -> new IllegalStateException("Started Session import row is missing.")),
                false);
    }

    @Override
    public List<ClaimedImport> claimDueImports(String claimOwner, long leaseDurationMs, int limit) {
        if (StringUtils.isBlank(claimOwner) || leaseDurationMs <= 0 || limit <= 0) {
            return List.of();
        }
        return transactions.execute(status -> claimDueLocked(claimOwner, leaseDurationMs, limit));
    }

    @Override
    public boolean hasDueImports() {
        long now = databaseNow();
        return !jdbc.queryForList(
                "SELECT 1 FROM ma_operation WHERE " + DUE_IMPORT_PREDICATE + " LIMIT 1",
                Integer.class, now, now).isEmpty();
    }

    private List<ClaimedImport> claimDueLocked(String claimOwner, long leaseDurationMs, int limit) {
        long now = databaseNow();
        String lockClause = JdbcLockClauses.isH2(jdbc) ? " FOR UPDATE" : " FOR UPDATE SKIP LOCKED";
        List<ImportRecord> due = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE " + DUE_IMPORT_PREDICATE
                        + " ORDER BY available_at ASC, gmt_create ASC LIMIT ?" + lockClause,
                (rs, rowNum) -> mapRow(rs),
                now, now, limit);
        if (due.isEmpty()) {
            return List.of();
        }
        long leaseUntil = now + leaseDurationMs;
        List<ClaimedImport> claimed = new ArrayList<>(due.size());
        for (ImportRecord row : due) {
            byte[] opRef = operationRefBytes(row.tenantId(), row.importId());
            if (row.attemptCount() >= maxAttempts) {
                ObjectNode resultNode = parseObjectNode(json, row.resultJson());
                resultNode.put("phase", Phase.FAILED.name());
                resultNode.put("failureMessage", "Session import exhausted maximum worker attempts after lease expiry.");
                int failed = jdbc.update(
                        "UPDATE ma_operation SET state = 'FAILED', phase = 'FAILED', delivery_state = 'FAILED',"
                                + " claim_owner = NULL, claim_until = NULL,"
                                + " failure_status = 500, failure_code = 'import_attempts_exhausted',"
                                + " result_json = ?, completed_at = ?, gmt_modified = ?"
                                + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'"
                                + " AND claim_generation = ?",
                        writeJson(json, resultNode), now, now, opRef, row.claimGeneration());
                if (failed == 1) {
                    retireImportingSession(row.tenantId(), row.sessionId(), row.importId(), now);
                }
                continue;
            }
            long nextGeneration = row.claimGeneration() + 1;
            int nextAttempts = row.attemptCount() + 1;
            int updated = jdbc.update(
                    "UPDATE ma_operation SET state = 'RUNNING', delivery_state = 'LEASED',"
                            + " claim_owner = ?, claim_generation = ?, claim_until = ?,"
                            + " attempt_count = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'"
                            + " AND claim_generation = ?",
                    claimOwner, nextGeneration, leaseUntil, nextAttempts, now, opRef, row.claimGeneration());
            if (updated == 1) {
                ImportRecord refreshed = findByIdInternal(row.tenantId(), row.importId()).orElse(row);
                claimed.add(new ClaimedImport(refreshed, claimOwner, nextGeneration, leaseUntil));
            }
        }
        return List.copyOf(claimed);
    }

    @Override
    public HeartbeatResult heartbeat(String tenantId, String importId, long claimGeneration,
            HeartbeatCommand command, long leaseDurationMs) {
        return transactions.execute(status -> heartbeatLocked(
                tenantId, importId, claimGeneration, command, leaseDurationMs));
    }

    private HeartbeatResult heartbeatLocked(String tenantId, String importId, long claimGeneration,
            HeartbeatCommand command, long leaseDurationMs) {
        ImportRecord current = lockOperationForUpdate(tenantId, importId);
        if ("CANCELLED".equals(current.state())) {
            return new HeartbeatResult(true, null);
        }
        long now = databaseNow();
        requireLiveClaim(current, claimGeneration, now);

        Phase nextPhase = command.phase() != null && WORKER_PHASES.contains(command.phase())
                ? command.phase() : current.phase();
        ObjectNode resultNode = parseObjectNode(json, current.resultJson());
        resultNode.put("phase", nextPhase.name());
        resultNode.put("processedBytes", Math.max(0L, command.processedBytes()));
        if (command.totalBytes() >= 0L) {
            resultNode.put("totalBytes", command.totalBytes());
        }
        if (command.importedTurns() != null && command.importedTurns() >= 0) {
            resultNode.put("importedTurns", command.importedTurns());
        }
        if (command.totalTurns() != null && command.totalTurns() >= 0) {
            resultNode.put("totalTurns", command.totalTurns());
        }
        if (command.nextHotRecordIndex() != null && command.nextHotRecordIndex() >= 0) {
            resultNode.put("nextHotRecordIndex", command.nextHotRecordIndex());
        }

        long leaseUntil = now + leaseDurationMs;
        jdbc.update(
                "UPDATE ma_operation SET phase = ?, claim_until = ?, result_json = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                nextPhase.name(), leaseUntil, writeJson(json, resultNode), now,
                operationRefBytes(tenantId, importId));
        return new HeartbeatResult(false, leaseUntil);
    }

    @Override
    public PublicBatchResult commitPublicBatch(String tenantId, String importId, long claimGeneration,
            PublicBatchCommand command) {
        return batchWriter.commitBatch(tenantId, importId, claimGeneration, command);
    }

    @Override
    public ImportRecord complete(String tenantId, String importId, long claimGeneration,
            CompleteCommand command) {
        return transactions.execute(status -> completeLocked(tenantId, importId, claimGeneration, command));
    }

    private ImportRecord completeLocked(String tenantId, String importId, long claimGeneration,
            CompleteCommand command) {
        if (command == null || command.committedSequence() < 0L || command.totalBytes() < 0L
                || command.totalTurns() < 0 || command.hotStartTurnIndex() < 0) {
            throw new ManagedAgentException(400, "invalid_complete_command",
                    "Session import completion requires non-negative counters.");
        }
        ImportRecord current = lockOperationForUpdate(tenantId, importId);
        if ("SUCCEEDED".equals(current.state()) && current.claimGeneration() == claimGeneration) {
            return current;
        }
        long now = databaseNow();
        requireLiveClaim(current, claimGeneration, now);
        if (StringUtils.isBlank(current.sessionId())) {
            throw new ManagedAgentException(409, "session_import_missing_session",
                    "The Session import has no target Session.");
        }

        List<Map<String, Object>> sessions = jdbc.queryForList(
                "SELECT status, title FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                tenantId, current.sessionId());
        if (sessions.size() != 1 || !"IMPORTING".equals(sessions.getFirst().get("status"))) {
            throw new ManagedAgentException(409, "session_import_session_not_importing",
                    "The target Session is no longer importing.");
        }

        long journalRevision = 0L;
        List<Map<String, Object>> heads = jdbc.queryForList(
                "SELECT state, journal_revision, committed_sequence FROM ma_session_head"
                        + " WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ?"
                        + " AND harness_session_id = ? AND session_id = ? FOR UPDATE",
                tenantId, current.sessionId(), current.sessionId());
        if (command.committedSequence() > 0L && heads.size() != 1) {
            throw new ManagedAgentException(409, "import_journal_not_sealed",
                    "Imported private journal head is not sealed at the reported sequence.");
        }
        if (!heads.isEmpty()) {
            Map<String, Object> head = heads.getFirst();
            if (!"SEALED".equals(head.get("state"))
                    || ((Number) head.get("committed_sequence")).longValue() < command.committedSequence()) {
                throw new ManagedAgentException(409, "import_journal_not_sealed",
                        "Imported private journal head is not sealed at the reported sequence.");
            }
            journalRevision = ((Number) head.get("journal_revision")).longValue();
        }

        ObjectNode resultNode = parseObjectNode(json, current.resultJson());
        String existingTitle = (String) sessions.getFirst().get("title");
        String finalTitle = existingTitle;
        if ("manual".equals(command.resolvedTitleSource()) && !StringUtils.isBlank(command.resolvedTitle())) {
            finalTitle = truncateTitle(command.resolvedTitle());
        } else if (StringUtils.isBlank(existingTitle) && !StringUtils.isBlank(command.resolvedTitle())) {
            finalTitle = truncateTitle(command.resolvedTitle());
        }
        String preview = resultNode.path("lastPreview").asText(null);

        // Keep preview_revision at 0 so the first post-import user message (sequence 1) refreshes preview.
        jdbc.update(
                "UPDATE ma_session SET status = 'ACTIVE', title = ?, preview = ?, preview_revision = 0,"
                        + " gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND status = 'IMPORTING'",
                finalTitle, preview, now, tenantId, current.sessionId());

        resultNode.put("phase", Phase.COMPLETED.name());
        resultNode.put("processedBytes", command.totalBytes());
        resultNode.put("totalBytes", command.totalBytes());
        resultNode.put("importedTurns", command.totalTurns());
        resultNode.put("totalTurns", command.totalTurns());
        resultNode.put("hotStartTurnIndex", command.hotStartTurnIndex());
        resultNode.put("hotBoundaryKind", command.hotBoundaryKind());
        resultNode.put("committedSequence", command.committedSequence());
        resultNode.put("journalRevision", journalRevision);
        if (command.sourceSha256() != null) {
            resultNode.put("sourceSha256", command.sourceSha256());
        }
        if (command.committedPrefixHash() != null) {
            resultNode.put("committedPrefixHash", command.committedPrefixHash());
        }
        if (command.report() != null) {
            resultNode.set("report", command.report());
        }

        jdbc.update(
                "UPDATE ma_operation SET state = 'SUCCEEDED', phase = 'COMPLETED', delivery_state = 'COMPLETED',"
                        + " claim_owner = NULL, claim_until = NULL,"
                        + " result_json = ?, completed_at = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                writeJson(json, resultNode), now, now, operationRefBytes(tenantId, importId));

        return findByIdInternal(tenantId, importId)
                .orElseThrow(() -> new IllegalStateException("Completed Session import row is missing."));
    }

    @Override
    public ImportRecord fail(String tenantId, String importId, long claimGeneration, FailCommand command) {
        return transactions.execute(status -> failLocked(tenantId, importId, claimGeneration, command));
    }

    private ImportRecord failLocked(String tenantId, String importId, long claimGeneration, FailCommand command) {
        ImportRecord current = lockOperationForUpdate(tenantId, importId);
        if ("FAILED".equals(current.state()) && current.claimGeneration() == claimGeneration) {
            return current;
        }
        long now = databaseNow();
        requireLiveClaim(current, claimGeneration, now);

        ObjectNode resultNode = parseObjectNode(json, current.resultJson());
        String code = StringUtils.isBlank(command.failureCode())
                ? "session_import_failed" : truncateChars(command.failureCode().trim(), 128);
        String message = command.message() == null ? null : truncateChars(command.message(), 512);
        if (command.diagnostics() != null) {
            resultNode.set("diagnostics", command.diagnostics());
        }
        if (message != null) {
            resultNode.put("failureMessage", message);
        }

        byte[] opRef = operationRefBytes(tenantId, importId);
        if (command.retryable() && current.attemptCount() < command.maxAttempts()) {
            resultNode.put("lastFailureCode", code);
            long nextAvailable = now + Math.max(0L, command.retryDelayMs());
            jdbc.update(
                    "UPDATE ma_operation SET state = 'PENDING', delivery_state = 'QUEUED',"
                            + " claim_owner = NULL, claim_until = NULL, available_at = ?,"
                            + " result_json = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                    nextAvailable, writeJson(json, resultNode), now, opRef);
        } else {
            int failureStatus = command.retryable() ? 500 : 422;
            resultNode.put("phase", Phase.FAILED.name());
            jdbc.update(
                    "UPDATE ma_operation SET state = 'FAILED', phase = 'FAILED', delivery_state = 'FAILED',"
                            + " claim_owner = NULL, claim_until = NULL,"
                            + " failure_status = ?, failure_code = ?, result_json = ?, completed_at = ?,"
                            + " gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                    failureStatus, code, writeJson(json, resultNode), now, now, opRef);
            retireImportingSession(tenantId, current.sessionId(), importId, now);
        }

        return findByIdInternal(tenantId, importId)
                .orElseThrow(() -> new IllegalStateException("Failed Session import row is missing."));
    }

    @Override
    public ImportRecord cancel(String tenantId, String actorId, String importId) {
        return transactions.execute(status -> cancelLocked(tenantId, actorId, importId));
    }

    private ImportRecord cancelLocked(String tenantId, String actorId, String importId) {
        ImportRecord current = lockOperationForUpdate(tenantId, importId);
        if (!actorId.equals(current.actorId())) {
            throw importNotFound();
        }
        if ("CANCELLED".equals(current.state())) {
            return current;
        }
        if ("SUCCEEDED".equals(current.state())) {
            throw new ManagedAgentException(409, "session_import_already_completed",
                    "A completed Session import cannot be cancelled.");
        }
        if ("FAILED".equals(current.state()) || "EXPIRED".equals(current.state())) {
            return current;
        }

        long now = databaseNow();
        ObjectNode resultNode = parseObjectNode(json, current.resultJson());
        resultNode.put("phase", Phase.CANCELLED.name());
        jdbc.update(
                "UPDATE ma_operation SET state = 'CANCELLED', phase = 'CANCELLED', delivery_state = 'CANCELLED',"
                        + " claim_owner = NULL, claim_until = NULL,"
                        + " result_json = ?, completed_at = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                writeJson(json, resultNode), now, now, operationRefBytes(tenantId, importId));
        retireImportingSession(tenantId, current.sessionId(), importId, now);

        return findByIdInternal(tenantId, importId)
                .orElseThrow(() -> new IllegalStateException("Cancelled Session import row is missing."));
    }

    @Override
    public int expireAwaitingUploads(int limit) {
        if (limit <= 0) {
            return 0;
        }
        Integer count = transactions.execute(status -> expireAwaitingLocked(limit));
        return count == null ? 0 : count;
    }

    private int expireAwaitingLocked(int limit) {
        long now = databaseNow();
        List<ImportRecord> expired = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE operation_kind = 'SESSION_IMPORT'"
                        + " AND state = 'PENDING' AND phase = 'AWAITING_UPLOAD'"
                        + " AND deadline IS NOT NULL AND deadline <= ?"
                        + " ORDER BY deadline ASC LIMIT ?",
                (rs, rowNum) -> mapRow(rs),
                now, limit);
        int updated = 0;
        for (ImportRecord row : expired) {
            ObjectNode resultNode = parseObjectNode(json, row.resultJson());
            resultNode.put("phase", Phase.EXPIRED.name());
            updated += jdbc.update(
                    "UPDATE ma_operation SET state = 'EXPIRED', phase = 'EXPIRED', delivery_state = 'EXPIRED',"
                            + " claim_owner = NULL, claim_until = NULL,"
                            + " result_json = ?, completed_at = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'"
                            + " AND state = 'PENDING' AND phase = 'AWAITING_UPLOAD'",
                    writeJson(json, resultNode), now, now, operationRefBytes(row.tenantId(), row.importId()));
        }
        return updated;
    }

    @Override
    public List<ImportRecord> findStagingCleanupCandidates(int limit) {
        if (limit <= 0) {
            return List.of();
        }
        List<ImportRecord> terminal = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE operation_kind = 'SESSION_IMPORT'"
                        + " AND state IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED')"
                        + " AND delivery_state <> 'STAGING_CLEANED'"
                        + " ORDER BY completed_at ASC, gmt_modified ASC LIMIT ?",
                (rs, rowNum) -> mapRow(rs),
                limit);
        return List.copyOf(terminal);
    }

    @Override
    public void markStagingCleaned(String tenantId, String importId) {
        transactions.executeWithoutResult(status -> {
            ImportRecord current = lockOperationForUpdate(tenantId, importId);
            ObjectNode resultNode = parseObjectNode(json, current.resultJson());
            resultNode.put("stagingCleaned", true);
            long now = databaseNow();
            jdbc.update(
                    "UPDATE ma_operation SET delivery_state = 'STAGING_CLEANED', result_json = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                    writeJson(json, resultNode), now, operationRefBytes(tenantId, importId));
        });
    }

    private void retireImportingSession(String tenantId, @Nullable String sessionId,
            String importId, long now) {
        if (StringUtils.isBlank(sessionId)) {
            return;
        }
        int retired = jdbc.update(
                "UPDATE ma_session SET status = 'DELETED', deleted_at = ?, retired_at = ?,"
                        + " retirement_operation_id = ?, retirement_generation = retirement_generation + 1,"
                        + " gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND status = 'IMPORTING'",
                now, now, importId, now, tenantId, sessionId);
        if (retired == 0) {
            return;
        }
        jdbc.update(
                "UPDATE ma_session_head SET state = 'DELETED', writer_id = NULL, writer_lease_until = NULL,"
                        + " writer_boot_epoch = NULL, lease_token_hash = NULL, latest_checkpoint_resource_id = NULL,"
                        + " is_wake_pending = 0, wake_head_revision = journal_revision, wake_retry_at = 0, gmt_modified = ?"
                        + " WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND harness_session_id = ?",
                now, tenantId, sessionId);
        SessionResourceCollectionCollector.enqueue(jdbc, tenantId, sessionId, now);
    }

    private ImportRecord lockOperationForUpdate(String tenantId, String importId) {
        List<ImportRecord> rows = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT' FOR UPDATE",
                (rs, rowNum) -> mapRow(rs),
                operationRefBytes(tenantId, importId));
        if (rows.size() != 1) {
            throw importNotFound();
        }
        return rows.getFirst();
    }

    private Optional<ImportRecord> findByIdInternal(String tenantId, String importId) {
        List<ImportRecord> rows = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                (rs, rowNum) -> mapRow(rs),
                operationRefBytes(tenantId, importId));
        return rows.size() == 1 ? Optional.of(rows.getFirst()) : Optional.empty();
    }

    private static void requireLiveClaim(ImportRecord record, long claimGeneration, long now) {
        if (!"RUNNING".equals(record.state())
                || record.claimGeneration() != claimGeneration
                || record.claimUntil() == null
                || record.claimUntil() <= now) {
            throw claimSuperseded();
        }
    }

    @Override
    public boolean verifyStorageOpenForAdmission(String tenantId, String storageId) {
        WorkspaceMigrationAdmission.requireOpen(jdbc, tenantId, storageId);
        return SessionImportRows.isSshStorage(jdbc, tenantId, storageId);
    }

    private long databaseNow() {
        Long value = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        if (value == null) {
            throw new IllegalStateException("Database timestamp query returned null.");
        }
        return value;
    }
}
