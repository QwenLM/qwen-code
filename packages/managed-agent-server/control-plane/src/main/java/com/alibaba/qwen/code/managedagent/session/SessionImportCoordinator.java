package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.AgentDefinitionCompiler;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Coordinates pull-only Session import dispatch to capable Hosted Harness pollers and handles
 * lease-fenced internal worker callbacks ({@code /source}, {@code /heartbeat},
 * {@code /public-batches}, {@code :complete}, {@code :fail}).
 */
@Component
public class SessionImportCoordinator implements SessionImportWorkSource {
    private static final Logger LOG = LoggerFactory.getLogger(SessionImportCoordinator.class);
    private static final String INTERNAL_STORE_PREFIX =
            "/internal/managed-session-store/v1/session-imports/";
    private static final String BEARER_PREFIX = "Bearer ";
    private static final long MIN_STORE_LEASE_MS = 1_000L;
    private static final long MAX_STORE_LEASE_MS = 300_000L;
    private static final int MAX_CLAIM_OWNER_LENGTH = 128;
    static final int MAX_SESSION_CONFIG_DEFINITION_BYTES = 64 * 1024;
    private static final TypeReference<Map<String, Object>> JSON_OBJECT = new TypeReference<>() {
    };

    private final SessionImportStore store;
    private final ObjectProvider<ToolPublicationObjectStore> objectsProvider;
    private final ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider;
    private final ObjectProvider<ManagedSessionStore> sessionStoreProvider;
    private final WriterCredentialPolicy credentials;
    private final ManagedAgentSettings settings;
    private final ObjectMapper json;
    private final ObjectProvider<SessionImportStagingGc> stagingGcProvider;
    private final Clock clock;
    private final List<Runnable> wakeListeners = new CopyOnWriteArrayList<>();

    public record SourceStream(InputStream stream, long start, long end, long totalBytes, boolean partial) {
    }

    public record ByteRange(long start, @Nullable Long end) {
    }

    @Autowired
    public SessionImportCoordinator(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider,
            ObjectProvider<ManagedSessionStore> sessionStoreProvider,
            WriterCredentialPolicy credentials,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SessionImportStagingGc> stagingGcProvider) {
        this(store, objectsProvider, definitionsProvider, sessionStoreProvider, credentials, settings, json,
                stagingGcProvider, Clock.systemUTC());
    }

    SessionImportCoordinator(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider,
            ObjectProvider<ManagedSessionStore> sessionStoreProvider,
            WriterCredentialPolicy credentials,
            ManagedAgentSettings settings,
            ObjectMapper json,
            ObjectProvider<SessionImportStagingGc> stagingGcProvider,
            Clock clock) {
        this.store = store;
        this.objectsProvider = objectsProvider;
        this.definitionsProvider = definitionsProvider;
        this.sessionStoreProvider = sessionStoreProvider;
        this.credentials = credentials;
        this.settings = settings;
        this.json = json;
        this.stagingGcProvider = stagingGcProvider;
        this.clock = clock;
    }

    @Override
    public void onWakeRequested(Runnable listener) {
        if (listener != null) {
            wakeListeners.add(listener);
        }
    }

    /** Notifies open Harness work pollers that a Session import is queued. */
    public void wakePollers() {
        for (Runnable listener : wakeListeners) {
            try {
                listener.run();
            } catch (RuntimeException error) {
                LOG.debug("Session import poll wake listener failed: {}", error.getMessage());
            }
        }
    }

    @Override
    public boolean hasDueImports() {
        if (!isDispatchReady()) {
            return false;
        }
        return store.hasDueImports();
    }

