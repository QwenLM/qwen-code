package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ActivityPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * Read-only aggregator that synthesizes user-facing execution intervals and
 * coarse-grained per-turn platform wait summaries solely from persisted
 * Managed Agent records.
 */
@Service
@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
        isolation = Isolation.REPEATABLE_READ)
public class ManagedTurnTimelineService {
    static final int MAX_TURNS = 20;
    static final int MAX_SPANS = 200;
    static final int MAX_CHILD_TASKS = 50;
    static final int MAX_ACTIVITY_ITEMS = 50;
    static final int MAX_EVENT_SCAN = 500;
    static final int MAX_ACTION_LOOKUPS = 30;
    static final long SETUP_WAIT_MIN_MS = 50L;
    static final long MAX_SAFE_TIMESTAMP_MS = 8_640_000_000_000_000L;
    private static final int MAX_LABEL_LENGTH = 128;
    private static final int MAX_IDENTIFIER_LENGTH = 128;
    private static final Set<String> TERMINAL_ACTION_STATES = Set.of("decided", "expired", "cancelled");

    private final ManagedAgentService sessions;
    private final SessionQueryStore sessionQueries;
    private final EventProjectionStore eventStore;
    private final ManagedExtensionRecordStore records;
    private final ManagedActionStore actions;

    @Autowired
    public ManagedTurnTimelineService(
            ManagedAgentService sessions,
            SessionQueryStore sessionQueries,
            @Nullable EventProjectionStore eventStore,
            ManagedExtensionRecordStore records,
            @Nullable ManagedActionStore actions) {
        this.sessions = Objects.requireNonNull(sessions, "sessions");
        this.sessionQueries = Objects.requireNonNull(sessionQueries, "sessionQueries");
        this.eventStore = eventStore;
        this.records = Objects.requireNonNull(records, "records");
        this.actions = actions;
    }

    public JsonNode timeline(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        String resolvedSessionId = session.sessionId();

        Set<String> coverageReasons = new LinkedHashSet<>();
        boolean truncated = false;

        TurnPage turnPage = sessionQueries.listTurns(tenantId, resolvedSessionId, null, null, MAX_TURNS);
        List<TurnWindow> turns = buildTurnWindows(turnPage, coverageReasons);
        if (turnPage != null && turnPage.hasMore()) {
            truncated = true;
            coverageReasons.add("turns_truncated");
        }

        List<SpanEntry> rawSpans = new ArrayList<>();

        ModelCollection modelCollection = collectModelSpans(tenantId, resolvedSessionId, coverageReasons);
        rawSpans.addAll(modelCollection.spans());
        if (modelCollection.truncated()) {
            truncated = true;
        }

        ToolCollection toolCollection = collectToolSpans(tenantId, resolvedSessionId, coverageReasons);
        rawSpans.addAll(toolCollection.spans());
        if (toolCollection.truncated()) {
            truncated = true;
        }

        AgentCollection agentCollection = collectAgentSpans(tenantId, resolvedSessionId, coverageReasons);
        rawSpans.addAll(agentCollection.spans());
        if (agentCollection.truncated()) {
            truncated = true;
        }

        ApprovalCollection approvalCollection = collectApprovalSpans(
                tenantId, resolvedSessionId, turns, coverageReasons);
        rawSpans.addAll(approvalCollection.spans());
        if (approvalCollection.truncated()) {
            truncated = true;
        }

        AttributionResult attribution = attributeSpansToTurns(rawSpans, turns, coverageReasons);
        List<SpanEntry> attributedSpans = attribution.spans();
        List<SpanEntry> setupSpans = new ArrayList<>();
        List<TurnTimelineSummary> turnSummaries = summarizeTurns(
                turns,
                attributedSpans,
                attribution,
                modelCollection,
                approvalCollection,
                eventStore != null,
                setupSpans);

        List<SpanEntry> allSpans = new ArrayList<>(attributedSpans.size() + setupSpans.size());
        allSpans.addAll(attributedSpans);
        allSpans.addAll(setupSpans);

        List<SpanEntry> finalSpans = normalizeAndBoundSpans(allSpans);
        if (finalSpans.size() > MAX_SPANS) {
            finalSpans = List.copyOf(finalSpans.subList(finalSpans.size() - MAX_SPANS, finalSpans.size()));
            truncated = true;
            coverageReasons.add("spans_truncated");
        }

        boolean hasAnyData = !finalSpans.isEmpty() || !turnSummaries.isEmpty();
        String availability;
        if (!hasAnyData) {
            availability = "not_recorded";
        } else if (coverageReasons.isEmpty() && !truncated) {
            availability = "available";
        } else {
            availability = "partial";
        }

        return serializeResponse(resolvedSessionId, availability, coverageReasons, truncated, finalSpans, turnSummaries);
    }

