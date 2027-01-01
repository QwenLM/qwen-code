package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.util.List;

/**
 * Expires abandoned {@code AWAITING_UPLOAD} Session imports and physically aborts/deletes
 * OSS staging blobs for terminal imports ({@code SUCCEEDED}, {@code FAILED}, {@code CANCELLED},
 * {@code EXPIRED}) before marking them cleaned.
 */
@Component
public class SessionImportStagingGc {
    static final int SWEEP_BATCH_SIZE = 100;
    private static final Logger LOG = LoggerFactory.getLogger(SessionImportStagingGc.class);

    private final SessionImportStore store;
    private final ObjectProvider<ToolPublicationObjectStore> objectsProvider;
    private final ManagedAgentSettings settings;
    private final ObjectMapper json;

    @Autowired
    public SessionImportStagingGc(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.store = store;
        this.objectsProvider = objectsProvider;
        this.settings = settings;
        this.json = json;
    }

    /** Runs one bounded expiration + OSS staging cleanup pass. */
    public int sweep() {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        ToolPublicationObjectStore objects = objectsProvider == null ? null : objectsProvider.getIfAvailable();
        if (importSettings == null || !importSettings.isEnabled() || objects == null) {
            return 0;
        }
        int expired = store.expireAwaitingUploads(SWEEP_BATCH_SIZE);
        List<ImportRecord> candidates = store.findStagingCleanupCandidates(SWEEP_BATCH_SIZE);
        int cleaned = 0;
        for (ImportRecord candidate : candidates) {
            if (cleanupRecord(candidate, objects)) {
                cleaned++;
            }
        }
        if (expired > 0 || cleaned > 0) {
            LOG.info("Session import staging GC expired={} cleaned={}", expired, cleaned);
        }
        return cleaned;
    }

    /** Best-effort immediate staging cleanup after completion, cancellation, or terminal failure. */
    public void cleanupRecordQuietly(@Nullable ImportRecord record) {
        if (record == null) {
            return;
        }
        ToolPublicationObjectStore objects = objectsProvider == null ? null : objectsProvider.getIfAvailable();
        if (objects == null) {
            return;
        }
        cleanupRecord(record, objects);
    }

    boolean cleanupRecord(ImportRecord record, ToolPublicationObjectStore objects) {
        JsonNode requestNode = parseJson(record.requestJson());
        String stagingKey = textOrNull(requestNode, "stagingKey");
        String multipartUploadId = textOrNull(requestNode, "multipartUploadId");
        try {
            if (StringUtils.isNotBlank(stagingKey)) {
                if (StringUtils.isNotBlank(multipartUploadId)) {
                    try {
                        objects.abortMultipartUpload(stagingKey, multipartUploadId);
                    } catch (UnsupportedOperationException ignored) {
                        // Adapter does not use multipart uploads.
                    }
                }
                objects.deleteIfPresent(stagingKey);
            }
            store.markStagingCleaned(record.tenantId(), record.importId());
            return true;
        } catch (RuntimeException error) {
            LOG.warn("Session import staging cleanup deferred tenant={} importId={} failure={}",
                    record.tenantId(), record.importId(), error.getMessage());
            return false;
        }
    }

    private JsonNode parseJson(@Nullable String raw) {
        if (StringUtils.isBlank(raw)) {
            return json.createObjectNode();
        }
        try {
            JsonNode node = json.readTree(raw);
            return node == null ? json.createObjectNode() : node;
        } catch (IOException error) {
            LOG.warn("Unreadable Session import request metadata during staging GC: {}", error.getMessage());
            return json.createObjectNode();
        }
    }

    @Nullable
    private static String textOrNull(JsonNode node, String field) {
        JsonNode child = node.path(field);
        if (!child.isTextual()) {
            return null;
        }
        String value = child.asText();
        return StringUtils.isBlank(value) ? null : value;
    }
}