    @Override
    public List<HarnessWorkPoll.RequestItem> claimForPoll(String instanceId, String bootId, int maxSlots) {
        if (!isDispatchReady() || maxSlots <= 0
                || StringUtils.isBlank(instanceId) || StringUtils.isBlank(bootId)) {
            return List.of();
        }
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        ToolPublicationObjectStore objects = objectsProvider.getIfAvailable();
        long leaseMs = leaseDurationMs(importSettings);
        String claimOwner = boundedClaimOwner(instanceId, bootId);
        List<ClaimedImport> claimed = store.claimDueImports(claimOwner, leaseMs, maxSlots);
        if (claimed.isEmpty()) {
            return List.of();
        }
        List<HarnessWorkPoll.RequestItem> items = new ArrayList<>(claimed.size());
        for (ClaimedImport item : claimed) {
            try {
                items.add(buildDispatchItem(item, bootId, objects, importSettings));
            } catch (ManagedAgentException error) {
                LOG.warn("Session import dispatch payload rejected tenant={} importId={} code={} failure={}",
                        item.record().tenantId(), item.record().importId(), error.getCode(), error.getMessage());
                releaseClaimQuietly(item.record().tenantId(), item.record().importId(), item.claimGeneration(),
                        error.getCode(), error.getMessage(), false);
            } catch (RuntimeException error) {
                LOG.warn("Failed to build Session import dispatch payload tenant={} importId={} failure={}",
                        item.record().tenantId(), item.record().importId(), error.getMessage());
                releaseClaimQuietly(item.record().tenantId(), item.record().importId(), item.claimGeneration(),
                        "import_dispatch_build_failed", error.getMessage(), true);
            }
        }
        return List.copyOf(items);
    }

    @Override
    public void onUndelivered(String instanceId, String bootId, List<HarnessWorkPoll.RequestItem> items) {
        if (items == null || items.isEmpty()) {
            return;
        }
        boolean releasedAny = false;
        for (HarnessWorkPoll.RequestItem item : items) {
            ParsedDispatch parsed = parseDispatchRequestId(item.requestId());
            if (parsed == null) {
                continue;
            }
            try {
                if (store.releaseUndelivered(item.tenantId(), parsed.importId(), parsed.claimGeneration())) {
                    releasedAny = true;
                }
            } catch (RuntimeException error) {
                LOG.warn("Could not release undelivered Session import claim tenant={} importId={} gen={} failure={}",
                        item.tenantId(), parsed.importId(), parsed.claimGeneration(), error.getMessage());
            }
        }
        if (releasedAny) {
            wakePollers();
        }
    }

    @Override
    public boolean onDispatchReply(String tenantId, String requestId, String instanceId, String bootId,
            int status, byte[] body) {
        ParsedDispatch parsed = parseDispatchRequestId(requestId);
        if (parsed == null) {
            return false;
        }
        if (status >= 200 && status < 300) {
            LOG.debug("Hosted Harness accepted Session import dispatch tenant={} importId={} gen={} status={}",
                    tenantId, parsed.importId(), parsed.claimGeneration(), status);
            return true;
        }
        boolean retryable = status == 408 || status == 409 || status == 425 || status == 429 || status >= 500;
        String detail = "Hosted Harness rejected Session import dispatch with status " + status + ".";
        LOG.warn("Hosted Harness rejected Session import dispatch tenant={} importId={} gen={} status={}",
                tenantId, parsed.importId(), parsed.claimGeneration(), status);
        releaseClaimQuietly(tenantId, parsed.importId(), parsed.claimGeneration(),
                "import_dispatch_rejected", detail, retryable);
        return true;
    }

