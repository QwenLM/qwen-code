package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.CreateDeliverableRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalDeliverableItem;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalRecordDeliverablesRequest;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.InternalRecordDeliverablesResponse;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableArtifact;
import com.alibaba.qwen.code.managedagent.model.DeliverableApiModels.PublicDeliverableTurnAttribution;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.AttachContentCommand;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.AttachContentOutcome;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.ContentProvenance;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.DeliverablePage;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.DeliverableRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.InternalRecordResult;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.TurnAttributionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.UpsertCommand;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.UpsertResult;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.WriterAuthorization;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Semaphore;

@Service
public class ManagedDeliverableService {
    public static final long DEFAULT_MAX_CONTENT_BYTES = 32L * 1024 * 1024;
    public static final String DEFAULT_OSS_KEY_PREFIX = "managed-deliverables/";
    private static final int DEFAULT_MAX_CONCURRENT_READS = 4;
    private static final int DEFAULT_MAX_CONCURRENT_UPLOADS = 8;
    private static final int INLINE_UPLOAD_MAX_BYTES = 512 * 1024;
    private static final Duration DEFAULT_READ_TIMEOUT = Duration.ofMinutes(2);
    private static final Duration DEFAULT_READ_REVALIDATION = Duration.ofSeconds(5);
    private static final int STREAM_BUFFER_BYTES = 64 * 1024;
    private static final Logger LOG = LoggerFactory.getLogger(
            ManagedDeliverableService.class);

    private final ManagedAgentService sessions;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedDeliverableStore store;
    private final ManagedSessionStore internalSessions;
    private final ToolPublicationObjectStore objects;
    private final ObjectMapper objectMapper;
    private final long maxContentBytes;
    private final String ossKeyPrefix;
    private final Duration readTimeout;
    private final Duration readRevalidationInterval;
    private final Semaphore readers;
    private final Semaphore uploads = new Semaphore(DEFAULT_MAX_CONCURRENT_UPLOADS);

    @Autowired
    public ManagedDeliverableService(
            ManagedAgentService sessions,
            ManagedWorkspaceRegistry workspaces,
            ManagedDeliverableStore store,
            ObjectProvider<ManagedSessionStore> internalSessions,
            ObjectProvider<ToolPublicationObjectStore> objects,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper) {
        this(sessions, workspaces, store, internalSessions.getIfAvailable(),
                objects.getIfAvailable(), settings, objectMapper);
    }

    public ManagedDeliverableService(
            ManagedAgentService sessions,
            ManagedWorkspaceRegistry workspaces,
            ManagedDeliverableStore store,
            ManagedSessionStore internalSessions,
            ToolPublicationObjectStore objects,
            ManagedAgentSettings settings,
            ObjectMapper objectMapper) {
        this.sessions = sessions;
        this.workspaces = workspaces;
        this.store = store;
        this.internalSessions = internalSessions;
        this.objects = objects;
        this.objectMapper = objectMapper;
        ManagedAgentSettings.Deliverables config = settings == null
                ? null : settings.getDeliverables();
        if (config != null) {
            if (config.getMaxContentBytes() < 1) {
                throw new IllegalArgumentException(
                        "Deliverable maxContentBytes must be positive");
            }
            if (config.getMaxConcurrentReads() < 1
                    || config.getReadTimeout() == null
                    || config.getReadTimeout().isNegative()
                    || config.getReadTimeout().isZero()
                    || config.getReadRevalidationInterval() == null
                    || config.getReadRevalidationInterval().isNegative()) {
                throw new IllegalArgumentException(
                        "Deliverable reader limits must be valid");
            }
            String rawPrefix = config.getOssKeyPrefix();
            if (StringUtils.isBlank(rawPrefix) || rawPrefix.startsWith("/")
                    || rawPrefix.contains("..")
                    || rawPrefix.indexOf('\\') >= 0) {
                throw new IllegalArgumentException(
                        "Deliverable ossKeyPrefix must be a safe relative prefix");
            }
            String trimmedPrefix = rawPrefix.trim();
            this.maxContentBytes = config.getMaxContentBytes();
            this.ossKeyPrefix = trimmedPrefix.endsWith("/")
                    ? trimmedPrefix : trimmedPrefix + "/";
            this.readTimeout = config.getReadTimeout();
            this.readRevalidationInterval = config.getReadRevalidationInterval();
            this.readers = new Semaphore(config.getMaxConcurrentReads());
        } else {
            this.maxContentBytes = DEFAULT_MAX_CONTENT_BYTES;
            this.ossKeyPrefix = DEFAULT_OSS_KEY_PREFIX;
            this.readTimeout = DEFAULT_READ_TIMEOUT;
            this.readRevalidationInterval = DEFAULT_READ_REVALIDATION;
            this.readers = new Semaphore(DEFAULT_MAX_CONCURRENT_READS);
        }
    }

