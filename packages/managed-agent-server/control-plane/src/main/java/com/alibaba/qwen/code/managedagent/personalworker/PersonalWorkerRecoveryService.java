package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.ReattachResult;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.util.Objects;

/**
 * Audited user-confirmed recovery flow for Personal NAT Worker Sessions whose
 * device restarted while a side-effecting tool execution was in flight.
 */
@Service
public class PersonalWorkerRecoveryService {
    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerWorkspaceService workspaceService;
    private final SessionQueryStore sessions;
    private final PersonalWorkerRecoveryRepository recoveryRepository;
    private final Clock clock;

    public PersonalWorkerRecoveryService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerWorkspaceService workspaceService,
            SessionQueryStore sessions,
            PersonalWorkerRecoveryRepository recoveryRepository,
            @Qualifier("managedAgentClock") Clock clock) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.workspaceService = Objects.requireNonNull(workspaceService, "workspaceService");
        this.sessions = Objects.requireNonNull(sessions, "sessions");
        this.recoveryRepository = Objects.requireNonNull(recoveryRepository, "recoveryRepository");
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
        return recoveryRepository.confirmPersonalWorkerReattach(
                tenantId,
                actorId,
                sessionId,
                session.workspace().getWorkspaceId(),
                node.nodeId(),
                node.agentBootId(),
                node.hostBootId(),
                clock.millis());
    }
}
