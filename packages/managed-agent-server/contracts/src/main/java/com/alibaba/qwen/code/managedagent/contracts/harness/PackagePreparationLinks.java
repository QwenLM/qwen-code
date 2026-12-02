package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Package preparation in pull-only mode: an unaddressed holder-channel item that any poller advertising
 * {@link #FEATURE} may receive. Its bytes stay in object storage; the stored body names them by digest and length,
 * and the poll that delivers the item adds a signed link for each, valid until the item's deadline.
 */
public final class PackagePreparationLinks {
    public static final String FEATURE = "managed-package-preparation-link/1";
    public static final String PATH = "/internal/hosted-harness/v1/managed-packages/linked/";
    private static final String PREPARE = PATH + "prepare";
    private static final String BOOT_HEADER = "X-Qwen-Harness-Boot-Id";
    private static final ObjectMapper JSON = new ObjectMapper();

    private final ToolPublicationObjectStore objects;

    public PackagePreparationLinks(ToolPublicationObjectStore objects) {
        this.objects = objects;
    }

    public static String sourceKey(String requestId) {
        return "extension-preparation/" + requestId + "/source";
    }

    public static String archiveKey(String requestId) {
        return "extension-preparation/" + requestId + "/package.tar.gz";
    }

    /** The headers a delivered item carries: its stored ones and the receiving boot. */
    public static Map<String, String> headers(Map<String, String> stored, String bootId) {
        Map<String, String> headers = new LinkedHashMap<>(stored);
        headers.put(BOOT_HEADER, bootId);
        return headers;
    }

    /** The stored body with a link to read the source and, for a preparation, one to write the archive. */
    public byte[] restore(String requestId, String path, byte[] body, long deadline) {
        try {
            ObjectNode root = (ObjectNode) JSON.readTree(body);
            Instant expiresAt = Instant.ofEpochMilli(deadline);
            ((ObjectNode) root.required("source")).put("url",
                    objects.presign(sourceKey(requestId), "GET", expiresAt).toString());
            if (PREPARE.equals(path)) {
                root.putObject("archive").put("url", objects.presign(archiveKey(requestId), "PUT", expiresAt).toString());
            }
            return JSON.writeValueAsBytes(root);
        } catch (IOException | ClassCastException | IllegalArgumentException invalid) {
            throw new IllegalStateException("A stored package preparation item is invalid", invalid);
        }
    }
}
