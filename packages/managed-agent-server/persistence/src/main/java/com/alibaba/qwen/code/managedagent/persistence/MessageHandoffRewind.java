package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Reconstructs live-mutated {@code ma_message} rows back to a handoff page's
 * fixed {@code throughSequence} cut inside the page's read-only transaction,
 * failing closed when bounded reconstruction is impossible. A rewound assistant
 * message restores its parts, text, and status at the cut and clamps
 * {@code lastSequence} to it, but keeps its live {@code revision} and
 * {@code updatedAt}; callers that need those at the cut must not rely on it.
 */
final class MessageHandoffRewind {
    static final int MAX_REWIND_EVENTS = 1024;
    static final int MAX_REPROJECT_EVENTS = 1024;

    private final AgentEventJournal eventJournal;
    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;

    MessageHandoffRewind(AgentEventJournal eventJournal, AgentStoreRows storeRows,
            JdbcTemplate jdbc) {
        this.eventJournal = eventJournal;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
    }

    List<ItemRecord> rewindIfNeeded(String tenantId, String sessionId, List<ItemRecord> rows,
            long through, long covered, long replayFloor) {
        boolean drifted = false;
        for (ItemRecord row : rows) {
            if (row.lastSequence() > through) {
                drifted = true;
                break;
            }
        }
        if (!drifted) {
            return rows;
        }
        List<EventRecord> suffix = readContiguousSuffix(tenantId, sessionId, through, covered);
        List<ItemRecord> result = new ArrayList<>(rows.size());
        for (ItemRecord row : rows) {
            if (row.lastSequence() <= through) {
                result.add(row);
            } else {
                result.add(reconstructItem(tenantId, sessionId, row, through, replayFloor, suffix));
            }
        }
        return List.copyOf(result);
    }