    private List<TurnWindow> buildTurnWindows(TurnPage turnPage, Set<String> coverageReasons) {
        if (turnPage == null || turnPage.turns() == null || turnPage.turns().isEmpty()) {
            return List.of();
        }
        List<TurnSummary> valid = new ArrayList<>();
        for (TurnSummary turn : turnPage.turns()) {
            if (turn == null || StringUtils.isBlank(turn.turnId()) || !isValidTimestamp(turn.createdAt())) {
                coverageReasons.add("turn_timestamps_incomplete");
                continue;
            }
            valid.add(turn);
        }
        valid.sort(Comparator.comparingLong(TurnSummary::createdAt).thenComparing(TurnSummary::turnId));

        List<TurnWindow> windows = new ArrayList<>(valid.size());
        for (int i = 0; i < valid.size(); i++) {
            TurnSummary turn = valid.get(i);
            Long completedAt = turn.completedAt();
            if (completedAt != null && (!isValidTimestamp(completedAt) || completedAt < turn.createdAt())) {
                coverageReasons.add("turn_timestamps_incomplete");
                completedAt = null;
            }
            long windowEnd;
            if (completedAt != null) {
                windowEnd = completedAt;
            } else if (i + 1 < valid.size()) {
                windowEnd = Math.max(turn.createdAt(), valid.get(i + 1).createdAt());
            } else {
                windowEnd = Long.MAX_VALUE;
            }
            windows.add(new TurnWindow(
                    turn.turnId(),
                    normalizeTurnStatus(turn.status()),
                    turn.createdAt(),
                    completedAt,
                    windowEnd));
        }
        return windows;
    }