    public WebShellPage<PublicDeliverableArtifact> list(TenantContext tenant,
            String sessionId, String turnId, List<String> turnIds,
            boolean includeRemoved, String cursor, int limit) {
        requireReadableSession(tenant, sessionId);
        if (limit < 1 || limit > 100) {
            throw badRequest("invalid_limit", "Limit must be between 1 and 100.");
        }
        List<String> normalizedTurnIds = DeliverableValidation
                .normalizeTurnIdFilter(turnId, turnIds);
        String filterDigest = DeliverableValidation.filterDigest(
                normalizedTurnIds, includeRemoved);
        Long beforeUpdatedAt = null;
        String beforeId = null;
        if (StringUtils.isNotBlank(cursor)) {
            DecodedCursor decoded = decodeCursor(cursor, tenant.tenantId(),
                    sessionId, filterDigest);
            beforeUpdatedAt = decoded.updatedAt();
            beforeId = decoded.deliverableId();
        }
        DeliverablePage page = store.listDeliverables(tenant.tenantId(),
                sessionId, normalizedTurnIds, includeRemoved,
                beforeUpdatedAt, beforeId, limit);
        String nextCursor = null;
        if (page.hasMore() && !page.deliverables().isEmpty()) {
            DeliverableRecord last = page.deliverables().getLast();
            nextCursor = encodeCursor(tenant.tenantId(), sessionId,
                    last.updatedAt(), last.deliverableId(), filterDigest);
        }
        List<PublicDeliverableArtifact> items = page.deliverables().stream()
                .map(this::toPublic).toList();
        return new WebShellPage<>(items, nextCursor, page.hasMore());
    }

    public PublicDeliverableArtifact get(TenantContext tenant, String sessionId,
            String deliverableId) {
        requireReadableSession(tenant, sessionId);
        String id = DeliverableValidation.validateDeliverableId(deliverableId);
        DeliverableRecord record = store.findDeliverable(tenant.tenantId(),
                        sessionId, id)
                .orElseThrow(ManagedDeliverableService::notFound);
        return toPublic(record);
    }

    public PublicDeliverableArtifact create(TenantContext tenant,
            String sessionId, CreateDeliverableRequest request) {
        requireOperableSession(tenant, sessionId);
        if (request == null) {
            throw badRequest("invalid_deliverable", "Request body is required.");
        }
        String turnId = DeliverableValidation.validateOptionalTurnId(
                request.turnId());
        if (turnId != null && !store.turnExists(tenant.tenantId(), sessionId,
                turnId)) {
            throw new ManagedAgentException(404, "turn_not_found",
                    "The referenced Turn was not found in this Session.");
        }
        UpsertCommand command = DeliverableValidation.validateUpsert(
                request.title(), request.kind(), request.storage(), "client",
                "none", request.description(), request.workspacePath(),
                request.managedId(), request.url(), request.mimeType(),
                request.sizeBytes(), request.metadata(), request.toolName(),
                request.toolCallId(), request.hookEventName(), false,
                objectMapper);
        List<UpsertResult> results = store.recordBatch(tenant.tenantId(),
                sessionId, turnId, List.of(command));
        cleanupObsoleteObjects(results);
        if (results.isEmpty()) {
            throw notFound();
        }
        return toPublic(results.getFirst().deliverable());
    }

