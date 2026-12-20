package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.BlockedPersonalWorker;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.ReattachResult;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.ReattachTarget;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.TransitionedBinding;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerLostBindingCleaner;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/**
 * Audited user-confirmed recovery flow for Personal NAT Worker Sessions whose
 * device restarted while a side-effecting tool execution was in flight.
 */
@Service
public class PersonalWorkerRecoveryService {
    private static final Logger LOG = LoggerFactory.getLogger(PersonalWorkerRecoveryService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Duration OBSERVE_TIMEOUT = Duration.ofSeconds(5);
    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerWorkspaceService workspaceService;
    private final SessionQueryStore sessions;
    private final PersonalWorkerRecoveryRepository recoveryRepository;
    private final ObjectProvider<PersonalWorkerRelayPort> relayProvider;
    private final ObjectProvider<PersonalWorkerLostBindingCleaner> cleanerProvider;
    private final Clock clock;

    public PersonalWorkerRecoveryService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerWorkspaceService workspaceService,
            SessionQueryStore sessions,
            PersonalWorkerRecoveryRepository recoveryRepository,
            ObjectProvider<PersonalWorkerRelayPort> relayProvider,
            ObjectProvider<PersonalWorkerLostBindingCleaner> cleanerProvider,
            @Qualifier("managedAgentClock") Clock clock) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.workspaceService = Objects.requireNonNull(workspaceService, "workspaceService");
        this.sessions = Objects.requireNonNull(sessions, "sessions");
        this.recoveryRepository = Objects.requireNonNull(recoveryRepository, "recoveryRepository");
        this.relayProvider = Objects.requireNonNull(relayProvider, "relayProvider");
        this.cleanerProvider = Objects.requireNonNull(cleanerProvider, "cleanerProvider");
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    public ReattachResult confirmReattach(String tenantId, String actorId, String sessionId) {
        if (tenantId == null || tenantId.isBlank() || actorId == null || actorId.isBlank()) {
            throw new ManagedAgentException(
                    401, "actor_required", "An authenticated tenant actor is required.");
        }
        if (!nodeService.enabled()) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
        }
        if (sessionId == null || sessionId.isBlank()) {
            throw new ManagedAgentException(400, "invalid_request", "sessionId is required.");
        }
        SessionRecord session = sessions.findSession(tenantId, sessionId).orElse(null);
        if (session == null || session.workspace() == null) {
            throw new ManagedAgentException(
                    404, "session_not_found", "Session was not found.");
        }
        PersonalWorkerStorage storage = workspaceService.findStorage(session.workspace());
        if (storage == null || !actorId.equals(storage.actorId())) {
            throw new ManagedAgentException(
                    404, "session_not_found", "Session was not found.");
        }
        WorkerNode node = nodeService.requireOwnedNode(tenantId, actorId, storage.nodeId());
        if (!node.active()) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_revoked",
                    "Personal worker device has been revoked.");
        }
        String workspaceId = session.workspace().getWorkspaceId();
        List<BlockedPersonalWorker> blockedList =
                recoveryRepository.findBlockedPersonalWorkers(tenantId, workspaceId, sessionId);
        ReattachResult result;
        if (blockedList.isEmpty()) {
            result =
                    new ReattachResult(
                            sessionId, workspaceId, node.nodeId(), false, "already_ready", 0);
        } else {
            PersonalWorkerRelayPort relay = relayProvider.getIfAvailable();
            if (relay == null) {
                throw recoveryUnverified(
                        "Personal worker relay is unavailable; retry recovery confirmation.",
                        null);
            }
            if (!node.online()) {
                throw recoveryUnverified(
                        "Personal worker device is offline; retry recovery confirmation once it reconnects.",
                        null);
            }
            List<ReattachTarget> verifiedTargets = new ArrayList<>();
            for (BlockedPersonalWorker blocked : blockedList) {
                if (blocked.nodeId() == null || !node.nodeId().equals(blocked.nodeId())) {
                    throw new ManagedAgentException(
                            409,
                            "personal_worker_recovery_conflict",
                            "Blocked binding belongs to another Personal worker device.");
                }
                verifyOldRuntimeStopped(tenantId, node, blocked, relay);
                verifiedTargets.add(
                        new ReattachTarget(
                                blocked.bindingId(),
                                blocked.generation(),
                                blocked.runtimeInstanceId()));
            }
            result =
                    recoveryRepository.confirmPersonalWorkerReattach(
                            tenantId,
                            actorId,
                            sessionId,
                            workspaceId,
                            node.nodeId(),
                            node.agentBootId(),
                            node.hostBootId(),
                            verifiedTargets,
                            clock.millis());
        }

        PersonalWorkerLostBindingCleaner cleaner = cleanerProvider.getIfAvailable();
        List<TransitionedBinding> lostBindings =
                recoveryRepository.findLostBindingsForSession(tenantId, workspaceId, sessionId);
        if (cleaner != null && !lostBindings.isEmpty()) {
            int cleaned = 0;
            for (TransitionedBinding binding : lostBindings) {
                boolean released;
                try {
                    released =
                            Boolean.TRUE.equals(
                                    cleaner.releaseLostBinding(
                                                    binding.bindingId(), binding.generation())
                                            .toCompletableFuture()
                                            .get(20, TimeUnit.SECONDS));
                } catch (Exception error) {
                    LOG.warn(
                            "Broker cleanup failed for personal worker bindingId={} generation={}",
                            binding.bindingId(),
                            binding.generation(),
                            error);
                    throw new ManagedAgentException(
                            503,
                            "personal_worker_recovery_incomplete",
                            "Broker cleanup of the old runtime slot did not finish; retry confirmation.",
                            error);
                }
                if (!released) {
                    LOG.warn(
                            "Broker cleanup did not reach RELEASED for personal worker bindingId={} generation={}",
                            binding.bindingId(),
                            binding.generation());
                    throw new ManagedAgentException(
                            503,
                            "personal_worker_recovery_incomplete",
                            "Broker cleanup of the old runtime slot did not finish; retry confirmation.");
                }
                cleaned++;
            }
            if (!result.recovered() && cleaned > 0) {
                return new ReattachResult(
                        sessionId, workspaceId, node.nodeId(), true, "recovered", cleaned);
            }
        }
        return result;
    }

    private void verifyOldRuntimeStopped(
            String tenantId,
            WorkerNode node,
            BlockedPersonalWorker blocked,
            PersonalWorkerRelayPort relay) {
        if (blocked.runtimeInstanceId() == null || blocked.runtimeInstanceId().isBlank()) {
            throw recoveryUnverified(
                    "Original runtime identity is unavailable; retry recovery confirmation.", null);
        }
        RelayResponse reply;
        try {
            String body =
                    JSON.writeValueAsString(
                            Map.of(
                                    "runtimeInstanceId", blocked.runtimeInstanceId(),
                                    "runtimeIncarnation",
                                            blocked.runtimeIncarnation() == null
                                                    ? ""
                                                    : blocked.runtimeIncarnation()));
            reply =
                    relay.send(
                            tenantId,
                            node.nodeId(),
                            blocked.bindingId(),
                            blocked.generation(),
                            PersonalWorkerModels.KIND_OBSERVE,
                            "POST",
                            "/observe",
                            Map.of("content-type", "application/json"),
                            body,
                            OBSERVE_TIMEOUT);
        } catch (ManagedAgentException refusal) {
            if ("personal_worker_runtime_still_alive".equals(refusal.getCode())) {
                throw refusal;
            }
            throw recoveryUnverified(
                    "Unable to verify the original runtime stopped on this device; retry recovery confirmation.",
                    refusal);
        } catch (Exception error) {
            throw recoveryUnverified(
                    "Unable to verify the original runtime stopped on this device; retry recovery confirmation.",
                    error);
        }
        if (reply == null || !reply.ok() || reply.body() == null) {
            throw recoveryUnverified(
                    "Personal worker did not confirm the original runtime stopped; retry recovery confirmation.",
                    null);
        }
        JsonNode parsed;
        try {
            parsed = JSON.readTree(reply.body());
        } catch (Exception invalid) {
            throw recoveryUnverified(
                    "Personal worker returned an unreadable observe result; retry recovery confirmation.",
                    invalid);
        }
        String state = parsed.path("state").asText("");
        String observedRuntimeInstanceId = parsed.path("runtimeInstanceId").asText("");
        if ("alive".equals(state)) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_runtime_still_alive",
                    "The original runtime process is still running on this device.");
        }
        if (!"absent".equals(state)
                || !blocked.runtimeInstanceId().equals(observedRuntimeInstanceId)) {
            throw recoveryUnverified(
                    "Personal worker did not confirm the exact original runtime stopped; retry recovery confirmation.",
                    null);
        }
    }

    private static ManagedAgentException recoveryUnverified(String message, Throwable cause) {
        return cause == null
                ? new ManagedAgentException(503, "personal_worker_recovery_unverified", message)
                : new ManagedAgentException(
                        503, "personal_worker_recovery_unverified", message, cause);
    }
}
