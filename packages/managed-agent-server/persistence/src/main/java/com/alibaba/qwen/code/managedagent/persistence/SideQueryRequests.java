package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.InputPublication;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/** Checks side-query creation and staged input-closure requests. */
final class SideQueryRequests {
    static final int MAX_USAGE_BYTES = 32 * 1024;

    private SideQueryRequests() {}

    static String encodeUsage(ObjectMapper json, Map<String, Object> usage) {
        if (usage == null) {
            return null;
        }
        try {
            String encoded = json.writeValueAsString(usage);
            if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_USAGE_BYTES) {
                throw ManagedSideQueryStore.error(400, "invalid_side_query_result");
            }
            return encoded;
        } catch (JsonProcessingException error) {
            throw ManagedSideQueryStore.error(400, "invalid_side_query_result");
        }
    }

    static void validate(Create request) {
        if (request == null || request.kind() == null || !Set.of("btw", "recap").contains(request.kind())
                || request.idempotencyKey() == null || request.idempotencyKey().isBlank() || request.idempotencyKey().length() > 512
                || request.idempotencyKey().startsWith("automatic:")
                || request.trigger() != null && !Set.of("manual", "automatic").contains(request.trigger())
                || "btw".equals(request.kind()) && (request.question() == null || request.question().isBlank() || request.question().length() > 4096
                        || "automatic".equals(request.trigger()))
                || "recap".equals(request.kind()) && request.question() != null) {
            throw ManagedSideQueryStore.error(400, "invalid_side_query_request");
        }
    }

    static void verifyInputClosure(ObjectMapper json, InputPublication input, StoredResource manifest,
            Function<String, StoredResource> loadPart) {
        try {
            var root = json.readTree(manifest.bytes());
            if (root == null || !root.isObject()) {
                throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
            }
            var required = new HashSet<String>();
            required.add(manifest.resourceId());
            if ("qwen-side-query-input/1".equals(root.path("format").asText())) {
                var parts = root.path("parts");
                if (!parts.isArray() || parts.isEmpty() || parts.size() > 1023
                        || root.path("byteLength").asLong() > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES) {
                    throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
                }
                var bytes = new ByteArrayOutputStream();
                for (var ref : parts) {
                    String id = ref.path("resourceId").asText();
                    if (!input.resourceIds().contains(id)) {
                        throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
                    }
                    StoredResource part = loadPart.apply(id);
                    if (!"managed-side-query-chunk".equals(part.kind()) || ref.path("schemaVersion").asInt() != part.schemaVersion()
                            || ref.path("byteLength").asLong() != part.byteLength() || !ref.path("digest").asText().equals(part.digest())
                            || !ref.path("kind").asText().equals(part.kind())
                            || bytes.size() + part.bytes().length > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES) {
                        throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
                    }
                    required.add(id);
                    bytes.writeBytes(part.bytes());
                }
                if (root.path("byteLength").asLong() != bytes.size()
                        || !root.path("digest").asText().equals(JournalStoreRows.sha256(bytes.toByteArray()))) {
                    throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
                }
            }
            if (!required.equals(new HashSet<>(input.resourceIds()))) {
                throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
            }
        } catch (IOException invalid) {
            throw ManagedSideQueryStore.error(409, "side_query_input_conflict");
        }
    }
}
