package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.UnprojectedTail;
import com.alibaba.qwen.code.managedagent.persistence.AgentMessageProjection.MessagePosition;
import com.alibaba.qwen.code.managedagent.persistence.AgentMessageProjection.MessageSize;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Chronological history-to-stream handoff reader separated from forward export
 * so clients can stream through {@code covered_sequence} immediately while
 * preserving replay-floor, cursor-invalidation, and multi-page consistency
 * invariants.
 */
final class MessageHandoffReader {
    static final int HANDOFF_CURSOR_VERSION = 2;
    static final int MAX_HANDOFF_TAIL_EVENTS = 256;

    // H2 snapshots each table at first access in REPEATABLE_READ; the session
    // lookup opens ma_turn, ma_public_event, ma_message, and ma_resource before
    // this statement, aligning H2's view with MySQL InnoDB's transaction-wide
    // snapshot. The session-turn index has no status column, so the active Turn
    // is searched among the newest 20 only, as the ACP adapter's own lookup does;
    // otherwise an idle Session would scan its whole Turn history on every load.
    static final String FIRST_PAGE_PROGRESS_SQL =
            "SELECT s.covered_sequence, s.projection_version, s.last_sequence, s.replay_floor_sequence,"
                    + " (SELECT recent.turn_id FROM (SELECT t.turn_id, t.status, t.gmt_create FROM ma_turn t"
                    + " WHERE t.tenant_id = ? AND t.session_id = ?"
                    + " ORDER BY t.gmt_create DESC, t.turn_id DESC LIMIT 20) recent"
                    + " WHERE recent.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                    + " ORDER BY recent.gmt_create DESC, recent.turn_id DESC LIMIT 1) AS active_turn_id,"
                    + " (SELECT COUNT(*) FROM ma_public_event e"
                    + " WHERE e.tenant_id = s.tenant_id AND e.session_id = s.session_id AND 1 = 0)"
                    + " AS event_snapshot,"
                    + " (SELECT COUNT(*) FROM ma_message m"
                    + " WHERE m.tenant_id = s.tenant_id AND m.session_id = s.session_id AND 1 = 0)"
                    + " AS message_snapshot,"
                    + " (SELECT COUNT(*) FROM ma_resource r"
                    + " WHERE r.tenant_id = s.tenant_id AND r.session_id = s.session_id AND 1 = 0)"
                    + " AS resource_snapshot"
                    + " FROM ma_event_stream s"
                    + " WHERE s.tenant_id = ? AND s.session_id = ?"
                    + " AND s.stream_kind = 'SESSION' AND s.stream_id = ''";

    private static final String NEXT_PAGE_PROGRESS_SQL =
            "SELECT s.covered_sequence, s.projection_version, s.last_sequence, s.replay_floor_sequence,"
                    + " (SELECT COUNT(*) FROM ma_public_event e"
                    + " WHERE e.tenant_id = s.tenant_id AND e.session_id = s.session_id AND 1 = 0)"
                    + " AS event_snapshot,"
                    + " (SELECT COUNT(*) FROM ma_message m"
                    + " WHERE m.tenant_id = s.tenant_id AND m.session_id = s.session_id AND 1 = 0)"
                    + " AS message_snapshot,"
                    + " (SELECT COUNT(*) FROM ma_resource r"
                    + " WHERE r.tenant_id = s.tenant_id AND r.session_id = s.session_id AND 1 = 0)"
                    + " AS resource_snapshot"
                    + " FROM ma_event_stream s"
                    + " WHERE s.tenant_id = ? AND s.session_id = ?"
                    + " AND s.stream_kind = 'SESSION' AND s.stream_id = ''";

    private final AgentStoreRows storeRows;
    private final AgentMessageProjection messageProjection;
    private final MessageHandoffRewind rewind;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;

    MessageHandoffReader(AgentEventJournal eventJournal, AgentStoreRows storeRows,
            AgentMessageProjection messageProjection, JdbcTemplate jdbc,
            ObjectMapper objectMapper) {
        this.storeRows = storeRows;
        this.messageProjection = messageProjection;
        this.rewind = new MessageHandoffRewind(eventJournal, storeRows, jdbc);
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
    }

    MessageHandoffPage findMessageHandoffPage(String tenantId, String sessionId,
            String cursor, int limit) {
        storeRows.requireSession(tenantId, sessionId, true);
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "invalid_limit",
                    "Limit must be between 1 and 100.");
        }
        boolean firstPage = StringUtils.isBlank(cursor);
        Map<String, Object> progress = firstPage
                ? jdbc.queryForMap(FIRST_PAGE_PROGRESS_SQL, tenantId, sessionId, tenantId, sessionId)
                : jdbc.queryForMap(NEXT_PAGE_PROGRESS_SQL, tenantId, sessionId);
        long covered = ((Number) progress.get("covered_sequence")).longValue();
        int projection = ((Number) progress.get("projection_version")).intValue();
        long lastSequence = ((Number) progress.get("last_sequence")).longValue();
        long replayFloor = ((Number) progress.get("replay_floor_sequence")).longValue();
        String activeTurnId = firstPage && progress.get("active_turn_id") instanceof String turn
                ? turn : null;
        if (covered < replayFloor) {
            throw new ManagedAgentException(503, "message_projection_pending",
                    "Retry after pending messages have been projected.");
        }
        String scope = ManagedSessionStore.sessionScopeKey(tenantId, sessionId);
        MessagePosition position = firstPage
                ? new MessagePosition(HANDOFF_CURSOR_VERSION, scope, false, projection, covered, -1L, "")
                : decodeHandoffPosition(cursor, scope, covered, projection, replayFloor);
        UnprojectedTail tail = firstPage && covered < lastSequence
                ? readUnprojectedTail(tenantId, sessionId, covered, lastSequence)
                : UnprojectedTail.EMPTY;
        List<MessageSize> candidates = MessagePageCandidates.find(jdbc, tenantId, sessionId,
                position, false, 0L, limit);
        List<MessageSize> selected = MessagePageCandidates.select(candidates, limit);
        if (selected.isEmpty()) {
            return new MessageHandoffPage(List.of(), Map.of(), false, null, covered, position.through(),
                    lastSequence, activeTurnId, tail);
        }
        List<ItemRecord> rows = MessagePageCandidates.rows(jdbc, storeRows, messageProjection,
                tenantId, sessionId, selected, covered);
        if (!firstPage) {
            rows = rewind.rewindIfNeeded(tenantId, sessionId, rows, position.through(), covered, replayFloor);
        }
        boolean more = selected.size() < candidates.size();
        MessageSize last = selected.getLast();
        String next = more ? messageProjection.messageCursor(new MessagePosition(HANDOFF_CURSOR_VERSION,
                scope, false, projection, position.through(), last.sequence(), last.id())) : null;
        return new MessageHandoffPage(rows, turnUsage(tenantId, sessionId, rows, position.through()),
                more, next, covered, position.through(), lastSequence, activeTurnId, tail);
    }

    private Map<String, Map<String, Object>> turnUsage(String tenantId, String sessionId,
            List<ItemRecord> items, long through) {
        List<String> turns = items.stream()
                .filter(item -> item.itemId().equals(EventIdentity.assistantItemId(item.turnId())))
                .map(ItemRecord::turnId).toList();
        if (turns.isEmpty()) {
            return Map.of();
        }
        List<Object> arguments = new ArrayList<>(List.of(tenantId, sessionId, through));
        arguments.addAll(turns);
        Map<String, Map<String, Object>> usage = new HashMap<>();
        jdbc.query("SELECT turn_id, data_json FROM ma_public_event"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')"
                        + " AND sequence_id <= ? AND turn_id IN (" + AgentStoreRows.placeholders(turns.size()) + ")",
                row -> {
                    if (storeRows.readMap(row.getString("data_json")).get("usage") instanceof Map<?, ?> reported) {
                        Map<String, Object> tokens = new HashMap<>();
                        reported.forEach((field, value) -> tokens.put(String.valueOf(field), value));
                        usage.put(EventIdentity.assistantItemId(row.getString("turn_id")), tokens);
                    }
                }, arguments.toArray());
        return usage;
    }

    private MessagePosition decodeHandoffPosition(String cursor, String scope,
            long covered, int projection, long replayFloor) {
        MessagePosition position;
        try {
            if (cursor.length() > 4096) {
                throw new IllegalArgumentException();
            }
            position = objectMapper.readValue(
                    Base64.getUrlDecoder().decode(cursor), MessagePosition.class);
        } catch (IOException | IllegalArgumentException invalid) {
            throw invalidMessageCursor();
        }
        if (position.version() != HANDOFF_CURSOR_VERSION
                || !scope.equals(position.scope())
                || position.backward()
                || position.projection() < 1
                || position.through() < 0L
                || position.sequence() < 0L
                || position.sequence() > position.through()
                || position.item() == null
                || position.item().isEmpty()
                || position.item().length() > 512) {
            throw invalidMessageCursor();
        }
        if (position.projection() != projection) {
            throw MessageHandoffRewind.projectionChanged();
        }
        if (position.through() > covered) {
            throw invalidMessageCursor();
        }
        if (position.through() < replayFloor) {
            throw MessageHandoffRewind.projectionChanged();
        }
        return position;
    }

    private UnprojectedTail readUnprojectedTail(String tenantId, String sessionId,
            long covered, long lastSequence) {
        List<TailEvent> events = jdbc.query(
                "SELECT event_type, turn_id FROM ma_public_event"
                        + " WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ?"
                        + " AND sequence_id > ? AND sequence_id <= ?"
                        + " ORDER BY sequence_id ASC LIMIT ?",
                (row, index) -> new TailEvent(row.getString("event_type"), row.getString("turn_id")),
                tenantId, sessionId, covered, lastSequence, MAX_HANDOFF_TAIL_EVENTS + 1);
        boolean truncated = events.size() > MAX_HANDOFF_TAIL_EVENTS
                || (long) events.size() != (lastSequence - covered);
        int count = Math.min(events.size(), MAX_HANDOFF_TAIL_EVENTS);
        Set<String> types = new LinkedHashSet<>();
        Set<String> turns = new LinkedHashSet<>();
        for (int index = 0; index < count; index++) {
            TailEvent event = events.get(index);
            if (event.type() != null) {
                types.add(event.type());
            }
            if (StringUtils.isNotBlank(event.turnId())) {
                turns.add(event.turnId());
            } else if (event.type() != null
                    && (event.type().startsWith("item.") || event.type().startsWith("turn."))) {
                turns.add("");
            }
        }
        return new UnprojectedTail(truncated, types, turns);
    }

    private static ManagedAgentException invalidMessageCursor() {
        return new ManagedAgentException(400, "invalid_message_cursor",
                "The message cursor is invalid for this Session and direction.");
    }

    private record TailEvent(String type, String turnId) {}
}
