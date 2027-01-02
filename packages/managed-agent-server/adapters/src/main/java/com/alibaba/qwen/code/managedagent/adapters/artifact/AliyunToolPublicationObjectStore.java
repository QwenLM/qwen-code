package com.alibaba.qwen.code.managedagent.adapters.artifact;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.ClientConfiguration;
import com.aliyun.oss.ClientException;
import com.aliyun.oss.HttpMethod;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSException;
import com.aliyun.oss.common.comm.RequestMessage;
import com.aliyun.oss.common.comm.ResponseMessage;
import com.aliyun.oss.common.comm.RetryStrategy;
import com.aliyun.oss.model.AbortMultipartUploadRequest;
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
import org.apache.commons.lang3.StringUtils;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/** Private OSS profile: immutable keys in a bucket that has never enabled versioning. */
public final class AliyunToolPublicationObjectStore implements ToolPublicationObjectStore {
    private static final Set<String> TRANSIENT_CLIENT_ERRORS = Set.of(
            "ConnectionTimeout", "SocketTimeout", "ConnectionRefused",
            "UnknownHost", "SocketException", "SslException");
    private static final Set<String> TRANSIENT_SERVICE_ERRORS = Set.of("InternalError", "ServiceUnavailable");
    private static final Set<String> NOT_FOUND_SERVICE_ERRORS = Set.of("NoSuchKey", "NoSuchUpload");
    private static final Set<String> INVALID_REQUEST_SERVICE_ERRORS = Set.of(
            "InvalidPart", "InvalidPartOrder", "EntityTooSmall");
    private final OSS client;
    private final String bucket;

    public static void configureClientRetries(ClientConfiguration configuration) {
        // A nonzero limit exposes the failed HTTP status to the strategy. The
        // strategy never retries; the guarded read loop owns every new request.
        configuration.setMaxErrorRetry(1);
        configuration.setRetryStrategy(new RetryStrategy() {
            @Override
            public boolean shouldRetry(Exception error, RequestMessage request,
                    ResponseMessage response, int retries) {
                if (error instanceof OSSException service && request != null && response != null
                        && (request.getMethod() == HttpMethod.GET || request.getMethod() == HttpMethod.HEAD)
                        && !"InvalidResponse".equals(service.getErrorCode())
                        && (response.getStatusCode() == 500 || response.getStatusCode() == 502
                                || response.getStatusCode() == 503)) {
                    throw new TransientReadException(service);
                }
                return false;
            }
        });
    }

    private static final class TransientReadException extends RuntimeException {
        private final OSSException original;

        private TransientReadException(OSSException original) {
            super(original);
            this.original = original;
        }
    }

    public AliyunToolPublicationObjectStore(OSS client, String bucket) {
        this.client = Objects.requireNonNull(client);
        this.bucket = Objects.requireNonNull(bucket);
        validateConfiguration();
        if (read(() -> client.getBucketAcl(bucket), () -> {}).getCannedACL() != CannedAccessControlList.Private) {
            throw new IllegalStateException("Tool publication bucket must be private");
        }
    }

    @Override
    public void validateConfiguration() {
        validateConfiguration(() -> {});
    }

    private void validateConfiguration(Runnable guard) {
        BucketVersioningConfiguration versioning = read(() -> client.getBucketVersioning(bucket), guard);
        String state = versioning == null ? null : versioning.getStatus();
        if (BucketVersioningConfiguration.ENABLED.equals(state)
                || BucketVersioningConfiguration.SUSPENDED.equals(state)) {
            throw new IllegalStateException("Tool publication bucket cannot enforce immutable objects");
        }
    }

    @Override
    public void putIfAbsent(String key, byte[] bytes) {
        put(key, new ByteArrayInputStream(bytes), bytes.length);
    }

    @Override
    public void putIfAbsent(String key, Path file) throws IOException {
        try (InputStream input = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            put(key, input, Files.size(file));
        }
    }

    private void put(String key, InputStream content, long length) {
        validateConfiguration();
        ObjectMetadata metadata = new ObjectMetadata();
        metadata.setContentLength(length);
        metadata.setHeader("x-oss-forbid-overwrite", "true");
        PutObjectRequest request = new PutObjectRequest(bucket, key, content);
        request.setMetadata(metadata);
        try {
            client.putObject(request);
        } catch (OSSException error) {
            if (!"FileAlreadyExists".equals(error.getErrorCode())) {
                throw storageFailure(error);
            }
        } catch (ClientException error) {
            throw storageFailure(error);
        }
    }

