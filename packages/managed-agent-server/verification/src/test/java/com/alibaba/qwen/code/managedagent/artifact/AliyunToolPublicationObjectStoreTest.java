package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.ClientErrorCode;
import com.aliyun.oss.ClientException;
import com.aliyun.oss.HttpMethod;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSException;
import com.aliyun.oss.model.AbortMultipartUploadRequest;
import com.aliyun.oss.model.AccessControlList;
import com.aliyun.oss.model.BucketVersioningConfiguration;
import com.aliyun.oss.model.CannedAccessControlList;
import com.aliyun.oss.model.CompleteMultipartUploadRequest;
import com.aliyun.oss.model.GeneratePresignedUrlRequest;
import com.aliyun.oss.model.GetObjectRequest;
import com.aliyun.oss.model.InitiateMultipartUploadRequest;
import com.aliyun.oss.model.InitiateMultipartUploadResult;
import com.aliyun.oss.model.OSSObject;
import com.aliyun.oss.model.ObjectMetadata;
import com.aliyun.oss.model.PartETag;
import com.aliyun.oss.model.PutObjectRequest;
import com.aliyun.oss.model.SimplifiedObjectMeta;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.groups.Tuple.tuple;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class AliyunToolPublicationObjectStoreTest {
    private final OSS client = mock(OSS.class);

    private AliyunToolPublicationObjectStore store() {
        var acl = new AccessControlList();
        acl.setCannedACL(CannedAccessControlList.Private);
        when(client.getBucketAcl("private-bucket")).thenReturn(acl);
        return new AliyunToolPublicationObjectStore(client, "private-bucket");
    }

    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void deletionRejectsVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        assertThatThrownBy(() -> objects.deleteIfPresent("exact/key"))
                .isInstanceOf(IllegalStateException.class);
        verify(client, never()).deleteObject("private-bucket", "exact/key");
    }

    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void putRejectsVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        assertThatThrownBy(() -> objects.putIfAbsent("exact/key", new byte[] {1}))
                .isInstanceOf(IllegalStateException.class);
        // Cover the sibling stream and File overloads too: a refactor could write
        // through putObject(bucket, key, stream|file[, metadata]) instead of
        // PutObjectRequest, and never() on one overload alone would let that write
        // slip through. The URL overloads take a presigned URL this class never holds.
        verify(client, never()).putObject(any(PutObjectRequest.class));
        verify(client, never()).putObject(anyString(), anyString(), any(InputStream.class));
        verify(client, never()).putObject(anyString(), anyString(), any(InputStream.class), any(ObjectMetadata.class));
        verify(client, never()).putObject(anyString(), anyString(), any(File.class));
        verify(client, never()).putObject(anyString(), anyString(), any(File.class), any(ObjectMetadata.class));
    }

    @Test
    void aSignedLinkNamesTheKeyMethodAndExpiryAndAWriteBindsItsContentType() throws Exception {
        var objects = store();
        var request = ArgumentCaptor.forClass(GeneratePresignedUrlRequest.class);
        when(client.generatePresignedUrl(request.capture()))
                .thenReturn(new URL("https://private-bucket.oss.example/extension-preparation/r/source?x-oss-signature=s"));
        Instant expiresAt = Instant.parse("2026-12-01T00:11:00Z");

        assertThat(objects.presign("extension-preparation/r/source", "GET", expiresAt))
                .hasToString("https://private-bucket.oss.example/extension-preparation/r/source?x-oss-signature=s");
        objects.presign("extension-preparation/r/package.tar.gz", "PUT", expiresAt);

        assertThat(request.getAllValues()).satisfiesExactly(read -> {
            assertThat(read.getBucketName()).isEqualTo("private-bucket");
            assertThat(read.getKey()).isEqualTo("extension-preparation/r/source");
            assertThat(read.getMethod()).isEqualTo(HttpMethod.GET);
            assertThat(read.getExpiration()).isEqualTo(Date.from(expiresAt));
            assertThat(read.getContentType()).isNull();
        }, write -> {
            assertThat(write.getKey()).isEqualTo("extension-preparation/r/package.tar.gz");
            assertThat(write.getMethod()).isEqualTo(HttpMethod.PUT);
            assertThat(write.getContentType()).isEqualTo("application/octet-stream");
        });
        assertThatThrownBy(() -> objects.presign("k", "DELETE", expiresAt))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void aFileIsStreamedWithItsLengthAndNeverOverwrites(@TempDir Path directory) throws IOException {
        var objects = store();
        Path file = Files.write(directory.resolve("source"), new byte[] {1, 2, 3});
        var request = ArgumentCaptor.forClass(PutObjectRequest.class);

        objects.putIfAbsent("extension-preparation/r/source", file);

        verify(client).putObject(request.capture());
        assertThat(request.getValue().getKey()).isEqualTo("extension-preparation/r/source");
        assertThat(request.getValue().getMetadata().getContentLength()).isEqualTo(3);
        assertThat(request.getValue().getMetadata().getRawMetadata()).containsEntry("x-oss-forbid-overwrite", "true");
    }

    @Test
    void openRangeRequestsTheExactRangeWithoutAVersioningProbe() throws IOException {
        var objects = store();
        // The constructor itself probes versioning once; only the range read is under test.
        clearInvocations(client);
        var object = new OSSObject();
        object.setObjectContent(new ByteArrayInputStream(new byte[] {1, 2, 3}));
        when(client.getObject(any(GetObjectRequest.class))).thenReturn(object);
        // offset 2, length 3 keeps the inclusive end (offset + length - 1 == 4) distinct
        // from length (3), so setRange(offset, length) cannot pose as the correct mapping;
        // the non-zero offset also excludes setRange(0, length - 1).
        try (var input = objects.openRange("exact/key", 2, 3, () -> {})) {
            assertThat(input.readAllBytes()).containsExactly(1, 2, 3);
        }
        var request = ArgumentCaptor.forClass(GetObjectRequest.class);
        verify(client).getObject(request.capture());
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("exact/key");
        assertThat(request.getValue().getRange()).containsExactly(2L, 4L);
        verify(client, never()).getBucketVersioning("private-bucket");
    }

    @Test
    void openRangeRetriesTransientReadsAndRerunsTheGuard() throws IOException {
        var objects = store();
        clearInvocations(client);
        var checks = new AtomicInteger();
        var object = new OSSObject();
        object.setObjectContent(new ByteArrayInputStream(new byte[] {1, 2, 3}));
        when(client.getObject(any(GetObjectRequest.class)))
                .thenThrow(new OSSException("fixture", "InternalError", "request", "host", "bucket", "key", "resource"))
                .thenReturn(object);
        try (var input = objects.openRange("exact/key", 2, 3, checks::incrementAndGet)) {
            assertThat(input.readAllBytes()).containsExactly(1, 2, 3);
        }
        // Two guard runs: one before each getObject attempt. The range read retries
        // through read(...) and, like open, never re-probes versioning.
        assertThat(checks.get()).isEqualTo(2);
        verify(client, times(2)).getObject(any(GetObjectRequest.class));
        verify(client, never()).getBucketVersioning("private-bucket");
    }

    @Test
    void unversionedDeletionUsesTheExactBucketAndKey() {
        store().deleteIfPresent("exact/key");
        verify(client).deleteObject("private-bucket", "exact/key");
    }

    @Test
    void deletionPreservesStorageFailures() {
        var objects = store();
        var denied = new OSSException("denied");
        doThrow(denied).when(client).deleteObject("private-bucket", "exact/key");
        assertThatThrownBy(() -> objects.deleteIfPresent("exact/key"))
                .isInstanceOf(ToolPublicationStorageException.class).hasCause(denied);
    }

    @Test
    void closingOpenStreamBeforeEofCallsForcedClose() throws IOException {
        var objects = store();
        var ossObject = mock(OSSObject.class);
        when(ossObject.getObjectContent()).thenReturn(new ByteArrayInputStream(new byte[] {1, 2, 3, 4}));
        when(client.getObject("private-bucket", "exact/key")).thenReturn(ossObject);
        try (var input = objects.open("exact/key")) {
            assertThat(input.read()).isEqualTo(1);
        }
        verify(ossObject).forcedClose();
    }

    @Test
    void defaultMultipartAndObjectSizeMethodsAreUnsupportedAndCompletedPartValidatesArguments() {
        ToolPublicationObjectStore minimal = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String key, byte[] bytes) { }

            @Override
            public InputStream open(String key) {
                return InputStream.nullInputStream();
            }

            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                return InputStream.nullInputStream();
            }

            @Override
            public void validateConfiguration() { }
        };
        Instant expiresAt = Instant.parse("2026-12-01T00:11:00Z");
        var part = new ToolPublicationObjectStore.CompletedPart(1, "\"etag-1\"");
        assertThatThrownBy(() -> minimal.initiateMultipartUpload("k"))
                .isInstanceOf(UnsupportedOperationException.class);
        assertThatThrownBy(() -> minimal.presignPart("k", "upload-1", 1, expiresAt))
                .isInstanceOf(UnsupportedOperationException.class);
        assertThatThrownBy(() -> minimal.completeMultipartUpload("k", "upload-1", List.of(part)))
                .isInstanceOf(UnsupportedOperationException.class);
        assertThatThrownBy(() -> minimal.abortMultipartUpload("k", "upload-1"))
                .isInstanceOf(UnsupportedOperationException.class);
        assertThatThrownBy(() -> minimal.objectSize("k"))
                .isInstanceOf(UnsupportedOperationException.class);

        assertThatThrownBy(() -> new ToolPublicationObjectStore.CompletedPart(0, "etag"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPublicationObjectStore.CompletedPart(10_001, "etag"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPublicationObjectStore.CompletedPart(1, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPublicationObjectStore.CompletedPart(1, "  "))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(new ToolPublicationObjectStore.CompletedPart(10_000, "\"etag\"").partNumber())
                .isEqualTo(10_000);
    }

    @Test
    void initiateMultipartUploadSetsContentTypeAndForbidOverwrite() {
        var objects = store();
        var result = new InitiateMultipartUploadResult();
        result.setUploadId("upload-123");
        var request = ArgumentCaptor.forClass(InitiateMultipartUploadRequest.class);
        when(client.initiateMultipartUpload(request.capture())).thenReturn(result);

        assertThat(objects.initiateMultipartUpload("session-imports/t1/imp1/file.jsonl")).isEqualTo("upload-123");
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("session-imports/t1/imp1/file.jsonl");
        assertThat(request.getValue().getObjectMetadata().getContentType()).isEqualTo("application/octet-stream");
        assertThat(request.getValue().getObjectMetadata().getRawMetadata())
                .containsEntry("x-oss-forbid-overwrite", "true");
    }

    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void initiateMultipartUploadRejectsVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        assertThatThrownBy(() -> objects.initiateMultipartUpload("exact/key"))
                .isInstanceOf(IllegalStateException.class);
        verify(client, never()).initiateMultipartUpload(any(InitiateMultipartUploadRequest.class));
    }

    @Test
    void initiateMultipartUploadValidatesKeyResultAndStorageFailures() {
        var objects = store();
        clearInvocations(client);
        assertThatThrownBy(() -> objects.initiateMultipartUpload("  "))
                .isInstanceOf(IllegalArgumentException.class);
        verify(client, never()).getBucketVersioning("private-bucket");

        when(client.initiateMultipartUpload(any(InitiateMultipartUploadRequest.class)))
                .thenReturn(new InitiateMultipartUploadResult());
        assertThatThrownBy(() -> objects.initiateMultipartUpload("exact/key"))
                .isInstanceOf(IllegalStateException.class);

        var denied = new OSSException("denied", "AccessDenied", "req", "host", "private-bucket", "exact/key", "res");
        when(client.initiateMultipartUpload(any(InitiateMultipartUploadRequest.class))).thenThrow(denied);
        assertThatThrownBy(() -> objects.initiateMultipartUpload("exact/key"))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.ACCESS_DENIED))
                .hasCause(denied);

        var clientFailure = new ClientException("broken", ClientErrorCode.SOCKET_TIMEOUT, "req");
        when(client.initiateMultipartUpload(any(InitiateMultipartUploadRequest.class))).thenThrow(clientFailure);
        assertThatThrownBy(() -> objects.initiateMultipartUpload("exact/key"))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.FAILURE))
                .hasCause(clientFailure);
    }

    @Test
    void presignPartBindsPutMethodContentTypeAndPartQueryParametersWithoutVersioningProbe() throws Exception {
        var objects = store();
        clearInvocations(client);
        var request = ArgumentCaptor.forClass(GeneratePresignedUrlRequest.class);
        when(client.generatePresignedUrl(request.capture()))
                .thenReturn(new URL("https://private-bucket.oss.example/exact/key?uploadId=u1&partNumber=7"));
        Instant expiresAt = Instant.parse("2026-12-01T00:15:00Z");

        assertThat(objects.presignPart("exact/key", "u1", 7, expiresAt))
                .hasToString("https://private-bucket.oss.example/exact/key?uploadId=u1&partNumber=7");
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("exact/key");
        assertThat(request.getValue().getMethod()).isEqualTo(HttpMethod.PUT);
        assertThat(request.getValue().getExpiration()).isEqualTo(Date.from(expiresAt));
        assertThat(request.getValue().getContentType()).isEqualTo("application/octet-stream");
        assertThat(request.getValue().getQueryParameter())
                .containsEntry("uploadId", "u1")
                .containsEntry("partNumber", "7");
        verify(client, never()).getBucketVersioning("private-bucket");

        assertThatThrownBy(() -> objects.presignPart(" ", "u1", 1, expiresAt))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.presignPart("exact/key", " ", 1, expiresAt))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.presignPart("exact/key", "u1", 0, expiresAt))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.presignPart("exact/key", "u1", 10_001, expiresAt))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.presignPart("exact/key", "u1", 1, null))
                .isInstanceOf(NullPointerException.class);

        var failure = new ClientException("signing failed");
        when(client.generatePresignedUrl(any(GeneratePresignedUrlRequest.class))).thenThrow(failure);
        assertThatThrownBy(() -> objects.presignPart("exact/key", "u1", 1, expiresAt))
                .isInstanceOf(ToolPublicationStorageException.class)
                .hasCause(failure);
    }

    @Test
    void completeMultipartUploadSortsPartsSetsForbidOverwriteAndValidatesInputs() {
        var objects = store();
        var request = ArgumentCaptor.forClass(CompleteMultipartUploadRequest.class);
        List<ToolPublicationObjectStore.CompletedPart> unsorted = List.of(
                new ToolPublicationObjectStore.CompletedPart(3, "\"e3\""),
                new ToolPublicationObjectStore.CompletedPart(1, "\"e1\""),
                new ToolPublicationObjectStore.CompletedPart(2, "\"e2\""));

        objects.completeMultipartUpload("exact/key", "u1", unsorted);

        verify(client).completeMultipartUpload(request.capture());
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("exact/key");
        assertThat(request.getValue().getUploadId()).isEqualTo("u1");
        assertThat(request.getValue().getHeaders()).containsEntry("x-oss-forbid-overwrite", "true");
        assertThat(request.getValue().getPartETags())
                .extracting(PartETag::getPartNumber, PartETag::getETag)
                .containsExactly(
                        tuple(1, "\"e1\""),
                        tuple(2, "\"e2\""),
                        tuple(3, "\"e3\""));
        assertThat(unsorted).extracting(ToolPublicationObjectStore.CompletedPart::partNumber).containsExactly(3, 1, 2);

        clearInvocations(client);
        var part1 = new ToolPublicationObjectStore.CompletedPart(1, "\"e1\"");
        assertThatThrownBy(() -> objects.completeMultipartUpload(" ", "u1", List.of(part1)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", " ", List.of(part1)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of()))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", Arrays.asList(part1, null)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of(
                new ToolPublicationObjectStore.CompletedPart(2, "\"a\""),
                new ToolPublicationObjectStore.CompletedPart(2, "\"b\""))))
                .isInstanceOf(IllegalArgumentException.class);
        verify(client, never()).getBucketVersioning("private-bucket");

        var conflict = new OSSException("exists", "FileAlreadyExists", "req", "host", "private-bucket", "exact/key", "r");
        when(client.completeMultipartUpload(any(CompleteMultipartUploadRequest.class))).thenThrow(conflict);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of(part1)))
                .isInstanceOf(ToolPublicationStorageException.class)
                .hasCause(conflict);
    }

    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void completeAndAbortMultipartUploadRejectVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        var part1 = new ToolPublicationObjectStore.CompletedPart(1, "\"e1\"");
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of(part1)))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> objects.abortMultipartUpload("exact/key", "u1"))
                .isInstanceOf(IllegalStateException.class);
        verify(client, never()).completeMultipartUpload(any(CompleteMultipartUploadRequest.class));
        verify(client, never()).abortMultipartUpload(any(AbortMultipartUploadRequest.class));
    }

    @Test
    void abortMultipartUploadIgnoresNoSuchUploadAndWrapsOtherFailures() {
        var objects = store();
        var request = ArgumentCaptor.forClass(AbortMultipartUploadRequest.class);
        objects.abortMultipartUpload("exact/key", "u1");
        verify(client).abortMultipartUpload(request.capture());
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("exact/key");
        assertThat(request.getValue().getUploadId()).isEqualTo("u1");

        var missing = new OSSException("gone", "NoSuchUpload", "req", "host", "private-bucket", "exact/key", "res");
        doThrow(missing).when(client).abortMultipartUpload(any(AbortMultipartUploadRequest.class));
        objects.abortMultipartUpload("exact/key", "u1");

        var denied = new OSSException("denied", "AccessDenied", "req", "host", "private-bucket", "exact/key", "res");
        doThrow(denied).when(client).abortMultipartUpload(any(AbortMultipartUploadRequest.class));
        assertThatThrownBy(() -> objects.abortMultipartUpload("exact/key", "u1"))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.ACCESS_DENIED))
                .hasCause(denied);

        clearInvocations(client);
        assertThatThrownBy(() -> objects.abortMultipartUpload(" ", "u1"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> objects.abortMultipartUpload("exact/key", " "))
                .isInstanceOf(IllegalArgumentException.class);
        verify(client, never()).getBucketVersioning("private-bucket");
    }

    @Test
    void objectSizeQueriesSimplifiedMetaWithTransientRetriesAndNoVersioningProbe() {
        var objects = store();
        clearInvocations(client);
        var meta = new SimplifiedObjectMeta();
        meta.setSize(1_073_741_824L);
        when(client.getSimplifiedObjectMeta("private-bucket", "exact/key"))
                .thenThrow(new OSSException("busy", "InternalError", "req", "host", "private-bucket", "exact/key", "r"))
                .thenReturn(meta);

        assertThat(objects.objectSize("exact/key")).isEqualTo(1_073_741_824L);
        verify(client, times(2)).getSimplifiedObjectMeta("private-bucket", "exact/key");
        verify(client, never()).getBucketVersioning("private-bucket");

        var empty = new SimplifiedObjectMeta();
        empty.setSize(0L);
        when(client.getSimplifiedObjectMeta("private-bucket", "empty/key")).thenReturn(empty);
        assertThat(objects.objectSize("empty/key")).isZero();

        when(client.getSimplifiedObjectMeta("private-bucket", "null/key")).thenReturn(null);
        assertThatThrownBy(() -> objects.objectSize("null/key"))
                .isInstanceOf(IllegalStateException.class);

        var negative = new SimplifiedObjectMeta();
        negative.setSize(-1L);
        when(client.getSimplifiedObjectMeta("private-bucket", "neg/key")).thenReturn(negative);
        assertThatThrownBy(() -> objects.objectSize("neg/key"))
                .isInstanceOf(IllegalStateException.class);

        var forbidden = new OSSException("denied", "AccessForbidden", "req", "host", "private-bucket", "k", "r");
        when(client.getSimplifiedObjectMeta("private-bucket", "forbidden/key")).thenThrow(forbidden);
        assertThatThrownBy(() -> objects.objectSize("forbidden/key"))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.ACCESS_DENIED))
                .hasCause(forbidden);
        verify(client, times(1)).getSimplifiedObjectMeta("private-bucket", "forbidden/key");

        var missing = new OSSException("missing", "NoSuchKey", "req", "host", "private-bucket", "k", "r");
        when(client.getSimplifiedObjectMeta("private-bucket", "missing/key")).thenThrow(missing);
        assertThatThrownBy(() -> objects.objectSize("missing/key"))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND))
                .hasCause(missing);
        verify(client, times(1)).getSimplifiedObjectMeta("private-bucket", "missing/key");

        var missingUpload = new OSSException("gone", "NoSuchUpload", "req", "host", "private-bucket", "k", "r");
        var part1 = new ToolPublicationObjectStore.CompletedPart(1, "\"e1\"");
        when(client.completeMultipartUpload(any(CompleteMultipartUploadRequest.class))).thenThrow(missingUpload);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of(part1)))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.NOT_FOUND))
                .hasCause(missingUpload);

        var badPart = new OSSException("bad part", "InvalidPart", "req", "host", "private-bucket", "k", "r");
        when(client.completeMultipartUpload(any(CompleteMultipartUploadRequest.class))).thenThrow(badPart);
        assertThatThrownBy(() -> objects.completeMultipartUpload("exact/key", "u1", List.of(part1)))
                .isInstanceOfSatisfying(ToolPublicationStorageException.class, error -> assertThat(error.getReason())
                        .isEqualTo(ToolPublicationStorageException.Reason.INVALID_REQUEST))
                .hasCause(badPart);

        assertThatThrownBy(() -> objects.objectSize(" "))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
