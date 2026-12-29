package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;

import java.util.LinkedHashMap;
import java.util.Map;

/** Public event payload and transcript item projection for a settled context compaction. */
final class ContextCompactionProjection {
    private ContextCompactionProjection() {
    }

    static Map<String, Object> eventData(long compactionRevision,
            Map<String, Object> contextCompression) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("compactionRevision", compactionRevision);
        data.put("contextCompression", new LinkedHashMap<>(contextCompression));
        return data;
    }

    static void materialize(AgentMessageProjection projection, EventRecord event) {
        if (!(event.data().get("contextCompression") instanceof Map<?, ?> compression)
                || compression.isEmpty()) {
            return;
        }
        Map<String, Object> attributes = new LinkedHashMap<>();
        attributes.put("contextCompression", compression);
        String itemId = "context_compaction_" + event.sequence();
        if (event.data().get("compactionRevision") instanceof Number revision) {
            attributes.put("compactionRevision", revision.longValue());
            itemId = "context_compaction_" + revision.longValue();
        }
        projection.upsertItem(event, itemId, "context_compaction", "system", "completed", attributes);
    }
}
