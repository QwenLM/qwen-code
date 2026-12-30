package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedMessage;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedToolDetailsEntry;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Atomically ingests one ordered batch of imported Turns, Messages, and O(1) tool-detail bundles
 * directly into {@code ma_turn}, {@code ma_message}, {@code ma_resource}, and {@code ma_event_stream}
 * while bypassing {@code ma_public_event} materialization.
 */
final class SessionImportPublicBatchWriter {
    static final int INLINE_BODY_LIMIT = 64 * 1024;
    static final int MAX_IMPORTED_MESSAGE_BYTES = 2 * 1024 * 1024;
    static final int MAX_MESSAGE_ATTRIBUTES_BYTES = 64 * 1024;
    static final int MAX_TURN_INPUT_JSON_BYTES = 64 * 1024;
    static final int MAX_TOOL_DETAILS_BUNDLE_BYTES = 8 * 1024 * 1024;
    static final int MAX_BATCH_TURNS = 500;
    static final int MAX_BATCH_MESSAGES = 2000;
    static final int MAX_BATCH_TOTAL_BYTES = 16 * 1024 * 1024;
    private static final int MAX_PREVIEW_CHARS = 1024;
    private static final int MAX_SHELL_LIST_ITEMS = 32;
    private static final int MAX_SHELL_PATH_BYTES = 8192;
    private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    private static final Set<String> VALID_TURN_STATUSES = Set.of("COMPLETED", "CANCELLED", "FAILED");
    private static final Set<String> VALID_MESSAGE_TYPES = Set.of("message", "tool_call");
    private static final Set<String> VALID_MESSAGE_ROLES = Set.of("user", "assistant");
    private static final Set<String> VALID_MESSAGE_STATUSES = Set.of("completed", "cancelled", "failed");
    private static final Set<String> VALID_PART_TYPES = Set.of("input_text", "output_text", "reasoning");
    private static final Set<String> VALID_TOOL_INPUT_STATUSES = Set.of("available", "too_large", "unavailable");
    private static final Set<String> VALID_TOOL_RESULT_STATUSES = Set.of("available", "omitted", "unavailable");
    private static final Set<String> VALID_SHELL_OUTCOMES = Set.of("completed", "failed", "cancelled", "timed_out");

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ObjectMapper json;
    private final ToolPublicationObjectStore objects;
    private final ManagedAgentSettings settings;

    SessionImportPublicBatchWriter(JdbcTemplate jdbc, PlatformTransactionManager transactionManager,
            ObjectMapper json, @Nullable ToolPublicationObjectStore objects,
            @Nullable ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(transactionManager);
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.json = json;
        this.objects = objects;
        this.settings = settings;
    }

    PublicBatchResult commitBatch(String tenantId, String importId, long claimGeneration,
            PublicBatchCommand command) {
        validateBatch(command);
        PreparedMeta meta = readImportSession(tenantId, importId, claimGeneration);
        if (command.batchIndex() < meta.nextPublicBatchIndex()) {
            return new PublicBatchResult(meta.nextPublicBatchIndex(), meta.lastPublicSequence(), true);
        }
        if (command.batchIndex() > meta.nextPublicBatchIndex()) {
            throw new ManagedAgentException(409, "import_batch_out_of_order",
                    "Expected batchIndex " + meta.nextPublicBatchIndex() + " but received " + command.batchIndex() + ".");
        }

        boolean useOss = ProjectedMessageParts.ossEnabled(settings, objects);
        List<StagedUpload> stagedUploads = new ArrayList<>();
        try {
            long[] batchTotalBytes = {0L};
            List<PreparedTurn> preparedTurns = prepareTurns(command.turns(), batchTotalBytes);
            StagedBundle toolBundle = stageToolDetailsBundle(
                    tenantId, meta.sessionId(), command.batchIndex(), command.toolDetails(),
                    useOss, batchTotalBytes, stagedUploads);
            List<PreparedMessage> preparedMessages = prepareMessages(
                    tenantId, meta.sessionId(), command.messages(), meta.lastPublicSequence(),
                    toolBundle, useOss, batchTotalBytes, stagedUploads);

            CommitOutcome outcome = transactions.execute(status -> commitLocked(
                    tenantId, importId, claimGeneration, command, meta.lastPublicSequence(),
                    preparedTurns, toolBundle, preparedMessages));
            if (outcome == null) {
                throw new IllegalStateException("Session import batch commit produced no outcome.");
            }
            if (!outcome.result().replayed()) {
                for (StagedUpload upload : stagedUploads) {
                    if (outcome.committedResourceIds().contains(upload.resourceId())) {
                        upload.committed().set(true);
                    }
                }
            }
            return outcome.result();
        } finally {
            for (StagedUpload upload : stagedUploads) {
                if (!upload.committed().get()) {
                    ProjectedMessageParts.deleteQuietly(objects, upload.objectKey(), upload.cleaned());
                }
            }
        }
    }