    private ModelCollection collectModelSpans(String tenantId, String sessionId, Set<String> coverageReasons) {
        ModelDiagnostics diagnostics = records.findModelDiagnostics(tenantId, sessionId);
        if (diagnostics == null) {
            return new ModelCollection(List.of(), false, false, null);
        }
        boolean hasTimingGap = false;
        if (diagnostics.coverageGaps() != null) {
            for (String gap : diagnostics.coverageGaps()) {
                String cleaned = sanitizeIdentifier(gap);
                if (cleaned != null && isTimingRelevantModelGap(cleaned)) {
                    coverageReasons.add(cleaned);
                    hasTimingGap = true;
                }
            }
        }
        if (diagnostics.statistics() == null || !diagnostics.statistics().isObject()) {
            return new ModelCollection(List.of(), false, hasTimingGap, null);
        }
        JsonNode statistics = diagnostics.statistics();
        JsonNode coverageGaps = statistics.path("coverage").path("gaps");
        if (coverageGaps.isArray()) {
            for (JsonNode gap : coverageGaps) {
                String cleaned = sanitizeIdentifier(gap.asText(null));
                if (cleaned != null && isTimingRelevantModelGap(cleaned)) {
                    coverageReasons.add(cleaned);
                }
            }
        }
        boolean samplesTruncated = statistics.path("samplesTruncated").asBoolean(false);
        if (samplesTruncated) {
            coverageReasons.add("model_samples_truncated");
        }

        Map<String, String> modelNames = new HashMap<>();
        JsonNode modelsNode = statistics.path("models");
        if (modelsNode.isArray()) {
            for (JsonNode model : modelsNode) {
                String key = model.path("key").asText(null);
                String rawName = model.path("name").isTextual() ? model.path("name").asText() : null;
                if (StringUtils.isNotBlank(key) && StringUtils.isNotBlank(rawName)) {
                    String display = model.path("nameTruncated").asBoolean(false) ? rawName + "…" : rawName;
                    String sanitized = sanitizeLabel(display);
                    if (sanitized != null) {
                        modelNames.put(key, sanitized);
                    }
                }
            }
        }

        List<SpanEntry> spans = new ArrayList<>();
        Long earliestStartMs = null;
        JsonNode recent = statistics.path("recent");
        if (recent.isArray()) {
            for (JsonNode sample : recent) {
                String executionId = sanitizeIdentifier(sample.path("executionId").asText(null));
                Long at = integralLong(sample.get("at"));
                Long durationMs = integralLong(sample.get("durationMs"));
                if (executionId == null || at == null || durationMs == null
                        || at <= 0L || at > MAX_SAFE_TIMESTAMP_MS || durationMs <= 0L) {
                    coverageReasons.add("model_timestamps_incomplete");
                    continue;
                }
                long startMs = Math.max(0L, at - durationMs);
                if (startMs >= at) {
                    coverageReasons.add("model_timestamps_incomplete");
                    continue;
                }
                if (earliestStartMs == null || startMs < earliestStartMs) {
                    earliestStartMs = startMs;
                }
                String source = sample.path("source").asText("main");
                String modelKey = sample.path("modelKey").asText(null);
                String label = modelKey == null ? null : modelNames.get(modelKey);
                spans.add(new SpanEntry(
                        "model:" + executionId,
                        "model",
                        modelCategory(source),
                        label,
                        null,
                        null,
                        startMs,
                        at,
                        false));
            }
        }
        return new ModelCollection(spans, samplesTruncated, false, earliestStartMs);
    }

    private ToolCollection collectToolSpans(String tenantId, String sessionId, Set<String> coverageReasons) {
        JsonNode activityStats = records.findActivityStatistics(tenantId, sessionId);
        if (activityStats == null) {
            return new ToolCollection(List.of(), false);
        }
        String readiness = activityStats.path("readiness").asText("");
        if (!"ready".equals(readiness)) {
            coverageReasons.add("tool_activity_rebuilding");
            return new ToolCollection(List.of(), false);
        }
        long requestedTools = activityStats.path("tools").path("requested").asLong(0L);
        if (requestedTools <= 0L) {
            return new ToolCollection(List.of(), false);
        }
        String headSequence = records.diagnosticCommittedSequence(tenantId, sessionId);
        if (StringUtils.isBlank(headSequence)) {
            coverageReasons.add("tool_timestamps_unavailable");
            return new ToolCollection(List.of(), false);
        }
        long upperSequence;
        try {
            upperSequence = Long.parseLong(headSequence);
        } catch (NumberFormatException error) {
            coverageReasons.add("tool_timestamps_unavailable");
            return new ToolCollection(List.of(), false);
        }

        ActivityPage page = records.listActivity(
                tenantId, sessionId, ManagedActivityDiagnostics.TOOLS, upperSequence, null, null, MAX_ACTIVITY_ITEMS);
        if (page == null || page.items() == null || page.items().isEmpty()) {
            coverageReasons.add("tool_timestamps_unavailable");
            return new ToolCollection(List.of(), false);
        }

        List<SpanEntry> spans = new ArrayList<>();
        boolean missingTimestamps = false;
        for (JsonNode item : page.items()) {
            Long startMs = firstIntegral(item, "executionStartedAt", "startedAt");
            Long endMs = firstIntegral(item, "executionCompletedAt", "completedAt");
            String invocationId = sanitizeIdentifier(item.path("invocationId").asText(null));
            if (invocationId != null && startMs != null && endMs != null
                    && isValidTimestamp(startMs) && isValidTimestamp(endMs) && endMs > startMs) {
                String label = sanitizeLabel(item.path("toolName").asText(null));
                spans.add(new SpanEntry(
                        "tool:" + invocationId,
                        "tool",
                        "tool_call",
                        label,
                        null,
                        null,
                        startMs,
                        endMs,
                        false));
            } else {
                missingTimestamps = true;
            }
        }
        if (missingTimestamps) {
            coverageReasons.add("tool_timestamps_unavailable");
        }
        boolean truncated = !spans.isEmpty() && page.hasMore();
        if (truncated) {
            coverageReasons.add("tool_activity_truncated");
        }
        return new ToolCollection(spans, truncated);
    }

