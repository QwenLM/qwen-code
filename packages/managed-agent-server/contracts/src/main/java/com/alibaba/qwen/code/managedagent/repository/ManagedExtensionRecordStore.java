package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;

import java.io.IOException;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Collectors;

public interface ManagedExtensionRecordStore {
    public JsonNode currentMcpSettings(String tenant, String session);

    public static final String ERROR_MESSAGE_LINEAGE =
            "session_message_lineage_refused";

    public static final String ERROR_COMMAND_LINEAGE =
            "session_command_lineage_refused";

    public static final String ERROR_REJECTED =
            "managed_session_extension_record_rejected";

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

    public record ChildTaskDetails(String sessionId, Boolean stopRequested, String approvalMode) { }

    public Long activeChildCount(String tenantId, String sessionId);

    public String childSessionId(String tenantId, String sessionId, TaskRow task);

    public ChildTaskDetails childTaskDetails(String tenantId, String sessionId, TaskRow task);

    public static JsonNode parse(String text) {
        try {
            JsonNode node = Codec.JSON.readTree(text);
            return node != null && node.isObject() && finite(node) ? node
                    : null;
        } catch (JsonProcessingException error) {
            return null;
        }
    }

    /** Same object, duplicate-key, finite-number and trailing-token checks as parse, without a tree. */
    public static boolean isValidObject(Reader reader) throws IOException {
        try (var parser = Codec.JSON.createParser(reader)) {
            if (parser.nextToken() != JsonToken.START_OBJECT) {
                return false;
            }
            int depth = 1;
            while (depth > 0) {
                JsonToken token = parser.nextToken();
                if (token == null) {
                    return false;
                }
                if (token.isStructStart()) {
                    depth++;
                } else if (token.isStructEnd()) {
                    depth--;
                } else if (token.isNumeric()) {
                    if (!Double.isFinite(parser.getNumberValue().doubleValue())) {
                        return false;
                    }
                } else if (token == JsonToken.VALUE_STRING) {
                    parser.finishToken();
                }
            }
            return parser.nextToken() == null;
        } catch (JsonProcessingException error) {
            return false;
        }
    }

    /** One entry per record line; null where {@link #parse} refuses the line. */
    public static List<JsonNode> parseRecords(byte[] bytes) {
        return Arrays.stream(new String(bytes, StandardCharsets.UTF_8).split("\n"))
                .map(ManagedExtensionRecordStore::parse).collect(Collectors.toList());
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