    @Override
    public URI presign(String key, String method, Instant expiresAt) {
        if (!"GET".equals(method) && !"PUT".equals(method)) {
            throw new IllegalArgumentException("Unsupported signed object method");
        }
        GeneratePresignedUrlRequest request = new GeneratePresignedUrlRequest(bucket, key, HttpMethod.valueOf(method));
        request.setExpiration(Date.from(expiresAt));
        if ("PUT".equals(method)) {
            request.setContentType("application/octet-stream");
        }
        return signUrl(request);
    }

    @Override
    public String initiateMultipartUpload(String key) {
        requireNonBlank(key, "Object key is required");
        validateConfiguration();
        ObjectMetadata metadata = new ObjectMetadata();
        metadata.setContentType("application/octet-stream");
        metadata.setHeader("x-oss-forbid-overwrite", "true");
        InitiateMultipartUploadRequest request = new InitiateMultipartUploadRequest(bucket, key, metadata);
        try {
            InitiateMultipartUploadResult result = client.initiateMultipartUpload(request);
            if (result == null || StringUtils.isBlank(result.getUploadId())) {
                throw new IllegalStateException("OSS returned no multipart upload id");
            }
            return result.getUploadId();
        } catch (OSSException | ClientException error) {
            throw storageFailure(error);
        }
    }

    @Override
    public URI presignPart(String key, String uploadId, int partNumber, Instant expiresAt) {
        requireNonBlank(key, "Object key is required");
        requireNonBlank(uploadId, "Multipart upload id is required");
        if (partNumber < 1 || partNumber > MAX_MULTIPART_PART_NUMBER) {
            throw new IllegalArgumentException(
                    "Multipart part number must be between 1 and " + MAX_MULTIPART_PART_NUMBER);
        }
        Objects.requireNonNull(expiresAt, "Presigned URL expiration is required");
        GeneratePresignedUrlRequest request = new GeneratePresignedUrlRequest(bucket, key, HttpMethod.PUT);
        request.setExpiration(Date.from(expiresAt));
        request.setContentType("application/octet-stream");
        request.addQueryParameter("uploadId", uploadId);
        request.addQueryParameter("partNumber", Integer.toString(partNumber));
        return signUrl(request);
    }

    @Override
    public void completeMultipartUpload(String key, String uploadId, List<CompletedPart> parts) {
        requireNonBlank(key, "Object key is required");
        requireNonBlank(uploadId, "Multipart upload id is required");
        if (parts == null || parts.isEmpty()) {
            throw new IllegalArgumentException("Multipart upload requires at least one part");
        }
        List<PartETag> partETags = new ArrayList<>(parts.size());
        Set<Integer> seenPartNumbers = new HashSet<>(parts.size());
        for (CompletedPart part : parts) {
            if (part == null) {
                throw new IllegalArgumentException("Multipart part must not be null");
            }
            if (!seenPartNumbers.add(part.partNumber())) {
                throw new IllegalArgumentException("Duplicate multipart part number: " + part.partNumber());
            }
            partETags.add(new PartETag(part.partNumber(), part.etag()));
        }
        partETags.sort(Comparator.comparingInt(PartETag::getPartNumber));
        validateConfiguration();
        CompleteMultipartUploadRequest request = new CompleteMultipartUploadRequest(bucket, key, uploadId, partETags);
        request.addHeader("x-oss-forbid-overwrite", "true");
        try {
            client.completeMultipartUpload(request);
        } catch (OSSException | ClientException error) {
            throw storageFailure(error);
        }
    }

    @Override
    public void abortMultipartUpload(String key, String uploadId) {
        requireNonBlank(key, "Object key is required");
        requireNonBlank(uploadId, "Multipart upload id is required");
        validateConfiguration();
        try {
            client.abortMultipartUpload(new AbortMultipartUploadRequest(bucket, key, uploadId));
        } catch (OSSException error) {
            if (!"NoSuchUpload".equals(error.getErrorCode())) {
                throw storageFailure(error);
            }
        } catch (ClientException error) {
            throw storageFailure(error);
        }
    }

    @Override
    public long objectSize(String key) {
        requireNonBlank(key, "Object key is required");
        SimplifiedObjectMeta meta = read(() -> client.getSimplifiedObjectMeta(bucket, key), () -> {});
        if (meta == null || meta.getSize() < 0) {
            throw new IllegalStateException("OSS returned invalid object metadata");
        }
        return meta.getSize();
    }

