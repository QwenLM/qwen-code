package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore.CompletedPart;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.AgentDefinitionCompiler;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionOperations;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Control-plane lifecycle service for cloud-native JSONL Session imports:
 * {@code initiate}, {@code refreshUploadUrls}, {@code start}, {@code get}, and {@code cancel}.
 */
@Service
public class SessionImportService {
    public static final String SOURCE_FORMAT_V1 = "qwen-chat-record-jsonl/1";
    public static final String HOT_CONTEXT_MODE_AUTO = "auto_compaction_cutoff";
    public static final String UPLOAD_MODE_SINGLE_PUT = "single_put";
    public static final String UPLOAD_MODE_MULTIPART = "multipart";
    static final int INITIAL_PRESIGN_PART_LIMIT = 16;
    static final int MAX_REFRESH_PART_COUNT = 64;
    private static final int MAX_IDEMPOTENCY_KEY_LENGTH = 128;
    private static final int MAX_TITLE_LENGTH = 256;
    private static final Pattern SHA256_HEX = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern DEFINITION_REVISION = Pattern.compile("^[1-9][0-9]{0,17}$");
    private static final Logger LOG = LoggerFactory.getLogger(SessionImportService.class);

    private final SessionImportStore store;
    private final ObjectProvider<ToolPublicationObjectStore> objectsProvider;
    private final ManagedWorkspaceRegistry workspaces;
    private final ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider;
    private final SessionPolicyStore policyStore;
    private final HarnessConnector harness;
    private final ManagedAgentSettings settings;
    private final RequestDigests digests;
    private final ObjectMapper json;
    private final ObjectProvider<SessionImportCoordinator> coordinatorProvider;
    private final ObjectProvider<SessionImportStagingGc> stagingGcProvider;
    private final TransactionOperations transactions;
    private final Clock clock;

    public record InitiateRequest(
            String agentId,
            @Nullable String agentRevision,
            @Nullable String title,
            @Nullable WorkspaceSelection workspace,
            @Nullable String modelId,
            @Nullable String approvalMode,
            String sourceFormat,
            long expectedBytes,
            @Nullable String expectedSha256,
            @Nullable String hotContextMode) {
    }

    public record StartPart(int partNumber, String etag) {
    }

    public record StartRequest(@Nullable List<StartPart> parts, @Nullable String sha256) {
        public StartRequest {
            parts = parts == null ? null : List.copyOf(parts);
        }
    }

    public record UploadUrl(int partNumber, String url, String method, Map<String, String> headers, long expiresAt) {
        public UploadUrl {
            headers = headers == null ? Map.of() : Map.copyOf(headers);
        }
    }

    public record UploadPlan(String mode, int partSizeBytes, int partCount, List<UploadUrl> urls) {
        public UploadPlan {
            urls = urls == null ? List.of() : List.copyOf(urls);
        }
    }

    public record ProgressView(long processedBytes, long totalBytes,
            @Nullable Integer importedTurns, @Nullable Integer totalTurns) {
    }

    public record ImportView(
            String importId,
            String state,
            String phase,
            @Nullable String sessionId,
            @Nullable Long expiresAt,
            @Nullable UploadPlan upload,
            @Nullable ProgressView progress,
            @Nullable JsonNode report,
            @Nullable String failureCode,
            @Nullable String failureMessage,
            @Nullable JsonNode diagnostics) {
    }

    public record InitiateView(ImportView view, boolean replayed) {
    }

    public record StartView(ImportView view, boolean replayed) {
    }

    private record ResolvedTarget(
            String agentId,
            String agentRevision,
            @Nullable String agentDefinitionDigest,
            String approvalMode,
            @Nullable String toolProfile,
            @Nullable String modelId,
            @Nullable ManagedWorkspaceRegistry.ResolvedBinding workspaceBinding) {
    }

    @Autowired
    public SessionImportService(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ManagedWorkspaceRegistry workspaces,
            ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider,
            SessionPolicyStore policyStore,
            HarnessConnector harness,
            ManagedAgentSettings settings,
            RequestDigests digests,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SessionImportCoordinator> coordinatorProvider,
            ObjectProvider<SessionImportStagingGc> stagingGcProvider,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager) {
        this(store, objectsProvider, workspaces, definitionsProvider, policyStore, harness,
                settings, digests, json, coordinatorProvider, stagingGcProvider,
                new TransactionTemplate(transactionManager), Clock.systemUTC());
    }

    SessionImportService(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ManagedWorkspaceRegistry workspaces,
            ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider,
            SessionPolicyStore policyStore,
            HarnessConnector harness,
            ManagedAgentSettings settings,
            RequestDigests digests,
            ObjectMapper json,
            ObjectProvider<SessionImportCoordinator> coordinatorProvider,
            ObjectProvider<SessionImportStagingGc> stagingGcProvider,
            Clock clock) {
        this(store, objectsProvider, workspaces, definitionsProvider, policyStore, harness,
                settings, digests, json, coordinatorProvider, stagingGcProvider,
                TransactionOperations.withoutTransaction(), clock);
    }

    SessionImportService(
            SessionImportStore store,
            ObjectProvider<ToolPublicationObjectStore> objectsProvider,
            ManagedWorkspaceRegistry workspaces,
            ObjectProvider<ManagedAgentDefinitionStore> definitionsProvider,
            SessionPolicyStore policyStore,
            HarnessConnector harness,
            ManagedAgentSettings settings,
            RequestDigests digests,
            ObjectMapper json,
            ObjectProvider<SessionImportCoordinator> coordinatorProvider,
            ObjectProvider<SessionImportStagingGc> stagingGcProvider,
            TransactionOperations transactions,
            Clock clock) {
        this.store = store;
        this.objectsProvider = objectsProvider;
        this.workspaces = workspaces;
        this.definitionsProvider = definitionsProvider;
        this.policyStore = policyStore;
        this.harness = harness;
        this.settings = settings;
        this.digests = digests;
        this.json = json;
        this.coordinatorProvider = coordinatorProvider;
        this.stagingGcProvider = stagingGcProvider;
        this.transactions = transactions == null ? TransactionOperations.withoutTransaction() : transactions;
        this.clock = clock;
    }

    /** Whether Session import is enabled and backed by both Session Store and object storage. */
    public boolean isAvailable() {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        return importSettings != null && importSettings.isEnabled()
                && settings.getSessionStore().isEnabled()
                && objectsProvider != null && objectsProvider.getIfAvailable() != null;
    }

