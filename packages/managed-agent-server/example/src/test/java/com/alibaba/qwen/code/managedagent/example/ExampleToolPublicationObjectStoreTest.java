package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ExampleToolPublicationObjectStoreTest {
    private final HttpClient http = HttpClient.newHttpClient();

    @Test
    void signedPutAndGetRoundTripAndRejectMissingObject(@TempDir Path root) throws Exception {
        try (var store = new ExampleToolPublicationObjectStore(root.toString())) {
            String key = "extension-preparation/req-1/package.tar.gz";
            Instant expires = Instant.now().plusSeconds(60);

            URI missingGet = store.presign(key, "GET", expires);
            assertThat(sendGet(missingGet).statusCode()).isEqualTo(404);

            byte[] payload = "compiled-extension-archive".getBytes(StandardCharsets.UTF_8);
            URI putUri = store.presign(key, "PUT", expires);
            assertThat(sendPut(putUri, "application/octet-stream", payload).statusCode()).isEqualTo(200);

            HttpResponse<byte[]> fetched = sendGet(missingGet);
            assertThat(fetched.statusCode()).isEqualTo(200);
            assertThat(fetched.headers().firstValue("Content-Type")).contains("application/octet-stream");
            assertThat(fetched.body()).isEqualTo(payload);

            // Empty payload also round-trips cleanly.
            String emptyKey = "extension-preparation/req-empty/package.tar.gz";
            URI emptyPut = store.presign(emptyKey, "PUT", expires);
            assertThat(sendPut(emptyPut, "application/octet-stream", new byte[0]).statusCode()).isEqualTo(200);
            HttpResponse<byte[]> emptyGet = sendGet(store.presign(emptyKey, "GET", expires));
            assertThat(emptyGet.statusCode()).isEqualTo(200);
            assertThat(emptyGet.body()).isEmpty();
        }
    }

    @Test
    void signedLinksEnforceTokenExpiryMethodContentTypeAndSizeCap(@TempDir Path root) throws Exception {
        try (var store = new ExampleToolPublicationObjectStore(root.toString())) {
            String key = "extension-preparation/req-2/package.tar.gz";
            Instant expires = Instant.now().plusSeconds(60);
            URI putUri = store.presign(key, "PUT", expires);
            URI getUri = store.presign(key, "GET", expires);

            // Unknown token -> 403.
            URI unknown = URI.create("http://127.0.0.1:" + putUri.getPort() + "/objects/unknown-token");
            assertThat(sendGet(unknown).statusCode()).isEqualTo(403);

            // Expired grant -> 403.
            URI expired = store.presign(key, "GET", Instant.now().minusSeconds(1));
            assertThat(sendGet(expired).statusCode()).isEqualTo(403);

            // Wrong method -> 405.
            assertThat(sendPut(getUri, "application/octet-stream", new byte[]{1}).statusCode()).isEqualTo(405);
            assertThat(sendGet(putUri).statusCode()).isEqualTo(405);

            // Unsupported Content-Type -> 415 with nothing stored.
            assertThat(sendPut(putUri, "text/plain", new byte[]{1, 2}).statusCode()).isEqualTo(415);
            assertThat(sendGet(getUri).statusCode()).isEqualTo(404);

            // Oversized body -> 413 with nothing stored.
            byte[] oversized = new byte[(int) ManagedExtensionPackages.MAX_ARCHIVE_BYTES + 1];
            assertThat(sendPut(putUri, "application/octet-stream", oversized).statusCode()).isEqualTo(413);
            assertThat(sendGet(getUri).statusCode()).isEqualTo(404);

            assertThatThrownBy(() -> store.presign(key, "DELETE", expires))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void signedLinkReturns500WhenStorageFails(@TempDir Path root) throws Exception {
        try (var store = new ExampleToolPublicationObjectStore(root.toString())) {
            String key = "extension-preparation/req-fail/package.tar.gz";
            URI putUri = store.presign(key, "PUT", Instant.now().plusSeconds(60));
            // Remove root directory so Files.write throws IOException -> ToolPublicationStorageException.
            Files.delete(root);

            HttpResponse<byte[]> response = sendPut(putUri, "application/octet-stream", new byte[]{1, 2, 3});
            assertThat(response.statusCode()).isEqualTo(500);
        }
    }

    @Test
    void openAndOpenRangeClassifyMissingObjectAsNotFound(@TempDir Path root) throws Exception {
        try (var store = new ExampleToolPublicationObjectStore(root.toString())) {
            String key = "session-imports/tenant/imp-1/file.jsonl";
            store.putIfAbsent(key, "payload".getBytes(StandardCharsets.UTF_8));
            store.deleteIfPresent(key);

            assertThatThrownBy(() -> store.open(key))
                    .isInstanceOf(ToolPublicationStorageException.class)
                    .satisfies(error -> assertThat(((ToolPublicationStorageException) error).getReason())
                            .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND))
                    .hasCauseInstanceOf(NoSuchFileException.class);
            assertThatThrownBy(() -> store.openRange(key, 0, 1, () -> {}))
                    .isInstanceOf(ToolPublicationStorageException.class)
                    .satisfies(error -> assertThat(((ToolPublicationStorageException) error).getReason())
                            .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND))
                    .hasCauseInstanceOf(NoSuchFileException.class);
        }
    }

    private HttpResponse<byte[]> sendGet(URI uri) throws Exception {
        return http.send(HttpRequest.newBuilder(uri).GET().build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private HttpResponse<byte[]> sendPut(URI uri, String contentType, byte[] body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(uri)
                .PUT(HttpRequest.BodyPublishers.ofByteArray(body));
        if (contentType != null) {
            builder.header("Content-Type", contentType);
        }
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
    }
}
