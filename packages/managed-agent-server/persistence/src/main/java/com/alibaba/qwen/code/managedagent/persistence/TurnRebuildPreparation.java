package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity.Identity;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AssistantTextReconciliation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageBatchPreparation.ExistingOssCheck;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageBatchPreparation.PendingBody;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageBatchPreparation.PreparedBatchDriftException;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedBatch;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedUpload;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.ProjectedItem;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.StoredBody;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.VerifiedExistingBody;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.function.Predicate;

/**
 * Runs OSS GET/PUT work for {@link AgentMessageProjection#rebuildTurnText} outside the
 * turn-reconciliation write transaction and its row locks.
 */
final class TurnRebuildPreparation {
    private static final Logger LOG = LoggerFactory.getLogger(TurnRebuildPreparation.class);

    private TurnRebuildPreparation() {
    }

    static void retractContinuationOutput(TransactionTemplate turnTx, JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection projection, String tenantId, String sessionId,
            String turnId, String harnessBootId, String eventEpoch, long fromSourceId,
            Consumer<PreparedBatch> lockedAction) {
        if (turnTx == null || TransactionSynchronizationManager.isActualTransactionActive()) {
            lockedAction.accept(PreparedBatch.EMPTY);
            return;
        }
        if (!projection.ossEnabled() || harnessBootId == null || harnessBootId.isBlank()
                || eventEpoch == null || eventEpoch.isBlank()) {
            turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
            return;
        }
        String sourcePrefix = harnessBootId + ":" + eventEpoch + ":";
        String reconciliationKey = "reconcile:" + sourcePrefix + turnId;
        runPreparedRebuild(turnTx, jdbc, storeRows, eventJournal, projection,
                tenantId, sessionId, turnId,
                () -> resolveRetractionStage(jdbc, eventJournal, tenantId, sessionId, turnId,
                        reconciliationKey,
                        event -> TurnDeltaReconciliation.matchesRetraction(event.sourceKey(), sourcePrefix, null,
                                false, fromSourceId, null),
                        true),
                lockedAction);
    }

    static void retractHarnessTurnOutput(TransactionTemplate turnTx, JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection projection, String tenantId, String sessionId,
            String turnId, String eventEpoch, long fromSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId, String messageId,
            Consumer<PreparedBatch> lockedAction) {
        if (turnTx == null || TransactionSynchronizationManager.isActualTransactionActive()) {
            lockedAction.accept(PreparedBatch.EMPTY);
            return;
        }
        if (!projection.ossEnabled()) {
            turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
            return;
        }
        boolean bounded = throughSourceId != null;
        runPreparedRebuild(turnTx, jdbc, storeRows, eventJournal, projection,
                tenantId, sessionId, turnId,
                () -> {
                    String bootId = sourceBootId;
                    if (!bounded) {
                        List<String> bootIds = jdbc.query(
                                "SELECT harness_boot_id FROM ma_session"
                                        + " WHERE session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                                (row, index) -> row.getString("harness_boot_id"),
                                tenantId, sessionId);
                        if (bootIds.isEmpty()) {
                            return null;
                        }
                        bootId = bootIds.getFirst();
                    }
                    String sourcePrefix = bootId + ":" + (bounded ? sourceEventEpoch : eventEpoch) + ":";
                    String reconciliationKey = "reconcile:inband:" + sourcePrefix + turnId
                            + ":" + fromSourceId + (bounded ? ":" + throughSourceId : "")
                            + (messageId != null ? ":" + messageId : "");
                    return resolveRetractionStage(jdbc, eventJournal, tenantId, sessionId, turnId,
                            reconciliationKey,
                            event -> TurnDeltaReconciliation.matchesRetraction(event.sourceKey(),
                                    sourcePrefix, messageId, bounded, fromSourceId, throughSourceId),
                            false);
                },
                lockedAction);
    }