    private AgentCollection collectAgentSpans(String tenantId, String sessionId, Set<String> coverageReasons) {
        TaskPage page = records.listChildRuns(tenantId, sessionId, MAX_CHILD_TASKS);
        if (page == null) {
            return new AgentCollection(List.of(), false);
        }
        boolean truncated = page.hasMore();
        if (truncated) {
            coverageReasons.add("agent_tasks_truncated");
        }
        List<SpanEntry> spans = new ArrayList<>();
        if (page.tasks() != null) {
            for (TaskRow task : page.tasks()) {
                if (task == null || task.projection() == null) {
                    coverageReasons.add("agent_timestamps_incomplete");
                    continue;
                }
                String taskId = sanitizeIdentifier(task.taskId());
                Long startedAt = task.projection().startedAt();
                Long settledAt = task.projection().settledAt();
                if (taskId == null || startedAt == null || settledAt == null
                        || !isValidTimestamp(startedAt) || !isValidTimestamp(settledAt)
                        || settledAt <= startedAt) {
                    coverageReasons.add("agent_timestamps_incomplete");
                    continue;
                }
                boolean isWorkflow = "workflow".equals(task.kind());
                spans.add(new SpanEntry(
                        "agent:" + taskId,
                        "agent",
                        isWorkflow ? "workflow" : "child_agent",
                        null,
                        taskId,
                        null,
                        startedAt,
                        settledAt,
                        false));
            }
        }
        return new AgentCollection(spans, truncated);
    }