    /** Opens a lease-fenced full or byte-range stream of the staged OSS JSONL blob. */
    public SourceStream openSource(String tenantId, String importId, long claimGeneration,
            @Nullable String authorizationHeader, @Nullable ByteRange range) {
        authenticateCallback(tenantId, importId, claimGeneration, authorizationHeader);
        requireInternalReady();
        ImportRecord record = requireLiveClaimRecord(tenantId, importId, claimGeneration);
        JsonNode requestNode = parseJson(record.requestJson());
        JsonNode resultNode = parseJson(record.resultJson());
        String stagingKey = textOrNull(requestNode, "stagingKey");
        if (StringUtils.isBlank(stagingKey)) {
            throw new ManagedAgentException(409, "import_source_missing",
                    "Session import staging object is missing.");
        }
        long totalBytes = resultNode.path("totalBytes").asLong(-1L);
        if (totalBytes <= 0L) {
            totalBytes = requestNode.path("expectedBytes").asLong(-1L);
        }
        if (totalBytes <= 0L) {
            throw new ManagedAgentException(409, "import_source_missing",
                    "Session import staging byte length is unavailable.");
        }
        ToolPublicationObjectStore objects = requireObjectStore();
        Runnable guard = () -> requireLiveClaimRecord(tenantId, importId, claimGeneration);
        try {
            if (range == null) {
                InputStream stream = objects.open(stagingKey, guard);
                return new SourceStream(stream, 0L, totalBytes - 1L, totalBytes, false);
            }
            long start = range.start();
            long end = range.end() == null ? totalBytes - 1L : Math.min(range.end(), totalBytes - 1L);
            if (start < 0L || start >= totalBytes || end < start) {
                throw new ManagedAgentException(416, "range_not_satisfiable",
                        "Requested byte range is outside the staged Session import source.");
            }
            long length = end - start + 1L;
            InputStream stream = objects.openRange(stagingKey, start, length, guard);
            return new SourceStream(stream, start, end, totalBytes, true);
        } catch (ToolPublicationStorageException error) {
            if (error.getReason() == ToolPublicationStorageException.Reason.NOT_FOUND) {
                throw new ManagedAgentException(409, "import_source_missing",
                        "Session import staging object was not found.", error);
            }
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not stream the Session import source.", error);
        } catch (NoSuchElementException error) {
            throw new ManagedAgentException(409, "import_source_missing",
                    "Session import staging object was not found.", error);
        }
    }

    /** Renews the worker lease and reports phase/progress; returns cancellation state. */
    public HeartbeatResult heartbeat(String tenantId, String importId, long claimGeneration, String workspaceId,
            @Nullable String authorizationHeader, HeartbeatCommand command) {
        authenticateCallback(tenantId, importId, claimGeneration, authorizationHeader);
        requireInternalReady();
        verifyWorkspaceScope(tenantId, importId, workspaceId);
        return store.heartbeat(tenantId, importId, claimGeneration, command,
                leaseDurationMs(settings.getSessionImport()));
    }

    /** Atomically commits one ordered public transcript batch for a claimed import. */
    public PublicBatchResult commitPublicBatch(String tenantId, String importId, long claimGeneration,
            String workspaceId, @Nullable String authorizationHeader, PublicBatchCommand command) {
        authenticateCallback(tenantId, importId, claimGeneration, authorizationHeader);
        requireInternalReady();
        verifyWorkspaceScope(tenantId, importId, workspaceId);
        return store.commitPublicBatch(tenantId, importId, claimGeneration, command);
    }

    /** Finalizes the import, atomically activating the target Session and triggering staging cleanup. */
    public ImportRecord complete(String tenantId, String importId, long claimGeneration, String workspaceId,
            @Nullable String authorizationHeader, CompleteCommand command) {
        authenticateCallback(tenantId, importId, claimGeneration, authorizationHeader);
        requireInternalReady();
        verifyWorkspaceScope(tenantId, importId, workspaceId);
        ImportRecord completed = store.complete(tenantId, importId, claimGeneration, command);
        cleanupStagingQuietly(completed);
        return completed;
    }

    /** Records a retryable or terminal failure from the worker, cleaning staging on terminal failure. */
    public ImportRecord fail(String tenantId, String importId, long claimGeneration, String workspaceId,
            @Nullable String authorizationHeader, String failureCode, @Nullable String message,
            boolean retryable, @Nullable JsonNode diagnostics) {
        authenticateCallback(tenantId, importId, claimGeneration, authorizationHeader);
        requireInternalReady();
        verifyWorkspaceScope(tenantId, importId, workspaceId);
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        int maxAttempts = importSettings == null ? 3 : Math.max(1, importSettings.getMaxAttempts());
        long retryDelayMs = retryDelayMs(importSettings);
        ImportRecord failed = store.fail(tenantId, importId, claimGeneration, new FailCommand(
                failureCode, message, retryable, diagnostics, maxAttempts, retryDelayMs));
        if ("FAILED".equals(failed.state())) {
            cleanupStagingQuietly(failed);
        } else {
            wakePollers();
        }
        return failed;
    }

