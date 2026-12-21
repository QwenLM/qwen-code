package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRelayRepository;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerWakeupPort;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BiConsumer;

/**
 * Outbound SQL-backed request/reply relay for Personal NAT Workers.
 *
 * <p>Uses in-process wakeup futures for sub-millisecond single-node latency and
 * falls back to bounded SQL polling so stateless multi-replica deployments
 * work with zero mandatory Redis or message-queue dependencies.
 */
@Service
public class PersonalWorkerRelayService implements PersonalWorkerRelayPort, AutoCloseable {
    private static final long SQL_POLL_STEP_MILLIS = 100L;

    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayRepository relayRepository;
    private final ManagedAgentSettings settings;
    private final Clock clock;
    private final PersonalWorkerWakeupPort wakeupPort;
    private final AutoCloseable wakeupSubscription;
    private final ConcurrentHashMap<String, CompletableFuture<Void>> pollWaiters =
            new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, CompletableFuture<RelayResponse>> responseWaiters =
            new ConcurrentHashMap<>();
    private final CopyOnWriteArrayList<BiConsumer<String, String>> enqueueListeners =
            new CopyOnWriteArrayList<>();
    private volatile StorageLookup storageLookup = (tenantId, workspaceId, storageId) -> null;

    @FunctionalInterface
    public interface StorageLookup {
        PersonalWorkerStorage find(String tenantId, String workspaceId, String storageId);
    }