    public PublicDeliverableArtifact delete(TenantContext tenant,
            String sessionId, String deliverableId, String rawTurnId) {
        requireOperableSession(tenant, sessionId);
        String id = DeliverableValidation.validateDeliverableId(deliverableId);
        String turnId = DeliverableValidation.validateOptionalTurnId(rawTurnId);
        if (turnId != null && !store.turnExists(tenant.tenantId(), sessionId,
                turnId)) {
            throw new ManagedAgentException(404, "turn_not_found",
                    "The referenced Turn was not found in this Session.");
        }
        DeliverableRecord removed = store.removeDeliverable(tenant.tenantId(),
                        sessionId, id, turnId, "client")
                .orElseThrow(ManagedDeliverableService::notFound);
        return toPublic(removed);
    }

    public void content(TenantContext tenant, String sessionId,
            String deliverableId, Long revision, String range,
            String ifMatch, String ifRange, HttpServletResponse response)
            throws IOException {
        boolean acquired = false;
        long sent = 0;
        String outcome = "denied";
        try {
            requireDownloadableSession(tenant, sessionId);
            String id = DeliverableValidation.validateDeliverableId(deliverableId);
            DeliverableRecord record = store.findDeliverableMetadata(tenant.tenantId(),
                            sessionId, id)
                    .orElseThrow(ManagedDeliverableService::notFound);
            if ("removed".equals(record.status())) {
                throw notFound();
            }
            if (revision != null) {
                if (revision < 1) {
                    throw badRequest("invalid_revision",
                            "revision must be positive.");
                }
                if (revision != record.revision()) {
                    throw notFound();
                }
            }
            if (!"available".equals(record.contentStatus())
                    || record.objectKey() == null || record.sha256() == null
                    || record.sizeBytes() == null) {
                throw new ManagedAgentException(404,
                        "deliverable_content_not_found",
                        "Deliverable content is not stored in object storage.");
            }
            if (objects == null) {
                throw unavailable();
            }
            outcome = "rejected";
            String etag = "\"" + record.sha256() + "\"";
            if (ifMatch != null && !ManagedArtifactService.matches(ifMatch, etag)) {
                throw new ManagedAgentException(412,
                        "deliverable_revision_mismatch",
                        "The deliverable validator does not match.");
            }
            if (ifRange != null && !etag.equals(ifRange.trim())) {
                range = null;
            }
            long size = record.sizeBytes();
            ManagedArtifactService.Selection selection;
            try {
                selection = ManagedArtifactService.select(range, size);
            } catch (ManagedAgentException error) {
                if (error.getStatus() == 416) {
                    response.setHeader("Content-Range", "bytes */" + size);
                }
                throw error;
            }
            if (!readers.tryAcquire()) {
                response.setHeader("Retry-After", "1");
                throw new ManagedAgentException(429, "deliverable_read_limit",
                        "The deliverable reader limit has been reached.");
            }
            acquired = true;
            outcome = "interrupted";
            long started = System.nanoTime();
            long timeoutNanos = readTimeout.toNanos();
            long revalidationNanos = readRevalidationInterval.toNanos();
            boolean[] accessChecked = {false};
            long[] lastAccessCheck = {0L};
            Runnable guard = () -> {
                long now = System.nanoTime();
                if (now - started > timeoutNanos) {
                    throw unavailable();
                }
                if (!accessChecked[0] || now - lastAccessCheck[0] >= revalidationNanos) {
                    requireDownloadableSession(tenant, sessionId);
                    lastAccessCheck[0] = now;
                    accessChecked[0] = true;
                }
            };
            try {
                if (selection.partial()) {
                    long expected = selection.length();
                    try (InputStream input = objects.openRange(record.objectKey(),
                            selection.offset(), expected, guard)) {
                        byte[] buffer = new byte[STREAM_BUFFER_BYTES];
                        int initialTarget = (int) Math.min(buffer.length, expected);
                        int firstRead = readUpTo(input, buffer, initialTarget);
                        if (firstRead <= 0
                                || (expected <= buffer.length && firstRead != expected)) {
                            throw unavailable();
                        }
                        if (expected <= buffer.length && input.read() != -1) {
                            throw unavailable();
                        }
                        guard.run();
                        writeContentHeaders(response, record, etag, selection, size);
                        if (expected > buffer.length) {
                            response.flushBuffer();
                        }
                        OutputStream output = response.getOutputStream();
                        output.write(buffer, 0, firstRead);
                        sent = firstRead;
                        while (sent < expected) {
                            int toRead = (int) Math.min(buffer.length,
                                    expected - sent);
                            int count = input.read(buffer, 0, toRead);
                            if (count == -1) {
                                throw new IOException(
                                        "Deliverable range stream truncated after "
                                                + sent + " of " + expected + " bytes");
                            }
                            guard.run();
                            output.write(buffer, 0, count);
                            sent += count;
                        }
                        if (expected > buffer.length && input.read() != -1) {
                            throw new IOException(
                                    "Deliverable range stream exceeded expected "
                                            + expected + " bytes");
                        }
                    }
                } else {
                    try (InputStream input = objects.open(record.objectKey(), guard)) {
                        byte[] buffer = new byte[STREAM_BUFFER_BYTES];
                        int count = input.read(buffer);
                        guard.run();
                        if (count > size) {
                            throw unavailable();
                        }
                        writeContentHeaders(response, record, etag, selection, size);
                        response.flushBuffer();
                        OutputStream output = response.getOutputStream();
                        while (count != -1) {
                            if (sent + count > size) {
                                throw new IOException(
                                        "Deliverable stream exceeded expected " + size + " bytes");
                            }
                            output.write(buffer, 0, count);
                            sent += count;
                            count = input.read(buffer);
                            if (count != -1) {
                                guard.run();
                            }
                        }
                        if (sent != size) {
                            throw new IOException(
                                    "Deliverable stream length mismatch: sent " + sent + " of " + size + " bytes");
                        }
                    }
                }
            } catch (RuntimeException error) {
                if (response.isCommitted()) {
                    throw new IOException("Deliverable stream interrupted", error);
                }
                if (error instanceof ManagedAgentException api) {
                    throw api;
                }
                throw unavailable();
            }
            outcome = "completed";
        } finally {
            if (acquired) {
                readers.release();
            }
            LOG.info("deliverable_read tenant={} actor={} session={} deliverable={} outcome={} bytes={}",
                    tenant.tenantId(), tenant.actorId(), sessionId, deliverableId,
                    outcome, sent);
        }
    }

