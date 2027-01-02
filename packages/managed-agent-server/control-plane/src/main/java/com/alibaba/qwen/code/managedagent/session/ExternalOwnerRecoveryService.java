package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Dual-gated owner-confirmed loss declaration for private {@code external-workspace}
 * bindings. Completely separate from the operator-only
 * {@code ExternalWorkspaceRecoveryService}: requires both deployment opt-in
 * ({@code external-owner-recovery-enabled=true}) and per-storage opt-in
 * ({@code privateOwnerActorId == actorId && ownerSelfRecovery == true}).
 */
@Service
public class ExternalOwnerRecoveryService {
    private static final String IDEMPOTENCY_PATTERN = "[A-Za-z0-9._:-]{1,128}";
    // A close or delete whose Worker is gone can only finish after the owner confirms the loss.
    private static final Set<String> RECOVERABLE_STATUSES = Set.of("ACTIVE", "CLOSING", "DELETING");

    private final ManagedAgentService sessions;
    private final ManagedWorkspaceRegistry workspaces;
    private final ExternalOwnerRecoveryRepository repository;
    private final ManagedAgentSettings settings;
    private final RequestDigests digests;
    private final ObjectProvider<ExternalOwnerLossDeclarer> lossDeclarers;

    public ExternalOwnerRecoveryService(ManagedAgentService sessions,
            ManagedWorkspaceRegistry workspaces,
            ExternalOwnerRecoveryRepository repository,
            ManagedAgentSettings settings,
            RequestDigests digests,
            ObjectProvider<ExternalOwnerLossDeclarer> lossDeclarers) {
        this.sessions = Objects.requireNonNull(sessions, "sessions");
        this.workspaces = Objects.requireNonNull(workspaces, "workspaces");
        this.repository = Objects.requireNonNull(repository, "repository");
        this.settings = Objects.requireNonNull(settings, "settings");
        this.digests = Objects.requireNonNull(digests, "digests");
        this.lossDeclarers = Objects.requireNonNull(lossDeclarers, "lossDeclarers");
    }

    public boolean isConfirmReattachAvailable(SessionRecord session, String actorId) {
        if (session == null || actorId == null || !RECOVERABLE_STATUSES.contains(session.status())) {
            return false;
        }
        ContextBinding binding = session.workspace();
        if (binding == null || !isDeploymentEnabled()) {
            return false;
        }
        ExternalOwnerLossDeclarer declarer = lossDeclarers.getIfAvailable();
        if (declarer == null) {
            return false;
        }
        try {
            if (!workspaces.isSessionOwner(session.tenantId(), actorId, session.sessionId())
                    || !repository.isOwnerSelfRecoveryEligible(session.tenantId(), actorId, binding.getStorageId())) {
                return false;
            }
            return "ACTIVE".equals(session.status())
                    ? declarer.hasRecoverableExternalBinding(
                            session.tenantId(), session.sessionId(), binding.getWorkspaceId(), binding.getStorageId())
                    : declarer.hasStalledExternalBinding(
                            session.tenantId(), session.sessionId(), binding.getWorkspaceId(), binding.getStorageId());
        } catch (RuntimeException unavailable) {
            // The recovery capability projection must never fail the Session
            // list or recovery query; unreadable state withholds only the action.
            return false;
        }
    }

    public ExternalReattachResult confirmReattach(String tenantId, String actorId,
            String sessionId, String idempotencyKey, String reason) {
        if (idempotencyKey == null || !idempotencyKey.matches(IDEMPOTENCY_PATTERN)) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Idempotency-Key must be 1-128 safe characters.");
        }
        String normalizedReason = normalizeReason(reason);
        // Non-owner access to a private external workspace folds to 404 here via
        // ManagedWorkspaceRegistry / ExternalPrivateWorkspaceGuard.
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (session.workspace() != null && !workspaces.isSessionOwner(tenantId, actorId, sessionId)) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only the Session owner may confirm external recovery.");
        }
        if (!RECOVERABLE_STATUSES.contains(session.status())) {
            throw new ManagedAgentException(409, "session_not_active",
                    "Session must be ACTIVE, CLOSING or DELETING to confirm external recovery.");
        }
        ContextBinding binding = session.workspace();
        ExternalOwnerLossDeclarer declarer = lossDeclarers.getIfAvailable();
        if (binding == null || !isDeploymentEnabled() || declarer == null
                || !repository.isOwnerSelfRecoveryEligible(tenantId, actorId, binding.getStorageId())) {
            throw new ManagedAgentException(409, "external_owner_recovery_unavailable",
                    "Owner-confirmed external recovery is unavailable for this Session.");
        }
        String workspaceId = binding.getWorkspaceId();
        String storageId = binding.getStorageId();
        Map<String, Object> semantic = new LinkedHashMap<>();
        semantic.put("sessionId", sessionId);
        semantic.put("workspaceId", workspaceId);
        semantic.put("storageId", storageId);
        if (normalizedReason != null) {
            semantic.put("reason", normalizedReason);
        }
        String requestDigest = digests.digest(semantic);
        ExternalOwnerRecoveryRepository.Claim claim = repository.claimOrLoad(
                tenantId, sessionId, workspaceId, storageId, actorId,
                idempotencyKey, requestDigest, normalizedReason,
                () -> declarer.findTargets(tenantId, sessionId, workspaceId, storageId));
        if (claim.isCompleted()) {
            return claim.replay();
        }
        try {
            List<ExternalOwnerLossDeclarer.ClearedBinding> cleared = declarer.declareOwnerConfirmedLoss(
                    tenantId, sessionId, workspaceId, storageId, claim.operationId(), claim.targets());
            List<String> bindingIds = cleared.stream()
                    .map(ExternalOwnerLossDeclarer.ClearedBinding::bindingId)
                    .toList();
            List<String> evidenceIds = cleared.stream()
                    .map(ExternalOwnerLossDeclarer.ClearedBinding::evidenceId)
                    .filter(Objects::nonNull)
                    .toList();
            String state = bindingIds.isEmpty() ? "already_clear" : "reattached";
            return repository.complete(tenantId, sessionId, workspaceId, storageId, actorId,
                    claim.operationId(), idempotencyKey, requestDigest,
                    claim.claimOwner(), claim.claimGeneration(),
                    normalizedReason, claim.targets(), bindingIds, evidenceIds, state);
        } catch (RuntimeException error) {
            try {
                repository.releaseClaim(tenantId, sessionId, storageId,
                        claim.operationId(), claim.claimOwner(), claim.claimGeneration());
            } catch (RuntimeException ignored) {
                // Claim lease lapses automatically if release fails.
            }
            throw error;
        }
    }

    private boolean isDeploymentEnabled() {
        var broker = settings.getRuntimeBroker();
        return broker.isExternalWorkspaceEnabled() && broker.isExternalOwnerRecoveryEnabled();
    }

    private static String normalizeReason(String reason) {
        if (reason == null) {
            return null;
        }
        String trimmed = reason.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if (trimmed.length() > 256 || trimmed.codePoints().anyMatch(Character::isISOControl)) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Recovery reason must be at most 256 printable characters.");
        }
        return trimmed;
    }
}
