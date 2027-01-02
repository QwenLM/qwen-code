package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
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
    public void allowsOneMibInlineForHookPlansAndInputs() {
        assertEquals(ManagedSessionStoreModels.MAX_EVENT_BYTES,
                ManagedSessionStoreModels.inlineResourceBytes("managed-hook-plan"));
        assertEquals(ManagedSessionStoreModels.MAX_EVENT_BYTES,
                ManagedSessionStoreModels.inlineResourceBytes("managed-hook-input"));
        assertEquals(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES,
                ManagedSessionStoreModels.inlineResourceBytes("managed-hook-result"));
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