    private ApprovalCollection collectApprovalSpans(
            String tenantId,
            String sessionId,
            List<TurnWindow> turns,
            Set<String> coverageReasons) {
        if (eventStore == null) {
            return new ApprovalCollection(List.of(), Set.of(), List.of(), false, false, null);
        }
        EventPage page = eventStore.findTranscriptEvents(tenantId, sessionId, null, MAX_EVENT_SCAN);
        if (page == null || page.events() == null) {
            return new ApprovalCollection(List.of(), Set.of(), List.of(), false, false, null);
        }

        Long earliestEventAt = null;
        Map<String, Long> requestedAtByAction = new LinkedHashMap<>();
        Map<String, Long> resolvedAtByAction = new LinkedHashMap<>();

        for (EventRecord event : page.events()) {
            if (event == null || !isValidTimestamp(event.createdAt())) {
                continue;
            }
            if (earliestEventAt == null || event.createdAt() < earliestEventAt) {
                earliestEventAt = event.createdAt();
            }
            if (!"action.updated".equals(event.type()) || event.data() == null) {
                continue;
            }
            Object rawActionId = event.data().get("actionId");
            Object rawState = event.data().get("state");
            if (!(rawActionId instanceof String actionIdText) || !(rawState instanceof String state)) {
                continue;
            }
            String actionId = sanitizeIdentifier(actionIdText);
            if (actionId == null) {
                continue;
            }
            if ("requested".equals(state)) {
                requestedAtByAction.putIfAbsent(actionId, event.createdAt());
            } else if (TERMINAL_ACTION_STATES.contains(state)) {
                resolvedAtByAction.putIfAbsent(actionId, event.createdAt());
            }
        }

        boolean eventsTruncated = false;
        boolean hasOrphanResolution = resolvedAtByAction.keySet().stream()
                .anyMatch(actionId -> !requestedAtByAction.containsKey(actionId));
        if (page.hasMore()) {
            Long earliest = earliestEventAt;
            boolean missesTurnStart = earliest == null
                    ? !turns.isEmpty()
                    : turns.stream().anyMatch(turn -> turn.createdAt() <= earliest);
            if (missesTurnStart || hasOrphanResolution) {
                eventsTruncated = true;
                coverageReasons.add("approval_events_truncated");
            }
        } else if (hasOrphanResolution) {
            coverageReasons.add("approval_timestamps_incomplete");
        }

        List<SpanEntry> spans = new ArrayList<>();
        Set<String> turnsWithOpenApproval = new HashSet<>();
        List<Long> unattributedOpenApprovalTimes = new ArrayList<>();
        int lookups = 0;

        for (Map.Entry<String, Long> entry : requestedAtByAction.entrySet()) {
            String actionId = entry.getKey();
            long requestedAt = entry.getValue();
            Long resolvedAt = resolvedAtByAction.get(actionId);

            String label = null;
            String turnId = null;
            if (actions != null && lookups < MAX_ACTION_LOOKUPS) {
                lookups++;
                Optional<ManagedActionStore.Action> actionOpt = actions.find(tenantId, sessionId, actionId);
                if (actionOpt.isPresent() && actionOpt.get().options() != null) {
                    JsonNode options = actionOpt.get().options();
                    label = sanitizeLabel(options.path("toolName").asText(null));
                    String promptId = options.path("turnId").asText(null);
                    if (StringUtils.isNotBlank(promptId)) {
                        turnId = actions.publicTurnId(tenantId, sessionId, promptId).orElse(null);
                    }
                }
            }

            if (resolvedAt == null) {
                coverageReasons.add("approval_wait_in_progress");
                if (turnId != null) {
                    turnsWithOpenApproval.add(turnId);
                } else {
                    unattributedOpenApprovalTimes.add(requestedAt);
                }
                continue;
            }
            if (resolvedAt <= requestedAt) {
                continue;
            }
            spans.add(new SpanEntry(
                    "wait:approval:" + actionId,
                    "wait",
                    "approval_wait",
                    label,
                    null,
                    turnId,
                    requestedAt,
                    resolvedAt,
                    false));
        }

        return new ApprovalCollection(
                spans,
                turnsWithOpenApproval,
                unattributedOpenApprovalTimes,
                eventsTruncated,
                hasOrphanResolution,
                earliestEventAt);
    }

    private AttributionResult attributeSpansToTurns(
            List<SpanEntry> spans,
            List<TurnWindow> turns,
            Set<String> coverageReasons) {
        if (spans.isEmpty() || turns.isEmpty()) {
            return new AttributionResult(List.copyOf(spans), Set.of(), Set.of());
        }
        List<SpanEntry> result = new ArrayList<>(spans.size());
        Set<String> turnsWithUnattributedApproval = new HashSet<>();
        Set<String> turnsWithUnattributedWork = new HashSet<>();
        for (SpanEntry span : spans) {
            if (span.turnId() != null) {
                result.add(span);
                continue;
            }
            String matchedTurnId = findUniqueContainingTurn(span.startMs(), span.endMs(), turns);
            if (matchedTurnId != null) {
                result.add(span.withTurnId(matchedTurnId));
                continue;
            }
            result.add(span);
            boolean intersectsAny = false;
            boolean isApproval = "wait".equals(span.kind()) && "approval_wait".equals(span.category());
            boolean isWork = "model".equals(span.kind()) || "tool".equals(span.kind()) || "agent".equals(span.kind());
            for (TurnWindow turn : turns) {
                if (span.endMs() > turn.createdAt() && span.startMs() < turn.windowEnd()) {
                    intersectsAny = true;
                    if (isApproval) {
                        turnsWithUnattributedApproval.add(turn.turnId());
                    } else if (isWork) {
                        turnsWithUnattributedWork.add(turn.turnId());
                    }
                }
            }
            if (intersectsAny) {
                coverageReasons.add("spans_unattributed");
            }
        }
        return new AttributionResult(result, turnsWithUnattributedApproval, turnsWithUnattributedWork);
    }