    private URI signUrl(GeneratePresignedUrlRequest request) {
        try {
            return client.generatePresignedUrl(request).toURI();
        } catch (ClientException error) {
            throw storageFailure(error);
        } catch (URISyntaxException error) {
            throw new IllegalStateException("OSS signed an invalid URL", error);
        }
    }

    private static void requireNonBlank(String value, String message) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalArgumentException(message);
        }
    }

    @Override
    public void deleteIfPresent(String key) {
        validateConfiguration();
        try {
            client.deleteObject(bucket, key);
        } catch (OSSException | ClientException error) {
            throw storageFailure(error);
        }
    }

    @Override
    public InputStream open(String key) {
        return open(key, () -> {});
    }

    // Reads rely on the caller's length and SHA-256 verification and fail closed on
    // mismatch; only put/delete re-probe versioning, where a bucket drifted after
    // construction would break forbid-overwrite or turn deletion into a delete marker.
    @Override
    public InputStream open(String key, Runnable guard) {
        return closingStream(read(() -> client.getObject(bucket, key), guard));
    }

    @Override
    public InputStream openRange(String key, long offset, long length, Runnable guard) {
        if (offset < 0 || length < 0) {
            throw new IllegalArgumentException("Invalid object range");
        }
        if (length == 0) {
            return new ByteArrayInputStream(new byte[0]);
        }
        return closingStream(read(() -> {
            GetObjectRequest request = new GetObjectRequest(bucket, key);
            request.setRange(offset, offset + length - 1);
            return client.getObject(request);
        }, guard));
    }

    private static InputStream closingStream(OSSObject object) {
        return new AbortOnEarlyCloseStream(object);
    }

    private static final class AbortOnEarlyCloseStream extends FilterInputStream {
        private final OSSObject object;
        private final AtomicBoolean closed = new AtomicBoolean();
        private volatile boolean eof;

        private AbortOnEarlyCloseStream(OSSObject object) {
            super(object.getObjectContent());
            this.object = object;
        }

        @Override
        public int read() throws IOException {
            int value = super.read();
            if (value == -1) {
                eof = true;
            }
            return value;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            int count = super.read(buffer, offset, length);
            if (count == -1) {
                eof = true;
            }
            return count;
        }

        @Override
        public void close() throws IOException {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            if (!eof) {
                try {
                    object.forcedClose();
                } catch (RuntimeException ignored) {
                    // Fall back to ordinary close when the OSSObject has no underlying HTTP response.
                }
            }
            object.close();
        }
    }

    private <T> T read(Supplier<T> request, Runnable guard) {
        for (int retries = 0; ; retries++) {
            guard.run();
            try {
                return request.get();
            } catch (TransientReadException error) {
                if (retries >= ClientConfiguration.DEFAULT_MAX_RETRIES) {
                    throw storageFailure(error.original);
                }
            } catch (OSSException error) {
                if (retries >= ClientConfiguration.DEFAULT_MAX_RETRIES
                        || error.getErrorCode() == null
                        || !TRANSIENT_SERVICE_ERRORS.contains(error.getErrorCode())) {
                    throw storageFailure(error);
                }
            } catch (ClientException error) {
                if (retries >= ClientConfiguration.DEFAULT_MAX_RETRIES
                        || error.getErrorCode() == null
                        || !TRANSIENT_CLIENT_ERRORS.contains(error.getErrorCode())) {
                    throw storageFailure(error);
                }
            }
            try {
                Thread.sleep(100L << retries);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Publication read retry interrupted", error);
            }
        }
    }

    private static ToolPublicationStorageException storageFailure(RuntimeException error) {
        var reason = ToolPublicationStorageException.Reason.FAILURE;
        if (error instanceof OSSException service) {
            String code = service.getErrorCode();
            if ("AccessDenied".equals(code) || "AccessForbidden".equals(code)) {
                reason = ToolPublicationStorageException.Reason.ACCESS_DENIED;
            } else if (code != null && NOT_FOUND_SERVICE_ERRORS.contains(code)) {
                reason = ToolPublicationStorageException.Reason.NOT_FOUND;
            } else if (code != null && INVALID_REQUEST_SERVICE_ERRORS.contains(code)) {
                reason = ToolPublicationStorageException.Reason.INVALID_REQUEST;
            }
        }
        return new ToolPublicationStorageException(reason, error);
    }
}
