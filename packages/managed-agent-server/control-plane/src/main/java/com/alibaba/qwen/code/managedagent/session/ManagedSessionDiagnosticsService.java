package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.BooleanSupplier;

@Service
@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
        isolation = Isolation.REPEATABLE_READ)
public class ManagedSessionDiagnosticsService {
    private static final int MAX_ATTEMPTS_LIMIT = 200;
    private static final String UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;
    private final SessionAdmissionStore lineage;
    private final ManagedModelAttemptStore attempts;
    private BooleanSupplier persistModelAttempts = () -> false;

    public ManagedSessionDiagnosticsService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this(sessions, records, null, null);
    }

    public ManagedSessionDiagnosticsService(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage) {
        this(sessions, records, lineage, null);
    }

    @Autowired
    public ManagedSessionDiagnosticsService(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage, ManagedModelAttemptStore attempts) {
        this.sessions = sessions;
        this.records = records;
        this.lineage = lineage;
        this.attempts = attempts;
    }

    @Autowired(required = false)
    void configureSettings(ManagedAgentSettings settings) {
        this.persistModelAttempts = settings == null
                ? () -> false
                : () -> settings.getDiagnostics() != null
                        && settings.getDiagnostics().isPersistModelAttempts();
    }

    public void configurePersistModelAttempts(BooleanSupplier enabled) {
        this.persistModelAttempts = Objects.requireNonNull(enabled);
    }

    public JsonNode context(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        var read = records.findModelDiagnostics(tenantId, sessionId);
        JsonNode context = read.context();
        Set<String> reasons = new LinkedHashSet<>();
        if (context != null && !context.path("attributionComplete").asBoolean()) {
            reasons.add("attribution_incomplete");
        }
        if (context != null && context.path("detailsTruncated").asBoolean()) {
            reasons.add("details_truncated");
        }
        ObjectNode result = envelope(session, read.readRevision(), context != null, reasons);
        nullableCounter(result, "sourceSequence", read.contextSequence());
        result.put("estimated", true).put("stale", read.stale());
        ArrayNode staleReasons = result.putArray("staleReasons");
        if (read.stale()) {
            staleReasons.add("context_changed");
        }
        ObjectNode selected = context == null ? null : select(context,
                "version", "attemptId", "turnId", "model", "observedAt", "inputTokens", "cachedTokens",
                "contextWindowSize", "breakdown", "thresholds", "details", "attributionComplete", "detailsTruncated");
        if (selected != null && attempts != null && selected.path("turnId").isTextual()) {
            String publicId = attempts.publicTurnIds(tenantId, sessionId, List.of(selected.path("turnId").textValue()))
                    .get(selected.path("turnId").textValue());
            if (publicId != null) {
                selected.put("turnId", publicId);
            }
        }
        result.set("context", selected == null ? JsonNodeFactory.instance.nullNode() : selected);
        return result;
    }

    public JsonNode statistics(String tenantId, String actorId, String sessionId) {
        return statistics(tenantId, actorId, sessionId, false, false);
    }

    public JsonNode statistics(String tenantId, String actorId, String sessionId, boolean includeChildren) {
        return statistics(tenantId, actorId, sessionId, includeChildren, false);
    }

    public JsonNode statistics(String tenantId, String actorId, String sessionId,
            boolean includeChildren, boolean includeHistory) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        var read = records.findModelDiagnostics(tenantId, sessionId);
        JsonNode statistics = read.statistics();
        Set<String> reasons = new LinkedHashSet<>(read.coverageGaps());
        if (statistics != null) {
            statistics.path("coverage").path("gaps").forEach(value -> reasons.add(value.asText()));
        }
        ObjectNode result = envelope(session, read.readRevision(), statistics != null, reasons);
        nullableCounter(result, "sourceSequence", read.statisticsSequence());
        result.set("statistics", statistics == null ? JsonNodeFactory.instance.nullNode() : select(statistics,
                "version", "snapshotRevision", "observedAt", "coverage", "totals", "sources", "models",
                "overflow", "recent", "modelBreakdownOmitted", "samplesTruncated"));
        if (attempts != null && result.path("statistics").path("recent") instanceof ArrayNode samples
                && !samples.isEmpty()) {
            List<JsonNode> translated = withPublicTurnIds(tenantId, sessionId, samples);
            samples.removeAll();
            translated.forEach(samples::add);
        }
        if (includeChildren) {
            result.set("rollup", ManagedSessionUsageRollup.modelRollup(
                    sessions, records, lineage, tenantId, actorId, session, read));
        }
        if (attempts != null) {
            long promptCount = attempts.countSessionTurns(tenantId, sessionId);
            result.put("promptCount", promptCount);
            if (includeHistory && persistModelAttempts.getAsBoolean()) {
                String head = records.diagnosticCommittedSequence(tenantId, sessionId);
                long upper = head == null ? 0L : Long.parseLong(head);
                ManagedModelAttemptStore.RecentAttempts recent = head == null
                        ? new ManagedModelAttemptStore.RecentAttempts(List.of(), false)
                        : attempts.listRecentAttempts(tenantId, sessionId, upper,
                                ManagedModelHistoryAggregator.RECENT_ATTEMPT_WINDOW);
                List<ManagedModelAttemptStore.TurnWindow> turns = attempts.listSessionTurns(
                        tenantId, sessionId, ManagedModelHistoryAggregator.MAX_HISTORY_TURNS);
                List<Long> compactions = head == null ? List.of()
                        : attempts.listCompactionTimestamps(tenantId, sessionId, upper,
                                ManagedModelHistoryAggregator.MAX_HISTORY_MINUTES);
                long recordedTotalRequests = statistics == null ? 0L
                        : statistics.path("totals").path("requests").path("total").asLong(0L);
                var aggregated = ManagedModelHistoryAggregator.aggregate(
                        new ManagedModelAttemptStore.RecentAttempts(
                                withPublicTurnIds(tenantId, sessionId, recent.items()), recent.truncated()),
                        turns, promptCount > turns.size(), compactions, recordedTotalRequests);
                result.set("recentSamples", aggregated.recentSamples());
                result.put("recentSamplesTruncated", aggregated.recentSamplesTruncated());
                result.set("recentFailures", aggregated.recentFailures());
                result.set("failuresByKind", aggregated.failuresByKind());
                result.set("usageHistory", aggregated.usageHistory());
            }
        }
        return result;
    }

    public JsonNode modelAttempts(String tenantId, String actorId, String sessionId,
            String turnId, String source, String cursor, int limit) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (limit < 1 || limit > MAX_ATTEMPTS_LIMIT) {
            throw new ManagedAgentException(400, "invalid_limit",
                    "Limit must be between 1 and " + MAX_ATTEMPTS_LIMIT + ".");
        }
        String normalizedSource = source == null || source.isEmpty() ? null : source;
        if (normalizedSource != null && !ManagedModelDiagnostics.SOURCES.contains(normalizedSource)) {
            throw new ManagedAgentException(400, "invalid_source", "Unknown model attempt source.");
        }
        String normalizedTurnId = turnId == null || turnId.isEmpty() ? null : turnId;
        if (normalizedTurnId != null && (normalizedTurnId.isBlank() || normalizedTurnId.length() > 128
                || normalizedTurnId.chars().anyMatch(Character::isISOControl))) {
            throw new ManagedAgentException(400, "invalid_turn_id", "Turn id is invalid.");
        }
        if (attempts == null || !persistModelAttempts.getAsBoolean()) {
            if (cursor != null && !cursor.isEmpty()) {
                throw new ManagedAgentException(400, "invalid_cursor", "Model attempts cursor is invalid.");
            }
            ObjectNode disabled = JsonNodeFactory.instance.objectNode()
                    .put("schemaVersion", 1)
                    .put("sessionId", session.sessionId())
                    .put("scope", "self")
                    .putNull("readRevision")
                    .putNull("coveredThroughSequence")
                    .put("availability", "unsupported")
                    .put("hasMore", false)
                    .putNull("nextCursor");
            disabled.putArray("coverageReasons");
            disabled.putArray("items");
            return disabled;
        }
        String readRevision = records.diagnosticReadRevision(tenantId, sessionId);
        String head = records.diagnosticCommittedSequence(tenantId, sessionId);
        ObjectNode result = JsonNodeFactory.instance.objectNode()
                .put("schemaVersion", 1)
                .put("sessionId", session.sessionId())
                .put("scope", "self");
        if (readRevision == null) {
            result.putNull("readRevision");
        } else {
            result.put("readRevision", readRevision);
        }
        if (head == null) {
            result.putNull("coveredThroughSequence");
        } else {
            result.put("coveredThroughSequence", head);
        }
        ArrayNode coverageReasons = result.putArray("coverageReasons");
        ArrayNode items = result.putArray("items");
        result.put("hasMore", false).putNull("nextCursor");
        if (head == null) {
            if (cursor != null && !cursor.isEmpty()) {
                throw new ManagedAgentException(400, "invalid_cursor", "Model attempts cursor is invalid.");
            }
            result.put("availability", session.workspace() == null ? "unsupported" : "not_recorded");
            if (session.workspace() != null) {
                coverageReasons.add("not_recorded");
            }
            return result;
        }
        String subject = DigestUtils.sha256Hex(JsonNodeFactory.instance.arrayNode()
                .add("managed-model-attempts/1").add(tenantId).add(actorId).add(sessionId)
                .add(normalizedTurnId == null ? "" : normalizedTurnId)
                .add(normalizedSource == null ? "" : normalizedSource)
                .toString().getBytes(StandardCharsets.UTF_8));
        AttemptPosition pos = parseAttemptCursor(subject, cursor, Long.parseLong(head));
        result.put("coveredThroughSequence", Long.toString(pos.upper()));
        String promptFilter = normalizedTurnId == null ? null
                : attempts.promptIdOf(tenantId, sessionId, normalizedTurnId);
        var page = normalizedTurnId != null && promptFilter == null
                ? new ManagedModelAttemptStore.AttemptPage(List.of(), false, false, null, null)
                : attempts.listAttempts(tenantId, sessionId, promptFilter, normalizedSource,
                        pos.upper(), pos.time(), pos.key(), limit);
        withPublicTurnIds(tenantId, sessionId, page.items()).forEach(items::add);
        result.put("hasMore", page.hasMore());
        if (page.hasMore()) {
            result.put("nextCursor", Base64.getUrlEncoder().withoutPadding().encodeToString(
                    (subject + ":" + pos.upper() + ":" + page.lastTime() + ":" + page.lastKey())
                            .getBytes(StandardCharsets.UTF_8)));
        }
        if (page.partial()) {
            coverageReasons.add("page_budget_exhausted");
            result.put("availability", "partial");
        } else if (items.isEmpty() && cursor == null && normalizedTurnId == null && normalizedSource == null) {
            result.put("availability", session.workspace() == null ? "unsupported" : "not_recorded");
            if (session.workspace() != null) {
                coverageReasons.add("not_recorded");
            }
        } else {
            result.put("availability", "available");
        }
        return result;
    }

    /**
     * Attempt records store the Harness prompt id in their turn field. The public contract speaks public Turn ids
     * (the ones transcript, Tasks and Turn admission use), so every sample leaves here with its prompt id mapped to
     * the public Turn id; a prompt that is not a public Turn of this Session reads as no Turn.
     */
    private List<JsonNode> withPublicTurnIds(String tenantId, String sessionId, Iterable<JsonNode> samples) {
        List<String> prompts = new ArrayList<>();
        samples.forEach(sample -> {
            if (sample.path("turnId").isTextual()) {
                prompts.add(sample.path("turnId").textValue());
            }
        });
        Map<String, String> publicIds = prompts.isEmpty() ? Map.of()
                : attempts.publicTurnIds(tenantId, sessionId, prompts);
        List<JsonNode> translated = new ArrayList<>();
        for (JsonNode sample : samples) {
            ObjectNode copy = sample.deepCopy();
            if (sample.path("turnId").isTextual()) {
                String publicId = publicIds.get(sample.path("turnId").textValue());
                if (publicId == null) {
                    copy.putNull("turnId");
                } else {
                    copy.put("turnId", publicId);
                }
            }
            translated.add(copy);
        }
        return translated;
    }

    private static AttemptPosition parseAttemptCursor(String subject, String cursor, long head) {
        if (cursor == null || cursor.isEmpty()) {
            return new AttemptPosition(head, null, null);
        }
        try {
            if (cursor.length() > 512) {
                throw new IllegalArgumentException();
            }
            String[] parts = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8).split(":", -1);
            if (parts.length != 4 || !subject.equals(parts[0]) || !parts[1].matches("[0-9]{1,19}")
                    || !parts[2].matches("[0-9]{1,16}") || !parts[3].matches(UUID_PATTERN)) {
                throw new IllegalArgumentException();
            }
            long upper = Long.parseLong(parts[1]);
            long time = Long.parseLong(parts[2]);
            if (upper < 0 || upper > head || time > 9_007_199_254_740_991L) {
                throw new IllegalArgumentException();
            }
            return new AttemptPosition(upper, time, parts[3]);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_cursor", "Model attempts cursor is invalid.");
        }
    }

    private record AttemptPosition(long upper, Long time, String key) { }

    private static ObjectNode envelope(SessionRecord session, Long revision, boolean observed, Set<String> reasons) {
        ObjectNode result = JsonNodeFactory.instance.objectNode().put("schemaVersion", 1)
                .put("sessionId", session.sessionId())
                .put("availability", observed ? reasons.isEmpty() ? "available" : "partial"
                        : session.workspace() == null ? "unsupported" : "not_recorded");
        nullableCounter(result, "readRevision", revision);
        ArrayNode coverage = result.putArray("coverageReasons");
        reasons.forEach(coverage::add);
        return result;
    }

    private static void nullableCounter(ObjectNode target, String name, Long value) {
        if (value == null) {
            target.putNull(name);
        } else {
            target.put(name, Long.toString(value));
        }
    }

    private static ObjectNode select(JsonNode source, String... fields) {
        ObjectNode result = JsonNodeFactory.instance.objectNode();
        for (String field : fields) {
            result.set(field, source.path(field).deepCopy());
        }
        return result;
    }
}
