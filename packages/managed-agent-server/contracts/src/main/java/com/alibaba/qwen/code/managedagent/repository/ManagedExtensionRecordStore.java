package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.stream.Collectors;

public interface ManagedExtensionRecordStore {
    public JsonNode currentMcpSettings(String tenant, String session);

    public static final String ERROR_MESSAGE_LINEAGE =
            "session_message_lineage_refused";

    public static final String ERROR_COMMAND_LINEAGE =
            "session_command_lineage_refused";

    public static final String ERROR_REJECTED =
            "managed_session_extension_record_rejected";

    public static final int MAX_REASSEMBLED_MESSAGE_BYTES = 32 * 1024 * 1024;

    public record TaskRow(String taskId, String kind,
            TaskProjection projection, String resourceId,
            String domain, String recordId) {
    }

    public record TaskPage(List<TaskRow> tasks, boolean hasMore) {
    }

    public record TaskTarget(String domain, String recordId, String kind,
            String state, long revision, JsonNode body) {
    }

    public Optional<JsonNode> findRecord(String tenantId, String sessionId, String domain, String recordId);

    public List<JsonNode> listRecords(String tenantId, String sessionId,
            String domain);

    public String diagnosticReadRevision(String tenantId, String sessionId);

    public Optional<JsonNode> diagnosticConfigRef(String tenantId, String sessionId);

    public default Optional<JsonNode> diagnosticSkillActivationRef(String tenantId, String sessionId) {
        return Optional.empty();
    }

    public List<JsonNode> diagnosticMcpRecordRefs(String tenantId, String sessionId, int limit);

    public JsonNode readExtensionContributions(String tenantId, String sessionId, JsonNode ref);

    public Map<String, WebShellModelContext> findModelContexts(
            String tenantId, List<String> sessionIds);

    public record ModelDiagnostics(JsonNode context, JsonNode statistics,
            Long contextSequence, Long statisticsSequence, Long observedAt,
            Long readRevision, boolean stale, List<String> coverageGaps) { }

    public ModelDiagnostics findModelDiagnostics(String tenantId, String sessionId);

    public record ActivityPage(List<JsonNode> items, boolean hasMore, boolean partial, Long lastTime, String lastKey) { }

    public JsonNode findActivityStatistics(String tenantId, String sessionId);

    public String diagnosticCommittedSequence(String tenantId, String sessionId);

    public ActivityPage listActivity(String tenantId, String sessionId, String domain, long upperSequence,
            Long beforeCreatedAt, String beforeKey, int limit);

    public Optional<JsonNode> latestHookRegistration(String tenantId, String sessionId);

    public Optional<TaskTarget> findTaskTarget(String tenantId,
            String sessionId, String taskId);

    /**
     * The task target keyed by its raw (domain, record_id) tuple, for callers
     * that already hold the row (a task page item) and must not re-resolve the
     * public task id hash through a Session-wide scan.
     */
    public Optional<TaskTarget> findTaskTargetByRecord(String tenantId,
            String sessionId, String domain, String recordId);

    public JsonNode readRecordResource(String tenantId, String sessionId,
            JsonNode ref);

    public StoredResource readCommittedResource(String tenantId, String sessionId,
            JsonNode ref);

