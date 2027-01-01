package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CancelManagedRuntime;
import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonApprovalMode;
import com.alibaba.qwen.code.daemon.DaemonException;
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HarnessSessionStatus;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessPlacement;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.ManagedSessionStoreConnection;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SessionCreationOutcomeUnknownException;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.AgentDefinitionCompiler;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.Supplier;

public class QwenHostedHarnessConnector implements HarnessConnector {
    private static final System.Logger LOGGER = System.getLogger(QwenHostedHarnessConnector.class.getName());
    private static final ObjectMapper LIFECYCLE_JSON =
            new ObjectMapper();
    private final ManagedAgentSettings settings;
    private final ManagedAgentSettings.Harness properties;
    private final ManagedAgentSettings.SessionStore sessionStore;
    private final ManagedAgentSettings.ToolPublication toolPublication;
    private final String workspaceId;
    private final AgentStateStore sessions;
    private final WorkspaceExecutionStore workspaceExecution;
    private final DaemonApprovalMode approvalMode;
    private final ManagedActionStore actions;
    private final ManagedAgentDefinitionStore definitions;
    @Autowired
    private ManagedSessionSkills sessionSkills;
    @Autowired(required = false)
    private ManagedSessionInstructions sessionInstructions;
    private SessionDelegationStore delegations;
    private final ManagedSessionStore resources;
    @Autowired
    private ObjectMapper extensionJson;
    @Autowired
    private ManagedExtensionRecordStore extensions;
    private final WriterCredentialPolicy credentials;
    private final SshWorkspaceStore ssh;
    /** #13753 I2: this control plane serves child Workspaces (startup checks the shape). */
    private final boolean childWorkspaces;
    private final boolean localSessionWorktrees;
    private final boolean childSnapshots;
    private volatile HostedHarnessClient client;
    private String holderInstanceId;
    private String poolBootId;
    private final ThreadLocal<PoolCall> poolCall = new ThreadLocal<>();

    record PoolCall(String tenantId, String sessionId, HostedHarnessPlacement placement, String writerToken,
            String registeredWorkspaceId, boolean recoveringAdmission) {
    }

    void configureHolder(String instanceId, HostedHarnessClient negotiated, ManagedSessionSkills skills) {
        this.holderInstanceId = instanceId;
        this.poolBootId = negotiated.capabilities().getBootId();
        this.sessionSkills = skills;
        negotiated.onAttachmentRetirement(this::retireNotifiedAttachment);
        this.client = negotiated;
    }

    public void configureExtensionResources(ManagedExtensionRecordStore records,
            ObjectMapper json) {
        this.extensions = records;
        this.extensionJson = json;
    }

    public void configureSessionSkills(ManagedSessionSkills skills) {
        this.sessionSkills = skills;
    }

    public void configureSessionInstructions(ManagedSessionInstructions instructions) {
        this.sessionInstructions = instructions;
    }

    public void configureSessionDelegations(SessionDelegationStore ledger) {
        this.delegations = ledger;
    }

    <T> T withPlacement(PoolCall call, Supplier<T> action) {
        PoolCall previous = poolCall.get();
        poolCall.set(call);
        try {
            return action.get();
        } finally {
            if (previous == null) {
                poolCall.remove();
            } else {
                poolCall.set(previous);
            }
        }
    }

    private PoolCall placementCall(String tenantId, String sessionId) {
        if (holderInstanceId == null) {
            return null;
        }
        PoolCall call = poolCall.get();
        if (call == null || !tenantId.equals(call.tenantId()) || !sessionId.equals(call.sessionId())
                || !holderInstanceId.equals(call.placement().getInstanceId())
                || !poolBootId.equals(call.placement().getBootId())) {
            throw new IllegalStateException("Harness operation has no matching placement");
        }
        return call;
    }

    private SessionRecord requirePlacedSession(String tenantId, String sessionId) {
        PoolCall call = placementCall(tenantId, sessionId);
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        if (call != null) {
            var binding = session.workspace();
            if (!tenantId.equals(session.tenantId()) || !sessionId.equals(session.sessionId())
                    || (binding != null && !tenantId.equals(binding.getTenantId()))
                    || !Objects.equals(call.registeredWorkspaceId(), binding == null ? null : binding.getWorkspaceId())) {
                throw new IllegalStateException("Harness operation has no matching placement");
            }
        }
        return session;
    }

    private HostedHarnessPlacement placementDescriptor(SessionRecord session) {
        PoolCall call = placementCall(session.tenantId(), session.sessionId());
        return call == null ? null : call.placement();
    }

    private AttachmentKey attachmentKey(String tenantId, String sessionId) {
        PoolCall call = placementCall(tenantId, sessionId);
        return new AttachmentKey(tenantId, call == null ? null : call.registeredWorkspaceId(), sessionId,
                call == null ? 0 : call.placement().getPlacementEpoch());
    }

    private volatile boolean closed;
    private final ReentrantLock clientLock = new ReentrantLock();
    // Sessions whose takeover load reported parked Runtime work that no
    // continue/cancel has been admitted for yet.
    private final Set<AttachmentKey> pendingRecovery =
            ConcurrentHashMap.newKeySet();
    private final Map<AttachmentKey, HarnessSessionRef> attachments =
            new ConcurrentHashMap<>();
    // A management-only ref carries no takeover proof for ordinary recovery or cancellation.
    private final Map<AttachmentKey, HarnessSessionRef> mcpManagementAttachments =
            new ConcurrentHashMap<>();
    // Serialize attachment opens for a Session. computeIfAbsent
    // would run the blocking Harness call under the map bin monitor, which
    // pins the caller virtual thread to its carrier on JDK 21. Entries are
    // reference-counted and dropped when their last caller leaves, so the
    // map drains with each burst instead of growing with Session churn.
    private final Map<AttachmentKey, AttachmentLock> attachmentLocks =
            new ConcurrentHashMap<>();

    private <T> T withAttachmentLock(AttachmentKey key, Supplier<T> action) {
        AttachmentLock slot = attachmentLocks.compute(key, (ignored, held) -> {
            AttachmentLock next = held == null ? new AttachmentLock() : held;
            next.holders++;
            return next;
        });
        slot.lock.lock();
        try {
            return action.get();
        } finally {
            slot.lock.unlock();
            attachmentLocks.compute(key, (ignored, held) ->
                    --held.holders == 0 ? null : held);
        }
    }

    private void publishAttachment(AttachmentKey key, HarnessSessionRef ref) {
        attachments.compute(key, (ignored, held) -> {
            setRecoveryMarker(key, ref);
            return ref;
        });
    }

    // Called only while the attachment map owns this key's update.
    private void setRecoveryMarker(AttachmentKey key, HarnessSessionRef ref) {
        if (ref.getRuntimeRecovery() != null) {
            pendingRecovery.add(key);
        } else {
            pendingRecovery.remove(key);
        }
    }

    private boolean removeAttachment(AttachmentKey key, HarnessSessionRef ref) {
        boolean[] removed = {false};
        attachments.computeIfPresent(key, (ignored, held) -> {
            if (held != ref) {
                return held;
            }
            pendingRecovery.remove(key);
            removed[0] = true;
            return null;
        });
        return removed[0];
    }

    private void completeRecovery(AttachmentKey key, HarnessSessionRef ref) {
        attachments.computeIfPresent(key, (ignored, held) -> {
            if (held == ref) {
                pendingRecovery.remove(key);
            }
            return held;
        });
    }

    // The SDK client retires attachments on its own (a heartbeat's
    // definitive 404, a proven generation change). The notice carries only
    // the retired reference, while the caches are keyed by tenant, Session
    // and placement epoch, so find the keys holding that exact reference
    // and remove each under the same per-key identity rule as evictVanished:
    // a notice that arrives after a newer publication leaves it alone.
    private void retireNotifiedAttachment(HarnessSessionRef ref) {
        attachments.forEach((key, held) -> {
            if (held == ref) {
                removeAttachment(key, ref);
            }
        });
        mcpManagementAttachments.forEach((key, held) -> {
            if (held == ref) {
                mcpManagementAttachments.remove(key, ref);
            }
        });
    }

    private boolean evictVanished(String tenantId, String sessionId,
            HarnessSessionRef ref, DaemonHttpException error) {
        if (error.getStatusCode() != 404 || !"hosted_session_not_found".equals(error.getErrorCode())) {
            return false;
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        removeAttachment(key, ref);
        mcpManagementAttachments.remove(key, ref);
        return true;
    }

    private <T> T turnAdmission(String tenantId, String sessionId, HarnessSessionRef ref,
            Function<HarnessSessionRef, T> verb) {
        try {
            return verb.apply(ref);
        } catch (DaemonHttpException error) {
            if (evictVanished(tenantId, sessionId, ref, error)) {
                // The coordinator must consume the recovery snapshot and bind its watermark.
                throw new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(error));
            }
            throw error;
        }
    }

    private <T> T withAttachment(String tenantId, String sessionId,
            Supplier<HarnessSessionRef> resolve, Function<HarnessSessionRef, T> verb) {
        return withAttachment(tenantId, sessionId, false, resolve, verb);
    }

