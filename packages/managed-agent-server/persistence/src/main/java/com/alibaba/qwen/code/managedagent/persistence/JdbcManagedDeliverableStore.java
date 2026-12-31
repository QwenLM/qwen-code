package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.OptimisticConflictException;
import com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.RawDeliverable;
import com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.TurnAttributionRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

import static com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.eventPayload;
import static com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.executeWithRetry;
import static com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.notFound;
import static com.alibaba.qwen.code.managedagent.persistence.DeliverableRowMappers.updateContentAttribution;

@Repository
public class JdbcManagedDeliverableStore implements ManagedDeliverableStore {
    private static final int MAX_TURN_ATTRIBUTIONS = 100;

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
        this.deliverableMapper = (rs, rowNum) -> DeliverableRowMappers.mapDeliverable(rs, objectMapper);
        this.attributionMapper = DeliverableRowMappers::mapAttribution;
    }

    private record RawUpsertResult(
            RawDeliverable raw,
            List<TurnAttributionRecord> knownAttributions,
            String eventType,
            String obsoleteObjectKey,
            EventProjectionStore.PublicEventWrite event) {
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
            return executeBatchInTx(tenantId, sessionId, turnId, ordered, clock.millis());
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
            String resolvedTurnId = resolveInternalTurnIdInTx(tenantId,
                    sessionId, promptId, explicitTurnId);
            if (ordered.isEmpty()) {
                return new InternalRecordResult(resolvedTurnId, List.of());
            }
            return new InternalRecordResult(resolvedTurnId,
                    executeBatchInTx(tenantId, sessionId, resolvedTurnId, ordered, clock.millis()));
        }));
    }

    private List<UpsertResult> executeBatchInTx(String tenantId, String sessionId,
            String turnId, List<UpsertCommand> ordered, long now) {
        List<RawUpsertResult> rawResults = new ArrayList<>(ordered.size());
        List<EventProjectionStore.PublicEventWrite> pendingEvents = new ArrayList<>(ordered.size());
        java.util.Set<String> idsToLoad = new java.util.LinkedHashSet<>();
        for (UpsertCommand command : ordered) {
            RawUpsertResult applied = applyUpsert(tenantId, sessionId, turnId, command, now);
            if (applied != null) {
                rawResults.add(applied);
                if (applied.event() != null) {
                    pendingEvents.add(applied.event());
                }
                if (applied.knownAttributions() == null) {
                    idsToLoad.add(applied.raw().deliverableId());
                }
            }
        }
        if (pendingEvents.size() == 1) {
            var single = pendingEvents.getFirst();
            events.appendPublicEventIfAbsent(tenantId, sessionId, single.turnId(), single.type(),
                    single.data(), single.terminal(), single.sourceKey());
        } else if (pendingEvents.size() > 1) {
            events.appendPublicEventsIfAbsent(tenantId, sessionId, pendingEvents);
        }
        Map<String, List<TurnAttributionRecord>> loadedAttributions = idsToLoad.isEmpty()
                ? Map.of() : loadAttributions(tenantId, sessionId, List.copyOf(idsToLoad));
        List<UpsertResult> results = new ArrayList<>(rawResults.size());
        for (RawUpsertResult item : rawResults) {
            List<TurnAttributionRecord> attributions = item.knownAttributions() != null
                    ? item.knownAttributions()
                    : loadedAttributions.getOrDefault(item.raw().deliverableId(), List.of());
            results.add(new UpsertResult(item.raw().withAttributions(attributions),
                    item.eventType(), item.obsoleteObjectKey()));
        }
        return List.copyOf(results);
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
    public Optional<DeliverableRecord> findDeliverableMetadata(String tenantId,
            String sessionId, String deliverableId) {
        return findById(tenantId, sessionId, deliverableId)
                .map(row -> row.withAttributions(List.of()));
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
            sql.append(" AND EXISTS (SELECT 1 FROM ma_session_deliverable_turn t")
                    .append(" WHERE t.tenant_id = d.tenant_id")
                    .append(" AND t.session_id = d.session_id")
                    .append(" AND t.deliverable_id = d.deliverable_id")
                    .append(" AND t.turn_id IN (").append(placeholders).append("))");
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
            DeliverableRecord record = withLoadedAttributions(tenantId, sessionId,
                    existing.withRemoved(nextRevision, nextTurnId, source, now));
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
            if (writerAuth != null || command.provenance() != null) {
                // Re-authorize the writer lease in the commit transaction after
                // spooling and object upload, keeping root-before-head lock order.
                authorizeInternalWriter(tenantId, sessionId, writerAuth);
            } else {
                lockLiveSession(tenantId, sessionId);
            }
            RawDeliverable existing = findById(tenantId, sessionId, deliverableId)
                    .orElseThrow(DeliverableRowMappers::notFound);
            if ("removed".equals(existing.status())) {
                throw notFound();
            }
            if (command.expectedRevision() != null
                    && existing.revision() != command.expectedRevision()) {
                throw new ManagedAgentException(409,
                        "deliverable_revision_conflict",
                        "Deliverable revision does not match the expected revision.");
            }
            ContentProvenance provenance = command.provenance();
            Optional<String> producerAction = provenance == null ? Optional.empty()
                    : findTurnAttributionAction(tenantId, sessionId, deliverableId, provenance.turnId())
                            .filter(action -> !"removed".equals(action));
            if (provenance != null && producerAction.isEmpty()) {
                throw notFound();
            }
            if ("available".equals(existing.contentStatus())
                    && Objects.equals(existing.sha256(), command.sha256())
                    && Objects.equals(existing.sizeBytes(), command.sizeBytes())
                    && (command.mimeType() == null
                            || Objects.equals(existing.mimeType(), command.mimeType()))) {
                DeliverableRecord record = withLoadedAttributions(tenantId,
                        sessionId, existing);
                return new AttachContentOutcome(record, true, null);
            }
            long now = clock.millis();
            String previousObjectKey = existing.objectKey();
            boolean digestChanged = !Objects.equals(existing.sha256(), command.sha256());
            boolean replacingExistingBytes = previousObjectKey != null && digestChanged;
            long nextRevision = replacingExistingBytes
                    ? existing.revision() + 1 : existing.revision();
            String nextMimeType = command.mimeType() != null
                    ? command.mimeType() : existing.mimeType();
            RawDeliverable attached = existing.withAttachedContent(command, nextMimeType,
                    nextRevision, digestChanged ? provenance : null, now);
            int updated = jdbc.update(
                    "UPDATE ma_session_deliverable SET object_key = ?,"
                            + " sha256 = ?, size_bytes = ?, mime_type = ?,"
                            + " content_status = 'available', revision = ?,"
                            + " latest_turn_id = ?, source = ?, tool_name = ?, tool_call_id = ?, hook_event_name = ?,"
                            + " gmt_modified = ?, version = version + 1"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ? AND version = ?",
                    command.objectKey(), command.sha256(), command.sizeBytes(),
                    nextMimeType, nextRevision, attached.latestTurnId(), attached.source(),
                    attached.toolName(), attached.toolCallId(), attached.hookEventName(), now, tenantId, sessionId,
                    deliverableId, existing.version());
            if (updated == 0) {
                throw new OptimisticConflictException();
            }
            if (digestChanged && provenance != null) {
                String action = producerAction.orElseThrow();
                updateContentAttribution(jdbc, attached,
                        replacingExistingBytes ? mergeTurnAction(action, "updated") : action);
            } else if (replacingExistingBytes && existing.latestTurnId() != null) {
                upsertTurnAttribution(tenantId, sessionId, deliverableId,
                        existing.latestTurnId(), "updated", nextRevision,
                        existing.source(), existing.toolName(),
                        existing.toolCallId(), existing.hookEventName(), now);
            }
            DeliverableRecord record = withLoadedAttributions(tenantId, sessionId, attached);
            String sourceKey = "deliverable:" + deliverableId + ":rev:"
                    + nextRevision + ":content:" + command.sha256()
                    + (!replacingExistingBytes && !Objects.equals(existing.mimeType(), nextMimeType)
                            ? ":v:" + (existing.version() + 1) : "");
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

    private RawUpsertResult applyUpsert(String tenantId, String sessionId,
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
            List<TurnAttributionRecord> attributions = List.of();
            if (turnId != null) {
                insertTurnAttribution(tenantId, sessionId, command.deliverableId(),
                        turnId, "created", 1L, command.source(),
                        command.toolName(), command.toolCallId(),
                        command.hookEventName(), now);
                attributions = List.of(new TurnAttributionRecord(
                        turnId, "created", 1L, now, command.source(),
                        command.toolName(), command.toolCallId(),
                        command.hookEventName()));
            }
            Map<String, Object> storedMetadata = metadataJson == null
                    ? null : new LinkedHashMap<>(command.metadata());
            RawDeliverable createdRaw = new RawDeliverable(
                    tenantId, sessionId, command.deliverableId(),
                    command.dedupeKey(), command.kind(), command.storage(),
                    command.source(), "available", command.contentStatus(),
                    command.title(), command.description(),
                    command.workspacePath(), command.managedId(), command.url(),
                    command.mimeType(), command.sizeBytes(), null, null,
                    storedMetadata, 1L, turnId, command.toolName(),
                    command.toolCallId(), command.hookEventName(), now, now, 0L);
            String sourceKey = "deliverable:" + createdRaw.deliverableId()
                    + ":rev:1:created";
            var event = new EventProjectionStore.PublicEventWrite(turnId, "artifact.created",
                    eventPayload("created", createdRaw.withAttributions(attributions)), false, sourceKey);
            return new RawUpsertResult(createdRaw, attributions, "artifact.created", null, event);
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
            Map<String, Object> storedMetadata = metadataJson == null
                    ? null : new LinkedHashMap<>(command.metadata());
            RawDeliverable restoredRaw = existing.withRestored(command.kind(), command.storage(),
                    command.source(), command.contentStatus(), command.title(),
                    command.description(), command.workspacePath(),
                    command.managedId(), command.url(), command.mimeType(),
                    command.sizeBytes(), storedMetadata, nextRevision, turnId,
                    command.toolName(), command.toolCallId(),
                    command.hookEventName(), now);
            String sourceKey = "deliverable:" + restoredRaw.deliverableId()
                    + ":rev:" + nextRevision + ":created";
            var event = new EventProjectionStore.PublicEventWrite(turnId, "artifact.created",
                    eventPayload("created", restoredRaw.withAttributions(List.of())), false, sourceKey);
            return new RawUpsertResult(restoredRaw, null, "artifact.created", existing.objectKey(), event);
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
                return new RawUpsertResult(existing, null, null, null, null);
            }
            Optional<String> existingAction = findTurnAttributionAction(tenantId,
                    sessionId, existing.deliverableId(), turnId);
            if (existingAction.isPresent() && Objects.equals(existing.latestTurnId(), turnId)) {
                return new RawUpsertResult(existing, null, null, null, null);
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
            upsertTurnAttributionWithExisting(tenantId, sessionId, existing.deliverableId(),
                    turnId, existingAction, "referenced", existing.revision(), command.source(),
                    command.toolName(), command.toolCallId(), command.hookEventName(), now);
            RawDeliverable referencedRaw = existing.withReferenced(turnId, now);
            String sourceKey = "deliverable:" + referencedRaw.deliverableId()
                    + ":rev:" + existing.revision() + ":ref:" + turnId;
            var event = new EventProjectionStore.PublicEventWrite(turnId, "artifact.updated",
                    eventPayload("referenced", referencedRaw.withAttributions(List.of())), false, sourceKey);
            return new RawUpsertResult(referencedRaw, null, "artifact.updated", null, event);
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
        Map<String, Object> storedMetadata = metadataJson == null
                ? null : new LinkedHashMap<>(nextMetadata);
        RawDeliverable changedRaw = existing.withUpdated(nextKind, command.source(), nextContentStatus,
                nextTitle, nextDescription, nextMimeType, nextSizeBytes,
                nextSha256, nextObjectKey, storedMetadata, nextRevision,
                nextTurnId, nextToolName, nextToolCallId, nextHookEventName,
                now);
        String sourceKey = "deliverable:" + changedRaw.deliverableId()
                + ":rev:" + nextRevision + ":updated";
        String obsoleteObjectKey = clearingObject ? existing.objectKey() : null;
        var event = new EventProjectionStore.PublicEventWrite(turnId, "artifact.updated",
                eventPayload("updated", changedRaw.withAttributions(List.of())), false, sourceKey);
        return new RawUpsertResult(changedRaw, null, "artifact.updated", obsoleteObjectKey, event);
    }

    private void upsertTurnAttribution(String tenantId, String sessionId,
            String deliverableId, String turnId, String incomingAction,
            long revision, String source, String toolName, String toolCallId,
            String hookEventName, long occurredAt) {
        upsertTurnAttributionWithExisting(tenantId, sessionId, deliverableId, turnId,
                findTurnAttributionAction(tenantId, sessionId, deliverableId, turnId),
                incomingAction, revision, source, toolName, toolCallId, hookEventName,
                occurredAt);
    }

    private void upsertTurnAttributionWithExisting(String tenantId, String sessionId,
            String deliverableId, String turnId, Optional<String> existingAction,
            String incomingAction, long revision, String source, String toolName,
            String toolCallId, String hookEventName, long occurredAt) {
        if (existingAction.isEmpty()) {
            insertTurnAttribution(tenantId, sessionId, deliverableId, turnId,
                    incomingAction, revision, source, toolName, toolCallId,
                    hookEventName, occurredAt);
            return;
        }
        String mergedAction = mergeTurnAction(existingAction.get(), incomingAction);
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

    private Optional<String> findTurnAttributionAction(String tenantId, String sessionId,
            String deliverableId, String turnId) {
        List<String> rows = jdbc.queryForList(
                "SELECT action FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id = ? AND turn_id = ?",
                String.class, tenantId, sessionId, deliverableId, turnId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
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
                || "DELETED".equals(status) || "DELETING".equals(status) || "IMPORTING".equals(status)) {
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

    private void insertTurnAttribution(String tenantId, String sessionId,
            String deliverableId, String turnId, String action,
            long revision, String source, String toolName, String toolCallId,
            String hookEventName, long occurredAt) {
        jdbc.update(
                "INSERT INTO ma_session_deliverable_turn"
                        + " (tenant_id, session_id, deliverable_id, turn_id,"
                        + " action, revision, source, tool_name, tool_call_id,"
                        + " hook_event_name, occurred_at)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tenantId, sessionId, deliverableId, turnId, action,
                revision, source, toolName, toolCallId, hookEventName,
                occurredAt);
    }

    private DeliverableRecord withLoadedAttributions(String tenantId,
            String sessionId, RawDeliverable row) {
        Map<String, List<TurnAttributionRecord>> attributions = loadAttributions(
                tenantId, sessionId, List.of(row.deliverableId()));
        return row.withAttributions(
                attributions.getOrDefault(row.deliverableId(), List.of()));
    }

    private Map<String, List<TurnAttributionRecord>> loadAttributions(
            String tenantId, String sessionId, List<String> deliverableIds) {
        return DeliverableRowMappers.loadAttributions(jdbc, attributionMapper,
                tenantId, sessionId, deliverableIds, MAX_TURN_ATTRIBUTIONS);
    }

    private String writeMetadata(Map<String, Object> metadata) {
        return DeliverableRowMappers.writeMetadata(objectMapper, metadata);
    }
}
