package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Set;

/** Strict allowlist JSON codec for sanitized Turn and Tool phase timing payloads. */
final class PhaseTimingsJson {
    static final int MAX_JSON_BYTES = 1024;

    private static final ObjectMapper MAPPER = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY);

    private PhaseTimingsJson() {
    }

    static void requireNonNegative(Long value, String name) {
        if (value != null && value < 0L) {
            throw new IllegalArgumentException(name + " must be non-negative: " + value);
        }
    }

    static void requireNonNegative(Integer value, String name) {
        if (value != null && value < 0) {
            throw new IllegalArgumentException(name + " must be non-negative: " + value);
        }
    }

    static ObjectNode newObject() {
        return MAPPER.createObjectNode();
    }

    static void putIfPresent(ObjectNode node, String key, Long value) {
        if (value != null) {
            node.put(key, value);
        }
    }

    static void putIfPresent(ObjectNode node, String key, Integer value) {
        if (value != null) {
            node.put(key, value);
        }
    }

    static String serialize(ObjectNode node) {
        if (node.isEmpty()) {
            return null;
        }
        String json;
        try {
            json = MAPPER.writeValueAsString(node);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to serialize phase timings JSON", error);
        }
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_JSON_BYTES) {
            throw new IllegalArgumentException(
                    "Serialized phase timings exceed " + MAX_JSON_BYTES + " UTF-8 bytes: " + bytes.length);
        }
        return json;
    }

    static ObjectNode parseAllowlistedObject(String rawJson, Set<String> allowedKeys, String kind) {
        if (rawJson == null || rawJson.isBlank()) {
            return null;
        }
        byte[] bytes = rawJson.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_JSON_BYTES) {
            throw new IllegalArgumentException(
                    kind + " JSON exceeds " + MAX_JSON_BYTES + " UTF-8 bytes: " + bytes.length);
        }
        JsonNode root;
        try {
            root = MAPPER.readTree(rawJson);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Invalid " + kind + " JSON", error);
        }
        if (root == null || root.isNull()) {
            return null;
        }
        if (!root.isObject()) {
            throw new IllegalArgumentException(kind + " JSON must be an object");
        }
        ObjectNode object = (ObjectNode) root;
        Iterator<String> fieldNames = object.fieldNames();
        while (fieldNames.hasNext()) {
            String field = fieldNames.next();
            if (!allowedKeys.contains(field)) {
                throw new IllegalArgumentException("Disallowed " + kind + " key: " + field);
            }
        }
        return object;
    }

    static Long readNonNegativeLong(ObjectNode object, String key) {
        JsonNode value = object.get(key);
        if (value == null || value.isNull()) {
            return null;
        }
        if (!value.isIntegralNumber() || !value.canConvertToLong()) {
            throw new IllegalArgumentException(key + " must be a non-negative 64-bit integer");
        }
        long parsed = value.longValue();
        if (parsed < 0L) {
            throw new IllegalArgumentException(key + " must be non-negative: " + parsed);
        }
        return parsed;
    }

    static Integer readNonNegativeInt(ObjectNode object, String key) {
        JsonNode value = object.get(key);
        if (value == null || value.isNull()) {
            return null;
        }
        if (!value.isIntegralNumber() || !value.canConvertToInt()) {
            throw new IllegalArgumentException(key + " must be a non-negative 32-bit integer");
        }
        int parsed = value.intValue();
        if (parsed < 0) {
            throw new IllegalArgumentException(key + " must be non-negative: " + parsed);
        }
        return parsed;
    }
}