    /** Initiates a new Session import, allocating a staging OSS upload plan without creating a Session row. */
    public InitiateView initiate(String tenantId, String actorId, String idempotencyKey, InitiateRequest request) {
        ManagedAgentSettings.SessionImport importSettings = requireEnabled();
        ToolPublicationObjectStore objects = requireObjectStore();
        String validatedActor = requireActor(tenantId, actorId);
        validateIdempotencyKey(idempotencyKey);
        if (request == null) {
            throw new ManagedAgentException(400, "invalid_request", "Session import request is required.");
        }
        String agentId = requireAgentId(request.agentId());
        String sourceFormat = StringUtils.trimToEmpty(request.sourceFormat());
        if (!SOURCE_FORMAT_V1.equals(sourceFormat)) {
            throw new ManagedAgentException(400, "unsupported_source_format",
                    "Only sourceFormat '" + SOURCE_FORMAT_V1 + "' is supported.");
        }
        String hotContextMode = StringUtils.isBlank(request.hotContextMode())
                ? HOT_CONTEXT_MODE_AUTO : request.hotContextMode().trim();
        if (!HOT_CONTEXT_MODE_AUTO.equals(hotContextMode)) {
            throw new ManagedAgentException(400, "invalid_hot_context_mode",
                    "Only hotContextMode '" + HOT_CONTEXT_MODE_AUTO + "' is supported.");
        }
        long expectedBytes = request.expectedBytes();
        if (expectedBytes < 1L) {
            throw new ManagedAgentException(400, "invalid_expected_bytes",
                    "expectedBytes must be at least 1.");
        }
        if (expectedBytes > importSettings.getMaxImportBytes()) {
            throw new ManagedAgentException(413, "import_file_too_large",
                    "expectedBytes exceeds maximum import size of " + importSettings.getMaxImportBytes() + " bytes.");
        }
        String expectedSha256 = normalizeOptionalSha256(request.expectedSha256());
        String title = normalizeOptionalTitle(request.title());

        ResolvedTarget target = resolveSessionTargetInTx(
                tenantId, validatedActor, agentId, request.agentRevision(),
                request.workspace(), request.modelId(), request.approvalMode());

        String requestDigest = digests.digest(semanticInitiateMap(
                agentId, request.agentRevision(), title, request.workspace(),
                target.modelId(), request.approvalMode(), sourceFormat,
                expectedBytes, expectedSha256, hotContextMode));

        String importId = "imp_" + UUID.randomUUID().toString().replace("-", "");
        String stagingKey = stagingKey(importSettings.getOssKeyPrefix(), tenantId, importId);
        boolean multipart = expectedBytes > importSettings.getSinglePutMaxBytes();
        int partSizeBytes = multipart ? importSettings.getPartSizeBytes() : (int) expectedBytes;
        int partCount = multipart ? (int) ((expectedBytes + partSizeBytes - 1L) / partSizeBytes) : 1;
        String uploadMode = multipart ? UPLOAD_MODE_MULTIPART : UPLOAD_MODE_SINGLE_PUT;

        String createdMultipartUploadId = null;
        if (multipart) {
            createdMultipartUploadId = initiateMultipartUpload(objects, stagingKey);
        }

        long now = clock.millis();
        long deadline = now + positiveMillis(importSettings.getUploadTtl(), Duration.ofHours(1));
        Map<String, Object> storedRequest = new LinkedHashMap<>();
        storedRequest.put("agentId", target.agentId());
        if (StringUtils.isNotBlank(request.agentRevision())) {
            storedRequest.put("agentRevision", request.agentRevision().trim());
        }
        storedRequest.put("pinnedAgentRevision", target.agentRevision());
        if (target.toolProfile() != null) {
            storedRequest.put("pinnedToolProfile", target.toolProfile());
        }
        if (target.approvalMode() != null) {
            storedRequest.put("pinnedApprovalMode", target.approvalMode());
        }
        if (title != null) {
            storedRequest.put("title", title);
        }
        if (request.workspace() != null) {
            storedRequest.put("workspaceId", request.workspace().workspaceId());
            if (StringUtils.isNotBlank(request.workspace().cwdRelative())) {
                storedRequest.put("cwdRelative", request.workspace().cwdRelative());
            }
        }
        if (target.modelId() != null) {
            storedRequest.put("modelId", target.modelId());
        }
        if (StringUtils.isNotBlank(request.approvalMode())) {
            storedRequest.put("approvalMode", request.approvalMode().trim());
        }
        storedRequest.put("sourceFormat", sourceFormat);
        storedRequest.put("expectedBytes", expectedBytes);
        if (expectedSha256 != null) {
            storedRequest.put("expectedSha256", expectedSha256);
        }
        storedRequest.put("hotContextMode", hotContextMode);
        storedRequest.put("stagingKey", stagingKey);
        storedRequest.put("uploadMode", uploadMode);
        storedRequest.put("partSizeBytes", partSizeBytes);
        storedRequest.put("partCount", partCount);
        if (createdMultipartUploadId != null) {
            storedRequest.put("multipartUploadId", createdMultipartUploadId);
        }

        InitiateAdmission admission;
        try {
            admission = store.initiate(new InitiateCommand(
                    importId,
                    tenantId,
                    validatedActor,
                    request.workspace() == null ? null : request.workspace().workspaceId(),
                    idempotencyKey,
                    requestDigest,
                    writeJson(storedRequest),
                    deadline,
                    importSettings.getMaxConcurrentPerTenant()));
        } catch (RuntimeException error) {
            if (createdMultipartUploadId != null) {
                abortMultipartQuietly(objects, stagingKey, createdMultipartUploadId);
            }
            throw error;
        }
        if (admission.replayed() && createdMultipartUploadId != null) {
            abortMultipartQuietly(objects, stagingKey, createdMultipartUploadId);
        }

        ImportRecord record = admission.record();
        if (record.phase() == Phase.AWAITING_UPLOAD
                && record.deadline() != null && record.deadline() <= clock.millis()) {
            store.expireAwaitingUploads(SessionImportStagingGc.SWEEP_BATCH_SIZE);
            record = store.findForActor(tenantId, validatedActor, record.importId()).orElse(record);
        }
        UploadPlan uploadPlan = record.phase() == Phase.AWAITING_UPLOAD
                && (record.deadline() == null || record.deadline() > clock.millis())
                ? buildInitialUploadPlan(record, objects, importSettings)
                : null;
        return new InitiateView(toView(record, uploadPlan), admission.replayed());
    }

