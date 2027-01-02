package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.ClientBuilderConfiguration;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSClientBuilder;
import com.aliyun.oss.OSSException;
import com.aliyun.oss.common.auth.DefaultCredentialProvider;
import com.aliyun.oss.common.comm.SignVersion;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@Timeout(30)
class AliyunToolPublicationReadRetryTest {
    @ParameterizedTest
    @CsvSource({"object,503,SlowDown", "object,503,RequestTimeout", "object,502,HTML",
            "versioning,503,SlowDown", "versioning,502,HTML", "acl,503,SlowDown", "acl,502,HTML"})
    void transientReadsRecoverWithTheRealSdk(String operation, int status, String code) throws Exception {
        try (var fixture = new Fixture(operation, status, code, false)) {
            var objects = fixture.objects();
            try (var input = objects.open("key")) {
                assertThat(input.readAllBytes()).isEqualTo("payload".getBytes(StandardCharsets.UTF_8));
            }
            // One fault plus one recovery per operation: the versioning fault lands
            // in the constructor probe, and open no longer re-probes versioning.
            assertThat(fixture.attempts.get()).isEqualTo(2);
        }
    }

    @ParameterizedTest
    @CsvSource({"503,SlowDown,4", "503,RequestTimeout,4", "502,HTML,4",
            "500,InvalidResponse,1", "403,AccessDenied,1", "404,NoSuchKey,1"})
    void exhaustedOrPermanentErrorsPreserveSdkDiagnostics(int status, String code, int attempts)
            throws Exception {
        try (var fixture = new Fixture("object", status, code, true)) {
            var objects = fixture.objects();
            assertThatThrownBy(() -> objects.open("key")).isExactlyInstanceOf(ToolPublicationStorageException.class)
                    .satisfies(error -> {
                        var storage = (ToolPublicationStorageException) error;
                        var expectedReason = switch (code) {
                            case "AccessDenied" -> ToolPublicationStorageException.Reason.ACCESS_DENIED;
                            case "NoSuchKey" -> ToolPublicationStorageException.Reason.NOT_FOUND;
                            default -> ToolPublicationStorageException.Reason.FAILURE;
                        };
                        assertThat(storage.getReason()).isEqualTo(expectedReason);
                        assertThat(error.getCause()).isInstanceOf(OSSException.class);
                        var service = (OSSException) error.getCause();
                        if (code.equals("HTML")) {
                            assertThat(service.getRequestId()).isNull();
                        } else {
                            assertThat(service.getRequestId()).isEqualTo("fixture-request");
                            assertThat(service.getErrorCode()).isEqualTo(code);
                        }
                    });
            assertThat(fixture.attempts.get()).isEqualTo(attempts);
        }
    }

    @Test
    void expiryAfterFailedGetStopsBeforeAnotherWireRequest() throws Exception {
        try (var fixture = new Fixture("object", 502, "HTML", true)) {
            var objects = fixture.objects();
            var expired = new IllegalStateException("original lease expired");
            assertThatThrownBy(() -> objects.open("key", () -> {
                if (!fixture.live.get()) {
                    throw expired;
                }
            })).isSameAs(expired);
            assertThat(fixture.attempts.get()).isEqualTo(1);
        }
    }

    @Test
    void writeFailureIsNotReplayedByTheSdk() throws Exception {
        try (var fixture = new Fixture("put", 503, "SlowDown", true)) {
            var objects = fixture.objects();
            assertThatThrownBy(() -> objects.putIfAbsent("key", "payload".getBytes(StandardCharsets.UTF_8)))
                    .isExactlyInstanceOf(ToolPublicationStorageException.class).hasCauseInstanceOf(OSSException.class);
            assertThat(fixture.attempts.get()).isEqualTo(1);
            assertThat(fixture.forbidOverwrite.get()).isTrue();
        }
    }

    @ParameterizedTest
    @CsvSource({"503,EMPTY", "503,SlowDown", "502,EMPTY"})
    void objectSizeRecoversFromTransientHeadFailuresWithTheRealSdk(int status, String code) throws Exception {
        try (var fixture = new Fixture("meta", status, code, false)) {
            var objects = fixture.objects();
            assertThat(objects.objectSize("key")).isEqualTo(12345L);
            assertThat(fixture.attempts.get()).isEqualTo(2);
        }
    }

