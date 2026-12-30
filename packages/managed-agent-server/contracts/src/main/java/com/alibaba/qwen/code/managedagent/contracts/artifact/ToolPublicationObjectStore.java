package com.alibaba.qwen.code.managedagent.contracts.artifact;

import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;

/**
 * Private, immutable object storage for one publication service.
 * Implementations report backend failures through {@link ToolPublicationStorageException}.
 */
public interface ToolPublicationObjectStore {
    int MAX_MULTIPART_PART_NUMBER = 10_000;

    /** One uploaded part number and its backend ETag passed to {@link #completeMultipartUpload}. */
    public record CompletedPart(int partNumber, String etag) {
        public CompletedPart {
            if (partNumber < 1 || partNumber > MAX_MULTIPART_PART_NUMBER) {
                throw new IllegalArgumentException(
                        "Multipart part number must be between 1 and " + MAX_MULTIPART_PART_NUMBER);
            }
            if (StringUtils.isBlank(etag)) {
                throw new IllegalArgumentException("Multipart part etag is required");
            }
        }
    }

    /**
     * One physical create, with no automatic retries, for a key exclusively owned by its durable
     * PUT attempt. An existing key must never be overwritten. Once the complete object is readable,
     * this invocation must not create it again, including after a later deletion.
     */
    public void putIfAbsent(String key, byte[] bytes);

    /** {@link #putIfAbsent(String, byte[])} for a file; an implementation may stream it rather than read it whole. */
    public default void putIfAbsent(String key, Path file) throws IOException {
        putIfAbsent(key, Files.readAllBytes(file));
    }

    /**
     * A URL that lets its bearer {@code GET} or {@code PUT} exactly this key, with this method only, until
     * {@code expiresAt}. A {@code PUT} must send {@code Content-Type: application/octet-stream}. Unsupported unless
     * the adapter signs.
     */
    public default URI presign(String key, String method, Instant expiresAt) {
        throw new UnsupportedOperationException("Signed object links are not supported by this adapter");
    }

    /**
     * Start one multipart upload for a key exclusively owned by its durable create attempt.
     * Existing keys must never be overwritten. Unsupported unless the adapter supports multipart uploads.
     */
    public default String initiateMultipartUpload(String key) {
        throw new UnsupportedOperationException("Multipart uploads are not supported by this adapter");
    }

    /**
     * A URL that lets its bearer {@code PUT} part {@code partNumber} of {@code uploadId} for exactly this key until
     * {@code expiresAt}, sending {@code Content-Type: application/octet-stream}. Unsupported unless the adapter signs
     * multipart uploads.
     */
    public default URI presignPart(String key, String uploadId, int partNumber, Instant expiresAt) {
        throw new UnsupportedOperationException("Signed multipart uploads are not supported by this adapter");
    }

    /**
     * Assemble uploaded parts into the final immutable object without overwriting an existing key.
     * Unsupported unless the adapter supports multipart uploads.
     */
    public default void completeMultipartUpload(String key, String uploadId, List<CompletedPart> parts) {
        throw new UnsupportedOperationException("Multipart uploads are not supported by this adapter");
    }

    /**
     * Abort an in-flight multipart upload; an upload that is already absent is already aborted.
     * Unsupported unless the adapter supports multipart uploads.
     */
    public default void abortMultipartUpload(String key, String uploadId) {
        throw new UnsupportedOperationException("Multipart uploads are not supported by this adapter");
    }

    /** Return the stored byte length of an existing object without reading its body. */
    public default long objectSize(String key) {
        throw new UnsupportedOperationException("Object size queries are not supported by this adapter");
    }

    /** The caller closes the stream after verifying its complete contents. */
    public InputStream open(String key);

    /** Check authorization before each new storage request, including implementation retries. */
    public default InputStream open(String key, Runnable guard) {
        guard.run();
        return open(key);
    }

    /**
     * Range read with the same guard-before-each-request contract as {@link #open(String, Runnable)}.
     * The caller closes the stream after verifying its complete contents. Implementations must not
     * retry without re-running the guard.
     */
    public InputStream openRange(String key, long offset, long length, Runnable guard);

    /** Physically delete the exact owned key; an absent object is already deleted. */
    public default void deleteIfPresent(String key) {
        throw new UnsupportedOperationException("Output deletion is not supported by this adapter");
    }

    /** Validate private, durable, immutable storage and exact-key deletion guarantees. */
    public void validateConfiguration();
}