    static String dispatchRequestId(String importId, long claimGeneration) {
        return REQUEST_ID_PREFIX + importId + "_" + claimGeneration;
    }

    @Nullable
    static ParsedDispatch parseDispatchRequestId(@Nullable String requestId) {
        if (requestId == null || !requestId.startsWith(REQUEST_ID_PREFIX)) {
            return null;
        }
        String rest = requestId.substring(REQUEST_ID_PREFIX.length());
        int separator = rest.lastIndexOf('_');
        if (separator <= 0 || separator >= rest.length() - 1) {
            return null;
        }
        String importId = rest.substring(0, separator);
        String genText = rest.substring(separator + 1);
        if (!genText.matches("[1-9][0-9]{0,18}")) {
            return null;
        }
        try {
            long generation = Long.parseLong(genText);
            return new ParsedDispatch(importId, generation);
        } catch (NumberFormatException error) {
            return null;
        }
    }

    record ParsedDispatch(String importId, long claimGeneration) {
    }

    private HarnessWorkPoll.RequestItem buildDispatchItem(ClaimedImport claimed, String bootId,
            ToolPublicationObjectStore objects, ManagedAgentSettings.SessionImport importSettings) {
        ImportRecord record = claimed.record();
        if (StringUtils.isBlank(record.sessionId())) {
            throw new IllegalStateException("Claimed Session import has no target sessionId.");
        }
        JsonNode requestNode = parseJson(record.requestJson());
        JsonNode resultNode = parseJson(record.resultJson());
        String stagingKey = textOrNull(requestNode, "stagingKey");
        if (StringUtils.isBlank(stagingKey)) {
            throw new IllegalStateException("Claimed Session import has no stagingKey.");
        }
        long byteLength = resultNode.path("totalBytes").asLong(-1L);
        if (byteLength <= 0L) {
            byteLength = requestNode.path("expectedBytes").asLong(-1L);
        }
        if (byteLength <= 0L) {
            throw new IllegalStateException("Claimed Session import has no byteLength.");
        }
        String effectiveWorkspaceId = effectiveWorkspaceId(record.workspaceId());
        String storeBaseUrl = settings.getSessionStore().getBaseUrl();
        if (StringUtils.isBlank(storeBaseUrl)) {
            throw new IllegalStateException("Managed Session Store baseUrl is required for Session import.");
        }

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("importId", record.importId());
        payload.put("tenantId", record.tenantId());
        payload.put("workspaceId", effectiveWorkspaceId);
        payload.put("sessionId", record.sessionId());
        payload.put("claimGeneration", claimed.claimGeneration());

        String importToken = credentials.sessionImportToken(
                record.tenantId(), record.importId(), claimed.claimGeneration());
        if (importToken != null) {
            payload.put("importToken", importToken);
        }

        Map<String, Object> source = new LinkedHashMap<>();
        URI presigned = tryPresignGet(objects, stagingKey, importSettings);
        if (presigned != null) {
            source.put("url", presigned.toString());
        }
        source.put("internalSourcePath", INTERNAL_STORE_PREFIX + record.importId() + "/source");
        source.put("byteLength", byteLength);
        String expectedSha256 = textOrNull(resultNode, "sourceSha256");
        if (expectedSha256 == null) {
            expectedSha256 = textOrNull(requestNode, "expectedSha256");
        }
        if (expectedSha256 != null) {
            source.put("expectedSha256", expectedSha256);
        }
        payload.put("source", source);

        Map<String, Object> sessionConfig = new LinkedHashMap<>();
        String cwd = textOrNull(requestNode, "cwdRelative");
        sessionConfig.put("cwd", cwd == null ? "." : cwd);
        sessionConfig.put("version", "hosted-harness/1");
        String overrideTitle = textOrNull(requestNode, "title");
        if (overrideTitle != null) {
            sessionConfig.put("overrideTitle", overrideTitle);
        }
        sessionConfig.put("createdAtMs", record.createdAt());
        Map<String, Object> definition = resolveDefinitionPayload(record, effectiveWorkspaceId, requestNode);
        if (definition != null) {
            sessionConfig.put("definition", definition);
        }
        payload.put("sessionConfig", sessionConfig);

        Map<String, Object> storeConfig = new LinkedHashMap<>();
        storeConfig.put("baseUrl", storeBaseUrl);
        storeConfig.put("tenantId", record.tenantId());
        storeConfig.put("workspaceId", effectiveWorkspaceId);
        storeConfig.put("writerId", bootId);
        if (credentials.isBound()) {
            storeConfig.put("writerToken", credentials.issue(
                    record.tenantId(), effectiveWorkspaceId, record.sessionId()));
        }
        if (settings.getSessionStore().isAllowInsecureHttp()) {
            storeConfig.put("allowInsecureHttp", true);
        }
        storeConfig.put("leaseDurationMs", boundedStoreLeaseMs());
        payload.put("store", storeConfig);

        payload.put("lifecycleAuthority", Map.of(
                "operationId", record.importId(),
                "claimGeneration", claimed.claimGeneration()));

        Map<String, Object> checkpoint = new LinkedHashMap<>();
        checkpoint.put("phase", record.phase().name());
        checkpoint.put("nextPublicBatchIndex", resultNode.path("nextPublicBatchIndex").asInt(0));
        checkpoint.put("lastPublicSequence", resultNode.path("lastPublicSequence").asLong(0L));
        checkpoint.put("nextHotRecordIndex", resultNode.path("nextHotRecordIndex").asInt(0));
        checkpoint.put("journalRevision", resultNode.path("journalRevision").asLong(0L));
        if (resultNode.path("priorCounts").isObject()) {
            checkpoint.put("priorCounts", resultNode.path("priorCounts"));
        }
        payload.put("checkpoint", checkpoint);

        Map<String, Object> limits = new LinkedHashMap<>();
        limits.put("maxLineBytes", importSettings.getMaxLineBytes());
        limits.put("maxRecords", importSettings.getMaxRecords());
        limits.put("hotJournalMaxBytes", importSettings.getHotJournalMaxBytes());
        limits.put("hotJournalMaxTurns", importSettings.getHotJournalMaxTurns());
        payload.put("limits", limits);

        byte[] body;
        try {
            body = json.writeValueAsBytes(payload);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not serialize Session import dispatch payload.", error);
        }
        return new HarnessWorkPoll.RequestItem(
                dispatchRequestId(record.importId(), claimed.claimGeneration()),
                record.tenantId(),
                null,
                0L,
                "POST",
                START_PATH,
                Map.of(
                        "content-type", "application/json",
                        "X-Qwen-Harness-Protocol-Version", "1",
                        "X-Qwen-Harness-Boot-Id", bootId),
                body,
                claimed.leaseUntil());
    }