    private List<EventRecord> readContiguousSuffix(String tenantId, String sessionId,
            long through, long covered) {
        if (covered <= through || covered - through > MAX_REWIND_EVENTS) {
            throw projectionChanged();
        }
        List<EventRecord> suffix = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ?"
                        + " AND sequence_id > ? AND sequence_id <= ?"
                        + " ORDER BY sequence_id ASC LIMIT ?",
                eventJournal.eventMapper,
                tenantId, sessionId, through, covered, MAX_REWIND_EVENTS + 1);
        if (suffix.size() > MAX_REWIND_EVENTS) {
            throw projectionChanged();
        }
        long expected = through + 1L;
        for (EventRecord event : suffix) {
            if (event.sequence() != expected || "stream.reconciled".equals(event.type())) {
                throw projectionChanged();
            }
            expected++;
        }
        if (expected - 1L != covered) {
            throw projectionChanged();
        }
        return suffix;
    }

    private ItemRecord reconstructItem(String tenantId, String sessionId, ItemRecord item,
            long through, long replayFloor, List<EventRecord> suffix) {
        if ("message".equals(item.type()) && "assistant".equals(item.role())) {
            ItemRecord rewound = tryRewindAssistantMessage(item, through, suffix);
            if (rewound != null) {
                return rewound;
            }
            throw projectionChanged();
        }
        if (item.firstSequence() <= replayFloor) {
            throw projectionChanged();
        }
        if ("tool_call".equals(item.type())) {
            return reprojectToolItem(tenantId, sessionId, item, through);
        }
        if ("message".equals(item.type()) && "user".equals(item.role())) {
            return reprojectUserMessage(tenantId, sessionId, item, through);
        }
        throw projectionChanged();
    }

    private ItemRecord tryRewindAssistantMessage(ItemRecord item, long through,
            List<EventRecord> suffix) {
        List<MutablePart> parts = new ArrayList<>(item.content().size());
        for (ItemPartRecord part : item.content()) {
            parts.add(new MutablePart(part));
        }
        boolean settledAfterThrough = false;
        boolean touchedByDelta = false;
        for (int index = suffix.size() - 1; index >= 0; index--) {
            EventRecord event = suffix.get(index);
            switch (event.type()) {
                case "turn.completed", "turn.failed", "turn.cancelled" -> {
                    if (item.turnId().equals(event.turnId())) {
                        settledAfterThrough = true;
                    }
                }
                case "item.output_text.delta", "item.reasoning.delta" -> {
                    String eventItemId = AgentMessageProjection.string(event.data().get("itemId"));
                    if (eventItemId == null) {
                        eventItemId = EventIdentity.assistantItemId(event.turnId());
                    }
                    if (!item.itemId().equals(eventItemId)) {
                        continue;
                    }
                    String text = AgentMessageProjection.string(event.data().get("text"));
                    if (text == null || text.isEmpty()) {
                        continue;
                    }
                    String partType = "item.reasoning.delta".equals(event.type())
                            ? "reasoning" : "output_text";
                    int partIndex = findPartIndex(parts, event.contentPartId(), partType);
                    if (partIndex < 0) {
                        return null;
                    }
                    MutablePart part = parts.get(partIndex);
                    if (!part.stripSuffix(text)) {
                        return null;
                    }
                    touchedByDelta = true;
                    if (part.firstSequence == event.sequence()) {
                        if (!part.text.isEmpty()) {
                            return null;
                        }
                        parts.remove(partIndex);
                    }
                }
                default -> {
                    if (targetsItem(event, item.itemId())) {
                        return null;
                    }
                }
            }
        }
        if (parts.isEmpty() || (!touchedByDelta && !settledAfterThrough)) {
            return null;
        }
        if (!settledAfterThrough && !"in_progress".equals(item.status())) {
            return null;
        }
        List<ItemPartRecord> restoredParts = new ArrayList<>(parts.size());
        for (MutablePart part : parts) {
            if (part.firstSequence > through) {
                return null;
            }
            if (part.lastSequence > through && !part.touched) {
                return null;
            }
            restoredParts.add(part.toRecord(through));
        }
        String restoredStatus = settledAfterThrough ? "in_progress" : item.status();
        long restoredLast = Math.min(item.lastSequence(), through);
        return new ItemRecord(
                item.tenantId(), item.sessionId(), item.itemId(), item.turnId(),
                item.type(), item.role(), restoredStatus, item.attributes(),
                item.firstSequence(), restoredLast, item.createdAt(), item.updatedAt(),
                item.revision(), List.copyOf(restoredParts));
    }

    private ItemRecord reprojectToolItem(String tenantId, String sessionId, ItemRecord item,
            long through) {
        List<EventRecord> events = readTurnEventsThrough(tenantId, sessionId, item.turnId(),
                item.firstSequence(), through);
        Map<String, Object> attributes = new LinkedHashMap<>();
        String status = null;
        long firstSequence = -1L;
        long lastSequence = -1L;
        long createdAt = 0L;
        long updatedAt = 0L;
        long revision = 0L;
        for (EventRecord event : events) {
            switch (event.type()) {
                case "item.tool_call.updated", "item.tool_result.updated" -> {
                    String eventItemId = EventIdentity.toolItemId(event.turnId(),
                            event.sequence(), event.data());
                    if (!item.itemId().equals(eventItemId)) {
                        continue;
                    }
                    if (attributes.get("result") instanceof Map<?, ?> previous) {
                        if (!(event.data().get("result") instanceof Map<?, ?> next)
                                || AgentMessageProjection.number(next.get("projection_revision"))
                                        <= AgentMessageProjection.number(previous.get("projection_revision"))) {
                            continue;
                        }
                    }
                    String sourceStatus = AgentMessageProjection.string(event.data().get("status"));
                    status = switch (sourceStatus == null ? ""
                            : sourceStatus.toLowerCase(Locale.ROOT)) {
                        case "completed", "success" -> "completed";
                        case "failed" -> "failed";
                        case "cancelled" -> "cancelled";
                        default -> "in_progress";
                    };
                    attributes.putAll(event.data());
                    attributes.remove("itemId");
                    if (firstSequence < 0L) {
                        firstSequence = event.sequence();
                        createdAt = event.createdAt();
                    }
                    lastSequence = event.sequence();
                    updatedAt = event.createdAt();
                    revision++;
                }
                case "turn.completed", "turn.failed", "turn.cancelled" -> {
                    if ("in_progress".equals(status)) {
                        status = terminalStatus(event.type());
                        lastSequence = Math.max(lastSequence, event.sequence());
                        updatedAt = event.createdAt();
                        revision++;
                    }
                }
                default -> {
                    if (targetsItem(event, item.itemId())) {
                        throw projectionChanged();
                    }
                }
            }
        }
        if (firstSequence != item.firstSequence() || lastSequence > through || status == null) {
            throw projectionChanged();
        }
        return new ItemRecord(
                item.tenantId(), item.sessionId(), item.itemId(), item.turnId(),
                "tool_call", "assistant", status, Map.copyOf(attributes),
                firstSequence, lastSequence, createdAt, updatedAt, revision, List.of());
    }

    private ItemRecord reprojectUserMessage(String tenantId, String sessionId, ItemRecord item,
            long through) {
        List<EventRecord> events = readTurnEventsThrough(tenantId, sessionId, item.turnId(),
                item.firstSequence(), through);
        Map<String, Object> attributes = Map.of();
        Map<String, ItemPartRecord> parts = new LinkedHashMap<>();
        long firstSequence = -1L;
        long lastSequence = -1L;
        long createdAt = 0L;
        long updatedAt = 0L;
        long revision = 0L;
        for (EventRecord event : events) {
            if (!"turn.accepted".equals(event.type()) && !"item.input.added".equals(event.type())) {
                if (targetsItem(event, item.itemId())) {
                    throw projectionChanged();
                }
                continue;
            }
            String eventItemId = AgentMessageProjection.string(event.data().get("itemId"));
            if (eventItemId == null) {
                eventItemId = StoreModels.inputItemId(event.turnId());
            }
            if (!item.itemId().equals(eventItemId)) {
                continue;
            }
            List<Map<String, Object>> input = AgentMessageProjection.inputData(event.data().get("input"));
            if (input.isEmpty()) {
                input = storeRows.requireTurn(tenantId, sessionId, event.turnId()).input();
            }
            attributes = input.stream().anyMatch(block -> "image".equals(block.get("type"))
                    || "resource".equals(block.get("type")))
                    ? Map.of("inputAttachments", input) : Map.of();
            if (firstSequence < 0L) {
                firstSequence = event.sequence();
                createdAt = event.createdAt();
            }
            lastSequence = event.sequence();
            updatedAt = event.createdAt();
            revision++;
            for (int index = 0; index < input.size(); index++) {
                Map<String, Object> block = input.get(index);
                String text = AgentMessageProjection.string(block.get("text"));
                if (text == null) {
                    text = AgentMessageProjection.workflowLaunchSummary(block);
                }
                if (text == null) {
                    continue;
                }
                String partId = "part_" + ("item.input.added".equals(event.type())
                        ? eventItemId : event.turnId()) + "_input_" + index;
                ItemPartRecord existing = parts.get(partId);
                parts.put(partId, existing == null
                        ? new ItemPartRecord(partId, "input_text", text, event.sequence(),
                                event.sequence(), event.createdAt(), event.createdAt(), 1L)
                        : new ItemPartRecord(partId, "input_text", text, existing.firstSequence(),
                                event.sequence(), existing.createdAt(), event.createdAt(),
                                existing.revision() + 1L));
            }
        }
        if (firstSequence != item.firstSequence() || lastSequence > through) {
            throw projectionChanged();
        }
        return new ItemRecord(
                item.tenantId(), item.sessionId(), item.itemId(), item.turnId(),
                "message", "user", "completed", attributes,
                firstSequence, lastSequence, createdAt, updatedAt, revision,
                List.copyOf(parts.values()));
    }

    private List<EventRecord> readTurnEventsThrough(String tenantId, String sessionId,
            String turnId, long firstSequence, long through) {
        List<EventRecord> events = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND turn_id = ?"
                        + " AND sequence_id >= ? AND sequence_id <= ?"
                        + " ORDER BY sequence_id ASC LIMIT ?",
                eventJournal.eventMapper,
                tenantId, sessionId, turnId, firstSequence, through, MAX_REPROJECT_EVENTS + 1);
        if (events.size() > MAX_REPROJECT_EVENTS) {
            throw projectionChanged();
        }
        return events;
    }

    private static int findPartIndex(List<MutablePart> parts, String contentPartId,
            String partType) {
        if (contentPartId != null) {
            for (int index = 0; index < parts.size(); index++) {
                MutablePart part = parts.get(index);
                if (contentPartId.equals(part.partId) && partType.equals(part.type)) {
                    return index;
                }
            }
            return -1;
        }
        for (int index = 0; index < parts.size(); index++) {
            if (partType.equals(parts.get(index).type)) {
                return index;
            }
        }
        return -1;
    }

    private static boolean targetsItem(EventRecord event, String itemId) {
        if (itemId.equals(event.itemId())) {
            return true;
        }
        return switch (event.type()) {
            case "turn.accepted", "item.input.added" -> {
                String explicit = AgentMessageProjection.string(event.data().get("itemId"));
                yield itemId.equals(explicit != null ? explicit : StoreModels.inputItemId(event.turnId()));
            }
            case "item.tool_call.updated", "item.tool_result.updated" ->
                    itemId.equals(EventIdentity.toolItemId(event.turnId(), event.sequence(), event.data()));
            case "user_shell.completed" ->
                    itemId.equals(AgentMessageProjection.string(event.data().get("id")));
            default -> false;
        };
    }

    private static String terminalStatus(String eventType) {
        return switch (eventType) {
            case "turn.completed" -> "completed";
            case "turn.cancelled" -> "cancelled";
            default -> "failed";
        };
    }

    static ManagedAgentException projectionChanged() {
        return new ManagedAgentException(409, "message_projection_changed",
                "Reload message history after its projection changed.");
    }

    private static final class MutablePart {
        private final String partId;
        private final String type;
        private final StringBuilder text;
        private final long firstSequence;
        private final long lastSequence;
        private final long createdAt;
        private final long updatedAt;
        private final long revision;
        private boolean touched;

        private MutablePart(ItemPartRecord record) {
            this.partId = record.partId();
            this.type = record.type();
            this.text = record.text() == null ? null : new StringBuilder(record.text());
            this.firstSequence = record.firstSequence();
            this.lastSequence = record.lastSequence();
            this.createdAt = record.createdAt();
            this.updatedAt = record.updatedAt();
            this.revision = record.revision();
        }

        private boolean stripSuffix(String delta) {
            if (text == null || text.length() < delta.length()) {
                return false;
            }
            int start = text.length() - delta.length();
            for (int index = 0; index < delta.length(); index++) {
                if (text.charAt(start + index) != delta.charAt(index)) {
                    return false;
                }
            }
            text.setLength(start);
            touched = true;
            return true;
        }

        private ItemPartRecord toRecord(long through) {
            return new ItemPartRecord(partId, type, text == null ? null : text.toString(),
                    firstSequence, Math.min(lastSequence, through), createdAt, updatedAt, revision);
        }
    }
}
