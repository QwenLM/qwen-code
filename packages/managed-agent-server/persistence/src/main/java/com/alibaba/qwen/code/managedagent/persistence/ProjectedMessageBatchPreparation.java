package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedBatch;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedUpload;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.ProjectedItem;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.StoredBody;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.VerifiedExistingBody;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Runs OSS GET/PUT work for {@link AgentMessageProjection#materializeNextBatch} outside the
 * {@code READ_COMMITTED} write transaction and {@code ma_event_stream FOR UPDATE} lock so remote
 * object-store latency cannot hold database connections or stall concurrent event appenders.
 */
final class ProjectedMessageBatchPreparation {
    private static final Logger LOG = LoggerFactory.getLogger(ProjectedMessageBatchPreparation.class);
    static final int MAX_PREPARED_ATTEMPTS = 3;

    private ProjectedMessageBatchPreparation() {
    }

    static MaterializationResult materializeNextBatch(
            AgentMessageProjection projection,
            TransactionTemplate projectionTx,
            JdbcTemplate jdbc,
            AgentStoreRows storeRows,
            AgentEventJournal eventJournal,
            ToolPublicationObjectStore objects,
            ManagedAgentSettings settings,
            String tenantId,
            String sessionId,
            int limit) {
        Map<String, VerifiedExistingBody> verifiedExisting = new HashMap<>();
        for (int attempt = 0; attempt < MAX_PREPARED_ATTEMPTS; attempt++) {
            Snapshot snapshot = readUnlockedSnapshot(jdbc, storeRows, eventJournal, tenantId, sessionId, limit);
            if (snapshot == null) {
                return projectionTx.execute(
                        status -> projection.materializeNextBatchLocked(
                                tenantId, sessionId, limit, PreparedBatch.EMPTY));
            }
            if (snapshot.retired() || snapshot.events().isEmpty()) {
                return new MaterializationResult(false, snapshot.coveredSequence());
            }

            // 1. Fetch existing external bodies outside any DB transaction or open connection.
            Map<String, byte[]> prefetchedBodies = new HashMap<>(
                    prefetchBodies(objects, snapshot.existingResources()));

            // 2. Simulate batch flushes in memory to discover all >64 KiB bodies to store.
            Map<String, PendingBody> pendingBodies = simulateLargeBodies(
                    projection, storeRows, tenantId, sessionId, snapshot, prefetchedBodies);

            // 3. Check if any planned resource_id already exists in ma_resource, then verify/upload outside tx.
            List<PreparedUpload> uploaded = new ArrayList<>();
            try {
                Map<String, PreparedUpload> preUploaded = prepareUploads(
                        jdbc, objects, settings, tenantId, sessionId, pendingBodies, verifiedExisting, uploaded);

                long throughSequence = snapshot.events().getLast().sequence();
                PreparedBatch prepared = new PreparedBatch(
                        true,
                        snapshot.coveredSequence(),
                        throughSequence,
                        prefetchedBodies,
                        preUploaded,
                        verifiedExisting);
                return projectionTx.execute(
                        status -> projection.materializeNextBatchLocked(tenantId, sessionId, limit, prepared));
            } catch (PreparedBatchDriftException drift) {
                if (drift.existingCheck() != null) {
                    ExistingOssCheck check = drift.existingCheck();
                    verifyExistingOssBody(objects, check.resourceId(), check.objectKey(),
                            check.byteLength(), check.sha256(), verifiedExisting);
                }
            } finally {
                cleanupUncommitted(objects, uploaded);
            }
        }
        LOG.warn("Projection batch preparation drifted after {} attempts; falling back to locked pass"
                        + " tenant={} session={}",
                MAX_PREPARED_ATTEMPTS, tenantId, sessionId);
        return projectionTx.execute(
                status -> projection.materializeNextBatchLocked(tenantId, sessionId, limit, PreparedBatch.EMPTY));
    }

    static Map<String, PreparedUpload> prepareUploads(
            JdbcTemplate jdbc,
            ToolPublicationObjectStore objects,
            ManagedAgentSettings settings,
            String tenantId,
            String sessionId,
            Map<String, PendingBody> pendingBodies,
            Map<String, VerifiedExistingBody> verifiedExisting,
            List<PreparedUpload> uploaded) {
        if (pendingBodies.isEmpty()) {
            return Map.of();
        }
        Map<String, StoredBody> alreadyPresent = readExistingResources(
                jdbc, tenantId, sessionId, pendingBodies.keySet());
        Map<String, PreparedUpload> preUploaded = new LinkedHashMap<>();
        for (var entry : pendingBodies.entrySet()) {
            String resourceId = entry.getKey();
            PendingBody body = entry.getValue();
            StoredBody existing = alreadyPresent.get(resourceId);
            if (existing != null && "OSS_OBJECT".equals(existing.storageKind())) {
                verifyExistingOssBody(objects, resourceId, existing.objectKey(),
                        existing.byteLength(), existing.sha256(), verifiedExisting);
                continue;
            }
            if (existing != null) {
                continue;
            }
            String key = ProjectedMessageParts.newOssObjectKey(
                    settings, tenantId, sessionId, body.itemId(), body.revision(), body.digest());
            PreparedUpload upload = new PreparedUpload(
                    resourceId, key, new AtomicBoolean(false), new AtomicBoolean(false));
            uploaded.add(upload);
            objects.putIfAbsent(key, body.bytes());
            preUploaded.put(resourceId, upload);
        }
        return preUploaded;
    }

    private static Snapshot readUnlockedSnapshot(JdbcTemplate jdbc, AgentStoreRows storeRows,
            AgentEventJournal eventJournal, String tenantId, String sessionId, int limit) {
        List<Long> coveredRows = jdbc.query(
                "SELECT covered_sequence FROM ma_event_stream"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                        + " AND stream_id = ''",
                (row, index) -> row.getLong("covered_sequence"),
                tenantId, sessionId);
        List<Boolean> retiredRows = jdbc.query(
                "SELECT retired_at FROM ma_session"
                        + " WHERE session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                (row, index) -> row.getObject("retired_at") != null,
                tenantId, sessionId);
        if (retiredRows.isEmpty() || coveredRows.isEmpty()) {
            return null;
        }
        long covered = coveredRows.getFirst();
        if (retiredRows.getFirst()) {
            return new Snapshot(covered, true, List.of(), Map.of(), Map.of(), Map.of());
        }
        List<EventRecord> events = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ? AND sequence_id > ?"
                        + " ORDER BY sequence_id ASC LIMIT ?",
                eventJournal.eventMapper, tenantId, sessionId, covered, limit);
        if (events.isEmpty()) {
            return new Snapshot(covered, false, List.of(), Map.of(), Map.of(), Map.of());
        }
        Set<String> itemIds = new LinkedHashSet<>();
        Map<String, List<Map<String, Object>>> fallbackTurnInputs = new HashMap<>();
        for (EventRecord event : events) {
            switch (event.type()) {
                case "item.output_text.delta", "item.reasoning.delta" -> {
                    String text = AgentMessageProjection.string(event.data().get("text"));
                    if (text != null && !text.isEmpty()) {
                        String itemId = AgentMessageProjection.string(event.data().get("itemId"));
                        itemIds.add(itemId != null ? itemId : EventIdentity.assistantItemId(event.turnId()));
                    }
                }
                case "turn.accepted", "item.input.added" -> {
                    String itemId = AgentMessageProjection.string(event.data().get("itemId"));
                    itemIds.add(itemId != null ? itemId : StoreModels.inputItemId(event.turnId()));
                    if (AgentMessageProjection.inputData(event.data().get("input")).isEmpty()
                            && !fallbackTurnInputs.containsKey(event.turnId())) {
                        fallbackTurnInputs.put(event.turnId(),
                                storeRows.requireTurn(tenantId, sessionId, event.turnId()).input());
                    }
                }
                default -> {
                    // Other event types do not load ma_message parts.
                }
            }
        }
        Map<String, RawMessageState> existingItems = new LinkedHashMap<>();
        Set<String> resourceIds = new LinkedHashSet<>();
        if (!itemIds.isEmpty()) {
            List<Object> args = new ArrayList<>(itemIds.size() + 2);
            args.add(tenantId);
            args.add(sessionId);
            args.addAll(itemIds);
            List<RawMessageState> rows = jdbc.query(
                    "SELECT item_id, turn_id, item_status, parts_json, body_resource_ref, revision"
                            + " FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id IN ("
                            + AgentStoreRows.placeholders(itemIds.size()) + ")",
                    (row, index) -> new RawMessageState(
                            row.getString("item_id"),
                            row.getString("turn_id"),
                            row.getString("item_status"),
                            row.getString("parts_json"),
                            row.getString("body_resource_ref"),
                            row.getLong("revision")),
                    args.toArray());
            for (RawMessageState row : rows) {
                existingItems.put(row.itemId(), row);
                if (row.bodyResourceRef() != null) {
                    String resourceId = ManagedIdentityRef.decode(
                            row.bodyResourceRef().getBytes(StandardCharsets.US_ASCII)).get(2);
                    resourceIds.add(resourceId);
                }
            }
        }
        Map<String, StoredBody> existingResources = resourceIds.isEmpty()
                ? Map.of()
                : readExistingResources(jdbc, tenantId, sessionId, resourceIds);
        return new Snapshot(covered, false, events, existingItems, existingResources, fallbackTurnInputs);
    }

    static Map<String, StoredBody> readExistingResources(JdbcTemplate jdbc,
            String tenantId, String sessionId, Set<String> resourceIds) {
        List<Object> args = new ArrayList<>(resourceIds.size() + 3);
        args.add(tenantId);
        args.add(sessionId);
        args.add(ProjectedMessageParts.MANAGED_MESSAGE_PARTS_KIND);
        args.addAll(resourceIds);
        Map<String, StoredBody> result = new HashMap<>();
        jdbc.query(
                "SELECT resource_id, storage_kind, inline_bytes, object_key, byte_length, sha256"
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND kind = ?"
                        + " AND schema_version = 1 AND state = 'REFERENCED' AND deletion_operation_ref IS NULL"
                        + " AND resource_id IN (" + AgentStoreRows.placeholders(resourceIds.size()) + ")",
                row -> {
                    String id = row.getString("resource_id");
                    result.put(id, ProjectedMessageParts.readStoredBodyRow(row));
                },
                args.toArray());
        return result;
    }

    static Map<String, byte[]> prefetchBodies(ToolPublicationObjectStore objects,
            Map<String, StoredBody> resources) {
        if (resources.isEmpty()) {
            return Map.of();
        }
        Map<String, byte[]> resolved = new HashMap<>(resources.size() * 2);
        for (var entry : resources.entrySet()) {
            resolved.put(entry.getKey(), ProjectedMessageParts.resolveStoredBody(objects, entry.getValue()));
        }
        return resolved;
    }

    static void verifyExistingOssBody(ToolPublicationObjectStore objects, String resourceId,
            String objectKey, long byteLength, String sha256,
            Map<String, VerifiedExistingBody> verifiedExisting) {
        VerifiedExistingBody current = verifiedExisting.get(resourceId);
        if (current != null && Objects.equals(current.objectKey(), objectKey)) {
            return;
        }
        if (objectKey == null) {
            verifiedExisting.put(resourceId, new VerifiedExistingBody(null, null));
            return;
        }
        try {
            byte[] bytes = ProjectedMessageParts.readExternalObjectBytes(
                    objects, objectKey, byteLength, sha256, "unavailable", "mismatch");
            verifiedExisting.put(resourceId, new VerifiedExistingBody(objectKey, bytes));
        } catch (IllegalStateException unavailableOrMismatch) {
            LOG.warn("Verification of existing external message body failed resource={} key={} reason={}",
                    resourceId, objectKey, unavailableOrMismatch.getMessage(), unavailableOrMismatch);
            verifiedExisting.put(resourceId, new VerifiedExistingBody(objectKey, null));
        }
    }

    private static Map<String, PendingBody> simulateLargeBodies(
            AgentMessageProjection projection,
            AgentStoreRows storeRows,
            String tenantId,
            String sessionId,
            Snapshot snapshot,
            Map<String, byte[]> prefetchedBodies) {
        Map<String, SimulatedRow> table = new LinkedHashMap<>();
        for (var entry : snapshot.existingItems().entrySet()) {
            RawMessageState raw = entry.getValue();
            List<ItemPartRecord> parts;
            if (raw.bodyResourceRef() == null) {
                parts = projection.readParts(raw.partsJson());
            } else {
                String resourceId = ManagedIdentityRef.decode(
                        raw.bodyResourceRef().getBytes(StandardCharsets.US_ASCII)).get(2);
                byte[] body = prefetchedBodies.get(resourceId);
                if (body == null) {
                    throw new IllegalStateException("Message body resource is unavailable.");
                }
                parts = projection.readParts(new String(body, StandardCharsets.UTF_8));
            }
            table.put(entry.getKey(), new SimulatedRow(
                    raw.turnId(), raw.status(), raw.revision(), raw.bodyResourceRef(), parts));
        }

        Map<String, ProjectedItem> projectedParts = new LinkedHashMap<>();
        Map<String, PendingBody> pending = new LinkedHashMap<>();
        long expected = snapshot.coveredSequence() + 1;
        for (EventRecord event : snapshot.events()) {
            if (event.sequence() != expected) {
                flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending, prefetchedBodies);
            }
            switch (event.type()) {
                case "turn.accepted", "item.input.added" -> {
                    List<Map<String, Object>> input = AgentMessageProjection.inputData(event.data().get("input"));
                    if (input.isEmpty()) {
                        input = snapshot.fallbackTurnInputs().getOrDefault(event.turnId(), List.of());
                    }
                    String itemId = AgentMessageProjection.string(event.data().get("itemId"));
                    if (itemId == null) {
                        itemId = StoreModels.inputItemId(event.turnId());
                    }
                    if (projectedParts.containsKey(itemId)) {
                        flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending,
                                prefetchedBodies);
                    }
                    SimulatedRow existing = table.get(itemId);
                    if (existing == null) {
                        table.put(itemId, new SimulatedRow(event.turnId(), "completed", 1L, null, List.of()));
                    } else {
                        existing.status = "completed";
                        existing.revision++;
                    }
                    for (int index = 0; index < input.size(); index++) {
                        Map<String, Object> block = input.get(index);
                        String text = AgentMessageProjection.string(block.get("text"));
                        if (text == null) {
                            text = WorkflowLaunchSummary.text(block);
                        }
                        if (text == null) {
                            continue;
                        }
                        String partId = "part_"
                                + ("item.input.added".equals(event.type()) ? itemId : event.turnId())
                                + "_input_" + index;
                        loadSimulated(itemId, table, projectedParts)
                                .changePart(event, partId, "input_text", text, false);
                    }
                }
                case "user_shell.completed", "context.compacted" ->
                        flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending,
                                prefetchedBodies);
                case "item.output_text.delta", "item.reasoning.delta" -> {
                    String text = AgentMessageProjection.string(event.data().get("text"));
                    if (text != null && !text.isEmpty()) {
                        String partType = "item.reasoning.delta".equals(event.type()) ? "reasoning" : "output_text";
                        String itemId = AgentMessageProjection.string(event.data().get("itemId"));
                        if (itemId == null) {
                            itemId = EventIdentity.assistantItemId(event.turnId());
                        }
                        ProjectedItem item = loadSimulated(itemId, table, projectedParts);
                        String partId = event.contentPartId();
                        if (partId == null) {
                            partId = item.firstPartIdOfType(partType);
                            if (partId == null) {
                                partId = EventIdentity.textPartId(event.turnId(), partType, event.sequence());
                            }
                        }
                        item.recordTextDelta(event);
                        item.changePart(event, partId, partType, text, true);
                    }
                }
                case "item.tool_call.updated", "item.tool_result.updated" -> {
                    String itemId = EventIdentity.toolItemId(event.turnId(), event.sequence(), event.data());
                    if (projectedParts.containsKey(itemId)) {
                        flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending,
                                prefetchedBodies);
                    }
                }
                case "turn.completed", "turn.failed", "turn.cancelled" -> {
                    flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending, prefetchedBodies);
                    String settledStatus = switch (event.type()) {
                        case "turn.completed" -> "completed";
                        case "turn.cancelled" -> "cancelled";
                        default -> "failed";
                    };
                    for (SimulatedRow row : table.values()) {
                        if (event.turnId().equals(row.turnId) && "in_progress".equals(row.status)) {
                            row.status = settledStatus;
                            row.revision++;
                        }
                    }
                }
                default -> {
                    // No message parts mutated.
                }
            }
            expected = event.sequence() + 1;
        }
        flushSimulated(storeRows, tenantId, sessionId, projectedParts, table, pending, prefetchedBodies);
        return pending;
    }

    private static ProjectedItem loadSimulated(String itemId,
            Map<String, SimulatedRow> table, Map<String, ProjectedItem> projectedParts) {
        return projectedParts.computeIfAbsent(itemId, key -> {
            SimulatedRow row = table.get(key);
            if (row == null) {
                return new ProjectedItem(new ArrayList<>(), false, 1, null);
            }
            return new ProjectedItem(new ArrayList<>(row.parts), true, row.revision, row.bodyResourceRef);
        });
    }

    private static void flushSimulated(AgentStoreRows storeRows, String tenantId, String sessionId,
            Map<String, ProjectedItem> projectedParts, Map<String, SimulatedRow> table,
            Map<String, PendingBody> pending, Map<String, byte[]> prefetchedBodies) {
        if (projectedParts.isEmpty()) {
            return;
        }
        for (var entry : projectedParts.entrySet()) {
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
                resourceRef = resourceId;
                pending.putIfAbsent(resourceId, new PendingBody(itemId, revision, digest, bytes));
                prefetchedBodies.putIfAbsent(resourceId, bytes);
            }
            SimulatedRow row = table.get(itemId);
            if (row == null) {
                table.put(itemId, new SimulatedRow(
                        projected.turnId, projected.status, revision, resourceRef, records));
            } else {
                if (projected.pendingWrite) {
                    row.turnId = projected.turnId;
                    row.status = projected.status;
                    row.revision = revision;
                }
                row.bodyResourceRef = resourceRef;
                row.parts = records;
            }
        }
        projectedParts.clear();
    }

    static void cleanupUncommitted(ToolPublicationObjectStore objects, List<PreparedUpload> uploads) {
        for (PreparedUpload upload : uploads) {
            if (!upload.committed().get()) {
                ProjectedMessageParts.deleteQuietly(objects, upload.objectKey(), upload.cleaned());
            }
        }
    }

    record ExistingOssCheck(String resourceId, String objectKey, long byteLength, String sha256) {}

    static final class PreparedBatchDriftException extends RuntimeException {
        private final ExistingOssCheck existingCheck;

        PreparedBatchDriftException() {
            this(null);
        }

        PreparedBatchDriftException(ExistingOssCheck existingCheck) {
            super("Prepared projection batch drifted");
            this.existingCheck = existingCheck;
        }

        ExistingOssCheck existingCheck() {
            return existingCheck;
        }
    }

    private record Snapshot(
            long coveredSequence,
            boolean retired,
            List<EventRecord> events,
            Map<String, RawMessageState> existingItems,
            Map<String, StoredBody> existingResources,
            Map<String, List<Map<String, Object>>> fallbackTurnInputs) {}

    private record RawMessageState(
            String itemId, String turnId, String status,
            String partsJson, String bodyResourceRef, long revision) {}

    record PendingBody(String itemId, long revision, String digest, byte[] bytes) {}

    private static final class SimulatedRow {
        private String turnId;
        private String status;
        private long revision;
        private String bodyResourceRef;
        private List<ItemPartRecord> parts;

        private SimulatedRow(String turnId, String status, long revision,
                String bodyResourceRef, List<ItemPartRecord> parts) {
            this.turnId = turnId;
            this.status = status;
            this.revision = revision;
            this.bodyResourceRef = bodyResourceRef;
            this.parts = parts;
        }
    }
}