    /** Only admission verbs whose coded 404 precedes side effects may use this retry. */
    private <T> T withAttachment(String tenantId, String sessionId, boolean actionResponse,
            Supplier<HarnessSessionRef> resolve, Function<HarnessSessionRef, T> verb) {
        PoolCall call = placementCall(tenantId, sessionId);
        HarnessSessionRef ref = call != null && call.recoveringAdmission()
                ? passiveAdmissionAttachment(tenantId, sessionId, actionResponse) : resolve.get();
        try {
            return verb.apply(ref);
        } catch (DaemonHttpException error) {
            if (!evictVanished(tenantId, sessionId, ref, error)) {
                throw error;
            }
            if (call != null) {
                if (call.recoveringAdmission()) {
                    throw error;
                }
                // Retry outside this leaf so SQL placement and the PoolCall are selected again.
                throw new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(error));
            }
            return verb.apply(passiveAdmissionAttachment(tenantId, sessionId, actionResponse));
        }
    }

    private HarnessSessionRef passiveAdmissionAttachment(String tenantId, String sessionId, boolean actionResponse) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        return withAttachmentLock(key, () -> {
            HarnessSessionRef ref = attachments.get(key);
            if (ref == null || ref.isRecoveryCleanupOnly()) {
                doCreateOrLoad(tenantId, sessionId, true, true, actionResponse);
                ref = attachments.get(key);
            }
            return ref;
        });
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution) {
        this(properties, sessions, workspaceExecution, null);
    }

    public QwenHostedHarnessConnector(
            ManagedAgentSettings properties,
            AgentStateStore sessions,
            WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions) {
        this(properties, sessions, workspaceExecution, actions, null, null);
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions, ManagedAgentDefinitionStore definitions,
            ManagedSessionStore resources) {
        this(properties, sessions, workspaceExecution, actions, definitions, resources, null);
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions, ManagedAgentDefinitionStore definitions,
            ManagedSessionStore resources, SshWorkspaceStore ssh) {
        this.definitions = definitions;
        this.resources = resources;
        this.settings = properties;
        this.properties = properties.getHarness();
        this.sessionStore = properties.getSessionStore();
        this.toolPublication = properties.getToolPublication();
        this.workspaceId = sessionStore.getWorkspaceId();
        this.sessions = sessions;
        this.actions = actions;
        this.workspaceExecution = workspaceExecution;
        this.credentials = new WriterCredentialPolicy(properties);
        this.ssh = ssh;
        var runtime = properties.getRuntimeBroker();
        this.localSessionWorktrees = runtime.isSessionWorktreesEnabled() && runtime.isEnabled()
                && runtime.isDurableLocalProcess() && "local-process".equals(runtime.getProvisioner())
                && "session".equals(runtime.getBoundSessionIsolationClass());
        this.childWorkspaces = properties.getRuntimeBroker().isChildWorkspacesEnabled();
        this.childSnapshots = childWorkspaces && properties.getRuntimeBroker().isChildSnapshotsEnabled();
        if (this.properties.getToken() == null
                || this.properties.getToken().isBlank()
                || this.properties.getCapabilityDigest() == null
                || this.properties.getCapabilityDigest().isBlank()) {
            throw new IllegalStateException("Enabled Hosted Harness requires"
                    + " token and capability digest");
        }
        // The load timeout is operator-settable, so a bad value must fail
        // here: the client builder rejects it, and failing lazily inside
        // client() would surface as an endless transient retry that logs
        // only the exception class.
        Duration loadTimeout = this.properties.getLoadTimeout();
        if (loadTimeout == null || loadTimeout.isZero()
                || loadTimeout.isNegative()) {
            throw new IllegalStateException("Enabled Hosted Harness requires"
                    + " a positive load-timeout");
        }
        if (sessionStore.isEnabled()
                && (sessionStore.getBaseUrl() == null
                        || sessionStore.getBaseUrl().isBlank()
                        || StringUtils.isBlank(workspaceId))) {
            throw new IllegalStateException("Enabled Managed Session Store"
                    + " requires base URL and Runtime workspace ID; set"
                    + " QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL and"
                    + " QWEN_MANAGED_AGENT_WORKSPACE_CWD or"
                    + " QWEN_MANAGED_AGENT_WORKSPACE_ID");
        }
        String runtimeWorkspaceId = properties.getRuntimeBroker()
                .getWorkspaceId();
        if (sessionStore.isEnabled() && StringUtils.isNotBlank(runtimeWorkspaceId)
                && !workspaceId.equals(runtimeWorkspaceId)) {
            throw new IllegalStateException("Managed Session Store and"
                    + " Runtime Broker workspace IDs must match");
        }
        Duration turnDeadline = this.properties.getTurnDeadline();
        if (turnDeadline == null
                || turnDeadline.compareTo(Duration.ofMillis(1)) < 0
                || turnDeadline.compareTo(
                        Duration.ofMillis(Integer.MAX_VALUE)) > 0) {
            throw new IllegalStateException("Hosted Harness turn deadline must"
                    + " be between 1ms and about 24.8 days; a suffix-less"
                    + " number binds as seconds, so write 3600s rather than"
                    + " 3600000");
        }
        this.approvalMode = parseApprovalMode(
                this.properties.getApprovalMode());
    }

    @Override
    public Map<String, Object> releaseOwnership(String tenantId, String sessionId,
            String operationId, long expectedPlacementEpoch) {
        PoolCall call = placementCall(tenantId, sessionId);
        if (call == null || call.placement().getPlacementEpoch() != expectedPlacementEpoch) {
            throw new IllegalStateException("Ownership release requires pool placement");
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef ref = attachments.get(key);
        if (ref == null) {
            throw new IllegalStateException("Original Harness attachment is unavailable");
        }
        var receipt = client().releaseOwnership(ref, operationId, call.placement().getPlacementEpoch());
        removeAttachment(key, ref);
        return receipt;
    }

    @Override
    public boolean isAvailable() {
        return true;
    }

    @Override
    public boolean supportsFencedTitles() {
        try {
            return client().capabilities().getTitleProtocolVersion() == 1;
        } catch (DaemonException
                | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsLifecycle() {
        return supportsLifecycle(WorkspaceToolProfiles.FILES);
    }

    @Override
    public boolean supportsLifecycle(String profile) {
        try {
            if (WorkspaceToolProfiles.isExternal(profile)) {
                return isWorkspaceFilesAvailable() && supportsSavedLifecycle(profile);
            }
            // D3: ordinary files joins the v2 profiles, keeping its availability
            // gate; external-files stays on the saved v1 path above.
            if (WorkspaceToolProfiles.FILES.equals(profile) && !isWorkspaceFilesAvailable()) {
                return false;
            }
            return WorkspaceToolProfiles.lifecycleProtocol(profile) == 2
                    && client().capabilities().getLifecycleV2Profiles().contains(profile);
        } catch (DaemonException
                | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsSavedLifecycle(String profile) {
        if (!WorkspaceToolProfiles.isExternal(profile)) {
            return supportsLifecycle(profile);
        }
        try {
            var capabilities = client().capabilities();
            return capabilities.getLifecycleProtocolVersion() == 1
                    && capabilities.getFeatures().contains(profile);
        } catch (DaemonException | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public JsonNode settleLifecycle(
            StoreModels.OperationRecord operation) {
        return doSettleLifecycle(operation, "effects");
    }

    private JsonNode doSettleLifecycle(
            StoreModels.OperationRecord operation, String phase) {
        SessionRecord session = requirePlacedSession(operation.tenantId(), operation.sessionId());
        if (operation.lifecycleProtocolVersion() < 0 || operation.lifecycleProtocolVersion() > 2) {
            throw new IllegalArgumentException("Unknown lifecycle protocol");
        }
        if (operation.lifecycleProtocolVersion() != 2) {
            requireShellApproval(session);
        }
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = lifecycleAttachment(operation, session);
        var authority = Map.<String, Object>of("operationId", operation.operationId(), "claimGeneration", operation.claimGeneration());
        var request = new LinkedHashMap<String, Object>(Map.<String, Object>of("sessionKey", Map.of("tenantId", session.tenantId(),
                "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()),
                "kind", operation.kind().name().toLowerCase(Locale.ROOT), "authority", authority));
        if (operation.lifecycleProtocolVersion() == 2) {
            request.put("protocolVersion", 2);
            request.put("phase", phase);
            request.put("toolProfile", session.toolProfile());
        }
        try {
            return LIFECYCLE_JSON.valueToTree(client().settleLifecycle(ref, request));
        } catch (DaemonHttpException error) {
            // A lost detach ACK can leave this reference cached after the
            // Harness sealed and removed it. Retry through a current-claim
            // cleanup load; absence never proves resource completion.
            if (operation.lifecycleProtocolVersion() == 2 && !"effects".equals(phase)
                    && error.getStatusCode() == 404) {
                removeAttachment(key, ref);
            }
            throw error;
        }
    }

    private HarnessSessionRef lifecycleAttachment(
            StoreModels.OperationRecord operation, SessionRecord session) {
        return withAttachmentLock(attachmentKey(operation.tenantId(), operation.sessionId()), () ->
                loadLifecycleAttachment(operation, session));
    }

    private HarnessSessionRef loadLifecycleAttachment(
            StoreModels.OperationRecord operation, SessionRecord session) {
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = attachments.get(key);
        if (ref == null) {
            var childContext = new PublicChildContext(session);
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session, childContext);
            boolean externalChildren = externalPackageChildren(session, childContext);
            ref = client().loadSession(new LoadHarnessSession(session.sessionId(), managedSessionStore(session),
                    false, toolProfile(session), false, false,
                    suppressChildAgents(session, externalChildren, childContext))
                    .withExternalPackageChildren(externalChildren)
                    .withCrossWorkspaceDelegation(mayDelegate(session))
                    .withSameWorkspaceWorktreeDelegation(mayDelegateWorktree(session))
                    .withHarnessPlacement(placementDescriptor(session))
                    .withAgentDefinition(agentDefinition(session, false, compiled))
                    .withModelConfigDigest(modelConfigDigest(session))
                    .withMemoryStoreId(session.memoryStoreId())
                    .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                    .withMcpServers(mcpServers(session, compiled))
                    .withHookCatalog(hookCatalog(compiled))
                    .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                    .withPublicChildModelRoute(publicChildModelRoute(session, childContext))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session, externalChildren, childContext))
                    .withForegroundOnly(foregroundOnly(session))
                    .withAskUserQuestionEnabled(session.askUserQuestionEnabled())
                    .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                    .forLifecycle(operation.operationId(), operation.claimGeneration(), operation.lifecycleProtocolVersion() == 2 ? 2 : 1));
            publishAttachment(key, ref);
        }
        return ref;
    }

    @Override
    public void runLifecycleChildOperation(StoreModels.OperationRecord operation,
            Map<String, Object> body) {
        SessionRecord session = requirePlacedSession(operation.tenantId(), operation.sessionId());
        if (operation.lifecycleProtocolVersion() != 2) {
            requireShellApproval(session);
        }
        client().runChildOperation(lifecycleAttachment(operation, session), body);
    }

    @Override
    public void prepareLifecycleResources(StoreModels.OperationRecord operation) {
        runResourcePhase(operation, "prepare_resources");
    }

    @Override
    public void settleLifecycleResources(StoreModels.OperationRecord operation) {
        runResourcePhase(operation, "settle_resources");
    }

    private void runResourcePhase(StoreModels.OperationRecord operation, String phase) {
        doSettleLifecycle(operation, phase);
    }

    @Override
    public void detachLifecycle(StoreModels.OperationRecord operation) {
        doDetachLifecycle(operation);
    }

    private void doDetachLifecycle(StoreModels.OperationRecord operation) {
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = attachments.get(key);
        HarnessSessionRef managementRef = mcpManagementAttachments.get(key);
        try {
            var authority = Map.<String, Object>of("operationId", operation.operationId(), "claimGeneration", operation.claimGeneration());
            if (ref == null) {
                client().detachLifecycle(operation.sessionId(), authority);
            } else {
                client().detachLifecycle(ref, authority);
            }
        } catch (DaemonHttpException error) {
            if (error.getStatusCode() != 404) {
                throw error;
            }
        }
        removeAttachment(key, ref);
        mcpManagementAttachments.remove(key, managementRef);
    }

    @Override
    public boolean isWorkspaceFilesAvailable() {
        return properties.isWorkspaceFilesEnabled();
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting) {
        return createOrLoad(tenantId, sessionId, loadExisting, false);
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery) {
        try {
            return doCreateOrLoad(tenantId, sessionId, loadExisting,
                    passiveManagedRuntimeRecovery, false);
        } catch (DaemonHttpException error) {
            // The daemon decides this decline from the saved continuation's
            // own profile, which the capability probe above cannot see, so
            // the open/load route needs the same code-keyed mapping the
            // recovery loads carry. Keyed on the code, not the status: a
            // bare 409 still means "the Harness already holds the Session"
            // for the attachment fallbacks.
            throw recoveryDecline(error);
        }
    }

    // The one translation of the daemon's terminal decline: a takeover
    // refusal that can never change under retry is terminal, not retriable.
    // Every other failure keeps its own classification.
    private static RuntimeException recoveryDecline(DaemonHttpException error) {
        if (error.getStatusCode() == 409
                && HostedHarnessRecoveryDeclinedException.CODE.equals(
                        error.getErrorCode())) {
            return new HostedHarnessRecoveryDeclinedException(
                    error.getBodyField("reason"));
        }
        return error;
    }

    /**
     * Whether a create's 409 says the Session is already there, which a
     * passive re-take answers. Keyed on the code, never on the bare status:
     * the same 409 also carries a closing suspension gate, a full cold-open
     * slot, a quiescing instance and a wedged teardown. Loading again behind
     * one of those spends a second admission on a wait the caller must see,
     * and behind {@code hosted_session_open_busy} it loads a Session whose
     * journal the refused create never wrote.
     */
    private static boolean alreadyHeld(DaemonHttpException error) {
        if (error.getStatusCode() != 409) {
            return false;
        }
        String code = error.getErrorCode();
        return "hosted_session_already_attached".equals(code)
                || "managed_session_already_exists".equals(code);
    }

    private Attachment doCreateOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse) {
        return doCreateOrLoad(tenantId, sessionId, loadExisting, passiveManagedRuntimeRecovery, actionResponse, false);
    }

    private Attachment doCreateOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse, boolean mcpManagementOnly) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                createOrLoadAttachment(tenantId, sessionId, loadExisting,
                        passiveManagedRuntimeRecovery, actionResponse, mcpManagementOnly));
    }

    /**
     * Whether this Harness has the features that opening the Session needs or, for the claim of a lifecycle
     * operation, that loading the Session for it needs.
     */
    boolean serves(String tenantId, String sessionId, LifecycleClaim lifecycle) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        var childContext = new PublicChildContext(session);
        if (session.publicChildAgentsVersion() == 1 && !supportsPublicChildAgents()
                || session.publicChildAgentsVersion() == 1 && childContext.externalPackageAdmitted()
                        && !supportsExternalPackageChildAgents()
                || session.modelConfigDigest() != null && !supportsModelConfiguration()
                || session.modelConfigReasoningEffort() && !supportsReasoningEffort()
                || !session.askUserQuestionEnabled() && !supportsAskUserQuestionControl()
                || session.shellEnvironment() && !supportsShellEnvironment()
                || session.hostInstructions() && !supportsHostInstructions()
                || session.disabledSkills() && !supportsDisabledSkills()
                || lacksPinnedRules(session)
                || session.memoryStoreId() != null && !supportsPersonalMemory()
                || sessionSkills != null
                        && (!supportsSessionSkills() && sessionSkills.snapshot(tenantId, sessionId) != null
                                || !supportsSessionExtensions() && initialSelection(session) != null)) {
            return false;
        }
        try {
            mcpServers(session, compiledDefinition(session, childContext));
            if (lifecycle == null) {
                requireApprovalSelectionSupport(session);
                return true;
            }
        } catch (IllegalStateException unsupported) {
            return false;
        }
        if (session.workspace() == null) {
            return true;
        }
        String profile = session.toolProfile();
        return lifecycle.protocolVersion() == 2 ? client().capabilities().getLifecycleV2Profiles().contains(profile)
                : !WorkspaceToolProfiles.isExternal(profile) || supportsSavedLifecycle(profile);
    }

    /** The body {@link #recoverForWake} would post, for a work-pull claimer to run instead. */
    Map<String, Object> passiveWakeLoad(String tenantId, String sessionId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        SessionRecord session = requireAttachable(tenantId, sessionId, true, true, false);
        return client().loadSessionBody(loadRequest(session, true, false, false, null));
    }

    private SessionRecord requireAttachable(String tenantId, String sessionId, boolean loadExisting,
            boolean passiveManagedRuntimeRecovery, boolean actionResponse) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.publicChildAgentsVersion() == 1 && !supportsPublicChildAgents()) {
            throw publicChildRecoveryUnavailable();
        }
        if (!session.askUserQuestionEnabled() && !supportsAskUserQuestionControl()) {
            throw new IllegalStateException("Hosted ask_user_question control is unavailable");
        }
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            if (actionResponse) {
                workspaceExecution.authorizeActionResponse(session);
                if (!passiveManagedRuntimeRecovery && (!WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !workspaceExecution.isExternal(session.workspace()))) {
                    workspaceExecution.verifyMountForProbe(session.workspace());
                }
            } else if (passiveManagedRuntimeRecovery && loadExisting) {
                workspaceExecution.authorizePassiveAttachment(session);
            } else {
                workspaceExecution.authorize(session);
            }
        }
        requireApprovalSelectionSupport(session);
        return session;
    }

    private Attachment createOrLoadAttachment(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse, boolean mcpManagementOnly) {
        SessionRecord session = requireAttachable(tenantId, sessionId, loadExisting,
                passiveManagedRuntimeRecovery, actionResponse);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        if (!mcpManagementOnly && !loadExisting && !attachments.containsKey(key)
                && mcpManagementAttachments.containsKey(key)) {
            return doCreateOrLoad(tenantId, sessionId, true, true, actionResponse, false);
        }
        Map<AttachmentKey, HarnessSessionRef> selectedAttachments =
                mcpManagementOnly ? mcpManagementAttachments : attachments;
        HarnessSessionRef cached = selectedAttachments.get(key);
        HarnessSessionRef attached = (passiveManagedRuntimeRecovery && loadExisting)
                || (cached != null && cached.isRecoveryCleanupOnly())
                ? load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly) : cached;
        boolean minted = cached != null && cached.isRecoveryCleanupOnly();
        if (attached == null) {
            attached = loadExisting ? load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly)
                    : create(session, passiveManagedRuntimeRecovery, mcpManagementOnly);
            if (mcpManagementOnly) {
                selectedAttachments.put(key, attached);
            }
            minted = true;
        }
        try {
            if (session.workspace() != null
                    && !approvalModeConfirmed(session, attached, minted && !mcpManagementOnly)) {
                if (mcpManagementOnly) {
                    selectedAttachments.remove(key, attached);
                } else {
                    removeAttachment(key, attached);
                }
                throw new IllegalStateException(
                        "Hosted Harness did not confirm the Session approval mode");
            }
        } catch (RuntimeException error) {
            if (mcpManagementOnly) {
                selectedAttachments.remove(key, attached);
            }
            throw error;
        }
        if (mcpManagementOnly) {
            return new Attachment(attached.getHarnessBootId(), null,
                    attached.getHarnessLastEventId(), attached.getHarnessEventEpoch());
        }
        HarnessSessionRef loaded = attached;
        attachments.compute(key, (ignored, held) -> {
            if (passiveManagedRuntimeRecovery && loadExisting) {
                HostedHarnessClient current = client;
                if (current == null) {
                    throw new IllegalStateException("Hosted Harness generation moved during passive load");
                }
                String liveBootId = current.capabilities().getBootId();
                if (!liveBootId.equals(loaded.getHarnessBootId())) {
                    throw new IllegalStateException("Hosted Harness generation moved during passive load");
                }
            }
            setRecoveryMarker(key, loaded);
            return loaded;
        });
        HarnessSessionRef published = attachments.computeIfPresent(key, (ignored, held) -> {
            if (held != loaded) {
                return held;
            }
            if (passiveManagedRuntimeRecovery && loadExisting) {
                HostedHarnessClient current = client;
                if (current == null || !current.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                    pendingRecovery.remove(key);
                    return null;
                }
            }
            return loaded;
        });
        if (passiveManagedRuntimeRecovery && loadExisting && published != loaded) {
            throw new IllegalStateException("Hosted Harness generation moved during passive load");
        }
        return new Attachment(attached.getHarnessBootId(),
                HarnessSdkValues.recovery(attached.getRuntimeRecovery()),
                attached.getHarnessLastEventId(),
                attached.getHarnessEventEpoch());
    }

    /** The pool keeps a leased prompt queued on its channel; this client sends it as it comes. */
    @Override
    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId,
            BooleanSupplier dispatchLeased) {
        return doSubmit(tenantId, sessionId, promptId, input,
                payloadDigest, ingestTurnId);
    }

    private boolean feature(HarnessFeature feature) {
        try {
            return feature.in(client().capabilities().getFeatures());
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsPublicChildAgents() {
        try {
            // D5′: a pooled worker that advertises the feature admits children
            // too; the capability negotiation, not the deployment shape, gates.
            return feature(HarnessFeature.PUBLIC_CHILD_AGENTS)
                    && supportsLifecycle(WorkspaceToolProfiles.SHELL);
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsExternalPackageChildAgents() {
        try {
            var capabilities = client().capabilities();
            return HarnessFeature.EXTERNAL_PACKAGE_CHILDREN.in(capabilities.getFeatures())
                    && capabilities.getLifecycleV2Profiles().contains(WorkspaceToolProfiles.SHELL);
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsApprovalSelection() {
        return feature(HarnessFeature.APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsAskUserQuestionControl() {
        return feature(HarnessFeature.ASK_USER_QUESTION_CONTROL);
    }

    @Override
    public boolean supportsLiveApprovalSelection() {
        return feature(HarnessFeature.LIVE_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsCrossWorkspaceDelegation() {
        return feature(HarnessFeature.CROSS_WORKSPACE_DELEGATION);
    }

    @Override
    public boolean supportsSameWorkspaceWorktreeDelegation() {
        return feature(HarnessFeature.SAME_WORKSPACE_WORKTREE_DELEGATION);
    }

    @Override
    public boolean supportsAutoApproval() {
        return feature(HarnessFeature.AUTO_APPROVAL);
    }

    @Override
    public boolean supportsPermissionRules() {
        return feature(HarnessFeature.PERMISSION_RULES);
    }

    @Override
    public boolean supportsAgentDefinitionApprovalSelection() {
        return feature(HarnessFeature.AGENT_DEFINITION_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsExternalShellApprovalSelection() {
        return feature(HarnessFeature.EXTERNAL_SHELL_APPROVAL_SELECTION);
    }

    private boolean supportsApprovalSelection(SessionRecord session) {
        return session.agentDefinitionDigest() == null
                ? supportsApprovalSelection() : supportsAgentDefinitionApprovalSelection();
    }

    @Override
    public boolean supportsPlanMode() {
        return feature(HarnessFeature.PLAN_MODE);
    }

    @Override
    public boolean supportsSessionSkills() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SESSION_SKILLS);
    }

    @Override
    public boolean supportsMcpManagement() {
        return sessionStore.isEnabled() && feature(HarnessFeature.MCP_MANAGEMENT);
    }

    @Override
    public Map<String, Object> mcpManagement(String tenantId, String sessionId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
        return client().mcpManagement(ref);
    }

    @Override
    public Map<String, Object> manageMcp(String tenantId, String sessionId, Map<String, Object> command) {
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
        return client().manageMcp(ref, command);
    }

    @Override
    public Map<String, Object> mcpManagementOperation(String tenantId, String sessionId, String operationId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, false);
        return client().mcpManagementOperation(ref, operationId);
    }

    @Override
    public boolean supportsClientFiles() {
        return sessionStore.isEnabled() && feature(HarnessFeature.CLIENT_FILES);
    }

    @Override
    public boolean supportsClientFiles(SessionRecord session) {
        // Mirror the register route's refusal (hosted-harness-session): a
        // foregroundOnly or profile-less Session never declares a client-files
        // catalog, so the capability must not advertise it there.
        return supportsClientFiles() && clientFilesProfile(session);
    }

    /** Whether the Session's profile admits client files; it reads no Harness, so an unconfigured leaf answers. */
    boolean clientFilesProfile(SessionRecord session) {
        try {
            return !foregroundOnly(session)
                    && session.toolProfile() != null && !session.toolProfile().isBlank();
        } catch (RuntimeBrokerException unavailable) {
            // foregroundOnly reads the SSH storage authority, which refuses with
            // workspace_unavailable when the storage row is degraded. The
            // capability is computed for every Session in a list, so fail closed
            // for this one Session instead of failing the whole list; a workspace
            // whose storage authority is unavailable cannot serve client files.
            return false;
        }
    }

    @Override
    public Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
        return client().clientFilesOperation(ref, body);
    }

    @Override
    public boolean supportsSessionExtensions() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SESSION_EXTENSIONS);
    }

    @Override
    public boolean supportsSkillAllowedTools() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SKILL_ALLOWED_TOOLS);
    }

    @Override
    public boolean supportsMcpTrust() {
        return sessionStore.isEnabled() && feature(HarnessFeature.MCP_TRUST);
    }

    @Override
    public boolean supportsSubagentApprovalMode() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SUBAGENT_APPROVAL_MODE);
    }

    @Override
    public boolean supportsPackagePreparation() {
        return feature(HarnessFeature.PACKAGE_PREPARATION);
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        HostedHarnessClient owner = client();
        Map<String, Object> descriptor = owner.prepareManagedPackage(metadata, source);
        Map<String, Object> scope = new LinkedHashMap<>(metadata);
        scope.remove("input");
        Map<String, Object> preparationScope = Map.copyOf(scope);
        String preparationId = (String) descriptor.get("preparationId");
        try {
            return new PreparedPackage(descriptor, new FilterInputStream(
                    owner.managedPackageArchive(preparationId, preparationScope)) {
                private final AtomicBoolean closed = new AtomicBoolean();

                @Override
                public void close() throws IOException {
                    if (closed.compareAndSet(false, true)) {
                        try {
                            super.close();
                        } finally {
                            releasePreparation(owner, preparationId, preparationScope);
                        }
                    }
                }
            });
        } catch (RuntimeException error) {
            releasePreparation(owner, preparationId, preparationScope);
            throw error;
        }
    }

    private static void releasePreparation(HostedHarnessClient owner, String preparationId,
            Map<String, Object> scope) {
        try {
            // Keep the original pool member and scope; a replacement Harness does not own this artifact.
            owner.releaseManagedPackageAsync(preparationId, scope).exceptionally(error -> {
                reportPreparationCleanupFailure(error);
                return null;
            });
        } catch (RuntimeException error) {
            reportPreparationCleanupFailure(error);
        }
    }

    private static void reportPreparationCleanupFailure(Throwable error) {
        LOGGER.log(System.Logger.Level.WARNING,
                "Managed package preparation cleanup failed; TTL cleanup remains available", error);
    }

    @Override
    public Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        return client().inspectManagedPackage(metadata, source);
    }

    @Override
    public Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        return client().previewManagedPackage(metadata, source);
    }

    @Override
    public boolean supportsRuntimeSkillImport() {
        return feature(HarnessFeature.RUNTIME_SKILL_IMPORT);
    }

    @Override
    public Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        requireReadyForNewWork(tenant, session, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
        return client().runtimeSkillCandidates(ref);
    }

    @Override
    public Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        requireReadyForNewWork(tenant, session, false);
        HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
        return client().runtimeSkillSnapshot(ref, request);
    }

    @Override
    @SuppressWarnings("unchecked")
    public Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        requireReadyForNewWork(tenant, session, false);
        Map<String, Object> owner = (Map<String, Object>) request.get("owner");
        HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
        return client().runtimeSkillArchive(ref, (String) request.get("operationId"),
                (String) request.get("preparationId"), (String) owner.get("bindingId"), (String) owner.get("generation"),
                ((Number) request.get("offset")).longValue());
    }

    @Override
    public Map<String, Object> applyExtensions(String tenantId, String sessionId, Map<String, Object> command) {
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = extensionAttachment(tenantId, sessionId);
        return client().applyExtensions(ref, command);
    }

    @Override
    public Map<String, Object> continueExtensionOperation(String tenantId, String sessionId, String operationId, boolean recoverPrevious) {
        HarnessSessionRef ref = extensionAttachment(tenantId, sessionId);
        return client().continueExtensionOperation(ref, operationId, recoverPrevious);
    }

    private HarnessSessionRef extensionAttachment(String tenantId, String sessionId) {
        HarnessSessionRef attached = attachments.get(attachmentKey(tenantId, sessionId));
        if (attached == null) {
            SessionRecord session = requirePlacedSession(tenantId, sessionId);
            createOrLoad(tenantId, sessionId, session.harnessBootId() != null, true);
            attached = attachments.get(attachmentKey(tenantId, sessionId));
        }
        if (attached == null) {
            throw new DaemonException("The original Session must be resumed first");
        }
        return attached;
    }

    @Override
    public boolean supportsInputAttachments() {
        return feature(HarnessFeature.INPUT_ATTACHMENTS);
    }

    @Override
    public boolean supportsUserMessageQueue() {
        return feature(HarnessFeature.USER_MESSAGE_QUEUE);
    }

    @Override
    public boolean supportsUserMessageSendNow() {
        return feature(HarnessFeature.USER_MESSAGE_SEND_NOW);
    }

    @Override
    public boolean supportsSideQueries() {
        try {
            return sessionStore.isEnabled() && HarnessFeature.SIDE_QUERY.in(client().capabilities().getFeatures());
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public SideQueryTarget prepareSideQuery(String tenantId, String sessionId) {
        if (!supportsSideQueries()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Hosted side queries are unavailable.");
        }
        if (!supportsReasoningEffort()) {
            var session = sessions.findSession(tenantId, sessionId).orElse(null);
            if (session != null && session.modelConfigReasoningEffort()) {
                throw new ManagedAgentException(409, "unsupported_feature",
                        "Hosted Session reasoning effort is unavailable.");
            }
        }
        var selected = client();
        return new SideQueryTarget() {
            @Override public String instanceId() {
                return selected.capabilities().getInstanceId() == null
                        ? selected.capabilities().getBootId() : selected.capabilities().getInstanceId();
            }
            @Override public String bootId() { return selected.capabilities().getBootId(); }
            @Override public Map<String, Object> submit(Map<String, Object> body) {
                return selected.submitSideQuery(body);
            }
            @Override public Map<String, Object> status(String queryId, Map<String, Object> claim) {
                try {
                    return selected.readSideQuery(queryId, claim);
                } catch (HostedHarnessGenerationException lost) {
                    return Map.of("queryId", queryId, "state", "settled", "active", false);
                } catch (DaemonHttpException absent) {
                    if (absent.getStatusCode() != 404) {
                        throw absent;
                    }
                    return Map.of("queryId", queryId, "state", "settled", "active", false);
                }
            }
            @Override public void cancel(String queryId, Map<String, Object> claim) {
                selected.cancelSideQuery(queryId, claim);
            }
            @Override public void close() { }
        };
    }

    @Override
    public void cancelSideQuery(String tenantId, String sessionId, String queryId,
            String instanceId, String bootId, Map<String, Object> claim) {
        if (!supportsSideQueries()) {
            return;
        }
        var selected = client();
        var capabilities = selected.capabilities();
        String targetInstance = capabilities.getInstanceId() == null
                ? capabilities.getBootId() : capabilities.getInstanceId();
        if (!Objects.equals(instanceId, targetInstance) || !Objects.equals(bootId, capabilities.getBootId())) {
            return;
        }
        selected.cancelSideQuery(queryId, claim);
    }

    @Override
    public boolean supportsContextCompression() {
        return feature(HarnessFeature.CONTEXT_COMPRESSION);
    }

    @Override
    public ContextCompressionSubmission prepareContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        var features = client().capabilities().getFeatures();
        if (!HarnessFeature.CONTEXT_COMPRESSION.in(features)) {
            throw new ManagedAgentException(
                    409, "unsupported_feature",
                    "Hosted context compression is unavailable.");
        }
        if (body != null && body.get("modelSelection") instanceof Map<?, ?> selection) {
            if (selection.get("reasoningEffort") != null
                    && !HarnessFeature.REASONING_EFFORT.in(features)) {
                throw new ManagedAgentException(
                        409, "unsupported_feature",
                        "Hosted reasoning effort is unavailable.");
            }
            if ((Boolean.TRUE.equals(selection.get("hostCatalog"))
                    || selection.get("contextWindowSize") != null
                    || selection.get("reasoningEfforts") != null)
                    && !HarnessFeature.HOST_MODEL_CATALOG.in(features)) {
                throw new ManagedAgentException(
                        409, "unsupported_feature",
                        "Hosted host model catalog is unavailable.");
            }
            if (selection.get("reasoning") != null && !HarnessFeature.MODEL_REASONING.in(features)) {
                throw new ManagedAgentException(
                        409, "unsupported_feature",
                        "Hosted model reasoning is unavailable.");
            }
        }
        if (!HarnessFeature.REASONING_EFFORT.in(features)
                || !HarnessFeature.HOST_MODEL_CATALOG.in(features)
                || !HarnessFeature.MODEL_REASONING.in(features)) {
            var sessionSnapshot = sessions.findSessionModelSnapshot(tenantId, sessionId);
            if (sessionSnapshot != null) {
                if (sessionSnapshot.reasoningEffort() != null
                        && !HarnessFeature.REASONING_EFFORT.in(features)) {
                    throw new ManagedAgentException(
                            409, "unsupported_feature",
                            "Hosted reasoning effort is unavailable.");
                }
                if (sessionSnapshot.requiresHostModelCatalog()
                        && !HarnessFeature.HOST_MODEL_CATALOG.in(features)) {
                    throw new ManagedAgentException(
                            409, "unsupported_feature",
                            "Hosted host model catalog is unavailable.");
                }
                if (sessionSnapshot.reasoning() != null && !HarnessFeature.MODEL_REASONING.in(features)) {
                    throw new ManagedAgentException(
                            409, "unsupported_feature",
                            "Hosted model reasoning is unavailable.");
                }
            }
        }
        requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = passiveAdmissionAttachment(tenantId, sessionId, false);
        var preparedClient = client();
        PoolCall call = placementCall(tenantId, sessionId);
        return () -> {
            try {
                return preparedClient.compressContext(ref, body);
            } catch (DaemonHttpException error) {
                if (!evictVanished(tenantId, sessionId, ref, error)) {
                    throw error;
                }
                if (call != null) {
                    if (call.recoveringAdmission()) {
                        throw error;
                    }
                    throw new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(error));
                }
                return client().compressContext(passiveAdmissionAttachment(tenantId, sessionId, false), body);
            }
        };
    }

    @Override
    public Map<String, Object> readContextCompression(String tenantId, String sessionId,
            String operationId) {
        return withAttachment(tenantId, sessionId,
                () -> passiveAdmissionAttachment(tenantId, sessionId, false),
                ref -> client().readContextCompression(ref, operationId));
    }

    @Override
    public boolean supportsModelSelection() {
        return feature(HarnessFeature.MODEL_SELECTION);
    }

    @Override
    public boolean supportsShellEnvironment() {
        return feature(HarnessFeature.SHELL_ENVIRONMENT);
    }

    @Override
    public boolean supportsHostInstructions() {
        return sessionStore.isEnabled() && feature(HarnessFeature.HOST_INSTRUCTIONS);
    }

    @Override
    public boolean supportsDisabledSkills() {
        return feature(HarnessFeature.DISABLED_SKILLS);
    }

    @Override
    public boolean supportsReasoningEffort() {
        return feature(HarnessFeature.REASONING_EFFORT);
    }

    @Override
    public boolean supportsHostModelCatalog() {
        return feature(HarnessFeature.HOST_MODEL_CATALOG);
    }

    @Override
    public boolean supportsModelReasoning() {
        return feature(HarnessFeature.MODEL_REASONING);
    }

    private StoreModels.TurnModelSelection turnModelSnapshot(String tenantId, String sessionId, String promptId) {
        return sessions.findTurnModelSnapshot(tenantId, sessionId, promptId);
    }

    private StoreModels.TurnModelSelection sessionModelSnapshot(String tenantId, String sessionId) {
        return sessions.findSessionModelSnapshot(tenantId, sessionId);
    }

    @Override
    public boolean supportsPersonalMemory() {
        return sessionStore.isEnabled() && feature(HarnessFeature.PERSONAL_MEMORY);
    }

    @Override
    public boolean supportsModelConfiguration() {
        return sessionStore.isEnabled() && feature(HarnessFeature.MODEL_CONFIGURATION);
    }

    private String modelConfigDigest(SessionRecord session) {
        if (session.modelConfigDigest() != null && !supportsModelConfiguration()) {
            throw new IllegalStateException("Hosted Session model configuration is unavailable");
        }
        if (session.modelConfigReasoningEffort() && !supportsReasoningEffort()) {
            throw new IllegalStateException("Hosted Session reasoning effort is unavailable");
        }
        return session.modelConfigDigest();
    }

    private Admission doSubmit(String tenantId, String sessionId,
            String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId) {
        SessionRecord session = requireReadyForNewWork(tenantId, sessionId, false);
        var frozen = sessions.findTurnSelection(tenantId, sessionId, promptId);
        var selection = frozen.model();
        if (selection != null) {
            if (!supportsModelSelection()) {
                throw new IllegalStateException("Hosted model selection is unavailable");
            }
            if (selection.reasoningEffort() != null && !supportsReasoningEffort()) {
                throw new IllegalStateException("Hosted reasoning effort is unavailable");
            }
            if (selection.requiresHostModelCatalog() && !supportsHostModelCatalog()) {
                throw new IllegalStateException("Hosted host model catalog is unavailable");
            }
            if (selection.reasoning() != null && !supportsModelReasoning()) {
                throw new IllegalStateException("Hosted model reasoning is unavailable");
            }
        }
        if (frozen.shellEnvironment() != null && !supportsShellEnvironment()) {
            throw new IllegalStateException("Hosted Shell environment is unavailable");
        }
        if (frozen.hostInstructions() != null && !supportsHostInstructions()) {
            throw new IllegalStateException("Hosted host instructions are unavailable");
        }
        if (frozen.disabledSkills() != null && !supportsDisabledSkills()) {
            throw new IllegalStateException("Hosted Skill disabling is unavailable");
        }
        HarnessSessionRef ref = checkedAttachment(tenantId, sessionId, true);
        SubmitHarnessTurn.Builder builder = SubmitHarnessTurn.builder()
                .session(ref)
                .promptId(promptId)
                .payloadDigest(payloadDigest)
                .deadline(properties.getTurnDeadline());
        if (selection != null) {
            builder.modelSelection(selection.modelId(), selection.revision(), selection.reasoningEffort(),
                    selection.contextWindowSize(),
                    selection.requiresHostModelCatalog() ? selection.reasoningEfforts() : null,
                    selection.hostCatalog(),
                    selection.reasoning() == null ? null : selection.reasoning().wireValue());
        }
        builder.shellEnvironment(frozen.shellEnvironment())
                .hostInstructionsRef(resourceRef(frozen.hostInstructions()))
                .disabledSkills(frozen.disabledSkills());
        var policy = sessions.findTurnApprovalSelection(tenantId, sessionId, promptId);
        // Revision zero uses the immutable definition on every Harness generation.
        if (policy != null && policy.revision() > 0) {
            requireExtendedApprovalSupport(session, policy);
            if (supportsApprovalSelection(session)) {
                if (policy.planMode() && (WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !supportsPlanMode())) {
                    throw new IllegalStateException("Hosted Plan mode is unavailable");
                }
                builder.approvalSelection(policy.mode(), policy.revision(), policy.planMode(), policy.permissionRules());
            } else {
                throw new IllegalStateException("Hosted approval selection is unavailable");
            }
        }
        if (input.stream().anyMatch(block -> "image".equals(block.get("type")) || "resource".equals(block.get("type")))
                && !supportsInputAttachments()) {
            throw new IllegalStateException("Hosted input attachments are unavailable");
        }
        input.forEach(builder::addContent);
        if (ingestTurnId != null) {
            builder.eventIngest(ingestTurnId);
        }
        PromptReceipt receipt = turnAdmission(tenantId, sessionId, ref, attached -> {
            SubmitHarnessTurn request = builder.session(attached).build();
            retireSettledPrompt(tenantId, sessionId, attached.getHarnessSessionId(), promptId);
            return client().submitTurn(request);
        });
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    // Event ingest may record a Turn's terminal event on another control-plane instance, so this client still
    // holds that prompt's marker and would probe the Harness before the next prompt. A terminal event the Harness
    // journal produced for the prompt proves what the probe would.
    private void retireSettledPrompt(String tenantId, String sessionId, String harnessSessionId,
            String promptId) {
        HostedHarnessClient current = client();
        String previous = current.activePromptId(harnessSessionId);
        if (previous != null && !previous.equalsIgnoreCase(promptId)
                && sessions.isHarnessSettledPrompt(tenantId, sessionId, previous)) {
            current.observeTerminal(harnessSessionId, previous);
        }
    }

    @Override
    public void observeTerminal(String tenantId, String sessionId, String bootId, String promptId) {
        HostedHarnessClient current = client;
        if (current != null) {
            current.observeTerminal(sessionId, promptId);
        }
    }

    @Override
    public Admission continueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        return doContinueManagedRuntime(tenantId, sessionId, promptId,
                checkpointId, activationId);
    }

    private Admission doContinueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        sessions.findTurnApprovalSelection(tenantId, sessionId, promptId);
        // Resolve the attachment BEFORE fetching the client: the resolution
        // may block on a create/load round trip, and an adoption closing the
        // captured client during that window would strand this call on a
        // dead instance instead of the rebuilt one.
        HarnessSessionRef ref = attachment(tenantId, sessionId, true);
        PromptReceipt receipt = turnAdmission(tenantId, sessionId, ref,
                attached -> client().continueManagedRuntime(attached, promptId, checkpointId, activationId));
        completeRecovery(attachmentKey(tenantId, sessionId), ref);
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    @Override
    public Admission cancelManagedRuntime(String tenantId, String sessionId,
            String promptId, String checkpointId, String activationId) {
        return doCancelManagedRuntime(tenantId, sessionId, promptId,
                checkpointId, activationId);
    }

    private Admission doCancelManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        HarnessSessionRef ref = requirePlacedSession(tenantId, sessionId).workspace() == null
                ? cancellationAttachment(tenantId, sessionId)
                : cancellationAttachment(tenantId, sessionId, promptId);
        PromptReceipt receipt = client().cancelManagedRuntime(
                new CancelManagedRuntime(ref,
                        promptId, checkpointId, activationId));
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        attachments.computeIfPresent(key, (ignored, held) -> {
            var recovery = ref.getRuntimeRecovery();
            if (held == ref && recovery != null
                    && checkpointId.equals(recovery.getCheckpointId())
                    && activationId.equals(recovery.getActivationId())) {
                pendingRecovery.remove(key);
            }
            return held;
        });
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    @Override
    public void pushEvents(String tenantId, String sessionId, String holderBootId, String turnId,
            String promptId, String eventEpoch, long afterSequence, long deadlineNanos) {
        requireShellApproval(requirePlacedSession(tenantId, sessionId));
        HostedHarnessClient source = client();
        if (!holderBootId.equals(source.capabilities().getBootId())) {
            throw new IllegalStateException("Original Harness generation is unavailable");
        }
        HarnessSessionRef ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (ref != null) {
            try {
                source.pushEvents(ref, turnId, promptId, eventEpoch, afterSequence);
                return;
            } catch (DaemonHttpException error) {
                if (!evictVanished(tenantId, sessionId, ref, error)) {
                    throw error;
                }
            }
        }
        if (deadlineNanos - System.nanoTime() <= 0) {
            throw new IllegalStateException("The Turn's dispatch deadline has passed");
        }
        if (placementCall(tenantId, sessionId) == null) {
            throw new IllegalStateException("Original Harness attachment is unavailable");
        }
        source.pushUnattachedEvents(sessionId, turnId, promptId, eventEpoch, afterSequence);
    }

    @Override
    public void resolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        doResolveAction(tenantId, sessionId, actionId, response);
    }

    private void doResolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        SessionRecord session = requireReadyForNewWork(tenantId, sessionId, true);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        Supplier<HarnessSessionRef> resolve = () -> {
            HarnessSessionRef cached = attachments.get(key);
            if (cached != null) {
                return cached;
            }
            // A resident Harness refuses an ordinary load after the dispatcher loses its cache.
            doCreateOrLoad(tenantId, sessionId, true,
                    sessionStore.isEnabled() || session.workspace() != null
                            || workspaceExecution.verifiedRecoveryEnabled(), true);
            return attachments.get(key);
        };
        List<Map<String, Object>> answers = null;
        if (response.has("answers")) {
            answers = new ArrayList<>();
            for (JsonNode answer : response.get("answers")) {
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("questionId", answer.path("questionId").textValue());
                if (answer.has("optionIds")) {
                    List<String> options = new ArrayList<>();
                    answer.get("optionIds").forEach(option -> options.add(option.textValue()));
                    item.put("optionIds", options);
                }
                if (answer.has("text")) {
                    item.put("text", answer.get("text").textValue());
                }
                answers.add(item);
            }
        }
        List<Map<String, Object>> questionAnswers = answers;
        withAttachment(tenantId, sessionId, true, resolve, ref -> {
            if (questionAnswers != null) {
                client().resolveQuestion(ref, actionId, questionAnswers, response.path("inputRevision").asLong(),
                        response.path("policyRevision").asText());
            } else {
                client().resolveAction(
                            ref,
                            actionId,
                            response.path("optionId").asText(),
                            response.path("inputRevision").asLong(),
                            response.path("policyRevision").asText());
            }
            return null;
        });
    }

    @Override
    public void cancel(String tenantId, String sessionId) {
        doCancel(tenantId, sessionId);
    }

    private void doCancel(String tenantId, String sessionId) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        HarnessSessionRef ref = cancellationAttachment(tenantId, sessionId);
        client().cancelTurn(ref);
        completeRecovery(attachmentKey(tenantId, sessionId), ref);
    }

    @Override
    public void cancelOriginalTurn(String tenantId, String sessionId, String promptId) {
        requireTargetedCancellation(promptId);
        HarnessSessionRef ref = cancellationAttachment(tenantId, sessionId, promptId);
        client().cancelTurn(ref, promptId);
    }

    @Override
    public boolean sendUserMessagesNow(String tenantId, String sessionId) {
        HarnessSessionRef ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (ref != null) {
            if (ref.isRecoveryCleanupOnly()) {
                return false;
            }
            try {
                return client().sendUserMessagesNow(ref);
            } catch (DaemonHttpException error) {
                if (evictVanished(tenantId, sessionId, ref, error)) {
                    return false;
                }
                throw error;
            }
        }
        if (placementCall(tenantId, sessionId) == null) {
            return false;
        }
        try {
            return client().sendUserMessagesNow(sessionId);
        } catch (DaemonHttpException error) {
            if (error.getStatusCode() == 404
                    && "hosted_session_not_found".equals(error.getErrorCode())) {
                return false;
            }
            throw error;
        }
    }

    @Override
    public void rename(String tenantId, String sessionId, String title) {
        doRename(tenantId, sessionId, title);
    }

    @Override
    public void rename(String tenantId, String sessionId, String title, long revision) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        // The first attachment belongs to the Turn: a load before its create finds no journal to open, and from
        // another replica it can fail that create.
        if (session.harnessBootId() == null && !attachments.containsKey(attachmentKey(tenantId, sessionId))) {
            return;
        }
        requireShellApproval(session);
        HarnessSessionRef ref = checkedAttachment(tenantId, sessionId, false);
        client().updateSessionTitle(ref, title, revision);
    }

    private void doRename(String tenantId, String sessionId, String title) {
        HarnessSessionRef ref = attachment(tenantId, sessionId, false);
        client().updateSessionTitle(ref, title);
    }

    @Override
    public Map<String, Object> runAutomationOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        if ("cancel_run".equals(body.get("kind"))) {
            HarnessSessionRef ref = committedStopAttachment(tenantId, sessionId, false);
            return client().runAutomationOperation(ref, body);
        }
        // Automation operations drive new work (a fire admits an input
        // and wakes a turn), so a cached attachment is no admission:
        // the Workspace checks submit and continueManagedRuntime run
        // apply to every relay.
        requireReadyForNewWork(tenantId, sessionId, false);
        // Resolve the attachment BEFORE fetching the client: the
        // resolution may block on a create/load round trip, and an
        // adoption closing the captured client during that window
        // would strand this call on a dead instance instead of the
        // rebuilt one (the ordering doContinueManagedRuntime follows).
        return withAttachment(tenantId, sessionId, () -> {
            reattachTakenOver(tenantId, sessionId);
            return automationAttachment(tenantId, sessionId);
        }, ref -> client().runAutomationOperation(ref, body));
    }

    @Override
    public void runChildOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        // Same ordering as the automation relay: the attachment
        // resolves first, the client reads after it.
        Supplier<HarnessSessionRef> resolve = () -> {
            if (!attachments.containsKey(attachmentKey(tenantId, sessionId))
                    && requirePlacedSession(tenantId, sessionId)
                            .harnessBootId() != null) {
                // Relay writes reattach the original Session without
                // driving the parent's parked Turn.
                createOrLoad(tenantId, sessionId, true, true);
            }
            return attachment(tenantId, sessionId, true);
        };
        if ("cancel".equals(body.get("kind")) || "close_scope".equals(body.get("kind"))) {
            HarnessSessionRef ref = resolve.get();
            client().runChildOperation(ref, body);
            return;
        }
        withAttachment(tenantId, sessionId, resolve, ref -> {
            client().runChildOperation(ref, body);
            return null;
        });
    }

    @Override
    public Map<String, Object> runMessageOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        // A receipt admits an input and wakes a turn in its target, and
        // the consume reconciliation reloads a Session whose wake pump
        // then runs the waiting input: both drive new work, so they take
        // the automation relay's Workspace checks. The sender's own
        // steps are journal writes, and H4e-b3's command verbs (a body
        // naming commandId) commit no input and never start work, so
        // they keep the same journal admission as the sender's steps
        // without the Workspace view. Every verb re-attaches a Session
        // a prior control-plane process attached, since the relay's
        // ledger outlives that process.
        Object kind = body.get("kind");
        if ("stop".equals(kind)) {
            // Resolve the attachment before fetching the client: the
            // load can adopt a new generation, which closes the old one.
            HarnessSessionRef ref = messageStopAttachment(tenantId, sessionId);
            return client().runMessageOperation(ref, body);
        }
        if ("receive".equals(kind) || "consume".equals(kind)) {
            requireReadyForNewWork(tenantId, sessionId, false);
        }
        return withAttachment(tenantId, sessionId, () -> {
            reattachTakenOver(tenantId, sessionId);
            return attachment(tenantId, sessionId, true);
        }, ref -> client().runMessageOperation(ref, body));
    }

    /**
     * H4f × H4d-b: the attachment a stopped run's message stop goes
     * through. A Session this process does not hold is loaded with its
     * message inputs already stopped, so the load's wake pump never starts
     * one before the stop arrives; a Session an earlier process attached
     * re-attaches passively, driving nothing. It is authorized by the
     * committed stop its caller read, not by a CANCELLING Turn (message
     * work never makes one) or a grant that may have changed since.
     */
    private HarnessSessionRef messageStopAttachment(String tenantId,
            String sessionId) {
        return committedStopAttachment(tenantId, sessionId, true);
    }

    private HarnessSessionRef committedStopAttachment(String tenantId,
            String sessionId, boolean stopMessages) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                loadCommittedStopAttachment(tenantId, sessionId, stopMessages));
    }

    private HarnessSessionRef loadCommittedStopAttachment(String tenantId,
            String sessionId, boolean stopMessages) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef cached = attachments.get(key);
        if (cached != null) {
            return cached;
        }
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            workspaceExecution.authorizeCommittedStop(session);
        }
        var childContext = new PublicChildContext(session);
        AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session, childContext);
        boolean externalChildren = externalPackageChildren(session, childContext);
        LoadHarnessSession load = new LoadHarnessSession(session.sessionId(),
                        managedSessionStore(session),
                        session.harnessBootId() != null, toolProfile(session),
                        false, false,
                        suppressChildAgents(session, externalChildren, childContext))
                        .withExternalPackageChildren(externalChildren)
                        .withCrossWorkspaceDelegation(mayDelegate(session))
                        .withSameWorkspaceWorktreeDelegation(mayDelegateWorktree(session))
                        .withHarnessPlacement(placementDescriptor(session))
                        .withAgentDefinition(agentDefinition(session, false, compiled))
                        .withModelConfigDigest(modelConfigDigest(session))
                        .withMemoryStoreId(session.memoryStoreId())
                        .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                        .withMcpServers(mcpServers(session, compiled))
                        .withHookCatalog(hookCatalog(compiled))
                        .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                        .withPublicChildModelRoute(publicChildModelRoute(session, childContext))
                        .withPublicChildExtensionAgent(publicChildExtensionAgent(session, externalChildren, childContext))
                        .withForegroundOnly(foregroundOnly(session))
                        .withAskUserQuestionEnabled(session.askUserQuestionEnabled())
                        .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
        HarnessSessionRef attached = client().loadSession(
                stopMessages ? load.withStoppedMessages() : load);
        if (session.workspace() != null && !actions.approvalMode(tenantId,
                sessionId).equals(attached.getApprovalMode())) {
            throw new IllegalStateException(
                    "Hosted Harness did not confirm the Session approval mode");
        }
        publishAttachment(key, attached);
        return attached;
    }

    /**
     * A Session a prior control-plane process attached: a plain load
     * answers hosted_session_already_attached until the Harness evicts it,
     * so re-attach through the takeover load a Turn uses
     * (HarnessCoordinator.runClaimed).
     */
    private void reattachTakenOver(String tenantId, String sessionId) {
        if (!attachments.containsKey(attachmentKey(tenantId, sessionId))
                && requirePlacedSession(tenantId, sessionId)
                        .harnessBootId() != null) {
            recoverManagedRuntime(tenantId, sessionId, false);
        }
    }

    @Override
    public Map<String, Object> runChannelOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        requireReadyForNewWork(tenantId, sessionId, false);
        if ("cancel_delivery".equals(body.get("kind"))) {
            HarnessSessionRef ref = channelAttachment(tenantId, sessionId);
            return client().runChannelOperation(ref, body);
        }
        return withAttachment(tenantId, sessionId, () -> channelAttachment(tenantId, sessionId),
                ref -> client().runChannelOperation(ref, body));
    }

    @Override
    public String closeSession(String tenantId, String sessionId) {
        return doCloseSession(tenantId, sessionId);
    }

    @Override
    public String writerIdentity() {
        HostedHarnessClient current = client;
        if (current == null) {
            return null;
        }
        try {
            return current.capabilities().getBootId();
        } catch (RuntimeException closed) {
            return null;
        }
    }

    @Override
    public void recoverForWake(String tenantId, String sessionId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        // Passive load always makes a round trip, even with a cached ref, and never
        // drives an unrelated foreground Turn. The loaded wake pump owns its inputs.
        doCreateOrLoad(tenantId, sessionId, true, true, false);
    }

    @Override
    public List<AttachedSession> attachedSessions() {
        return attachments.keySet().stream()
                .map(key -> holderInstanceId == null
                        ? new AttachedSession(key.tenantId(), key.sessionId())
                        : new AttachedSession(key.tenantId(), key.sessionId(),
                                writerIdentity(), key.placementEpoch()))
                .toList();
    }

    private String doCloseSession(String tenantId, String sessionId) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef managementRef = mcpManagementAttachments.get(key);
        removeAttachment(key, attachments.get(key));
        mcpManagementAttachments.remove(key, managementRef);
        HostedHarnessClient current = client();
        current.closeSession(sessionId);
        // The client rejects an answer from any other boot.
        return current.capabilities().getBootId();
    }

    @Override
    public void close() {
        HostedHarnessClient current;
        clientLock.lock();
        try {
            closed = true;
            current = client;
            client = null;
        } finally {
            clientLock.unlock();
        }
        // client.close() awaits its executors for seconds; holding
        // clientLock across it stalls every client() caller behind the
        // shutdown wait. The capture keeps the no-leak guarantee: builds
        // publish under the same lock, so a client built later either sees
        // closed or is captured here.
        if (current != null) {
            current.close();
        }
        attachments.forEach(this::removeAttachment);
        mcpManagementAttachments.forEach((key, ref) -> mcpManagementAttachments.remove(key, ref));
    }

    /**
     * A channel route's Session is created without input, so the Harness
     * holds no journal for it until its first channel operation: create it
     * then. A Session the Harness already holds answers the create with 409,
     * which create() turns into a load.
     */
    private HarnessSessionRef channelAttachment(String tenantId,
            String sessionId) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null) {
            SessionRecord session = requirePlacedSession(tenantId,
                    sessionId);
            try {
                createOrLoad(tenantId, sessionId,
                        session.harnessBootId() != null, false);
            } catch (DaemonHttpException error) {
                // The Harness still holds the Session this control plane
                // attached before it restarted: re-take it passively, the
                // way the other cold attachments re-acquire a live one.
                if (!alreadyHeld(error)) {
                    throw error;
                }
                createOrLoad(tenantId, sessionId, true, true);
            }
            attachment = attachments.get(key);
        }
        return attachment;
    }

    /**
     * An automation verb can be the first thing a Session ever does: a
     * Session created with no input has no journal on the Harness to load,
     * so resolve it the way that first Turn would — create when the store
     * never bound a boot id, and re-take passively when the Harness
     * already holds the Session. The create also binds the boot id at
     * Session level, so the next cold verb loads instead of collecting
     * the create's 409.
     */
    private HarnessSessionRef automationAttachment(String tenantId,
            String sessionId) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null || attachment.isRecoveryCleanupOnly()) {
            boolean bound = session.harnessBootId() != null;
            try {
                createOrLoad(tenantId, sessionId, bound, false);
            } catch (DaemonHttpException error) {
                // The Harness already holds a Session this store never
                // bound (a peer's create, or this one's lost answer):
                // re-take it passively, the way the channel attachment
                // does.
                if (!alreadyHeld(error)) {
                    throw error;
                }
                createOrLoad(tenantId, sessionId, true, true);
            }
            attachment = attachments.get(key);
            if (!bound && attachment != null) {
                sessions.bindSessionHarness(tenantId, sessionId,
                        attachment.getHarnessBootId());
            }
        }
        return attachment;
    }

    private HarnessSessionRef mcpManagementAttachment(String tenantId, String sessionId, boolean initialize) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null) {
            SessionRecord session = requirePlacedSession(tenantId, sessionId);
            doCreateOrLoad(tenantId, sessionId, !initialize || session.harnessBootId() != null, false, false, true);
            attached = mcpManagementAttachments.get(key);
        }
        return attached;
    }

    private HarnessSessionRef attachment(String tenantId, String sessionId, boolean newWork) {
        requireShellApproval(requirePlacedSession(tenantId, sessionId));
        return checkedAttachment(tenantId, sessionId, newWork);
    }

    /** For a caller that has just read the Session and checked its Shell approval. */
    private HarnessSessionRef checkedAttachment(String tenantId, String sessionId, boolean newWork) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null || newWork && attachment.isRecoveryCleanupOnly()) {
            createOrLoad(tenantId, sessionId, true,
                    !newWork && workspaceExecution.verifiedRecoveryEnabled());
            attachment = attachments.get(key);
        }
        return attachment;
    }

    private HarnessSessionRef cancellationAttachment(String tenantId, String sessionId) {
        requireShellApproval(requirePlacedSession(tenantId, sessionId));
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null) {
            recoverManagedRuntime(tenantId, sessionId, true);
            attached = attachments.get(key);
        }
        return attached;
    }

    private HarnessSessionRef cancellationAttachment(String tenantId, String sessionId, String promptId) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        requireTargetedCancellation(promptId);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null || attached.isRecoveryCleanupOnly()) {
            recoverManagedRuntime(tenantId, sessionId, true, promptId);
            attached = attachments.get(key);
        }
        return attached;
    }

    private void requireTargetedCancellation(String promptId) {
        if (promptId == null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        if (!client().capabilities().getFeatures().contains("targeted-cancel/1")) {
            throw new IllegalStateException("Hosted targeted cancellation is unavailable");
        }
    }

    private SessionRecord requireReadyForNewWork(String tenantId, String sessionId, boolean actionResponse) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actionResponse) {
                workspaceExecution.authorizeActionResponse(session);
                if (!WorkspaceToolProfiles.isExternal(session.toolProfile()) || !workspaceExecution.isExternal(session.workspace())) {
                    workspaceExecution.verifyMountForProbe(session.workspace());
                }
            } else {
                workspaceExecution.authorize(session);
            }
        }
        requireApprovalSelectionSupport(session);
        return session;
    }

    private HarnessSessionRef create(SessionRecord session, boolean passiveManagedRuntimeRecovery, boolean mcpManagementOnly) {
        requireApprovalSelectionSupport(session);
        try {
            String profile = toolProfile(session);
            var childContext = new PublicChildContext(session);
            boolean externalChildren = externalPackageChildren(session, childContext);
            CreateHarnessSession.Builder builder =
                    CreateHarnessSession.builder()
                            .harnessSessionId(session.sessionId())
                            .modelConfigDigest(modelConfigDigest(session))
                            .memoryStoreId(session.memoryStoreId())
                            .harnessPlacement(placementDescriptor(session))
                            .approvalMode(
                                    session.workspace() == null
                                            && session.agentDefinitionDigest() == null
                                            ? approvalMode
                                            : parseApprovalMode(
                                                    actions.approvalMode(
                                                            session.tenantId(),
                                                            session.sessionId())))
                            .approvalTimeoutMs(properties.getApprovalTimeout().toMillis())
                            .toolProfile(profile)
                            .externalPackageChildren(externalChildren)
                            .crossWorkspaceDelegation(mayDelegate(session))
                            .sameWorkspaceWorktreeDelegation(mayDelegateWorktree(session))
                            .foregroundOnly(foregroundOnly(session))
                            .askUserQuestionEnabled(session.askUserQuestionEnabled())
                            .childWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                            .childSnapshots(childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
            builder.publicChildAgentsVersion(session.publicChildAgentsVersion())
                    .publicChildModelRoute(publicChildModelRoute(session, childContext))
                    .publicChildExtensionAgent(publicChildExtensionAgent(session, externalChildren, childContext));
            if (suppressChildAgents(session, externalChildren, childContext)) {
                builder.suppressChildAgents();
            }
            if (toolPublication.isEnabled()
                    && (WorkspaceToolProfiles.isPublicShell(profile)
                            || WorkspaceToolProfiles.isExternalShell(profile)
                            || WorkspaceToolProfiles.isInternalTeamLead(profile))) {
                builder.captureBytes(toolPublication.getExecutionBytes());
            }
            ManagedSessionStoreConnection store = managedSessionStore(
                    session);
            if (store != null) {
                builder.managedSessionStore(store);
            }
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session, childContext);
            List<Map<String, Object>> mcp = mcpServers(session, compiled);
            if (mcp != null) {
                builder.mcpServers(mcp);
            }
            Map<String, Object> hooks = hookCatalog(compiled);
            if (hooks != null) {
                builder.hookCatalog(hooks);
            }
            Map<String, Object> definition = agentDefinition(session, true, compiled);
            if (definition != null) {
                builder.agentDefinition(definition);
            }
            builder.sessionSkillsRef(sessionSkillsRef(session, true)).initialSelection(initialSelection(session));
            if (sessionInstructions != null && sessionStore.isEnabled() && feature(HarnessFeature.MANAGED_INSTRUCTIONS)) {
                var pinned = sessionInstructions.pin(session.tenantId(), session.sessionId(),
                        session.workspace() == null ? workspaceId : session.workspace().getWorkspaceId(),
                        feature(HarnessFeature.WORKSPACE_RULES));
                builder.workspaceInstructionsRef(resourceRef(pinned.workspace()))
                        .userInstructionsRef(resourceRef(pinned.user()))
                        .workspaceRulesRef(resourceRef(pinned.rules()));
            }
            StoreModels.SessionLineage lineage = sessions.findChildLineage(
                    session.tenantId(), session.sessionId());
            if (lineage != null) {
                builder.lineage(lineage.parentSessionId(),
                        lineage.rootSessionId(), lineage.parentChildRunId(),
                        lineage.depth());
            }
            return client().createSession(builder.build());
        } catch (DaemonHttpException error) {
            if (!alreadyHeld(error)) {
                throw error;
            }
            return load(session, passiveManagedRuntimeRecovery || canLoadResident(error, mcpManagementOnly),
                    false, false, mcpManagementOnly);
        } catch (SessionCreationOutcomeUnknownException error) {
            try {
                return load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly);
            } catch (DaemonHttpException conflict) {
                if (passiveManagedRuntimeRecovery || !canLoadResident(conflict, mcpManagementOnly)) {
                    throw conflict;
                }
                return load(session, true, false, false);
            }
        }
    }

    private boolean canLoadResident(DaemonHttpException error, boolean mcpManagementOnly) {
        return !mcpManagementOnly && sessionStore.isEnabled()
                && error.getStatusCode() == 409
                && "hosted_session_already_attached".equals(error.getErrorCode());
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, false, null);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, boolean mcpManagementOnly) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, mcpManagementOnly, null);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, String promptId) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, false, promptId);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, boolean mcpManagementOnly, String promptId) {
        LoadHarnessSession request = loadRequest(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery,
                cancellationTakeover, promptId);
        return mcpManagementOnly ? client().loadMcpManagementSession(request) : client().loadSession(request);
    }

    private LoadHarnessSession loadRequest(SessionRecord session, boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, String promptId) {
        if ((cancellationTakeover && session.workspace() != null) || promptId != null) {
            requireTargetedCancellation(promptId);
        }
        if (!cancellationTakeover) {
            requireApprovalSelectionSupport(session);
        }
        String profile = toolProfile(session);
        ManagedSessionStoreConnection store = managedSessionStore(session);
        var childContext = new PublicChildContext(session);
        AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session, childContext);
        boolean externalChildren = externalPackageChildren(session, childContext);
        LoadHarnessSession request = new LoadHarnessSession(session.sessionId(), store,
                passiveManagedRuntimeRecovery, profile,
                driveRuntimeRecovery, cancellationTakeover,
                suppressChildAgents(session, externalChildren, childContext))
                .withExternalPackageChildren(externalChildren)
                .withCrossWorkspaceDelegation(mayDelegate(session))
                .withSameWorkspaceWorktreeDelegation(mayDelegateWorktree(session))
                .withHarnessPlacement(placementDescriptor(session))
                .withAgentDefinition(agentDefinition(session, false, compiled))
                .withModelConfigDigest(modelConfigDigest(session))
                .withMemoryStoreId(session.memoryStoreId())
                .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                .withMcpServers(mcpServers(session, compiled))
                .withHookCatalog(hookCatalog(compiled))
                .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                .withPublicChildModelRoute(publicChildModelRoute(session, childContext))
                .withPublicChildExtensionAgent(publicChildExtensionAgent(session, externalChildren, childContext))
                .withForegroundOnly(foregroundOnly(session))
                .withAskUserQuestionEnabled(session.askUserQuestionEnabled())
                .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
        if (promptId != null) {
            request.withCancellationPromptId(promptId);
        }
        return request;
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        try {
            return doRecoverManagedRuntime(tenantId, sessionId,
                    cancellation);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        }
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation, String promptId) {
        return cancellation ? recoverManagedCancellation(tenantId, sessionId, promptId)
                : recoverManagedRuntime(tenantId, sessionId, false);
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId, String sessionId) {
        return recoverManagedCancellation(tenantId, sessionId, null);
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        try {
            return doRecoverManagedCancellation(tenantId, sessionId, promptId);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        }
    }

    private Attachment doRecoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        SessionRecord session = requireRecoverableSession(tenantId, sessionId,
                true);
        return loadCancellationTakeover(session, promptId);
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner) {
        return recoverManagedFailureCancellation(tenantId, sessionId, turnId, dispatchOwner, null);
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner, String promptId) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() == null || !isWorkspaceFilesAvailable()
                || actions == null) {
            throw new IllegalStateException("Hosted Workspace files are unavailable");
        }
        workspaceExecution.authorizeRecoveryCancellation(session, turnId, dispatchOwner);
        try {
            return loadCancellationTakeover(session, promptId);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        }
    }

    @Override
    public void discardManagedRecovery(String tenantId, String sessionId) {
        // The recheck must ask the Broker again, not replay the snapshot the
        // park was decided on. Dropping the cached attachment forces the
        // next load to re-read; an in-flight RPC keeps its own ref.
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        removeAttachment(key, attachments.get(key));
    }

    @Override
    public RecoveryStatus inspectRecovery(String tenantId, String sessionId, String promptId) {
        var current = client;
        var ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (current == null || ref == null) {
            return null;
        }
        return recoveryEvidence(current.getStatus(ref, promptId));
    }

    @Override
    public RecoveryStatus inspectUnattachedRecovery(SessionRecord session, String promptId) {
        if (attachments.containsKey(attachmentKey(session.tenantId(), session.sessionId()))
                || workspaceExecution == null || !workspaceExecution.isExternal(session.workspace())) {
            return null;
        }
        return recoveryEvidence(client().getUnattachedStatus(session.sessionId(), promptId));
    }

    private static RecoveryStatus recoveryEvidence(HarnessSessionStatus status) {
        var evidence = status == null ? null : status.getRecovery();
        return evidence == null ? null : new RecoveryStatus(evidence.getState(), evidence.getReasonCode(),
                evidence.getPromptId(), evidence.isInputSettled(), evidence.isContinuationReady(),
                evidence.isNextTurnAllowed());
    }

    @Override
    public Attachment cachedRecoveryAttachment(String tenantId, String sessionId) {
        var ref = attachments.get(attachmentKey(tenantId, sessionId));
        return ref == null ? null : new Attachment(ref.getHarnessBootId(), null,
                ref.getHarnessLastEventId(), ref.getHarnessEventEpoch());
    }

    @Override
    public boolean recheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        return doRecheckRecoveryCleanup(tenantId, sessionId, promptId);
    }

    private boolean doRecheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        var ref = withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                recoveryCleanupAttachment(tenantId, sessionId, promptId));
        if (ref == null) {
            return false;
        }
        var evidence = client().getStatus(ref, promptId).getRecovery();
        if (evidence != null && evidence.isNextTurnAllowed()) {
            return true;
        }
        if (evidence == null || !evidence.isInputSettled() || !evidence.isContinuationReady()
                || !"cleanup_pending".equals(evidence.getState())) {
            return false;
        }
        workspaceExecution.authorizePassiveAttachment(requirePlacedSession(tenantId, sessionId));
        client().recheckRecoveryCleanup(ref, promptId);
        return true;
    }

    private HarnessSessionRef recoveryCleanupAttachment(String tenantId, String sessionId, String promptId) {
        var current = client();
        var key = attachmentKey(tenantId, sessionId);
        var ref = attachments.get(key);
        if (ref == null) {
            var session = requirePlacedSession(tenantId, sessionId);
            var childContext = new PublicChildContext(session);
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session, childContext);
            if (session.workspace() == null || !isWorkspaceFilesAvailable()
                    || !current.capabilities().getFeatures().contains("recovery-cleanup/1")
                    || WorkspaceToolProfiles.MCP.equals(session.toolProfile()) || hookCatalog(compiled) != null) {
                return null;
            }
            workspaceExecution.authorizePassiveAttachment(session);
            boolean externalChildren = externalPackageChildren(session, childContext);
            var loaded = current.loadSession(new LoadHarnessSession(sessionId, managedSessionStore(session), false,
                    toolProfile(session), false, false, suppressChildAgents(session, externalChildren, childContext))
                    .withExternalPackageChildren(externalChildren)
                    .withCrossWorkspaceDelegation(mayDelegate(session))
                    .withSameWorkspaceWorktreeDelegation(mayDelegateWorktree(session))
                    .withHarnessPlacement(placementDescriptor(session))
                    .withAgentDefinition(agentDefinition(session, false, compiled))
                    .withModelConfigDigest(modelConfigDigest(session))
                    .withMemoryStoreId(session.memoryStoreId())
                    .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                    .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                    .withPublicChildModelRoute(publicChildModelRoute(session, childContext))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session, externalChildren, childContext))
                    .withForegroundOnly(foregroundOnly(session))
                    .withAskUserQuestionEnabled(session.askUserQuestionEnabled())
                    .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                    .forRecoveryCleanup(promptId));
            attachments.compute(key, (ignored, held) -> {
                if (held != null) {
                    return held;
                }
                HostedHarnessClient live = client;
                if (live == null || !live.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                    throw new IllegalStateException("Hosted Harness generation moved during cleanup load");
                }
                setRecoveryMarker(key, loaded);
                return loaded;
            });
            ref = attachments.computeIfPresent(key, (ignored, held) -> {
                if (held == loaded) {
                    HostedHarnessClient live = client;
                    if (live == null || !live.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                        pendingRecovery.remove(key);
                        return null;
                    }
                }
                return held;
            });
            if (ref == null) {
                throw new IllegalStateException("Hosted Harness generation moved during cleanup load");
            }
        }
        return ref;
    }

    private Attachment loadCancellationTakeover(SessionRecord session, String promptId) {
        return withAttachmentLock(attachmentKey(session.tenantId(), session.sessionId()), () ->
                doLoadCancellationTakeover(session, promptId));
    }

    private Attachment doLoadCancellationTakeover(SessionRecord session, String promptId) {
        AttachmentKey key = attachmentKey(session.tenantId(), session.sessionId());
        // A Session THIS Harness already serves can still park a dead
        // generation's Turn: the plain cancel route settles nothing there
        // and answered the coded refusal, so the cancellation load always
        // goes out — the redispatch path's healthy-attachment shortcut
        // would swallow it. The fresh ref replaces the cached entry.
        if (session.workspace() != null || promptId != null) {
            requireTargetedCancellation(promptId);
        }
        HarnessSessionRef previous = attachments.get(key);
        HarnessSessionRef attached = load(session, true, false, true, promptId);
        attachments.compute(key, (ignored, held) -> {
            if (promptId != null && held != previous) {
                throw new IllegalStateException("Hosted cancellation attachment changed during load");
            }
            if (attached.getRuntimeRecovery() != null) {
                pendingRecovery.add(key);
            } else {
                pendingRecovery.remove(key);
            }
            return attached;
        });
        return new Attachment(attached.getHarnessBootId(),
                pendingRecovery.contains(key) ? HarnessSdkValues.recovery(attached.getRuntimeRecovery())
                        : null,
                attached.getHarnessLastEventId(),
                attached.getHarnessEventEpoch());
    }

    /**
     * Whether the Harness ref carries the Session's recorded approval mode.
     * A recovery path may have already cached the minted ref, so a failed
     * check also evicts it before later verbs can use it unchecked.
     */
    private boolean approvalModeConfirmed(SessionRecord session,
            HarnessSessionRef ref, boolean minted) {
        AttachmentKey key = attachmentKey(session.tenantId(),
                session.sessionId());
        try {
            return actions.approvalMode(session.tenantId(), session.sessionId())
                    .equals(ref.getApprovalMode());
        } catch (RuntimeException unanswered) {
            if (minted) {
                removeAttachment(key, ref);
            }
            throw unanswered;
        }
    }

    private SessionRecord requireRecoverableSession(String tenantId,
            String sessionId, boolean cancellation) {
        SessionRecord session = requirePlacedSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            if (cancellation) {
                workspaceExecution.authorizeCancellation(session);
            } else {
                workspaceExecution.authorize(session);
            }
        }
        return session;
    }

    private Attachment doRecoverManagedRuntime(String tenantId,
            String sessionId, boolean cancellation) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                recoverManagedRuntimeAttachment(tenantId, sessionId, cancellation));
    }

    private Attachment recoverManagedRuntimeAttachment(String tenantId,
            String sessionId, boolean cancellation) {
        SessionRecord session = requireRecoverableSession(tenantId, sessionId,
                cancellation);
        if (cancellation && session.workspace() != null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        if (!cancellation) {
            requireApprovalSelectionSupport(session);
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef cached = attachments.get(key);
        boolean minted = cached == null || cached.isRecoveryCleanupOnly();
        if (cached == null || cached.isRecoveryCleanupOnly()) {
            HarnessSessionRef attached = load(session, cancellation,
                    !cancellation, cancellation);
            publishAttachment(key, attached);
            cached = attached;
        } else {
            // A Session this Harness already serves is healthy, not parked on
            // a dead owner: reuse the attachment instead of re-loading it.
        }
        if (session.workspace() != null
                && !approvalModeConfirmed(session, cached, minted)) {
            removeAttachment(key, cached);
            throw new IllegalStateException(
                    "Hosted Harness did not confirm the Session approval mode");
        }
        // The snapshot of the takeover load that created the attachment is
        // handed out again only until its continue or cancel has been
        // admitted; after that a re-entered Turn just resumes pushing events.
        return new Attachment(cached.getHarnessBootId(),
                pendingRecovery.contains(key) ? HarnessSdkValues.recovery(cached.getRuntimeRecovery())
                        : null,
                cached.getHarnessLastEventId(),
                cached.getHarnessEventEpoch());
    }

    private void requireShellApproval(SessionRecord session) {
        if (session.workspace() != null
                && (WorkspaceToolProfiles.hasForegroundShell(session.toolProfile())
                        || WorkspaceToolProfiles.isExternalShell(session.toolProfile()))
                && (actions == null || !WorkspaceToolProfiles.supportsApprovalMode(
                        actions.approvalMode(session.tenantId(), session.sessionId())))) {
            throw new IllegalStateException("Hosted Workspace Shell requires a valid persisted approval mode");
        }
    }

    private void requireApprovalSelectionSupport(SessionRecord session) {
        if (WorkspaceToolProfiles.isExternal(session.toolProfile())) {
            if (!supportsLifecycle(session.toolProfile()) || session.workspace() == null
                    || workspaceExecution == null || !workspaceExecution.isExternal(session.workspace())
                    || !WorkspaceToolProfiles.hasAgentIdentity(session.agentId(), session.agentDefinitionDigest())
                    || session.publicChildAgentsVersion() != 0
                    || sessions.findChildLineage(session.tenantId(), session.sessionId()) != null
                    || sessionSkills != null && initialSelection(session) != null) {
                throw new IllegalStateException("External Workspace profile is unavailable");
            }
        }
        // Every dispatch passes here twice, so the active Turn is read only for a check that needs it.
        boolean attachmentsRefusable = WorkspaceToolProfiles.isExternal(session.toolProfile())
                || !supportsInputAttachments();
        StoreModels.TurnRecord activeTurn = attachmentsRefusable ? activeTurn(session) : null;
        if (activeTurn != null && activeTurn.input().stream().anyMatch(block -> "image".equals(block.get("type"))
                || "resource".equals(block.get("type")))) {
            throw new IllegalStateException("Hosted input attachments are unavailable");
        }
        boolean checkReasoning = !supportsReasoningEffort();
        boolean checkHostCatalog = !supportsHostModelCatalog();
        boolean checkDeclaration = !supportsModelReasoning();
        if (checkReasoning && session.modelConfigReasoningEffort()) {
            throw new IllegalStateException("Hosted Session reasoning effort is unavailable");
        }
        if ((checkReasoning || checkHostCatalog || checkDeclaration)
                && session.workspace() != null && session.modelConfigDigest() == null) {
            var selectedModel = sessionModelSnapshot(session.tenantId(), session.sessionId());
            if (selectedModel != null) {
                if (checkReasoning && selectedModel.reasoningEffort() != null) {
                    throw new IllegalStateException("Hosted reasoning effort is unavailable");
                }
                if (checkHostCatalog && selectedModel.requiresHostModelCatalog()) {
                    throw new IllegalStateException("Hosted host model catalog is unavailable");
                }
                if (checkDeclaration && selectedModel.reasoning() != null) {
                    throw new IllegalStateException("Hosted model reasoning is unavailable");
                }
                if (activeTurn == null && !attachmentsRefusable) {
                    activeTurn = activeTurn(session);
                }
                if (activeTurn != null) {
                    var turnModel = turnModelSnapshot(session.tenantId(), session.sessionId(),
                            activeTurn.promptId());
                    if (turnModel != null) {
                        if (checkReasoning && turnModel.reasoningEffort() != null) {
                            throw new IllegalStateException("Hosted reasoning effort is unavailable");
                        }
                        if (checkHostCatalog && turnModel.requiresHostModelCatalog()) {
                            throw new IllegalStateException("Hosted host model catalog is unavailable");
                        }
                        if (checkDeclaration && turnModel.reasoning() != null) {
                            throw new IllegalStateException("Hosted model reasoning is unavailable");
                        }
                    }
                }
            }
        }
        if (session.hostInstructions() && !supportsHostInstructions()) {
            throw new IllegalStateException("Hosted host instructions are unavailable");
        }
        if (session.disabledSkills() && !supportsDisabledSkills()) {
            throw new IllegalStateException("Hosted Skill disabling is unavailable");
        }
        if (lacksPinnedRules(session)) {
            throw new IllegalStateException("Hosted Workspace rules are unavailable");
        }
        boolean checkEnvironment = !supportsShellEnvironment() && session.workspace() != null;
        boolean checkInstructions = settings.isHostInstructionsEnabled() && !supportsHostInstructions();
        boolean checkDisabledSkills = settings.isSkillDisablingEnabled() && !supportsDisabledSkills();
        if (checkEnvironment || checkInstructions || checkDisabledSkills) {
            if (activeTurn == null && !attachmentsRefusable) {
                activeTurn = activeTurn(session);
            }
            var frozen = activeTurn == null ? null : sessions.findTurnSelection(session.tenantId(),
                    session.sessionId(), activeTurn.promptId());
            if (frozen != null && checkEnvironment && frozen.shellEnvironment() != null) {
                throw new IllegalStateException("Hosted Shell environment is unavailable");
            }
            if (frozen != null && checkInstructions && frozen.hostInstructions() != null) {
                throw new IllegalStateException("Hosted host instructions are unavailable");
            }
            if (frozen != null && checkDisabledSkills && frozen.disabledSkills() != null) {
                throw new IllegalStateException("Hosted Skill disabling is unavailable");
            }
        }
        if (!WorkspaceToolProfiles.supportsApprovalSelection(session)) {
            return;
        }
        var selected = sessions.findApprovalSelections(session.tenantId(), List.of(session.sessionId())).get(session.sessionId());
        requireExtendedApprovalSupport(session, selected);
        if (selected != null && selected.planMode()
                && (WorkspaceToolProfiles.isExternal(session.toolProfile()) || !supportsPlanMode())) {
            throw new IllegalStateException("Hosted Plan mode is unavailable");
        }
        boolean changed = selected != null && selected.revision() > 0;
        if (!supportsApprovalSelection(session) && (changed
                || (WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                        || WorkspaceToolProfiles.isExternalShell(session.toolProfile()))
                        && "yolo".equals(session.approvalMode()))) {
            throw new IllegalStateException("Hosted approval selection is unavailable");
        }
        if (WorkspaceToolProfiles.requiresExternalShellApprovalSelection(session.toolProfile(), session.approvalMode())
                && !supportsExternalShellApprovalSelection()) {
            throw new IllegalStateException("Hosted external Shell approval selection is unavailable");
        }
        if (changed) {
            if (!attachmentsRefusable) {
                activeTurn = activeTurn(session);
            }
            if (activeTurn != null) {
                var policy = sessions.findTurnApprovalSelection(session.tenantId(), session.sessionId(), activeTurn.promptId());
                if (policy == null) {
                    throw new IllegalStateException("The active Turn approval snapshot is missing");
                }
                requireExtendedApprovalSupport(session, policy);
                if (policy.revision() < selected.revision() && !supportsLiveApprovalSelection()) {
                    throw new IllegalStateException("Hosted live approval selection is unavailable");
                }
                if (policy.planMode() && (WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !supportsPlanMode())) {
                    throw new IllegalStateException("Hosted Plan mode is unavailable");
                }
            }
        }
    }

    private StoreModels.TurnRecord activeTurn(SessionRecord session) {
        var active = sessions.findActiveTurns(session.tenantId(), List.of(session.sessionId())).get(session.sessionId());
        return active == null ? null : sessions.findTurn(session.tenantId(), session.sessionId(), active.turnId())
                .orElseThrow(() -> new IllegalStateException("The active Turn is missing"));
    }

    private void requireExtendedApprovalSupport(SessionRecord session, ApiModels.WebShellApprovalSelection policy) {
        if (policy != null && "auto".equals(policy.mode()) && !supportsAutoApproval()) {
            throw new IllegalStateException("Hosted classifier approval is unavailable");
        }
        if (policy != null && WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                session.toolProfile(), policy.mode()) && !supportsExternalShellApprovalSelection()) {
            throw new IllegalStateException("Hosted external Shell approval selection is unavailable");
        }
        if (policy != null && policy.permissionRules() != null && !supportsPermissionRules()) {
            throw new IllegalStateException("Hosted permission rules are unavailable");
        }
    }

    private final class PublicChildContext {
        private final SessionRecord session;
        private Boolean externalPackageAdmitted;
        private boolean lineageLoaded;
        private StoreModels.SessionLineage lineage;
        private boolean launchLoaded;
        private JsonNode launchEnvelope;

        private PublicChildContext(SessionRecord session) {
            this.session = session;
        }

        boolean externalPackageAdmitted() {
            if (externalPackageAdmitted == null) {
                externalPackageAdmitted = sessions.hasExternalPackageChildAdmission(
                        session.tenantId(), session.sessionId());
            }
            return externalPackageAdmitted;
        }

        StoreModels.SessionLineage lineage() {
            if (!lineageLoaded) {
                lineage = sessions.findChildLineage(session.tenantId(), session.sessionId());
                lineageLoaded = true;
            }
            return lineage;
        }

        JsonNode launchEnvelope() {
            if (!launchLoaded) {
                var childLineage = lineage();
                if (childLineage != null) {
                    var run = extensions.findRecord(session.tenantId(), childLineage.parentSessionId(),
                            "child_run", childLineage.parentChildRunId()).orElseThrow();
                    launchEnvelope = extensions.readRecordResource(
                            session.tenantId(), childLineage.parentSessionId(), run.required("inputRef"));
                }
                launchLoaded = true;
            }
            return launchEnvelope;
        }
    }

    private Map<String, Object> publicChildModelRoute(SessionRecord session, PublicChildContext childContext) {
        if (session.publicChildAgentsVersion() != 1) {
            return null;
        }
        if (!supportsPublicChildAgents()) {
            throw publicChildRecoveryUnavailable();
        }
        var launch = childContext.launchEnvelope();
        if (launch == null) {
            return null;
        }
        var route = launch.required("publicLaunch").required("modelRoute");
        Map<String, Object> result = new LinkedHashMap<>(Map.of("authType", route.required("authType").textValue(),
                "endpointDigest", route.required("endpointDigest").textValue(),
                "providerPin", route.required("providerPin").textValue()));
        if (route.has("origin")) {
            var origin = route.get("origin");
            result.put("origin", Map.of("modelId", origin.required("modelId").textValue(),
                    "authType", origin.required("authType").textValue(), "endpointDigest", origin.required("endpointDigest").textValue(),
                    "providerPin", origin.required("providerPin").textValue()));
        }
        return result;
    }

    // #17260: a Session persisted under the public-child (shell) topology
    // cannot be opened by a Harness without public child agents. That is a
    // property of the Session's durable shape, not a transient outage, so
    // the typed decline ends the recovery instead of the generic
    // IllegalStateException feeding the coordinator's retry lane forever.
    // The decline demands positive evidence: supportsPublicChildAgents()
    // folds an unreachable daemon (and a pooled placement) into false,
    // which is safe for admission but here would terminally fail Turns on
    // a transient outage. Only a completed capabilities read that proves
    // the feature absent declines; anything else keeps the ordinary
    // transient refusal.
    private RuntimeException publicChildRecoveryUnavailable() {
        return publicChildRecoveryUnavailable(HarnessFeature.PUBLIC_CHILD_AGENTS);
    }

    private RuntimeException publicChildRecoveryUnavailable(HarnessFeature required) {
        try {
            var capabilities = client().capabilities();
            boolean advertised = required.in(capabilities.getFeatures())
                    && capabilities.getLifecycleV2Profiles().contains(WorkspaceToolProfiles.SHELL);
            if (holderInstanceId == null && !advertised) {
                return new HostedHarnessRecoveryDeclinedException(
                        HostedHarnessRecoveryDeclinedException.REASON_PUBLIC_CHILD_UNSUPPORTED);
            }
        } catch (DaemonException | IllegalStateException unreachable) {
            // Fall through to the transient refusal below.
        }
        return new IllegalStateException("Hosted Harness public child recovery is unsupported");
    }

    private Map<String, Object> publicChildExtensionAgent(
            SessionRecord session, boolean externalChildren, PublicChildContext childContext) {
        if (session.publicChildAgentsVersion() != 1) {
            return null;
        }
        var lineage = childContext.lineage();
        if (lineage == null) {
            return null;
        }
        var envelope = childContext.launchEnvelope();
        var launch = envelope.path("publicLaunch");
        if (launch.path("version").asInt() != 2) {
            if (externalChildren) {
                throw new HostedHarnessRecoveryDeclinedException(HostedHarnessRecoveryDeclinedException.REASON_PUBLIC_CHILD_UNSUPPORTED);
            }
            return null;
        }
        var view = launch.required("extensionAgent");
        var bundle = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), view.required("bundleRef"));
        var copied = resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), view.get("bundleRef")));
        for (var entry : bundle.required("packages")) {
            if (externalChildren && !view.required("pin").equals(entry.required("pin"))) {
                continue;
            }
            var ref = entry.required("contributionsRef");
            var manifest = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), ref);
            resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                    extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), ref));
            for (var part : manifest.required("parts")) {
                resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                        extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), part));
            }
        }
        return Map.of("extensionAgent", extensionJson.convertValue(view, Map.class),
                "effectiveConfigRef", Map.of("resourceId", copied.resourceId(), "kind", copied.kind(), "schemaVersion", copied.schemaVersion(),
                        "byteLength", copied.byteLength(), "digest", copied.digest()));
    }

    private boolean externalPackageChildren(SessionRecord session, PublicChildContext childContext) {
        if (session.publicChildAgentsVersion() != 1
                || !childContext.externalPackageAdmitted()) {
            return false;
        }
        if (!WorkspaceToolProfiles.SHELL.equals(session.toolProfile()) || session.agentDefinitionDigest() == null
                || session.workspace() == null || workspaceExecution == null
                || !workspaceExecution.isExternalPackageWorkspace(session.workspace())) {
            throw new IllegalStateException("The external package child Workspace registration is unavailable");
        }
        if (!supportsExternalPackageChildAgents()) {
            throw publicChildRecoveryUnavailable(HarnessFeature.EXTERNAL_PACKAGE_CHILDREN);
        }
        return true;
    }

    private boolean suppressChildAgents(SessionRecord session, boolean externalChildren, PublicChildContext childContext) {
        if (externalChildren) {
            return !settings.admitsExternalPackageChildAgents()
                    || childContext.lineage() != null;
        }
        if (session.publicChildAgentsVersion() == 1 && session.workspace() != null && workspaceExecution != null
                && workspaceExecution.isExternal(session.workspace())) {
            if (childContext.lineage() != null) {
                throw new HostedHarnessRecoveryDeclinedException(HostedHarnessRecoveryDeclinedException.REASON_PUBLIC_CHILD_UNSUPPORTED);
            }
            return true;
        }
        return WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                && !publicChildLaunchAvailable(session, childContext);
    }

    private boolean publicChildCapabilityAdmitted(SessionRecord session) {
        return session.publicChildAgentsVersion() == 1 && settings.admitsPublicChildAgents()
                && supportsPublicChildAgents();
    }

    private boolean publicChildLaunchAvailable(SessionRecord session) {
        return publicChildLaunchAvailable(session, new PublicChildContext(session));
    }

    private boolean publicChildLaunchAvailable(SessionRecord session, PublicChildContext childContext) {
        // Only a root launches children; the depth-1 child's own launch gate
        // stays closed even though it keeps the admitted execution surface.
        return publicChildCapabilityAdmitted(session) && childContext.lineage() == null;
    }

    /** A foreground-only Session has no child record funnel, so it cannot delegate either. */
    private boolean mayDelegate(SessionRecord session) {
        if (delegations == null || !properties.isCrossWorkspaceDelegationEnabled()
                || !supportsCrossWorkspaceDelegation() || foregroundOnly(session)) {
            return false;
        }
        var source = delegations.source(session.tenantId(), session.sessionId());
        return source != null && source.mayDelegate();
    }

    private boolean mayDelegateWorktree(SessionRecord session) {
        if (!localSessionWorktrees || delegations == null || !properties.isSameWorkspaceWorktreeDelegationEnabled()
                || !supportsSameWorkspaceWorktreeDelegation() || foregroundOnly(session)) {
            return false;
        }
        var source = delegations.source(session.tenantId(), session.sessionId());
        return source != null && source.mayDelegate() && session.workspace() != null
                && !".".equals(session.workspace().getCwdRelative())
                && session.workspace().equals(delegations.localProject(session.tenantId(), session.sessionId()));
    }

    private boolean foregroundOnly(SessionRecord session) {
        if (WorkspaceToolProfiles.CONFINED_SHELL.equals(session.toolProfile())) {
            return true;
        }
        // D5′: an admitted public child Session (persisted version 1) keeps its
        // background surface on SSH — roots and depth-1 children alike. The
        // worker refuses a version-1 attach that carries foregroundOnly:true,
        // so this follows the persisted capability, NOT the mutable
        // workspace-child-agents-enabled switch: toggling that switch stops new
        // launches (publicChildLaunchAvailable) but must not strand an already
        // admitted Session's attach surface.
        // The external foreground-Shell profile has no background commands or monitors.
        return WorkspaceToolProfiles.isExternalShell(session.toolProfile())
                || sshWorkspace(session) && session.publicChildAgentsVersion() != 1;
    }

    private boolean sshWorkspace(SessionRecord session) {
        return session.workspace() != null && ssh != null
                && ssh.runtimeStorage(session.tenantId(), session.workspace().getStorageId()) != null;
    }

    private static String toolProfile(SessionRecord session) {
        if (session.workspace() == null) {
            return null;
        }
        if (session.toolProfile() == null || session.toolProfile().isBlank()) {
            throw new IllegalStateException("Hosted Workspace Session tool profile is missing");
        }
        return session.toolProfile();
    }

    private AgentDefinitionCompiler.Compiled compiledDefinition(SessionRecord session) {
        return compiledDefinition(session, new PublicChildContext(session));
    }

    private AgentDefinitionCompiler.Compiled compiledDefinition(
            SessionRecord session, PublicChildContext childContext) {
        if (session.agentDefinitionDigest() == null || definitions == null) {
            return null;
        }
        var compiled = AgentDefinitionCompiler.fromPinnedContent(
                definitions.pinnedContent(session), session.workspace() != null,
                session.approvalMode(), session.toolProfile());
        if (session.publicChildAgentsVersion() == 1 && (!compiled.mcpServers().isEmpty() || compiled.hookCatalogPresent())
                && childContext.externalPackageAdmitted()
                && childContext.lineage() != null) {
            // Independent MCP and Hook pins belong to the root. The child's process grant names its exact package operations.
            return new AgentDefinitionCompiler.Compiled(compiled.modelId(), compiled.instructions(), compiled.approvalMode(),
                    compiled.toolProfile(), compiled.skills(), List.of(), null, false);
        }
        return compiled;
    }

    private Map<String, Object> agentDefinition(SessionRecord session,
            boolean create, AgentDefinitionCompiler.Compiled compiled) {
        if (session.agentDefinitionDigest() == null) {
            return null;
        }
        Map<String, Object> pin = new LinkedHashMap<>();
        pin.put("agentId", session.agentId());
        pin.put("revision", session.agentRevision());
        pin.put("digest", session.agentDefinitionDigest());
        if (!create) {
            return pin;
        }
        if (definitions == null || resources == null || !sessionStore.isEnabled()) {
            throw new IllegalStateException("Agent definitions require the Managed Session Store");
        }
        if (compiled.modelId() != null) {
            pin.put("model", Map.of("id", compiled.modelId()));
        }
        String instructions = compiled.instructions();
        if (instructions != null && !instructions.isEmpty()) {
            String workspace = session.workspace() == null ? workspaceId
                    : session.workspace().getWorkspaceId();
            var ref = resources.publishAgentInstructions(session.tenantId(),
                    workspace, session.sessionId(), instructions);
            pin.put("instructionsRef", Map.of("resourceId", ref.resourceId(),
                    "kind", ref.kind(), "schemaVersion", ref.schemaVersion(),
                    "byteLength", ref.byteLength(), "digest", ref.digest()));
        }
        if (!compiled.skills().isEmpty()) {
            String workspace = session.workspace().getWorkspaceId();
            var ref = resources.publishAgentSkills(session.tenantId(), workspace,
                    session.sessionId(), compiled.skills());
            pin.put("skillsRef", Map.of("resourceId", ref.resourceId(),
                    "kind", ref.kind(), "schemaVersion", ref.schemaVersion(),
                    "byteLength", ref.byteLength(), "digest", ref.digest()));
        }
        return pin;
    }

    private Map<String, Object> initialSelection(SessionRecord session) {
        return sessionSkills == null ? null : sessionSkills.initialSelection(session.tenantId(), session.sessionId());
    }

    /** Whether the Session pinned Workspace rules that this Harness would drop. */
    private boolean lacksPinnedRules(SessionRecord session) {
        return sessionInstructions != null && !feature(HarnessFeature.WORKSPACE_RULES)
                && sessionInstructions.hasRules(session.tenantId(), session.sessionId());
    }

    private static Map<String, Object> resourceRef(ToolResultResourceRef ref) {
        return ref == null ? null : Map.of("resourceId", ref.resourceId(), "kind", ref.kind(),
                "schemaVersion", ref.schemaVersion(), "byteLength", ref.byteLength(), "digest", ref.digest());
    }

    private Map<String, Object> sessionSkillsRef(SessionRecord session, boolean create) {
        var skills = sessionSkills == null ? null : sessionSkills.snapshot(session.tenantId(), session.sessionId());
        if (skills == null) {
            return null;
        }
        if (!supportsSessionSkills()) {
            throw new IllegalStateException("The Hosted Harness does not support Session Skills");
        }
        byte[] bytes = AgentDefinitionExtensions.skillsBytes(skills);
        String digest = DigestUtils.sha256Hex(bytes);
        if (create) {
            resources.publishAgentSkills(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(), skills);
        }
        return Map.of("resourceId", "agent-skills-" + digest, "kind", "managed-agent-skills", "schemaVersion", 1,
                "byteLength", bytes.length, "digest", digest);
    }

    private List<Map<String, Object>> mcpServers(SessionRecord session,
            AgentDefinitionCompiler.Compiled compiled) {
        if (compiled == null || WorkspaceToolProfiles.READ.equals(session.toolProfile())) {
            return null;
        }
        List<Map<String, Object>> pins = compiled.mcpServers();
        if (!pins.isEmpty() && WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                && (!client().capabilities().getFeatures().contains("workspace-shell-mcp/1")
                        || !client().capabilities().getLifecycleV2Profiles().contains(session.toolProfile()))) {
            throw new IllegalStateException("Hosted Workspace Shell with MCP is unavailable");
        }
        return pins.isEmpty() ? null : pins;
    }

    private Map<String, Object> hookCatalog(AgentDefinitionCompiler.Compiled compiled) {
        return compiled == null ? null : compiled.hookCatalog();
    }

    private ManagedSessionStoreConnection managedSessionStore(
            SessionRecord session) {
        if (!sessionStore.isEnabled()) {
            return null;
        }
        String workspace = session.workspace() == null ? workspaceId
                : session.workspace().getWorkspaceId();
        ManagedSessionStoreConnection.Builder builder =
                ManagedSessionStoreConnection.builder()
                        .baseUri(URI.create(sessionStore.getBaseUrl()))
                        .tenantId(session.tenantId())
                        .workspaceId(workspace)
                        .writerId(client().capabilities().getBootId())
                        .leaseDuration(
                                sessionStore.getWriterLeaseDuration())
                        .allowInsecureHttp(
                                sessionStore.isAllowInsecureHttp());
        PoolCall call = placementCall(session.tenantId(), session.sessionId());
        if (call != null) {
            builder.writerToken(call.writerToken());
        } else if (credentials.isBound()) {
            builder.writerToken(credentials.issue(session.tenantId(), workspace, session.sessionId()));
        }
        return builder.build();
    }

    private HostedHarnessClient client() {
        if (closed) {
            throw new IllegalStateException("Hosted Harness connector is closed");
        }
        HostedHarnessClient current = client;
        if (current == null) {
            throw new IllegalStateException("Hosted Harness connector has no configured holder client");
        }
        return current;
    }

    private static DaemonApprovalMode parseApprovalMode(String value) {
        if (StringUtils.isBlank(value)) {
            return DaemonApprovalMode.YOLO;
        }
        try {
            return DaemonApprovalMode.valueOf(value.toUpperCase(Locale.ROOT)
                    .replace('-', '_'));
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException(
                    "Unsupported Hosted Harness approval mode", error);
        }
    }

    Map<AttachmentKey, CachedAttachmentRefs> snapshotCachedAttachments() {
        Map<AttachmentKey, CachedAttachmentRefs> snapshot = new LinkedHashMap<>();
        attachments.forEach((key, ref) -> snapshot.put(key, new CachedAttachmentRefs(ref, null)));
        mcpManagementAttachments.forEach((key, ref) -> snapshot.merge(
                key,
                new CachedAttachmentRefs(null, ref),
                (existing, added) -> new CachedAttachmentRefs(existing.attachment(), added.management())));
        return snapshot;
    }

    void evictCachedAttachment(AttachmentKey key, CachedAttachmentRefs expected) {
        HostedHarnessClient current = this.client;
        if (expected.attachment() != null && removeAttachment(key, expected.attachment()) && current != null) {
            current.retireAttachment(expected.attachment());
        }
        if (expected.management() != null
                && mcpManagementAttachments.remove(key, expected.management())
                && current != null) {
            current.retireAttachment(expected.management());
        }
    }

    private static final class AttachmentLock {
        private final ReentrantLock lock = new ReentrantLock();
        private int holders;
    }

    record CachedAttachmentRefs(HarnessSessionRef attachment, HarnessSessionRef management) {
    }

    record AttachmentKey(String tenantId, String registeredWorkspaceId, String sessionId, long placementEpoch) {
    }
}
