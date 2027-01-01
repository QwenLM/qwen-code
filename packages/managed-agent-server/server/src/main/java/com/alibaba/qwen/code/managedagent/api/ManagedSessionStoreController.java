package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RecoveryStateReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnSettings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedSkillGrantAuthorizer;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.JdbcShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTurnSettingsStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRecoveryImages;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSessionModelConfigs;
import com.alibaba.qwen.code.managedagent.session.HarnessEventIngest;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.NullNode;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

@Qualifier("managedAgentTransactionManager")
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store",
        name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-session-store/v1/sessions/{sessionId}")
public class ManagedSessionStoreController {
    private static final int DEADLOCK_RETRY_ATTEMPTS = 3;
    private static final long DEADLOCK_RETRY_BACKOFF_MS = 25L;
    private final JdbcManagedSessionStore store;
    private final JdbcManagedUserMessageStore userMessages;
    private final ManagedNativeJournalSnapshots snapshots;
    private final JdbcSessionResourceObjects resourceObjects;
    @Autowired
    private ManagedSessionModelConfigs modelConfigs;
    @Autowired
    private HarnessEventIngest eventIngest;
    @Autowired
    private JdbcShellEnvironmentStore shellEnvironments;
    @Autowired
    private JdbcTurnSettingsStore turnSettings;
    @Autowired
    private ManagedRecoveryImages recoveryImages;
    @Autowired(required = false)
    private ManagedSkillGrantAuthorizer skillGrantAuthorizer;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }
    @Value("${qwen.managed-agent.wake-dispatch.enabled:false}")
    private boolean wakeDispatch;
    private volatile ManagedAgentProperties properties = new ManagedAgentProperties();

    @Autowired(required = false)
    public void configureProperties(ManagedAgentProperties value) {
        this.properties = value == null ? new ManagedAgentProperties() : value;
    }

    @Value(
            "${qwen.managed-agent.runtime-observation.enabled:false}")
    private boolean runtimeObservation;

    public ManagedSessionStoreController(JdbcManagedSessionStore store, JdbcManagedUserMessageStore userMessages,
            ManagedNativeJournalSnapshots snapshots,
            JdbcSessionResourceObjects resourceObjects) {
        this.store = store;
        this.userMessages = userMessages;
        this.snapshots = snapshots;
        this.resourceObjects = resourceObjects;
    }

    public record QueueClaim(String workspaceId, String writerId, long writerGeneration, String promptId, boolean initialOnly) { }

    public record TurnSettingsQuery(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 128) String writerId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long writerGeneration,
            @NotBlank @Size(max = 256) String inputId, Boolean modelSelection) { }

    public record SkillGrantsQuery(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long writerGeneration,
            List<ManagedExtensionPackages.Pin> pins,
            Boolean includeMcpTrust,
            Boolean includeSubagents) {
        public SkillGrantsQuery(
                String workspaceId,
                String writerId,
                long writerGeneration,
                List<ManagedExtensionPackages.Pin> pins) {
            this(workspaceId, writerId, writerGeneration, pins, null, null);
        }
    }

    public record ModelConfigQuery(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long writerGeneration,
            String expectedDigest, String kind) { }

    @PostMapping("/model-config:query")
    public ResponseEntity<Object> modelConfig(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ModelConfigQuery request, @RequestHeader HttpHeaders headers,
            HttpServletResponse response) {
        var authority = lifecycleAuthority(headers);
        if (request.kind() != null && !"legacy-close".equals(request.kind())) {
            throw new ManagedAgentException(400, "invalid_model_config_query", "Invalid model configuration query.");
        }
        var owner = new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                request.workspaceId(), request.writerId(), request.writerGeneration(), authority == null ? request.kind() : null);
        if (authority != null) {
            store.authorizeLifecycle(tenant.tenantId(), sessionId, writerToken, owner, authority);
        } else if (request.kind() != null) {
            store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken, owner);
        } else {
            store.authorizeOrdinaryReadOnly(tenant.tenantId(), sessionId, writerToken, owner);
        }
        var config = modelConfigs.read(tenant.tenantId(), sessionId, request.expectedDigest());
        // TenantContextFilter pre-sets no-store on /internal/managed-session-store/v1/ paths;
        // setHeader replaces it instead of ResponseEntity.cacheControl() appending a duplicate header.
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        return ResponseEntity.ok(Map.of("digest", config.digest(), "config", config.wireValue()));
    }

    @PostMapping("/user-messages:claim")
    public Object claimUserMessages(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestBody QueueClaim request) {
        var owner = new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                request.workspaceId(), request.writerId(), request.writerGeneration(), null);
        // Most claims find nothing; one lock-free read answers them without a transaction.
        if (store.ordinaryClaimFindsNothing(tenant.tenantId(), sessionId, writerToken, owner)) {
            return List.of();
        }
        return userMessages.claimAuthorized(tenant.tenantId(), sessionId,
                () -> store.authorizeOrdinaryStatus(tenant.tenantId(), sessionId, writerToken, owner),
                request.promptId(), request.initialOnly());
    }

    @PostMapping("/approval:query")
    public Object approvalSelection(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        var selected = store.approvalSelection(tenant.tenantId(), sessionId, writerToken, request);
        return selected == null ? NullNode.getInstance() : selected;
    }

    /**
     * The Shell environment of a Turn that the Harness starts itself; the first answer per input is kept. A
     * Harness that knows {@code turn-settings:query} asks there instead.
     */
    @PostMapping("/shell-environment:query")
    public Object shellEnvironment(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody TurnSettingsQuery request) {
        var environment = shellEnvironments.bindWake(tenant.tenantId(), sessionId, request.inputId(),
                () -> store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                                request.workspaceId(), request.writerId(), request.writerGeneration())));
        return environment == null ? NullNode.getInstance() : environment;
    }

    /** Everything that is frozen for a Turn that the Harness starts itself; the first answer per input is kept. */
    @PostMapping("/turn-settings:query")
    public TurnSettings turnSettings(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody TurnSettingsQuery request) {
        return turnSettings.bindWake(tenant.tenantId(), sessionId, request.inputId(),
                Boolean.TRUE.equals(request.modelSelection()),
                () -> store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                                request.workspaceId(), request.writerId(), request.writerGeneration())));
    }

    @PostMapping("/skill-grants:query")
    public Object skillGrants(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody SkillGrantsQuery request) {
        store.authorizeOrdinaryReadOnly(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                        request.workspaceId(), request.writerId(), request.writerGeneration(), null));
        if (skillGrantAuthorizer == null) {
            return NullNode.getInstance();
        }
        return skillGrantAuthorizer.authorizeSession(
                tenant.tenantId(), request.workspaceId(), sessionId, request.pins(),
                Boolean.TRUE.equals(request.includeMcpTrust()),
                Boolean.TRUE.equals(request.includeSubagents()));
    }

    static RuntimeLifecycleAuthority lifecycleAuthority(HttpHeaders headers) {
        String operation = headers.getFirst(RuntimeLifecycleAuthority.OPERATION_HEADER);
        String generation = headers.getFirst(RuntimeLifecycleAuthority.GENERATION_HEADER);
        if (operation == null && generation == null) {
            return null;
        }
        try {
            return new RuntimeLifecycleAuthority(operation, Long.parseLong(generation));
        } catch (RuntimeException error) {
            throw new ManagedAgentException(400, "invalid_lifecycle_authority", "Invalid lifecycle authority.");
        }
    }

    @PostMapping("/execution:authorize")
    public Map<String, Object> authorizeOrdinary(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        if (request.kind() == null) {
            store.authorizeOrdinaryReadOnly(tenant.tenantId(), sessionId, writerToken, request);
        } else {
            store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken, request);
        }
        return Map.of("authorized", true);
    }

    @PostMapping("/lifecycle:authorize")
    public Map<String, Object> authorizeLifecycle(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            @RequestHeader HttpHeaders headers) {
        store.authorizeLifecycle(tenant.tenantId(), sessionId, writerToken, request, lifecycleAuthority(headers));
        return Map.of("authorized", true);
    }

    @PostMapping("/writers:acquire")
    public WriterGrant acquire(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody AcquireWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return advertise(store.acquireWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers)));
    }

    @PostMapping("/writers:renew")
    public WriterGrant renew(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody RenewWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return advertise(store.renewWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers)));
    }

    private WriterGrant advertise(WriterGrant grant) {
        if (grant == null) {
            return null;
        }
        WriterGrant advertised = grant.withEphemeralTextDeltas().withRecoveryImages()
                .withCommitBatches().withExtendedCommitBatches();
        advertised = resourceObjects != null && resourceObjects.isEnabled()
                ? advertised.withSessionResourceObjects()
                : advertised;
        advertised = wakeDispatch
                ? advertised.withWakeDispatch().withSuspensionPlacementRelease().withStepHandOver()
                : advertised;
        advertised = runtimeObservation ? advertised.withRuntimeObservation() : advertised;
        advertised = shellEnvironments != null && shellEnvironments.enabled()
                ? advertised.withShellEnvironment() : advertised;
        advertised = turnSettings != null && turnSettings.enabled()
                ? advertised.withTurnSettings() : advertised;
        advertised = turnSettings != null ? advertised.withWakeModelSelection() : advertised;
        ManagedAgentProperties.ActionParking parking = properties.getActionParking();
        Duration idleDelay = parking.getIdleDelay();
        return parking.isEnabled()
                ? advertised.withActionParking(
                        idleDelay != null && idleDelay.toMillis() > 0 ? idleDelay.toMillis() : null)
                : advertised;
    }

    @PostMapping("/writers:seal")
    public SealReceipt seal(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody SealWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return store.sealWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers));
    }

    @PostMapping("/writers:release-ownership")
    public JsonNode releaseOwnership(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.ReleaseOwnershipRequest request) {
        return store.releaseOwnership(tenant.tenantId(), sessionId, writerToken, request);
    }

    @PostMapping("/writers:quiesce-ownership")
    public Map<String, String> quiesceOwnership(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.QuiesceOwnershipRequest request) {
        store.quiesceOwnership(tenant.tenantId(), sessionId, writerToken, request);
        return Map.of("state", "QUIESCING");
    }

    @PostMapping("/recovery:block")
    public RecoveryStateReceipt blockRecovery(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody BlockRecoveryRequest request) {
        return store.blockRecovery(tenant.tenantId(), sessionId,
                writerToken, request);
    }

    // Not transactional: authentication commits before the events are
    // recorded, each in the stream consumer's own transactions.
    @PostMapping("/events:ingest")
    public IngestReceipt ingestEvents(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody IngestEventsRequest request) {
        return eventIngest.ingest(tenant.tenantId(), sessionId, writerToken,
                request);
    }

    @PostMapping({"/transactions:commit", "/transactions:commit-v2"})
    public CommitReceipt commit(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody CommitTransactionRequest request,
            @RequestHeader HttpHeaders headers) {
        RuntimeLifecycleAuthority authority = lifecycleAuthority(headers);
        TraceContext inboundParent = tracer.currentContext().isEmpty()
                ? tracer.extract(headers::getFirst) : null;
        try (var span = tracer.spanBuilder("managed_agent.session_store.commit")
                .parent(inboundParent)
                .attribute("managed_agent.tenant_id", tenant.tenantId())
                .attribute("session.id", sessionId)
                .start()) {
            try {
                CommitReceipt receipt = retryDeadlock(() -> store.commit(tenant.tenantId(), sessionId,
                        writerToken, request, authority));
                span.setAttribute("managed_agent.journal_revision", receipt.journalRevision());
                return receipt;
            } catch (RuntimeException error) {
                span.recordSafeError(error);
                throw error;
            }
        }
    }

    @PostMapping("/transactions:commit-batch")
    public List<CommitReceipt> commitBatch(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.CommitBatchRequest request,
            @RequestHeader HttpHeaders headers) {
        if (lifecycleAuthority(headers) != null) {
            throw new ManagedAgentException(400, ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                    "A commit batch carries no lifecycle authority.");
        }
        TraceContext inboundParent = tracer.currentContext().isEmpty()
                ? tracer.extract(headers::getFirst) : null;
        try (var span = tracer.spanBuilder("managed_agent.session_store.commit")
                .parent(inboundParent)
                .attribute("managed_agent.tenant_id", tenant.tenantId())
                .attribute("session.id", sessionId)
                .attribute("managed_agent.commit_batch_size", request.transactions().size())
                .start()) {
            try {
                return retryDeadlock(() -> store.commitBatch(tenant.tenantId(), sessionId,
                        writerToken, request.transactions()));
            } catch (RuntimeException error) {
                span.recordSafeError(error);
                throw error;
            }
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RestoreResponse(@JsonUnwrapped RestoreHead head,
            ManagedNativeJournalSnapshots.Descriptor nativeSnapshot,
            ManagedRecoveryImages.Descriptor recoveryImage) { }

    @GetMapping("/restore")
    public RestoreResponse restore(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(defaultValue = "false") boolean includeNativeSnapshot,
            @RequestParam(defaultValue = "false") boolean includeRecoveryImage) {
        RestoreHead head = store.restore(tenant.tenantId(), workspaceId, sessionId, writerToken);
        return new RestoreResponse(head, includeNativeSnapshot
                ? snapshots.select(tenant.tenantId(), workspaceId, sessionId, writerToken, head) : null,
                includeRecoveryImage
                        ? recoveryImages.select(tenant.tenantId(), workspaceId, sessionId, head) : null);
    }

    @PostMapping("/recovery-images:publish")
    public ManagedRecoveryImages.Descriptor publishRecoveryImage(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedRecoveryImages.PublishRequest request) {
        return retryDeadlock(() -> recoveryImages.publish(tenant.tenantId(), sessionId, writerToken, request));
    }

    @GetMapping(value = "/recovery-images/{imageId}",
            produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<byte[]> recoveryImage(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String imageId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId) {
        byte[] bytes = recoveryImages.read(tenant.tenantId(), workspaceId, sessionId, writerToken, imageId);
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_LENGTH, Integer.toString(bytes.length))
                .body(bytes);
    }

    @PostMapping("/tool-results:publish")
    public ToolResultResourceRef publishToolResult(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody PublishToolResultRequest request, @RequestHeader HttpHeaders headers) {
        RuntimeLifecycleAuthority authority = lifecycleAuthority(headers);
        return retryDeadlock(() -> store.publishToolResult(tenant.tenantId(), sessionId,
                writerToken, request, authority));
    }

    @GetMapping("/transactions")
    public TransactionPage transactions(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(defaultValue = "0") long afterRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return store.transactions(tenant.tenantId(), workspaceId,
                sessionId, writerToken, afterRevision, limit);
    }

    @GetMapping("/transactions:recent")
    public ManagedSessionStoreModels.RecentTransactionPage recentTransactions(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(required = false) Long throughRevision,
            @RequestParam(required = false) Long beforeRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return store.recentTransactions(tenant.tenantId(), workspaceId, sessionId, writerToken,
                throughRevision, beforeRevision, limit);
    }

    @GetMapping("/transactions:lookup")
    public ManagedSessionStoreModels.CommandTransaction commandTransaction(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId,
            @RequestParam String operation, @RequestParam String commandId,
            @RequestParam(required = false) Long throughRevision) {
        return store.commandTransaction(tenant.tenantId(), workspaceId, sessionId, writerToken,
                throughRevision, operation, commandId);
    }

    @PostMapping("/journal-snapshots:publish")
    public ManagedNativeJournalSnapshots.Descriptor publishSnapshot(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedNativeJournalSnapshots.PublishRequest request) {
        return snapshots.publish(tenant.tenantId(), sessionId, writerToken, request);
    }

    @GetMapping("/journal-snapshots/{snapshotId}")
    public ManagedNativeJournalSnapshots.Descriptor snapshot(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String snapshotId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId) {
        return snapshots.read(tenant.tenantId(), workspaceId, sessionId, writerToken, snapshotId);
    }

    @GetMapping("/journal-snapshots/{snapshotId}/pages")
    public ManagedNativeJournalSnapshots.PageResult snapshotPages(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String snapshotId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam(defaultValue = "0") long afterRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return snapshots.pages(tenant.tenantId(), workspaceId, sessionId, writerToken, snapshotId, afterRevision, limit);
    }

    @GetMapping(value = "/resources/{resourceId}",
            produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<byte[]> resource(TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId) {
        StoredResource resource = store.readOwnerResource(tenant.tenantId(),
                workspaceId, sessionId, resourceId, writerToken);
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_LENGTH,
                        Long.toString(resource.byteLength()))
                .header("X-Qwen-Resource-Kind", resource.kind())
                .header("X-Qwen-Resource-Schema-Version",
                        Integer.toString(resource.schemaVersion()))
                .header("X-Qwen-Resource-Digest", resource.digest())
                .body(resource.bytes());
    }

    @PostMapping("/resources:read-batch")
    public List<StoredResource> readMessageBatch(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.ReadMessageBatchRequest request) {
        return store.readOwnerMessageBatch(
                tenant.tenantId(), request.workspaceId(), sessionId, request.resourceIds(), writerToken);
    }

    @PostMapping("/resources:allocate")
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ResponseEntity<Object> allocateResource(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody JdbcSessionResourceObjects.AllocateRequest request,
            @RequestHeader HttpHeaders headers) {
        store.authorizeResourceWrite(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(request.workspaceId(),
                        request.writerId(), request.writerGeneration()),
                lifecycleAuthority(headers));
        return ResponseEntity.ok(resourceObjects.allocate(tenant.tenantId(), sessionId, request));
    }

    @PostMapping(value = "/resources/{resourceId}:upload",
            consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<Object> uploadResource(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration, @RequestBody byte[] bytes,
            @RequestHeader HttpHeaders headers) {
        store.authorizeResourceWrite(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration),
                lifecycleAuthority(headers));
        resourceObjects.upload(tenant.tenantId(), sessionId, resourceId, bytes);
        return ResponseEntity.ok(Map.of("resourceId", resourceId));
    }

    @PostMapping(value = "/resources/{resourceId}:upload",
            consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Object> uploadResourceJson(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration,
            @RequestBody Map<String, String> body,
            @RequestHeader HttpHeaders headers) {
        store.authorizeResourceWrite(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration),
                lifecycleAuthority(headers));
        String encoded = body == null ? null : body.get("bytesBase64");
        if (encoded == null || encoded.isBlank()) {
            throw new ManagedAgentException(400,
                    "invalid_request", "bytesBase64 is required.");
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(encoded);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400,
                    "invalid_request", "bytesBase64 is not valid base64.");
        }
        resourceObjects.upload(tenant.tenantId(), sessionId, resourceId, bytes);
        return ResponseEntity.ok(Map.of("resourceId", resourceId));
    }

    @PostMapping("/resources/{resourceId}:finalize")
    public ResponseEntity<Object> finalizeResource(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration,
            @RequestHeader HttpHeaders headers) {
        store.authorizeResourceWrite(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration),
                lifecycleAuthority(headers));
        resourceObjects.finalize(tenant.tenantId(), sessionId, resourceId);
        return ResponseEntity.ok(Map.of("resourceId", resourceId, "state", "PUBLISHED"));
    }

    private static <T> T retryDeadlock(Supplier<T> action) {
        for (int attempt = 1; ; attempt++) {
            try {
                return action.get();
            } catch (DeadlockLoserDataAccessException error) {
                if (TransactionSynchronizationManager.isActualTransactionActive()
                        || attempt == DEADLOCK_RETRY_ATTEMPTS) {
                    throw error;
                }
                try {
                    Thread.sleep(DEADLOCK_RETRY_BACKOFF_MS << (attempt - 1));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw error;
                }
            }
        }
    }
}
