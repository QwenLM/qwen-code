package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.AssistantTextReconciliation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedBatch;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

/**
 * Retraction and crash-tail text reconciliation for anchored ephemeral and
 * journaled Harness text deltas.
 */
final class TurnDeltaReconciliation {
    private TurnDeltaReconciliation() {
    }

    static void retractDeltas(JdbcTemplate jdbc, AgentStoreRows storeRows,
            AgentEventJournal eventJournal, AgentMessageProjection messageProjection,
            String tenantId, String sessionId, String turnId,
            String sourcePrefix, String reconciliationKey,
            boolean bounded, long fromSourceId, Long throughSourceId,
            String messageId, long now, PreparedBatch prepared, boolean emitWhenEmpty) {
        retractMatchingDeltas(jdbc, storeRows, eventJournal, messageProjection,
                tenantId, sessionId, turnId, reconciliationKey,
                event -> matchesRetraction(event.sourceKey(), sourcePrefix, messageId,
                        bounded, fromSourceId, throughSourceId),
                now, prepared, emitWhenEmpty);
    }

    static void retractMatchingDeltas(JdbcTemplate jdbc, AgentStoreRows storeRows,
            AgentEventJournal eventJournal, AgentMessageProjection messageProjection,
            String tenantId, String sessionId, String turnId, String reconciliationKey,
            Predicate<EventRecord> matcher, long now, PreparedBatch prepared, boolean emitWhenEmpty) {
        if (eventJournal.hasSourceEvent(tenantId, sessionId, reconciliationKey)) {
            return;
        }
        List<EventRecord> deltas = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION'"
                        + " AND stream_id = '' AND tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND event_type IN ('item.output_text.delta',"
                        + " 'item.reasoning.delta') ORDER BY sequence_id ASC",
                eventJournal.eventMapper, tenantId, sessionId, turnId);
        long firstRetracted = Long.MAX_VALUE;
        for (EventRecord event : deltas) {
            if (!matcher.test(event)) {
                continue;
            }
            Map<String, Object> data = new LinkedHashMap<>(event.data());
            data.put("text", "");
            jdbc.update(
                    "UPDATE ma_public_event SET data_json = ? WHERE tenant_id = ?"
                            + " AND session_id = ? AND stream_kind = 'SESSION'"
                            + " AND stream_id = '' AND sequence_id = ?",
                    storeRows.writeJson(data), tenantId, sessionId, event.sequence());
            firstRetracted = Math.min(firstRetracted, event.sequence());
        }
        if (firstRetracted == Long.MAX_VALUE) {
            if (!emitWhenEmpty) {
                return;
            }
        } else {
            eventJournal.reassignIdentity(tenantId, sessionId, firstRetracted);
        }
        messageProjection.rebuildTurnText(tenantId, sessionId, turnId, now, prepared);
        eventJournal.appendEvent(tenantId, sessionId, turnId, "stream.reconciled",
                Map.of(), false, reconciliationKey, now);
    }

    static boolean matchesRetraction(String sourceKey, String sourcePrefix,
            String messageId, boolean bounded, long fromSourceId,
            Long throughSourceId) {
        if (sourceKey == null || (!bounded && !sourceKey.startsWith(sourcePrefix))) {
            return false;
        }
        String ephemeralMessageId = ephemeralMessageId(sourceKey);
        if (ephemeralMessageId != null && messageId != null) {
            return ephemeralMessageId.equals(messageId);
        }
        long sourceId = AgentEventJournal.harnessSourceId(sourceKey);
        return sourceId >= fromSourceId && (!bounded || sourceId <= throughSourceId);
    }

    static String ephemeralMessageId(String sourceKey) {
        if (sourceKey == null) {
            return null;
        }
        int lastColon = sourceKey.lastIndexOf(':');
        if (lastColon <= 0 || !isAsciiDigits(sourceKey, lastColon + 1, sourceKey.length())) {
            return null;
        }
        int prevColon = sourceKey.lastIndexOf(':', lastColon - 1);
        if (prevColon <= 0 || !isAsciiDigits(sourceKey, prevColon + 1, lastColon)) {
            return null;
        }
        int msgColon = sourceKey.lastIndexOf(':', prevColon - 1);
        if (msgColon < 2 || msgColon + 1 >= prevColon
                || sourceKey.charAt(msgColon - 1) != 'd'
                || sourceKey.charAt(msgColon - 2) != ':') {
            return null;
        }
        return sourceKey.substring(msgColon + 1, prevColon);
    }

    private static boolean isAsciiDigits(String value, int start, int end) {
        if (start >= end) {
            return false;
        }
        for (int i = start; i < end; i++) {
            char ch = value.charAt(i);
            if (ch < '0' || ch > '9') {
                return false;
            }
        }
        return true;
    }

    static List<HarnessEvent> reconcileProjectedEvents(JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection messageProjection,
            String tenantId, String sessionId, String turnId,
            List<HarnessEvent> accepted, long now, PreparedBatch prepared) {
        boolean anyReconciliation = false;
        for (HarnessEvent event : accepted) {
            AssistantTextReconciliation rec = event.textReconciliation();
            if (rec != null && rec.text() != null && !rec.text().isEmpty()) {
                anyReconciliation = true;
                break;
            }
        }
        if (!anyReconciliation) {
            return accepted.stream()
                    .filter(event -> event.projection() != null)
                    .toList();
        }
        List<EventRecord> turnDeltas = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION'"
                        + " AND stream_id = '' AND tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND event_type = 'item.output_text.delta'"
                        + " ORDER BY sequence_id ASC",
                eventJournal.eventMapper, tenantId, sessionId, turnId);
        Map<String, List<EventRecord>> deltasByMessageId = new LinkedHashMap<>();
        for (EventRecord delta : turnDeltas) {
            String msgId = ephemeralMessageId(delta.sourceKey());
            if (msgId != null) {
                deltasByMessageId.computeIfAbsent(msgId, ignored -> new ArrayList<>())
                        .add(delta);
            }
        }
        List<HarnessEvent> projected = new ArrayList<>(accepted.size() + 2);
        for (HarnessEvent event : accepted) {
            AssistantTextReconciliation rec = event.textReconciliation();
            if (rec != null && rec.text() != null && !rec.text().isEmpty()) {
                projected.addAll(reconcileOneMessage(jdbc, storeRows,
                        eventJournal, messageProjection, tenantId, sessionId,
                        turnId, event.sourceId(), rec, deltasByMessageId, now, prepared));
            }
            if (event.projection() != null) {
                projected.add(event);
            }
        }
        return List.copyOf(projected);
    }

    private static List<HarnessEvent> reconcileOneMessage(JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection messageProjection,
            String tenantId, String sessionId, String turnId,
            long sourceId, AssistantTextReconciliation rec,
            Map<String, List<EventRecord>> deltasByMessageId, long now, PreparedBatch prepared) {
        String tailKey = "reconcile:tail:" + turnId + ":" + rec.messageId() + ":" + sourceId;
        if (eventJournal.hasSourceEvent(tenantId, sessionId, tailKey)) {
            return List.of();
        }
        List<EventRecord> matched = deltasByMessageId.getOrDefault(rec.messageId(), List.of());
        StringBuilder existing = new StringBuilder();
        for (EventRecord delta : matched) {
            Object piece = delta.data().get("text");
            if (piece instanceof String text && !text.isEmpty()) {
                existing.append(text);
            }
        }
        String projectedPrefix = existing.toString();
        String fullText = rec.text();
        if (fullText.equals(projectedPrefix)) {
            return List.of();
        }
        String missingText;
        boolean blankedDivergent = false;
        if (fullText.startsWith(projectedPrefix)) {
            missingText = fullText.substring(projectedPrefix.length());
        } else {
            long firstBlanked = Long.MAX_VALUE;
            for (EventRecord delta : matched) {
                Map<String, Object> blanked = new LinkedHashMap<>(delta.data());
                blanked.put("text", "");
                jdbc.update(
                        "UPDATE ma_public_event SET data_json = ? WHERE tenant_id = ?"
                                + " AND session_id = ? AND stream_kind = 'SESSION'"
                                + " AND stream_id = '' AND sequence_id = ?",
                        storeRows.writeJson(blanked), tenantId, sessionId, delta.sequence());
                firstBlanked = Math.min(firstBlanked, delta.sequence());
            }
            if (firstBlanked != Long.MAX_VALUE) {
                eventJournal.reassignIdentity(tenantId, sessionId, firstBlanked);
                messageProjection.rebuildTurnText(tenantId, sessionId, turnId, now, prepared);
                deltasByMessageId.remove(rec.messageId());
                blankedDivergent = true;
            }
            missingText = fullText;
        }
        ProjectedEvent projection = new ProjectedEvent(
                "item.output_text.delta",
                Map.of(
                        "itemId", "item_" + turnId + "_assistant",
                        "contentPartId", "part_" + turnId + "_output_text",
                        "text", missingText),
                false, null, null, null);
        HarnessEvent completion = new HarnessEvent(sourceId, tailKey, projection);
        if (!blankedDivergent) {
            return List.of(completion);
        }
        ProjectedEvent reconciled = new ProjectedEvent(
                "stream.reconciled", Map.of(), false, null, null, null);
        return List.of(
                new HarnessEvent(sourceId, tailKey + ":reconciled", reconciled),
                completion);
    }
}