    @ParameterizedTest
    @CsvSource({"403,EMPTY,ACCESS_DENIED", "404,EMPTY,NOT_FOUND"})
    void objectSizePermanentHeadErrorsFailFastWithTheRealSdk(
            int status, String code, ToolPublicationStorageException.Reason expectedReason) throws Exception {
        try (var fixture = new Fixture("meta", status, code, true)) {
            var objects = fixture.objects();
            assertThatThrownBy(() -> objects.objectSize("key"))
                    .isExactlyInstanceOf(ToolPublicationStorageException.class)
                    .satisfies(error -> assertThat(((ToolPublicationStorageException) error).getReason())
                            .isEqualTo(expectedReason))
                    .hasCauseInstanceOf(OSSException.class);
            assertThat(fixture.attempts.get()).isEqualTo(1);
        }
    }

    @Test
    void multipartOperationsWorkOverTheRealSdkWireAndNeverReplayFailures() throws Exception {
        try (var fixture = new Fixture("none", 200, "OK", false)) {
            var objects = fixture.objects();
            String uploadId = objects.initiateMultipartUpload("imports/session.jsonl");
            assertThat(uploadId).isEqualTo("upload-real-1");
            assertThat(fixture.forbidOverwrite.get()).isTrue();
            assertThat(fixture.lastContentType.get()).isEqualTo("application/octet-stream");

            URI partUrl = objects.presignPart("imports/session.jsonl", uploadId, 2,
                    Instant.now().plusSeconds(900));
            assertThat(partUrl.getQuery())
                    .contains("uploadId=upload-real-1")
                    .contains("partNumber=2")
                    .contains("x-oss-signature=")
                    .contains("x-oss-expires=");

            fixture.forbidOverwrite.set(false);
            objects.completeMultipartUpload("imports/session.jsonl", uploadId, List.of(
                    new ToolPublicationObjectStore.CompletedPart(2, "\"etag-2\""),
                    new ToolPublicationObjectStore.CompletedPart(1, "\"etag-1\"")));
            assertThat(fixture.forbidOverwrite.get()).isTrue();
            String completeBody = fixture.lastBody.get();
            assertThat(completeBody.indexOf("<PartNumber>1</PartNumber>"))
                    .isGreaterThanOrEqualTo(0)
                    .isLessThan(completeBody.indexOf("<PartNumber>2</PartNumber>"));

            objects.abortMultipartUpload("imports/session.jsonl", uploadId);
            assertThat(fixture.lastMethod.get()).isEqualTo("DELETE");
            assertThat(fixture.lastQuery.get()).contains("uploadId=upload-real-1");
        }

        try (var fixture = new Fixture("abort-missing", 404, "NoSuchUpload", true)) {
            fixture.objects().abortMultipartUpload("imports/session.jsonl", "upload-gone");
            assertThat(fixture.attempts.get()).isEqualTo(1);
        }

        for (String operation : new String[] {"initiate-multipart", "complete-multipart", "abort-multipart"}) {
            try (var fixture = new Fixture(operation, 503, "SlowDown", true)) {
                var objects = fixture.objects();
                assertThatThrownBy(() -> {
                    switch (operation) {
                        case "initiate-multipart" -> objects.initiateMultipartUpload("imports/session.jsonl");
                        case "complete-multipart" -> objects.completeMultipartUpload("imports/session.jsonl", "u1",
                                List.of(new ToolPublicationObjectStore.CompletedPart(1, "\"e1\"")));
                        case "abort-multipart" -> objects.abortMultipartUpload("imports/session.jsonl", "u1");
                        default -> throw new AssertionError(operation);
                    }
                }).isExactlyInstanceOf(ToolPublicationStorageException.class).hasCauseInstanceOf(OSSException.class);
                assertThat(fixture.attempts.get()).isEqualTo(1);
            }
        }
    }

    private static final class Fixture implements AutoCloseable {
        private final AtomicInteger attempts = new AtomicInteger();
        private final AtomicBoolean live = new AtomicBoolean(true);
        private final AtomicBoolean forbidOverwrite = new AtomicBoolean();
        private final AtomicReference<String> lastContentType = new AtomicReference<>();
        private final AtomicReference<String> lastBody = new AtomicReference<>();
        private final AtomicReference<String> lastMethod = new AtomicReference<>();
        private final AtomicReference<String> lastQuery = new AtomicReference<>();
        private final HttpServer server;
        private final OSS client;