    private CommitOutcome commitLocked(String tenantId, String importId, long claimGeneration,
            PublicBatchCommand command, long expectedBaseSequence, List<PreparedTurn> preparedTurns,
            @Nullable StagedBundle toolBundle, List<PreparedMessage> preparedMessages) {
        byte[] opRef = SessionImportRows.operationRefBytes(tenantId, importId);
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT session_id, state, claim_generation, claim_until, result_json, "
                        + ManagedSchemaTime.SQL_NOW + " AS db_now"
                        + " FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT' FOR UPDATE",
                opRef);
        if (rows.size() != 1) {
            throw SessionImportRows.importNotFound();
        }
        Map<String, Object> op = rows.getFirst();
        long now = ((Number) op.get("db_now")).longValue();
        long storedGen = ((Number) op.get("claim_generation")).longValue();
        Number claimUntil = (Number) op.get("claim_until");
        if (!"RUNNING".equals(op.get("state")) || storedGen != claimGeneration
                || claimUntil == null || claimUntil.longValue() <= now) {
            throw SessionImportRows.claimSuperseded();
        }
        String sessionId = (String) op.get("session_id");
        if (StringUtils.isBlank(sessionId)) {
            throw new ManagedAgentException(409, "session_import_missing_session",
                    "The Session import has no target Session.");
        }

        ObjectNode resultNode = SessionImportRows.parseObjectNode(json, (String) op.get("result_json"));
        int expectedBatch = resultNode.path("nextPublicBatchIndex").asInt(0);
        long lastSequence = resultNode.path("lastPublicSequence").asLong(0L);
        if (command.batchIndex() < expectedBatch) {
            return new CommitOutcome(new PublicBatchResult(expectedBatch, lastSequence, true), Set.of());
        }
        if (command.batchIndex() > expectedBatch) {
            throw new ManagedAgentException(409, "import_batch_out_of_order",
                    "Expected batchIndex " + expectedBatch + " but received " + command.batchIndex() + ".");
        }

        List<String> statuses = jdbc.queryForList(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                String.class, tenantId, sessionId);
        if (statuses.size() != 1 || !"IMPORTING".equals(statuses.getFirst())) {
            throw new ManagedAgentException(409, "session_import_session_not_importing",
                    "The target Session is no longer importing.");
        }
        List<Long> streamSeqs = jdbc.queryForList(
                "SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE",
                Long.class, tenantId, sessionId);
        if (streamSeqs.size() != 1) {
            throw new IllegalStateException("Session stream is unavailable.");
        }
        long streamSequence = streamSeqs.getFirst();
        if (streamSequence != lastSequence || lastSequence != expectedBaseSequence) {
            throw new IllegalStateException("Import stream sequence drifted from checkpoint.");
        }

        List<String> committedIds = new ArrayList<>();
        if (toolBundle != null) {
            if (insertResourceIdempotent(tenantId, sessionId, toolBundle.resourceId(),
                    SessionImportModels.IMPORTED_TOOL_DETAILS_KIND, toolBundle.bytes(),
                    toolBundle.sha256(), toolBundle.objectKey())) {
                committedIds.add(toolBundle.resourceId());
            }
        }

