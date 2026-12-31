package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** O(1) reader for imported tool-call details stored in {@code ma_resource}. */
final class ImportedToolDetailsReader {
    private static final int MISSING_BUNDLE_SENTINEL = -1;
    private static final int LIMIT_EXCEEDED_SENTINEL = -2;

    private ImportedToolDetailsReader() {
    }

    static WebShellToolDetails read(JdbcTemplate jdbc, @Nullable ToolPublicationObjectStore objects,
            JdbcManagedToolDetailsStore store, int readLimit, String tenant, String session, JsonNode ref) {
        String resourceId = ref.path("resourceId").textValue();
        String entryKey = ref.path("entryKey").textValue();
        if (!validRef(resourceId, entryKey)) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        JsonNode entries = loadBundleEntries(jdbc, objects, store, readLimit, new int[] {readLimit},
                tenant, session, resourceId);
        WebShellToolDetails details = parseEntry(store, entries.path(entryKey));
        if (details == null) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        return details;
    }

    static void readBatch(JdbcTemplate jdbc, @Nullable ToolPublicationObjectStore objects,
            JdbcManagedToolDetailsStore store, int readLimit, int[] remaining,
            String tenant, String session, Map<String, JsonNode> importedRefs,
            Map<String, WebShellToolDetails> importedById, Set<String> limitExceeded) {
        Map<String, JsonNode> bundleCache = new HashMap<>();
        Map<String, Integer> bundleFailures = new HashMap<>();
        for (Map.Entry<String, JsonNode> item : importedRefs.entrySet()) {
            String itemId = item.getKey();
            JsonNode ref = item.getValue();
            String resourceId = ref.path("resourceId").textValue();
            String entryKey = ref.path("entryKey").textValue();
            if (!validRef(resourceId, entryKey)) {
                continue;
            }
            Integer failure = bundleFailures.get(resourceId);
            if (failure != null) {
                if (failure == LIMIT_EXCEEDED_SENTINEL) {
                    limitExceeded.add(itemId);
                }
                continue;
            }
            JsonNode entries = bundleCache.get(resourceId);
            if (entries == null) {
                int outcome = loadBundleForBatch(jdbc, objects, store, readLimit, remaining,
                        tenant, session, resourceId, bundleCache);
                if (outcome != 0) {
                    bundleFailures.put(resourceId, outcome);
                    if (outcome == LIMIT_EXCEEDED_SENTINEL) {
                        limitExceeded.add(itemId);
                    }
                    continue;
                }
                entries = bundleCache.get(resourceId);
            }
            WebShellToolDetails details = parseEntry(store, entries.path(entryKey));
            if (details != null) {
                importedById.put(itemId, details);
            }
        }
    }

    private static int loadBundleForBatch(JdbcTemplate jdbc, @Nullable ToolPublicationObjectStore objects,
            JdbcManagedToolDetailsStore store, int readLimit, int[] remaining,
            String tenant, String session, String resourceId, Map<String, JsonNode> bundleCache) {
        List<ProjectedMessageParts.StoredBody> rows = queryBundle(jdbc, tenant, session, resourceId);
        if (rows.size() != 1) {
            return MISSING_BUNDLE_SENTINEL;
        }
        ProjectedMessageParts.StoredBody body = rows.getFirst();
        if (body.byteLength() > readLimit || body.byteLength() > remaining[0]) {
            return LIMIT_EXCEEDED_SENTINEL;
        }
        byte[] bytes;
        try {
            bytes = ProjectedMessageParts.resolveStoredBody(objects, body);
        } catch (IllegalStateException error) {
            return MISSING_BUNDLE_SENTINEL;
        }
        if (bytes.length > remaining[0]) {
            return LIMIT_EXCEEDED_SENTINEL;
        }
        remaining[0] -= bytes.length;
        try {
            JsonNode entries = store.parse(bytes).path("entries");
            if (!entries.isObject()) {
                return MISSING_BUNDLE_SENTINEL;
            }
            bundleCache.put(resourceId, entries);
            return 0;
        } catch (IllegalStateException error) {
            return MISSING_BUNDLE_SENTINEL;
        }
    }

    private static JsonNode loadBundleEntries(JdbcTemplate jdbc, @Nullable ToolPublicationObjectStore objects,
            JdbcManagedToolDetailsStore store, int readLimit, int[] remaining,
            String tenant, String session, String resourceId) {
        List<ProjectedMessageParts.StoredBody> rows = queryBundle(jdbc, tenant, session, resourceId);
        if (rows.size() != 1) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        ProjectedMessageParts.StoredBody body = rows.getFirst();
        if (body.byteLength() > readLimit || body.byteLength() > remaining[0]) {
            throw JdbcManagedToolDetailsStore.limit();
        }
        byte[] bytes;
        try {
            bytes = ProjectedMessageParts.resolveStoredBody(objects, body);
        } catch (IllegalStateException error) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        remaining[0] -= bytes.length;
        if (remaining[0] < 0) {
            throw JdbcManagedToolDetailsStore.limit();
        }
        return store.parse(bytes).path("entries");
    }

    private static List<ProjectedMessageParts.StoredBody> queryBundle(
            JdbcTemplate jdbc, String tenant, String session, String resourceId) {
        return jdbc.query(
                "SELECT storage_kind, inline_bytes, object_key, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND kind = ? AND schema_version = 1"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (row, index) -> ProjectedMessageParts.readStoredBodyRow(row),
                tenant, session, resourceId, SessionImportModels.IMPORTED_TOOL_DETAILS_KIND);
    }

    private static boolean validRef(@Nullable String resourceId, @Nullable String entryKey) {
        return !StringUtils.isBlank(resourceId) && resourceId.length() <= 256
                && !StringUtils.isBlank(entryKey) && entryKey.length() <= 128;
    }

    @Nullable
    private static WebShellToolDetails parseEntry(JdbcManagedToolDetailsStore store, JsonNode entry) {
        if (!entry.isObject()) {
            return null;
        }
        String inputStatus = entry.path("inputStatus").asText("");
        String resultStatus = entry.path("resultStatus").asText("");
        if (!List.of("available", "too_large", "unavailable").contains(inputStatus)
                || !List.of("available", "omitted", "unavailable").contains(resultStatus)) {
            return null;
        }
        JsonNode rawInput = entry.path("input");
        JsonNode input = null;
        if ("available".equals(inputStatus)) {
            if (!rawInput.isObject()) {
                inputStatus = "unavailable";
            } else if (store.fits(rawInput)) {
                input = rawInput;
            } else {
                inputStatus = "too_large";
            }
        }
        boolean truncated = entry.path("truncated").asBoolean();
        String rawOutput = entry.path("output").textValue();
        String output = null;
        if (rawOutput != null) {
            output = ManagedToolResultProjector.boundPreview(rawOutput);
            truncated = truncated || !output.equals(rawOutput);
        }
        String rawError = entry.path("error").textValue();
        String error = null;
        if (rawError != null) {
            error = ManagedToolResultProjector.boundPreview(rawError);
            truncated = truncated || !error.equals(rawError);
        }
        boolean mediaOmitted = entry.path("mediaOmitted").asBoolean();
        WebShellShellResult shell = entry.path("shellResult").isObject()
                ? store.shellResult(entry.path("shellResult")) : null;
        return new WebShellToolDetails(input, inputStatus, output, error, truncated, resultStatus, mediaOmitted, shell);
    }
}
