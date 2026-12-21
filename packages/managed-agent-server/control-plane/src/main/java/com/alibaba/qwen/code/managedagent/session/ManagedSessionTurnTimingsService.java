package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Passive read-only projection of sanitized Turn phase timings and optional W3C {@code traceId}.
 */
@Service
public class ManagedSessionTurnTimingsService {
    private static final int DEFAULT_LIMIT = 20;
    private static final int MAX_LIMIT = 100;
    private static final int MAX_TURN_ID_LENGTH = 128;
    private static final int MAX_CURSOR_LENGTH = 1024;

    private final ManagedAgentService sessions;
    private final SessionQueryStore store;
    private final ManagedAgentSettings settings;
    private final ObjectMapper json;

    @Autowired
    public ManagedSessionTurnTimingsService(
            ManagedAgentService sessions,
            SessionQueryStore store,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.store = store;
        this.settings = settings;
        this.json = json;
    }

    public ManagedSessionTurnTimingsService(
            ManagedAgentService sessions,
            SessionQueryStore store,
            ManagedAgentSettings settings) {
        this(sessions, store, settings, new ObjectMapper());
    }

    @Transactional(
            transactionManager = "managedAgentTransactionManager",
            readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public JsonNode query(
            String tenantId,
            String actorId,
            String sessionId,
            List<String> turnIds,
            String cursor,
            Integer limit) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        int effectiveLimit = limit == null ? DEFAULT_LIMIT : limit;
        if (effectiveLimit < 1 || effectiveLimit > MAX_LIMIT) {
            throw new ManagedAgentException(
                    400, "invalid_limit", "Limit must be between 1 and 100.");
        }
        if (turnIds != null) {
            if (cursor != null && !cursor.isEmpty()) {
                throw new ManagedAgentException(
                        400, "invalid_cursor", "Cursor cannot be combined with turnIds.");
            }
            Set<String> requested = validateTurnIds(turnIds);
            List<TurnPhaseDiagnostics> matched = findByTurnIds(tenantId, sessionId, requested);
            if (limit != null && matched.size() > effectiveLimit) {
                return buildResponse(sessionId, matched.subList(0, effectiveLimit), true, null);
            }
            return buildResponse(sessionId, matched, false, null);
        }

        String subject = subject(tenantId, actorId, sessionId);
        String afterTurnId = decodeCursor(subject, cursor);
        List<TurnPhaseDiagnostics> all = store.listTurnPhaseDiagnostics(tenantId, sessionId);
        int start = 0;
        if (afterTurnId != null) {
            int found = -1;
            for (int i = 0; i < all.size(); i++) {
                if (afterTurnId.equals(all.get(i).turnId())) {
                    found = i;
                    break;
                }
            }
            if (found < 0) {
                throw new ManagedAgentException(
                        400, "invalid_cursor", "Turn timings cursor is invalid.");
            }
            start = found + 1;
        }
        int end = Math.min(all.size(), start + effectiveLimit);
        List<TurnPhaseDiagnostics> slice = start >= all.size() ? List.of() : all.subList(start, end);
        boolean hasMore = end < all.size();
        String nextCursor = hasMore && !slice.isEmpty()
                ? encodeCursor(subject, slice.getLast().turnId())
                : null;
        return buildResponse(sessionId, slice, hasMore, nextCursor);
    }

    private List<TurnPhaseDiagnostics> findByTurnIds(
            String tenantId, String sessionId, Set<String> requested) {
        if (requested.isEmpty()) {
            return List.of();
        }
        if (requested.size() == 1) {
            String single = requested.iterator().next();
            return store.findTurnPhaseDiagnostics(tenantId, sessionId, single)
                    .map(List::of)
                    .orElse(List.of());
        }
        return store.listTurnPhaseDiagnostics(tenantId, sessionId).stream()
                .filter(entry -> requested.contains(entry.turnId()))
                .toList();
    }

