package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity.Identity;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Clock;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

final class AgentEventJournal {
    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final CommittedEventPublisher eventPublisher;
    private final long deltaMaterializeDelayMs;

    AgentEventJournal(AgentStoreRows storeRows,
            JdbcTemplate jdbc,
            Clock clock,
            CommittedEventPublisher eventPublisher,
            long deltaMaterializeDelayMs) {
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.clock = clock;
        this.eventPublisher = eventPublisher;
        this.deltaMaterializeDelayMs = Math.max(0L, deltaMaterializeDelayMs);
        this.eventMapper = (result, row) ->
                new EventRecord(result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getLong("sequence_id"),
                        result.getString("event_id"),
                        result.getString("turn_id"),
                        result.getString("event_type"),
                        storeRows.readMap(result.getString("data_json")),
                        result.getBoolean("is_terminal"),
                        result.getString("source_key"),
                        result.getLong("gmt_create"),
                        result.getInt("schema_version"),
                        result.getInt("projection_version"),
                        result.getString("item_id"),
                        result.getString("content_part_id"));
    }

    static final String INSERT_EVENT = "INSERT INTO ma_public_event"
            + " (tenant_id, session_id, sequence_id, event_id, turn_id,"
            + " event_type, data_json, is_terminal, source_key, gmt_create,"
            + " schema_version, projection_version, item_id, content_part_id)"
            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

    final RowMapper<EventRecord> eventMapper;

