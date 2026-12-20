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
    private static final Duration OBSERVE_TIMEOUT = Duration.ofSeconds(3);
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
        BlockedPersonalWorker blocked =
                recoveryRepository.findBlockedPersonalWorker(tenantId, workspaceId, sessionId);
        if (blocked != null) {
            verifyOldRuntimeNotAlive(tenantId, node, blocked);
        }
        ReattachResult result =
                recoveryRepository.confirmPersonalWorkerReattach(
                        tenantId,
                        actorId,
                        sessionId,
                        workspaceId,
                        node.nodeId(),
                        node.agentBootId(),
                        node.hostBootId(),
                        clock.millis());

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

    private void verifyOldRuntimeNotAlive(
            String tenantId, WorkerNode node, BlockedPersonalWorker blocked) {
        if (!node.online() || blocked.runtimeInstanceId() == null) {
            return;
        }
        PersonalWorkerRelayPort relay = relayProvider.getIfAvailable();
        if (relay == null) {
            return;
        }
        try {
            String body =
                    JSON.writeValueAsString(
                            Map.of(
                                    "runtimeInstanceId", blocked.runtimeInstanceId(),
                                    "runtimeIncarnation",
                                            blocked.runtimeIncarnation() == null
                                                    ? ""
                                                    : blocked.runtimeIncarnation()));
            RelayResponse reply =
                    relay.send(
                            tenantId,
                            node.nodeId(),
                            null,
                            0L,
                            PersonalWorkerModels.KIND_OBSERVE,
                            "POST",
                            "/observe",
                            Map.of("content-type", "application/json"),
                            body,
                            OBSERVE_TIMEOUT);
            if (reply != null && reply.ok() && reply.body() != null) {
                JsonNode parsed = JSON.readTree(reply.body());
                if ("alive".equals(parsed.path("state").asText())) {
                    throw new ManagedAgentException(
                            409,
                            "personal_worker_runtime_still_alive",
                            "The original runtime process is still running on this device.");
                }
            }
        } catch (ManagedAgentException refusal) {
            if ("personal_worker_runtime_still_alive".equals(refusal.getCode())) {
                throw refusal;
            }
            // Transient relay timeout/offline must not block owner-confirmed restart recovery.
        } catch (Exception ignored) {
            // If observe fails transiently during recovery, allow owner-confirmed recovery to proceed.
        }
    }
}