    public InternalRecordDeliverablesResponse recordInternal(String tenantId,
            String sessionId, String writerToken,
            InternalRecordDeliverablesRequest request) {
        if (request == null) {
            throw badRequest("invalid_deliverable", "Request body is required.");
        }
        String promptId = StringUtils.isBlank(request.promptId())
                ? null : request.promptId().trim();
        String explicitTurnId = DeliverableValidation.validateOptionalTurnId(
                request.turnId());
        if (request.deliverables() == null || request.deliverables().isEmpty()) {
            throw badRequest("invalid_deliverable", "At least one deliverable item is required.");
        }
        List<UpsertCommand> commands = new ArrayList<>(request.deliverables().size());
        for (InternalDeliverableItem item : request.deliverables()) {
            if (item == null) {
                throw badRequest("invalid_deliverable", "Deliverable item is required.");
            }
            commands.add(DeliverableValidation.validateUpsert(
                    item.title(), item.kind(), item.storage(),
                    StringUtils.isBlank(item.source()) ? "tool" : item.source(),
                    item.contentStatus(), item.description(),
                    item.workspacePath(), item.managedId(), item.url(),
                    item.mimeType(), item.sizeBytes(), item.metadata(),
                    item.toolName(), item.toolCallId(), item.hookEventName(),
                    Boolean.TRUE.equals(item.updateOnly()), objectMapper));
        }
        WriterAuthorization writerAuth = new WriterAuthorization(writerToken,
                request.workspaceId(), request.writerId(),
                request.writerGeneration());
        InternalRecordResult recorded = store.recordInternalBatch(tenantId,
                sessionId, promptId, explicitTurnId, commands, writerAuth);
        cleanupObsoleteObjects(recorded.results());
        List<PublicDeliverableArtifact> deliverables = recorded.results().stream()
                .map(result -> toPublic(result.deliverable())).toList();
        return new InternalRecordDeliverablesResponse(recorded.turnId(),
                deliverables);
    }