    @Nullable
    private URI tryPresignGet(ToolPublicationObjectStore objects, String stagingKey,
            ManagedAgentSettings.SessionImport importSettings) {
        Duration ttl = importSettings.getSourcePresignTtl();
        Duration effective = ttl == null || ttl.isZero() || ttl.isNegative() ? Duration.ofMinutes(5) : ttl;
        try {
            return objects.presign(stagingKey, "GET", Instant.now(clock).plus(effective));
        } catch (UnsupportedOperationException unsupported) {
            return null;
        }
    }

    @Nullable
    private Map<String, Object> resolveDefinitionPayload(
            ImportRecord record, String effectiveWorkspaceId, JsonNode requestNode) {
        String agentId = textOrNull(requestNode, "agentId");
        if (agentId == null || "qwen-code".equals(agentId)) {
            return null;
        }
        ManagedAgentDefinitionStore definitions =
                definitionsProvider == null ? null : definitionsProvider.getIfAvailable();
        if (definitions == null) {
            return null;
        }
        String revisionText = textOrNull(requestNode, "pinnedAgentRevision");
        if (revisionText == null) {
            revisionText = textOrNull(requestNode, "agentRevision");
        }
        Optional<ManagedAgentDefinitionStore.DefinitionRevision> resolved;
        if (revisionText != null && revisionText.matches("[1-9][0-9]{0,17}")) {
            resolved = definitions.find(record.tenantId(), agentId, Long.parseLong(revisionText));
        } else {
            resolved = definitions.latest(record.tenantId(), agentId);
        }
        if (resolved.isEmpty() || StringUtils.isBlank(resolved.get().definitionJson())) {
            return null;
        }
        ManagedAgentDefinitionStore.DefinitionRevision def = resolved.get();
        Map<String, Object> rawDefinition;
        try {
            rawDefinition = json.readValue(def.definitionJson(), JSON_OBJECT);
        } catch (IOException error) {
            throw new IllegalStateException("Pinned AgentDefinition JSON is unreadable.", error);
        }
        boolean workspaceBound = StringUtils.isNotBlank(record.workspaceId());
        String pinnedApprovalMode = textOrNull(requestNode, "pinnedApprovalMode");
        if (pinnedApprovalMode == null) {
            pinnedApprovalMode = settings.getHarness().getApprovalMode();
        }
        String pinnedToolProfile = textOrNull(requestNode, "pinnedToolProfile");
        if (pinnedToolProfile == null) {
            pinnedToolProfile = inferDefinitionToolProfile(rawDefinition, workspaceBound);
        }
        AgentDefinitionCompiler.Compiled compiled = AgentDefinitionCompiler.fromPinnedContent(
                rawDefinition, workspaceBound, pinnedApprovalMode, pinnedToolProfile);

        Map<String, Object> pin = new LinkedHashMap<>();
        pin.put("agentId", agentId);
        pin.put("revision", Long.toString(def.revision()));
        pin.put("digest", def.digest());
        if (compiled.modelId() != null) {
            pin.put("model", Map.of("id", compiled.modelId()));
        }
        String instructions = compiled.instructions();
        if (instructions != null && !instructions.isEmpty()) {
            ToolResultResourceRef ref = requireSessionStoreForDefinition().publishAgentInstructions(
                    record.tenantId(), effectiveWorkspaceId, record.sessionId(), instructions);
            pin.put("instructionsRef", resourceRefMap(ref));
        }
        if (!compiled.skills().isEmpty()) {
            ToolResultResourceRef ref = requireSessionStoreForDefinition().publishAgentSkills(
                    record.tenantId(), effectiveWorkspaceId, record.sessionId(), compiled.skills());
            pin.put("skillsRef", resourceRefMap(ref));
        }

        Map<String, Object> sessionDefinition = new LinkedHashMap<>();
        sessionDefinition.put("agentDefinition", pin);
        if (pinnedToolProfile != null) {
            sessionDefinition.put("toolProfile", pinnedToolProfile);
        }
        if (!compiled.mcpServers().isEmpty()) {
            sessionDefinition.put("mcpServers", compiled.mcpServers());
        }
        if (compiled.hookCatalogPresent() && compiled.hookCatalog() != null) {
            sessionDefinition.put("hookCatalog", compiled.hookCatalog());
        }
        validateDefinitionPayloadSize(sessionDefinition);
        return sessionDefinition;
    }

