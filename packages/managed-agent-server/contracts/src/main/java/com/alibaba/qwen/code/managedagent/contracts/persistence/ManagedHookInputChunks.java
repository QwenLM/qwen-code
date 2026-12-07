package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.SequenceInputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.function.Function;

/** The typed, ordered resource closure for a large Hosted Hook input. */
public final class ManagedHookInputChunks {
    public static final String INPUT = "managed-hook-input";
    public static final String CHUNKS = "managed-hook-input-chunks";
    public static final String PART = "managed-hook-input-part";
    public static final int PART_BYTES = 60 * 1024;

    private ManagedHookInputChunks() {}

    public static boolean isInputKind(String kind) {
        return INPUT.equals(kind) || CHUNKS.equals(kind);
    }

    /** Legacy plans carry inline input, not a resource dependency. */
    public static JsonNode planInputRef(JsonNode plan) {
        require(plan != null && plan.isObject(), "Invalid Hook plan.");
        if (!plan.has("inputRef")) {
            return null;
        }
        require(!plan.has("input"), "The Hook plan has two inputs.");
        JsonNode ref = plan.get("inputRef");
        requireInputRef(ref);
        return ref;
    }

    public static void requireInputRef(JsonNode ref) {
        ManagedExtensionRecords.durableRef(ref, "Hook input reference");
        require(isInputKind(ref.get("kind").textValue()) && ref.get("schemaVersion").longValue() == 1
                && ref.get("byteLength").longValue() > 0 && ref.get("byteLength").longValue() <= PART_BYTES,
                "Invalid Hook input reference.");
    }

    public static List<JsonNode> parts(JsonNode manifest) {
        require(manifest != null && manifest.isObject() && manifest.size() == 1
                && manifest.path("parts").isArray(), "Invalid Hook input manifest.");
        JsonNode refs = manifest.get("parts");
        require(refs.size() >= 2 && refs.size() <= (ManagedSessionStoreModels.MAX_TRANSACTION_BYTES + PART_BYTES - 1) / PART_BYTES,
                "Invalid Hook input part count.");
        long total = 0;
        List<JsonNode> parts = new ArrayList<>(refs.size());
        for (JsonNode part : refs) {
            ManagedExtensionRecords.durableRef(part, "Hook input part");
            long length = part.get("byteLength").longValue();
            require(PART.equals(part.get("kind").textValue()) && part.get("schemaVersion").longValue() == 1
                    && length > 0 && length <= PART_BYTES, "Invalid Hook input part.");
            total += length;
            parts.add(part);
        }
        require(total > PART_BYTES && total <= ManagedSessionStoreModels.MAX_TRANSACTION_BYTES,
                "Hook input chunks exceed bounds.");
        return parts;
    }

    /** Read through the transaction's resource lookup, verifying each declared identity. */
    public static void validate(JsonNode ref, Function<String, StoredResource> resources) {
        requireInputRef(ref);
        StoredResource stored = resolve(ref, resources);
        if (!CHUNKS.equals(stored.kind())) {
            require(ManagedExtensionRecordStore.parse(decode(stored.bytes())) != null, "Invalid Hook input JSON.");
            return;
        }
        List<JsonNode> parts = parts(ManagedExtensionRecordStore.parse(decode(stored.bytes())));
        List<InputStream> streams = new ArrayList<>(parts.size());
        for (JsonNode part : parts) {
            streams.add(new ByteArrayInputStream(resolve(part, resources).bytes()));
        }
        // Every revision still resolves the complete transaction census and checks identity.
        // Stream the ordered bytes through one strict UTF-8 decoder (a code point may span parts)
        // instead of allocating a concatenated array, decoded String and discarded JSON tree.
        try (var reader = new InputStreamReader(new SequenceInputStream(Collections.enumeration(streams)),
                StandardCharsets.UTF_8.newDecoder())) {
            require(ManagedExtensionRecordStore.isValidObject(reader), "Invalid Hook input JSON.");
        } catch (CharacterCodingException error) {
            throw new InvalidRecordException("Invalid Hook input UTF-8.");
        } catch (IOException error) {
            throw new InvalidRecordException("Invalid Hook input JSON.");
        }
    }

    private static StoredResource resolve(JsonNode ref, Function<String, StoredResource> resources) {
        StoredResource stored = resources.apply(ref.get("resourceId").textValue());
        require(stored.kind().equals(ref.get("kind").textValue())
                && stored.schemaVersion() == ref.get("schemaVersion").longValue()
                && stored.byteLength() == ref.get("byteLength").longValue()
                && stored.digest().equals(ref.get("digest").textValue()),
                "The Hook input reference does not match its committed resource.");
        return stored;
    }

    private static String decode(byte[] bytes) {
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException error) {
            throw new InvalidRecordException("Invalid Hook input UTF-8.");
        }
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new InvalidRecordException(message);
        }
    }
}
