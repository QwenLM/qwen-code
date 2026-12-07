package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHookInputChunks;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.StringReader;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

public class ManagedHookRecordContractTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    public void validatesTheSharedRecordsAndStarts() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("cases")) {
            String domain = fixture.get("domain").textValue();
            String id = fixture.get("id").textValue();
            var body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
            JsonNode record = merge(fixtures.get("templates").get(domain), fixture.get("patch"));
            // Probe with the record, not an empty node: a mapping that
            // read the record could answer null for the empty one.
            assertNull(body.taskKindOf().apply(record), id);
            if (fixture.get("valid").booleanValue()) {
                body.require().accept(record);
            } else {
                assertThrows(InvalidRecordException.class, () -> body.require().accept(record), id);
            }
            assertEquals(fixture.get("start").booleanValue(), body.isStart().test(record), id);
        }
    }

    @Test
    public void validatesTheSharedSuccessors() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("successors")) {
            String domain = fixture.get("domain").textValue();
            JsonNode template = fixtures.get("templates").get(domain);
            assertEquals(fixture.get("valid").booleanValue(),
                    ManagedExtensionProjection.RECORD_BODIES.get(domain).isSuccessor().test(
                            merge(template, fixture.get("before")), merge(template, fixture.get("after"))),
                    fixture.get("id").textValue());
        }
    }

    @Test
    public void validatesIndependentChunkManifestBounds() {
        // 138 * 60,787 < 8 MiB, so only the count ceiling rejects it.
        assertEquals("Invalid Hook input part count.", assertThrows(InvalidRecordException.class,
                () -> ManagedHookInputChunks.parts(manifest(138, 60_787))).getMessage());
        assertEquals(137, ManagedHookInputChunks.parts(manifest(137, 60_787)).size());
        // A single part necessarily also falls below the total floor; pin its count diagnostic.
        assertEquals("Invalid Hook input part count.", assertThrows(InvalidRecordException.class,
                () -> ManagedHookInputChunks.parts(manifest(1, 60 * 1024))).getMessage());
        assertEquals("Hook input chunks exceed bounds.", assertThrows(InvalidRecordException.class,
                () -> ManagedHookInputChunks.parts(manifest(2, 1))).getMessage());
    }

    @Test
    public void streamingHookInputRetainsStrictObjectValidation() throws IOException {
        for (String input : new String[] {"{}", "{\"nested\":[1,true,null,{\"text\":\"😀\"}]}",
                "[]", "{} {}", "{\"duplicate\":1,\"duplicate\":2}",
                "{\"nonFinite\":1e999}", "{\"invalid\":\"\\q\"}", "{\"incomplete\":[1"}) {
            assertEquals(ManagedExtensionRecordStore.parse(input) != null,
                    ManagedExtensionRecordStore.isValidObject(new StringReader(input)), input);
        }
    }

    private static ObjectNode manifest(int count, int size) {
        ObjectNode manifest = JSON.createObjectNode();
        var parts = manifest.putArray("parts");
        for (int i = 0; i < count; i++) {
            parts.addObject().put("resourceId", "part-" + i).put("kind", "managed-hook-input-part")
                    .put("schemaVersion", 1).put("byteLength", size).put("digest", "a".repeat(64));
        }
        return manifest;
    }

    public static JsonNode fixtures() throws IOException {
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path path = directory.resolve("packages/core/src/managed-runtime/contracts/managed-hook-record-v1.fixtures.json");
            if (Files.exists(path)) {
                return JSON.readTree(Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new IOException("Hook contract fixtures not found");
    }

    public static JsonNode merge(JsonNode base, JsonNode patch) {
        ObjectNode value = base == null || !base.isObject() ? JSON.createObjectNode() : base.deepCopy();
        patch.fields().forEachRemaining(entry -> value.set(entry.getKey(), entry.getValue().isObject()
                ? merge(value.get(entry.getKey()), entry.getValue()) : entry.getValue().deepCopy()));
        return value;
    }
}