    @Nullable
    private static String inferDefinitionToolProfile(Map<String, Object> rawDefinition, boolean workspaceBound) {
        if (!workspaceBound) {
            return null;
        }
        Object tools = rawDefinition.get("tools");
        if (tools instanceof List<?> list && list.size() == 1 && list.getFirst() instanceof Map<?, ?> entry
                && entry.get("profile") instanceof String profile && !profile.isBlank()) {
            return profile;
        }
        return null;
    }

    private ManagedSessionStore requireSessionStoreForDefinition() {
        ManagedSessionStore sessionStore =
                sessionStoreProvider == null ? null : sessionStoreProvider.getIfAvailable();
        if (sessionStore == null) {
            throw new IllegalStateException("Managed Session Store is required to publish AgentDefinition resources.");
        }
        return sessionStore;
    }

    private static Map<String, Object> resourceRefMap(ToolResultResourceRef ref) {
        return Map.of(
                "resourceId", ref.resourceId(),
                "kind", ref.kind(),
                "schemaVersion", ref.schemaVersion(),
                "byteLength", ref.byteLength(),
                "digest", ref.digest());
    }

    private void validateDefinitionPayloadSize(Map<String, Object> definition) {
        byte[] serialized;
        try {
            serialized = json.writeValueAsBytes(definition);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not serialize Session import definition payload.", error);
        }
        if (serialized.length > MAX_SESSION_CONFIG_DEFINITION_BYTES) {
            throw new ManagedAgentException(400, "import_definition_too_large",
                    "Compiled Session import definition exceeds maximum allowed size of "
                            + MAX_SESSION_CONFIG_DEFINITION_BYTES + " bytes.");
        }
    }