    /** Refreshes short-lived presigned PUT URLs for an awaiting single_put or multipart import. */
    public UploadPlan refreshUploadUrls(String tenantId, String actorId, String importId,
            @Nullable List<Integer> partNumbers) {
        ManagedAgentSettings.SessionImport importSettings = requireEnabled();
        ToolPublicationObjectStore objects = requireObjectStore();
        String validatedActor = requireActor(tenantId, actorId);
        ImportRecord record = requireActorRecord(tenantId, validatedActor, importId);
        if (record.phase() == Phase.EXPIRED
                || (record.phase() == Phase.AWAITING_UPLOAD
                        && record.deadline() != null && record.deadline() <= clock.millis())) {
            throw new ManagedAgentException(410, "session_import_expired",
                    "Session import upload window has expired.");
        }
        if (record.phase() != Phase.AWAITING_UPLOAD) {
            throw new ManagedAgentException(409, "session_import_not_awaiting_upload",
                    "Upload URLs can only be refreshed while awaiting upload.");
        }
        JsonNode req = parseJson(record.requestJson());
        String uploadMode = textOrNull(req, "uploadMode");
        String stagingKey = textOrNull(req, "stagingKey");
        int partCount = req.path("partCount").asInt(0);
        int partSizeBytes = req.path("partSizeBytes").asInt(0);
        if (UPLOAD_MODE_SINGLE_PUT.equals(uploadMode)) {
            if (partNumbers != null && !partNumbers.isEmpty()) {
                if (partNumbers.size() > MAX_REFRESH_PART_COUNT) {
                    throw new ManagedAgentException(400, "invalid_part_numbers",
                            "partNumbers must contain between 1 and " + MAX_REFRESH_PART_COUNT + " entries.");
                }
                for (Integer partNumber : partNumbers) {
                    if (partNumber == null || partNumber != 1) {
                        throw new ManagedAgentException(400, "invalid_part_numbers",
                                "Each partNumber must be 1 for single_put Session imports.");
                    }
                }
            }
            if (StringUtils.isBlank(stagingKey)) {
                throw new IllegalStateException("Session import staging metadata is incomplete.");
            }
            int effectiveSize = partSizeBytes > 0 ? partSizeBytes : req.path("expectedBytes").asInt(0);
            Instant expiresAt = presignExpiry(record.deadline(), importSettings);
            URI signed = presignSinglePut(objects, stagingKey, expiresAt);
            return new UploadPlan(UPLOAD_MODE_SINGLE_PUT, effectiveSize, 1, List.of(
                    new UploadUrl(1, signed.toString(), "PUT",
                            Map.of("Content-Type", "application/octet-stream"), expiresAt.toEpochMilli())));
        }
        if (!UPLOAD_MODE_MULTIPART.equals(uploadMode)) {
            throw new ManagedAgentException(400, "session_import_not_multipart",
                    "Unsupported Session import upload mode for URL refresh.");
        }
        if (partNumbers == null || partNumbers.isEmpty() || partNumbers.size() > MAX_REFRESH_PART_COUNT) {
            throw new ManagedAgentException(400, "invalid_part_numbers",
                    "partNumbers must contain between 1 and " + MAX_REFRESH_PART_COUNT + " entries.");
        }
        String uploadId = textOrNull(req, "multipartUploadId");
        if (StringUtils.isBlank(stagingKey) || StringUtils.isBlank(uploadId) || partCount < 1) {
            throw new IllegalStateException("Multipart Session import metadata is incomplete.");
        }
        List<Integer> validatedParts = new ArrayList<>(partNumbers.size());
        Set<Integer> seen = new HashSet<>();
        for (Integer partNumber : partNumbers) {
            if (partNumber == null || partNumber < 1 || partNumber > partCount) {
                throw new ManagedAgentException(400, "invalid_part_numbers",
                        "Each partNumber must be between 1 and " + partCount + ".");
            }
            if (seen.add(partNumber)) {
                validatedParts.add(partNumber);
            }
        }
        validatedParts.sort(Integer::compareTo);
        Instant expiresAt = presignExpiry(record.deadline(), importSettings);
        List<UploadUrl> urls = new ArrayList<>(validatedParts.size());
        for (int partNumber : validatedParts) {
            URI signed = presignPart(objects, stagingKey, uploadId, partNumber, expiresAt);
            urls.add(new UploadUrl(partNumber, signed.toString(), "PUT",
                    Map.of("Content-Type", "application/octet-stream"), expiresAt.toEpochMilli()));
        }
        return new UploadPlan(UPLOAD_MODE_MULTIPART, partSizeBytes, partCount, urls);
    }