    public TaskPage listTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit);

    public List<TaskRow> listUsageTasks(String tenantId, String sessionId, int limit);

    public TaskPage listChildRuns(String tenantId, String sessionId, int limit);

    public TaskPage listChildTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit);

    public Optional<TaskRow> findTask(String tenantId, String sessionId,
            String taskId);

    /**
     * Resolves a page of public task ids in one Session-wide scan, keyed by
     * task id, so a caller looping over page items does not pay a scan per
     * item. Ids absent from the Session are simply not returned.
     */
    public Map<String, TaskRow> findTasks(String tenantId, String sessionId,
            List<String> taskIds);

    /** The Sessions a task names: a child Session, or the target of a delegation. */
    public record ChildTaskDetails(String sessionId, Boolean stopRequested, String approvalMode,
            String targetWorkspaceId, String targetSessionId, String targetTurnId) {
        public static final ChildTaskDetails NONE = new ChildTaskDetails(null, null, null);

        public ChildTaskDetails(String sessionId, Boolean stopRequested, String approvalMode) {
            this(sessionId, stopRequested, approvalMode, null, null, null);
        }

        public static ChildTaskDetails ofDelegation(JsonNode record) {
            return new ChildTaskDetails(null,
                    record.get("stopRequested").booleanValue(), null,
                    record.get("targetWorkspaceId").textValue(),
                    record.get("targetSessionId").textValue(),
                    record.get("targetTurnId").textValue());
        }
    }

    public Long activeChildCount(String tenantId, String sessionId);

    public String childSessionId(String tenantId, String sessionId, TaskRow task);

    public ChildTaskDetails childTaskDetails(String tenantId, String sessionId, TaskRow task);

    public default Long countSessionTurns(String tenantId, String sessionId) {
        return null;
    }

    public static JsonNode parse(String text) {
        try {
            JsonNode node = Codec.JSON.readTree(text);
            return node != null && node.isObject() && finite(node) ? node
                    : null;
        } catch (JsonProcessingException error) {
            return null;
        }
    }

    /** One entry per record line; null where {@link #parse} refuses the line. */
    public static List<JsonNode> parseRecords(byte[] bytes) {
        return Arrays.stream(new String(bytes, StandardCharsets.UTF_8).split("\n"))
                .map(ManagedExtensionRecordStore::parse).collect(Collectors.toList());
    }

    /**
     * Parses a committed message resource or reassembles its ordered managed-message-part
     * chunks. The caller validates the top-level reference and supplies a resolver that
     * validates each part reference; protocol violations go to reject and return null.
     */
    public static JsonNode parseReassembled(StoredResource resource,
            Function<JsonNode, StoredResource> resolvePart, Consumer<String> reject) {
        if (!List.of("managed-message", "managed-message-chunks").contains(resource.kind())) {
            reject.accept("Invalid message resource.");
            return null;
        }
        if (resource.bytes() == null) {
            reject.accept("Message body is unavailable.");
            return null;
        }
        JsonNode record = parse(new String(resource.bytes(), StandardCharsets.UTF_8));
        if (record == null) {
            reject.accept("Invalid message record.");
            return null;
        }
        if (!"managed-message-chunks".equals(resource.kind())) {
            return record;
        }
        JsonNode parts = record.path("parts");
        if (!parts.isArray() || parts.isEmpty()
                || parts.size() > ManagedSessionStoreModels.MAX_RESOURCES_PER_TRANSACTION) {
            reject.accept("Invalid message chunk manifest.");
            return null;
        }
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        long totalBytes = 0;
        for (JsonNode part : parts) {
            if (!"managed-message-part".equals(part.path("kind").asText())) {
                reject.accept("Invalid message part reference.");
                return null;
            }
            StoredResource chunk = resolvePart.apply(part);
            if (chunk == null || !"managed-message-part".equals(chunk.kind())
                    || chunk.bytes() == null || chunk.bytes().length != chunk.byteLength()) {
                reject.accept("Invalid message part.");
                return null;
            }
            totalBytes += chunk.byteLength();
            if (totalBytes > MAX_REASSEMBLED_MESSAGE_BYTES) {
                reject.accept("Reassembled message is too large.");
                return null;
            }
            body.writeBytes(chunk.bytes());
        }
        JsonNode reassembled = parse(body.toString(StandardCharsets.UTF_8));
        if (reassembled == null) {
            reject.accept("Invalid reassembled message.");
        }
        return reassembled;
    }

    public static boolean finite(JsonNode node) {
        if (node.isNumber()) {
            return Double.isFinite(node.doubleValue());
        }
        for (JsonNode child : node) {
            if (!finite(child)) {
                return false;
            }
        }
        return true;
    }
    final class Codec {
        private static final ObjectMapper JSON =
                JsonMapper.builder(
                                JsonFactory.builder()
                                        .streamReadConstraints(
                                                StreamReadConstraints.builder()
                                                        .maxNestingDepth(
                                                                ManagedSessionStoreModels
                                                                        .MAX_JSON_DEPTH)
                                                        .build())
                                        .build())
                        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                        .build();

        private Codec() { }
    }
}