    public PublicDeliverableArtifact uploadContentInternal(String tenantId,
            String sessionId, String deliverableId, String writerToken,
            String workspaceId, String writerId, long writerGeneration,
            Long expectedRevision, String expectedSha256, String rawMimeType,
            ContentProvenance rawProvenance, InputStream body) throws IOException {
        authorizeInternalWriter(tenantId, sessionId, writerToken,
                workspaceId, writerId, writerGeneration);
        String id = DeliverableValidation.validateDeliverableId(deliverableId);
        String normalizedSha256 = DeliverableValidation.validateOptionalSha256(
                expectedSha256);
        String mimeType = DeliverableValidation.validateOptionalMimeType(
                rawMimeType);
        ContentProvenance provenance = DeliverableValidation.validateContentProvenance(rawProvenance);
        DeliverableRecord existing = store.findDeliverableMetadata(tenantId, sessionId, id)
                .orElseThrow(ManagedDeliverableService::notFound);
        if ("removed".equals(existing.status())) {
            throw notFound();
        }
        if (expectedRevision != null && existing.revision() != expectedRevision) {
            throw new ManagedAgentException(409,
                    "deliverable_revision_conflict",
                    "Deliverable revision does not match the expected revision.");
        }
        if (objects == null) {
            throw new ManagedAgentException(501,
                    "deliverable_storage_unavailable",
                    "Deliverable object storage requires a configured ToolPublicationObjectStore.");
        }

        WriterAuthorization writerAuth = new WriterAuthorization(writerToken,
                workspaceId, writerId, writerGeneration);
        if (!uploads.tryAcquire()) {
            throw new ManagedAgentException(503, "deliverable_upload_busy",
                    "Deliverable content upload capacity is busy.");
        }
        Path tempFile = null;
        try {
            StreamedUpload streamed = bufferOrSpoolUpload(body);
            tempFile = streamed.tempFile();
            if (normalizedSha256 != null
                    && !normalizedSha256.equals(streamed.sha256())) {
                throw badRequest("invalid_deliverable_digest",
                        "Uploaded bytes do not match the expected sha256 digest.");
            }
            long revisionSlot = expectedRevision != null
                    ? expectedRevision : existing.revision();
            String objectKey = buildObjectKey(tenantId, sessionId, id,
                    revisionSlot);
            if (streamed.inlineBytes() != null) {
                objects.putIfAbsent(objectKey, streamed.inlineBytes());
            } else {
                objects.putIfAbsent(objectKey, tempFile);
            }
            AttachContentOutcome outcome;
            try {
                outcome = store.attachContent(tenantId, sessionId, id,
                        new AttachContentCommand(expectedRevision, objectKey,
                                streamed.sha256(), streamed.sizeBytes(), mimeType, provenance),
                        writerAuth);
            } catch (RuntimeException error) {
                deleteQuietly(objectKey);
                throw error;
            }
            if (outcome.replayed()) {
                deleteQuietly(objectKey);
            } else if (outcome.previousObjectKey() != null
                    && !outcome.previousObjectKey().equals(objectKey)) {
                deleteQuietly(outcome.previousObjectKey());
            }
            return toPublic(outcome.deliverable());
        } finally {
            if (tempFile != null) {
                Files.deleteIfExists(tempFile);
            }
            uploads.release();
        }
    }

    private StreamedUpload bufferOrSpoolUpload(InputStream body)
            throws IOException {
        MessageDigest digest = DigestUtils.getSha256Digest();
        long total = 0;
        int inlineCap = (int) Math.min(INLINE_UPLOAD_MAX_BYTES, maxContentBytes);
        byte[] buffer = new byte[STREAM_BUFFER_BYTES];
        ByteArrayOutputStream memory = new ByteArrayOutputStream(Math.min(inlineCap, STREAM_BUFFER_BYTES));
        Path tempFile = null;
        OutputStream fileOut = null;
        try {
            int read;
            while ((read = body.read(buffer)) != -1) {
                total += read;
                if (total > maxContentBytes) {
                    throw new ManagedAgentException(413,
                            "deliverable_content_too_large",
                            "Deliverable content exceeds the maximum limit of "
                                    + maxContentBytes + " bytes.");
                }
                digest.update(buffer, 0, read);
                if (fileOut == null) {
                    if (total <= inlineCap) {
                        memory.write(buffer, 0, read);
                    } else {
                        tempFile = Files.createTempFile("qwen-deliverable-", ".tmp");
                        fileOut = Files.newOutputStream(tempFile);
                        memory.writeTo(fileOut);
                        memory = null;
                        fileOut.write(buffer, 0, read);
                    }
                } else {
                    fileOut.write(buffer, 0, read);
                }
            }
            if (fileOut != null) {
                fileOut.close();
                fileOut = null;
                return new StreamedUpload(total, HexFormat.of().formatHex(digest.digest()), null, tempFile);
            }
            return new StreamedUpload(total, HexFormat.of().formatHex(digest.digest()), memory.toByteArray(), null);
        } catch (IOException | RuntimeException failure) {
            if (fileOut != null) {
                try {
                    fileOut.close();
                } catch (IOException ignored) {
                    // Best effort close before deleting partial temp file.
                }
            }
            if (tempFile != null) {
                Files.deleteIfExists(tempFile);
            }
            throw failure;
        }
    }