    List<EventRecord> findEvents(String tenantId, String sessionId,
            long afterSequence, int limit) {
        long lastSequence = requirePublicSessionStreamLastSequence(tenantId, sessionId);
        if (afterSequence >= lastSequence) {
            return List.of();
        }
        return jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                    + " AND tenant_id = ? AND session_id = ? AND sequence_id > ? ORDER BY"
                    + " sequence_id ASC LIMIT ?",
                eventMapper,
                tenantId,
                sessionId,
                afterSequence,
                limit);
    }

    private long requirePublicSessionStreamLastSequence(String tenantId, String sessionId) {
        List<Long> rows = jdbc.query(
                "SELECT es.last_sequence, es.replay_floor_sequence FROM ma_session s"
                        + " LEFT JOIN ma_event_stream es ON es.tenant_id = s.tenant_id"
                        + " AND es.session_id = s.session_id AND es.stream_kind = 'SESSION'"
                        + " AND es.stream_id = ''"
                        + " WHERE s.session_kind = 'PUBLIC' AND s.status <> 'IMPORTING'"
                        + " AND s.tenant_id = ? AND s.session_id = ?",
                (result, row) -> {
                    if (result.getObject("last_sequence") == null
                            || result.getObject("replay_floor_sequence") == null) {
                        throw new IllegalStateException("Session stream is unavailable.");
                    }
                    return result.getLong("last_sequence");
                },
                tenantId,
                sessionId);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found",
                    "The Session was not found.");
        }
        return rows.getFirst();
    }

    /** Bounds one tail read's parameter list; larger requests are split. */
    private static final int TAIL_BATCH = 500;

    Map<SessionKey, Long> findEventTails(Collection<SessionKey> sessions) {
        List<SessionKey> keys = List.copyOf(sessions);
        Map<SessionKey, Long> tails = new HashMap<>(keys.size() * 2);
        RowCallbackHandler reader = row -> tails.put(
                new SessionKey(row.getString(1), row.getString(2)), row.getLong(3));
        for (int from = 0; from < keys.size(); from += TAIL_BATCH) {
            List<SessionKey> batch = keys.subList(from, Math.min(keys.size(), from + TAIL_BATCH));
            List<Object> arguments = new ArrayList<>(batch.size() * 2);
            for (SessionKey key : batch) {
                arguments.add(key.tenantId());
                arguments.add(key.sessionId());
            }
            // OR equality groups keep the optimizer on an index range scan;
            // a row-constructor IN this wide can fall back to a full table scan.
            jdbc.query("SELECT tenant_id, session_id, last_sequence FROM ma_event_stream"
                            + " WHERE stream_kind = 'SESSION' AND stream_id = ''"
                            + " AND ("
                            + String.join(" OR ", Collections.nCopies(batch.size(),
                                    "(tenant_id = ? AND session_id = ?)")) + ")",
                    reader, arguments.toArray());
        }
        return tails;
    }

    /**
     * The latest environment event of each Session's latest Turn, in one round trip; the Turns are
     * already loaded, so the turn-row join of the single-session read is implied.
     */
    Map<String, EventRecord> findLatestEnvironmentEvents(
            String tenantId, Map<String, TurnSummary> latestTurns) {
        if (latestTurns.isEmpty()) {
            return Map.of();
        }
        List<Object> arguments = new ArrayList<>(latestTurns.size() * 2 + 2);
        arguments.add(tenantId);
        StringBuilder pairs = new StringBuilder();
        for (TurnSummary turn : latestTurns.values()) {
            if (pairs.length() > 0) {
                pairs.append(",");
            }
            pairs.append(" (?, ?)");
            arguments.add(turn.sessionId());
            arguments.add(turn.turnId());
        }
        arguments.add(tenantId);
        // One row per session: the latest environment event of its latest
        // Turn, selected in SQL instead of shipping every match per pair.
        List<EventRecord> rows =
                jdbc.query(
                        "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns("event") + " FROM ma_public_event event JOIN (SELECT environment.session_id,"
                            + " MAX(environment.sequence_id) AS max_sequence FROM ma_public_event environment WHERE"
                            + " environment.stream_kind = 'SESSION' AND environment.stream_id = '' AND environment.tenant_id = ? AND"
                            + " environment.event_type IN ('environment.provisioning', 'environment.ready',"
                            + " 'environment.failed') AND (environment.session_id, environment.turn_id) IN ("
                                + pairs
                                + ") GROUP BY environment.session_id) latest ON latest.session_id ="
                                + " event.session_id AND latest.max_sequence = event.sequence_id"
                                + " WHERE event.stream_kind = 'SESSION' AND event.stream_id = ''"
                                + " AND event.tenant_id = ?",
                        eventMapper,
                        arguments.toArray());
        Map<String, EventRecord> result = new HashMap<>(latestTurns.size() * 2);
        for (EventRecord row : rows) {
            result.put(row.sessionId(), row);
        }
        return result;
    }

    List<EventRecord> findControlEvents(String tenantId,
            String sessionId, long throughSequence) {
        storeRows.requireSession(tenantId, sessionId);
        return jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id = ''"
                    + " AND tenant_id = ? AND session_id = ? AND sequence_id <= ? AND event_type"
                    + " NOT IN ('turn.accepted', 'item.output_text.delta', 'item.reasoning.delta',"
                    + " 'item.tool_call.updated', 'item.tool_result.updated') ORDER BY sequence_id"
                    + " ASC",
                eventMapper,
                tenantId,
                sessionId,
                throughSequence);
    }

    EventPage findTranscriptEvents(String tenantId, String sessionId,
            Long beforeSequence, int limit) {
        storeRows.requireSession(tenantId, sessionId);
        List<EventRecord> rows =
                beforeSequence == null
                        ? jdbc.query(
                                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND"
                                    + " stream_id = '' AND tenant_id = ? AND session_id = ? ORDER"
                                    + " BY sequence_id DESC LIMIT ?",
                                eventMapper,
                                tenantId,
                                sessionId,
                                limit + 1)
                        : jdbc.query(
                                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND"
                                    + " stream_id = '' AND tenant_id = ? AND session_id = ? AND"
                                    + " sequence_id < ? ORDER BY sequence_id DESC LIMIT ?",
                                eventMapper,
                                tenantId,
                                sessionId,
                                beforeSequence,
                                limit + 1);
        boolean hasMore = rows.size() > limit;
        if (hasMore) {
            rows = new ArrayList<>(rows.subList(0, limit));
        } else {
            rows = new ArrayList<>(rows);
        }
        Collections.reverse(rows);
        return new EventPage(List.copyOf(rows), hasMore);
    }

    List<EventRecord> appendEvents(String tenantId,
            String sessionId, String turnId,
            long lastSourceId, long sequence, List<HarnessEvent> events,
            long now) {
        List<EventRecord> records = new ArrayList<>();
        long next = sequence;
        Identity initialPrevious = events.isEmpty() ? null
                : findIdentity(tenantId, sessionId, next,
                        events.getFirst().projection().type());
        Identity previous = initialPrevious;
        for (HarnessEvent event : events) {
            ProjectedEvent projection = event.projection();
            previous = EventIdentity.of(projection.type(), turnId, ++next,
                    projection.data(), previous);
            records.add(new EventRecord(tenantId, sessionId, next,
                    AgentStoreRows.publicId("evt"), turnId, projection.type(),
                    projection.data(), projection.terminal(),
                    event.sourceKey(), now, EventIdentity.SCHEMA_VERSION,
                    EventIdentity.PROJECTION_VERSION, previous.itemId(),
                    previous.contentPartId()));
        }
        // Only a Turn's terminal batch moves the Session's updatedAt, so other batches leave the Session row alone (#20962).
        if (records.stream().anyMatch(EventRecord::terminal)) {
            jdbc.update("UPDATE ma_session SET harness_last_event_id = ?, gmt_modified = ?, version = version + 1"
                    + " WHERE tenant_id = ? AND session_id = ?", lastSourceId, now, tenantId, sessionId);
        }
        if (!records.isEmpty()) {
            if (isContinuingDeltaBatch(records, initialPrevious)) {
                long dueAt = deltaMaterializeDelayMs > Long.MAX_VALUE - now
                        ? Long.MAX_VALUE : now + deltaMaterializeDelayMs;
                // projection_due_at is assigned before last_sequence so MySQL's
                // left-to-right SET evaluation checks the pre-update pending
                // state, preserving an existing due time (or 0 for an already
                // pending immediate event) instead of sliding the deadline.
                jdbc.update(
                        "UPDATE ma_event_stream SET projection_due_at = CASE WHEN"
                            + " last_sequence > covered_sequence THEN projection_due_at"
                            + " ELSE ? END, last_sequence = ?, gmt_modified = ? WHERE"
                            + " tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                            + " AND stream_id = ''",
                        dueAt,
                        next,
                        now,
                        tenantId,
                        sessionId);
            } else {
                jdbc.update(
                        "UPDATE ma_event_stream SET projection_due_at = 0, last_sequence = ?,"
                            + " gmt_modified = ? WHERE tenant_id = ? AND session_id = ?"
                            + " AND stream_kind = 'SESSION' AND stream_id = ''",
                        next,
                        now,
                        tenantId,
                        sessionId);
            }
            jdbc.batchUpdate(INSERT_EVENT, records, records.size(),
                    (statement, event) -> {
                        statement.setString(1, event.tenantId());
                        statement.setString(2, event.sessionId());
                        statement.setLong(3, event.sequence());
                        statement.setString(4, event.eventId());
                        statement.setString(5, event.turnId());
                        statement.setString(6, event.type());
                        statement.setString(7, storeRows.writeJson(event.data()));
                        statement.setBoolean(8, event.terminal());
                        statement.setString(9, event.sourceKey());
                        statement.setLong(10, event.createdAt());
                        statement.setInt(11, event.schemaVersion());
                        statement.setInt(12, event.projectionVersion());
                        statement.setString(13, event.itemId());
                        statement.setString(14, event.contentPartId());
                    });
        }
        return List.copyOf(records);
    }

    void appendPublicEventIfAbsent(String tenantId, String sessionId,
            String turnId, String type, Map<String, Object> data,
            boolean terminal, String sourceKey) {
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (!hasSourceEvent(tenantId, sessionId, sourceKey)) {
            appendEvent(tenantId, sessionId, turnId, type, data, terminal,
                    sourceKey, clock.millis());
        }
    }

    void appendPublicEventsIfAbsent(String tenantId, String sessionId,
            List<com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore.PublicEventWrite> entries) {
        if (entries == null || entries.isEmpty()) {
            return;
        }
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        long now = clock.millis();
        if (entries.size() == 1) {
            var single = entries.getFirst();
            if (!hasSourceEvent(tenantId, sessionId, single.sourceKey())) {
                appendEvent(tenantId, sessionId, single.turnId(), single.type(), single.data(),
                        single.terminal(), single.sourceKey(), now);
            }
            return;
        }
        List<String> keys = entries.stream()
                .map(com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore.PublicEventWrite::sourceKey)
                .filter(Objects::nonNull)
                .distinct()
                .toList();
        java.util.Set<String> existingKeys = new java.util.HashSet<>();
        final int keyBatchSize = 200;
        for (int offset = 0; offset < keys.size(); offset += keyBatchSize) {
            List<String> batch = keys.subList(offset, Math.min(offset + keyBatchSize, keys.size()));
            String placeholders = String.join(", ", Collections.nCopies(batch.size(), "?"));
            List<Object> args = new ArrayList<>(batch.size() + 2);
            args.add(tenantId);
            args.add(sessionId);
            args.addAll(batch);
            existingKeys.addAll(jdbc.queryForList(
                    "SELECT source_key FROM ma_public_event WHERE stream_kind = 'SESSION'"
                            + " AND stream_id = '' AND tenant_id = ? AND session_id = ?"
                            + " AND source_key IN (" + placeholders + ")",
                    String.class, args.toArray()));
        }
        List<com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore.PublicEventWrite> toWrite =
                new ArrayList<>(entries.size());
        for (var entry : entries) {
            if (entry.sourceKey() == null || existingKeys.add(entry.sourceKey())) {
                toWrite.add(entry);
            }
        }
        if (toWrite.isEmpty()) {
            return;
        }
        Long sequence = jdbc.queryForObject(
                "SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ? AND"
                        + " session_id = ? AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE",
                Long.class, tenantId, sessionId);
        if (sequence == null) {
            throw new IllegalStateException("Session sequence is unavailable");
        }
        long next = sequence;
        Identity previous = findIdentity(tenantId, sessionId, sequence, toWrite.getFirst().type());
        List<EventRecord> records = new ArrayList<>(toWrite.size());
        for (var entry : toWrite) {
            previous = EventIdentity.of(entry.type(), entry.turnId(), ++next, entry.data(), previous);
            records.add(new EventRecord(tenantId, sessionId, next,
                    AgentStoreRows.publicId("evt"), entry.turnId(), entry.type(), entry.data(),
                    entry.terminal(), entry.sourceKey(), now, EventIdentity.SCHEMA_VERSION,
                    EventIdentity.PROJECTION_VERSION, previous.itemId(), previous.contentPartId()));
        }
        jdbc.update("UPDATE ma_event_stream SET projection_due_at = 0, last_sequence = ?,"
                        + " gmt_modified = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                next, now, tenantId, sessionId);
        jdbc.batchUpdate(INSERT_EVENT, records, records.size(),
                (statement, event) -> {
                    statement.setString(1, event.tenantId());
                    statement.setString(2, event.sessionId());
                    statement.setLong(3, event.sequence());
                    statement.setString(4, event.eventId());
                    statement.setString(5, event.turnId());
                    statement.setString(6, event.type());
                    statement.setString(7, storeRows.writeJson(event.data()));
                    statement.setBoolean(8, event.terminal());
                    statement.setString(9, event.sourceKey());
                    statement.setLong(10, event.createdAt());
                    statement.setInt(11, event.schemaVersion());
                    statement.setInt(12, event.projectionVersion());
                    statement.setString(13, event.itemId());
                    statement.setString(14, event.contentPartId());
                });
        publishAfterCommit(List.copyOf(records));
    }

    void appendLiveSessionEventIfAbsent(String tenantId,
            String sessionId, String type, Map<String, Object> data,
            String sourceKey) {
        // A locking read sees the latest committed status, where a plain one
        // could still see the snapshot taken before a deletion committed.
        Optional<SessionRecord> session = jdbc.query(AgentStoreRows.SESSION_WITH_STREAM + " WHERE ma_session.tenant_id = ? AND"
                                        + " ma_session.session_kind = 'PUBLIC' AND"
                                        + " ma_session.session_id = ? FOR UPDATE",
                storeRows.sessionMapper, tenantId, sessionId).stream()
                .findFirst();
        if (session.isEmpty() || "DELETING".equals(session.get().status())
                || "DELETED".equals(session.get().status())) {
            return;
        }
        if (!hasSourceEvent(tenantId, sessionId, sourceKey)) {
            appendEvent(tenantId, sessionId, null, type, data, false,
                    sourceKey, clock.millis());
        }
    }

    static Map<String, Object> acceptedData(String turnId,
            List<Map<String, Object>> input) {
        return Map.of("turnId", turnId,
                "itemId", StoreModels.inputItemId(turnId), "input", input);
    }

    static String operationSource(String operationId,
            String phase) {
        return "operation:" + operationId + ":" + phase;
    }

    EventRecord appendEvent(String tenantId, String sessionId,
            String turnId, String type, Map<String, Object> data,
            boolean terminal, String sourceKey, long now) {
        long sequence = storeRows.lockSessionSequence(tenantId, sessionId);
        long next = sequence + 1;
        Identity identity = EventIdentity.of(type, turnId, next, data,
                findIdentity(tenantId, sessionId, sequence, type));
        EventRecord event = new EventRecord(tenantId, sessionId, next,
                AgentStoreRows.publicId("evt"), turnId, type, data, terminal, sourceKey,
                now, EventIdentity.SCHEMA_VERSION,
                EventIdentity.PROJECTION_VERSION, identity.itemId(),
                identity.contentPartId());
        jdbc.update("UPDATE ma_event_stream SET projection_due_at = 0, last_sequence = ?,"
                        + " gmt_modified = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                next, now, tenantId, sessionId);
        if (terminal && turnId != null) {
            // Every writer of a Turn's terminal event holds the Session row (#20962).
            jdbc.update("UPDATE ma_session SET gmt_modified = ?, version = version + 1"
                    + " WHERE tenant_id = ? AND session_id = ?", now, tenantId, sessionId);
        }
        jdbc.update(INSERT_EVENT, event.tenantId(), event.sessionId(),
                event.sequence(), event.eventId(), event.turnId(),
                event.type(), storeRows.writeJson(event.data()), event.terminal(),
                event.sourceKey(), event.createdAt(), event.schemaVersion(),
                event.projectionVersion(), event.itemId(),
                event.contentPartId());
        publishAfterCommit(List.of(event));
        return event;
    }

    // Emptied deltas name nothing, and a delta that continued one now starts
    // a Part of its own, so identities from the first emptied event on are
    // derived again as the rebuilt Items will name them.
    void reassignIdentity(String tenantId, String sessionId,
            long fromSequence) {
        final int pageSize = 500;
        long cursor = fromSequence - 1;
        Identity previous = null;
        while (true) {
            List<EventRecord> events =
                    jdbc.query(
                            "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                                    + " FROM ma_public_event WHERE stream_kind = 'SESSION' AND stream_id"
                                    + " = '' AND tenant_id = ? AND session_id = ? AND sequence_id >= ?"
                                    + " ORDER BY sequence_id ASC LIMIT ?",
                            eventMapper,
                            tenantId,
                            sessionId,
                            cursor,
                            pageSize);
            if (events.isEmpty()) {
                break;
            }
            List<Object[]> updates = new ArrayList<>();
            for (EventRecord event : events) {
                if (event.sequence() < fromSequence) {
                    previous = new Identity(event.type(), event.itemId(),
                            event.contentPartId());
                    continue;
                }
                Identity identity = EventIdentity.of(event.type(),
                        event.turnId(), event.sequence(), event.data(), previous);
                if (!Objects.equals(identity.itemId(), event.itemId())
                        || !Objects.equals(identity.contentPartId(),
                                event.contentPartId())) {
                    updates.add(new Object[] {
                            identity.itemId(),
                            identity.contentPartId(),
                            tenantId,
                            sessionId,
                            event.sequence()
                    });
                }
                previous = identity;
            }
            if (!updates.isEmpty()) {
                jdbc.batchUpdate(
                        "UPDATE ma_public_event SET item_id = ?, content_part_id = ? WHERE"
                                + " tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND"
                                + " stream_id = '' AND sequence_id = ?",
                        updates);
            }
            if (events.size() < pageSize) {
                break;
            }
            cursor = events.getLast().sequence() + 1;
        }
    }

    private boolean isContinuingDeltaBatch(List<EventRecord> records,
            Identity initialPrevious) {
        if (deltaMaterializeDelayMs <= 0 || records.isEmpty()
                || initialPrevious == null
                || initialPrevious.contentPartId() == null) {
            return false;
        }
        String partId = initialPrevious.contentPartId();
        for (EventRecord record : records) {
            if (!EventIdentity.continuesPrevious(record.type())
                    || record.terminal()
                    || !partId.equals(record.contentPartId())) {
                return false;
            }
        }
        return true;
    }

    // Only a text delta continues the event before it, so other events skip
    // the lookup.
    Identity findIdentity(String tenantId, String sessionId,
            long sequence, String nextType) {
        if (!EventIdentity.continuesPrevious(nextType)) {
            return null;
        }
        List<Identity> rows =
                jdbc.query(
                        "SELECT event_type, item_id, content_part_id FROM ma_public_event WHERE"
                            + " stream_kind = 'SESSION' AND stream_id = '' AND tenant_id = ? AND"
                            + " session_id = ? AND sequence_id = ?",
                        (result, row) ->
                                new Identity(
                                        result.getString("event_type"),
                                        result.getString("item_id"),
                                        result.getString("content_part_id")),
                        tenantId,
                        sessionId,
                        sequence);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    void publishAfterCommit(List<EventRecord> events) {
        if (events.isEmpty()) {
            return;
        }
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            eventPublisher.publish(events);
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        eventPublisher.publish(events);
                    }
                });
    }

    boolean hasEventType(String tenantId, String sessionId,
            String turnId, String type) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_public_event WHERE stream_kind = 'SESSION' AND"
                            + " stream_id = '' AND tenant_id = ? AND session_id = ? AND turn_id ="
                            + " ? AND event_type = ?",
                        Integer.class,
                        tenantId,
                        sessionId,
                        turnId,
                        type);
        return count != null && count > 0;
    }

    boolean hasSourceEvent(String tenantId, String sessionId,
            String sourceKey) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_public_event WHERE stream_kind = 'SESSION' AND"
                            + " stream_id = '' AND tenant_id = ? AND session_id = ? AND source_key"
                            + " = ?",
                        Integer.class,
                        tenantId,
                        sessionId,
                        sourceKey);
        return count != null && count > 0;
    }

    // The suffix of a Harness source key is the journal event sequence.
    static long harnessSourceId(String sourceKey) {
        try {
            return Long.parseLong(
                    sourceKey.substring(sourceKey.lastIndexOf(':') + 1));
        } catch (NumberFormatException error) {
            return -1;
        }
    }
}