        for (PreparedTurn prepared : preparedTurns) {
            ImportedTurn turn = prepared.turn();
            try {
                jdbc.update(
                        "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                                + " payload_digest, status, is_submission_attempted, gmt_create, gmt_modified,"
                                + " completed_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)",
                        tenantId, sessionId, turn.turnId(), turn.promptId(), prepared.inputJson(),
                        prepared.payloadDigest(), turn.status(), turn.createdAt(),
                        turn.completedAt(), turn.completedAt());
            } catch (DuplicateKeyException duplicate) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Duplicate imported Turn or prompt identity.", duplicate);
            }
        }

        long seq = lastSequence;
        String latestPreview = resultNode.path("lastPreview").asText(null);
        for (PreparedMessage prepared : preparedMessages) {
            seq++;
            ImportedMessage msg = prepared.message();
            String ownerRef = ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.OWNER_REF_BYTES, tenantId, sessionId, msg.itemId());
            String bodyResourceRef = null;
            String storedPartsJson;
            if (prepared.offloadedParts()) {
                if (insertResourceIdempotent(tenantId, sessionId, prepared.partsResourceId(),
                        ProjectedMessageParts.MANAGED_MESSAGE_PARTS_KIND, prepared.partsBytes(),
                        prepared.partsSha256(), prepared.partsObjectKey())) {
                    committedIds.add(prepared.partsResourceId());
                }
                insertMessageRef(tenantId, sessionId, ownerRef, prepared.partsResourceId());
                bodyResourceRef = ManagedIdentityRefs.resourceRef(tenantId, sessionId, prepared.partsResourceId());
                storedPartsJson = "[]";
            } else {
                storedPartsJson = new String(prepared.partsBytes(), StandardCharsets.UTF_8);
            }

            if (prepared.toolDetailsResourceId() != null) {
                insertMessageRef(tenantId, sessionId, ownerRef, prepared.toolDetailsResourceId());
            }

            try {
                jdbc.update(
                        "INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                                + " item_role, item_status, attributes_json, parts_json, body_resource_ref,"
                                + " first_sequence, last_sequence, gmt_create, gmt_modified, revision)"
                                + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
                        tenantId, sessionId, msg.itemId(), msg.turnId(), msg.type(), msg.role(), msg.status(),
                        prepared.attributesJson(), storedPartsJson,
                        bodyResourceRef == null ? null : ManagedSchemaKeys.identity(bodyResourceRef),
                        seq, seq, msg.createdAt(), msg.updatedAt());
            } catch (DuplicateKeyException duplicate) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Duplicate imported message itemId.", duplicate);
            }

            String candidatePreview = extractPreview(msg);
            if (candidatePreview != null) {
                latestPreview = candidatePreview;
            }
        }

        if (seq > lastSequence) {
            jdbc.update(
                    "UPDATE ma_event_stream SET last_sequence = ?, covered_sequence = ?,"
                            + " replay_floor_sequence = ?, gmt_modified = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                    seq, seq, seq, now, tenantId, sessionId);
        }

        int nextBatch = command.batchIndex() + 1;
        int importedTurns = resultNode.path("importedTurns").asInt(0) + command.turns().size();
        long importedMessages = resultNode.path("importedMessages").asLong(0L) + preparedMessages.size();
        resultNode.put("phase", SessionImportModels.Phase.INGESTING_PUBLIC.name());
        resultNode.put("nextPublicBatchIndex", nextBatch);
        resultNode.put("lastPublicSequence", seq);
        resultNode.put("importedTurns", importedTurns);
        resultNode.put("importedMessages", importedMessages);
        accumulatePriorCounts(resultNode, command);
        if (latestPreview != null) {
            resultNode.put("lastPreview", latestPreview);
        }

        jdbc.update(
                "UPDATE ma_operation SET phase = 'INGESTING_PUBLIC', result_json = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                writeJson(resultNode), now, opRef);

        return new CommitOutcome(new PublicBatchResult(nextBatch, seq, false), Set.copyOf(committedIds));
    }

    private PreparedMeta readImportSession(String tenantId, String importId, long claimGeneration) {
        byte[] opRef = SessionImportRows.operationRefBytes(tenantId, importId);
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT session_id, state, claim_generation, claim_until, result_json, "
                        + ManagedSchemaTime.SQL_NOW + " AS db_now"
                        + " FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'",
                opRef);
        if (rows.size() != 1) {
            throw SessionImportRows.importNotFound();
        }
        Map<String, Object> op = rows.getFirst();
        long now = ((Number) op.get("db_now")).longValue();
        long storedGen = ((Number) op.get("claim_generation")).longValue();
        Number claimUntil = (Number) op.get("claim_until");
        if (!"RUNNING".equals(op.get("state")) || storedGen != claimGeneration
                || claimUntil == null || claimUntil.longValue() <= now) {
            throw SessionImportRows.claimSuperseded();
        }
        String sessionId = (String) op.get("session_id");
        if (StringUtils.isBlank(sessionId)) {
            throw new ManagedAgentException(409, "session_import_missing_session",
                    "The Session import has no target Session.");
        }
        ObjectNode resultNode = SessionImportRows.parseObjectNode(json, (String) op.get("result_json"));
        return new PreparedMeta(
                sessionId,
                resultNode.path("nextPublicBatchIndex").asInt(0),
                resultNode.path("lastPublicSequence").asLong(0L));
    }

    private List<PreparedTurn> prepareTurns(List<ImportedTurn> turns, long[] batchTotalBytes) {
        List<PreparedTurn> prepared = new ArrayList<>(turns.size());
        for (ImportedTurn turn : turns) {
            String inputJson = writeJson(turn.input());
            int byteLength = inputJson.getBytes(StandardCharsets.UTF_8).length;
            if (byteLength > MAX_TURN_INPUT_JSON_BYTES) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Imported Turn input exceeds 64 KiB.");
            }
            addBatchBytes(batchTotalBytes, byteLength);
            String payloadDigest = "sha256:" + DigestUtils.sha256Hex(inputJson);
            prepared.add(new PreparedTurn(turn, inputJson, payloadDigest));
        }
        return prepared;
    }

    private StagedBundle stageToolDetailsBundle(String tenantId, String sessionId, int batchIndex,
            Map<String, ImportedToolDetailsEntry> toolDetails, boolean useOss,
            long[] batchTotalBytes, List<StagedUpload> stagedUploads) {
        if (toolDetails == null || toolDetails.isEmpty()) {
            return null;
        }
        Map<String, Object> entries = new LinkedHashMap<>();
        for (var entry : toolDetails.entrySet()) {
            if (StringUtils.isBlank(entry.getKey()) || entry.getValue() == null) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Tool details entries require non-blank item keys and non-null values.");
            }
            entries.put(entry.getKey(), entry.getValue().toWire());
        }
        byte[] bytes = writeJson(Map.of("entries", entries)).getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_TOOL_DETAILS_BUNDLE_BYTES) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Imported tool details bundle exceeds 8 MiB.");
        }
        addBatchBytes(batchTotalBytes, bytes.length);
        String sha256 = DigestUtils.sha256Hex(bytes);
        String scopeKey = ManagedSessionStore.sessionScopeKey(tenantId, sessionId);
        String resourceId = "import-tool-details:" + scopeKey + ":" + batchIndex + ":" + sha256;
        String objectKey = null;
        if (useOss && bytes.length > INLINE_BODY_LIMIT) {
            objectKey = ProjectedMessageParts.ossPrefix(settings) + "imported-tool-details/"
                    + scopeKey + "/" + batchIndex + "/" + sha256 + "/" + UUID.randomUUID();
            objects.putIfAbsent(objectKey, bytes);
            stagedUploads.add(new StagedUpload(resourceId, objectKey, new AtomicBoolean(), new AtomicBoolean()));
        }
        return new StagedBundle(resourceId, bytes, sha256, objectKey, Set.copyOf(entries.keySet()));
    }

    private List<PreparedMessage> prepareMessages(String tenantId, String sessionId,
            List<ImportedMessage> messages, long baseSequence, @Nullable StagedBundle toolBundle,
            boolean useOss, long[] batchTotalBytes, List<StagedUpload> stagedUploads) {
        List<PreparedMessage> prepared = new ArrayList<>(messages.size());
        long seq = baseSequence;
        for (ImportedMessage msg : messages) {
            seq++;
            List<ItemPartRecord> parts = new ArrayList<>(msg.parts().size());
            for (ImportedPart part : msg.parts()) {
                parts.add(new ItemPartRecord(
                        part.partId(), part.type(), part.text(), seq, seq,
                        part.createdAt(), part.updatedAt(), 1L));
            }
            byte[] partsBytes = writeJson(parts).getBytes(StandardCharsets.UTF_8);

            Map<String, Object> attrs = new LinkedHashMap<>();
            if (msg.attributes() != null) {
                attrs.putAll(msg.attributes());
            }
            String toolResourceId = null;
            if ("tool_call".equals(msg.type()) && toolBundle != null
                    && toolBundle.entryKeys().contains(msg.itemId())) {
                toolResourceId = toolBundle.resourceId();
                Map<String, Object> ref = new LinkedHashMap<>();
                ref.put("resourceId", toolResourceId);
                ref.put("entryKey", msg.itemId());
                attrs.put(SessionImportModels.IMPORTED_TOOL_DETAILS_REF_ATTRIBUTE, ref);
            }
            String attributesJson = writeJson(attrs);
            int attributesBytes = attributesJson.getBytes(StandardCharsets.UTF_8).length;
            if (attributesBytes > MAX_MESSAGE_ATTRIBUTES_BYTES) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Imported message attributes exceed 64 KiB.");
            }
            long messageBytes = (long) attributesBytes + partsBytes.length;
            if (messageBytes > MAX_IMPORTED_MESSAGE_BYTES) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Imported message payload exceeds 2 MiB display ceiling.");
            }
            addBatchBytes(batchTotalBytes, messageBytes);

            boolean offload = partsBytes.length > INLINE_BODY_LIMIT;
            String partsResourceId = null;
            String partsSha256 = null;
            String partsObjectKey = null;
            if (offload) {
                partsSha256 = DigestUtils.sha256Hex(partsBytes);
                partsResourceId = ProjectedMessageParts.largeBodyResourceId(
                        tenantId, sessionId, msg.itemId(), 1L, partsSha256);
                if (useOss) {
                    partsObjectKey = ProjectedMessageParts.newOssObjectKey(
                            settings, tenantId, sessionId, msg.itemId(), 1L, partsSha256);
                    objects.putIfAbsent(partsObjectKey, partsBytes);
                    stagedUploads.add(new StagedUpload(
                            partsResourceId, partsObjectKey, new AtomicBoolean(), new AtomicBoolean()));
                }
            }

            prepared.add(new PreparedMessage(
                    msg, attributesJson, partsBytes, offload,
                    partsResourceId, partsSha256, partsObjectKey, toolResourceId));
        }
        return prepared;
    }

    private boolean insertResourceIdempotent(String tenantId, String sessionId, String resourceId,
            String kind, byte[] bytes, String sha256, @Nullable String objectKey) {
        try {
            if (objectKey != null) {
                jdbc.update(
                        "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                                + " byte_length, sha256, storage_kind, object_key, state, gmt_create,"
                                + " last_verified_at) VALUES (?, ?, ?, ?, 1, ?, ?, 'OSS_OBJECT', ?,"
                                + " 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ", "
                                + ManagedSchemaTime.SQL_NOW + ")",
                        tenantId, sessionId, resourceId, kind, bytes.length, sha256,
                        ManagedSchemaKeys.identity(objectKey));
            } else {
                jdbc.update(
                        "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create,"
                                + " last_verified_at) VALUES (?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?,"
                                + " 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ", "
                                + ManagedSchemaTime.SQL_NOW + ")",
                        tenantId, sessionId, resourceId, kind, bytes.length, sha256, bytes);
            }
            return true;
        } catch (DuplicateKeyException duplicate) {
            List<Map<String, Object>> existing = jdbc.queryForList(
                    "SELECT byte_length, sha256, state FROM ma_resource"
                            + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                    tenantId, sessionId, resourceId);
            if (existing.size() != 1
                    || ((Number) existing.getFirst().get("byte_length")).longValue() != bytes.length
                    || !sha256.equals(existing.getFirst().get("sha256"))
                    || !"REFERENCED".equals(existing.getFirst().get("state"))) {
                throw new IllegalStateException("Immutable imported resource identity differs.", duplicate);
            }
            return false;
        }
    }

    private void insertMessageRef(String tenantId, String sessionId, String ownerRef, String resourceId) {
        Integer foreign = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE resource_id = ? AND (tenant_id <> ? OR session_id <> ?)",
                Integer.class, resourceId, tenantId, sessionId);
        if (foreign != null && foreign > 0) {
            throw new IllegalStateException("Immutable imported resource scope differs.");
        }
        jdbc.update(
                "INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id, session_id,"
                        + " resource_id, gmt_create) VALUES ('MESSAGE', ?, 1, ?, ?, ?, "
                        + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ownerRef), tenantId, sessionId, resourceId);
    }

    private void validateBatch(PublicBatchCommand command) {
        if (command == null || command.batchIndex() < 0
                || command.turns() == null || command.messages() == null
                || command.truncatedDisplayItems() < 0
                || command.closedDanglingToolCalls() < 0) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Public batch requires non-negative batchIndex, counters, turns, and messages.");
        }
        if (command.turns().size() > MAX_BATCH_TURNS || command.messages().size() > MAX_BATCH_MESSAGES) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Public batch exceeds maximum Turn or message count.");
        }
        validatePriorCounts(command);
        Set<String> seenTurnIds = new HashSet<>(command.turns().size());
        Set<String> seenPromptIds = new HashSet<>(command.turns().size());
        for (ImportedTurn turn : command.turns()) {
            if (turn == null || turn.turnIndex() < 0
                    || StringUtils.isBlank(turn.turnId()) || turn.turnId().length() > 64
                    || StringUtils.isBlank(turn.promptId()) || turn.promptId().length() > 64
                    || turn.input() == null || !allowed(VALID_TURN_STATUSES, turn.status())
                    || turn.createdAt() < 0 || turn.completedAt() < 0) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Imported Turn metadata is invalid.");
            }
            if (!seenTurnIds.add(turn.turnId()) || !seenPromptIds.add(turn.promptId())) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Duplicate Turn or prompt identity within public batch.");
            }
        }
        Set<String> seenItemIds = new HashSet<>(command.messages().size());
        Map<String, Boolean> toolCallItemIds = new HashMap<>();
        for (ImportedMessage msg : command.messages()) {
            if (msg == null || StringUtils.isBlank(msg.itemId()) || msg.itemId().length() > 128
                    || StringUtils.isBlank(msg.turnId()) || msg.turnId().length() > 64
                    || !allowed(VALID_MESSAGE_TYPES, msg.type())
                    || !allowed(VALID_MESSAGE_ROLES, msg.role())
                    || !allowed(VALID_MESSAGE_STATUSES, msg.status())
                    || msg.parts() == null || msg.createdAt() < 0 || msg.updatedAt() < 0) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Imported message metadata is invalid.");
            }
            if (!seenItemIds.add(msg.itemId())) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Duplicate message itemId within public batch.");
            }
            if ("tool_call".equals(msg.type())) {
                toolCallItemIds.put(msg.itemId(), Boolean.TRUE);
            }
            for (ImportedPart part : msg.parts()) {
                if (part == null || StringUtils.isBlank(part.partId())
                        || !allowed(VALID_PART_TYPES, part.type()) || part.text() == null
                        || part.createdAt() < 0 || part.updatedAt() < 0) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "Imported message part metadata is invalid.");
                }
            }
        }
        if (command.toolDetails() != null) {
            for (var entry : command.toolDetails().entrySet()) {
                String key = entry.getKey();
                if (StringUtils.isBlank(key) || !toolCallItemIds.containsKey(key)) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "Tool details entry does not match a tool_call item in this batch.");
                }
                validateToolDetailsEntry(entry.getValue());
            }
        }
    }

    private static void validatePriorCounts(PublicBatchCommand command) {
        if (command.truncatedDisplayTurns() != null) {
            if (command.truncatedDisplayTurns().size() > MAX_BATCH_TURNS) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "truncatedDisplayTurns exceeds batch limit.");
            }
            for (Integer turnIndex : command.truncatedDisplayTurns()) {
                if (turnIndex == null || turnIndex < 0) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "truncatedDisplayTurns requires non-negative integers.");
                }
            }
        }
        if (command.closedDanglingToolCallsByTurn() != null) {
            if (command.closedDanglingToolCallsByTurn().size() > MAX_BATCH_TURNS) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "closedDanglingToolCallsByTurn exceeds batch limit.");
            }
            for (var entry : command.closedDanglingToolCallsByTurn().entrySet()) {
                if (entry.getKey() == null || entry.getKey() < 0
                        || entry.getValue() == null || entry.getValue() <= 0) {
                    throw new ManagedAgentException(400, "invalid_public_batch",
                            "closedDanglingToolCallsByTurn requires non-negative turn keys and positive counts.");
                }
            }
        }
    }

    private static void validateToolDetailsEntry(@Nullable ImportedToolDetailsEntry entry) {
        if (entry == null
                || !allowed(VALID_TOOL_INPUT_STATUSES, entry.inputStatus())
                || !allowed(VALID_TOOL_RESULT_STATUSES, entry.resultStatus())) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Tool details entry has invalid inputStatus or resultStatus.");
        }
        if (entry.input() != null && !entry.input().isObject()) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Tool details input must be a JSON object when present.");
        }
        if ("available".equals(entry.inputStatus()) && (entry.input() == null || !entry.input().isObject())) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Tool details with available inputStatus require a JSON object input.");
        }
        if (entry.shellResult() != null) {
            validateShellResult(entry.shellResult());
        }
    }

    private static void validateShellResult(WebShellShellResult shell) {
        if (!"shell_result".equals(shell.type())
                || shell.version() != 1
                || shell.text() == null || shell.output() == null || shell.directory() == null
                || !allowed(VALID_SHELL_OUTCOMES, shell.outcome())
                || !validSafeInteger(shell.exitCode())
                || !validSafeInteger(shell.signal())
                || !validSafeInteger(shell.pid())
                || !validShellStrings(shell.notices())
                || !validShellStrings(shell.outputFiles())) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Tool details shellResult has invalid shape.");
        }
        int pathBytes = shell.directory().getBytes(StandardCharsets.UTF_8).length;
        if (pathBytes > MAX_SHELL_PATH_BYTES) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Tool details shellResult paths exceed 8 KiB.");
        }
        for (String file : shell.outputFiles()) {
            pathBytes += file.getBytes(StandardCharsets.UTF_8).length;
            if (pathBytes > MAX_SHELL_PATH_BYTES) {
                throw new ManagedAgentException(400, "invalid_public_batch",
                        "Tool details shellResult paths exceed 8 KiB.");
            }
        }
    }

    private static boolean validSafeInteger(@Nullable Long value) {
        return value == null || (value >= -MAX_SAFE_INTEGER && value <= MAX_SAFE_INTEGER);
    }

    private static boolean validShellStrings(@Nullable List<String> values) {
        if (values == null || values.size() > MAX_SHELL_LIST_ITEMS) {
            return false;
        }
        for (String value : values) {
            if (value == null) {
                return false;
            }
        }
        return true;
    }

    private static boolean allowed(Set<String> valid, @Nullable String value) {
        return value != null && valid.contains(value);
    }

    private static void addBatchBytes(long[] batchTotalBytes, long delta) {
        batchTotalBytes[0] += delta;
        if (batchTotalBytes[0] > MAX_BATCH_TOTAL_BYTES) {
            throw new ManagedAgentException(400, "invalid_public_batch",
                    "Public batch total serialized payload exceeds 16 MiB.");
        }
    }

    private void accumulatePriorCounts(ObjectNode resultNode, PublicBatchCommand command) {
        boolean hasNew = command.truncatedDisplayItems() > 0
                || command.closedDanglingToolCalls() > 0
                || (command.truncatedDisplayTurns() != null && !command.truncatedDisplayTurns().isEmpty())
                || (command.closedDanglingToolCallsByTurn() != null
                        && !command.closedDanglingToolCallsByTurn().isEmpty());
        if (!hasNew && !resultNode.path("priorCounts").isObject()) {
            return;
        }
        ObjectNode existing = resultNode.path("priorCounts") instanceof ObjectNode obj
                ? obj : json.createObjectNode();
        int truncatedItems = existing.path("truncatedDisplayItems").asInt(0) + command.truncatedDisplayItems();
        int closedCalls = existing.path("closedDanglingToolCalls").asInt(0) + command.closedDanglingToolCalls();
        TreeSet<Integer> turns = new TreeSet<>();
        for (JsonNode item : existing.path("truncatedDisplayTurns")) {
            if (item.isIntegralNumber()) {
                turns.add(item.asInt());
            }
        }
        if (command.truncatedDisplayTurns() != null) {
            turns.addAll(command.truncatedDisplayTurns());
        }
        TreeMap<Integer, Integer> byTurn = new TreeMap<>();
        JsonNode existingByTurn = existing.path("closedDanglingToolCallsByTurn");
        if (existingByTurn.isObject()) {
            existingByTurn.fields().forEachRemaining(e -> {
                if (e.getValue().isIntegralNumber()) {
                    try {
                        byTurn.put(Integer.parseInt(e.getKey()), e.getValue().asInt());
                    } catch (NumberFormatException ignored) {
                        // Ignore malformed legacy keys if any.
                    }
                }
            });
        }
        if (command.closedDanglingToolCallsByTurn() != null) {
            for (var entry : command.closedDanglingToolCallsByTurn().entrySet()) {
                byTurn.merge(entry.getKey(), entry.getValue(), Integer::sum);
            }
        }
        ObjectNode updated = json.createObjectNode();
        updated.put("truncatedDisplayItems", truncatedItems);
        ArrayNode turnsNode = updated.putArray("truncatedDisplayTurns");
        for (Integer turnIndex : turns) {
            turnsNode.add(turnIndex);
        }
        updated.put("closedDanglingToolCalls", closedCalls);
        ObjectNode byTurnNode = updated.putObject("closedDanglingToolCallsByTurn");
        for (var entry : byTurn.entrySet()) {
            byTurnNode.put(Integer.toString(entry.getKey()), entry.getValue());
        }
        resultNode.set("priorCounts", updated);
    }

    private static String extractPreview(ImportedMessage message) {
        if (!"message".equals(message.type()) || message.parts().isEmpty()) {
            return null;
        }
        for (ImportedPart part : message.parts()) {
            if (("output_text".equals(part.type()) || "input_text".equals(part.type()))
                    && !StringUtils.isBlank(part.text())) {
                String trimmed = part.text().trim();
                return trimmed.length() <= MAX_PREVIEW_CHARS
                        ? trimmed : trimmed.substring(0, MAX_PREVIEW_CHARS);
            }
        }
        return null;
    }

    private String writeJson(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Imported batch payload is not valid JSON.", error);
        }
    }

    private record PreparedTurn(ImportedTurn turn, String inputJson, String payloadDigest) {
    }

    private record PreparedMeta(String sessionId, int nextPublicBatchIndex, long lastPublicSequence) {
    }

    private record StagedUpload(String resourceId, String objectKey,
            AtomicBoolean committed, AtomicBoolean cleaned) {
    }

    private record StagedBundle(String resourceId, byte[] bytes, String sha256,
            @Nullable String objectKey, Set<String> entryKeys) {
    }

    private record PreparedMessage(
            ImportedMessage message,
            String attributesJson,
            byte[] partsBytes,
            boolean offloadedParts,
            @Nullable String partsResourceId,
            @Nullable String partsSha256,
            @Nullable String partsObjectKey,
            @Nullable String toolDetailsResourceId) {
    }

    private record CommitOutcome(PublicBatchResult result, Set<String> committedResourceIds) {
    }
}