    private static String boundedClaimOwner(String instanceId, String bootId) {
        String combined = instanceId + ":" + bootId;
        if (combined.length() <= MAX_CLAIM_OWNER_LENGTH) {
            return combined;
        }
        return "imp:" + DigestUtils.sha256Hex(instanceId + "\0" + bootId);
    }

    private void authenticateCallback(String tenantId, String importId, long claimGeneration,
            @Nullable String authorizationHeader) {
        if (claimGeneration < 1) {
            throw new ManagedAgentException(400, "invalid_claim_generation",
                    "claimGeneration must be a positive integer.");
        }
        if (!credentials.isBound()) {
            return;
        }
        String bearer = extractBearer(authorizationHeader);
        if (bearer != null) {
            credentials.requireSessionImportToken(tenantId, importId, claimGeneration, bearer);
            return;
        }
        throw new ManagedAgentException(403, "import_credential_invalid",
                "A valid Bearer import token is required for this Session import callback.");
    }

    private ImportRecord requireLiveClaimRecord(String tenantId, String importId, long claimGeneration) {
        ImportRecord record = store.findById(tenantId, importId)
                .orElseThrow(() -> new ManagedAgentException(404, "session_import_not_found",
                        "The Session import was not found."));
        long now = clock.millis();
        if (!"RUNNING".equals(record.state())
                || record.claimGeneration() != claimGeneration
                || record.claimUntil() == null
                || record.claimUntil() <= now) {
            throw new ManagedAgentException(409, "import_claim_superseded",
                    "The Session import claim is no longer active.");
        }
        return record;
    }

    private void verifyWorkspaceScope(String tenantId, String importId, String workspaceId) {
        if (StringUtils.isBlank(workspaceId)) {
            throw new ManagedAgentException(400, "invalid_request", "workspaceId is required.");
        }
        ImportRecord record = store.findById(tenantId, importId)
                .orElseThrow(() -> new ManagedAgentException(404, "session_import_not_found",
                        "The Session import was not found."));
        String expected = effectiveWorkspaceId(record.workspaceId());
        if (!expected.equals(workspaceId)) {
            throw new ManagedAgentException(403, "import_scope_mismatch",
                    "workspaceId does not match the Session import target.");
        }
    }

