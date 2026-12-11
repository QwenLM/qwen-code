package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.AssistantTextReconciliation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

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
            String messageId, long now) {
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
        String ephemeralMarker = messageId == null
                ? null : ":d:" + messageId + ":";
        long firstRetracted = Long.MAX_VALUE;
        for (EventRecord event : deltas) {
            if (!matchesRetraction(event.sourceKey(), sourcePrefix, ephemeralMarker,
                    bounded, fromSourceId, throughSourceId)) {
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
        if (firstRetracted != Long.MAX_VALUE) {
            eventJournal.reassignIdentity(tenantId, sessionId, firstRetracted);
        }
        messageProjection.rebuildTurnText(tenantId, sessionId, turnId, now);
        eventJournal.appendEvent(tenantId, sessionId, turnId, "stream.reconciled",
                Map.of(), false, reconciliationKey, now);
    }

    private static boolean matchesRetraction(String sourceKey, String sourcePrefix,
            String ephemeralMarker, boolean bounded, long fromSourceId,
            Long throughSourceId) {
        if (sourceKey == null || (!bounded && !sourceKey.startsWith(sourcePrefix))) {
            return false;
        }
        if (sourceKey.contains(":d:") && ephemeralMarker != null) {
            return sourceKey.contains(ephemeralMarker);
        }
        long sourceId = AgentEventJournal.harnessSourceId(sourceKey);
        return sourceId >= fromSourceId && (!bounded || sourceId <= throughSourceId);
    }

    static List<HarnessEvent> reconcileProjectedEvents(JdbcTemplate jdbc,
            AgentStoreRows storeRows, AgentEventJournal eventJournal,
            AgentMessageProjection messageProjection,
            String tenantId, String sessionId, String turnId,
            List<HarnessEvent> accepted, long now) {
        boolean anyReconciliation = false;
        for (HarnessEvent event : accepted) {
            if (event.textReconciliation() != null) {
                anyReconciliation = true;
                break;
            }
        }
        if (!anyReconciliation) {
            return accepted.stream()
                    .filter(event -> event.projection() != null)
                    .toList();
        }
        List<HarnessEvent> projected = new ArrayList<>(accepted.size() + 2);
        for (HarnessEvent event : accepted) {
            AssistantTextReconciliation rec = event.textReconciliation();
            if (rec != null && rec.text() != null && !rec.text().isEmpty()) {
                projected.addAll(reconcileOneMessage(jdbc, storeRows,
                        eventJournal, messageProjection, tenantId, sessionId,
                        turnId, event.sourceId(), rec, now));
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
            long sourceId, AssistantTextReconciliation rec, long now) {
        String tailKey = "reconcile:tail:" + turnId + ":" + rec.messageId() + ":" + sourceId;
        if (eventJournal.hasSourceEvent(tenantId, sessionId, tailKey)) {
            return List.of();
        }
        String marker = ":d:" + rec.messageId() + ":";
        List<EventRecord> deltas = jdbc.query(
                "SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns()
                        + " FROM ma_public_event WHERE stream_kind = 'SESSION'"
                        + " AND stream_id = '' AND tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND event_type = 'item.output_text.delta'"
                        + " ORDER BY sequence_id ASC",
                eventJournal.eventMapper, tenantId, sessionId, turnId);
        StringBuilder existing = new StringBuilder();
        List<EventRecord> matched = new ArrayList<>();
        for (EventRecord delta : deltas) {
            if (delta.sourceKey() != null && delta.sourceKey().contains(marker)) {
                matched.add(delta);
                Object piece = delta.data().get("text");
                if (piece instanceof String text && !text.isEmpty()) {
                    existing.append(text);
                }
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
                messageProjection.rebuildTurnText(tenantId, sessionId, turnId, now);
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