    private List<TurnTimelineSummary> summarizeTurns(
            List<TurnWindow> turns,
            List<SpanEntry> spans,
            AttributionResult attribution,
            ModelCollection modelCollection,
            ApprovalCollection approvalCollection,
            boolean hasEventSource,
            List<SpanEntry> setupSpansOut) {
        Map<String, List<SpanEntry>> spansByTurn = new HashMap<>();
        for (SpanEntry span : spans) {
            if (span.turnId() != null) {
                spansByTurn.computeIfAbsent(span.turnId(), ignored -> new ArrayList<>()).add(span);
            }
        }

        List<TurnTimelineSummary> summaries = new ArrayList<>(turns.size());
        for (TurnWindow turn : turns) {
            Long wallMs = turn.completedAt() != null ? turn.completedAt() - turn.createdAt() : null;
            List<SpanEntry> turnSpans = spansByTurn.getOrDefault(turn.turnId(), List.of());

            boolean unattributedWorkForTurn = attribution.turnsWithUnattributedWork().contains(turn.turnId());
            boolean unattributedApprovalForTurn = attribution.turnsWithUnattributedApproval().contains(turn.turnId());
            boolean modelIncompleteForTurn = modelCollection.historyUnavailable()
                    || (modelCollection.truncated()
                            && (modelCollection.earliestStartMs() == null
                                    || turn.createdAt() <= modelCollection.earliestStartMs()));
            boolean approvalTruncatedForTurn = approvalCollection.truncated()
                    && (approvalCollection.earliestEventAt() == null
                            || turn.createdAt() <= approvalCollection.earliestEventAt());
            boolean openApprovalForTurn = approvalCollection.turnsWithOpenApproval().contains(turn.turnId())
                    || hasUnattributedOpenApprovalInWindow(turn, approvalCollection.unattributedOpenApprovalTimes());

            long upperBound = turn.completedAt() != null ? turn.completedAt() : Long.MAX_VALUE;
            List<Interval> workIntervals = new ArrayList<>();
            List<Interval> approvalIntervals = new ArrayList<>();
            Long firstObservedStartMs = null;

            for (SpanEntry span : turnSpans) {
                if (span.startMs() < turn.createdAt() || span.startMs() > upperBound) {
                    continue;
                }
                long clippedEnd = Math.min(span.endMs(), upperBound);
                if (clippedEnd <= span.startMs()) {
                    continue;
                }
                if (firstObservedStartMs == null || span.startMs() < firstObservedStartMs) {
                    firstObservedStartMs = span.startMs();
                }
                if ("wait".equals(span.kind()) && "approval_wait".equals(span.category())) {
                    approvalIntervals.add(new Interval(span.startMs(), clippedEnd));
                } else if ("model".equals(span.kind()) || "tool".equals(span.kind()) || "agent".equals(span.kind())) {
                    workIntervals.add(new Interval(span.startMs(), clippedEnd));
                }
            }

            Long setupWaitMs = null;
            if (!modelIncompleteForTurn
                    && !unattributedWorkForTurn
                    && !unattributedApprovalForTurn
                    && firstObservedStartMs != null) {
                long gap = firstObservedStartMs - turn.createdAt();
                setupWaitMs = gap;
                if (gap >= SETUP_WAIT_MIN_MS) {
                    setupSpansOut.add(new SpanEntry(
                            "wait:setup:" + turn.turnId(),
                            "wait",
                            "setup_or_queue",
                            null,
                            null,
                            turn.turnId(),
                            turn.createdAt(),
                            firstObservedStartMs,
                            true));
                }
            }

            Long approvalWaitMs;
            if (!hasEventSource || openApprovalForTurn || approvalTruncatedForTurn
                    || approvalCollection.incomplete() || unattributedApprovalForTurn) {
                approvalWaitMs = null;
            } else {
                approvalWaitMs = unionDuration(approvalIntervals);
            }

            Long workMs;
            if (modelIncompleteForTurn || unattributedWorkForTurn || workIntervals.isEmpty()) {
                workMs = null;
            } else {
                workMs = unionDuration(workIntervals);
            }

            summaries.add(new TurnTimelineSummary(
                    turn.turnId(),
                    turn.status(),
                    turn.createdAt(),
                    turn.completedAt(),
                    wallMs,
                    setupWaitMs,
                    approvalWaitMs,
                    workMs));
        }
        return summaries;
    }

