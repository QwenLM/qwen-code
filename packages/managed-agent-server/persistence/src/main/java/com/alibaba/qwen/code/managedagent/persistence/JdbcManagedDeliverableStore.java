package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Supplier;

@Repository
public class JdbcManagedDeliverableStore implements ManagedDeliverableStore {
    private static final int MAX_WRITE_ATTEMPTS = 5;
    private static final long RETRY_BACKOFF_MS = 15L;
    private static final int MAX_TURN_ATTRIBUTIONS = 100;
    private static final TypeReference<Map<String, Object>> METADATA_TYPE =
            new TypeReference<>() { };

    private final JdbcTemplate jdbc;
    private final TransactionTemplate writeTx;
    private final EventProjectionStore events;
    private final ManagedSessionStore internalSessions;
    private final ObjectMapper objectMapper;
    private final Clock clock;
    private final RowMapper<RawDeliverable> deliverableMapper;
    private final RowMapper<TurnAttributionRow> attributionMapper;

    @Autowired
    public JdbcManagedDeliverableStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager")
                    PlatformTransactionManager transactionManager,
            EventProjectionStore events,
            ObjectProvider<ManagedSessionStore> internalSessions,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper,
            @Qualifier("managedAgentClock") Clock clock) {
        this(jdbc, transactionManager, events, internalSessions.getIfAvailable(),
                objectMapper, clock);
    }

    public JdbcManagedDeliverableStore(
            JdbcTemplate jdbc,
            PlatformTransactionManager transactionManager,
            EventProjectionStore events,
            ManagedSessionStore internalSessions,
            ObjectMapper objectMapper,
            Clock clock) {
        this.jdbc = jdbc;
        this.events = events;
        this.internalSessions = internalSessions;
        this.objectMapper = objectMapper;
        this.clock = clock;
        this.writeTx = new TransactionTemplate(transactionManager);
        this.writeTx.setPropagationBehavior(
                TransactionDefinition.PROPAGATION_REQUIRED);
        this.writeTx.setIsolationLevel(
                TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.deliverableMapper = this::mapDeliverable;
        this.attributionMapper = this::mapAttribution;
    }

    @Override
    public List<UpsertResult> recordBatch(String tenantId, String sessionId,
            String turnId, List<UpsertCommand> commands) {
        if (commands == null || commands.isEmpty()) {
            return List.of();
        }
        List<UpsertCommand> ordered = new ArrayList<>(commands);
        ordered.sort(Comparator.comparing(UpsertCommand::dedupeKey));
        return executeWithRetry(() -> writeTx.execute(status -> {
            lockLiveSession(tenantId, sessionId);
            long now = clock.millis();
            List<UpsertResult> results = new ArrayList<>(ordered.size());
            for (UpsertCommand command : ordered) {
                UpsertResult applied = applyUpsert(tenantId, sessionId, turnId,
                        command, now);
                if (applied != null) {
                    results.add(applied);
                }
            }
            return List.copyOf(results);
        }));
    }

    @Override
    public InternalRecordResult recordInternalBatch(String tenantId,
            String sessionId, String promptId, String explicitTurnId,
            List<UpsertCommand> commands, WriterAuthorization writerAuth) {
        List<UpsertCommand> ordered = commands == null || commands.isEmpty()
                ? List.of() : new ArrayList<>(commands);
        if (ordered.size() > 1) {
            ordered.sort(Comparator.comparing(UpsertCommand::dedupeKey));
        }
        return executeWithRetry(() -> writeTx.execute(status -> {
            // Authorize the writer lease in the same transaction as the write so
            // a displaced or expired writer cannot commit deliverables or events.
            authorizeInternalWriter(tenantId, sessionId, writerAuth);
            lockLiveSession(tenantId, sessionId);
            String resolvedTurnId = resolveInternalTurnIdInTx(tenantId,
                    sessionId, promptId, explicitTurnId);
            if (ordered.isEmpty()) {
                return new InternalRecordResult(resolvedTurnId, List.of());
            }
            long now = clock.millis();
            List<UpsertResult> results = new ArrayList<>(ordered.size());
            for (UpsertCommand command : ordered) {
                UpsertResult applied = applyUpsert(tenantId, sessionId,
                        resolvedTurnId, command, now);
                if (applied != null) {
                    results.add(applied);
                }
            }
            return new InternalRecordResult(resolvedTurnId,
                    List.copyOf(results));
        }));
    }

    @Override
    public Optional<DeliverableRecord> findDeliverable(String tenantId,
            String sessionId, String deliverableId) {
        List<RawDeliverable> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_DELIVERABLE.columns()
                        + " FROM ma_session_deliverable"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ?",
                deliverableMapper, tenantId, sessionId, deliverableId);
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        RawDeliverable row = rows.getFirst();
        Map<String, List<TurnAttributionRecord>> attributions = loadAttributions(
                tenantId, sessionId, List.of(row.deliverableId()));
        return Optional.of(row.withAttributions(
                attributions.getOrDefault(row.deliverableId(), List.of())));
    }

    @Override
    public DeliverablePage listDeliverables(String tenantId, String sessionId,
            List<String> turnIds, boolean includeRemoved,
            Long beforeUpdatedAt, String beforeDeliverableId, int limit) {
        StringBuilder sql = new StringBuilder("SELECT ")
                .append(ManagedSchemaProjection.SESSION_DELIVERABLE.columns("d"))
                .append(" FROM ma_session_deliverable d")
                .append(" WHERE d.tenant_id = ? AND d.session_id = ?");
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(sessionId);
        if (!includeRemoved) {
            sql.append(" AND d.status = 'available'");
        }
        if (turnIds != null && !turnIds.isEmpty()) {
            String placeholders = String.join(", ",
                    Collections.nCopies(turnIds.size(), "?"));
            sql.append(" AND (d.latest_turn_id IN (").append(placeholders)
                    .append(") OR EXISTS (SELECT 1 FROM ma_session_deliverable_turn t")
                    .append(" WHERE t.tenant_id = d.tenant_id")
                    .append(" AND t.session_id = d.session_id")
                    .append(" AND t.deliverable_id = d.deliverable_id")
                    .append(" AND t.turn_id IN (").append(placeholders).append(")))");
            args.addAll(turnIds);
            args.addAll(turnIds);
        }
        if (beforeUpdatedAt != null && beforeDeliverableId != null) {
            sql.append(" AND (d.gmt_modified < ? OR (d.gmt_modified = ?"
                    + " AND d.deliverable_id < ?))");
            args.add(beforeUpdatedAt);
            args.add(beforeUpdatedAt);
            args.add(beforeDeliverableId);
        }
        sql.append(" ORDER BY d.gmt_modified DESC, d.deliverable_id DESC LIMIT ?");
        args.add(limit + 1);
        List<RawDeliverable> rows = jdbc.query(sql.toString(),
                deliverableMapper, args.toArray());
        boolean hasMore = rows.size() > limit;
        List<RawDeliverable> pageRows = hasMore
                ? rows.subList(0, limit) : rows;
        if (pageRows.isEmpty()) {
            return new DeliverablePage(List.of(), false);
        }
        List<String> ids = pageRows.stream()
                .map(RawDeliverable::deliverableId).toList();
        Map<String, List<TurnAttributionRecord>> attributions =
                loadAttributions(tenantId, sessionId, ids);
        List<DeliverableRecord> records = pageRows.stream()
                .map(row -> row.withAttributions(
                        attributions.getOrDefault(row.deliverableId(), List.of())))
                .toList();
        return new DeliverablePage(records, hasMore);
    }

    @Override
    public Optional<DeliverableRecord> removeDeliverable(String tenantId,
            String sessionId, String deliverableId, String turnId,
            String source) {
        return executeWithRetry(() -> writeTx.execute(status -> {
            lockLiveSession(tenantId, sessionId);
            Optional<RawDeliverable> existingOpt = findById(tenantId, sessionId,
                    deliverableId);
            if (existingOpt.isEmpty()) {
                return Optional.empty();
            }
            RawDeliverable existing = existingOpt.get();
            if ("removed".equals(existing.status())) {
                return Optional.empty();
            }
            long now = clock.millis();
            long nextRevision = existing.revision() + 1;
            String nextTurnId = turnId != null ? turnId : existing.latestTurnId();
            int updated = jdbc.update(
                    "UPDATE ma_session_deliverable SET status = 'removed',"
                            + " revision = ?, latest_turn_id = ?, source = ?,"
                            + " gmt_modified = ?, version = version + 1"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ? AND version = ?",
                    nextRevision, nextTurnId, source, now,
                    tenantId, sessionId, deliverableId, existing.version());
            if (updated == 0) {
                throw new OptimisticConflictException();
            }
            if (turnId != null) {
                upsertTurnAttribution(tenantId, sessionId, deliverableId,
                        turnId, "removed", nextRevision, source, null, null,
                        null, now);
            }
            DeliverableRecord record = loadSingle(tenantId, sessionId,
                    deliverableId);
            String sourceKey = "deliverable:" + deliverableId + ":rev:"
                    + nextRevision + ":removed";
            events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                    "artifact.removed",
                    eventPayload("removed", record), false, sourceKey);
            return Optional.of(record);
        }));
    }

    @Override
    public AttachContentOutcome attachContent(String tenantId, String sessionId,
            String deliverableId, AttachContentCommand command) {
        return attachContent(tenantId, sessionId, deliverableId, command, null);
    }

    @Override
    public AttachContentOutcome attachContent(String tenantId, String sessionId,
            String deliverableId, AttachContentCommand command,
            WriterAuthorization writerAuth) {
        return executeWithRetry(() -> writeTx.execute(status -> {
            if (writerAuth != null) {
                // Re-authorize the writer lease in the commit transaction after
                // spooling and object upload, keeping root-before-head lock order.
                authorizeInternalWriter(tenantId, sessionId, writerAuth);
            }
            lockLiveSession(tenantId, sessionId);
            RawDeliverable existing = findById(tenantId, sessionId, deliverableId)
                    .orElseThrow(JdbcManagedDeliverableStore::notFound);
            if ("removed".equals(existing.status())) {
                throw notFound();
            }
            if (command.expectedRevision() != null
                    && existing.revision() != command.expectedRevision()) {
                throw new ManagedAgentException(409,
                        "deliverable_revision_conflict",
                        "Deliverable revision does not match the expected revision.");
            }
            if ("available".equals(existing.contentStatus())
                    && Objects.equals(existing.sha256(), command.sha256())
                    && Objects.equals(existing.sizeBytes(), command.sizeBytes())
                    && (command.mimeType() == null
                            || Objects.equals(existing.mimeType(), command.mimeType()))) {
                DeliverableRecord record = loadSingle(tenantId, sessionId,
                        deliverableId);
                return new AttachContentOutcome(record, true, null);
            }
            long now = clock.millis();
            String previousObjectKey = existing.objectKey();
            boolean replacingExistingBytes = previousObjectKey != null
                    && !Objects.equals(existing.sha256(), command.sha256());
            long nextRevision = replacingExistingBytes
                    ? existing.revision() + 1 : existing.revision();
            String nextMimeType = command.mimeType() != null
                    ? command.mimeType() : existing.mimeType();
            int updated = jdbc.update(
                    "UPDATE ma_session_deliverable SET object_key = ?,"
                            + " sha256 = ?, size_bytes = ?, mime_type = ?,"
                            + " content_status = 'available', revision = ?,"
                            + " gmt_modified = ?, version = version + 1"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ? AND version = ?",
                    command.objectKey(), command.sha256(), command.sizeBytes(),
                    nextMimeType, nextRevision, now, tenantId, sessionId,
                    deliverableId, existing.version());
            if (updated == 0) {
                throw new OptimisticConflictException();
            }
            if (replacingExistingBytes && existing.latestTurnId() != null) {
                upsertTurnAttribution(tenantId, sessionId, deliverableId,
                        existing.latestTurnId(), "updated", nextRevision,
                        existing.source(), existing.toolName(),
                        existing.toolCallId(), existing.hookEventName(), now);
            }
            DeliverableRecord record = loadSingle(tenantId, sessionId,
                    deliverableId);
            String sourceKey = "deliverable:" + deliverableId + ":rev:"
                    + nextRevision + ":content:" + command.sha256();
            events.appendPublicEventIfAbsent(tenantId, sessionId,
                    record.latestTurnId(), "artifact.updated",
                    eventPayload("updated", record), false, sourceKey);
            return new AttachContentOutcome(record, false, previousObjectKey);
        }));
    }

    @Override
    public Optional<String> resolveTurnIdByPromptId(String tenantId,
            String sessionId, String promptId) {
        List<String> rows = jdbc.queryForList(
                "SELECT turn_id FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND prompt_id = ?",
                String.class, tenantId, sessionId, promptId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public boolean turnExists(String tenantId, String sessionId, String turnId) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ?",
                Integer.class, tenantId, sessionId, turnId);
        return count != null && count > 0;
    }

    private UpsertResult applyUpsert(String tenantId, String sessionId,
            String turnId, UpsertCommand command, long now) {
        Optional<RawDeliverable> existingOpt = findByDedupeKey(tenantId,
                sessionId, command.dedupeKey());
        if (existingOpt.isEmpty()) {
            if (command.updateOnly()) {
                return null;
            }
            String metadataJson = writeMetadata(command.metadata());
            jdbc.update(
                    "INSERT INTO ma_session_deliverable"
                            + " (tenant_id, session_id, deliverable_id, dedupe_key,"
                            + " kind, storage, source, status, content_status,"
                            + " title, description, workspace_path, managed_id, url,"
                            + " mime_type, size_bytes, sha256, object_key, metadata_json,"
                            + " revision, latest_turn_id, tool_name, tool_call_id,"
                            + " hook_event_name, gmt_create, gmt_modified, version)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?,"
                            + " ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, ?, ?, ?, ?, ?, 0)",
                    tenantId, sessionId, command.deliverableId(), command.dedupeKey(),
                    command.kind(), command.storage(), command.source(),
                    command.contentStatus(), command.title(), command.description(),
                    command.workspacePath(), command.managedId(), command.url(),
                    command.mimeType(), command.sizeBytes(), metadataJson, turnId,
                    command.toolName(), command.toolCallId(),
                    command.hookEventName(), now, now);
            if (turnId != null) {
                upsertTurnAttribution(tenantId, sessionId, command.deliverableId(),
                        turnId, "created", 1L, command.source(),
                        command.toolName(), command.toolCallId(),
                        command.hookEventName(), now);
            }
            DeliverableRecord created = loadSingle(tenantId, sessionId,
                    command.deliverableId());
            String sourceKey = "deliverable:" + created.deliverableId()
                    + ":rev:1:created";
            events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                    "artifact.created",
                    eventPayload("created", created), false, sourceKey);
            return new UpsertResult(created, "artifact.created", null);
        }

        RawDeliverable existing = existingOpt.get();
        if ("removed".equals(existing.status())) {
            if (command.updateOnly()) {
                return null;
            }
            long nextRevision = existing.revision() + 1;
            String metadataJson = writeMetadata(command.metadata());
            int updated = jdbc.update(
                    "UPDATE ma_session_deliverable SET kind = ?, storage = ?,"
                            + " source = ?, status = 'available', content_status = ?,"
                            + " title = ?, description = ?, workspace_path = ?,"
                            + " managed_id = ?, url = ?, mime_type = ?, size_bytes = ?,"
                            + " sha256 = NULL, object_key = NULL, metadata_json = ?,"
                            + " revision = ?, latest_turn_id = ?, tool_name = ?,"
                            + " tool_call_id = ?, hook_event_name = ?, gmt_modified = ?,"
                            + " version = version + 1"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ? AND version = ?",
                    command.kind(), command.storage(), command.source(),
                    command.contentStatus(), command.title(), command.description(),
                    command.workspacePath(), command.managedId(), command.url(),
                    command.mimeType(), command.sizeBytes(), metadataJson,
                    nextRevision, turnId, command.toolName(),
                    command.toolCallId(), command.hookEventName(), now,
                    tenantId, sessionId, existing.deliverableId(), existing.version());
            if (updated == 0) {
                throw new OptimisticConflictException();
            }
            if (turnId != null) {
                upsertTurnAttribution(tenantId, sessionId, existing.deliverableId(),
                        turnId, "created", nextRevision, command.source(),
                        command.toolName(), command.toolCallId(),
                        command.hookEventName(), now);
            }
            DeliverableRecord restored = loadSingle(tenantId, sessionId,
                    existing.deliverableId());
            String sourceKey = "deliverable:" + restored.deliverableId()
                    + ":rev:" + nextRevision + ":created";
            events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                    "artifact.created",
                    eventPayload("created", restored), false, sourceKey);
            return new UpsertResult(restored, "artifact.created",
                    existing.objectKey());
        }

        String nextTitle = command.updateOnly()
                ? existing.title() : command.title();
        String nextKind = command.updateOnly()
                ? existing.kind() : command.kind();
        String nextDescription = command.description() != null
                ? command.description() : existing.description();
        String nextMimeType = command.mimeType() != null
                ? command.mimeType() : existing.mimeType();
        Long nextSizeBytes = command.sizeBytes() != null
                ? command.sizeBytes() : existing.sizeBytes();
        Map<String, Object> nextMetadata = command.metadata() != null
                ? command.metadata() : existing.metadata();
        String nextContentStatus = resolveContentStatus(existing.contentStatus(),
                command.contentStatus());
        boolean clearingObject = !"available".equals(nextContentStatus)
                && "available".equals(existing.contentStatus());
        boolean materialChanged = !Objects.equals(existing.title(), nextTitle)
                || !Objects.equals(existing.kind(), nextKind)
                || !Objects.equals(existing.description(), nextDescription)
                || !Objects.equals(existing.mimeType(), nextMimeType)
                || !Objects.equals(existing.sizeBytes(), nextSizeBytes)
                || !metadataEquals(existing.metadata(), nextMetadata)
                || !Objects.equals(existing.contentStatus(), nextContentStatus);

        if (!materialChanged) {
            if (turnId == null) {
                DeliverableRecord unchanged = loadSingle(tenantId, sessionId,
                        existing.deliverableId());
                return new UpsertResult(unchanged, null, null);
            }
            boolean alreadyAttributed = hasTurnAttribution(tenantId, sessionId,
                    existing.deliverableId(), turnId);
            if (alreadyAttributed && Objects.equals(existing.latestTurnId(), turnId)) {
                DeliverableRecord unchanged = loadSingle(tenantId, sessionId,
                        existing.deliverableId());
                return new UpsertResult(unchanged, null, null);
            }
            int updated = jdbc.update(
                    "UPDATE ma_session_deliverable SET latest_turn_id = ?,"
                            + " gmt_modified = ?, version = version + 1"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ? AND version = ?",
                    turnId, now, tenantId, sessionId, existing.deliverableId(),
                    existing.version());
            if (updated == 0) {
                throw new OptimisticConflictException();
            }
            upsertTurnAttribution(tenantId, sessionId, existing.deliverableId(),
                    turnId, "referenced", existing.revision(), command.source(),
                    command.toolName(), command.toolCallId(),
                    command.hookEventName(), now);
            DeliverableRecord referenced = loadSingle(tenantId, sessionId,
                    existing.deliverableId());
            String sourceKey = "deliverable:" + referenced.deliverableId()
                    + ":rev:" + existing.revision() + ":ref:" + turnId;
            events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                    "artifact.updated",
                    eventPayload("referenced", referenced), false, sourceKey);
            return new UpsertResult(referenced, "artifact.updated", null);
        }

        long nextRevision = existing.revision() + 1;
        String nextTurnId = turnId != null ? turnId : existing.latestTurnId();
        String nextToolName = command.toolName() != null
                ? command.toolName() : existing.toolName();
        String nextToolCallId = command.toolCallId() != null
                ? command.toolCallId() : existing.toolCallId();
        String nextHookEventName = command.hookEventName() != null
                ? command.hookEventName() : existing.hookEventName();
        String nextObjectKey = clearingObject ? null : existing.objectKey();
        String nextSha256 = clearingObject ? null : existing.sha256();
        String metadataJson = writeMetadata(nextMetadata);
        int updated = jdbc.update(
                "UPDATE ma_session_deliverable SET kind = ?, source = ?,"
                        + " content_status = ?, title = ?, description = ?,"
                        + " mime_type = ?, size_bytes = ?, sha256 = ?, object_key = ?,"
                        + " metadata_json = ?, revision = ?, latest_turn_id = ?,"
                        + " tool_name = ?, tool_call_id = ?, hook_event_name = ?,"
                        + " gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ? AND version = ?",
                nextKind, command.source(), nextContentStatus,
                nextTitle, nextDescription, nextMimeType, nextSizeBytes,
                nextSha256, nextObjectKey, metadataJson, nextRevision,
                nextTurnId, nextToolName, nextToolCallId, nextHookEventName,
                now, tenantId, sessionId, existing.deliverableId(),
                existing.version());
        if (updated == 0) {
            throw new OptimisticConflictException();
        }
        if (turnId != null) {
            upsertTurnAttribution(tenantId, sessionId, existing.deliverableId(),
                    turnId, "updated", nextRevision, command.source(),
                    command.toolName(), command.toolCallId(),
                    command.hookEventName(), now);
        }
        DeliverableRecord changed = loadSingle(tenantId, sessionId,
                existing.deliverableId());
        String sourceKey = "deliverable:" + changed.deliverableId()
                + ":rev:" + nextRevision + ":updated";
        String obsoleteObjectKey = clearingObject ? existing.objectKey() : null;
        events.appendPublicEventIfAbsent(tenantId, sessionId, turnId,
                "artifact.updated",
                eventPayload("updated", changed), false, sourceKey);
        return new UpsertResult(changed, "artifact.updated", obsoleteObjectKey);
    }

    private void upsertTurnAttribution(String tenantId, String sessionId,
            String deliverableId, String turnId, String incomingAction,
            long revision, String source, String toolName, String toolCallId,
            String hookEventName, long occurredAt) {
        List<String> existingActions = jdbc.queryForList(
                "SELECT action FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ? AND turn_id = ?",
                String.class, tenantId, sessionId, deliverableId, turnId);
        if (existingActions.isEmpty()) {
            jdbc.update(
                    "INSERT INTO ma_session_deliverable_turn"
                            + " (tenant_id, session_id, deliverable_id, turn_id,"
                            + " action, revision, source, tool_name, tool_call_id,"
                            + " hook_event_name, occurred_at)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    tenantId, sessionId, deliverableId, turnId, incomingAction,
                    revision, source, toolName, toolCallId, hookEventName,
                    occurredAt);
            return;
        }
        String mergedAction = mergeTurnAction(existingActions.getFirst(),
                incomingAction);
        jdbc.update(
                "UPDATE ma_session_deliverable_turn SET action = ?, revision = ?,"
                        + " source = ?, tool_name = COALESCE(?, tool_name),"
                        + " tool_call_id = COALESCE(?, tool_call_id),"
                        + " hook_event_name = COALESCE(?, hook_event_name),"
                        + " occurred_at = ?"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ? AND turn_id = ?",
                mergedAction, revision, source, toolName, toolCallId,
                hookEventName, occurredAt, tenantId, sessionId, deliverableId,
                turnId);
    }

    private static String mergeTurnAction(String existing, String incoming) {
        if ("removed".equals(incoming)) {
            return "removed";
        }
        if ("created".equals(existing)
                && ("updated".equals(incoming) || "referenced".equals(incoming))) {
            return "created";
        }
        if ("updated".equals(existing) && "referenced".equals(incoming)) {
            return "updated";
        }
        return incoming;
    }

    private static boolean metadataEquals(Map<String, Object> left,
            Map<String, Object> right) {
        boolean leftEmpty = left == null || left.isEmpty();
        boolean rightEmpty = right == null || right.isEmpty();
        if (leftEmpty && rightEmpty) {
            return true;
        }
        return Objects.equals(left, right);
    }

    private void authorizeInternalWriter(String tenantId, String sessionId,
            WriterAuthorization writerAuth) {
        if (writerAuth == null) {
            throw new ManagedAgentException(403, "writer_credential_invalid",
                    "Writer authorization is required.");
        }
        if (internalSessions == null) {
            throw new ManagedAgentException(503, "session_store_unavailable",
                    "Internal session store is not available.");
        }
        internalSessions.authorizeOrdinary(tenantId, sessionId,
                writerAuth.writerToken(),
                new AuthorizeLifecycleRequest(writerAuth.workspaceId(),
                        writerAuth.writerId(), writerAuth.writerGeneration()));
    }

    private String resolveInternalTurnIdInTx(String tenantId, String sessionId,
            String promptId, String explicitTurnId) {
        if (promptId != null) {
            String resolved = resolveTurnIdByPromptId(tenantId, sessionId,
                            promptId)
                    .orElseThrow(() -> new ManagedAgentException(404,
                            "turn_not_found",
                            "No Turn matches the provided promptId in this Session."));
            if (explicitTurnId != null && !explicitTurnId.equals(resolved)) {
                throw new ManagedAgentException(400, "turn_prompt_mismatch",
                        "turnId does not match the Turn resolved from promptId.");
            }
            return resolved;
        }
        if (explicitTurnId != null
                && !turnExists(tenantId, sessionId, explicitTurnId)) {
            throw new ManagedAgentException(404, "turn_not_found",
                    "The referenced Turn was not found in this Session.");
        }
        return explicitTurnId;
    }

    private static String resolveContentStatus(String existing, String incoming) {
        if ("oversized".equals(incoming) || "unavailable".equals(incoming)) {
            return incoming;
        }
        if ("none".equals(incoming) && !"none".equals(existing)) {
            return existing;
        }
        return incoming;
    }

    private boolean hasTurnAttribution(String tenantId, String sessionId,
            String deliverableId, String turnId) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ? AND turn_id = ?",
                Integer.class, tenantId, sessionId, deliverableId, turnId);
        return count != null && count > 0;
    }

    private void lockLiveSession(String tenantId, String sessionId) {
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT status, deleted_at, retired_at FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND session_kind = 'PUBLIC' FOR UPDATE",
                tenantId, sessionId);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found",
                    "The Session was not found.");
        }
        Map<String, Object> row = rows.getFirst();
        String status = (String) row.get("status");
        if (row.get("deleted_at") != null || row.get("retired_at") != null
                || "DELETED".equals(status) || "DELETING".equals(status)) {
            throw new ManagedAgentException(404, "session_not_found",
                    "The Session was not found.");
        }
    }

    private Optional<RawDeliverable> findByDedupeKey(String tenantId,
            String sessionId, String dedupeKey) {
        List<RawDeliverable> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_DELIVERABLE.columns()
                        + " FROM ma_session_deliverable"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND dedupe_key = ?",
                deliverableMapper, tenantId, sessionId, dedupeKey);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    private Optional<RawDeliverable> findById(String tenantId, String sessionId,
            String deliverableId) {
        List<RawDeliverable> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_DELIVERABLE.columns()
                        + " FROM ma_session_deliverable"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ?",
                deliverableMapper, tenantId, sessionId, deliverableId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    private DeliverableRecord loadSingle(String tenantId, String sessionId,
            String deliverableId) {
        RawDeliverable row = findById(tenantId, sessionId, deliverableId)
                .orElseThrow(JdbcManagedDeliverableStore::notFound);
        Map<String, List<TurnAttributionRecord>> attributions = loadAttributions(
                tenantId, sessionId, List.of(deliverableId));
        return row.withAttributions(
                attributions.getOrDefault(deliverableId, List.of()));
    }

    private Map<String, List<TurnAttributionRecord>> loadAttributions(
            String tenantId, String sessionId, List<String> deliverableIds) {
        if (deliverableIds.isEmpty()) {
            return Map.of();
        }
        String placeholders = String.join(", ",
                Collections.nCopies(deliverableIds.size(), "?"));
        List<Object> args = new ArrayList<>(deliverableIds.size() + 2);
        args.add(tenantId);
        args.add(sessionId);
        args.addAll(deliverableIds);
        List<TurnAttributionRow> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_DELIVERABLE_TURN.columns()
                        + " FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id IN (" + placeholders + ")"
                        + " ORDER BY occurred_at ASC, id ASC",
                attributionMapper, args.toArray());
        Map<String, List<TurnAttributionRecord>> grouped = new LinkedHashMap<>();
        for (TurnAttributionRow row : rows) {
            grouped.computeIfAbsent(row.deliverableId(), ignored -> new ArrayList<>())
                    .add(row.record());
        }
        grouped.replaceAll((id, list) -> list.size() > MAX_TURN_ATTRIBUTIONS
                ? List.copyOf(list.subList(list.size() - MAX_TURN_ATTRIBUTIONS,
                        list.size()))
                : List.copyOf(list));
        return grouped;
    }

    private RawDeliverable mapDeliverable(ResultSet rs, int rowNum)
            throws SQLException {
        return new RawDeliverable(
                rs.getString("tenant_id"),
                rs.getString("session_id"),
                rs.getString("deliverable_id"),
                rs.getString("dedupe_key"),
                rs.getString("kind"),
                rs.getString("storage"),
                rs.getString("source"),
                rs.getString("status"),
                rs.getString("content_status"),
                rs.getString("title"),
                rs.getString("description"),
                rs.getString("workspace_path"),
                rs.getString("managed_id"),
                rs.getString("url"),
                rs.getString("mime_type"),
                nullableLong(rs, "size_bytes"),
                rs.getString("sha256"),
                rs.getString("object_key"),
                readMetadata(rs.getString("metadata_json")),
                rs.getLong("revision"),
                rs.getString("latest_turn_id"),
                rs.getString("tool_name"),
                rs.getString("tool_call_id"),
                rs.getString("hook_event_name"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"),
                rs.getLong("version"));
    }

    private TurnAttributionRow mapAttribution(ResultSet rs, int rowNum)
            throws SQLException {
        return new TurnAttributionRow(
                rs.getString("deliverable_id"),
                new TurnAttributionRecord(
                        rs.getString("turn_id"),
                        rs.getString("action"),
                        rs.getLong("revision"),
                        rs.getLong("occurred_at"),
                        rs.getString("source"),
                        rs.getString("tool_name"),
                        rs.getString("tool_call_id"),
                        rs.getString("hook_event_name")));
    }

    private static Long nullableLong(ResultSet rs, String column)
            throws SQLException {
        long value = rs.getLong(column);
        return rs.wasNull() ? null : value;
    }

    private String writeMetadata(Map<String, Object> metadata) {
        if (metadata == null || metadata.isEmpty()) {
            return null;
        }
        try {
            return objectMapper.writeValueAsString(metadata);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to serialize deliverable metadata",
                    error);
        }
    }

    private Map<String, Object> readMetadata(String json) {
        if (StringUtils.isBlank(json)) {
            return null;
        }
        try {
            return objectMapper.readValue(json, METADATA_TYPE);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to parse deliverable metadata",
                    error);
        }
    }

    private static Map<String, Object> eventPayload(String action,
            DeliverableRecord record) {
        Map<String, Object> deliverable = new LinkedHashMap<>();
        deliverable.put("id", record.deliverableId());
        deliverable.put("object", "agent.deliverable");
        deliverable.put("session_id", record.sessionId());
        deliverable.put("kind", record.kind());
        deliverable.put("storage", record.storage());
        deliverable.put("source", record.source());
        deliverable.put("status", record.status());
        deliverable.put("content_status", record.contentStatus());
        deliverable.put("title", record.title());
        putIfNonNull(deliverable, "description", record.description());
        putIfNonNull(deliverable, "workspace_path", record.workspacePath());
        putIfNonNull(deliverable, "managed_id", record.managedId());
        putIfNonNull(deliverable, "url", record.url());
        putIfNonNull(deliverable, "mime_type", record.mimeType());
        putIfNonNull(deliverable, "size_bytes", record.sizeBytes());
        putIfNonNull(deliverable, "sha256", record.sha256());
        deliverable.put("revision", record.revision());
        putIfNonNull(deliverable, "turn_id", record.latestTurnId());
        putIfNonNull(deliverable, "tool_name", record.toolName());
        putIfNonNull(deliverable, "tool_call_id", record.toolCallId());
        putIfNonNull(deliverable, "hook_event_name", record.hookEventName());
        deliverable.put("can_read_content",
                "available".equals(record.status())
                        && "available".equals(record.contentStatus())
                        && record.objectKey() != null);
        deliverable.put("created_at", record.createdAt());
        deliverable.put("updated_at", record.updatedAt());

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("action", action);
        data.put("deliverable_id", record.deliverableId());
        data.put("revision", record.revision());
        putIfNonNull(data, "turn_id", record.latestTurnId());
        data.put("deliverable", deliverable);
        return data;
    }

    private static void putIfNonNull(Map<String, Object> target, String key,
            Object value) {
        if (value != null) {
            target.put(key, value);
        }
    }

    private static <T> T executeWithRetry(Supplier<T> action) {
        for (int attempt = 1; ; attempt++) {
            try {
                return action.get();
            } catch (DuplicateKeyException | DeadlockLoserDataAccessException
                    | OptimisticConflictException error) {
                if (attempt >= MAX_WRITE_ATTEMPTS) {
                    if (error instanceof OptimisticConflictException) {
                        throw new ManagedAgentException(409,
                                "deliverable_write_conflict",
                                "Concurrent deliverable modification conflicted; retry the request.");
                    }
                    throw error;
                }
                try {
                    Thread.sleep(RETRY_BACKOFF_MS * attempt);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("Interrupted during deliverable retry",
                            interrupted);
                }
            }
        }
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "deliverable_not_found",
                "The deliverable was not found.");
    }

    private static final class OptimisticConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private record TurnAttributionRow(
            String deliverableId,
            TurnAttributionRecord record) {
    }

    private record RawDeliverable(
            String tenantId,
            String sessionId,
            String deliverableId,
            String dedupeKey,
            String kind,
            String storage,
            String source,
            String status,
            String contentStatus,
            String title,
            String description,
            String workspacePath,
            String managedId,
            String url,
            String mimeType,
            Long sizeBytes,
            String sha256,
            String objectKey,
            Map<String, Object> metadata,
            long revision,
            String latestTurnId,
            String toolName,
            String toolCallId,
            String hookEventName,
            long createdAt,
            long updatedAt,
            long version) {
        DeliverableRecord withAttributions(List<TurnAttributionRecord> list) {
            return new DeliverableRecord(tenantId, sessionId, deliverableId,
                    dedupeKey, kind, storage, source, status, contentStatus,
                    title, description, workspacePath, managedId, url, mimeType,
                    sizeBytes, sha256, objectKey, metadata, revision,
                    latestTurnId, toolName, toolCallId, hookEventName,
                    createdAt, updatedAt, version, list);
        }
    }
}