        private Fixture(String operation, int status, String code, boolean persistent) throws Exception {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", exchange -> {
                try (exchange) {
                    String method = exchange.getRequestMethod();
                    String query = exchange.getRequestURI().getRawQuery();
                    String kind = classify(method, query);
                    String requestBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                    lastMethod.set(method);
                    lastQuery.set(query);
                    lastBody.set(requestBody);
                    lastContentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
                    if (kind.equals("put")) {
                        forbidOverwrite.set("true".equals(exchange.getRequestHeaders()
                                .getFirst("x-oss-forbid-overwrite")) && requestBody.equals("payload"));
                    } else if (kind.equals("initiate-multipart") || kind.equals("complete-multipart")) {
                        forbidOverwrite.set("true".equals(exchange.getRequestHeaders()
                                .getFirst("x-oss-forbid-overwrite")));
                    }
                    boolean fault = (kind.equals(operation)
                            || (operation.equals("abort-missing") && kind.equals("abort-multipart")))
                            && (attempts.incrementAndGet() == 1 || persistent);
                    exchange.getResponseHeaders().set("x-oss-request-id", "fixture-request");
                    if (kind.equals("meta")) {
                        if (fault) {
                            live.set(false);
                            if (!code.equals("EMPTY")) {
                                String errXml = "<Error><Code>" + code + "</Code><Message>fixture</Message>"
                                        + "<RequestId>fixture-request</RequestId><HostId>fixture</HostId></Error>";
                                exchange.getResponseHeaders().set("x-oss-err",
                                        Base64.getEncoder().encodeToString(errXml.getBytes(StandardCharsets.UTF_8)));
                            }
                            exchange.sendResponseHeaders(status, -1);
                        } else {
                            exchange.getResponseHeaders().set("Content-Length", "12345");
                            exchange.getResponseHeaders().set("ETag", "\"fixture-etag\"");
                            exchange.sendResponseHeaders(200, -1);
                        }
                        return;
                    }
                    String body = successBody(kind);
                    if (fault) {
                        live.set(false);
                        body = code.equals("HTML") ? "<html>bad gateway</html>"
                                : "<Error><Code>" + code + "</Code><Message>fixture</Message>"
                                        + "<RequestId>fixture-request</RequestId><HostId>fixture</HostId></Error>";
                    }
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(fault ? status : 200, bytes.length);
                    exchange.getResponseBody().write(bytes);
                }
            });
            server.start();
            var configuration = new ClientBuilderConfiguration();
            configuration.setSignatureVersion(SignVersion.V4);
            AliyunToolPublicationObjectStore.configureClientRetries(configuration);
            configuration.setSLDEnabled(true);
            configuration.setConnectionTimeout(10_000);
            configuration.setSocketTimeout(10_000);
            try {
                client = OSSClientBuilder.create()
                        .endpoint("http://127.0.0.1:" + server.getAddress().getPort())
                        .region("cn-hangzhou")
                        .credentialsProvider(new DefaultCredentialProvider("fixture-id", "fixture-secret"))
                        .clientConfiguration(configuration)
                        .build();
            } catch (RuntimeException error) {
                server.stop(0);
                throw error;
            }
        }

        private static String classify(String method, String query) {
            if (method.equals("HEAD") && query != null && query.contains("objectMeta")) {
                return "meta";
            }
            if (method.equals("POST") && query != null && query.contains("uploads")) {
                return "initiate-multipart";
            }
            if (method.equals("POST") && query != null && query.contains("uploadId=")) {
                return "complete-multipart";
            }
            if (method.equals("DELETE") && query != null && query.contains("uploadId=")) {
                return "abort-multipart";
            }
            if (method.equals("PUT")) {
                return "put";
            }
            if (query != null && query.contains("versioning")) {
                return "versioning";
            }
            if (query != null && query.contains("acl")) {
                return "acl";
            }
            return "object";
        }

        private static String successBody(String kind) {
            return switch (kind) {
                case "versioning" -> "<VersioningConfiguration/>";
                case "acl" -> "<AccessControlPolicy><Owner><ID>fixture</ID></Owner>"
                        + "<AccessControlList><Grant>private</Grant></AccessControlList></AccessControlPolicy>";
                case "initiate-multipart" -> "<InitiateMultipartUploadResult>"
                        + "<Bucket>fixture-bucket</Bucket><Key>imports/session.jsonl</Key>"
                        + "<UploadId>upload-real-1</UploadId></InitiateMultipartUploadResult>";
                case "complete-multipart" -> "<CompleteMultipartUploadResult>"
                        + "<Location>http://127.0.0.1/fixture-bucket/imports/session.jsonl</Location>"
                        + "<Bucket>fixture-bucket</Bucket><Key>imports/session.jsonl</Key>"
                        + "<ETag>\"completed-etag\"</ETag></CompleteMultipartUploadResult>";
                case "abort-multipart" -> "";
                default -> "payload";
            };
        }

        private AliyunToolPublicationObjectStore objects() {
            return new AliyunToolPublicationObjectStore(client, "fixture-bucket");
        }

        @Override
        public void close() {
            client.shutdown();
            server.stop(0);
        }
    }
}