    private ObjectNode buildResponse(
            String sessionId,
            List<TurnPhaseDiagnostics> entries,
            boolean hasMore,
            String nextCursor) {
        boolean exposeTraceId = exposeTraceId();
        boolean persistenceEnabled = phaseTimingsPersistenceEnabled();
        ObjectNode response = json.createObjectNode()
                .put("schemaVersion", 1)
                .put("sessionId", sessionId);
        ArrayNode items = json.createArrayNode();
        int withData = 0;
        for (TurnPhaseDiagnostics entry : entries) {
            ObjectNode item = json.createObjectNode().put("turnId", entry.turnId());
            if (entry.promptId() == null) {
                item.putNull("promptId");
            } else {
                item.put("promptId", entry.promptId());
            }
            ObjectNode timingsNode = persistenceEnabled ? toPhaseTimingsNode(entry.phaseTimings()) : null;
            if (timingsNode == null) {
                item.putNull("phaseTimings");
            } else {
                item.set("phaseTimings", timingsNode);
            }
            String traceId = exposeTraceId ? TraceContext.normalizeTraceId(entry.traceId()) : null;
            if (traceId == null) {
                item.putNull("traceId");
            } else {
                item.put("traceId", traceId);
            }
            if (timingsNode != null || traceId != null) {
                withData++;
            }
            items.add(item);
        }
        String availability;
        if (!persistenceEnabled) {
            availability = withData == 0 ? "unsupported" : "partial";
        } else if (withData == 0) {
            availability = "not_recorded";
        } else if (withData == entries.size()) {
            availability = "available";
        } else {
            availability = "partial";
        }
        response.put("availability", availability);
        response.set("items", items);
        response.put("hasMore", hasMore);
        if (nextCursor == null) {
            response.putNull("nextCursor");
        } else {
            response.put("nextCursor", nextCursor);
        }
        return response;
    }

    private ObjectNode toPhaseTimingsNode(TurnPhaseTimings timings) {
        if (timings == null || timings.isEmpty()) {
            return null;
        }
        ObjectNode node = json.createObjectNode();
        if (timings.claimWaitMs() != null) {
            node.put("claimWaitMs", timings.claimWaitMs());
        }
        if (timings.harnessQueueWaitMs() != null) {
            node.put("harnessQueueWaitMs", timings.harnessQueueWaitMs());
        }
        if (timings.harnessExecutionMs() != null) {
            node.put("harnessExecutionMs", timings.harnessExecutionMs());
        }
        if (timings.environmentProvisionMs() != null) {
            node.put("environmentProvisionMs", timings.environmentProvisionMs());
        }
        if (timings.dispatchAttempts() != null) {
            node.put("dispatchAttempts", timings.dispatchAttempts());
        }
        return node.isEmpty() ? null : node;
    }

    private boolean exposeTraceId() {
        return settings == null
                || settings.getDiagnostics() == null
                || settings.getDiagnostics().isExposeTraceId();
    }

    private boolean phaseTimingsPersistenceEnabled() {
        return settings == null
                || settings.getDiagnostics() == null
                || settings.getDiagnostics().isPhaseTimingsPersistenceEnabled();
    }

    private static Set<String> validateTurnIds(List<String> turnIds) {
        if (turnIds.size() > MAX_LIMIT) {
            throw new ManagedAgentException(
                    400, "invalid_turn_ids", "At most 100 turnIds may be requested.");
        }
        Set<String> normalized = new LinkedHashSet<>(turnIds.size());
        for (String turnId : turnIds) {
            if (turnId == null || turnId.isBlank() || turnId.length() > MAX_TURN_ID_LENGTH) {
                throw new ManagedAgentException(
                        400, "invalid_turn_ids", "Each turnId must be a non-blank string up to 128 characters.");
            }
            normalized.add(turnId);
        }
        return normalized;
    }

    private String subject(String tenantId, String actorId, String sessionId) {
        try {
            return DigestUtils.sha256Hex(json.writeValueAsBytes(
                    List.of("turn-timings/1", tenantId, actorId == null ? "" : actorId, sessionId)));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot encode turn timings cursor subject", error);
        }
    }

    private static String encodeCursor(String subject, String turnId) {
        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString((subject + ":" + turnId).getBytes(StandardCharsets.UTF_8));
    }

    private static String decodeCursor(String subject, String cursor) {
        if (cursor == null || cursor.isEmpty()) {
            return null;
        }
        if (cursor.length() > MAX_CURSOR_LENGTH) {
            throw new ManagedAgentException(400, "invalid_cursor", "Turn timings cursor is invalid.");
        }
        try {
            String decoded = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
            if (!decoded.startsWith(subject + ":")) {
                throw new IllegalArgumentException();
            }
            String turnId = decoded.substring(subject.length() + 1);
            if (turnId.isBlank() || turnId.length() > MAX_TURN_ID_LENGTH) {
                throw new IllegalArgumentException();
            }
            return turnId;
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_cursor", "Turn timings cursor is invalid.");
        }
    }
}