    private String buildObjectKey(String tenantId, String sessionId,
            String deliverableId, long revision) {
        String scopeHash = DigestUtils.sha256Hex(tenantId + "\0" + sessionId);
        return ossKeyPrefix + scopeHash + "/" + deliverableId + "/"
                + revision + "/" + UUID.randomUUID();
    }

    private void cleanupObsoleteObjects(List<UpsertResult> results) {
        if (objects == null || results == null) {
            return;
        }
        for (UpsertResult result : results) {
            String obsoleteKey = result.obsoleteObjectKey();
            if (obsoleteKey != null
                    && !obsoleteKey.equals(result.deliverable().objectKey())) {
                deleteQuietly(obsoleteKey);
            }
        }
    }

    private void deleteQuietly(String objectKey) {
        if (objects == null) {
            return;
        }
        try {
            objects.deleteIfPresent(objectKey);
        } catch (RuntimeException ignored) {
            LOG.warn("deliverable_orphan_cleanup_failed key={}", objectKey);
        }
    }

    private void authorizeInternalWriter(String tenantId, String sessionId,
            String writerToken, String workspaceId, String writerId,
            long writerGeneration) {
        if (internalSessions == null) {
            throw new ManagedAgentException(503, "session_store_unavailable",
                    "Internal session store is not available.");
        }
        internalSessions.authorizeOrdinaryReadOnly(tenantId, sessionId, writerToken,
                new AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration));
    }

    private SessionRecord requireDownloadableSession(TenantContext tenant,
            String sessionId) {
        SessionRecord session = requireReadableSession(tenant, sessionId);
        if ("DELETING".equals(session.status())) {
            throw notFound();
        }
        return session;
    }

    private SessionRecord requireReadableSession(TenantContext tenant,
            String sessionId) {
        return sessions.requireReadableSession(tenant.tenantId(),
                tenant.actorId(), sessionId);
    }

    private SessionRecord requireOperableSession(TenantContext tenant,
            String sessionId) {
        SessionRecord session = requireReadableSession(tenant, sessionId);
        if (session.workspace() != null) {
            if (!workspaces.accessOf(session.tenantId(), tenant.actorId(),
                    session.workspace().getWorkspaceId())
                    .atLeast(WorkspaceAccess.OPERATOR)) {
                throw new ManagedAgentException(403,
                        "session_operation_forbidden",
                        "Only a Workspace operator may modify session deliverables.");
            }
        }
        return session;
    }

    private PublicDeliverableArtifact toPublic(DeliverableRecord record) {
        List<PublicDeliverableTurnAttribution> attributions =
                record.turnAttributions() == null
                        ? List.of()
                        : record.turnAttributions().stream()
                                .map(ManagedDeliverableService::toPublicAttribution)
                                .toList();
        boolean canReadContent = "available".equals(record.status())
                && "available".equals(record.contentStatus())
                && record.objectKey() != null
                && objects != null;
        return new PublicDeliverableArtifact(
                record.deliverableId(),
                "agent.deliverable",
                record.sessionId(),
                record.kind(),
                record.storage(),
                record.source(),
                record.status(),
                record.contentStatus(),
                record.title(),
                record.description(),
                record.workspacePath(),
                record.managedId(),
                record.url(),
                record.mimeType(),
                record.sizeBytes(),
                record.sha256(),
                record.metadata(),
                record.revision(),
                record.latestTurnId(),
                record.toolName(),
                record.toolCallId(),
                record.hookEventName(),
                attributions,
                canReadContent,
                record.createdAt(),
                record.updatedAt());
    }

    private static PublicDeliverableTurnAttribution toPublicAttribution(
            TurnAttributionRecord record) {
        return new PublicDeliverableTurnAttribution(
                record.turnId(),
                record.action(),
                record.revision(),
                record.occurredAt(),
                record.source(),
                record.toolName(),
                record.toolCallId(),
                record.hookEventName());
    }

    private static void writeContentHeaders(HttpServletResponse response,
            DeliverableRecord record, String etag,
            ManagedArtifactService.Selection selection, long size) {
        response.setStatus(selection.partial() ? 206 : 200);
        response.setContentType("application/octet-stream");
        response.setContentLengthLong(selection.length());
        if (!selection.partial() || selection.length() > STREAM_BUFFER_BYTES) {
            response.setHeader("Connection", "close");
        }
        response.setHeader("ETag", etag);
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cache-Control", "private, no-store, no-transform");
        response.setHeader("X-Content-Type-Options", "nosniff");
        String safeName = DeliverableValidation.safeAttachmentFilename(
                record.workspacePath(), record.title());
        response.setHeader("Content-Disposition", safeName != null
                ? "attachment; filename=\"" + safeName + "\""
                : "attachment");
        response.setHeader("Repr-Digest", "sha-256=:"
                + Base64.getEncoder().encodeToString(
                        HexFormat.of().parseHex(record.sha256())) + ":");
        if (selection.partial()) {
            response.setHeader("Content-Range", "bytes " + selection.offset()
                    + "-" + (selection.offset() + selection.length() - 1)
                    + "/" + size);
        }
    }

    private String encodeCursor(String tenantId, String sessionId,
            long updatedAt, String deliverableId, String filterDigest) {
        var node = objectMapper.createObjectNode()
                .put("v", 1)
                .put("tenant", tenantId)
                .put("session", sessionId)
                .put("updatedAt", updatedAt)
                .put("id", deliverableId)
                .put("filter", filterDigest);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
                node.toString().getBytes(StandardCharsets.UTF_8));
    }

    private DecodedCursor decodeCursor(String cursor, String tenantId,
            String sessionId, String filterDigest) {
        try {
            if (cursor.length() > 2048) {
                throw new IllegalArgumentException();
            }
            var decoded = objectMapper.readTree(
                    Base64.getUrlDecoder().decode(cursor));
            if (decoded.size() != 6 || decoded.path("v").asInt() != 1
                    || !tenantId.equals(decoded.path("tenant").asText())
                    || !sessionId.equals(decoded.path("session").asText())
                    || !filterDigest.equals(decoded.path("filter").asText())
                    || !decoded.path("updatedAt").canConvertToLong()
                    || StringUtils.isBlank(decoded.path("id").asText())) {
                throw new IllegalArgumentException();
            }
            long updatedAt = decoded.path("updatedAt").longValue();
            if (updatedAt < 0) {
                throw new IllegalArgumentException();
            }
            return new DecodedCursor(updatedAt, decoded.path("id").asText());
        } catch (IOException | IllegalArgumentException error) {
            throw badRequest("invalid_cursor", "Deliverable cursor is invalid.");
        }
    }

    private static int readUpTo(InputStream input, byte[] buffer, int maxBytes)
            throws IOException {
        int total = 0;
        while (total < maxBytes) {
            int count = input.read(buffer, total, maxBytes - total);
            if (count == -1) {
                break;
            }
            total += count;
        }
        return total;
    }

    private static ManagedAgentException badRequest(String code, String message) {
        return new ManagedAgentException(400, code, message);
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "deliverable_not_found",
                "The deliverable was not found.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "deliverable_content_unavailable",
                "Deliverable content is unavailable.");
    }

    private record DecodedCursor(long updatedAt, String deliverableId) {
    }

    private record StreamedUpload(long sizeBytes, String sha256, byte[] inlineBytes, Path tempFile) {
    }
}
