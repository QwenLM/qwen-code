package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.util.Optional;

/** Private, durable immutable storage shared by every replica using the Managed catalog. */
public interface ExtensionArchiveStorage {
    long MAX_FETCH_BYTES = 32L * 1024 * 1024;

    /** Supply short-lived GET URLs for Workers that advertise archive fetch support. */
    default Optional<SignedGetProvider> signedGetProvider() { return Optional.empty(); }

    @FunctionalInterface
    interface SignedGetProvider {
        /** Sign a short-lived read-only GET for the exact immutable object. */
        URI sign(Key key, long expectedBytes) throws IOException;
    }

    record Key(String tenantId, String workspaceId, String digest) { }

    /** Atomically create a complete object; an existing identical object is success, never overwrite it. */
    void putIfAbsent(Key key, long byteLength, InputStream content) throws IOException;
    record Info(long byteLength) {}

    Optional<Info> stat(Key key) throws IOException;

    InputStream open(Key key) throws IOException;

    /** Validate configuration only. Storage I/O must have finite timeouts and must not replay unknown writes. */
    void validateConfiguration();
}
