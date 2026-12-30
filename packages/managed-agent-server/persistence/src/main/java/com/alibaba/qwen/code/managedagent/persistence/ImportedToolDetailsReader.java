package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;

import java.util.List;

/** O(1) reader for imported tool-call details stored in {@code ma_resource}. */
final class ImportedToolDetailsReader {
    private ImportedToolDetailsReader() {
    }

    static WebShellToolDetails read(JdbcTemplate jdbc, @Nullable ToolPublicationObjectStore objects,
            JdbcManagedToolDetailsStore store, int readLimit, String tenant, String session, JsonNode ref) {
        String resourceId = ref.path("resourceId").textValue();
        String entryKey = ref.path("entryKey").textValue();
        if (StringUtils.isBlank(resourceId) || resourceId.length() > 256
                || StringUtils.isBlank(entryKey) || entryKey.length() > 128) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        List<ProjectedMessageParts.StoredBody> rows = jdbc.query(
                "SELECT storage_kind, inline_bytes, object_key, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND kind = ? AND schema_version = 1"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (row, index) -> ProjectedMessageParts.readStoredBodyRow(row),
                tenant, session, resourceId, SessionImportModels.IMPORTED_TOOL_DETAILS_KIND);
        if (rows.size() != 1) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        ProjectedMessageParts.StoredBody body = rows.getFirst();
        if (body.byteLength() > readLimit) {
            throw JdbcManagedToolDetailsStore.limit();
        }
        byte[] bytes;
        try {
            bytes = ProjectedMessageParts.resolveStoredBody(objects, body);
        } catch (IllegalStateException error) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        JsonNode entry = store.parse(bytes).path("entries").path(entryKey);
        if (!entry.isObject()) {
            throw JdbcManagedToolDetailsStore.unavailable();
        }
        String inputStatus = entry.path("inputStatus").asText("");
        String resultStatus = entry.path("resultStatus").asText("");
        if (!List.of("available", "too_large", "unavailable").contains(inputStatus)
                || !List.of("available", "omitted", "unavailable").contains(resultStatus)) {
            throw JdbcManagedToolDetailsStore.unavailable();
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