    /** Completes OSS staging verification, creates the {@code IMPORTING} Session, and queues Harness execution. */
    public StartView start(String tenantId, String actorId, String importId, @Nullable StartRequest request) {
        ManagedAgentSettings.SessionImport importSettings = requireEnabled();
        ToolPublicationObjectStore objects = requireObjectStore();
        String validatedActor = requireActor(tenantId, actorId);
        ImportRecord current = requireActorRecord(tenantId, validatedActor, importId);
        JsonNode reqNode = parseJson(current.requestJson());
        JsonNode resNode = parseJson(current.resultJson());

        String uploadMode = textOrNull(reqNode, "uploadMode");
        int partCount = reqNode.path("partCount").asInt(1);
        long expectedBytes = reqNode.path("expectedBytes").asLong(-1L);
        String initiatedSha = textOrNull(reqNode, "expectedSha256");
        String requestSha = request == null ? null : normalizeOptionalSha256(request.sha256());
        if (initiatedSha != null && requestSha != null && !initiatedSha.equals(requestSha)) {
            throw new ManagedAgentException(400, "source_digest_mismatch",
                    "Start sha256 does not match expectedSha256 supplied at initiation.");
        }
        String effectiveSha = requestSha != null ? requestSha : initiatedSha;
        List<CompletedPart> completedParts = validateStartParts(uploadMode, partCount, request);
        String startDigest = digests.digest(semanticStartMap(completedParts, effectiveSha));

        if (current.phase() == Phase.EXPIRED) {
            throw new ManagedAgentException(410, "session_import_expired",
                    "Session import upload window has expired.");
        }
        if (current.phase() != Phase.AWAITING_UPLOAD) {
            String recordedDigest = textOrNull(resNode, "startRequestDigest");
            if (recordedDigest != null && recordedDigest.equals(startDigest)
                    && current.phase() != Phase.CANCELLED) {
                return new StartView(toView(current, null), true);
            }
            if (recordedDigest != null && !recordedDigest.equals(startDigest)) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "Session import was already started with different parameters.");
            }
            throw new ManagedAgentException(409, "session_import_not_awaiting_upload",
                    "Session import cannot be started from phase " + current.phase().wireValue() + ".");
        }
        if (current.deadline() != null && current.deadline() <= clock.millis()) {
            store.expireAwaitingUploads(SessionImportStagingGc.SWEEP_BATCH_SIZE);
            throw new ManagedAgentException(410, "session_import_expired",
                    "Session import upload window has expired.");
        }

        // Re-validate Workspace/Agent/Model permissions right before admission (TOCTOU defense).
        String agentId = textOrNull(reqNode, "agentId");
        String pinnedAgentRevision = textOrNull(reqNode, "pinnedAgentRevision");
        String agentRevision = "qwen-code".equals(agentId)
                ? textOrNull(reqNode, "agentRevision")
                : (pinnedAgentRevision != null ? pinnedAgentRevision : textOrNull(reqNode, "agentRevision"));
        String workspaceId = textOrNull(reqNode, "workspaceId");
        String cwdRelative = textOrNull(reqNode, "cwdRelative");
        WorkspaceSelection workspaceSelection = workspaceId == null
                ? null : new WorkspaceSelection(workspaceId, cwdRelative == null ? "." : cwdRelative);
        String modelId = textOrNull(reqNode, "modelId");
        String approvalMode = textOrNull(reqNode, "approvalMode");
        String title = textOrNull(reqNode, "title");

        // Validate Workspace/Agent/Model permissions before spending OSS I/O, then re-validate
        // atomically under the ma_workspace FOR SHARE lock inside the startImport transaction.
        resolveSessionTargetInTx(
                tenantId, validatedActor, agentId, agentRevision, workspaceSelection, modelId, approvalMode);

        String stagingKey = textOrNull(reqNode, "stagingKey");
        String uploadId = textOrNull(reqNode, "multipartUploadId");
        if (StringUtils.isBlank(stagingKey)) {
            throw new IllegalStateException("Session import stagingKey is missing.");
        }
        if (UPLOAD_MODE_MULTIPART.equals(uploadMode)) {
            completeMultipartIdempotent(objects, stagingKey, uploadId, completedParts);
        }
        long actualBytes = verifyStagedObjectSize(objects, stagingKey, expectedBytes, importSettings);

        String sessionId = UUID.randomUUID().toString();
        StartAdmission admission = transactions.execute(status -> {
            ResolvedTarget target = resolveSessionTarget(
                    tenantId, validatedActor, agentId, agentRevision, workspaceSelection, modelId, approvalMode);
            ManagedWorkspaceRegistry.ResolvedBinding binding = target.workspaceBinding();
            ContextBinding contextBinding = binding == null ? null : binding.binding();
            StartSessionSpec spec = new StartSessionSpec(
                    sessionId,
                    target.agentId(),
                    target.agentRevision(),
                    target.agentDefinitionDigest(),
                    title,
                    target.approvalMode(),
                    target.toolProfile(),
                    validatedActor,
                    validatedActor,
                    contextBinding == null,
                    contextBinding,
                    binding == null ? null : binding.configRef(),
                    binding == null ? null : binding.policyRef(),
                    target.modelId(),
                    null,
                    null,
                    null,
                    null,
                    false,
                    startDigest,
                    actualBytes,
                    effectiveSha);
            return store.startImport(tenantId, validatedActor, importId, spec);
        });
        if (admission == null) {
            throw new IllegalStateException("Session import start transaction returned no admission.");
        }
        if (!admission.replayed()) {
            SessionImportCoordinator coordinator =
                    coordinatorProvider == null ? null : coordinatorProvider.getIfAvailable();
            if (coordinator != null) {
                coordinator.wakePollers();
            }
        }
        return new StartView(toView(admission.record(), null), admission.replayed());
    }

    /** Returns the current actor-scoped status, progress, and diagnostics of a Session import. */
    public ImportView get(String tenantId, String actorId, String importId) {
        requireEnabled();
        String validatedActor = requireActor(tenantId, actorId);
        ImportRecord record = requireActorRecord(tenantId, validatedActor, importId);
        return toView(record, null);
    }

    /** Idempotently cancels an awaiting or in-flight Session import and cleans up staging resources. */
    public ImportView cancel(String tenantId, String actorId, String importId) {
        requireEnabled();
        String validatedActor = requireActor(tenantId, actorId);
        ImportRecord cancelled = store.cancel(tenantId, validatedActor, importId);
        SessionImportStagingGc gc = stagingGcProvider == null ? null : stagingGcProvider.getIfAvailable();
        if (gc != null) {
            gc.cleanupRecordQuietly(cancelled);
        }
        return toView(cancelled, null);
    }

    private ResolvedTarget resolveSessionTargetInTx(String tenantId, String actorId, String agentId,
            @Nullable String requestedRevision, @Nullable WorkspaceSelection workspaceSelection,
            @Nullable String requestedModelId, @Nullable String requestedApprovalMode) {
        ResolvedTarget resolved = transactions.execute(status -> resolveSessionTarget(
                tenantId, actorId, agentId, requestedRevision, workspaceSelection,
                requestedModelId, requestedApprovalMode));
        if (resolved == null) {
            throw new IllegalStateException("Session import target resolution returned null.");
        }
        return resolved;
    }

    private ResolvedTarget resolveSessionTarget(String tenantId, String actorId, String agentId,
            @Nullable String requestedRevision, @Nullable WorkspaceSelection workspaceSelection,
            @Nullable String requestedModelId, @Nullable String requestedApprovalMode) {
        ManagedWorkspaceRegistry.ResolvedBinding resolvedBinding = null;
        boolean workspaceBound = workspaceSelection != null;
        boolean sshWorkspace = false;
        if (workspaceSelection != null) {
            var summary = workspaces.findReadable(tenantId, actorId, workspaceSelection.workspaceId());
            if (summary == null) {
                throw new ManagedAgentException(404, "workspace_not_found", "Workspace was not found.");
            }
            if (!summary.canCreateSession()) {
                throw new ManagedAgentException(403, "workspace_forbidden", "Workspace cannot be used.");
            }
            resolvedBinding = workspaces.resolveForCreation(tenantId, actorId, workspaceSelection);
            sshWorkspace = store.verifyStorageOpenForAdmission(tenantId, resolvedBinding.binding().getStorageId());
        }

        String resolvedRevision;
        String digest;
        String compiledApprovalMode;
        String toolProfile;
        boolean compiledMcp = false;
        String normalizedRevision = StringUtils.isBlank(requestedRevision) ? null : requestedRevision.trim();
        if ("qwen-code".equals(agentId)) {
            if (normalizedRevision != null && !normalizedRevision.equals(settings.getAgentRevision())) {
                throw new ManagedAgentException(400, "unsupported_feature",
                        "Only the current agent revision can be selected.");
            }
            resolvedRevision = settings.getAgentRevision();
            digest = null;
            compiledApprovalMode = settings.getHarness().getApprovalMode();
            toolProfile = resolveBuiltInToolProfile(resolvedBinding);
        } else {
            ManagedAgentDefinitionStore definitions =
                    definitionsProvider == null ? null : definitionsProvider.getIfAvailable();
            if (definitions == null) {
                throw ManagedAgentDefinitionStore.notFound();
            }
            ManagedAgentDefinitionStore.DefinitionRevision def = resolveDefinitionRevision(
                    definitions, tenantId, agentId, requestedRevision);
            AgentDefinitionCompiler.Compiled compiled = AgentDefinitionCompiler.compile(
                    def.definitionJson(),
                    workspaceBound,
                    settings.getHarness().getApprovalMode(),
                    settings.getDefinitionToolProfiles(),
                    settings.getDefinitionModels());
            resolvedRevision = Long.toString(def.revision());
            digest = def.digest();
            compiledApprovalMode = compiled.approvalMode();
            toolProfile = compiled.toolProfile();
            compiledMcp = !compiled.mcpServers().isEmpty();
        }

        boolean externalWorkspace = resolvedBinding != null && workspaces.isExternal(resolvedBinding.binding());
        if (digest != null) {
            if (externalWorkspace) {
                if (!WorkspaceToolProfiles.isExternal(toolProfile)
                        || !externalProfileAllowedOrRefuse(resolvedBinding.binding(), toolProfile)) {
                    throw new ManagedAgentException(409, "workspace_execution_unavailable",
                            "Workspace execution is unavailable for this external workspace.");
                }
            } else if (WorkspaceToolProfiles.isExternal(toolProfile)) {
                throw new ManagedAgentException(409, "workspace_execution_unavailable",
                        "External workspace tool profile requires an external workspace.");
            }
        }
        if (sshWorkspace) {
            if (!WorkspaceToolProfiles.FILES.equals(toolProfile)
                    && !WorkspaceToolProfiles.isPublicShell(toolProfile)) {
                throw new ManagedAgentException(409, "workspace_execution_unavailable",
                        "Workspace execution is unavailable for this SSH workspace.");
            }
            if (compiledMcp) {
                throw new ManagedAgentException(409, "workspace_execution_unavailable",
                        "MCP servers are unavailable for this SSH workspace.");
            }
        }

        boolean approvalSelectionSupported = WorkspaceToolProfiles.isExternalShell(toolProfile)
                ? harness.supportsExternalShellApprovalSelection()
                : harness.supportsApprovalSelection();
        String effectiveApprovalMode = resolveApprovalMode(
                toolProfile, digest != null, compiledApprovalMode, requestedApprovalMode, approvalSelectionSupported);
        // A pinned Shell definition must start from an asking policy (#13271), as at creation.
        if (externalWorkspace
                && (!WorkspaceToolProfiles.admitsExternalApprovalMode(toolProfile, effectiveApprovalMode)
                        || (WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                                toolProfile, effectiveApprovalMode)
                                && (digest != null
                                        || !harness.supportsExternalShellApprovalSelection())))) {
            throw new ManagedAgentException(409, "workspace_execution_unavailable",
                    "Approval mode '" + effectiveApprovalMode + "' is not available for this external workspace.");
        }
        boolean privateRootEnabled = settings.getRuntimeBroker() != null
                && settings.getRuntimeBroker().privateRootfs() != null;
        if (resolvedBinding != null && privateRootEnabled && !externalWorkspace && !sshWorkspace) {
            if (!settings.getHarness().isWorkspaceShellEnabled()
                    || !"qwen-code".equals(agentId)
                    || digest != null
                    || !WorkspaceToolProfiles.SHELL.equals(toolProfile)
                    || !".".equals(resolvedBinding.binding().getCwdRelative())
                    || !Set.of("default", "auto-edit").contains(effectiveApprovalMode)) {
                throw new ManagedAgentException(409, WorkspaceExecutionProfile.CONFINEMENT_DENIED,
                        "This Workspace Session cannot use private-root foreground Shell.");
            }
            toolProfile = WorkspaceToolProfiles.CONFINED_SHELL;
        }
        String effectiveModelId = resolveModelId(tenantId, actorId, requestedModelId);

        return new ResolvedTarget(agentId, resolvedRevision, digest,
                effectiveApprovalMode, toolProfile, effectiveModelId, resolvedBinding);
    }

    @Nullable
    private String resolveBuiltInToolProfile(@Nullable ManagedWorkspaceRegistry.ResolvedBinding binding) {
        if (binding == null) {
            return null;
        }
        ContextBinding context = binding.binding();
        if (workspaces.isExternal(context)) {
            if (externalProfileAllowedOrRefuse(context, WorkspaceToolProfiles.EXTERNAL_SHELL)) {
                return WorkspaceToolProfiles.EXTERNAL_SHELL;
            }
            if (externalProfileAllowedOrRefuse(context, WorkspaceToolProfiles.EXTERNAL_FILES)) {
                return WorkspaceToolProfiles.EXTERNAL_FILES;
            }
            throw new ManagedAgentException(409, "workspace_execution_unavailable",
                    "Workspace execution is unavailable for this external workspace.");
        }
        if (settings.getHarness().isWorkspaceShellEnabled()) {
            return WorkspaceToolProfiles.SHELL;
        }
        return WorkspaceToolProfiles.FILES;
    }

    private boolean externalProfileAllowedOrRefuse(ContextBinding context, @Nullable String profile) {
        if (!WorkspaceToolProfiles.isExternal(profile)) {
            return false;
        }
        try {
            return WorkspaceToolProfiles.isExternalShell(profile)
                    ? workspaces.externalShellAllowed(context)
                    : workspaces.externalFilesAllowed(context);
        } catch (RuntimeBrokerException unreadable) {
            return false;
        }
    }

    private String resolveApprovalMode(@Nullable String toolProfile, boolean pinnedDefinition,
            @Nullable String compiledApprovalMode, @Nullable String requestedApprovalMode,
            boolean approvalSelectionSupported) {
        String baseMode = StringUtils.isBlank(compiledApprovalMode) ? "yolo" : compiledApprovalMode;
        if (StringUtils.isBlank(requestedApprovalMode)) {
            return baseMode;
        }
        String normalized = requestedApprovalMode.trim().toLowerCase(Locale.ROOT);
        if (!WorkspaceToolProfiles.supportsApprovalMode(normalized)) {
            throw new ManagedAgentException(400, "invalid_approval_mode",
                    "Unsupported approvalMode: " + requestedApprovalMode + ".");
        }
        if (toolProfile == null) {
            if (!normalized.equals(baseMode)) {
                throw new ManagedAgentException(400, "invalid_approval_mode",
                        "Approval mode override requires a Workspace-bound Session.");
            }
            return normalized;
        }
        List<String> allowed = WorkspaceToolProfiles.creationApprovalModes(
                toolProfile, pinnedDefinition, baseMode, approvalSelectionSupported);
        if (!allowed.contains(normalized)) {
            throw new ManagedAgentException(400, "invalid_approval_mode",
                    "Approval mode '" + normalized + "' is not permitted for this Agent and Workspace.");
        }
        return normalized;
    }

    @Nullable
    private String resolveModelId(String tenantId, String actorId, @Nullable String requestedModelId) {
        if (StringUtils.isBlank(requestedModelId)) {
            return null;
        }
        if (!harness.supportsModelSelection()) {
            throw new ManagedAgentException(409, "unsupported_feature",
                    "Initial model selection is unavailable.");
        }
        if (!settings.getHarness().isWorkspaceFilesEnabled()) {
            throw new ManagedAgentException(400, "unsupported_model",
                    "Model selection requires Workspace files.");
        }
        String trimmed = requestedModelId.trim();
        List<WebShellModelOption> options = policyStore.modelOptions(
                tenantId, actorId, harness.supportsHostModelCatalog(), harness.supportsModelReasoning());
        for (WebShellModelOption option : options) {
            if (trimmed.equals(option.modelId())) {
                return trimmed;
            }
        }
        throw new ManagedAgentException(400, "invalid_model_id",
                "Model '" + trimmed + "' is not in the configured model catalog.");
    }

    private ManagedAgentDefinitionStore.DefinitionRevision resolveDefinitionRevision(
            ManagedAgentDefinitionStore definitions, String tenantId, String agentId,
            @Nullable String requestedRevision) {
        if (StringUtils.isBlank(requestedRevision)) {
            return definitions.latest(tenantId, agentId)
                    .orElseThrow(ManagedAgentDefinitionStore::notFound);
        }
        String trimmed = requestedRevision.trim();
        if (!DEFINITION_REVISION.matcher(trimmed).matches()) {
            throw new ManagedAgentException(400, "invalid_agent_revision",
                    "Agent revision must be a positive integer.");
        }
        return definitions.find(tenantId, agentId, Long.parseLong(trimmed))
                .orElseThrow(ManagedAgentDefinitionStore::notFound);
    }

    private UploadPlan buildInitialUploadPlan(ImportRecord record, ToolPublicationObjectStore objects,
            ManagedAgentSettings.SessionImport importSettings) {
        JsonNode req = parseJson(record.requestJson());
        String uploadMode = textOrNull(req, "uploadMode");
        String stagingKey = textOrNull(req, "stagingKey");
        int partSizeBytes = req.path("partSizeBytes").asInt(0);
        int partCount = req.path("partCount").asInt(1);
        Instant expiresAt = presignExpiry(record.deadline(), importSettings);
        List<UploadUrl> urls = new ArrayList<>();
        if (UPLOAD_MODE_SINGLE_PUT.equals(uploadMode)) {
            URI signed = presignSinglePut(objects, stagingKey, expiresAt);
            urls.add(new UploadUrl(1, signed.toString(), "PUT",
                    Map.of("Content-Type", "application/octet-stream"), expiresAt.toEpochMilli()));
        } else {
            String uploadId = textOrNull(req, "multipartUploadId");
            int initialCount = Math.min(partCount, INITIAL_PRESIGN_PART_LIMIT);
            for (int part = 1; part <= initialCount; part++) {
                URI signed = presignPart(objects, stagingKey, uploadId, part, expiresAt);
                urls.add(new UploadUrl(part, signed.toString(), "PUT",
                        Map.of("Content-Type", "application/octet-stream"), expiresAt.toEpochMilli()));
            }
        }
        return new UploadPlan(uploadMode, partSizeBytes, partCount, urls);
    }

    private List<CompletedPart> validateStartParts(@Nullable String uploadMode, int partCount,
            @Nullable StartRequest request) {
        if (UPLOAD_MODE_SINGLE_PUT.equals(uploadMode)) {
            if (request != null && request.parts() != null && !request.parts().isEmpty()) {
                throw new ManagedAgentException(400, "invalid_upload_parts",
                        "single_put Session imports do not accept multipart part lists.");
            }
            return List.of();
        }
        if (request == null || request.parts() == null || request.parts().size() != partCount) {
            throw new ManagedAgentException(400, "invalid_upload_parts",
                    "Multipart Session import start requires exactly " + partCount + " uploaded parts.");
        }
        List<CompletedPart> completed = new ArrayList<>(partCount);
        Set<Integer> seen = new HashSet<>();
        for (StartPart part : request.parts()) {
            if (part == null || part.partNumber() < 1 || part.partNumber() > partCount
                    || StringUtils.isBlank(part.etag()) || !seen.add(part.partNumber())) {
                throw new ManagedAgentException(400, "invalid_upload_parts",
                        "Multipart parts must cover unique partNumbers 1.." + partCount + " with non-blank etags.");
            }
            completed.add(new CompletedPart(part.partNumber(), part.etag().trim()));
        }
        completed.sort(Comparator.comparingInt(CompletedPart::partNumber));
        return List.copyOf(completed);
    }

    private void completeMultipartIdempotent(ToolPublicationObjectStore objects, String stagingKey,
            @Nullable String uploadId, List<CompletedPart> parts) {
        if (StringUtils.isBlank(uploadId)) {
            throw new IllegalStateException("Multipart uploadId is missing.");
        }
        try {
            objects.completeMultipartUpload(stagingKey, uploadId, parts);
        } catch (ToolPublicationStorageException error) {
            // If a previous attempt already completed the multipart assembly before SQL committed,
            // verify the assembled object exists cleanly before surfacing an error.
            try {
                if (objects.objectSize(stagingKey) > 0L) {
                    return;
                }
            } catch (RuntimeException ignored) {
                // Fall through and report the original completion failure.
            }
            if (error.getReason() == ToolPublicationStorageException.Reason.NOT_FOUND
                    || error.getReason() == ToolPublicationStorageException.Reason.INVALID_REQUEST) {
                throw new ManagedAgentException(400, "import_upload_incomplete",
                        "Uploaded multipart chunks could not be assembled.", error);
            }
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not complete the Session import upload.", error);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_upload_parts", error.getMessage(), error);
        }
    }

    private long verifyStagedObjectSize(ToolPublicationObjectStore objects, String stagingKey,
            long expectedBytes, ManagedAgentSettings.SessionImport importSettings) {
        long actualBytes;
        try {
            actualBytes = objects.objectSize(stagingKey);
        } catch (ToolPublicationStorageException error) {
            if (error.getReason() == ToolPublicationStorageException.Reason.NOT_FOUND) {
                throw new ManagedAgentException(400, "import_source_not_uploaded",
                        "Staged Session import object was not found in object storage.", error);
            }
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not read staged Session import metadata.", error);
        } catch (NoSuchElementException error) {
            throw new ManagedAgentException(400, "import_source_not_uploaded",
                    "Staged Session import object was not found in object storage.", error);
        }
        if (actualBytes < 1L || actualBytes > importSettings.getMaxImportBytes()) {
            throw new ManagedAgentException(400, "import_source_size_mismatch",
                    "Uploaded Session import size (" + actualBytes + " bytes) is outside allowed limits.");
        }
        if (expectedBytes > 0L && actualBytes != expectedBytes) {
            throw new ManagedAgentException(400, "import_source_size_mismatch",
                    "Uploaded Session import size (" + actualBytes
                            + " bytes) does not match declared expectedBytes (" + expectedBytes + " bytes).");
        }
        return actualBytes;
    }

    private String initiateMultipartUpload(ToolPublicationObjectStore objects, String stagingKey) {
        try {
            return objects.initiateMultipartUpload(stagingKey);
        } catch (ToolPublicationStorageException | UnsupportedOperationException error) {
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not initiate multipart upload for Session import.", error);
        }
    }

    private URI presignSinglePut(ToolPublicationObjectStore objects, String stagingKey, Instant expiresAt) {
        try {
            return objects.presign(stagingKey, "PUT", expiresAt);
        } catch (ToolPublicationStorageException | UnsupportedOperationException error) {
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not sign upload URL for Session import.", error);
        }
    }

    private URI presignPart(ToolPublicationObjectStore objects, String stagingKey, String uploadId,
            int partNumber, Instant expiresAt) {
        try {
            return objects.presignPart(stagingKey, uploadId, partNumber, expiresAt);
        } catch (ToolPublicationStorageException | UnsupportedOperationException error) {
            throw new ManagedAgentException(503, "import_storage_unavailable",
                    "Object storage could not sign multipart URL for Session import.", error);
        }
    }

    private void abortMultipartQuietly(ToolPublicationObjectStore objects, String stagingKey, String uploadId) {
        try {
            objects.abortMultipartUpload(stagingKey, uploadId);
        } catch (RuntimeException error) {
            LOG.warn("Could not abort unused multipart upload key={} failure={}", stagingKey, error.getMessage());
        }
    }

    private ImportView toView(ImportRecord record, @Nullable UploadPlan uploadPlan) {
        JsonNode result = parseJson(record.resultJson());
        JsonNode req = parseJson(record.requestJson());
        String publicSessionId = "SUCCEEDED".equals(record.state()) ? record.sessionId() : null;
        Long expiresAt = record.phase() == Phase.AWAITING_UPLOAD ? record.deadline() : null;

        ProgressView progress = null;
        if (record.phase() != Phase.AWAITING_UPLOAD && record.phase() != Phase.EXPIRED) {
            long processed = result.path("processedBytes").asLong(0L);
            long total = result.path("totalBytes").asLong(req.path("expectedBytes").asLong(0L));
            Integer importedTurns = result.has("importedTurns") && result.path("importedTurns").isIntegralNumber()
                    ? result.path("importedTurns").asInt() : null;
            Integer totalTurns = result.has("totalTurns") && result.path("totalTurns").isIntegralNumber()
                    ? result.path("totalTurns").asInt() : null;
            progress = new ProgressView(processed, total, importedTurns, totalTurns);
        }

        JsonNode report = result.path("report").isObject() ? result.path("report") : null;
        String failureMessage = textOrNull(result, "failureMessage");
        JsonNode diagnostics = result.path("diagnostics").isArray()
                ? result.path("diagnostics")
                : (report != null && report.path("diagnostics").isArray() ? report.path("diagnostics") : null);
        return new ImportView(
                record.importId(),
                record.state().toLowerCase(Locale.ROOT),
                record.phase().wireValue(),
                publicSessionId,
                expiresAt,
                uploadPlan,
                progress,
                report,
                record.failureCode(),
                failureMessage,
                diagnostics);
    }

    private Instant presignExpiry(@Nullable Long deadlineMs, ManagedAgentSettings.SessionImport importSettings) {
        long now = clock.millis();
        if (deadlineMs != null && deadlineMs <= now) {
            throw new ManagedAgentException(410, "session_import_expired",
                    "Session import upload window has expired.");
        }
        long ttlMs = positiveMillis(importSettings.getPresignTtl(), Duration.ofMinutes(15));
        long target = now + ttlMs;
        if (deadlineMs != null) {
            target = Math.min(target, deadlineMs);
        }
        return Instant.ofEpochMilli(target);
    }

    private ImportRecord requireActorRecord(String tenantId, String actorId, String importId) {
        if (StringUtils.isBlank(importId)) {
            throw new ManagedAgentException(404, "session_import_not_found",
                    "The Session import was not found.");
        }
        return store.findForActor(tenantId, actorId, importId)
                .orElseThrow(() -> new ManagedAgentException(404, "session_import_not_found",
                        "The Session import was not found."));
    }

    private ManagedAgentSettings.SessionImport requireEnabled() {
        ManagedAgentSettings.SessionImport importSettings = settings.getSessionImport();
        if (importSettings == null || !importSettings.isEnabled()) {
            throw new ManagedAgentException(409, "session_import_disabled",
                    "Cloud-native JSONL Session import is disabled.");
        }
        if (!settings.getSessionStore().isEnabled()) {
            throw new ManagedAgentException(503, "session_import_unavailable",
                    "Session import requires the Managed Session Store.");
        }
        return importSettings;
    }

    private ToolPublicationObjectStore requireObjectStore() {
        ToolPublicationObjectStore objects = objectsProvider == null ? null : objectsProvider.getIfAvailable();
        if (objects == null) {
            throw new ManagedAgentException(503, "session_import_unavailable",
                    "Session import requires object storage.");
        }
        return objects;
    }

    private static String requireActor(String tenantId, @Nullable String actorId) {
        if (StringUtils.isBlank(actorId)) {
            throw new ManagedAgentException(401, "actor_required", "A trusted actor is required.");
        }
        try {
            return new WorkspaceActor(tenantId, actorId).getActorId();
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_actor", error.getMessage(), error);
        }
    }

    private static void validateIdempotencyKey(@Nullable String idempotencyKey) {
        if (StringUtils.isBlank(idempotencyKey) || idempotencyKey.length() > MAX_IDEMPOTENCY_KEY_LENGTH) {
            throw new ManagedAgentException(400, "invalid_idempotency_key",
                    "Idempotency-Key must be 1-" + MAX_IDEMPOTENCY_KEY_LENGTH + " printable ASCII characters.");
        }
        for (int index = 0; index < idempotencyKey.length(); index++) {
            char ch = idempotencyKey.charAt(index);
            if (ch < 33 || ch > 126) {
                throw new ManagedAgentException(400, "invalid_idempotency_key",
                        "Idempotency-Key must contain only printable non-whitespace ASCII characters.");
            }
        }
    }

    private static String requireAgentId(@Nullable String agentId) {
        if (StringUtils.isBlank(agentId)) {
            throw new ManagedAgentException(400, "invalid_agent_id", "agentId is required.");
        }
        String trimmed = agentId.trim();
        try {
            BrokerValues.requireShortId(trimmed, "agentId");
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_agent_id", error.getMessage(), error);
        }
        return trimmed;
    }

    @Nullable
    private static String normalizeOptionalSha256(@Nullable String value) {
        if (StringUtils.isBlank(value)) {
            return null;
        }
        String normalized = value.trim().toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(normalized).matches()) {
            throw new ManagedAgentException(400, "invalid_sha256",
                    "sha256 must be 64 hexadecimal characters.");
        }
        return normalized;
    }

    @Nullable
    private static String normalizeOptionalTitle(@Nullable String value) {
        if (value == null) {
            return null;
        }
        if (value.length() > MAX_TITLE_LENGTH) {
            throw new ManagedAgentException(400, "invalid_title",
                    "Title must not exceed " + MAX_TITLE_LENGTH + " characters.");
        }
        if (value.chars().anyMatch(character -> character <= 31 || character == 127)) {
            throw new ManagedAgentException(400, "invalid_title",
                    "Title must not contain control characters.");
        }
        if (StringUtils.isBlank(value)) {
            return null;
        }
        return value.trim();
    }

    private static String stagingKey(@Nullable String prefix, String tenantId, String importId) {
        String normalizedPrefix = StringUtils.isBlank(prefix) ? "session-imports/" : prefix.trim();
        while (normalizedPrefix.startsWith("/")) {
            normalizedPrefix = normalizedPrefix.substring(1);
        }
        if (!normalizedPrefix.endsWith("/")) {
            normalizedPrefix = normalizedPrefix + "/";
        }
        return normalizedPrefix + tenantId + "/" + importId + "/" + UUID.randomUUID() + ".jsonl";
    }

    private static Map<String, Object> semanticInitiateMap(String agentId, @Nullable String agentRevision,
            @Nullable String title, @Nullable WorkspaceSelection workspace, @Nullable String modelId,
            @Nullable String approvalMode, String sourceFormat, long expectedBytes,
            @Nullable String expectedSha256, String hotContextMode) {
        Map<String, Object> semantic = new LinkedHashMap<>();
        semantic.put("agentId", agentId);
        semantic.put("agentRevision", StringUtils.isBlank(agentRevision) ? null : agentRevision.trim());
        semantic.put("title", title);
        semantic.put("workspaceId", workspace == null ? null : workspace.workspaceId());
        semantic.put("cwdRelative", workspace == null ? null : workspace.cwdRelative());
        semantic.put("modelId", modelId);
        semantic.put("approvalMode",
                StringUtils.isBlank(approvalMode) ? null : approvalMode.trim().toLowerCase(Locale.ROOT));
        semantic.put("sourceFormat", sourceFormat);
        semantic.put("expectedBytes", expectedBytes);
        semantic.put("expectedSha256", expectedSha256);
        semantic.put("hotContextMode", hotContextMode);
        return semantic;
    }

    private static Map<String, Object> semanticStartMap(List<CompletedPart> parts, @Nullable String sha256) {
        List<Map<String, Object>> normalizedParts = new ArrayList<>(parts.size());
        for (CompletedPart part : parts) {
            normalizedParts.add(Map.of("partNumber", part.partNumber(), "etag", part.etag()));
        }
        Map<String, Object> semantic = new LinkedHashMap<>();
        semantic.put("parts", normalizedParts);
        semantic.put("sha256", sha256);
        return semantic;
    }

    private static long positiveMillis(@Nullable Duration duration, Duration fallback) {
        if (duration == null || duration.isZero() || duration.isNegative()) {
            return fallback.toMillis();
        }
        return duration.toMillis();
    }

    private String writeJson(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Session import request metadata is not valid JSON.", error);
        }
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