    private static boolean hasUnattributedOpenApprovalInWindow(TurnWindow turn, List<Long> openTimes) {
        for (long time : openTimes) {
            if (time >= turn.createdAt() && time <= turn.windowEnd()) {
                return true;
            }
        }
        return false;
    }

    private static String findUniqueContainingTurn(long startMs, long endMs, List<TurnWindow> turns) {
        String matched = null;
        for (TurnWindow turn : turns) {
            if (startMs >= turn.createdAt() && endMs <= turn.windowEnd()) {
                if (matched != null) {
                    return null;
                }
                matched = turn.turnId();
            }
        }
        return matched;
    }

    private static List<SpanEntry> normalizeAndBoundSpans(List<SpanEntry> spans) {
        Map<String, SpanEntry> unique = new LinkedHashMap<>();
        for (SpanEntry span : spans) {
            if (span == null || StringUtils.isBlank(span.id())
                    || !isValidTimestamp(span.startMs()) || !isValidTimestamp(span.endMs())
                    || span.endMs() <= span.startMs()) {
                continue;
            }
            unique.putIfAbsent(span.id(), span);
        }
        List<SpanEntry> sorted = new ArrayList<>(unique.values());
        sorted.sort(Comparator.comparingLong(SpanEntry::startMs)
                .thenComparingLong(SpanEntry::endMs)
                .thenComparing(SpanEntry::id));
        return sorted;
    }

    private static long unionDuration(List<Interval> intervals) {
        if (intervals.isEmpty()) {
            return 0L;
        }
        List<Interval> sorted = new ArrayList<>(intervals);
        sorted.sort(Comparator.comparingLong(Interval::startMs).thenComparingLong(Interval::endMs));
        long total = 0L;
        long currentStart = sorted.getFirst().startMs();
        long currentEnd = sorted.getFirst().endMs();
        for (int i = 1; i < sorted.size(); i++) {
            Interval next = sorted.get(i);
            if (next.startMs() <= currentEnd) {
                currentEnd = Math.max(currentEnd, next.endMs());
            } else {
                total += currentEnd - currentStart;
                currentStart = next.startMs();
                currentEnd = next.endMs();
            }
        }
        total += currentEnd - currentStart;
        return total;
    }

    private static ObjectNode serializeResponse(
            String sessionId,
            String availability,
            Set<String> coverageReasons,
            boolean truncated,
            List<SpanEntry> spans,
            List<TurnTimelineSummary> turns) {
        ObjectNode root = JsonNodeFactory.instance.objectNode()
                .put("schemaVersion", 1)
                .put("sessionId", sessionId)
                .put("availability", availability);

        ArrayNode reasonsNode = root.putArray("coverageReasons");
        coverageReasons.forEach(reasonsNode::add);
        root.put("truncated", truncated);

        ArrayNode spansNode = root.putArray("spans");
        for (SpanEntry span : spans) {
            ObjectNode node = spansNode.addObject()
                    .put("id", span.id())
                    .put("kind", span.kind());
            if (span.category() != null) {
                node.put("category", span.category());
            }
            if (span.label() != null) {
                node.put("label", span.label());
            }
            if (span.agentId() != null) {
                node.put("agentId", span.agentId());
            }
            if (span.turnId() != null) {
                node.put("turnId", span.turnId());
            }
            node.put("startMs", span.startMs());
            node.put("endMs", span.endMs());
            node.put("inferred", span.inferred());
        }

        ArrayNode turnsNode = root.putArray("turns");
        for (TurnTimelineSummary turn : turns) {
            ObjectNode node = turnsNode.addObject()
                    .put("turnId", turn.turnId())
                    .put("status", turn.status())
                    .put("createdAt", turn.createdAt());
            putNullableLong(node, "completedAt", turn.completedAt());
            putNullableLong(node, "wallMs", turn.wallMs());
            putNullableLong(node, "setupWaitMs", turn.setupWaitMs());
            putNullableLong(node, "approvalWaitMs", turn.approvalWaitMs());
            putNullableLong(node, "workMs", turn.workMs());
        }
        return root;
    }