    private void releaseClaimQuietly(String tenantId, String importId, long claimGeneration,
            String code, String message, boolean retryable) {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        int maxAttempts = importSettings == null ? 3 : Math.max(1, importSettings.getMaxAttempts());
        long retryDelayMs = retryDelayMs(importSettings);
        try {
            ImportRecord updated = store.fail(tenantId, importId, claimGeneration,
                    new FailCommand(code, message, retryable, null, maxAttempts, retryDelayMs));
            if ("FAILED".equals(updated.state())) {
                cleanupStagingQuietly(updated);
            } else if ("PENDING".equals(updated.state()) && retryDelayMs == 0L) {
                wakePollers();
            }
        } catch (ManagedAgentException ignored) {
            // Claim may already have been superseded, completed, or cancelled.
        } catch (RuntimeException error) {
            LOG.warn("Could not release Session import claim tenant={} importId={} gen={} failure={}",
                    tenantId, importId, claimGeneration, error.getMessage());
        }
    }

    private void cleanupStagingQuietly(ImportRecord record) {
        SessionImportStagingGc gc = stagingGcProvider == null ? null : stagingGcProvider.getIfAvailable();
        if (gc != null) {
            gc.cleanupRecordQuietly(record);
        }
    }

    private boolean isDispatchReady() {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        return importSettings != null && importSettings.isEnabled()
                && settings.getSessionStore().isEnabled()
                && objectsProvider != null && objectsProvider.getIfAvailable() != null;
    }

    private void requireInternalReady() {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        if (importSettings == null || !importSettings.isEnabled()) {
            throw new ManagedAgentException(409, "session_import_disabled",
                    "Cloud-native JSONL Session import is disabled.");
        }
        if (!settings.getSessionStore().isEnabled()) {
            throw new ManagedAgentException(503, "session_import_unavailable",
                    "Managed Session Store is not enabled.");
        }
    }

    private ToolPublicationObjectStore requireObjectStore() {
        ToolPublicationObjectStore objects = objectsProvider == null ? null : objectsProvider.getIfAvailable();
        if (objects == null) {
            throw new ManagedAgentException(503, "session_import_unavailable",
                    "Object storage is not available for Session import.");
        }
        return objects;
    }

    private String effectiveWorkspaceId(@Nullable String workspaceId) {
        if (StringUtils.isNotBlank(workspaceId)) {
            return workspaceId;
        }
        String configured = settings.getSessionStore().getWorkspaceId();
        return StringUtils.isNotBlank(configured) ? configured : "default";
    }

    private long boundedStoreLeaseMs() {
        Duration configured = settings.getSessionStore().getWriterLeaseDuration();
        long millis = configured == null ? 60_000L : configured.toMillis();
        return Math.max(MIN_STORE_LEASE_MS, Math.min(MAX_STORE_LEASE_MS, millis));
    }

    private static long leaseDurationMs(@Nullable ManagedAgentSettings.SessionImport importSettings) {
        if (importSettings == null || importSettings.getLeaseDuration() == null
                || importSettings.getLeaseDuration().toMillis() <= 0L) {
            return 60_000L;
        }
        return importSettings.getLeaseDuration().toMillis();
    }

    private static long retryDelayMs(@Nullable ManagedAgentSettings.SessionImport importSettings) {
        if (importSettings == null || importSettings.getRetryDelay() == null
                || importSettings.getRetryDelay().toMillis() < 0L) {
            return 5_000L;
        }
        return importSettings.getRetryDelay().toMillis();
    }

    @Nullable
    private static String extractBearer(@Nullable String header) {
        if (header == null || !header.startsWith(BEARER_PREFIX)) {
            return null;
        }
        String token = header.substring(BEARER_PREFIX.length()).trim();
        return token.isEmpty() ? null : token;
    }

    private JsonNode parseJson(@Nullable String raw) {
        if (StringUtils.isBlank(raw)) {
            return json.createObjectNode();
        }
        try {
            JsonNode parsed = json.readTree(raw);
            return parsed == null ? json.createObjectNode() : parsed;
        } catch (IOException error) {
            throw new IllegalStateException("Stored Session import JSON metadata is malformed.", error);
        }
    }

    @Nullable
    private static String textOrNull(JsonNode node, String field) {
        JsonNode value = node.path(field);
        if (!value.isTextual()) {
            return null;
        }
        String text = value.asText();
        return StringUtils.isBlank(text) ? null : text;
    }
}