    static void recordHarnessEvents(TransactionTemplate turnTx, JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection projection, String tenantId, String sessionId,
            String turnId, List<HarnessEvent> events, Consumer<PreparedBatch> lockedAction) {
        if (turnTx == null || TransactionSynchronizationManager.isActualTransactionActive()) {
            lockedAction.accept(PreparedBatch.EMPTY);
            return;
        }
        if (!projection.ossEnabled() || !hasTextReconciliation(events)) {
            turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
            return;
        }
        runPreparedRebuild(turnTx, jdbc, storeRows, eventJournal, projection,
                tenantId, sessionId, turnId,
                () -> resolveReconciliationStages(jdbc, eventJournal, tenantId, sessionId, turnId, events),
                lockedAction);
    }

    private static boolean hasTextReconciliation(List<HarnessEvent> events) {
        for (HarnessEvent event : events) {
            AssistantTextReconciliation rec = event.textReconciliation();
            if (rec != null && rec.text() != null && !rec.text().isEmpty()) {
                return true;
            }
        }
        return false;
    }

    private static List<Set<Long>> resolveRetractionStage(JdbcTemplate jdbc, AgentEventJournal eventJournal,
            String tenantId, String sessionId, String turnId, String reconciliationKey,
            Predicate<EventRecord> matcher, boolean skipWhenEmpty) {
        if (eventJournal.hasSourceEvent(tenantId, sessionId, reconciliationKey)) {
            return null;
        }
        List<EventRecord> deltas = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND event_type IN ('item.output_text.delta', 'item.reasoning.delta')"
                        + " ORDER BY sequence_id ASC",
                eventJournal.eventMapper, tenantId, sessionId, turnId);
        Set<Long> blanked = new LinkedHashSet<>();
        for (EventRecord event : deltas) {
            if (matcher.test(event)) {
                blanked.add(event.sequence());
            }
        }
        return skipWhenEmpty && blanked.isEmpty() ? null : List.of(blanked);
    }

    private static List<Set<Long>> resolveReconciliationStages(JdbcTemplate jdbc, AgentEventJournal eventJournal,
            String tenantId, String sessionId, String turnId, List<HarnessEvent> events) {
        List<TurnCursor> cursors = jdbc.query(
                "SELECT harness_last_event_id, harness_last_delta_id FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                (row, index) -> new TurnCursor(
                        row.getObject("harness_last_event_id", Long.class),
                        row.getLong("harness_last_delta_id")),
                tenantId, sessionId, turnId);
        if (cursors.isEmpty()) {
            return null;
        }
        TurnCursor cursor = cursors.getFirst();
        long lastSourceId = cursor.lastEventId() == null ? 0 : cursor.lastEventId();
        long lastDeltaId = cursor.lastDeltaId();
        List<HarnessEvent> accepted = new ArrayList<>();
        for (HarnessEvent event : events) {
            if (event.ephemeralDelta()) {
                if (event.sourceId() >= lastSourceId && event.deltaId() > lastDeltaId) {
                    accepted.add(event);
                    lastDeltaId = event.deltaId();
                }
            } else if (event.sourceId() > lastSourceId) {
                accepted.add(event);
                lastSourceId = event.sourceId();
            }
        }
        if (!hasTextReconciliation(accepted)) {
            return List.of();
        }
        List<EventRecord> turnDeltas = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND event_type = 'item.output_text.delta' ORDER BY sequence_id ASC",
                eventJournal.eventMapper, tenantId, sessionId, turnId);
        Map<String, List<EventRecord>> deltasByMessageId = new LinkedHashMap<>();
        for (EventRecord delta : turnDeltas) {
            String msgId = TurnDeltaReconciliation.ephemeralMessageId(delta.sourceKey());
            if (msgId != null) {
                deltasByMessageId.computeIfAbsent(msgId, ignored -> new ArrayList<>()).add(delta);
            }
        }
        List<Set<Long>> stages = new ArrayList<>();
        for (HarnessEvent event : accepted) {
            AssistantTextReconciliation rec = event.textReconciliation();
            if (rec == null || rec.text() == null || rec.text().isEmpty()) {
                continue;
            }
            String tailKey = "reconcile:tail:" + turnId + ":" + rec.messageId() + ":" + event.sourceId();
            if (eventJournal.hasSourceEvent(tenantId, sessionId, tailKey)) {
                continue;
            }
            List<EventRecord> matched = deltasByMessageId.getOrDefault(rec.messageId(), List.of());
            StringBuilder existing = new StringBuilder();
            for (EventRecord delta : matched) {
                Object piece = delta.data().get("text");
                if (piece instanceof String text && !text.isEmpty()) {
                    existing.append(text);
                }
            }
            String projectedPrefix = existing.toString();
            String fullText = rec.text();
            if (fullText.equals(projectedPrefix) || fullText.startsWith(projectedPrefix) || matched.isEmpty()) {
                continue;
            }
            Set<Long> blanked = new LinkedHashSet<>();
            for (EventRecord delta : matched) {
                blanked.add(delta.sequence());
            }
            stages.add(blanked);
            deltasByMessageId.remove(rec.messageId());
        }
        return stages;
    }

    private static void runPreparedRebuild(TransactionTemplate turnTx, JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection projection, String tenantId, String sessionId,
            String turnId, StageResolver resolver, Consumer<PreparedBatch> lockedAction) {
        ToolPublicationObjectStore objects = projection.objects();
        ManagedAgentSettings settings = projection.settings();
        Map<String, VerifiedExistingBody> verifiedExisting = new HashMap<>();
        for (int attempt = 0; attempt < ProjectedMessageBatchPreparation.MAX_PREPARED_ATTEMPTS; attempt++) {
            List<Set<Long>> stages = resolver.resolve();
            if (stages == null) {
                turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
                return;
            }
            List<Long> coveredRows = jdbc.query(
                    "SELECT covered_sequence FROM ma_event_stream"
                            + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                            + " AND stream_id = ''",
                    (row, index) -> row.getLong("covered_sequence"),
                    tenantId, sessionId);
            if (coveredRows.isEmpty()) {
                turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
                return;
            }
            long covered = coveredRows.getFirst();
            List<PreparedUpload> uploaded = new ArrayList<>();
            try {
                PreparedBatch prepared = stages.isEmpty()
                        ? new PreparedBatch(true, covered, -1L, Map.of(), Map.of(), verifiedExisting)
                        : prepareRebuildStages(jdbc, storeRows, eventJournal, projection, objects, settings,
                                tenantId, sessionId, turnId, covered, stages, verifiedExisting, uploaded);
                turnTx.executeWithoutResult(status -> lockedAction.accept(prepared));
                return;
            } catch (PreparedBatchDriftException drift) {
                if (drift.existingCheck() != null) {
                    ExistingOssCheck check = drift.existingCheck();
                    ProjectedMessageBatchPreparation.verifyExistingOssBody(objects, check.resourceId(),
                            check.objectKey(), check.byteLength(), check.sha256(), verifiedExisting);
                }
            } finally {
                ProjectedMessageBatchPreparation.cleanupUncommitted(objects, uploaded);
            }
        }
        LOG.warn("Turn rebuild preparation drifted after {} attempts; falling back to locked pass"
                        + " tenant={} session={} turn={}",
                ProjectedMessageBatchPreparation.MAX_PREPARED_ATTEMPTS, tenantId, sessionId, turnId);
        turnTx.executeWithoutResult(status -> lockedAction.accept(PreparedBatch.EMPTY));
    }

    private static PreparedBatch prepareRebuildStages(JdbcTemplate jdbc, AgentStoreRows storeRows,
            AgentEventJournal eventJournal, AgentMessageProjection projection,
            ToolPublicationObjectStore objects, ManagedAgentSettings settings,
            String tenantId, String sessionId, String turnId, long covered,
            List<Set<Long>> stages, Map<String, VerifiedExistingBody> verifiedExisting,
            List<PreparedUpload> uploaded) {
        List<RawRebuildRow> assistantRows = jdbc.query(
                "SELECT item_id, parts_json, body_resource_ref, revision FROM ma_message"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND item_role = 'assistant' AND item_type = 'message'",
                (row, index) -> new RawRebuildRow(row.getString("item_id"), row.getString("parts_json"),
                        row.getString("body_resource_ref"), row.getLong("revision")),
                tenantId, sessionId, turnId);
        List<EventRecord> turnEvents = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND turn_id = ?"
                        + " AND sequence_id <= ? AND event_type IN ('item.output_text.delta',"
                        + " 'item.reasoning.delta', 'turn.completed', 'turn.failed', 'turn.cancelled')"
                        + " ORDER BY sequence_id",
                eventJournal.eventMapper, tenantId, sessionId, turnId, covered);

        Set<String> assistantItemIds = new LinkedHashSet<>();
        Set<String> resourceIds = new LinkedHashSet<>();
        for (RawRebuildRow raw : assistantRows) {
            assistantItemIds.add(raw.itemId());
            collectResourceId(raw.resourceRef(), resourceIds);
        }
        Set<String> extraItemIds = new LinkedHashSet<>();
        for (EventRecord event : turnEvents) {
            if ("item.output_text.delta".equals(event.type()) || "item.reasoning.delta".equals(event.type())) {
                String text = AgentMessageProjection.string(event.data().get("text"));
                if (text != null && !text.isEmpty()) {
                    String itemId = AgentMessageProjection.string(event.data().get("itemId"));
                    if (itemId == null) {
                        itemId = EventIdentity.assistantItemId(event.turnId());
                    }
                    if (!assistantItemIds.contains(itemId)) {
                        extraItemIds.add(itemId);
                    }
                }
            }
        }
        List<RawRebuildRow> extraRows = List.of();
        if (!extraItemIds.isEmpty()) {
            List<Object> args = new ArrayList<>(extraItemIds.size() + 2);
            args.add(tenantId);
            args.add(sessionId);
            args.addAll(extraItemIds);
            extraRows = jdbc.query(
                    "SELECT item_id, parts_json, body_resource_ref, revision FROM ma_message"
                            + " WHERE tenant_id = ? AND session_id = ? AND item_id IN ("
                            + AgentStoreRows.placeholders(extraItemIds.size()) + ")",
                    (row, index) -> new RawRebuildRow(row.getString("item_id"), row.getString("parts_json"),
                            row.getString("body_resource_ref"), row.getLong("revision")),
                    args.toArray());
            for (RawRebuildRow raw : extraRows) {
                collectResourceId(raw.resourceRef(), resourceIds);
            }
        }
        Map<String, StoredBody> existingResources = resourceIds.isEmpty()
                ? Map.of()
                : ProjectedMessageBatchPreparation.readExistingResources(jdbc, tenantId, sessionId, resourceIds);
        Map<String, byte[]> prefetchedBodies = new HashMap<>(
                ProjectedMessageBatchPreparation.prefetchBodies(objects, existingResources));

        Map<String, SimulatedRow> currentAssistantRows = new LinkedHashMap<>();
        for (RawRebuildRow raw : assistantRows) {
            currentAssistantRows.put(raw.itemId(), new SimulatedRow(
                    decodeParts(projection, raw, prefetchedBodies), raw.resourceRef(), raw.revision()));
        }
        Map<String, SimulatedRow> extraItemRows = new LinkedHashMap<>();
        for (RawRebuildRow raw : extraRows) {
            extraItemRows.put(raw.itemId(), new SimulatedRow(
                    decodeParts(projection, raw, prefetchedBodies), raw.resourceRef(), raw.revision()));
        }

        long minFirstBlanked = Long.MAX_VALUE;
        for (Set<Long> stage : stages) {
            for (long seq : stage) {
                minFirstBlanked = Math.min(minFirstBlanked, seq);
            }
        }
        List<SimulatedEvent> sessionTail = List.of();
        if (minFirstBlanked <= covered) {
            List<EventRecord> tailEvents = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                            + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                            + " AND tenant_id = ? AND session_id = ? AND sequence_id >= ?"
                            + " AND sequence_id <= ? ORDER BY sequence_id ASC",
                    eventJournal.eventMapper, tenantId, sessionId, minFirstBlanked - 1, covered);
            sessionTail = new ArrayList<>(tailEvents.size());
            for (EventRecord event : tailEvents) {
                sessionTail.add(new SimulatedEvent(event));
            }
        }

        Map<String, PendingBody> pendingBodies = new LinkedHashMap<>();
        Set<Long> blankedSequences = new HashSet<>();
        Map<Long, String> reassignedPartIds = new HashMap<>();
        for (Set<Long> stage : stages) {
            long stageFirstBlanked = Long.MAX_VALUE;
            for (long seq : stage) {
                stageFirstBlanked = Math.min(stageFirstBlanked, seq);
                blankedSequences.add(seq);
            }
            if (stageFirstBlanked <= covered && !sessionTail.isEmpty()) {
                simulateReassignIdentity(sessionTail, stageFirstBlanked, blankedSequences, reassignedPartIds);
            }
            simulateRebuildStage(storeRows, tenantId, sessionId, turnId, turnEvents,
                    currentAssistantRows, extraItemRows, blankedSequences, reassignedPartIds,
                    pendingBodies, prefetchedBodies);
        }

        Map<String, PreparedUpload> preUploaded = ProjectedMessageBatchPreparation.prepareUploads(
                jdbc, objects, settings, tenantId, sessionId, pendingBodies, verifiedExisting, uploaded);
        return new PreparedBatch(true, covered, -1L, prefetchedBodies, preUploaded, verifiedExisting);
    }

    private static void simulateReassignIdentity(List<SimulatedEvent> sessionTail, long fromSequence,
            Set<Long> blankedSequences, Map<Long, String> reassignedPartIds) {
        Identity previous = null;
        for (SimulatedEvent sim : sessionTail) {
            long seq = sim.event.sequence();
            if (seq < fromSequence - 1) {
                continue;
            }
            if (seq < fromSequence) {
                previous = new Identity(sim.event.type(), sim.itemId, sim.contentPartId);
                continue;
            }
            Map<String, Object> data = blankedSequences.contains(seq)
                    ? blankText(sim.event.data()) : sim.event.data();
            Identity identity = EventIdentity.of(sim.event.type(), sim.event.turnId(), seq, data, previous);
            sim.itemId = identity.itemId();
            sim.contentPartId = identity.contentPartId();
            reassignedPartIds.put(seq, identity.contentPartId());
            previous = identity;
        }
    }

    private static void simulateRebuildStage(AgentStoreRows storeRows, String tenantId, String sessionId,
            String turnId, List<EventRecord> turnEvents,
            Map<String, SimulatedRow> currentAssistantRows, Map<String, SimulatedRow> extraItemRows,
            Set<Long> blankedSequences, Map<Long, String> reassignedPartIds,
            Map<String, PendingBody> pendingBodies, Map<String, byte[]> prefetchedBodies) {
        Map<String, ProjectedItem> parts = new LinkedHashMap<>();
        for (var entry : currentAssistantRows.entrySet()) {
            SimulatedRow row = entry.getValue();
            List<ItemPartRecord> retained = new ArrayList<>(row.parts);
            retained.removeIf(part -> "output_text".equals(part.type()) || "reasoning".equals(part.type()));
            parts.put(entry.getKey(), new ProjectedItem(retained, true, row.revision, row.resourceRef));
        }
        EventRecord terminal = null;
        for (EventRecord event : turnEvents) {
            if ("turn.completed".equals(event.type()) || "turn.failed".equals(event.type())
                    || "turn.cancelled".equals(event.type())) {
                terminal = event;
                continue;
            }
            if (blankedSequences.contains(event.sequence())) {
                continue;
            }
            String text = AgentMessageProjection.string(event.data().get("text"));
            if (text == null || text.isEmpty()) {
                continue;
            }
            String partType = "item.reasoning.delta".equals(event.type()) ? "reasoning" : "output_text";
            String itemId = AgentMessageProjection.string(event.data().get("itemId"));
            if (itemId == null) {
                itemId = EventIdentity.assistantItemId(event.turnId());
            }
            ProjectedItem item = parts.computeIfAbsent(itemId, key -> {
                SimulatedRow extra = extraItemRows.get(key);
                return extra == null
                        ? new ProjectedItem(new ArrayList<>(), false, 1, null)
                        : new ProjectedItem(new ArrayList<>(extra.parts), true, extra.revision, extra.resourceRef);
            });
            String partId = reassignedPartIds.containsKey(event.sequence())
                    ? reassignedPartIds.get(event.sequence()) : event.contentPartId();
            if (partId == null) {
                partId = item.firstPartIdOfType(partType);
                if (partId == null) {
                    partId = EventIdentity.textPartId(event.turnId(), partType, event.sequence());
                }
            }
            item.recordTextDelta(event);
            item.changePart(event, partId, partType, text, true);
        }
        var iterator = parts.entrySet().iterator();
        while (iterator.hasNext()) {
            var entry = iterator.next();
            ProjectedItem item = entry.getValue();
            if (item.isEmpty()) {
                currentAssistantRows.remove(entry.getKey());
                extraItemRows.remove(entry.getKey());
                iterator.remove();
                continue;
            }
            long first = item.minFirstSequence();
            long last = item.maxLastSequence();
            long created = item.minCreatedAt();
            long updated = item.maxUpdatedAt();
            String status = "in_progress";
            if (terminal != null) {
                last = Math.max(last, terminal.sequence());
                updated = Math.max(updated, terminal.createdAt());
                status = switch (terminal.type()) {
                    case "turn.completed" -> "completed";
                    case "turn.cancelled" -> "cancelled";
                    default -> "failed";
                };
            }
            item.applyRebuild(turnId, first, last, created, updated, status);
        }
        for (var entry : parts.entrySet()) {
            String itemId = entry.getKey();
            ProjectedItem projected = entry.getValue();
            List<ItemPartRecord> records = projected.toPartRecords();
            byte[] bytes = storeRows.writeJson(records).getBytes(StandardCharsets.UTF_8);
            long revision = projected.revision;
            String resourceRef = null;
            if (bytes.length > 64 * 1024) {
                String digest = WorkspaceEvidenceResources.digest(bytes);
                String resourceId = ProjectedMessageParts.largeBodyResourceId(
                        tenantId, sessionId, itemId, revision, digest);
                resourceRef = ManagedIdentityRefs.resourceRef(tenantId, sessionId, resourceId);
                pendingBodies.putIfAbsent(resourceId, new PendingBody(itemId, revision, digest, bytes));
                prefetchedBodies.putIfAbsent(resourceId, bytes);
            }
            SimulatedRow nextRow = new SimulatedRow(records, resourceRef, revision);
            if (extraItemRows.containsKey(itemId)) {
                extraItemRows.put(itemId, nextRow);
            } else {
                currentAssistantRows.put(itemId, nextRow);
            }
        }
    }

    private static void collectResourceId(String resourceRef, Set<String> resourceIds) {
        if (resourceRef != null) {
            resourceIds.add(ManagedIdentityRef.decode(
                    resourceRef.getBytes(StandardCharsets.US_ASCII)).get(2));
        }
    }

    private static List<ItemPartRecord> decodeParts(AgentMessageProjection projection, RawRebuildRow raw,
            Map<String, byte[]> prefetchedBodies) {
        if (raw.resourceRef() == null) {
            return projection.readParts(raw.partsJson());
        }
        String resourceId = ManagedIdentityRef.decode(
                raw.resourceRef().getBytes(StandardCharsets.US_ASCII)).get(2);
        byte[] body = prefetchedBodies.get(resourceId);
        if (body == null) {
            throw new PreparedBatchDriftException();
        }
        return projection.readParts(new String(body, StandardCharsets.UTF_8));
    }

    private static Map<String, Object> blankText(Map<String, Object> data) {
        Map<String, Object> copy = new LinkedHashMap<>(data);
        copy.put("text", "");
        return copy;
    }

    @FunctionalInterface
    private interface StageResolver {
        List<Set<Long>> resolve();
    }

    private record TurnCursor(Long lastEventId, long lastDeltaId) {}

    private record RawRebuildRow(String itemId, String partsJson, String resourceRef, long revision) {}

    private record SimulatedRow(List<ItemPartRecord> parts, String resourceRef, long revision) {}

    private static final class SimulatedEvent {
        private final EventRecord event;
        private String itemId;
        private String contentPartId;

        private SimulatedEvent(EventRecord event) {
            this.event = event;
            this.itemId = event.itemId();
            this.contentPartId = event.contentPartId();
        }
    }
}
