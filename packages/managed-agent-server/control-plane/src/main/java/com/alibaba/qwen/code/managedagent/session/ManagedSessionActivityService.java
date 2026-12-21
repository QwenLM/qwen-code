package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Service
@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class ManagedSessionActivityService {
    private static final String PROCESS_EXECUTION_SUFFIX = ":process";

    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;
    private final SessionAdmissionStore lineage;
    private final ObjectProvider<ToolExecutionRepository> toolExecutionsProvider;
    private final ToolExecutionRepository directToolExecutions;
    private final ObjectProvider<ManagedAgentSettings> settingsProvider;
    private final ManagedAgentSettings directSettings;

    public ManagedSessionActivityService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this(sessions, records, null, (ToolExecutionRepository) null, (ManagedAgentSettings) null);
    }

    public ManagedSessionActivityService(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage) {
        this(sessions, records, lineage, (ToolExecutionRepository) null, (ManagedAgentSettings) null);
    }

    public ManagedSessionActivityService(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage, ToolExecutionRepository toolExecutions, ManagedAgentSettings settings) {
        this.sessions = sessions;
        this.records = records;
        this.lineage = lineage;
        this.toolExecutionsProvider = null;
        this.directToolExecutions = toolExecutions;
        this.settingsProvider = null;
        this.directSettings = settings;
    }

    @Autowired
    public ManagedSessionActivityService(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage,
            ObjectProvider<ToolExecutionRepository> toolExecutionsProvider,
            ObjectProvider<ManagedAgentSettings> settingsProvider) {
        this.sessions = sessions;
        this.records = records;
        this.lineage = lineage;
        this.toolExecutionsProvider = toolExecutionsProvider;
        this.directToolExecutions = null;
        this.settingsProvider = settingsProvider;
        this.directSettings = null;
    }

    public JsonNode statistics(String tenant, String actor, String session) {
        return statistics(tenant, actor, session, false);
    }

    public JsonNode statistics(String tenant, String actor, String session, boolean includeChildren) {
        var root = sessions.requireReadableSession(tenant, actor, session);
        JsonNode statistics = records.findActivityStatistics(tenant, session);
        ObjectNode result = envelope(tenant, session, statistics);
        if (statistics == null || !"ready".equals(statistics.path("readiness").asText())) {
            result.putNull("statistics");
        } else {
            ObjectNode value = result.putObject("statistics");
            for (String field : List.of("tools", "files", "fileOperations", "skills", "skillLoads", "extensionCommands", "toolBuckets", "skillBuckets", "otherTools", "otherSkills")) {
                value.set(field, statistics.path(field).deepCopy());
            }
            if (statistics.has("measurementStartSequence")) {
                value.set("measurementStartSequence", statistics.get("measurementStartSequence"));
            }
            for (String field : List.of("toolBuckets", "skillBuckets")) {
                for (JsonNode bucket : value.path(field)) {
                    if (bucket.path("resource").isObject()) {
                        ((ObjectNode) bucket).set("resource", ManagedActivityDiagnostics.skillIdentity(bucket.path("resource")));
                    }
                }
            }
            for (JsonNode bucket : value.path("toolBuckets")) {
                attributeExecutionTime(bucket.path("metrics"));
            }
            attributeExecutionTime(value.path("otherTools"));
        }
        if (includeChildren) {
            result.set("rollup", ManagedSessionUsageRollup.activityRollup(
                    sessions, records, lineage, tenant, actor, root, statistics));
        }
        return result;
    }

    private static void attributeExecutionTime(JsonNode metrics) {
        if (metrics.path("timing") instanceof ObjectNode timing) {
            timing.set("attributedMs", timing.get("executionDurationMs"));
            timing.put("overlapMs", "0");
        }
    }

    public JsonNode list(String tenant, String actor, String session, String kind, String cursor, int limit) {
        sessions.requireReadableSession(tenant, actor, session);
        String domain = switch (kind) {
            case "tools" -> ManagedActivityDiagnostics.TOOLS;
            case "files" -> ManagedActivityDiagnostics.FILES;
            case "skills" -> ManagedActivityDiagnostics.SKILLS;
            default -> throw new ManagedAgentException(400, "invalid_activity_kind", "Unknown activity kind.");
        };
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "invalid_limit", "Limit must be between 1 and 100.");
        }
        JsonNode statistics = records.findActivityStatistics(tenant, session);
        ObjectNode result = envelope(tenant, session, statistics).put("kind", kind);
        result.putArray("items");
        result.put("hasMore", false).putNull("nextCursor");
        String head = records.diagnosticCommittedSequence(tenant, session);
        if (statistics == null || !"ready".equals(statistics.path("readiness").asText()) || head == null) {
            return result;
        }
        String subject = DigestUtils.sha256Hex(JsonNodeFactory.instance.arrayNode().add("managed-activity/1")
                .add(tenant).add(actor).add(session).add(kind).toString().getBytes(StandardCharsets.UTF_8));
        Position position = position(subject, cursor, Long.parseLong(head));
        var page = records.listActivity(tenant, session, domain, position.upper(), position.time(), position.key(), limit);
        if (page.partial()) {
            result.put("availability", "partial");
            result.withArray("coverageReasons").add("page_budget_exhausted");
        }
        var items = result.putArray("items");
        List<String> taskIds = page.items().stream()
                .map(saved -> saved.path("taskId"))
                .filter(node -> !node.isNull())
                .map(JsonNode::asText)
                .toList();
        Map<String, TaskRow> tasks = records.findTasks(tenant, session, taskIds);
        ToolPhaseLookup toolPhases = "tools".equals(kind)
                ? loadToolPhases(tenant, session, page.items())
                : null;
        for (JsonNode saved : page.items()) {
            ObjectNode item = saved.deepCopy();
            item.remove(List.of("_measurementEvidenceDigest", "_measurementOutcomeKnown"));
            if (!saved.path("taskId").isNull()) {
                TaskRow task = tasks.get(saved.path("taskId").asText());
                if (task != null) {
                    item.put("taskState", task.projection().state());
                    item.put("taskRuntimeState", task.projection().runtimeState());
                }
            }
            if (toolPhases != null) {
                toolPhases.applyTo(item);
            }
            items.add(item);
        }
        result.put("hasMore", page.hasMore());
        if (page.hasMore()) {
            result.put("nextCursor", Base64.getUrlEncoder().withoutPadding().encodeToString(
                    (subject + ":" + position.upper() + ":" + page.lastTime() + ":" + page.lastKey()).getBytes(StandardCharsets.UTF_8)));
        }
        return result;
    }

    private ObjectNode envelope(String tenant, String session, JsonNode statistics) {
        boolean ready = statistics != null && "ready".equals(statistics.path("readiness").asText());
        ObjectNode result = JsonNodeFactory.instance.objectNode().put("schemaVersion", 1).put("sessionId", session)
                .put("scope", "self").put("availability", statistics == null ? "not_recorded"
                        : !ready || !statistics.path("coverageReasons").isEmpty() ? "partial" : "available");
        result.put("readRevision", records.diagnosticReadRevision(tenant, session));
        if (statistics == null) {
            result.putNull("coverageStartSequence").putNull("coveredThroughSequence").putNull("startedAt");
            result.putArray("coverageReasons").add("not_recorded");
        } else {
            result.set("coverageStartSequence", statistics.path("coverageStartSequence"));
            result.set("startedAt", statistics.path("startedAt"));
            if (ready) {
                result.put("coveredThroughSequence", records.diagnosticCommittedSequence(tenant, session));
            } else {
                result.set("coveredThroughSequence", statistics.path("rebuiltThroughSequence"));
            }
            result.set("coverageReasons", statistics.path("coverageReasons"));
        }
        return result;
    }

    private static Position position(String subject, String cursor, long head) {
        if (cursor == null || cursor.isEmpty()) {
            return new Position(head, null, null);
        }
        try {
            if (cursor.length() > 512) {
                throw new IllegalArgumentException();
            }
            String[] parts = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8).split(":", -1);
            if (parts.length != 4 || !subject.equals(parts[0]) || !parts[1].matches("[0-9]{1,19}")
                    || !parts[2].matches("[0-9]{1,16}") || !parts[3].matches("[0-9a-f]{64}")) {
                throw new IllegalArgumentException();
            }
            long upper = Long.parseLong(parts[1]);
            long time = Long.parseLong(parts[2]);
            if (upper < 0 || upper > head || time > 9_007_199_254_740_991L) {
                throw new IllegalArgumentException();
            }
            return new Position(upper, time, parts[3]);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_cursor", "Activity cursor is invalid.");
        }
    }

    private ToolPhaseLookup loadToolPhases(String tenant, String sessionId, List<JsonNode> rawItems) {
        boolean exposeTraceId = resolveExposeTraceId();
        boolean persistPhaseTimings = resolvePhaseTimingsPersistenceEnabled();
        ToolExecutionRepository repository = resolveToolExecutions();
        if (repository == null || rawItems.isEmpty() || (!persistPhaseTimings && !exposeTraceId)) {
            return new ToolPhaseLookup(Map.of(), Map.of(), exposeTraceId, persistPhaseTimings);
        }
        Set<String> toolCallIds = new LinkedHashSet<>();
        Set<String> expectedExecutionCallIds = new LinkedHashSet<>();
        for (JsonNode item : rawItems) {
            String functionCallId = nonBlankText(item.get("functionCallId"));
            String executionCallId = nonBlankText(item.get("executionCallId"));
            if (functionCallId != null) {
                toolCallIds.add(functionCallId);
            }
            if (executionCallId != null) {
                expectedExecutionCallIds.add(executionCallId);
            }
        }
        Map<String, ToolExecutionPhaseDiagnostics> byExecutionCallId = new HashMap<>();
        Map<String, List<ToolExecutionPhaseDiagnostics>> byToolCallId = new HashMap<>();
        if (!toolCallIds.isEmpty()) {
            indexToolDiagnostics(
                    repository.listPhaseDiagnosticsByToolCalls(tenant, sessionId, toolCallIds),
                    byExecutionCallId,
                    byToolCallId);
        }
        boolean hasUnmatchedExecutionCallId = false;
        for (String executionCallId : expectedExecutionCallIds) {
            if (!byExecutionCallId.containsKey(executionCallId)) {
                hasUnmatchedExecutionCallId = true;
                break;
            }
        }
        if (hasUnmatchedExecutionCallId) {
            indexToolDiagnostics(
                    repository.listPhaseDiagnosticsBySession(tenant, sessionId),
                    byExecutionCallId,
                    byToolCallId);
        }
        return new ToolPhaseLookup(byExecutionCallId, byToolCallId, exposeTraceId, persistPhaseTimings);
    }

    private ToolExecutionRepository resolveToolExecutions() {
        if (directToolExecutions != null) {
            return directToolExecutions;
        }
        return toolExecutionsProvider == null ? null : toolExecutionsProvider.getIfAvailable();
    }

    private boolean resolveExposeTraceId() {
        ManagedAgentSettings settings = resolveSettings();
        return settings == null
                || settings.getDiagnostics() == null
                || settings.getDiagnostics().isExposeTraceId();
    }

    private boolean resolvePhaseTimingsPersistenceEnabled() {
        ManagedAgentSettings settings = resolveSettings();
        return settings == null
                || settings.getDiagnostics() == null
                || settings.getDiagnostics().isPhaseTimingsPersistenceEnabled();
    }

    private ManagedAgentSettings resolveSettings() {
        return directSettings != null
                ? directSettings
                : (settingsProvider == null ? null : settingsProvider.getIfAvailable());
    }

    private static void indexToolDiagnostics(
            List<ToolExecutionPhaseDiagnostics> diagnostics,
            Map<String, ToolExecutionPhaseDiagnostics> byExecutionCallId,
            Map<String, List<ToolExecutionPhaseDiagnostics>> byToolCallId) {
        if (diagnostics == null || diagnostics.isEmpty()) {
            return;
        }
        for (ToolExecutionPhaseDiagnostics entry : diagnostics) {
            if (entry == null) {
                continue;
            }
            boolean added = true;
            if (entry.executionCallId() != null && !entry.executionCallId().isBlank()) {
                added = byExecutionCallId.putIfAbsent(entry.executionCallId(), entry) == null;
            }
            if (added && entry.toolCallId() != null && !entry.toolCallId().isBlank()) {
                byToolCallId.computeIfAbsent(entry.toolCallId(), ignored -> new ArrayList<>())
                        .add(entry);
            }
        }
    }

    private static String nonBlankText(JsonNode node) {
        if (node == null || !node.isTextual()) {
            return null;
        }
        String value = node.textValue();
        return value.isBlank() ? null : value;
    }

    private record ToolPhaseLookup(
            Map<String, ToolExecutionPhaseDiagnostics> byExecutionCallId,
            Map<String, List<ToolExecutionPhaseDiagnostics>> byToolCallId,
            boolean exposeTraceId,
            boolean persistPhaseTimings) {
        void applyTo(ObjectNode item) {
            ToolExecutionPhaseDiagnostics matched = match(item);
            ObjectNode timingsNode = !persistPhaseTimings || matched == null
                    ? null : toToolPhaseTimingsNode(matched.phaseTimings());
            if (timingsNode == null) {
                item.putNull("phaseTimings");
            } else {
                item.set("phaseTimings", timingsNode);
            }
            String traceId = exposeTraceId && matched != null
                    ? TraceContext.normalizeTraceId(matched.traceId())
                    : null;
            if (traceId == null) {
                item.putNull("traceId");
            } else {
                item.put("traceId", traceId);
            }
        }

        private ToolExecutionPhaseDiagnostics match(ObjectNode item) {
            String executionCallId = nonBlankText(item.get("executionCallId"));
            if (executionCallId != null) {
                return byExecutionCallId.get(executionCallId);
            }
            String functionCallId = nonBlankText(item.get("functionCallId"));
            if (functionCallId == null) {
                return null;
            }
            List<ToolExecutionPhaseDiagnostics> candidates = byToolCallId.get(functionCallId);
            if (candidates == null || candidates.isEmpty()) {
                return null;
            }
            if (candidates.size() == 1) {
                return candidates.getFirst();
            }
            List<ToolExecutionPhaseDiagnostics> primary = candidates.stream()
                    .filter(entry -> entry.executionCallId() == null
                            || !entry.executionCallId().endsWith(PROCESS_EXECUTION_SUFFIX))
                    .toList();
            return primary.size() == 1 ? primary.getFirst() : null;
        }

        private static ObjectNode toToolPhaseTimingsNode(ToolPhaseTimings timings) {
            if (timings == null || timings.isEmpty()) {
                return null;
            }
            ObjectNode node = JsonNodeFactory.instance.objectNode();
            if (timings.approvalWaitMs() != null) {
                node.put("approvalWaitMs", timings.approvalWaitMs());
            }
            if (timings.runtimeWaitMs() != null) {
                node.put("runtimeWaitMs", timings.runtimeWaitMs());
            }
            if (timings.brokerDispatchMs() != null) {
                node.put("brokerDispatchMs", timings.brokerDispatchMs());
            }
            if (timings.deliveryMs() != null) {
                node.put("deliveryMs", timings.deliveryMs());
            }
            return node.isEmpty() ? null : node;
        }
    }

    private record Position(long upper, Long time, String key) { }
}
