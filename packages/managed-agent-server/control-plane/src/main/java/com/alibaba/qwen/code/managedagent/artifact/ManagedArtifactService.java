package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactAccess;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ToolResultResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpRange;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;

@Service
public class ManagedArtifactService {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Logger LOG = LoggerFactory.getLogger(ManagedArtifactService.class);
    private static final int RANGE_LIMIT = 1024 * 1024;
    private static final Pattern ARTIFACT_ID = Pattern.compile("artifact_[0-9a-f]{64}");
    private static final Pattern RANGE = Pattern.compile("^bytes=([0-9]*)-([0-9]*)$");
    private final ManagedAgentService sessions;
    private final ManagedToolResultStore results;
    private final ManagedArtifactReader reader;
    private final ManagedArtifactPolicy policy;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedAgentSettings.Artifacts settings;
    private final Semaphore readers;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    public ManagedArtifactService(ManagedAgentService sessions, ManagedToolResultStore results,
            ManagedArtifactReader reader, ManagedArtifactPolicy policy, ManagedAgentSettings properties,
            ManagedWorkspaceRegistry workspaces) {
        this.sessions = sessions;
        this.results = results;
        this.reader = reader;
        this.policy = policy;
        this.workspaces = workspaces;
        this.settings = properties.getArtifacts();
        if (settings.getMaxConcurrentReads() < 1 || settings.getReadTimeout() == null
                || settings.getReadTimeout().isNegative() || settings.getReadTimeout().isZero()) {
            throw new IllegalArgumentException("Artifact reader limits must be positive");
        }
        readers = new Semaphore(settings.getMaxConcurrentReads());
    }

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    public ToolResultResponse result(TenantContext tenant, String sessionId, String itemId) {
        SessionRecord session = session(tenant, sessionId);
        var result = results.findResult(tenant.tenantId(), sessionId, itemId)
                .orElseThrow(ManagedArtifactService::notFound).deepCopy();
        List<Artifact> artifacts = new ArrayList<>();
        for (var reference : result.path("artifacts")) {
            artifacts.add(results.findArtifact(tenant.tenantId(), sessionId,
                    reference.path("id").asText()).orElseThrow(ManagedArtifactService::notFound));
        }
        boolean sessionRead = !artifacts.isEmpty() && policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                session.workspace().getWorkspaceId(), session.sessionId());
        var availability = reader.availability(artifacts);
        boolean canRead = false;
        for (int index = 0; index < artifacts.size(); index++) {
            var artifact = artifacts.get(index);
            var view = view(artifact, availability.get(artifact.descriptor().path("id").asText()), sessionRead);
            ((ObjectNode) result.path("artifacts").get(index)).setAll((ObjectNode) view.artifact());
            canRead |= view.access().canReadContent();
        }
        return new ToolResultResponse(result, new ArtifactAccess(canRead));
    }

    public ArtifactResponse artifact(TenantContext tenant, String sessionId, String artifactId) {
        return view(tenant, session(tenant, sessionId), stored(tenant, sessionId, artifactId));
    }

    public WebShellPage<ArtifactResponse> page(TenantContext tenant, String sessionId,
            String cursor, int limit) {
        SessionRecord session = session(tenant, sessionId);
        if (limit < 1 || limit > 100) {
            throw badRequest("invalid_limit", "Limit must be between 1 and 100.");
        }
        Long watermark = null;
        Long before = null;
        String beforeId = null;
        if (StringUtils.isNotBlank(cursor)) {
            try {
                if (cursor.length() > 2048) {
                    throw new IllegalArgumentException();
                }
                var decoded = JSON.readTree(Base64.getUrlDecoder().decode(cursor));
                if (decoded.size() != 6 || decoded.path("v").asInt() != 1
                        || !tenant.tenantId().equals(decoded.path("tenant").asText())
                        || !sessionId.equals(decoded.path("session").asText())
                        || !decoded.path("watermark").canConvertToLong()
                        || !decoded.path("before").canConvertToLong()
                        || !ARTIFACT_ID.matcher(decoded.path("id").asText()).matches()) {
                    throw new IllegalArgumentException();
                }
                watermark = decoded.path("watermark").longValue();
                before = decoded.path("before").longValue();
                beforeId = decoded.path("id").asText();
                if (watermark < 0 || before < 0 || before > watermark) {
                    throw new IllegalArgumentException();
                }
            } catch (IOException | IllegalArgumentException error) {
                throw badRequest("invalid_cursor", "Artifact cursor is invalid.");
            }
        }
        var page = results.listArtifacts(tenant.tenantId(), sessionId, watermark, before, beforeId, limit);
        String next = null;
        if (page.hasMore()) {
            var last = page.artifacts().getLast();
            var position = JSON.createObjectNode().put("v", 1).put("tenant", tenant.tenantId())
                    .put("session", sessionId).put("watermark", page.watermark())
                    .put("before", last.creationSequence()).put("id", last.descriptor().path("id").asText());
            next = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    position.toString().getBytes(StandardCharsets.UTF_8));
        }
        boolean sessionRead = !page.artifacts().isEmpty()
                && policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                        session.workspace().getWorkspaceId(), session.sessionId());
        var availability = reader.availability(page.artifacts());
        if (availability.containsValue(false)) {
            session(tenant, sessionId);
        }
        return new WebShellPage<>(page.artifacts().stream().map(a -> view(a,
                availability.get(a.descriptor().path("id").asText()), sessionRead)).toList(), next, page.hasMore());
    }

    public WebShellPage<ArtifactResponse> workspacePage(TenantContext tenant, String workspaceId,
            String cursor, int limit) {
        String actor = tenant.requireActorId();
        if (!workspaces.canRead(tenant.tenantId(), actor, workspaceId)) {
            throw workspaceNotFound();
        }
        if (!settings.isEnabled() || !reader.supported()) {
            throw notFound();
        }
        if (limit < 1 || limit > 100) {
            throw badRequest("invalid_limit", "Limit must be between 1 and 100.");
        }
        Long watermark = null;
        Long before = null;
        if (StringUtils.isNotBlank(cursor)) {
            try {
                if (cursor.length() > 2048) {
                    throw new IllegalArgumentException();
                }
                var decoded = JSON.readTree(Base64.getUrlDecoder().decode(cursor));
                if (decoded.size() != 6 || decoded.path("v").asInt() != 1
                        || !tenant.tenantId().equals(decoded.path("tenant").asText())
                        || !actor.equals(decoded.path("actor").asText())
                        || !workspaceId.equals(decoded.path("workspace").asText())
                        || !decoded.path("watermark").canConvertToLong()
                        || !decoded.path("before").canConvertToLong()) {
                    throw new IllegalArgumentException();
                }
                watermark = decoded.path("watermark").longValue();
                before = decoded.path("before").longValue();
                if (watermark < 0 || before < 0 || before > watermark) {
                    throw new IllegalArgumentException();
                }
            } catch (IOException | IllegalArgumentException error) {
                throw badRequest("invalid_cursor", "Workspace artifact cursor is invalid.");
            }
        }
        var page = results.listWorkspaceArtifacts(tenant.tenantId(),
                ManagedWorkspaceRegistry.actorKey(tenant.tenantId(), actor), workspaceId,
                watermark, before, limit);
        String next = null;
        if (page.hasMore()) {
            var position = JSON.createObjectNode().put("v", 1).put("tenant", tenant.tenantId())
                    .put("actor", actor).put("workspace", workspaceId)
                    .put("watermark", page.watermark()).put("before", page.lastId());
            next = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    position.toString().getBytes(StandardCharsets.UTF_8));
        }
        Map<String, Boolean> sessionRead = new HashMap<>();
        for (Artifact artifact : page.artifacts()) {
            sessionRead.computeIfAbsent(artifact.source().sessionId(),
                    session -> policy.readOriginal(tenant.tenantId(), actor, workspaceId, session));
        }
        var availability = reader.availability(page.artifacts());
        if (availability.containsValue(false)
                && !workspaces.canRead(tenant.tenantId(), actor, workspaceId)) {
            throw workspaceNotFound();
        }
        return new WebShellPage<>(page.artifacts().stream().map(a -> view(a,
                availability.get(a.descriptor().path("id").asText()),
                sessionRead.get(a.source().sessionId()))).toList(), next, page.hasMore());
    }

    private ArtifactResponse view(TenantContext tenant, SessionRecord session, Artifact artifact) {
        boolean available = reader.available(artifact);
        if (!available) {
            session(tenant, artifact.source().sessionId());
        }
        return view(artifact, available, policy.readOriginal(tenant.tenantId(), tenant.actorId(),
                session.workspace().getWorkspaceId(), session.sessionId()));
    }

    private static ArtifactResponse view(Artifact artifact, boolean available, boolean sessionRead) {
        var descriptor = (ObjectNode) artifact.descriptor().deepCopy();
        descriptor.put("availability", available ? "available" : "unavailable");
        return new ArtifactResponse(descriptor, new ArtifactAccess(available && sessionRead));
    }

    private SessionRecord session(TenantContext tenant, String sessionId) {
        tenant.requireActorId();
        // The read gate takes the filter-admitted actor: requirePrincipal()
        // here would 400 a long non-ASCII actor the filter admits before
        // the Workspace read grant ever ran (R7-1).
        SessionRecord session = sessions.requireReadableSession(
                tenant.tenantId(), tenant.actorId(), sessionId);
        if (!settings.isEnabled() || !reader.supported() || session.workspace() == null
                || "DELETING".equals(session.status())) {
            throw notFound();
        }
        return session;
    }

    private Artifact stored(TenantContext tenant, String sessionId, String artifactId) {
        return results.findArtifact(tenant.tenantId(), sessionId, artifactId)
                .orElseThrow(ManagedArtifactService::notFound);
    }

    private void requireContent(TenantContext tenant, Artifact artifact) {
        requireContentAccess(tenant, artifact);
        if (!reader.available(artifact)) {
            session(tenant, artifact.source().sessionId());
            throw unavailable();
        }
    }

    private void requireContentAccess(TenantContext tenant, Artifact artifact) {
        var source = artifact.source();
        SessionRecord session = session(tenant, source.sessionId());
        if (!source.workspaceId().equals(session.workspace().getWorkspaceId())) {
            throw notFound();
        }
        if (!policy.readOriginal(tenant.tenantId(), tenant.actorId(), source.workspaceId(), source.sessionId())) {
            throw new ManagedAgentException(403, "artifact_content_forbidden",
                    "The current actor cannot read original artifact bytes.");
        }
    }

    public void content(TenantContext tenant, String sessionId, String artifactId, String revision,
            String range, String ifMatch, String ifRange, HttpServletResponse response) throws IOException {
        boolean acquired = false;
        long sent = 0;
        String outcome = "denied";
        try {
            session(tenant, sessionId);
            Artifact artifact = stored(tenant, sessionId, artifactId);
            requireContent(tenant, artifact);
            outcome = "rejected";
            if (StringUtils.isBlank(revision)) {
                throw badRequest("revision_required", "A fixed revision is required.");
            }
            var descriptor = artifact.descriptor();
            if (!revision.equals(descriptor.path("revision").asText())) {
                throw notFound();
            }
            String etag = "\"" + descriptor.path("sha256").asText() + "\"";
            if (ifMatch != null && !matches(ifMatch, etag)) {
                throw new ManagedAgentException(412, "artifact_revision_mismatch",
                        "The artifact validator does not match.");
            }
            if (ifRange != null && !etag.equals(ifRange.trim())) {
                range = null;
            }
            long size = descriptor.path("byte_length").longValue();
            Selection selection;
            try {
                selection = select(range, size);
            } catch (ManagedAgentException error) {
                if (error.getStatus() == 416) {
                    response.setHeader("Content-Range", "bytes */" + size);
                }
                throw error;
            }
            if (!readers.tryAcquire()) {
                response.setHeader("Retry-After", "1");
                throw new ManagedAgentException(429, "artifact_read_limit",
                        "The artifact reader limit has been reached.");
            }
            acquired = true;
            outcome = "interrupted";
            long started = System.nanoTime();
            long timeout = settings.getReadTimeout().toNanos();
            long revalidation = settings.getReadRevalidationInterval()
                    .toNanos();
            try (var span = tracer.spanBuilder("managed_agent.artifact.read")
                    .kind(ManagedTracer.SpanKind.INTERNAL)
                    .attribute("managed_agent.artifact_id", artifactId)
                    .attribute("managed_agent.publication_id", StringUtils.trimToNull(artifact.publicationId()))
                    .attribute("managed_agent.tenant_id", tenant.tenantId())
                    .attribute("session.id", sessionId)
                    .start()) {
                try (var lease = reader.lease(artifact)) {
                    // Access was verified before streaming; re-verify at most once
                    // per revalidation window instead of on every chunk. MIN_VALUE,
                    // not 0: nanoTime may be negative, and the first guard call must
                    // always re-verify.
                    long[] nextAccessCheck = {Long.MIN_VALUE};
                    Runnable guard = () -> {
                        long now = System.nanoTime();
                        if (now - started > timeout) {
                            throw unavailable();
                        }
                        if (now >= nextAccessCheck[0]) {
                            requireContentAccess(tenant, artifact);
                            nextAccessCheck[0] = now + revalidation;
                        }
                    };
                    if (selection.partial()) {
                        byte[] bytes = reader.readRange(artifact, selection.offset(), (int) selection.length(), lease, guard);
                        lease.check();
                        guard.run();
                        headers(response, artifact, etag, selection, size);
                        response.getOutputStream().write(bytes);
                        sent = bytes.length;
                    } else {
                        try (var input = reader.open(artifact, lease, guard)) {
                            byte[] buffer = new byte[64 * 1024];
                            int count = input.read(buffer);
                            lease.check();
                            guard.run();
                            headers(response, artifact, etag, selection, size);
                            response.flushBuffer();
                            while (count != -1) {
                                lease.check();
                                guard.run();
                                response.getOutputStream().write(buffer, 0, count);
                                sent += count;
                                count = input.read(buffer);
                            }
                        }
                    }
                } catch (IOException error) {
                    span.setError(error.getClass().getSimpleName(), null);
                    throw error;
                } catch (RuntimeException error) {
                    span.setError(error.getClass().getSimpleName(), null);
                    if (response.isCommitted()) {
                        throw new IOException("Artifact stream interrupted", error);
                    }
                    if (error instanceof ManagedAgentException api) {
                        if ("tool_output_session_retired".equals(api.getCode())
                                || "tool_output_read_expired".equals(api.getCode())) {
                            session(tenant, sessionId);
                            throw unavailable();
                        }
                        throw api;
                    }
                    throw unavailable();
                } catch (Error error) {
                    span.setError(error.getClass().getSimpleName(), null);
                    throw error;
                } finally {
                    span.setAttribute("managed_agent.byte_length", sent);
                }
            }
            outcome = "completed";
        } finally {
            if (acquired) {
                readers.release();
            }
            LOG.info("artifact_read tenant={} actor={} session={} artifact={} outcome={} bytes={}",
                    tenant.tenantId(), tenant.actorId(), sessionId, artifactId, outcome, sent);
        }
    }

    private static void headers(HttpServletResponse response, Artifact artifact, String etag,
            Selection selection, long size) {
        response.setStatus(selection.partial() ? 206 : 200);
        response.setContentType("application/octet-stream");
        response.setContentLengthLong(selection.length());
        if (!selection.partial()) {
            // End committed download failures without waiting for the keep-alive timeout.
            response.setHeader("Connection", "close");
        }
        response.setHeader("ETag", etag);
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cache-Control", "private, no-store, no-transform");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Disposition", "attachment; filename=\""
                + artifact.streamId() + ".bin\"");
        response.setHeader("Repr-Digest", "sha-256=:" + Base64.getEncoder().encodeToString(
                HexFormat.of().parseHex(artifact.descriptor().path("sha256").asText())) + ":");
        if (selection.partial()) {
            response.setHeader("Content-Range", "bytes " + selection.offset() + "-"
                    + (selection.offset() + selection.length() - 1) + "/" + size);
        }
    }

    record Selection(long offset, long length, boolean partial) { }

    static Selection select(String range, long size) {
        if (range == null) {
            return new Selection(0, size, false);
        }
        if (range.contains(",")) {
            throw badRequest("unsupported_range", "Only one byte range is supported.");
        }
        String value = range.trim();
        // HttpRange also accepts signs and whitespace inside the range.
        var matcher = RANGE.matcher(value);
        if (!matcher.matches() || matcher.group(1).isEmpty() && matcher.group(2).isEmpty()) {
            throw badRequest("invalid_range", "Invalid byte range.");
        }
        HttpRange parsed;
        try {
            parsed = HttpRange.parseRanges(value).getFirst();
        } catch (IllegalArgumentException error) {
            throw badRequest("invalid_range", "Invalid byte range.");
        }
        long start = parsed.getRangeStart(size);
        long end = parsed.getRangeEnd(size);
        if (size == 0 || start >= size || end < start) {
            throw new ManagedAgentException(416, "range_not_satisfiable",
                    "The range does not intersect this representation.");
        }
        long length = end - start + 1;
        if (length > RANGE_LIMIT) {
            throw badRequest("range_too_large", "A range may contain at most 1048576 bytes.");
        }
        return new Selection(start, length, true);
    }

    static boolean matches(String condition, String etag) {
        for (String candidate : condition.split(",")) {
            if ("*".equals(candidate.trim()) || etag.equals(candidate.trim())) {
                return true;
            }
        }
        return false;
    }

    private static ManagedAgentException badRequest(String code, String message) {
        return new ManagedAgentException(400, code, message);
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "artifact_not_found", "The resource was not found.");
    }

    private static ManagedAgentException workspaceNotFound() {
        return new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "artifact_unavailable", "Artifact content is unavailable.");
    }
}