    public PersonalWorkerRelayService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayRepository relayRepository,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentClock") Clock clock) {
        this(nodeService, relayRepository, settings, clock, PersonalWorkerWakeupPort.NOOP);
    }

    @Autowired
    public PersonalWorkerRelayService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayRepository relayRepository,
            ManagedAgentSettings settings,
            @Qualifier("managedAgentClock") Clock clock,
            ObjectProvider<PersonalWorkerWakeupPort> wakeupPortProvider) {
        this(
                nodeService,
                relayRepository,
                settings,
                clock,
                wakeupPortProvider == null
                        ? PersonalWorkerWakeupPort.NOOP
                        : wakeupPortProvider.getIfAvailable(() -> PersonalWorkerWakeupPort.NOOP));
    }

    public PersonalWorkerRelayService(
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayRepository relayRepository,
            ManagedAgentSettings settings,
            Clock clock,
            PersonalWorkerWakeupPort wakeupPort) {
        this.nodeService = Objects.requireNonNull(nodeService, "nodeService");
        this.relayRepository = Objects.requireNonNull(relayRepository, "relayRepository");
        this.settings = Objects.requireNonNull(settings, "settings");
        this.clock = Objects.requireNonNull(clock, "clock");
        this.wakeupPort = wakeupPort == null ? PersonalWorkerWakeupPort.NOOP : wakeupPort;
        this.wakeupSubscription = this.wakeupPort.subscribe(this::signalPollWaiter);
    }

    public void configureStorageLookup(StorageLookup storageLookup) {
        this.storageLookup = Objects.requireNonNull(storageLookup, "storageLookup");
    }

    @Override
    public WorkerNode findNode(String tenantId, String nodeId) {
        return nodeService.findNodeForBroker(tenantId, nodeId);
    }

    @Override
    public PersonalWorkerStorage findStorage(String tenantId, String workspaceId, String storageId) {
        return storageLookup.find(tenantId, workspaceId, storageId);
    }

    @Override
    public RelayResponse send(
            String tenantId,
            String nodeId,
            String bindingId,
            long runtimeGeneration,
            String kind,
            String method,
            String path,
            Map<String, String> headers,
            String bodyPayload,
            Duration timeout) {
        var config = settings.getPersonalWorker();
        if (!config.isEnabled()) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
        }
        WorkerNode node = requireOnlineNode(tenantId, nodeId);
        enforcePayloadSize(bodyPayload, config.getMaxPayloadBytes());
        long now = clock.millis();
        long waitMillis =
                timeout != null && timeout.toMillis() > 0
                        ? Math.min(timeout.toMillis(), config.getRequestTtl().toMillis())
                        : config.getRequestTtl().toMillis();
        long expiresAt = now + Math.max(1000L, waitMillis);
        String requestId = PersonalWorkerTokens.newRequestId();
        RelayRequest queued =
                new RelayRequest(
                        tenantId,
                        node.nodeId(),
                        requestId,
                        bindingId,
                        Math.max(0L, runtimeGeneration),
                        kind,
                        method,
                        path,
                        headers == null ? Map.of() : Map.copyOf(headers),
                        bodyPayload,
                        PersonalWorkerModels.REQ_QUEUED,
                        null,
                        null,
                        Map.of(),
                        null,
                        null,
                        expiresAt,
                        now,
                        now);
        String responseKey = requestKey(tenantId, node.nodeId(), requestId);
        CompletableFuture<RelayResponse> waiter = new CompletableFuture<>();
        responseWaiters.put(responseKey, waiter);
        try {
            boolean enqueued =
                    relayRepository.enqueueBounded(queued, config.getMaxQueueDepthPerNode());
            if (!enqueued) {
                throw new ManagedAgentException(
                        429,
                        "personal_worker_queue_full",
                        "Personal worker request queue is full.",
                        Map.of(
                                "nodeId", node.nodeId(),
                                "maxQueueDepth", config.getMaxQueueDepthPerNode()));
            }
            signalPollWaiter(tenantId, node.nodeId());
            wakeupPort.notifyWorkAvailable(tenantId, node.nodeId());
            RelayResponse response =
                    awaitResponse(tenantId, node.nodeId(), requestId, waiter, expiresAt);
            try {
                relayRepository.scrubPayloads(tenantId, node.nodeId(), requestId, clock.millis());
            } catch (RuntimeException ignored) {
                // Best-effort immediate scrub; scheduled retention remains the backstop.
            }
            return response;
        } finally {
            responseWaiters.remove(responseKey, waiter);
        }
    }

    public AutoCloseable addEnqueueListener(BiConsumer<String, String> listener) {
        Objects.requireNonNull(listener, "listener");
        enqueueListeners.add(listener);
        return () -> enqueueListeners.remove(listener);
    }

    public List<RelayRequest> claimQueued(
            AuthenticatedWorkerNode worker, String connectionId, int maxItems) {
        int capped = maxItems <= 0 ? 4 : Math.min(maxItems, 16);
        return relayRepository.claimNext(
                worker.tenantId(), worker.nodeId(), connectionId, capped, clock.millis());
    }

    public List<RelayRequest> poll(AuthenticatedWorkerNode worker, WorkerPollCommand command) {
        if (command.connectionId() == null || command.connectionId().isBlank()) {
            throw new ManagedAgentException(
                    400, "invalid_request", "connectionId is required.");
        }
        nodeService.recordHeartbeat(worker, command);
        var config = settings.getPersonalWorker();
        long maxHold = Math.max(0L, config.getPollHoldTimeout().toMillis());
        long requestedHold = Math.max(0L, command.waitMillis());
        long holdMillis = Math.min(requestedHold, maxHold);
        int maxItems = command.maxItems() <= 0 ? 4 : Math.min(command.maxItems(), 16);
        long deadline = clock.millis() + holdMillis;
        String nodeKey = nodeKey(worker.tenantId(), worker.nodeId());
        while (true) {
            List<RelayRequest> claimed =
                    relayRepository.claimNext(
                            worker.tenantId(),
                            worker.nodeId(),
                            command.connectionId(),
                            maxItems,
                            clock.millis());
            if (!claimed.isEmpty()) {
                return claimed;
            }
            long remaining = deadline - clock.millis();
            if (remaining <= 0) {
                return List.of();
            }
            WorkerNode fresh = nodeService.findNodeForBroker(worker.tenantId(), worker.nodeId());
            if (fresh == null
                    || !fresh.active()
                    || fresh.tokenGeneration() != worker.tokenGeneration()) {
                throw new ManagedAgentException(
                        401,
                        "worker_token_revoked",
                        "Worker credential is no longer active.");
            }
            CompletableFuture<Void> signal = new CompletableFuture<>();
            CompletableFuture<Void> previous = pollWaiters.put(nodeKey, signal);
            if (previous != null) {
                previous.complete(null);
            }
            try {
                // Re-check immediately after installing the wakeup future to avoid missed signals.
                List<RelayRequest> raced =
                        relayRepository.claimNext(
                                worker.tenantId(),
                                worker.nodeId(),
                                command.connectionId(),
                                maxItems,
                                clock.millis());
                if (!raced.isEmpty()) {
                    return raced;
                }
                long step = Math.min(remaining, SQL_POLL_STEP_MILLIS);
                try {
                    signal.get(step, TimeUnit.MILLISECONDS);
                } catch (TimeoutException ignored) {
                    // Bounded SQL poll step elapsed; loop to check database or deadline.
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return List.of();
                } catch (Exception ignored) {
                    // Wakeup completed abnormally; loop will re-check state.
                }
            } finally {
                pollWaiters.remove(nodeKey, signal);
            }
        }
    }

    public boolean reply(
            AuthenticatedWorkerNode worker, String requestId, WorkerReplyCommand command) {
        var config = settings.getPersonalWorker();
        if (!config.isEnabled()) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
        }
        if (!nodeService.isActiveTokenGeneration(
                worker.tenantId(), worker.nodeId(), worker.tokenGeneration())) {
            throw new ManagedAgentException(
                    401,
                    "worker_token_revoked",
                    "Worker credential is no longer active.");
        }
        if (command == null || command.connectionId() == null || command.connectionId().isBlank()
                || command.connectionId().trim().length() > 64) {
            throw new ManagedAgentException(
                    400, "invalid_connection_id", "Worker connectionId must be 1..64 characters.");
        }
        if (command.status() < 100 || command.status() > 599) {
            throw new ManagedAgentException(
                    400,
                    "invalid_reply_status",
                    "Worker reply status must be an HTTP status code (100..599).");
        }
        enforcePayloadSize(command.body(), config.getMaxPayloadBytes());
        validateReplyHeaders(command.headers());
        String connId = command.connectionId().trim();
        boolean updated =
                relayRepository.completeClaimed(
                        worker.tenantId(),
                        worker.nodeId(),
                        requestId,
                        connId,
                        command.status(),
                        command.headers() == null ? Map.of() : command.headers(),
                        command.body(),
                        command.errorCode(),
                        clock.millis());
        if (updated) {
            CompletableFuture<RelayResponse> waiter =
                    responseWaiters.get(requestKey(worker.tenantId(), worker.nodeId(), requestId));
            if (waiter != null) {
                waiter.complete(
                        new RelayResponse(
                                requestId,
                                command.status(),
                                command.headers() == null ? Map.of() : Map.copyOf(command.headers()),
                                command.body(),
                                command.errorCode()));
            }
        }
        return updated;
    }

    public boolean failClaimedOnDisconnect(
            String tenantId,
            String nodeId,
            String requestId,
            String claimedConnectionId,
            String errorCode) {
        if (claimedConnectionId == null || claimedConnectionId.isBlank()
                || claimedConnectionId.trim().length() > 64) {
            return false;
        }
        String code =
                errorCode == null || errorCode.isBlank()
                        ? "personal_worker_stream_disconnected"
                        : errorCode;
        boolean updated =
                relayRepository.completeClaimed(
                        tenantId,
                        nodeId,
                        requestId,
                        claimedConnectionId.trim(),
                        503,
                        Map.of(),
                        null,
                        code,
                        clock.millis());
        if (updated) {
            CompletableFuture<RelayResponse> waiter =
                    responseWaiters.get(requestKey(tenantId, nodeId, requestId));
            if (waiter != null) {
                waiter.complete(new RelayResponse(requestId, 503, Map.of(), null, code));
            }
        }
        return updated;
    }

    private static void validateReplyHeaders(Map<String, String> headers) {
        if (headers == null || headers.isEmpty()) {
            return;
        }
        if (headers.size() > 64) {
            throw new ManagedAgentException(
                    413,
                    "personal_worker_headers_too_large",
                    "Worker reply headers exceed maximum entry count.");
        }
        int totalBytes = 0;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() != null) {
                totalBytes += entry.getKey().getBytes(StandardCharsets.UTF_8).length;
            }
            if (entry.getValue() != null) {
                totalBytes += entry.getValue().getBytes(StandardCharsets.UTF_8).length;
            }
            if (totalBytes > 32 * 1024) {
                throw new ManagedAgentException(
                        413,
                        "personal_worker_headers_too_large",
                        "Worker reply headers exceed maximum byte size.");
            }
        }
    }

    public int sweepExpiredAndSettled(long retentionMillis, int deleteBatchLimit) {
        long now = clock.millis();
        int expired = relayRepository.expireStale(now);
        int deleted =
                relayRepository.deleteSettledBefore(
                        Math.max(0L, now - Math.max(0L, retentionMillis)), deleteBatchLimit);
        return expired + deleted;
    }

    private RelayResponse awaitResponse(
            String tenantId,
            String nodeId,
            String requestId,
            CompletableFuture<RelayResponse> waiter,
            long expiresAt) {
        while (true) {
            long remaining = expiresAt - clock.millis();
            if (remaining <= 0) {
                RelayRequest finalRow = relayRepository.find(tenantId, nodeId, requestId);
                RelayResponse settled = toTerminalResponse(finalRow);
                if (settled != null) {
                    return settled;
                }
                throw new ManagedAgentException(
                        504,
                        "personal_worker_request_timeout",
                        "Timed out waiting for personal worker response.",
                        Map.of("nodeId", nodeId, "requestId", requestId));
            }
            long step = Math.min(remaining, SQL_POLL_STEP_MILLIS);
            try {
                return waiter.get(step, TimeUnit.MILLISECONDS);
            } catch (TimeoutException ignored) {
                RelayRequest row = relayRepository.find(tenantId, nodeId, requestId);
                RelayResponse settled = toTerminalResponse(row);
                if (settled != null) {
                    return settled;
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new ManagedAgentException(
                        503,
                        "personal_worker_interrupted",
                        "Interrupted while waiting for personal worker response.");
            } catch (Exception error) {
                throw new ManagedAgentException(
                        502,
                        "personal_worker_relay_failed",
                        "Failed while awaiting personal worker response.",
                        error);
            }
        }
    }

    private static RelayResponse toTerminalResponse(RelayRequest row) {
        if (row == null) {
            return null;
        }
        if (PersonalWorkerModels.REQ_ANSWERED.equals(row.state())
                || PersonalWorkerModels.REQ_FAILED.equals(row.state())) {
            int status = row.responseStatus() == null ? 502 : row.responseStatus();
            return new RelayResponse(
                    row.requestId(),
                    status,
                    row.responseHeaders(),
                    row.responseBody(),
                    row.errorCode());
        }
        if (PersonalWorkerModels.REQ_EXPIRED.equals(row.state())) {
            return new RelayResponse(
                    row.requestId(),
                    504,
                    Map.of(),
                    null,
                    row.errorCode() == null ? "personal_worker_request_expired" : row.errorCode());
        }
        return null;
    }

    private WorkerNode requireOnlineNode(String tenantId, String nodeId) {
        WorkerNode node = nodeService.findNodeForBroker(tenantId, nodeId);
        if (node == null || !node.active()) {
            throw new ManagedAgentException(
                    404,
                    "personal_worker_not_found",
                    "Personal worker device was not found.");
        }
        long now = clock.millis();
        long graceMillis = settings.getPersonalWorker().getOfflineGracePeriod().toMillis();
        boolean freshHeartbeat =
                node.lastHeartbeatAt() > 0 && (now - node.lastHeartbeatAt()) <= graceMillis;
        if (!node.online() || !freshHeartbeat) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_offline",
                    "Personal worker device is currently offline.",
                    Map.of(
                            "nodeId", node.nodeId(),
                            "displayName", node.displayName(),
                            "lastSeenAt", node.lastHeartbeatAt()));
        }
        return node;
    }

    private static void enforcePayloadSize(String payload, int maxBytes) {
        if (payload == null) {
            return;
        }
        int length = payload.getBytes(StandardCharsets.UTF_8).length;
        if (length > maxBytes) {
            throw new ManagedAgentException(
                    413,
                    "personal_worker_payload_too_large",
                    "Personal worker payload exceeds the configured byte limit.",
                    Map.of("maxPayloadBytes", maxBytes, "actualBytes", length));
        }
    }

    @Override
    public void close() {
        try {
            wakeupSubscription.close();
        } catch (Exception ignored) {
            // Best-effort unsubscribe during shutdown.
        }
    }

    private void signalPollWaiter(String tenantId, String nodeId) {
        CompletableFuture<Void> waiter = pollWaiters.remove(nodeKey(tenantId, nodeId));
        if (waiter != null) {
            waiter.complete(null);
        }
        for (BiConsumer<String, String> listener : enqueueListeners) {
            try {
                listener.accept(tenantId, nodeId);
            } catch (RuntimeException ignored) {
                // Keep fan-out resilient across listeners.
            }
        }
    }

    private static String nodeKey(String tenantId, String nodeId) {
        return tenantId + "|" + nodeId;
    }

    private static String requestKey(String tenantId, String nodeId, String requestId) {
        return tenantId + "|" + nodeId + "|" + requestId;
    }
}