    private static void putNullableLong(ObjectNode node, String field, Long value) {
        if (value == null) {
            node.putNull(field);
        } else {
            node.put(field, value);
        }
    }

    private static boolean isTimingRelevantModelGap(String gap) {
        // missing_usage only marks absent token counters (e.g. failed/retried API calls)
        // whose request timestamps and durations are still recorded in recent[].
        return !"missing_usage".equals(gap);
    }

    private static String modelCategory(String source) {
        if ("hook".equals(source)) {
            return "model_hook";
        }
        if ("compression".equals(source)) {
            return "model_compression";
        }
        return "model_call";
    }

    private static String normalizeTurnStatus(String status) {
        if (StringUtils.isBlank(status)) {
            return "UNKNOWN";
        }
        String sanitized = sanitizeLabel(status);
        return sanitized == null ? "UNKNOWN" : sanitized;
    }

    private static boolean isValidTimestamp(long value) {
        return value >= 0L && value <= MAX_SAFE_TIMESTAMP_MS;
    }

    private static Long integralLong(JsonNode node) {
        if (node == null || !node.isIntegralNumber() || !node.canConvertToLong()) {
            return null;
        }
        return node.longValue();
    }

    private static Long firstIntegral(JsonNode object, String firstField, String secondField) {
        Long value = integralLong(object.get(firstField));
        return value != null ? value : integralLong(object.get(secondField));
    }

    private static String sanitizeLabel(String raw) {
        if (StringUtils.isBlank(raw)) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.chars().anyMatch(Character::isISOControl)) {
            return null;
        }
        String truncated = StringUtils.truncate(trimmed, MAX_LABEL_LENGTH);
        if (!truncated.isEmpty() && Character.isHighSurrogate(truncated.charAt(truncated.length() - 1))) {
            truncated = truncated.substring(0, truncated.length() - 1);
        }
        return truncated.isEmpty() ? null : truncated;
    }

    private static String sanitizeIdentifier(String raw) {
        if (StringUtils.isBlank(raw)) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.length() > MAX_IDENTIFIER_LENGTH || trimmed.chars().anyMatch(Character::isISOControl)) {
            return null;
        }
        return trimmed;
    }

    private record TurnWindow(
            String turnId,
            String status,
            long createdAt,
            Long completedAt,
            long windowEnd) { }

    private record SpanEntry(
            String id,
            String kind,
            String category,
            String label,
            String agentId,
            String turnId,
            long startMs,
            long endMs,
            boolean inferred) {
        SpanEntry withTurnId(String resolvedTurnId) {
            return new SpanEntry(id, kind, category, label, agentId, resolvedTurnId, startMs, endMs, inferred);
        }
    }

    private record Interval(long startMs, long endMs) { }

    private record AttributionResult(
            List<SpanEntry> spans,
            Set<String> turnsWithUnattributedApproval,
            Set<String> turnsWithUnattributedWork) { }

    private record ModelCollection(
            List<SpanEntry> spans,
            boolean truncated,
            boolean historyUnavailable,
            Long earliestStartMs) { }

    private record ToolCollection(List<SpanEntry> spans, boolean truncated) { }

    private record AgentCollection(List<SpanEntry> spans, boolean truncated) { }

    private record ApprovalCollection(
            List<SpanEntry> spans,
            Set<String> turnsWithOpenApproval,
            List<Long> unattributedOpenApprovalTimes,
            boolean truncated,
            boolean incomplete,
            Long earliestEventAt) { }

    private record TurnTimelineSummary(
            String turnId,
            String status,
            long createdAt,
            Long completedAt,
            Long wallMs,
            Long setupWaitMs,
            Long approvalWaitMs,
            Long workMs) { }
}
